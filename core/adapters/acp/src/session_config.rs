//! ACP v1 session bootstrap, resume/load restoration, and per-turn mode, model, and
//! reasoning-effort configuration synchronization (including reset-to-default fallback).

use std::{path::Path, time::Duration};

use agent_client_protocol::v1::{
    self,
    schema::{
        AgentCapabilities, EnvVariable, HttpHeader, LoadSessionRequest, McpServer, McpServerHttp,
        McpServerSse, McpServerStdio, NewSessionRequest, ResumeSessionRequest, SessionConfigOption,
        SessionConfigOptionValue, SessionModeId, SetSessionConfigOptionRequest,
        SetSessionModeRequest,
    },
};
use tokio::time::timeout;

use pamu_adapter_support::session;
use pamu_provider_api::{
    HydratedExternalMcpTransport, ProviderEvent, TurnInput, WorkspaceSessionTrustPolicy,
};

use crate::{
    HANDSHAKE,
    catalog::{
        AcpConfigCatalog, extract_catalog_from_config_options, merge_generic_acp_custom_models,
    },
    policy::pick_read_only_mode_id,
    session::{AcpConversation, Active, Peer},
};

/// Opened ACP session paired with advertised modes and session configuration options.
struct OpenedAcpSession {
    active: Active,
    available_modes: Vec<String>,
    default_mode: Option<String>,
    read_only_mode: Option<String>,
    has_mode_switching: bool,
    config_options: Option<Vec<SessionConfigOption>>,
}

impl AcpConversation {
    /// Opens or resumes the underlying ACP session on first use and captures initial config defaults.
    pub(crate) async fn ensure_session_open(&mut self) -> Result<(), agent_client_protocol::Error> {
        if self.session.is_some() {
            return Ok(());
        }
        let mcp_servers = build_acp_mcp_servers(&self.context.workspace_trust, &self.capabilities);
        let opened = match self.context.native_session.as_deref() {
            Some(native) => {
                restore(
                    &self.cx,
                    native,
                    &self.context.workspace,
                    &self.capabilities,
                    mcp_servers,
                )
                .await?
            }
            None => start(&self.cx, &self.context.workspace, mcp_servers).await?,
        };
        self.apply_opened_session(opened, true).await
    }

    /// Stores session metadata and initial default model/effort values from an opened or reopened session.
    async fn apply_opened_session(
        &mut self,
        opened: OpenedAcpSession,
        capture_defaults: bool,
    ) -> Result<(), agent_client_protocol::Error> {
        self.default_acp_mode = opened.default_mode;
        self.read_only_acp_mode = opened.read_only_mode;
        self.applied_acp_mode = self.default_acp_mode.clone();
        if !opened.available_modes.is_empty() {
            self.flavor
                .on_session_modes_observed(&self.context.settings, &opened.available_modes);
        }
        let mut parsed = extract_catalog_from_config_options(
            opened.config_options.as_deref(),
            self.supports_vision,
        );
        merge_generic_acp_custom_models(
            &mut parsed.models,
            &self.context.settings,
            self.supports_vision,
        );
        self.model_config_id = parsed.model_config_id;
        self.thought_config_id = parsed.thought_config_id;
        self.applied_model_id = parsed.current_model_id.clone();
        self.applied_effort = parsed.current_thought_level.clone();
        if capture_defaults {
            if self.default_model_id.is_none() {
                self.default_model_id = parsed.current_model_id;
            }
            if self.default_effort.is_none() {
                self.default_effort = parsed.current_thought_level;
            }
        }
        self.model_overridden = false;
        self.effort_overridden = false;
        let mut next_caps = self.negotiated;
        if !parsed.models.is_empty() {
            next_caps.model_catalog = true;
        }
        if self.model_config_id.is_some() {
            next_caps.hot_switch_model = true;
        }
        if opened.has_mode_switching {
            next_caps.hot_switch_permission = true;
        }
        self.update_negotiated_capabilities(next_caps).await?;
        if !parsed.models.is_empty() {
            session::emit(
                &self.events,
                "ACP",
                ProviderEvent::CatalogUpdated {
                    models: Some(parsed.models),
                    slash_commands: None,
                },
            )
            .await
            .map_err(|_| agent_client_protocol::Error::internal_error())?;
        }
        self.session = Some(opened.active);
        Ok(())
    }

