//! OpenCode 2.x native HTTP/SSE adapter: spawns and shares `opencode serve` across local
//! instance threads or connects to a remote 2.x server with Basic Auth, explicitly rejecting
//! legacy OpenCode 1.x binaries and servers with upgrade guidance.

mod catalog;
mod events;
mod fork;
mod http;
mod interaction;
mod local_server;
mod policy;
mod session;
mod sessions;
mod sse;
mod subagents;

#[cfg(test)]
mod tests;

use std::{path::PathBuf, sync::Arc};

use pamu_adapter_support::session as support_session;
use pamu_provider_api::{
    ForkNativeSessionRequest, ForkNativeSessionResult, NativeSessionHistory, NativeSessionListPage,
    NativeSessionListRequest, NativeSessionOpError, ProviderAdapter, ProviderCapabilities,
    ProviderCatalog, ProviderDescription, ProviderDriverConfig, ProviderEvent, ProviderFuture,
    ProviderSession, ProviderSettings, ProviderStatus, SessionContext, WorkspaceBinding,
};

use local_server::LocalServers;

/// Per-image inline byte cap advertised by OpenCode 2.x (10 MiB).
pub(crate) const OPENCODE_MAX_INLINE_IMAGE_BYTES: u64 = 10 * 1024 * 1024;

/// Cumulative per-turn inline image byte cap advertised by OpenCode 2.x (20 MiB).
pub(crate) const OPENCODE_MAX_INLINE_TOTAL_BYTES: u64 = 20 * 1024 * 1024;

/// Protocol adapter exclusively targeting OpenCode 2.x over native HTTP and SSE.
#[derive(Default)]
pub struct OpenCodeAdapter {
    local_servers: Arc<LocalServers>,
}

impl ProviderAdapter for OpenCodeAdapter {
    fn description(&self) -> ProviderDescription {
        ProviderDescription {
            id: "opencode",
            name: "OpenCode",
            supports_server_url: true,
            capabilities: ProviderCapabilities {
                text_streaming: true,
                tool_progress: true,
                interrupt: true,
                approval: true,
                question: true,
                resume: true,
                image_inline: true,
                pdf_inline: false,
                max_inline_attachment_bytes: Some(OPENCODE_MAX_INLINE_IMAGE_BYTES),
                max_inline_total_bytes: Some(OPENCODE_MAX_INLINE_TOTAL_BYTES),
                model_catalog: true,
                slash_commands: true,
                hot_switch_model: true,
                hot_switch_permission: true,
                compact: true,
                compact_custom_instructions: false,
                fork_session: true,
                fork_at_turn: true,
                list_native_sessions: true,
                subagents: true,
                subagent_cancel: false,
                context_usage: true,
                dynamic_capabilities: false,
            },
        }
    }

    /// Normalizes and validates OpenCode server URLs across both `driver_config` and top-level `server_url`.
    fn normalize_settings(
        &self,
        mut settings: ProviderSettings,
    ) -> Result<ProviderSettings, String> {
        let Some(raw_url) = http::effective_server_url(&settings).map(ToOwned::to_owned) else {
            settings.server_url = None;
            if let Some(ProviderDriverConfig::OpenCode(cfg)) = settings.driver_config.as_mut() {
                cfg.server_url = None;
            }
            return Ok(settings);
        };
        let normalized: String = http::parse_server_url(&raw_url)?.into();
        settings.server_url = Some(normalized.clone());
        if let Some(ProviderDriverConfig::OpenCode(cfg)) = settings.driver_config.as_mut() {
            cfg.server_url = Some(normalized);
        }
        Ok(settings)
    }

    /// Remote OpenCode servers interpret workspace paths remotely; local servers use canonical local paths.
    fn workspace_binding(&self, settings: &ProviderSettings) -> WorkspaceBinding {
        match http::effective_server_url(settings) {
            Some(_) => WorkspaceBinding::Remote,
            None => WorkspaceBinding::Local,
        }
    }

