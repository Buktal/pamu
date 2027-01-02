//! Pi adapter: connects to `pi --mode rpc` over stdio, validating custom launch arguments,
//! materializing the embedded 4-tier approval extension atomically before launch, discovering
//! models and slash commands on demand, and driving native session file resume.

mod catalog;
mod events;
mod extension;
mod fork;
mod interaction;
pub(crate) mod launch;
mod launch_args;
mod mcp_config;
pub(crate) mod session;
pub(crate) mod sessions;
mod text_gen;
mod turn;

#[cfg(test)]
mod tests;

use std::path::PathBuf;

use pamu_provider_api::{
    ForkNativeSessionRequest, ForkNativeSessionResult, NativeSessionHistory, NativeSessionListPage,
    NativeSessionListRequest, NativeSessionOpError, ProviderAdapter, ProviderCatalog,
    ProviderDescription, ProviderError, ProviderFuture, ProviderKind, ProviderSession,
    ProviderStatus, ResolvedProviderLaunch, SessionContext, TextGenerationRequest,
    TextGenerationResult,
};

pub(crate) use self::extension::materialize_extension;
pub(crate) use self::launch::locate_for_launch;

/// Environment variable passing Pamu's active `PermissionMode` (`read_only` | `ask` | `auto_edit` | `full_access`) into `extension.js`.
pub(crate) const PERMISSION_MODE_ENV: &str = "PAMU_PI_PERMISSION_MODE";

/// Environment variable passing the canonical thread workspace root into `extension.js` for `auto_edit` boundary checks.
pub(crate) const WORKSPACE_ROOT_ENV: &str = "PAMU_PI_WORKSPACE";

/// Maximum per-image and cumulative inline byte budgets for Pi `prompt` RPC `images` attachments.
pub(crate) const PI_MAX_INLINE_IMAGE_BYTES: u64 = 10 * 1024 * 1024;
pub(crate) const PI_MAX_INLINE_TOTAL_BYTES: u64 = 20 * 1024 * 1024;

/// Protocol adapter driving the Pi coding agent CLI (`pi --mode rpc`).
pub struct PiAdapter;

impl ProviderAdapter for PiAdapter {
    /// Returns Pi's static identity and verified baseline capabilities.
    fn description(&self) -> ProviderDescription {
        ProviderDescription {
            id: "pi",
            name: "Pi",
            supports_server_url: false,
            capabilities: ProviderKind::Pi.baseline_capabilities(),
        }
    }

    /// Probes Pi CLI availability, auth readiness, and validates custom `launch_args` before launching.
    fn probe(&self, launch: ResolvedProviderLaunch) -> ProviderFuture<ProviderStatus> {
        Box::pin(launch::run_probe(launch))
    }

    /// Discovers Pi's available models and native slash commands on demand via ephemeral RPC.
    fn list_catalog(
        &self,
        workspace: PathBuf,
        launch: ResolvedProviderLaunch,
    ) -> ProviderFuture<Result<ProviderCatalog, ProviderError>> {
        Box::pin(catalog::run_list_catalog(workspace, launch))
    }

    /// Forks a Pi native session file immediately via isolated copy + short-lived RPC `get_entries`/`fork`.
    fn fork_native_session(
        &self,
        request: ForkNativeSessionRequest,
        launch: ResolvedProviderLaunch,
    ) -> ProviderFuture<Result<ForkNativeSessionResult, NativeSessionOpError>> {
        Box::pin(fork::run_fork_native_session(request, launch))
    }

    /// Lists local Pi `.jsonl` sessions with bounded 16-line / 64 KiB metadata pre-reads.
    fn list_native_sessions(
        &self,
        request: NativeSessionListRequest,
        launch: ResolvedProviderLaunch,
    ) -> ProviderFuture<Result<NativeSessionListPage, NativeSessionOpError>> {
        Box::pin(sessions::run_list_native_sessions(request, launch))
    }

    /// Reads the active linear main branch of one Pi tree `.jsonl` session file.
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

    /// Returns a deterministic native session store identity key for a Pi instance.
    fn continuation_identity(&self, launch: &ResolvedProviderLaunch) -> Option<String> {
        Some(fork::continuation_identity(launch))
    }

    /// Runs a stateless, tool-free Pi RPC generation call inside an empty temporary directory.
    fn generate_text(
        &self,
        request: TextGenerationRequest,
        launch: ResolvedProviderLaunch,
    ) -> ProviderFuture<Result<TextGenerationResult, ProviderError>> {
        Box::pin(text_gen::run_generate_text(request, launch))
    }

    /// Spawns a Pi RPC subprocess with validated launch arguments, instance env, and embedded extension.
    fn connect(
        &self,
        context: SessionContext,
    ) -> ProviderFuture<Result<ProviderSession, ProviderError>> {
        Box::pin(launch::run_connect(context))
    }
}
