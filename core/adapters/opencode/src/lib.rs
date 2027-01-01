//! OpenCode 2.x native HTTP/SSE adapter: spawns and shares `opencode serve` across local
//! instance threads or connects to a remote 2.x server with Basic Auth, explicitly rejecting
//! legacy OpenCode 1.x binaries and servers with upgrade guidance.

mod catalog;
mod events;
mod fork;
mod http;
mod interaction;
mod local_server;
mod session;
mod sessions;
mod sse;
mod subagents;
mod text_gen;

#[cfg(test)]
mod tests;

use std::{path::PathBuf, sync::Arc};

use local_server::LocalServers;
use pamu_adapter_support::session as support_session;
use pamu_provider_api::{
    ForkNativeSessionRequest, ForkNativeSessionResult, NativeSessionHistory, NativeSessionListPage,
    NativeSessionListRequest, NativeSessionOpError, ProviderAdapter, ProviderCatalog,
    ProviderConfig, ProviderDescription, ProviderError, ProviderEvent, ProviderFuture,
    ProviderKind, ProviderLaunchSpec, ProviderSession, ProviderStatus, ResolvedProviderLaunch,
    SessionContext, TextGenerationRequest, TextGenerationResult, WorkspaceBinding,
};
pub(crate) use session::mcp::RemoteMcpRegistry;

/// Per-image inline byte cap advertised by OpenCode 2.x (10 MiB).
pub(crate) const OPENCODE_MAX_INLINE_IMAGE_BYTES: u64 = 10 * 1024 * 1024;

/// Cumulative per-turn inline image byte cap advertised by OpenCode 2.x (20 MiB).
pub(crate) const OPENCODE_MAX_INLINE_TOTAL_BYTES: u64 = 20 * 1024 * 1024;

/// Protocol adapter exclusively targeting OpenCode 2.x over native HTTP and SSE.
#[derive(Default)]
pub struct OpenCodeAdapter {
    local_servers: Arc<LocalServers>,
    remote_mcp_registry: Arc<RemoteMcpRegistry>,
}

impl ProviderAdapter for OpenCodeAdapter {
    fn description(&self) -> ProviderDescription {
        ProviderDescription {
            id: "opencode",
            name: "OpenCode",
            supports_server_url: true,
            capabilities: ProviderKind::OpenCode.baseline_capabilities(),
        }
    }

    /// Normalizes and validates OpenCode server URLs across both `provider_config` and top-level `server_url`.
    fn normalize_settings(
        &self,
        mut spec: ProviderLaunchSpec,
    ) -> Result<ProviderLaunchSpec, ProviderError> {
        let Some(raw_url) = http::effective_server_url(&spec).map(ToOwned::to_owned) else {
            spec.server_url = None;
            if let Some(ProviderConfig::OpenCode(cfg)) = spec.provider_config.as_mut() {
                cfg.server_url = None;
            }
            return Ok(spec);
        };
        let normalized: String = http::parse_server_url(&raw_url)
            .map_err(ProviderError::InvalidServerUrl)?
            .into();
        spec.server_url = Some(normalized.clone());
        if let Some(ProviderConfig::OpenCode(cfg)) = spec.provider_config.as_mut() {
            cfg.server_url = Some(normalized);
        }
        Ok(spec)
    }

    /// Remote OpenCode servers interpret workspace paths remotely; local servers use canonical local paths.
    fn workspace_binding(&self, spec: &ProviderLaunchSpec) -> WorkspaceBinding {
        match http::effective_server_url(spec) {
            Some(_) => WorkspaceBinding::Remote,
            None => WorkspaceBinding::Local,
        }
    }

    /// Reports that OpenCode overrides native MCP declarations matching configured server names.
    fn overrides_native_mcp_by_name(&self) -> bool {
        true
    }

    /// Runs a stateless, tool-denied ephemeral OpenCode 2.x generation session and deletes it on exit.
    fn generate_text(
        &self,
        request: TextGenerationRequest,
        launch: ResolvedProviderLaunch,
    ) -> ProviderFuture<Result<TextGenerationResult, ProviderError>> {
        let servers = Arc::clone(&self.local_servers);
        Box::pin(text_gen::run_generate_text(request, launch, servers))
    }

    /// Immediately drains any idle retained local `opencode serve` processes on runtime shutdown.
    fn shutdown(&self) -> ProviderFuture<()> {
        let servers = Arc::clone(&self.local_servers);
        Box::pin(async move {
            servers.shutdown();
        })
    }

