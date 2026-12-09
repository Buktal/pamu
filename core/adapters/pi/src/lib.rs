//! Pi adapter: connects to `pi --mode rpc` over stdio, validating custom launch arguments,
//! materializing the embedded 4-tier approval extension atomically before launch, discovering
//! models and slash commands on demand, and driving native session file resume.

mod catalog;
mod events;
mod fork;
mod interaction;
mod launch_args;
mod session;
mod sessions;
mod turn;

#[cfg(test)]
mod tests;

use std::{
    collections::hash_map::DefaultHasher,
    hash::{Hash, Hasher},
    path::{Path, PathBuf},
    sync::OnceLock,
};

use uuid::Uuid;

use pamu_adapter_support::{
    process::{self, CliProbeError, JsonProcess},
    session as support_session,
};
use pamu_provider_api::{
    ForkNativeSessionRequest, ForkNativeSessionResult, NativeSessionHistory, NativeSessionListPage,
    NativeSessionListRequest, NativeSessionOpError, ProviderAdapter, ProviderAuthStatus,
    ProviderCapabilities, ProviderCatalog, ProviderDescription, ProviderDiagnosticItem,
    ProviderDiagnosticSeverity, ProviderFuture, ProviderSession, ProviderSettings, ProviderStatus,
    ProviderUnavailableKind, SessionContext,
};

use self::launch_args::{apply_instance_environment, pi_config, resolve_settings_launch_args};

/// Embedded approval extension materialized into the temp directory and injected via `--extension`.
const EXTENSION_SOURCE: &str = include_str!("extension.js");

/// Environment variable passing Pamu's active `PermissionMode` (`read_only` | `ask` | `auto_edit` | `full_access`) into `extension.js`.
pub(crate) const PERMISSION_MODE_ENV: &str = "PAMU_PI_PERMISSION_MODE";

/// Environment variable passing the canonical thread workspace root into `extension.js` for `auto_edit` boundary checks.
pub(crate) const WORKSPACE_ROOT_ENV: &str = "PAMU_PI_WORKSPACE";

/// Diagnostic code emitted when user-configured Pi `launch_args` fail pre-flight validation.
const DIAGNOSTIC_INVALID_LAUNCH_ARGS: &str = "pi_invalid_launch_args";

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
            capabilities: ProviderCapabilities {
                text_streaming: true,
                tool_progress: true,
                interrupt: true,
                approval: true,
                question: true,
                resume: true,
                image_inline: true,
                pdf_inline: false,
                max_inline_attachment_bytes: Some(PI_MAX_INLINE_IMAGE_BYTES),
                max_inline_total_bytes: Some(PI_MAX_INLINE_TOTAL_BYTES),
                model_catalog: true,
                slash_commands: true,
                hot_switch_model: true,
                // Permission mode is bound at process launch so the embedded extension enforces an immutable policy.
                hot_switch_permission: false,
                compact: true,
                compact_custom_instructions: true,
                fork_session: true,
                fork_at_turn: true,
                list_native_sessions: true,
                subagents: true,
                subagent_cancel: false,
                inject_history: false,
                context_usage: true,
                dynamic_capabilities: false,
            },
        }
    }

    /// Probes Pi CLI availability and validates custom `launch_args` before launching.
    fn probe(&self, settings: ProviderSettings) -> ProviderFuture<ProviderStatus> {
        Box::pin(async move {
            if let Err(reason) = resolve_settings_launch_args(&settings) {
                return ProviderStatus::Unavailable {
                    kind: ProviderUnavailableKind::Other,
                    reason: reason.clone(),
                    diagnostics: Some(vec![ProviderDiagnosticItem {
                        code: DIAGNOSTIC_INVALID_LAUNCH_ARGS.into(),
                        severity: ProviderDiagnosticSeverity::Error,
                        summary: reason,
                        detail: None,
                    }]),
                };
            }
            let result: Result<_, CliProbeError> = async {
                let path = locate(&settings)?;
                let mut command = process::cli_command(&path)?;
                apply_instance_environment(&mut command, &settings);
                let version = process::read_version(command, "Pi").await?;
                Ok((path, version))
            }
            .await;
            match result {
                Ok((executable_path, version)) => ProviderStatus::available(
                    version,
                    Some(executable_path),
                    ProviderAuthStatus::Unknown { detail: None },
                ),
                Err(error) => ProviderStatus::unavailable_kind(error.kind, error.message),
            }
        })
    }

    /// Discovers Pi's available models and native slash commands on demand via ephemeral RPC.
    fn list_catalog(
        &self,
        workspace: PathBuf,
        settings: ProviderSettings,
    ) -> ProviderFuture<Result<ProviderCatalog, String>> {
        Box::pin(catalog::run_list_catalog(workspace, settings))
    }

    /// Forks a Pi native session file immediately via isolated copy + short-lived RPC `get_entries`/`fork`.
    fn fork_native_session(
        &self,
        request: ForkNativeSessionRequest,
        settings: ProviderSettings,
    ) -> ProviderFuture<Result<ForkNativeSessionResult, NativeSessionOpError>> {
        Box::pin(fork::run_fork_native_session(request, settings))
    }

    /// Lists local Pi `.jsonl` sessions with bounded 16-line / 64 KiB metadata pre-reads.
    fn list_native_sessions(
        &self,
        request: NativeSessionListRequest,
        settings: ProviderSettings,
    ) -> ProviderFuture<Result<NativeSessionListPage, NativeSessionOpError>> {
        Box::pin(sessions::run_list_native_sessions(request, settings))
    }

    /// Reads the active linear main branch of one Pi tree `.jsonl` session file.
    fn read_native_session_history(
        &self,
        native_session: String,
        workspace: Option<PathBuf>,
        settings: ProviderSettings,
    ) -> ProviderFuture<Result<NativeSessionHistory, NativeSessionOpError>> {
        Box::pin(sessions::run_read_native_session_history(
            native_session,
            workspace,
            settings,
        ))
    }

    /// Returns a deterministic native session store identity key for a Pi instance.
    fn continuation_identity(&self, settings: &ProviderSettings) -> Option<String> {
        Some(fork::continuation_identity(settings))
    }

    /// Spawns a Pi RPC subprocess with validated launch arguments, instance env, and embedded extension.
    fn connect(&self, context: SessionContext) -> ProviderFuture<Result<ProviderSession, String>> {
        Box::pin(async move {
            let launch_args = resolve_settings_launch_args(&context.settings)?;
            if let Some(native_session) = context.native_session.as_deref()
                && !Path::new(native_session).is_file()
            {
                return Err(format!("Pi 原生会话文件不存在或无法访问：{native_session}"));
            }
            let path = locate(&context.settings)?;
            let extension = materialize_extension()?;
            let mut command = process::cli_command(&path)?;
            let args = build_pi_connect_args(
                context.native_session.as_deref(),
                &launch_args,
                &extension,
                context.workspace_trust.workspace_extensions_trusted,
            );
            command.args(&args).current_dir(&context.workspace);
            apply_instance_environment(&mut command, &context.settings);
            let canonical_workspace = dunce::canonicalize(&context.workspace)
                .unwrap_or_else(|_| context.workspace.clone());
            command
                .env(PERMISSION_MODE_ENV, context.permission_mode.as_str())
                .env(WORKSPACE_ROOT_ENV, canonical_workspace);
            if let Some(ref endpoint) = context.workspace_trust.injected_mcp_endpoint {
                command
                    .env("PAMU_PI_MCP_URL", &endpoint.url)
                    .env("PAMU_PI_MCP_TOKEN", &endpoint.bearer_token);
            } else {
                command
                    .env_remove("PAMU_PI_MCP_URL")
                    .env_remove("PAMU_PI_MCP_TOKEN");
            }
            let process = JsonProcess::spawn(command)?;
            let (session, input, output) = support_session::session_channels();
            tokio::spawn(session::run(process, context, input, output));
            Ok(session)
        })
    }
}

