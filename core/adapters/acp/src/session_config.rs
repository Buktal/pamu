//! ACP v1 session bootstrap, resume/load restoration, unsupported MCP transport notices, and
//! per-turn mode, model, and reasoning-effort synchronization with explicit error propagation.

use std::{path::Path, time::Duration};

use agent_client_protocol::v1::{
    self,
    schema::{
        AgentCapabilities, EnvVariable, HttpHeader, LoadSessionRequest, McpServer, McpServerHttp,
        McpServerSse, McpServerStdio, NewSessionRequest, ResumeSessionRequest, SessionConfigId,
        SessionConfigOption, SessionConfigOptionValue, SessionModeId,
        SetSessionConfigOptionRequest, SetSessionModeRequest,
    },
};
use tokio::{
    sync::mpsc,
    time::{Instant, timeout, timeout_at},
};

use pamu_adapter_support::session;
use pamu_provider_api::{
    HydratedExternalMcpTransport, INTERNAL_PAMU_MCP_SERVER_ID, OUTBOUND_GATEWAY_TOKEN_PREFIX,
    OUTBOUND_OAUTH_GATEWAY_PREFIX, PAMU_MCP_HTTP_PROXY_FLAG, PAMU_MCP_PROXY_TOKEN_ENV,
    PAMU_MCP_SUBCOMMAND, PermissionMode, ProviderCatalog, ProviderEvent, ProviderNotice,
    SessionMcpPolicy, TurnInput,
};

use crate::{
    catalog::{AcpConfigCatalog, extract_catalog_from_config_options},
    policy::pick_read_only_mode_id,
    session::{AcpConversation, Peer},
};

/// Minimum and maximum bounds for live `session/set_mode` and `session/set_config_option` switches.
const ACP_CONFIG_SWITCH_MIN_TIMEOUT: Duration = Duration::from_secs(10);
const ACP_CONFIG_SWITCH_MAX_TIMEOUT: Duration = Duration::from_secs(30);
/// Bounded settle wait for post-open `available_commands_update` before evaluating `/compact`.
const ACP_COMPACT_CAPABILITY_SETTLE_TIMEOUT: Duration = Duration::from_millis(500);

/// Scales live ACP config/mode switch timeout relative to the flavor's `handshake_timeout`
/// (`handshake_timeout / 2`, clamped to `10s..=30s` and never exceeding `handshake_timeout`).
pub(crate) fn acp_config_switch_timeout(handshake_timeout: Duration) -> Duration {
    (handshake_timeout / 2)
        .clamp(ACP_CONFIG_SWITCH_MIN_TIMEOUT, ACP_CONFIG_SWITCH_MAX_TIMEOUT)
        .min(handshake_timeout)
}

/// Opened ACP session paired with advertised modes and session configuration options.
struct OpenedAcpSession {
    active: crate::session::Active,
    available_modes: Vec<String>,
    default_mode: Option<String>,
    read_only_mode: Option<String>,
    has_mode_switching: bool,
    config_options: Option<Vec<SessionConfigOption>>,
}

/// Translated native ACP MCP server descriptors paired with any unsupported-transport notices.
pub(crate) struct BuiltAcpMcpServers {
    pub(crate) servers: Vec<McpServer>,
    pub(crate) notices: Vec<ProviderNotice>,
}

/// Outcome of synchronizing one session config option (`model` or `thought_level`).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum ConfigSyncOutcome {
    Applied,
    NeedsReopenReset,
}

impl AcpConversation {
    /// Translates authorized external MCP servers when the peer supports external MCP.
    fn build_gated_mcp_servers(&self) -> BuiltAcpMcpServers {
        if self.negotiated.external_mcp {
            build_acp_mcp_servers_with_bridge(
                &self.context.workspace_trust,
                &self.capabilities,
                self.mcp_stdio_bridge.as_deref(),
            )
        } else {
            BuiltAcpMcpServers {
                servers: Vec::new(),
                notices: Vec::new(),
            }
        }
    }