    /// Synchronizes ACP session mode, model, and reasoning effort for the incoming turn.
    /// Restores recorded session defaults when `model_id` or `reasoning_effort` returns to `None`.
    pub(crate) async fn apply_turn_settings(&mut self, turn_input: &TurnInput) {
        self.active_permission_mode = turn_input.permission_mode;
        self.sync_acp_session_mode().await;

        let requested_model = trim_non_empty(turn_input.model_id.as_deref());
        let requested_effort = trim_non_empty(turn_input.reasoning_effort.as_deref());

        let model_reset_failed = !self.sync_model_option(requested_model.as_deref()).await;
        let effort_reset_failed = !self.sync_effort_option(requested_effort.as_deref()).await;

        // If resetting back to Default (`None`) could not be applied via config option RPC,
        // reopen the session via resume/load so the agent restores its default session state.
        if (model_reset_failed || effort_reset_failed)
            && let Some(native_id) = self.session.as_ref().map(|s| s.session_id().to_string())
            && let Ok(reopened) = restore(
                &self.cx,
                &native_id,
                &self.context.workspace,
                &self.capabilities,
                build_acp_mcp_servers(&self.context.workspace_trust, &self.capabilities),
            )
            .await
        {
            let _ = self.apply_opened_session(reopened, false).await;
            self.sync_acp_session_mode().await;
            if requested_model.is_some() {
                let _ = self.sync_model_option(requested_model.as_deref()).await;
            }
            if requested_effort.is_some() {
                let _ = self.sync_effort_option(requested_effort.as_deref()).await;
            }
        }
    }

    /// Applies `SetSessionModeRequest` according to the active flavor's permission-mode mapping.
    async fn sync_acp_session_mode(&mut self) {
        let desired_acp_mode = self.flavor.preferred_acp_session_mode(
            &self.context.settings,
            self.active_permission_mode,
            self.default_acp_mode.as_deref(),
            self.read_only_acp_mode.as_deref(),
        );
        if let (Some(open), Some(target_mode)) = (self.session.as_ref(), desired_acp_mode)
            && self.applied_acp_mode.as_deref() != Some(target_mode.as_str())
        {
            let req = SetSessionModeRequest::new(
                open.session_id().clone(),
                SessionModeId::from(target_mode.clone()),
            );
            if timeout(
                Duration::from_secs(5),
                self.cx.send_request(req).block_task(),
            )
            .await
            .is_ok_and(|res| res.is_ok())
            {
                self.applied_acp_mode = Some(target_mode);
            }
        }
    }

    /// Applies a model override or restores the recorded session default when `requested` is `None`.
    /// Returns `false` only when resetting back to Default (`None`) failed after a previous override.
    async fn sync_model_option(&mut self, requested: Option<&str>) -> bool {
        let target = match requested {
            Some(explicit) => Some(explicit.to_string()),
            None if self.model_overridden => match self.default_model_id.clone() {
                Some(default_id) => Some(default_id),
                None => return false,
            },
            None => return true,
        };
        let (Some(open), Some(config_id), Some(target_model)) =
            (self.session.as_ref(), self.model_config_id.clone(), target)
        else {
            return requested.is_some() || !self.model_overridden;
        };
        if self.applied_model_id.as_deref() == Some(target_model.as_str()) {
            self.model_overridden = requested.is_some();
            return true;
        }
        let req = SetSessionConfigOptionRequest::new(
            open.session_id().clone(),
            config_id,
            SessionConfigOptionValue::value_id(target_model.clone()),
        );
        match timeout(
            Duration::from_secs(5),
            self.cx.send_request(req).block_task(),
        )
        .await
        {
            Ok(Ok(resp)) => {
                self.applied_model_id = Some(target_model);
                self.model_overridden = requested.is_some();
                let parsed = extract_catalog_from_config_options(
                    Some(&resp.config_options),
                    self.supports_vision,
                );
                self.merge_config_update(parsed).await;
                true
            }
            _ => requested.is_some(),
        }
    }