    /// Probes local CLI or remote server availability, auth readiness, and rejects OpenCode 1.x with upgrade diagnostics.
    fn probe(&self, launch: ResolvedProviderLaunch) -> ProviderFuture<ProviderStatus> {
        Box::pin(async move {
            let result = if let Some(url) = http::effective_server_url(&launch.spec) {
                match http::Endpoint::external(
                    url,
                    launch.runtime.server_password.as_deref(),
                    &launch.runtime.secret_values,
                ) {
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
                match local_server::probe_local_cli(&launch).await {
                    Ok((path, version)) => {
                        let auth = if let Some(endpoint_result) =
                            pamu_adapter_support::auth::resolve_multi_provider_api_endpoint(
                                &launch.runtime.environment,
                                false,
                            ) {
                            match endpoint_result {
                                Ok(endpoint) => {
                                    pamu_adapter_support::auth::probe_api_endpoint_auth(
                                        &endpoint,
                                        &launch.runtime.secret_values,
                                    )
                                    .await
                                }
                                Err(error) => {
                                    pamu_provider_api::ProviderAuthStatus::Unauthenticated {
                                        detail: Some(error.to_string()),
                                    }
                                }
                            }
                        } else {
                            local_server::inspect_local_auth(&launch)
                        };
                        Ok((version, Some(path), auth))
                    }
                    Err(error) => Err(error),
                }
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
        launch: ResolvedProviderLaunch,
    ) -> ProviderFuture<Result<ProviderCatalog, ProviderError>> {
        let servers = self.local_servers.clone();
        Box::pin(async move { catalog::run_list_catalog(&servers, workspace, launch).await })
    }

    /// Forks an OpenCode 2.x native session immediately, relocating across directories when requested.
    fn fork_native_session(
        &self,
        request: ForkNativeSessionRequest,
        launch: ResolvedProviderLaunch,
    ) -> ProviderFuture<Result<ForkNativeSessionResult, NativeSessionOpError>> {
        let servers = self.local_servers.clone();
        Box::pin(async move { fork::run_fork_native_session(&servers, request, launch).await })
    }

    /// Lists top-level OpenCode 2.x native sessions (`GET /api/session?parentID=null`).
    fn list_native_sessions(
        &self,
        request: NativeSessionListRequest,
        launch: ResolvedProviderLaunch,
    ) -> ProviderFuture<Result<NativeSessionListPage, NativeSessionOpError>> {
        let servers = self.local_servers.clone();
        Box::pin(async move { sessions::run_list_native_sessions(&servers, request, launch).await })
    }

    /// Reads normalized read-only history for one OpenCode 2.x native session (`GET /api/session/{id}/message`).
    fn read_native_session_history(
        &self,
        native_session_id: String,
        workspace: Option<PathBuf>,
        launch: ResolvedProviderLaunch,
    ) -> ProviderFuture<Result<NativeSessionHistory, NativeSessionOpError>> {
        let servers = self.local_servers.clone();
        Box::pin(async move {
            sessions::run_read_native_session_history(
                &servers,
                native_session_id,
                workspace,
                launch,
            )
            .await
        })
    }

    /// Returns a deterministic store identity key for local or remote OpenCode 2.x instances.
    fn continuation_identity(&self, launch: &ResolvedProviderLaunch) -> Option<String> {
        Some(fork::continuation_identity(launch))
    }

    /// Opens or resumes an OpenCode 2.x session and spawns its bidirectional command/SSE driver task.
    fn connect(
        &self,
        context: SessionContext,
    ) -> ProviderFuture<Result<ProviderSession, ProviderError>> {
        let servers = self.local_servers.clone();
        let remote_mcp_registry = self.remote_mcp_registry.clone();
        Box::pin(async move {
            let (session, input, output) = support_session::session_channels();
            tokio::spawn(async move {
                let result =
                    match session::open(context, output.clone(), &servers, &remote_mcp_registry)
                        .await
                    {
                        Ok((mut session, _server)) => session.run(input).await,
                        Err(reason) => Err(reason),
                    };
                let reason = result
                    .err()
                    .unwrap_or_else(|| "OpenCode session closed".into());
                let _ = output.send(ProviderEvent::Disconnected { reason }).await;
            });
            Ok(session)
        })
    }
}