/// Builds CLI arguments for launching a Pi RPC session, injecting `--no-extensions` on
/// untrusted workspaces while retaining Pamu's own embedded approval extension (`--extension`).
pub(crate) fn build_pi_connect_args(
    native_session: Option<&str>,
    launch_args: &[String],
    extension_path: &Path,
    workspace_extensions_trusted: bool,
) -> Vec<String> {
    let mut args = vec!["--mode".into(), "rpc".into()];
    if let Some(session_path) = native_session {
        args.push("--session".into());
        args.push(session_path.to_string());
    }
    args.extend(launch_args.iter().cloned());
    if !workspace_extensions_trusted {
        args.push("--no-extensions".into());
    }
    args.push("--extension".into());
    args.push(extension_path.to_string_lossy().into_owned());
    args
}

/// Materializes `extension.js` once per process into a content-hashed temp path using atomic rename.
pub(crate) fn materialize_extension() -> Result<PathBuf, String> {
    static MATERIALIZED: OnceLock<Result<PathBuf, String>> = OnceLock::new();
    MATERIALIZED
        .get_or_init(|| {
            let mut hasher = DefaultHasher::new();
            EXTENSION_SOURCE.hash(&mut hasher);
            let hash = hasher.finish();
            let dir = std::env::temp_dir();
            let target = dir.join(format!("pamu-pi-approval-extension-{hash:016x}.js"));
            if std::fs::read_to_string(&target).is_ok_and(|existing| existing == EXTENSION_SOURCE) {
                return Ok(target);
            }
            let staging = dir.join(format!(
                "pamu-pi-approval-extension-{hash:016x}-{}.tmp",
                Uuid::new_v4()
            ));
            std::fs::write(&staging, EXTENSION_SOURCE)
                .map_err(|error| format!("写入 Pi 审批扩展失败：{error}"))?;
            if let Err(error) = std::fs::rename(&staging, &target) {
                let _ = std::fs::remove_file(&staging);
                if !std::fs::read_to_string(&target)
                    .is_ok_and(|existing| existing == EXTENSION_SOURCE)
                {
                    return Err(format!("写入 Pi 审批扩展失败：{error}"));
                }
            }
            Ok(target)
        })
        .clone()
}

/// Resolves the Pi CLI executable from `settings.executable_path`, `PiInstanceConfig.binary_path`,
/// `PATH`, or `~/.local/bin`.
pub(crate) fn locate(settings: &ProviderSettings) -> Result<PathBuf, CliProbeError> {
    let configured = settings.executable_path.as_deref().or_else(|| {
        pi_config(settings)
            .and_then(|cfg| cfg.binary_path.as_deref())
            .map(Path::new)
    });
    let mut fallbacks = Vec::new();
    if let Some(dir) = process::local_bin_dir() {
        fallbacks.push(dir);
    }
    process::resolve_executable_with_fallbacks("pi", configured, &fallbacks, |path| {
        process::npm_entry(
            path,
            &[
                "@earendil-works/pi-coding-agent/dist/bundle/cli.js",
                "@earendil-works/pi-coding-agent/dist/cli.js",
            ],
        )
    })
}