    /// Applies a reasoning-effort override or restores the recorded session default when `requested` is `None`.
    /// Returns `false` only when resetting back to Default (`None`) failed after a previous override.
    async fn sync_effort_option(&mut self, requested: Option<&str>) -> bool {
        let target = match requested {
            Some(explicit) => Some(explicit.to_string()),
            None if self.effort_overridden => match self.default_effort.clone() {
                Some(default_effort) => Some(default_effort),
                None => return false,
            },
            None => return true,
        };
        let (Some(open), Some(config_id), Some(target_effort)) = (
            self.session.as_ref(),
            self.thought_config_id.clone(),
            target,
        ) else {
            return requested.is_some() || !self.effort_overridden;
        };
        if self.applied_effort.as_deref() == Some(target_effort.as_str()) {
            self.effort_overridden = requested.is_some();
            return true;
        }
        let req = SetSessionConfigOptionRequest::new(
            open.session_id().clone(),
            config_id,
            SessionConfigOptionValue::value_id(target_effort.clone()),
        );
        match timeout(
            Duration::from_secs(5),
            self.cx.send_request(req).block_task(),
        )
        .await
        {
            Ok(Ok(resp)) => {
                self.applied_effort = Some(target_effort);
                self.effort_overridden = requested.is_some();
                let parsed = extract_catalog_from_config_options(
                    Some(&resp.config_options),
                    self.supports_vision,
                );
                self.merge_config_update(parsed).await;
                true
            }
            _ => requested.is_some(),
        }
    }

    /// Merges updated config option identifiers, current values, and catalog models from an ACP response.
    pub(crate) async fn merge_config_update(&mut self, parsed: AcpConfigCatalog) {
        if parsed.model_config_id.is_some() {
            self.model_config_id = parsed.model_config_id;
        }
        if let Some(current_model) = parsed.current_model_id {
            if !self.model_overridden && self.default_model_id.is_none() {
                self.default_model_id = Some(current_model.clone());
            }
            self.applied_model_id = Some(current_model);
        }
        if parsed.thought_config_id.is_some() {
            self.thought_config_id = parsed.thought_config_id;
        }
        if let Some(current_effort) = parsed.current_thought_level {
            if !self.effort_overridden && self.default_effort.is_none() {
                self.default_effort = Some(current_effort.clone());
            }
            self.applied_effort = Some(current_effort);
        }
        if !parsed.models.is_empty() {
            let _ = session::emit(
                &self.events,
                "ACP",
                ProviderEvent::CatalogUpdated {
                    models: Some(parsed.models),
                    slash_commands: None,
                },
            )
            .await;
        }
    }
}

/// Translates Pamu's authorized external MCP servers into native ACP `McpServer` entries,
/// preserving original server names and passing HTTP/SSE servers only when advertised by capabilities.
pub(crate) fn build_acp_mcp_servers(
    policy: &WorkspaceSessionTrustPolicy,
    capabilities: &AgentCapabilities,
) -> Vec<McpServer> {
    let mut out = Vec::new();
    for server in &policy.external_mcp_servers {
        match &server.transport {
            HydratedExternalMcpTransport::Stdio {
                command, args, env, ..
            } => {
                let env_vars: Vec<EnvVariable> = env
                    .iter()
                    .map(|(k, v)| EnvVariable::new(k.clone(), v.clone()))
                    .collect();
                let stdio = McpServerStdio::new(server.name.clone(), command.clone())
                    .args(args.clone())
                    .env(env_vars);
                out.push(McpServer::Stdio(stdio));
            }
            HydratedExternalMcpTransport::StreamableHttp {
                url,
                headers,
                bearer_token,
            } if capabilities.mcp_capabilities.http => {
                let http_headers = build_acp_http_headers(headers, bearer_token.as_deref());
                let http =
                    McpServerHttp::new(server.name.clone(), url.clone()).headers(http_headers);
                out.push(McpServer::Http(http));
            }
            HydratedExternalMcpTransport::Sse {
                url,
                headers,
                bearer_token,
            } if capabilities.mcp_capabilities.sse => {
                let http_headers = build_acp_http_headers(headers, bearer_token.as_deref());
                let sse = McpServerSse::new(server.name.clone(), url.clone()).headers(http_headers);
                out.push(McpServer::Sse(sse));
            }
            HydratedExternalMcpTransport::StreamableHttp { .. }
            | HydratedExternalMcpTransport::Sse { .. } => {}
        }
    }
    out
}

