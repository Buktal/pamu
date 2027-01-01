//! ACP adapter: drives ACP v1 stdio agents through pluggable `AcpFlavor` implementations
//! (generic user-configured `GenericLocalFlavor` and external vendor flavor crates such as
//! `pamu-adapter-antigravity`), with dynamic capability negotiation after `initialize` and session setup.

mod catalog;
mod elicitation;
mod ephemeral;
mod events;
pub mod flavor;
mod fork;
mod policy;
mod session;
mod session_config;
mod sessions;
mod text_gen;
mod transport;

#[cfg(test)]
mod tests;

use std::{path::PathBuf, sync::Arc, time::Duration};

use pamu_adapter_support::{session as support_session, stdio::spawn_piped};
use pamu_provider_api::{
    ForkNativeSessionRequest, ForkNativeSessionResult, NativeSessionHistory, NativeSessionListPage,
    NativeSessionListRequest, NativeSessionOpError, ProviderAdapter, ProviderAuthStatus,
    ProviderCatalog, ProviderDescription, ProviderError, ProviderFuture, ProviderSession,
    ProviderStatus, ResolvedProviderLaunch, SessionContext, TextGenerationRequest,
    TextGenerationResult,
};

pub use flavor::{
    AcpFlavor, GENERIC_ACP_BASELINE_CAPABILITIES, GenericLocalFlavor, ResolvedAcpCommand,
    build_initialize_request, negotiate_initialize_capabilities,
};

/// Default handshake timeout shared across generic ACP session setup and probes.
pub(crate) fn default_handshake_timeout() -> Duration {
    pamu_platform::process::bounded_timeout_from_env(
        "PAMU_ACP_HANDSHAKE_TIMEOUT_SECS",
        Duration::from_secs(30),
        Duration::from_secs(pamu_platform::process::MAX_PROBE_TIMEOUT_SECS),
    )
}

/// Protocol adapter driving an ACP v1 agent over stdio JSON-RPC via a configured `AcpFlavor`.
pub struct AcpAdapter {
    flavor: Arc<dyn AcpFlavor>,
    mcp_stdio_bridge: Option<PathBuf>,
}

impl AcpAdapter {
    /// Creates an ACP adapter backed by a specific `AcpFlavor` implementation.
    pub fn new(flavor: Arc<dyn AcpFlavor>) -> Self {
        Self {
            flavor,
            mcp_stdio_bridge: None,
        }
    }

    /// Creates the generic ACP adapter supporting arbitrary user-configured local commands.
    pub fn generic() -> Self {
        Self::new(Arc::new(GenericLocalFlavor))
    }

    /// Overrides the executable invoked as `<cmd> mcp --http-proxy <url>` when automatically
    /// bridging Pamu loopback HTTP MCP servers for Stdio-only ACP peers.
    pub fn with_mcp_stdio_bridge(mut self, command: PathBuf) -> Self {
        self.mcp_stdio_bridge = Some(command);
        self
    }
}

impl ProviderAdapter for AcpAdapter {
    fn description(&self) -> ProviderDescription {
        ProviderDescription {
            id: self.flavor.id(),
            name: self.flavor.name(),
            supports_server_url: false,
            capabilities: self.flavor.baseline_capabilities(),
        }
    }

    fn probe(&self, launch: ResolvedProviderLaunch) -> ProviderFuture<ProviderStatus> {
        self.flavor.probe(launch)
    }

    fn authenticate(
        &self,
        method_id: String,
        launch: ResolvedProviderLaunch,
    ) -> ProviderFuture<Result<ProviderAuthStatus, ProviderError>> {
        let flavor = self.flavor.clone();
        Box::pin(async move {
            let resolved = flavor.resolve_command(&launch)?;
            flavor::authenticate_via_acp(
                &resolved,
                &method_id,
                flavor.handshake_timeout(),
                &launch.runtime.secret_values,
            )
            .await
        })
    }