    /// Opens or resumes the underlying ACP session on first use and captures initial config defaults.
    pub(crate) async fn ensure_session_open(&mut self) -> Result<(), agent_client_protocol::Error> {
        if self.session.is_some() {
            return Ok(());
        }
        let built = self.build_gated_mcp_servers();
        let handshake_timeout = self.flavor.handshake_timeout();
        let opened = match self.context.native_session_id.as_deref() {
            Some(native) => {
                restore(
                    &self.cx,
                    native,
                    &self.context.workspace,
                    &self.capabilities,
                    built.servers,
                    handshake_timeout,
                )
                .await?
            }
            None => {
                start(
                    &self.cx,
                    &self.context.workspace,
                    built.servers,
                    handshake_timeout,
                )
                .await?
            }
        };
        self.apply_opened_session(opened, true).await?;
        emit_acp_notices(&self.events, built.notices).await
    }

    /// Stores session metadata and initial default model/effort values from an opened or reopened session.
    async fn apply_opened_session(
        &mut self,
        opened: OpenedAcpSession,
        capture_defaults: bool,
    ) -> Result<(), agent_client_protocol::Error> {
        self.default_acp_mode = opened.default_mode;
        self.read_only_acp_mode = opened.read_only_mode.or_else(|| {
            pick_read_only_mode_id(&self.flavor.remembered_session_modes(&self.context.launch))
        });
        self.applied_acp_mode = self.default_acp_mode.clone();
        if !opened.available_modes.is_empty() {
            self.flavor
                .on_session_modes_observed(&self.context.launch, &opened.available_modes);
        }
        let parsed = extract_catalog_from_config_options(
            opened.config_options.as_deref(),
            self.supports_vision,
        );
        self.model_config_id = parsed.model_config_id;
        self.thought_config_id = parsed.thought_config_id;
        self.available_thought_levels = parsed.available_thought_levels;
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
        self.saw_available_commands = false;
        let reconciled = self.flavor.reconcile_observed_catalog(
            &self.context.launch,
            ProviderCatalog {
                models: parsed.models,
                slash_commands: Vec::new(),
            },
            self.applied_model_id.as_deref(),
        );
        let mut next_caps = self.negotiated;
        if !reconciled.models.is_empty() {
            next_caps.model_catalog = true;
        }
        if self.model_config_id.is_some() {
            next_caps.hot_switch_model = true;
        }
        if opened.has_mode_switching {
            next_caps.hot_switch_permission = true;
        }
        self.update_negotiated_capabilities(next_caps).await?;
        if !reconciled.models.is_empty() {
            session::emit(
                &self.events,
                "ACP",
                ProviderEvent::CatalogUpdated {
                    models: Some(reconciled.models),
                    slash_commands: None,
                },
            )
            .await
            .map_err(|_| agent_client_protocol::Error::internal_error())?;
        }
        self.session = Some(opened.active);
        Ok(())
    }

    /// Drains initial post-open session updates within a bounded window until `AvailableCommandsUpdate`
    /// arrives so compaction on a freshly spawned or resumed connection observes advertised `/compact`.
    pub(crate) async fn settle_compact_capability_after_open(
        &mut self,
    ) -> Result<bool, agent_client_protocol::Error> {
        let deadline = Instant::now() + ACP_COMPACT_CAPABILITY_SETTLE_TIMEOUT;
        while !self.saw_available_commands && !self.negotiated.compact {
            let Some(active) = self.session.as_mut() else {
                break;
            };
            match timeout_at(deadline, active.read_update()).await {
                Ok(Ok(message)) => {
                    if !self.handle_session_message(message).await? {
                        return Ok(false);
                    }
                }
                Ok(Err(error)) => return Err(error),
                Err(_) => break,
            }
        }
        Ok(true)
    }

    /// Synchronizes ACP session mode, model, and reasoning effort for the incoming turn.
    pub(crate) async fn apply_turn_settings(
        &mut self,
        turn_input: &TurnInput,
    ) -> Result<(), String> {
        self.apply_session_settings(
            turn_input.permission_mode,
            turn_input.model_id.as_deref(),
            turn_input.reasoning_effort.as_deref(),
        )
        .await
    }

