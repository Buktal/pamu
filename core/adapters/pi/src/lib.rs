//! Pi adapter: connects to `pi --mode rpc` over stdio, validating custom launch arguments,
//! materializing the embedded 4-tier approval extension atomically before launch, discovering
//! models and slash commands on demand, and driving native session file resume.

#![forbid(unsafe_code)]

mod catalog;
mod events;
mod fork;
mod interaction;
mod launch_args;
pub(crate) mod session;
pub(crate) mod sessions;
mod turn;

#[cfg(test)]
mod tests;

use std::{
    path::{Path, PathBuf},
    sync::{LazyLock, Mutex},
};

use pamu_adapter_support::{
    failure::CliProbeError, session as support_session, stdio::JsonProcess,
};
use pamu_platform::{fs_atomic, paths as platform_paths, process};
use pamu_provider_api::{
    ForkNativeSessionRequest, ForkNativeSessionResult, NativeSessionHistory, NativeSessionListPage,
    NativeSessionListRequest, NativeSessionOpError, ProviderAdapter, ProviderCatalog,
    ProviderDescription, ProviderDiagnosticItem, ProviderDiagnosticSeverity, ProviderError,
    ProviderFuture, ProviderKind, ProviderLaunchSpec, ProviderSession, ProviderStatus,
    ProviderUnavailableKind, ResolvedProviderLaunch, SessionContext, util::sha256_hex,
};

use self::launch_args::{
    apply_instance_environment, inspect_local_auth, pi_config, resolve_settings_launch_args,
};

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
            if let Some(native_session) = context.native_session.as_deref()
                && !Path::new(native_session).is_file()
            {
                return Err(ProviderError::InvalidConfig(format!(
                    "Pi 原生会话文件不存在或无法访问：{native_session}"
                )));
            }
            let path = locate(&context.launch.spec)?;
            let extension = materialize_extension().map_err(ProviderError::ConnectionFailed)?;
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
            let canonical_workspace = dunce::canonicalize(&context.workspace)
                .unwrap_or_else(|_| context.workspace.clone());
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

/// Process-scoped private directory holding Pamu's materialized Pi approval extension.
struct MaterializedExtension {
    dir: tempfile::TempDir,
    path: PathBuf,
}

/// Checks whether `path` is a non-symlink regular file with private permissions (on Unix)
/// whose contents match `expected` byte-for-byte.
fn is_valid_materialized_extension(path: &Path, expected: &[u8]) -> bool {
    let Ok(meta) = std::fs::symlink_metadata(path) else {
        return false;
    };
    if !meta.file_type().is_file() || meta.len() != expected.len() as u64 {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if (meta.permissions().mode() & 0o777) != 0o600 {
            return false;
        }
    }
    std::fs::read(path).is_ok_and(|bytes| bytes == expected)
}

/// Checks whether a cached private directory still exists as a non-symlink `0700` directory.
fn is_valid_private_dir(dir: &Path) -> bool {
    let Ok(meta) = std::fs::symlink_metadata(dir) else {
        return false;
    };
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        meta.file_type().is_dir() && (meta.permissions().mode() & 0o777) == 0o700
    }
    #[cfg(not(unix))]
    {
        meta.file_type().is_dir()
    }
}

/// Atomically writes `bytes` into `path` with `0600` permissions on Unix.
fn write_private_extension(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    let parent = path
        .parent()
        .ok_or_else(|| std::io::Error::other("extension path has no parent directory"))?;
    let mut tmp = tempfile::NamedTempFile::new_in(parent)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        tmp.as_file()
            .set_permissions(std::fs::Permissions::from_mode(0o600))?;
    }
    use std::io::Write as _;
    tmp.write_all(bytes)?;
    tmp.as_file().sync_all()?;
    let temp_path = tmp.into_temp_path();
    fs_atomic::rename_with_retry(&temp_path, path)?;
    let _ = temp_path.keep();
    Ok(())
}

/// Materializes `extension.js` inside a process-owned private temp directory (`0700` on Unix)
/// with `0600` file permissions, verifying exact content on every call and re-materializing
/// if deleted or modified externally.
pub(crate) fn materialize_extension() -> Result<PathBuf, String> {
    static MATERIALIZED: LazyLock<Mutex<Option<MaterializedExtension>>> =
        LazyLock::new(|| Mutex::new(None));
    let mut cache = MATERIALIZED
        .lock()
        .expect("pi extension cache mutex poisoned");
    let expected = EXTENSION_SOURCE.as_bytes();

    if let Some(ref entry) = *cache
        && is_valid_private_dir(entry.dir.path())
    {
        if is_valid_materialized_extension(&entry.path, expected) {
            return Ok(entry.path.clone());
        }
        write_private_extension(&entry.path, expected)
            .map_err(|error| format!("写入 Pi 审批扩展失败：{error}"))?;
        return Ok(entry.path.clone());
    }

    let dir = tempfile::Builder::new()
        .prefix("pamu-pi-ext-")
        .tempdir()
        .map_err(|error| format!("创建 Pi 审批扩展私有目录失败：{error}"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(dir.path(), std::fs::Permissions::from_mode(0o700))
            .map_err(|error| format!("设置 Pi 审批扩展目录权限失败：{error}"))?;
    }
    let digest = &sha256_hex(expected)[..16];
    let target = dir
        .path()
        .join(format!("pamu-pi-approval-extension-{digest}.js"));
    write_private_extension(&target, expected)
        .map_err(|error| format!("写入 Pi 审批扩展失败：{error}"))?;
    *cache = Some(MaterializedExtension {
        dir,
        path: target.clone(),
    });
    Ok(target)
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