    /// Probes local CLI or remote server availability, auth readiness, and rejects OpenCode 1.x with upgrade diagnostics.
    fn probe(&self, settings: ProviderSettings) -> ProviderFuture<ProviderStatus> {
        Box::pin(async move {
            let result = if let Some(url) = http::effective_server_url(&settings) {
                match http::Endpoint::external(url, settings.runtime.server_password.as_deref()) {
                    Ok(endpoint) => match endpoint.probe_v2_version().await {
                        Ok(version) => {
                            let auth = endpoint.probe_auth_status().await;
                            Ok((version, None, auth))
                        }
                        Err(error) => Err(error),
                    },
                    Err(error) => Err(http::ProbeError::message(error)),
                }
            } else {
                local_server::probe_local_cli(&settings)
                    .await
                    .map(|(path, version)| {
                        let auth = local_server::inspect_local_auth(&settings);
                        (version, Some(path), auth)
                    })
            };

            match result {
                Ok((version, executable_path, auth)) => {
                    ProviderStatus::available(version, executable_path, auth)
                }
                Err(error) => ProviderStatus::Unavailable {
                    kind: error.kind,
                    reason: error.message,
                    diagnostics: error.diagnostics,
                },
            }
        })
    }

    /// Queries OpenCode 2.x models, provider display names, and native slash commands on demand.
    fn list_catalog(
        &self,
        workspace: PathBuf,
        settings: ProviderSettings,
    ) -> ProviderFuture<Result<ProviderCatalog, String>> {
        let servers = self.local_servers.clone();
        Box::pin(async move { catalog::run_list_catalog(&servers, workspace, settings).await })
    }

    /// Forks an OpenCode 2.x native session immediately, relocating across directories when requested.
    fn fork_native_session(
        &self,
        request: ForkNativeSessionRequest,
        settings: ProviderSettings,
    ) -> ProviderFuture<Result<ForkNativeSessionResult, NativeSessionOpError>> {
        let servers = self.local_servers.clone();
        Box::pin(async move { fork::run_fork_native_session(&servers, request, settings).await })
    }

    /// Lists top-level OpenCode 2.x native sessions (`GET /api/session?parentID=null`).
    fn list_native_sessions(
        &self,
        request: NativeSessionListRequest,
        settings: ProviderSettings,
    ) -> ProviderFuture<Result<NativeSessionListPage, NativeSessionOpError>> {
        let servers = self.local_servers.clone();
        Box::pin(
            async move { sessions::run_list_native_sessions(&servers, request, settings).await },
        )
    }

    /// Reads normalized read-only history for one OpenCode 2.x native session (`GET /api/session/{id}/message`).
    fn read_native_session_history(
        &self,
        native_session: String,
        workspace: Option<PathBuf>,
        settings: ProviderSettings,
    ) -> ProviderFuture<Result<NativeSessionHistory, NativeSessionOpError>> {
        let servers = self.local_servers.clone();
        Box::pin(async move {
            sessions::run_read_native_session_history(&servers, native_session, workspace, settings)
                .await
        })
    }

    /// Returns a deterministic store identity key for local or remote OpenCode 2.x instances.
    fn continuation_identity(&self, settings: &ProviderSettings) -> Option<String> {
        Some(fork::continuation_identity(settings))
    }

    /// Opens or resumes an OpenCode 2.x session and spawns its bidirectional command/SSE driver task.
    fn connect(&self, context: SessionContext) -> ProviderFuture<Result<ProviderSession, String>> {
        let servers = self.local_servers.clone();
        Box::pin(async move {
            let (session, input, output) = support_session::session_channels();
            tokio::spawn(async move {
                let result = match session::open(context, output.clone(), &servers).await {
                    Ok((mut session, _server)) => session.run(input).await,
                    Err(reason) => Err(reason),
                };
                let reason = result.err().unwrap_or_else(|| "OpenCode 会话已关闭".into());
                let _ = output.send(ProviderEvent::Disconnected { reason }).await;
            });
            Ok(session)
        })
    }
}
