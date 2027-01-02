//! Codex adapter: connects to `codex app-server` over stdio with version-negotiated JSON-RPC,
//! covering multi-thread reuse, structured reasoning/tool/plan events, approval reverse requests,
//! and native session resume.

mod catalog;
mod events;
mod fork;
mod home;
mod interaction;
mod probe;
mod rpc_client;
mod session;
mod sessions;
mod subagents;
mod text_gen;
mod turn_input;

#[cfg(test)]
mod tests;

pub use home::{AuthFileFingerprint, fingerprint_auth_file, resolve_codex_auth_file_path};

use std::path::PathBuf;

use pamu_provider_api::{
    ForkNativeSessionRequest, ForkNativeSessionResult, NativeSessionHistory, NativeSessionListPage,
    NativeSessionListRequest, NativeSessionOpError, ProviderAdapter, ProviderCatalog,
    ProviderDescription, ProviderError, ProviderFuture, ProviderKind, ProviderSession,
    ProviderStatus, QuotaWindowSlot, ResolvedProviderLaunch, SessionContext, TextGenerationRequest,
    TextGenerationResult,
};

/// Protocol adapter driving OpenAI Codex CLI (`codex app-server`).
pub struct CodexAdapter;

impl ProviderAdapter for CodexAdapter {
    fn description(&self) -> ProviderDescription {
        ProviderDescription {
            id: "codex",
            name: "Codex",
            supports_server_url: false,
            capabilities: ProviderKind::Codex.baseline_capabilities(),
        }
    }

    fn probe(&self, launch: ResolvedProviderLaunch) -> ProviderFuture<ProviderStatus> {
        Box::pin(probe::run_probe(launch))
    }

    fn list_catalog(
        &self,
        workspace: PathBuf,
        launch: ResolvedProviderLaunch,
    ) -> ProviderFuture<Result<ProviderCatalog, ProviderError>> {
        Box::pin(catalog::run_list_catalog(workspace, launch))
    }

    fn fork_native_session(
        &self,
        request: ForkNativeSessionRequest,
        launch: ResolvedProviderLaunch,
    ) -> ProviderFuture<Result<ForkNativeSessionResult, NativeSessionOpError>> {
        Box::pin(fork::run_fork_native_session(request, launch))
    }

    /// Lists top-level Codex native threads via `thread/list`, excluding subagent and ephemeral threads.
    fn list_native_sessions(
        &self,
        request: NativeSessionListRequest,
        launch: ResolvedProviderLaunch,
    ) -> ProviderFuture<Result<NativeSessionListPage, NativeSessionOpError>> {
        Box::pin(sessions::run_list_native_sessions(request, launch))
    }

    /// Reads normalized read-only turn history for one Codex native thread via `thread/read`.
    fn read_native_session_history(
        &self,
        native_session_id: String,
        workspace: Option<PathBuf>,
        launch: ResolvedProviderLaunch,
    ) -> ProviderFuture<Result<NativeSessionHistory, NativeSessionOpError>> {
        Box::pin(sessions::run_read_native_session_history(
            native_session_id,
            workspace,
            launch,
        ))
    }

    fn continuation_identity(&self, launch: &ResolvedProviderLaunch) -> Option<String> {
        Some(home::continuation_identity(launch))
    }

    /// Reads main Codex rate-limit windows via ephemeral `codex app-server` `account/rateLimits/read`
    /// strictly on explicit user refresh (zero tokens, zero background polling).
    fn refresh_quota_windows(
        &self,
        launch: ResolvedProviderLaunch,
    ) -> ProviderFuture<Option<Vec<QuotaWindowSlot>>> {
        Box::pin(probe::refresh_quota_windows(launch))
    }

    /// Reports that Codex overrides native MCP declarations matching configured server names.
    fn overrides_native_mcp_by_name(&self) -> bool {
        true
    }

    fn generate_text(
        &self,
        request: TextGenerationRequest,
        launch: ResolvedProviderLaunch,
    ) -> ProviderFuture<Result<TextGenerationResult, ProviderError>> {
        Box::pin(text_gen::run_generate_text(request, launch))
    }

    fn connect(
        &self,
        context: SessionContext,
    ) -> ProviderFuture<Result<ProviderSession, ProviderError>> {
        Box::pin(session::connect(context))
    }
}