    /// Applies permission mode, model, and reasoning effort onto the active ACP session, returning an
    /// explicit error if any requested switch times out, is rejected, or cannot reopen to reset defaults.
    pub(crate) async fn apply_session_settings(
        &mut self,
        permission_mode: PermissionMode,
        model_id: Option<&str>,
        reasoning_effort: Option<&str>,
    ) -> Result<(), String> {
        self.active_permission_mode = permission_mode;
        let requested_model = trim_non_empty(model_id);
        let requested_effort = trim_non_empty(reasoning_effort);
        self.desired_model_id = requested_model.clone();
        self.desired_effort = requested_effort.clone();

        self.sync_acp_session_mode().await?;
        let model_outcome = self.sync_model_option(requested_model.as_deref()).await?;
        let effort_outcome = self.sync_effort_option(requested_effort.as_deref()).await?;

        if model_outcome == ConfigSyncOutcome::NeedsReopenReset
            || effort_outcome == ConfigSyncOutcome::NeedsReopenReset
        {
            self.reopen_to_reset_defaults(requested_model.as_deref(), requested_effort.as_deref())
                .await?;
        }
        Ok(())
    }

    /// Reopens the ACP session via resume/load to restore default config options when RPC reset failed.
    async fn reopen_to_reset_defaults(
        &mut self,
        requested_model: Option<&str>,
        requested_effort: Option<&str>,
    ) -> Result<(), String> {
        let native_id = self
            .session
            .as_ref()
            .map(|s| s.session_id().to_string())
            .ok_or_else(|| {
                "ACP session is not open; cannot reset default configuration".to_string()
            })?;
        let built = self.build_gated_mcp_servers();
        let reopened = restore(
            &self.cx,
            &native_id,
            &self.context.workspace,
            &self.capabilities,
            built.servers,
            self.flavor.handshake_timeout(),
        )
        .await
        .map_err(|err| format!("Failed to reopen ACP session to restore defaults: {err}"))?;
        self.apply_opened_session(reopened, false)
            .await
            .map_err(|err| format!("Failed to apply reopened ACP session configuration: {err}"))?;
        let _ = emit_acp_notices(&self.events, built.notices).await;
        self.sync_acp_session_mode().await?;
        if requested_model.is_some() {
            self.sync_model_option(requested_model).await?;
        }
        if requested_effort.is_some() {
            self.sync_effort_option(requested_effort).await?;
        }
        Ok(())
    }

    /// Applies `SetSessionModeRequest` according to the active flavor's permission-mode mapping.
    async fn sync_acp_session_mode(&mut self) -> Result<(), String> {
        let desired_acp_mode = self.flavor.preferred_acp_session_mode(
            &self.context.launch,
            self.active_permission_mode,
            self.default_acp_mode.as_deref(),
            self.read_only_acp_mode.as_deref(),
        );
        let (Some(open), Some(target_mode)) = (self.session.as_ref(), desired_acp_mode) else {
            return Ok(());
        };
        if self.applied_acp_mode.as_deref() == Some(target_mode.as_str()) {
            return Ok(());
        }
        let switch_timeout = acp_config_switch_timeout(self.flavor.handshake_timeout());
        let req = SetSessionModeRequest::new(
            open.session_id().clone(),
            SessionModeId::from(target_mode.clone()),
        );
        match timeout(switch_timeout, self.cx.send_request(req).block_task()).await {
            Ok(Ok(_)) => {
                self.applied_acp_mode = Some(target_mode);
                Ok(())
            }
            Ok(Err(error)) => Err(format!(
                "ACP rejected permission mode switch ({target_mode}): {error}"
            )),
            Err(_) => Err(format!(
                "ACP permission mode switch ({target_mode}) timed out"
            )),
        }
    }

    /// Applies a model override or restores the recorded session default when `requested` is `None`.
    async fn sync_model_option(
        &mut self,
        requested: Option<&str>,
    ) -> Result<ConfigSyncOutcome, String> {
        self.sync_config_option(true, "model", requested).await
    }