/// Builds ACP `HttpHeader` entries combining custom headers with an optional Bearer token.
fn build_acp_http_headers(
    headers: &[(String, String)],
    bearer_token: Option<&str>,
) -> Vec<HttpHeader> {
    let mut out: Vec<HttpHeader> = headers
        .iter()
        .map(|(k, v)| HttpHeader::new(k.clone(), v.clone()))
        .collect();
    if let Some(token) = bearer_token.filter(|t| !t.is_empty()) {
        out.push(HttpHeader::new("Authorization", format!("Bearer {token}")));
    }
    out
}

/// Trims an optional setting string, returning `None` when absent or blank.
fn trim_non_empty(value: Option<&str>) -> Option<String> {
    value
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

/// Extracts advertised mode IDs, default/read-only mode IDs, and whether mode switching is advertised.
fn extract_session_modes(
    modes: Option<&v1::schema::SessionModeState>,
) -> (Vec<String>, Option<String>, Option<String>, bool) {
    let Some(state) = modes else {
        return (Vec::new(), None, None, false);
    };
    let default_mode = Some(state.current_mode_id.to_string());
    let mode_ids: Vec<String> = state
        .available_modes
        .iter()
        .map(|mode| mode.id.to_string())
        .collect();
    let has_mode_switching = mode_ids.len() > 1;
    let read_only_mode = pick_read_only_mode_id(&mode_ids);
    (mode_ids, default_mode, read_only_mode, has_mode_switching)
}

/// Opens a fresh ACP session bound to `workspace` and optional authorized Pamu MCP servers.
async fn start(
    cx: &v1::ConnectionTo<Peer>,
    workspace: &Path,
    mcp_servers: Vec<McpServer>,
) -> Result<OpenedAcpSession, agent_client_protocol::Error> {
    timeout(HANDSHAKE, async {
        let req = NewSessionRequest::new(workspace).mcp_servers(mcp_servers);
        cx.build_session_from(req)
            .block_task()
            .start_session()
            .await
            .map(|setup| {
                let (available_modes, default_mode, read_only_mode, has_mode_switching) =
                    extract_session_modes(setup.response.modes.as_ref());
                OpenedAcpSession {
                    active: setup.session,
                    available_modes,
                    default_mode,
                    read_only_mode,
                    has_mode_switching,
                    config_options: setup.response.config_options,
                }
            })
    })
    .await
    .map_err(|_| agent_client_protocol::Error::internal_error())?
}

/// Resumes an existing ACP session via `session/resume`, falling back to `session/load`.
async fn restore(
    cx: &v1::ConnectionTo<Peer>,
    native: &str,
    workspace: &Path,
    capabilities: &AgentCapabilities,
    mcp_servers: Vec<McpServer>,
) -> Result<OpenedAcpSession, agent_client_protocol::Error> {
    timeout(HANDSHAKE, async {
        let native = native.to_string();
        if capabilities.session_capabilities.resume.is_some() {
            let req = ResumeSessionRequest::new(native, workspace).mcp_servers(mcp_servers);
            cx.resume_session_from(req)
                .block_task()
                .start_session()
                .await
                .map(|setup| {
                    let (available_modes, default_mode, read_only_mode, has_mode_switching) =
                        extract_session_modes(setup.response.modes.as_ref());
                    OpenedAcpSession {
                        active: setup.session,
                        available_modes,
                        default_mode,
                        read_only_mode,
                        has_mode_switching,
                        config_options: setup.response.config_options,
                    }
                })
        } else if capabilities.load_session {
            let req = LoadSessionRequest::new(native, workspace).mcp_servers(mcp_servers);
            cx.load_session_from(req)
                .block_task()
                .start_session()
                .await
                .map(|setup| {
                    let (available_modes, default_mode, read_only_mode, has_mode_switching) =
                        extract_session_modes(setup.response.modes.as_ref());
                    OpenedAcpSession {
                        active: setup.session,
                        available_modes,
                        default_mode,
                        read_only_mode,
                        has_mode_switching,
                        config_options: setup.response.config_options,
                    }
                })
        } else {
            Err(agent_client_protocol::Error::internal_error())
        }
    })
    .await
    .map_err(|_| agent_client_protocol::Error::internal_error())?
}
