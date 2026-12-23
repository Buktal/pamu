//! Pi adapter: connects to `pi --mode rpc` over stdio, validating custom launch arguments,
//! materializing the embedded 4-tier approval extension atomically before launch, discovering
//! models and slash commands on demand, and driving native session file resume.

#![forbid(unsafe_code)]

mod catalog;
mod events;
mod extension;
mod fork;
mod interaction;
mod launch_args;
pub(crate) mod session;
pub(crate) mod sessions;
mod turn;

#[cfg(test)]
mod tests;

use std::path::{Path, PathBuf};

use pamu_adapter_support::{
    failure::CliProbeError, session as support_session, stdio::JsonProcess,
};
use pamu_platform::{paths as platform_paths, process};
use pamu_provider_api::{
    ForkNativeSessionRequest, ForkNativeSessionResult, NativeSessionHistory, NativeSessionListPage,
    NativeSessionListRequest, NativeSessionOpError, ProviderAdapter, ProviderCatalog,
    ProviderDescription, ProviderDiagnosticItem, ProviderDiagnosticSeverity, ProviderError,
    ProviderFuture, ProviderKind, ProviderLaunchSpec, ProviderSession, ProviderStatus,
    ProviderUnavailableKind, ResolvedProviderLaunch, SessionContext,
};

use self::extension::materialize_extension;
use self::launch_args::{
    apply_instance_environment, inspect_local_auth, pi_config, resolve_settings_launch_args,
};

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
            capabilities: ProviderKind::Pi.baseline_capabilities(),
        }
    }

    /// Probes Pi CLI availability, auth readiness, and validates custom `launch_args` before launching.
    fn probe(&self, launch: ResolvedProviderLaunch) -> ProviderFuture<ProviderStatus> {
        Box::pin(async move {
            let launch_args = match resolve_settings_launch_args(&launch.spec) {
                Ok(args) => args,
                Err(reason) => {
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
            };
            let result: Result<_, CliProbeError> = async {
                let path = locate(&launch.spec)?;
                let mut command = process::cli_command(&path)?;
                apply_instance_environment(&mut command, &launch);
                let version = process::read_version(command, "Pi").await?;
                Ok((path, version))
            }
            .await;
            match result {
                Ok((executable_path, version)) => {
                    let auth = inspect_local_auth(&launch, &launch_args);
                    ProviderStatus::available(version, Some(executable_path), auth)
                }
                Err(error) => ProviderStatus::unavailable_kind(error.kind, error.message),
            }
        })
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
        native_session: String,
        workspace: Option<PathBuf>,
        launch: ResolvedProviderLaunch,
    ) -> ProviderFuture<Result<NativeSessionHistory, NativeSessionOpError>> {
        Box::pin(sessions::run_read_native_session_history(
            native_session,
            workspace,
            launch,
        ))
    }

    /// Returns a deterministic native session store identity key for a Pi instance.
    fn continuation_identity(&self, launch: &ResolvedProviderLaunch) -> Option<String> {
        Some(fork::continuation_identity(launch))
    }

    /// Spawns a Pi RPC subprocess with validated launch arguments, instance env, and embedded extension.
    fn connect(
        &self,
        context: SessionContext,
    ) -> ProviderFuture<Result<ProviderSession, ProviderError>> {
        Box::pin(async move {
            let launch_args = resolve_settings_launch_args(&context.launch.spec)
                .map_err(ProviderError::InvalidConfig)?;
            let native_session = context.native_session.clone();
            let workspace = context.workspace.clone();
            let (extension, canonical_workspace) = tokio::task::spawn_blocking(move || {
                if let Some(session_path) = native_session.as_deref()
                    && !Path::new(session_path).is_file()
                {
                    return Err(ProviderError::InvalidConfig(format!(
                        "Pi native session file does not exist or is unreadable: {session_path}"
                    )));
                }
                let extension = materialize_extension().map_err(ProviderError::ConnectionFailed)?;
                let canonical_workspace =
                    dunce::canonicalize(&workspace).unwrap_or_else(|_| workspace.clone());
                Ok((extension, canonical_workspace))
            })
            .await
            .map_err(|err| {
                ProviderError::ConnectionFailed(format!("Pi launch preparation task failed: {err}"))
            })??;
            let path = locate(&context.launch.spec)?;
            let mut command =
                process::cli_command(&path).map_err(ProviderError::ConnectionFailed)?;
            let args = build_pi_connect_args(
                context.native_session.as_deref(),
                &launch_args,
                &extension,
                context.workspace_trust.workspace_extensions_trusted,
            );
            command.args(&args).current_dir(&context.workspace);
            apply_instance_environment(&mut command, &context.launch);
            command
                .env(PERMISSION_MODE_ENV, context.permission_mode.as_str())
                .env(WORKSPACE_ROOT_ENV, canonical_workspace);
            let process = JsonProcess::spawn_with_secrets(
                command,
                context.launch.runtime.secret_values.clone(),
            )
            .map_err(ProviderError::ConnectionFailed)?;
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

/// Resolves the Pi CLI executable from `PiInstanceConfig.binary_path`, `spec.executable_path`,
/// `PATH`, or `~/.local/bin`.
pub(crate) fn locate(spec: &ProviderLaunchSpec) -> Result<PathBuf, CliProbeError> {
    let configured = pi_config(spec)
        .and_then(|cfg| cfg.binary_path.as_deref())
        .map(Path::new)
        .or(spec.executable_path.as_deref());
    let mut fallbacks = Vec::new();
    if let Some(dir) = platform_paths::local_bin_dir() {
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
    .map_err(CliProbeError::from)
}