    /// Applies a reasoning-effort override or restores the recorded session default when `requested` is `None`.
    async fn sync_effort_option(
        &mut self,
        requested: Option<&str>,
    ) -> Result<ConfigSyncOutcome, String> {
        self.sync_config_option(false, "reasoning effort", requested)
            .await
    }

    /// Applies one ACP select config option (`model` or `thought_level`) or restores its default.
    async fn sync_config_option(
        &mut self,
        is_model: bool,
        label: &str,
        requested: Option<&str>,
    ) -> Result<ConfigSyncOutcome, String> {
        let (config_id, applied, default_val, overridden) = if is_model {
            (
                self.model_config_id.clone(),
                self.applied_model_id.clone(),
                self.default_model_id.clone(),
                self.model_overridden,
            )
        } else {
            (
                self.thought_config_id.clone(),
                self.applied_effort.clone(),
                self.default_effort.clone(),
                self.effort_overridden,
            )
        };
        let target_val = match requested {
            Some(explicit) => explicit.to_string(),
            None if overridden => match default_val {
                Some(default_item) => default_item,
                None => return Ok(ConfigSyncOutcome::NeedsReopenReset),
            },
            None => return Ok(ConfigSyncOutcome::Applied),
        };
        if applied.as_deref() == Some(target_val.as_str()) {
            if is_model {
                self.model_overridden = requested.is_some();
            } else {
                self.effort_overridden = requested.is_some();
            }
            return Ok(ConfigSyncOutcome::Applied);
        }
        if !is_model && (config_id.is_none() || self.available_thought_levels.is_empty()) {
            if requested.is_some() {
                log::warn!(
                    "ACP: active model does not support reasoning effort; ignoring requested effort '{target_val}'"
                );
            }
            self.applied_effort = None;
            self.effort_overridden = false;
            return Ok(ConfigSyncOutcome::Applied);
        }
        let Some(config_id) = config_id else {
            if requested.is_some() {
                return Err(format!(
                    "Current ACP session does not support switching {label} to {target_val}"
                ));
            }
            return Ok(if overridden {
                ConfigSyncOutcome::NeedsReopenReset
            } else {
                ConfigSyncOutcome::Applied
            });
        };
        let switch_timeout = acp_config_switch_timeout(self.flavor.handshake_timeout());
        let Some(config_options) = send_config_option_switch(
            &self.cx,
            self.session.as_ref().map(|s| s.session_id().clone()),
            label,
            config_id,
            &target_val,
            requested.is_none() && overridden,
            switch_timeout,
        )
        .await?
        else {
            return Ok(ConfigSyncOutcome::NeedsReopenReset);
        };
        if is_model {
            self.applied_model_id = Some(target_val);
            self.model_overridden = requested.is_some();
        } else {
            self.applied_effort = Some(target_val);
            self.effort_overridden = requested.is_some();
        }
        let parsed =
            extract_catalog_from_config_options(Some(&config_options), self.supports_vision);
        self.merge_config_update(parsed).await;
        Ok(ConfigSyncOutcome::Applied)
    }

    /// Merges updated config option identifiers, current values, and catalog models from an ACP response.
    pub(crate) async fn merge_config_update(&mut self, parsed: AcpConfigCatalog) {
        let has_model_snapshot = parsed.model_config_id.is_some();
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
            self.available_thought_levels = parsed.available_thought_levels;
            if let Some(current_effort) = parsed.current_thought_level {
                if !self.effort_overridden && self.default_effort.is_none() {
                    self.default_effort = Some(current_effort.clone());
                }
                self.applied_effort = Some(current_effort);
            }
        } else if has_model_snapshot {
            // The newly active model exposes no `thought_level` config option; clear active effort tracking.
            self.thought_config_id = None;
            self.available_thought_levels.clear();
            self.applied_effort = None;
            self.effort_overridden = false;
        }
        if !parsed.models.is_empty() {
            let reconciled = self.flavor.reconcile_observed_catalog(
                &self.context.launch,
                ProviderCatalog {
                    models: parsed.models,
                    slash_commands: Vec::new(),
                },
                self.applied_model_id.as_deref(),
            );
            if !reconciled.models.is_empty() {
                let _ = session::emit(
                    &self.events,
                    "ACP",
                    ProviderEvent::CatalogUpdated {
                        models: Some(reconciled.models),
                        slash_commands: None,
                    },
                )
                .await;
            }
        }
    }
}