    fn list_catalog(
        &self,
        workspace: std::path::PathBuf,
        launch: ResolvedProviderLaunch,
    ) -> ProviderFuture<Result<ProviderCatalog, ProviderError>> {
        if let Some(custom) = self.flavor.list_catalog(workspace.clone(), launch.clone()) {
            return custom;
        }
        let flavor = self.flavor.clone();
        Box::pin(async move { catalog::run_list_catalog(flavor.as_ref(), workspace, launch).await })
    }

    fn load_cached_catalog(&self, launch: &ResolvedProviderLaunch) -> Option<ProviderCatalog> {
        self.flavor.load_cached_catalog(launch)
    }

    fn persists_instance_catalog_cache(&self) -> bool {
        self.flavor.persists_instance_catalog_cache()
    }

    fn requires_strict_mcp_tool_schema(&self) -> bool {
        self.flavor.requires_strict_mcp_tool_schema()
    }

    fn native_config_dir(&self, launch: &ResolvedProviderLaunch) -> Option<std::path::PathBuf> {
        self.flavor.native_config_dir(launch)
    }

    fn fork_native_session(
        &self,
        request: ForkNativeSessionRequest,
        launch: ResolvedProviderLaunch,
    ) -> ProviderFuture<Result<ForkNativeSessionResult, NativeSessionOpError>> {
        let flavor = self.flavor.clone();
        Box::pin(
            async move { fork::run_fork_native_session(flavor.as_ref(), request, launch).await },
        )
    }

    /// Lists discoverable native ACP sessions when `initialize` advertises `session/list` and restore support.
    fn list_native_sessions(
        &self,
        request: NativeSessionListRequest,
        launch: ResolvedProviderLaunch,
    ) -> ProviderFuture<Result<NativeSessionListPage, NativeSessionOpError>> {
        let flavor = self.flavor.clone();
        Box::pin(async move {
            sessions::run_list_native_sessions(flavor.as_ref(), request, launch).await
        })
    }

    /// Reads replayed read-only history for one ACP session via `session/load` when supported.
    fn read_native_session_history(
        &self,
        native_session_id: String,
        workspace: Option<std::path::PathBuf>,
        launch: ResolvedProviderLaunch,
    ) -> ProviderFuture<Result<NativeSessionHistory, NativeSessionOpError>> {
        let flavor = self.flavor.clone();
        Box::pin(async move {
            sessions::run_read_native_session_history(
                flavor.as_ref(),
                native_session_id,
                workspace,
                launch,
            )
            .await
        })
    }

    /// Delegates optional on-demand quota window refresh to the active ACP flavor.
    fn refresh_quota_windows(
        &self,
        launch: ResolvedProviderLaunch,
    ) -> ProviderFuture<Option<Vec<pamu_provider_api::QuotaWindowSlot>>> {
        match self.flavor.refresh_quota_windows(launch) {
            Some(fut) => fut,
            None => Box::pin(async { None }),
        }
    }

    /// Runs a stateless, tool-rejected ACP generation call inside an empty temporary directory.
    fn generate_text(
        &self,
        request: TextGenerationRequest,
        launch: ResolvedProviderLaunch,
    ) -> ProviderFuture<Result<TextGenerationResult, ProviderError>> {
        let flavor = self.flavor.clone();
        Box::pin(async move { text_gen::run_generate_text(flavor.as_ref(), request, launch).await })
    }

    fn connect(
        &self,
        context: SessionContext,
    ) -> ProviderFuture<Result<ProviderSession, ProviderError>> {
        let flavor = self.flavor.clone();
        let mcp_stdio_bridge = self.mcp_stdio_bridge.clone();
        Box::pin(async move {
            let resolved = flavor.resolve_command(&context.launch)?;
            let temp_guard = resolved.temp_guard.clone();
            let command = flavor::build_spawn_command(&resolved, Some(&context.workspace))
                .map_err(ProviderError::ConnectionFailed)?;
            let (child, stdin, stdout, stderr) =
                spawn_piped(command).map_err(ProviderError::ConnectionFailed)?;
            let (session, input, output) = support_session::session_channels();
            tokio::spawn(transport::run(
                child,
                stdin,
                stdout,
                stderr,
                flavor,
                mcp_stdio_bridge,
                context,
                input,
                output,
                temp_guard,
            ));
            Ok(session)
        })
    }
}
