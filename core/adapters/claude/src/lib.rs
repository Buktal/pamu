//! Claude Code adapter facade wiring `ProviderAdapter` onto the bundled SDK bridge runner,
//! probe, session discovery, and native fork modules.

mod bridge_events;
mod env;
mod fork;
mod mcp_overrides;
mod probe;
mod runner;
mod sessions;
mod text_gen;

#[cfg(test)]
mod tests;

use std::path::PathBuf;

use pamu_provider_api::{
    ExternalSessionLockStatus, ForkNativeSessionRequest, ForkNativeSessionResult,
    NativeSessionHistory, NativeSessionListPage, NativeSessionListRequest, NativeSessionOpError,
    ProviderAdapter, ProviderCatalog, ProviderDescription, ProviderError, ProviderFuture,
    ProviderKind, ProviderSession, ProviderStatus, ResolvedProviderLaunch, SessionContext,
    TextGenerationRequest, TextGenerationResult,
};

pub(crate) use self::runner::{
    check_bridge_file, locate, resolve_claude_binary, resolve_node_runtime_for_launch,
};

/// Protocol adapter driving Anthropic Claude Code via the bundled Agent SDK bridge.
pub struct ClaudeAdapter {
    bridge: PathBuf,
}

impl ClaudeAdapter {
    /// Creates a `ClaudeAdapter` pointing at the bundled `claude-bridge.mjs` script path.
    pub fn new(bridge: PathBuf) -> Self {
        Self { bridge }
    }
}

impl ProviderAdapter for ClaudeAdapter {
    fn description(&self) -> ProviderDescription {
        ProviderDescription {
            id: "claude",
            name: "Claude Code",
            supports_server_url: false,
            capabilities: ProviderKind::Claude.baseline_capabilities(),
        }
    }

    fn probe(&self, launch: ResolvedProviderLaunch) -> ProviderFuture<ProviderStatus> {
        let bridge = self.bridge.clone();
        Box::pin(async move { probe::run_probe(&bridge, launch).await })
    }

    fn list_catalog(
        &self,
        workspace: PathBuf,
        launch: ResolvedProviderLaunch,
    ) -> ProviderFuture<Result<ProviderCatalog, ProviderError>> {
        let bridge = self.bridge.clone();
        Box::pin(async move { runner::run_catalog_probe(&bridge, workspace, launch).await })
    }

    fn fork_native_session(
        &self,
        request: ForkNativeSessionRequest,
        launch: ResolvedProviderLaunch,
    ) -> ProviderFuture<Result<ForkNativeSessionResult, NativeSessionOpError>> {
        let bridge = self.bridge.clone();
        Box::pin(async move { fork::run_fork_native_session(&bridge, request, launch).await })
    }

    /// Lists discoverable Claude Code native sessions via bounded local pre-reads and SDK `listSessions`.
    fn list_native_sessions(
        &self,
        request: NativeSessionListRequest,
        launch: ResolvedProviderLaunch,
    ) -> ProviderFuture<Result<NativeSessionListPage, NativeSessionOpError>> {
        let bridge = self.bridge.clone();
        Box::pin(async move { sessions::run_list_native_sessions(&bridge, request, launch).await })
    }

    /// Reads normalized read-only conversation history for one Claude native session.
    fn read_native_session_history(
        &self,
        native_session_id: String,
        workspace: Option<PathBuf>,
        launch: ResolvedProviderLaunch,
    ) -> ProviderFuture<Result<NativeSessionHistory, NativeSessionOpError>> {
        let bridge = self.bridge.clone();
        Box::pin(async move {
            sessions::run_read_native_session_history(&bridge, native_session_id, workspace, launch)
                .await
        })
    }

    /// Checks whether a Claude native session is held by a live external non-Pamu CLI process.
    fn check_native_session_external_lock(
        &self,
        native_session_id: String,
        _workspace: Option<PathBuf>,
        launch: ResolvedProviderLaunch,
    ) -> ProviderFuture<Result<ExternalSessionLockStatus, NativeSessionOpError>> {
        Box::pin(async move {
            tokio::task::spawn_blocking(move || {
                sessions::check_native_session_external_lock(&native_session_id, &launch)
            })
            .await
            .map_err(|err| NativeSessionOpError::Io(format!("External lock scan failed: {err}")))
        })
    }

    fn continuation_identity(&self, launch: &ResolvedProviderLaunch) -> Option<String> {
        Some(env::continuation_identity(launch))
    }

    /// Runs a stateless, tool-free `claude -p` generation call in an isolated temporary directory.
    fn generate_text(
        &self,
        request: TextGenerationRequest,
        launch: ResolvedProviderLaunch,
    ) -> ProviderFuture<Result<TextGenerationResult, ProviderError>> {
        Box::pin(text_gen::run_generate_text(request, launch))
    }

    /// Returns the effective `CLAUDE_CONFIG_DIR` for per-instance read-only discovery isolation.
    fn native_config_dir(&self, launch: &ResolvedProviderLaunch) -> Option<PathBuf> {
        env::effective_config_dir(launch)
    }

    /// Refreshes Claude quota windows on explicit user request via official `get_usage` probe
    /// with graceful fallback to local `.claude.json` cache (zero tokens, zero background polling).
    fn refresh_quota_windows(
        &self,
        launch: ResolvedProviderLaunch,
    ) -> ProviderFuture<Option<Vec<pamu_provider_api::QuotaWindowSlot>>> {
        let bridge = self.bridge.clone();
        Box::pin(async move { probe::refresh_quota_windows(&bridge, launch).await })
    }

    fn connect(
        &self,
        context: SessionContext,
    ) -> ProviderFuture<Result<ProviderSession, ProviderError>> {
        let bridge = self.bridge.clone();
        Box::pin(async move { runner::connect_bridge(bridge, context).await })
    }
}