/// Translates Pamu's authorized external MCP servers into native ACP `McpServer` entries.
/// When an ACP/Antigravity peer lacks HTTP MCP capabilities, Pamu's own internal loopback server
/// and Listener A gateway endpoints are automatically bridged via windowless `pamu mcp --http-proxy`
/// Stdio, while unsupported third-party remote HTTP/SSE servers continue emitting notices.
pub(crate) fn build_acp_mcp_servers_with_bridge(
    policy: &SessionMcpPolicy,
    capabilities: &AgentCapabilities,
    bridge_override: Option<&Path>,
) -> BuiltAcpMcpServers {
    let mut servers = Vec::new();
    let mut notices = Vec::new();
    for server in &policy.external_mcp_servers {
        match &server.transport {
            HydratedExternalMcpTransport::Stdio { command, args, env } => {
                let env_vars: Vec<EnvVariable> = env
                    .iter()
                    .map(|entry| EnvVariable::new(entry.name.clone(), entry.value.clone()))
                    .collect();
                let stdio = McpServerStdio::new(server.name.clone(), command.clone())
                    .args(args.clone())
                    .env(env_vars);
                servers.push(McpServer::Stdio(stdio));
            }
            HydratedExternalMcpTransport::StreamableHttp(remote)
                if capabilities.mcp_capabilities.http =>
            {
                let http_headers = remote
                    .resolved_http_headers()
                    .into_iter()
                    .map(|(k, v)| HttpHeader::new(k, v))
                    .collect();
                let http = McpServerHttp::new(server.name.clone(), remote.url.clone())
                    .headers(http_headers);
                servers.push(McpServer::Http(http));
            }
            HydratedExternalMcpTransport::StreamableHttp(remote)
                if is_pamu_loopback_http_server(server, remote) =>
            {
                servers.push(build_pamu_stdio_bridge_entry(
                    &server.name,
                    remote,
                    bridge_override,
                ));
            }
            HydratedExternalMcpTransport::Sse(remote) if capabilities.mcp_capabilities.sse => {
                let http_headers = remote
                    .resolved_http_headers()
                    .into_iter()
                    .map(|(k, v)| HttpHeader::new(k, v))
                    .collect();
                let sse = McpServerSse::new(server.name.clone(), remote.url.clone())
                    .headers(http_headers);
                servers.push(McpServer::Sse(sse));
            }
            HydratedExternalMcpTransport::StreamableHttp(_) => {
                notices.push(ProviderNotice::ExternalMcpTransportUnsupported {
                    server_name: server.name.clone(),
                    transport: "http".into(),
                });
            }
            HydratedExternalMcpTransport::Sse(_) => {
                notices.push(ProviderNotice::ExternalMcpTransportUnsupported {
                    server_name: server.name.clone(),
                    transport: "sse".into(),
                });
            }
        }
    }
    BuiltAcpMcpServers { servers, notices }
}

/// Returns whether `server` targets Pamu's internal loopback MCP server or Listener A gateway.
pub(crate) fn is_pamu_loopback_http_server(
    server: &pamu_provider_api::ResolvedExternalMcpServer,
    remote: &pamu_provider_api::HydratedExternalMcpRemoteTransport,
) -> bool {
    if server.id == INTERNAL_PAMU_MCP_SERVER_ID {
        return true;
    }
    let Some(rest) = remote.url.trim().strip_prefix("http://127.0.0.1:") else {
        return false;
    };
    let Some((port_str, path)) = rest.split_once('/') else {
        return false;
    };
    port_str.parse::<u16>().is_ok()
        && path.starts_with(OUTBOUND_OAUTH_GATEWAY_PREFIX.trim_start_matches('/'))
        && remote
            .effective_bearer_token()
            .is_some_and(|tok| tok.starts_with(OUTBOUND_GATEWAY_TOKEN_PREFIX))
}

/// Builds a windowless `pamu mcp --http-proxy <url>` Stdio ACP MCP entry with loopback `NO_PROXY`
/// and optional `PAMU_MCP_PROXY_TOKEN` credentials.
fn build_pamu_stdio_bridge_entry(
    server_name: &str,
    remote: &pamu_provider_api::HydratedExternalMcpRemoteTransport,
    bridge_override: Option<&Path>,
) -> McpServer {
    let command = bridge_override
        .map(|path| dunce::simplified(path).to_string_lossy().into_owned())
        .or_else(|| {
            pamu_platform::paths::current_executable_path()
                .ok()
                .map(|exe| exe.to_string_lossy().into_owned())
        })
        .unwrap_or_else(|| "pamu".to_string());
    let mut env_vars = Vec::new();
    if let Some(token) = remote.effective_bearer_token() {
        env_vars.push(EnvVariable::new(PAMU_MCP_PROXY_TOKEN_ENV, token));
    }
    let upper = std::env::var("NO_PROXY").ok();
    let lower = std::env::var("no_proxy").ok();
    for (key, val) in
        pamu_platform::http::loopback_no_proxy_env_overrides(upper.as_deref(), lower.as_deref())
    {
        env_vars.push(EnvVariable::new(key, val));
    }
    let stdio = McpServerStdio::new(server_name.to_string(), command)
        .args(vec![
            PAMU_MCP_SUBCOMMAND.to_string(),
            PAMU_MCP_HTTP_PROXY_FLAG.to_string(),
            remote.url.clone(),
        ])
        .env(env_vars);
    McpServer::Stdio(stdio)
}

/// Emits connection-scoped `ProviderNotice` events to the runtime event stream without borrowing `AcpConversation`.
async fn emit_acp_notices(
    events: &mpsc::Sender<ProviderEvent>,
    notices: Vec<ProviderNotice>,
) -> Result<(), agent_client_protocol::Error> {
    for notice in notices {
        session::emit(
            events,
            "ACP",
            ProviderEvent::Notice {
                turn_id: None,
                notice,
            },
        )
        .await
        .map_err(|_| agent_client_protocol::Error::internal_error())?;
    }
    Ok(())
}

/// Executes `session/set_config_option` with bounded timeout without borrowing `AcpConversation` across `.await`.
async fn send_config_option_switch(
    cx: &v1::ConnectionTo<Peer>,
    session_id: Option<v1::schema::SessionId>,
    label: &str,
    config_id: SessionConfigId,
    value: &str,
    allow_reopen_fallback: bool,
    switch_timeout: Duration,
) -> Result<Option<Vec<SessionConfigOption>>, String> {
    let Some(session_id) = session_id else {
        return Err(format!("ACP session is not open; cannot switch {label}"));
    };
    let req = SetSessionConfigOptionRequest::new(
        session_id,
        config_id,
        SessionConfigOptionValue::value_id(value.to_string()),
    );
    match timeout(switch_timeout, cx.send_request(req).block_task()).await {
        Ok(Ok(resp)) => Ok(Some(resp.config_options)),
        Ok(Err(error)) if !allow_reopen_fallback => {
            Err(format!("ACP rejected {label} switch ({value}): {error}"))
        }
        Err(_) if !allow_reopen_fallback => Err(format!("ACP {label} switch ({value}) timed out")),
        _ => Ok(None),
    }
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
    handshake_timeout: Duration,
) -> Result<OpenedAcpSession, agent_client_protocol::Error> {
    timeout(handshake_timeout, async {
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
    handshake_timeout: Duration,
) -> Result<OpenedAcpSession, agent_client_protocol::Error> {
    timeout(handshake_timeout, async {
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
