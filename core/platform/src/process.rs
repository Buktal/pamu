//! Shared CLI discovery, executable resolution, Windows `.cmd`/`.bat` shim parsing,
//! version probing, and supervised subprocess launching across runtime, adapters, and host.

use std::{
    env,
    ffi::OsStr,
    fs::File,
    io::Read,
    path::{Path, PathBuf},
    process::Stdio,
    time::Duration,
};

use tokio::process::Command;
use tokio::{io::AsyncReadExt, time::timeout};

pub use crate::command_resolve::{resolve_command_for_spawn, tokenize_cli_args};
pub use crate::process_tree::{
    MAX_MANAGED_PROCESSES, ManagedChild, ManagedProcessGuard, ManagedSpawnError, is_pamu_owned_pid,
    is_process_alive, reclaim_all_managed_processes,
};

/// Windows `CreateProcess` flag (`CREATE_NO_WINDOW`) suppressing transient console windows
/// when spawning background CLI subprocesses.
pub const WINDOWS_CREATE_NO_WINDOW: u32 = 0x0800_0000;

// npm/pnpm/scoop `.cmd` wrappers are tiny scripts; cap reads to avoid scanning real binaries.
const MAX_CMD_SHIM_BYTES: u64 = 64 * 1024;

/// Structured platform-level classification for executable lookup and subprocess probe failures.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ProcessProbeErrorKind {
    ExecutableNotFound,
    NotOnPath,
    LaunchFailed,
    Other,
}

/// Typed CLI resolution or version-probe failure carrying its structured kind and display message.
#[derive(Clone, Debug, thiserror::Error)]
#[error("{message}")]
pub struct ProcessProbeError {
    pub kind: ProcessProbeErrorKind,
    pub message: String,
}

impl ProcessProbeError {
    /// Wraps a plain failure message as an unclassified (`Other`) probe error.
    pub fn other(message: impl Into<String>) -> Self {
        Self {
            kind: ProcessProbeErrorKind::Other,
            message: message.into(),
        }
    }
}

impl From<ProcessProbeError> for String {
    /// Flattens the typed error into its display message for message-only call chains.
    fn from(error: ProcessProbeError) -> String {
        error.message
    }
}

impl From<String> for ProcessProbeError {
    /// Wraps a plain message error as an unclassified (`Other`) probe error.
    fn from(message: String) -> Self {
        Self::other(message)
    }
}

impl From<&str> for ProcessProbeError {
    /// Wraps a plain message error as an unclassified (`Other`) probe error.
    fn from(message: &str) -> Self {
        Self::other(message)
    }
}

/// Trims surrounding whitespace and at most one matching pair of outer single or double quotes.
pub fn strip_outer_quotes(raw: &str) -> &str {
    let trimmed = raw.trim();
    trimmed
        .strip_prefix('"')
        .and_then(|rest| rest.strip_suffix('"'))
        .or_else(|| {
            trimmed
                .strip_prefix('\'')
                .and_then(|rest| rest.strip_suffix('\''))
        })
        .unwrap_or(trimmed)
        .trim()
}

/// Returns a trimmed owned string only when the optional input contains visible characters.
pub fn non_empty_trimmed(value: Option<&str>) -> Option<String> {
    let trimmed = value?.trim();
    (!trimmed.is_empty()).then(|| trimmed.into())
}

/// Normalizes a manually configured executable path by trimming whitespace and outer quotes.
pub fn sanitize_configured_path(raw: Option<&Path>) -> Option<PathBuf> {
    let unquoted = strip_outer_quotes(raw?.to_str()?);
    (!unquoted.is_empty()).then(|| PathBuf::from(unquoted))
}

/// Resolves an executable command name or explicit path on the local host (`PATH` / `PATHEXT` via `which`).
/// Searches `PATH` directly using `which`.
pub fn find_executable_in_path(candidate: impl AsRef<OsStr>) -> Option<PathBuf> {
    which::which(candidate).ok()
}

/// Resolves a bare executable name (single `Component::Normal` segment) strictly against
/// absolute directories in `PATH`, never probing relative paths or the host CWD.
pub fn find_bare_executable_in_abs_path(candidate: &str) -> Option<PathBuf> {
    find_bare_executable_in_abs_path_with(candidate, |path| Some(path.to_path_buf()))
}

/// Resolves a bare executable name strictly against absolute `PATH` entries matching `entry_point`.
pub fn find_bare_executable_in_abs_path_with(
    candidate: &str,
    entry_point: impl Fn(&Path) -> Option<PathBuf>,
) -> Option<PathBuf> {
    let mut components = Path::new(candidate).components();
    match (components.next(), components.next()) {
        (Some(std::path::Component::Normal(_)), None) => {}
        _ => return None,
    }
    let path_env = env::var_os("PATH")?;
    let abs_dirs: Vec<PathBuf> = env::split_paths(&path_env)
        .filter(|dir| dir.is_absolute() && !is_windows_apps_dir(dir))
        .collect();
    if abs_dirs.is_empty() {
        return None;
    }
    let joined = env::join_paths(&abs_dirs).ok()?;
    let candidates = which::which_in_global(candidate, Some(joined)).ok()?;
    candidates.filter_map(|path| entry_point(&path)).next()
}

/// Searches `path_env` followed by `extra_dirs` (filtering out Windows `Microsoft\WindowsApps`
/// execution-alias directories) for the first launchable binary matching any name in `binary_names`.
pub fn find_first_executable_in_dirs(
    binary_names: &[String],
    path_env: Option<&OsStr>,
    extra_dirs: &[PathBuf],
) -> Option<PathBuf> {
    let search_dirs: Vec<PathBuf> = path_env
        .map(env::split_paths)
        .into_iter()
        .flatten()
        .chain(extra_dirs.iter().cloned())
        .filter(|dir| !dir.as_os_str().is_empty() && !is_windows_apps_dir(dir))
        .collect();
    let joined = env::join_paths(&search_dirs).ok()?;
    for bin_name in binary_names {
        if let Ok(mut matches) = which::which_in_global(bin_name, Some(&joined))
            && let Some(found) = matches.next()
        {
            return Some(found);
        }
    }
    None
}

/// Returns whether `path` points inside Windows' `Microsoft\WindowsApps` execution-alias directory.
pub fn is_windows_apps_dir(path: &Path) -> bool {
    let raw = path.to_string_lossy();
    let mut saw_microsoft = false;
    for segment in raw.split(['/', '\\']).filter(|segment| !segment.is_empty()) {
        if saw_microsoft && segment.eq_ignore_ascii_case("WindowsApps") {
            return true;
        }
        saw_microsoft = segment.eq_ignore_ascii_case("Microsoft");
    }
    false
}

/// Parses the first `(major, minor, patch)` semantic version tuple from a CLI or API version string
/// (e.g. `"v18.14.2"`, `"2.2.5-beta.1"`, `"claude 1.0.32 (Claude Code)"`).
pub fn parse_semver_tuple(raw: &str) -> Option<(u64, u64, u64)> {
    raw.split_whitespace().find_map(|token| {
        let cleaned = token
            .trim_matches(|ch: char| !ch.is_ascii_alphanumeric() && ch != '.')
            .trim_start_matches(['v', 'V']);
        if let Ok(version) = semver::Version::parse(cleaned) {
            return Some((version.major, version.minor, version.patch));
        }
        // Normalize two-part versions (e.g. "18.14") into "18.14.0" for strict semver parsing.
        let (core, suffix) = match cleaned.find(['-', '+']) {
            Some(idx) => (&cleaned[..idx], &cleaned[idx..]),
            None => (cleaned, ""),
        };
        if core.split('.').count() == 2 {
            let normalized = format!("{core}.0{suffix}");
            if let Ok(version) = semver::Version::parse(&normalized) {
                return Some((version.major, version.minor, version.patch));
            }
        }
        None
    })
}

/// Reports whether `raw` parses as a semantic version at or above `(min_major, min_minor, min_patch)`.
pub fn is_semver_at_least(raw: &str, min_major: u64, min_minor: u64, min_patch: u64) -> bool {
    parse_semver_tuple(raw).is_some_and(|version| version >= (min_major, min_minor, min_patch))
}

/// Resolves an executable from a custom path override or from `PATH`.
pub fn resolve_executable(
    name: &str,
    configured: Option<&Path>,
    entry_point: impl Fn(&Path) -> Option<PathBuf>,
) -> Result<PathBuf, ProcessProbeError> {
    resolve_executable_with_fallbacks(name, configured, &[], entry_point)
}

/// Resolves an executable from a custom override, `PATH`, or vendor default install directories,
/// classifying failures as `ExecutableNotFound` (custom path) or `NotOnPath` (`PATH` lookup).
pub fn resolve_executable_with_fallbacks(
    name: &str,
    configured: Option<&Path>,
    fallback_dirs: &[PathBuf],
    entry_point: impl Fn(&Path) -> Option<PathBuf>,
) -> Result<PathBuf, ProcessProbeError> {
    if let Some(path) = sanitize_configured_path(configured) {
        return entry_point(&path).ok_or_else(|| ProcessProbeError {
            kind: ProcessProbeErrorKind::ExecutableNotFound,
            message: format!("Executable not found for {name}: {}", path.display()),
        });
    }

    let path = env::var_os("PATH").unwrap_or_default();
    let filtered_dirs: Vec<PathBuf> = env::split_paths(&path)
        .chain(fallback_dirs.iter().cloned())
        .filter(|directory| directory.is_absolute())
        .filter(|directory| !cfg!(windows) || !is_windows_apps_dir(directory))
        .collect();
    if let Ok(joined) = env::join_paths(&filtered_dirs)
        && let Ok(candidates) = which::which_in_global(name, Some(joined))
        && let Some(resolved) = candidates
            .filter_map(|candidate| entry_point(&candidate))
            .next()
    {
        return Ok(resolved);
    }
    Err(ProcessProbeError {
        kind: ProcessProbeErrorKind::NotOnPath,
        message: format!("Could not find {name} on PATH"),
    })
}

/// Returns the absolute path when `path` is a directly launchable native executable on this platform.
pub fn native_entry(path: &Path) -> Option<PathBuf> {
    let metadata = path.metadata().ok()?;
    if !metadata.is_file() {
        return None;
    }
    #[cfg(windows)]
    if !path
        .extension()
        .is_some_and(|ext| ext.eq_ignore_ascii_case("exe"))
    {
        return None;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if metadata.permissions().mode() & 0o111 == 0 {
            return None;
        }
    }
    std::path::absolute(path).ok()
}

/// Returns whether `path` ends with a Node.js script extension (`.js`, `.mjs`, `.cjs`).
pub fn is_node_script(path: &Path) -> bool {
    path.extension().is_some_and(|extension| {
        ["js", "mjs", "cjs"]
            .iter()
            .any(|kind| extension.eq_ignore_ascii_case(kind))
    })
}

/// Returns the absolute path when `path` is an existing Node.js script file.
pub fn node_script_entry(path: &Path) -> Option<PathBuf> {
    if is_node_script(path) && path.is_file() {
        return std::path::absolute(path).ok();
    }
    None
}

/// Reads bounded UTF-8 text from a Windows `.cmd`/`.bat` batch shim file.
fn read_cmd_shim_text(path: &Path) -> Option<String> {
    if !cfg!(windows) || !path.is_file() {
        return None;
    }
    let is_cmd = path
        .extension()
        .is_some_and(|ext| ext.eq_ignore_ascii_case("cmd") || ext.eq_ignore_ascii_case("bat"));
    if !is_cmd {
        return None;
    }
    let mut bytes = Vec::new();
    File::open(path)
        .ok()?
        .take(MAX_CMD_SHIM_BYTES)
        .read_to_end(&mut bytes)
        .ok()?;
    Some(String::from_utf8_lossy(&bytes).into_owned())
}

/// Extracts quoted/variable-tracked targets from a Windows `.cmd`/`.bat` shim, skipping wrapper interpreters.
pub(crate) fn extract_cmd_shim_candidates(text: &str, shim: &Path) -> Vec<PathBuf> {
    crate::command_resolve::extract_cmd_shim_candidates_with_vars(text, shim)
}

/// Resolves a Windows `.cmd`/`.bat` shim to the last runnable native binary or Node script it invokes.
pub fn cmd_shim_entry(path: &Path) -> Option<PathBuf> {
    let text = read_cmd_shim_text(path)?;
    extract_cmd_shim_candidates(&text, path)
        .into_iter()
        .rev()
        .find_map(|target| native_entry(&target).or_else(|| node_script_entry(&target)))
}

/// Resolves a Windows `.cmd`/`.bat` shim strictly to its native `.exe` target without accepting
/// Node scripts or trailing data arguments (preventing `ERROR_BAD_EXE_FORMAT` on direct spawn).
pub fn cmd_shim_native_exe_entry(path: &Path) -> Option<PathBuf> {
    let text = read_cmd_shim_text(path)?;
    extract_cmd_shim_candidates(&text, path)
        .into_iter()
        .find_map(|target| native_entry(&target))
}

/// Extracts the last relative `%dp0%...`/`%~dp0...` or static absolute `.exe` target from a Windows shim.
pub fn parse_cmd_shim_target(text: &str, shim: &Path) -> Option<PathBuf> {
    extract_cmd_shim_candidates(text, shim).into_iter().last()
}

/// Resolves an npm-installed CLI entry point across native binaries, scripts, and Windows shims.
pub fn npm_entry(path: &Path, scripts: &[&str]) -> Option<PathBuf> {
    native_entry(path)
        .or_else(|| node_script_entry(path))
        .or_else(|| cmd_shim_entry(path))
        .or_else(|| {
            let is_shim = cfg!(windows)
                && path.extension().is_some_and(|extension| {
                    extension.eq_ignore_ascii_case("cmd") || extension.eq_ignore_ascii_case("ps1")
                });
            if !is_shim || !path.is_file() {
                return None;
            }
            let directory = path.parent()?.join("node_modules");
            scripts.iter().find_map(|entry| {
                let candidate = directory.join(entry);
                native_entry(&candidate).or_else(|| node_script_entry(&candidate))
            })
        })
}

/// Builds a supervised `tokio::process::Command`, routing Node.js script paths through `node`.
pub fn cli_command(path: &Path) -> Result<Command, String> {
    if !is_node_script(path) {
        return Ok(command(path));
    }
    let node = resolve_executable("node", None, native_entry)?;
    let mut command = command(&node);
    command.arg(path);
    Ok(command)
}

/// Injects loopback bypass entries (`localhost,127.0.0.1,::1`) into `NO_PROXY`/`no_proxy` on a Tokio command.
pub fn apply_loopback_no_proxy_tokio_env(command: &mut Command) {
    let upper = env::var("NO_PROXY").ok();
    let lower = env::var("no_proxy").ok();
    for (key, val) in
        crate::http::loopback_no_proxy_env_overrides(upper.as_deref(), lower.as_deref())
    {
        command.env(key, val);
    }
}

/// Injects loopback bypass entries (`localhost,127.0.0.1,::1`) into `NO_PROXY`/`no_proxy` on a std command.
pub fn apply_loopback_no_proxy_std_env(command: &mut std::process::Command) {
    let upper = env::var("NO_PROXY").ok();
    let lower = env::var("no_proxy").ok();
    for (key, val) in
        crate::http::loopback_no_proxy_env_overrides(upper.as_deref(), lower.as_deref())
    {
        command.env(key, val);
    }
}

/// Applies configured global outbound proxy environment overrides (`Direct` / `Custom`) onto a Tokio command.
fn apply_outbound_proxy_tokio_env(command: &mut Command) {
    let overrides = crate::http::current_outbound_proxy_child_env_overrides();
    let mut set_no_proxy = false;
    for (key, value) in overrides {
        if key.eq_ignore_ascii_case("NO_PROXY") {
            set_no_proxy = true;
        }
        match value {
            Some(val) => {
                command.env(key, val);
            }
            None => {
                command.env_remove(key);
            }
        }
    }
    if !set_no_proxy && crate::http::has_inherited_proxy_env() {
        apply_loopback_no_proxy_tokio_env(command);
    }
}

/// Applies configured global outbound proxy environment overrides (`Direct` / `Custom`) onto a std command.
fn apply_outbound_proxy_std_env(command: &mut std::process::Command) {
    let overrides = crate::http::current_outbound_proxy_child_env_overrides();
    let mut set_no_proxy = false;
    for (key, value) in overrides {
        if key.eq_ignore_ascii_case("NO_PROXY") {
            set_no_proxy = true;
        }
        match value {
            Some(val) => {
                command.env(key, val);
            }
            None => {
                command.env_remove(key);
            }
        }
    }
    if !set_no_proxy && crate::http::has_inherited_proxy_env() {
        apply_loopback_no_proxy_std_env(command);
    }
}

/// Constructs the single sanctioned `tokio::process::Command` with Pamu's non-interactive defaults
/// without injecting probe-only flags like `MISE_OFFLINE=1` into live Agent/MCP subprocesses.
#[expect(
    clippy::disallowed_methods,
    reason = "test fixtures and platform command wrappers invoke std::process::Command directly"
)]
pub fn command(path: &Path) -> Command {
    let mut command = Command::new(path);
    command.kill_on_drop(true);
    apply_outbound_proxy_tokio_env(&mut command);
    #[cfg(windows)]
    command.creation_flags(WINDOWS_CREATE_NO_WINDOW);
    command
}

/// Constructs a background health/version probe command that additionally sets `MISE_OFFLINE=1`
/// so shims never stall probes on network toolchain downloads.
pub fn probe_command(path: &Path) -> Command {
    let mut cmd = command(path);
    cmd.env("MISE_OFFLINE", "1");
    cmd
}

/// Constructs a CLI probe command (wrapping `.js`/`.cmd` shims via `cli_command`) with
/// `MISE_OFFLINE=1` so shims never stall probes on network toolchain downloads.
pub fn cli_probe_command(path: &Path) -> Result<Command, String> {
    let mut cmd = cli_command(path)?;
    cmd.env("MISE_OFFLINE", "1");
    Ok(cmd)
}

/// Constructs a sanitized `std::process::Command` with Windows hidden-console defaults.
#[expect(
    clippy::disallowed_methods,
    reason = "test fixtures and platform command wrappers invoke std::process::Command directly"
)]
pub fn std_command(program: impl AsRef<OsStr>) -> std::process::Command {
    let mut command = std::process::Command::new(program);
    apply_outbound_proxy_std_env(&mut command);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(WINDOWS_CREATE_NO_WINDOW);
    }
    command
}

/// Creates a Windows NTFS directory junction directly via the `junction` crate (zero shell invocation).
#[cfg(windows)]
pub fn create_windows_junction(link: &Path, target: &Path) -> Result<(), String> {
    let abs_target = std::path::absolute(target).unwrap_or_else(|_| target.to_path_buf());
    junction::create(&abs_target, link)
        .map_err(|err| format!("Failed to create directory junction: {err}"))
}

/// Upper bound in seconds for any env-overridable background probe or handshake timeout.
pub const MAX_PROBE_TIMEOUT_SECS: u64 = 180;

/// Resolves a background probe/handshake timeout from `var_name` (positive integer seconds),
/// clamped to `1s..=max` and falling back to `default` when unset or invalid.
pub fn bounded_timeout_from_env(var_name: &str, default: Duration, max: Duration) -> Duration {
    let max_secs = max.as_secs().max(1);
    let parsed = env::var(var_name)
        .ok()
        .and_then(|raw| raw.trim().parse::<u64>().ok())
        .filter(|&secs| secs > 0);
    match parsed {
        Some(secs) => Duration::from_secs(secs.clamp(1, max_secs)),
        None => default.clamp(Duration::from_secs(1), Duration::from_secs(max_secs)),
    }
}

/// Runs `--version` against a CLI command with an env-overridable 15-second default probe timeout.
pub async fn read_version(command: Command, name: &str) -> Result<String, ProcessProbeError> {
    let timeout = bounded_timeout_from_env(
        "PAMU_PROBE_VERSION_TIMEOUT_SECS",
        Duration::from_secs(15),
        Duration::from_secs(MAX_PROBE_TIMEOUT_SECS),
    );
    read_version_within(command, name, timeout).await
}

/// Bounded post-exit pipe drain timeout preventing orphaned grandchildren from hanging callers.
pub const DEFAULT_PIPE_DRAIN_TIMEOUT: Duration = Duration::from_secs(2);

/// Awaits an `AbortOnDropHandle` pipe task within `drain_timeout`, returning `None`
/// (and aborting the task on drop) if an inherited descriptor stays open past child exit.
pub async fn drain_pipe_task_within<T>(
    task: tokio_util::task::AbortOnDropHandle<T>,
    drain_timeout: Duration,
) -> Option<T> {
    timeout(drain_timeout, task).await.ok().and_then(Result::ok)
}

/// Awaits an `AbortOnDropHandle` pipe task within `DEFAULT_PIPE_DRAIN_TIMEOUT`, returning `None`
/// (and aborting the task on drop) if an inherited descriptor stays open past child exit.
pub async fn drain_pipe_task<T>(task: tokio_util::task::AbortOnDropHandle<T>) -> Option<T> {
    drain_pipe_task_within(task, DEFAULT_PIPE_DRAIN_TIMEOUT).await
}

/// Reads up to `limit` bytes from `reader`, draining any remainder to EOF to avoid EPIPE or pipe stalls.
pub async fn read_bounded_stream<R: tokio::io::AsyncRead + Unpin>(
    reader: &mut R,
    limit: u64,
) -> std::io::Result<Vec<u8>> {
    const CHUNK_SIZE: usize = 8 * 1024;
    let cap = usize::try_from(limit).unwrap_or(usize::MAX);
    let mut buf = Vec::with_capacity(cap.min(CHUNK_SIZE));
    let mut chunk = [0u8; CHUNK_SIZE];
    loop {
        match reader.read(&mut chunk).await {
            Ok(0) => break,
            Ok(n) => {
                if buf.len() < cap {
                    let take = (cap - buf.len()).min(n);
                    buf.extend_from_slice(&chunk[..take]);
                }
            }
            Err(err) if err.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(err) => return Err(err),
        }
    }
    Ok(buf)
}

/// Reads up to the last `limit` bytes from `reader`, returning `(tail_bytes, truncated)`.
pub async fn read_bounded_stream_tail<R: tokio::io::AsyncRead + Unpin>(
    reader: &mut R,
    limit: u64,
) -> std::io::Result<(Vec<u8>, bool)> {
    const CHUNK_SIZE: usize = 8 * 1024;
    let cap = usize::try_from(limit).unwrap_or(usize::MAX);
    let mut ring: Vec<u8> = Vec::with_capacity(cap.min(CHUNK_SIZE));
    let mut write_pos = 0usize;
    let mut filled = false;
    let mut chunk = [0u8; CHUNK_SIZE];
    let mut truncated = false;
    loop {
        match reader.read(&mut chunk).await {
            Ok(0) => break,
            Ok(n) => {
                if cap == 0 {
                    truncated = true;
                    continue;
                }
                if n >= cap {
                    if n > cap || !ring.is_empty() {
                        truncated = true;
                    }
                    ring.clear();
                    ring.extend_from_slice(&chunk[n - cap..n]);
                    write_pos = 0;
                    filled = true;
                } else if !filled && ring.len().saturating_add(n) <= cap {
                    ring.extend_from_slice(&chunk[..n]);
                    if ring.len() == cap {
                        filled = true;
                        write_pos = 0;
                    }
                } else {
                    truncated = true;
                    if !filled {
                        // Transition into fixed-capacity circular buffer on the first overflow chunk.
                        let overflow = ring.len().saturating_add(n) - cap;
                        ring.drain(..overflow);
                        ring.extend_from_slice(&chunk[..n]);
                        filled = true;
                        write_pos = 0;
                    } else {
                        let first = (cap - write_pos).min(n);
                        ring[write_pos..write_pos + first].copy_from_slice(&chunk[..first]);
                        let rem = n - first;
                        if rem > 0 {
                            ring[..rem].copy_from_slice(&chunk[first..n]);
                        }
                        write_pos = (write_pos + n) % cap;
                    }
                }
            }
            Err(err) if err.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(err) => return Err(err),
        }
    }
    if filled && write_pos > 0 {
        ring.rotate_left(write_pos);
    }
    Ok((ring, truncated))
}

/// Reads the last `limit` bytes from an optional async pipe into a UTF-8 string, trimming any
/// partial leading UTF-8 code unit when truncated.
pub async fn read_bounded_tail_utf8_lossy<R: tokio::io::AsyncRead + Unpin>(
    mut pipe: Option<R>,
    limit: usize,
) -> std::io::Result<(String, bool)> {
    let Some(ref mut reader) = pipe else {
        return Ok((String::new(), false));
    };
    let (mut bytes, truncated) = read_bounded_stream_tail(reader, limit as u64).await?;
    if truncated {
        let mut start = 0usize;
        // Skip UTF-8 continuation bytes (10xxxxxx) at the head of a byte-truncated tail.
        while start < bytes.len() && (bytes[start] & 0b1100_0000) == 0b1000_0000 {
            start += 1;
        }
        if start > 0 {
            bytes.drain(..start);
        }
    }
    Ok((String::from_utf8_lossy(&bytes).into_owned(), truncated))
}

/// Reads up to `limit` bytes from an optional async pipe into a lossy UTF-8 string, draining excess bytes.
pub async fn read_bounded_utf8_lossy<R: tokio::io::AsyncRead + Unpin>(
    mut pipe: Option<R>,
    limit: usize,
) -> String {
    let Some(ref mut reader) = pipe else {
        return String::new();
    };
    let bytes = read_bounded_stream(reader, limit as u64)
        .await
        .unwrap_or_default();
    String::from_utf8_lossy(&bytes).into_owned()
}

/// Runs `command` under `ManagedChild` tree ownership with caller-supplied failure labels.
async fn read_bounded_output_labeled(
    mut command: Command,
    name: &str,
    deadline: Duration,
    max_bytes: u64,
    capture_stderr: bool,
    failure_label: &str,
    timeout_label: &str,
) -> Result<(Vec<u8>, Vec<u8>, std::process::ExitStatus), ProcessProbeError> {
    command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    let mut child = ManagedChild::spawn_classified(command).map_err(|err| match err {
        ManagedSpawnError::Io(error) => ProcessProbeError {
            kind: ProcessProbeErrorKind::LaunchFailed,
            message: format!("Failed to launch {name}: {error}"),
        },
        ManagedSpawnError::CapReached(msg) => ProcessProbeError::other(msg),
    })?;

    let mut stdout_pipe = child
        .take_stdout()
        .ok_or_else(|| ProcessProbeError::other(format!("{name} is missing stdout")))?;
    let mut stderr_pipe = child
        .take_stderr()
        .ok_or_else(|| ProcessProbeError::other(format!("{name} is missing stderr")))?;
    let stderr_limit = if capture_stderr { max_bytes } else { 0 };

    let wait_outcome = timeout(deadline, async {
        let read_stdout = read_bounded_stream(&mut stdout_pipe, max_bytes);
        let read_stderr = read_bounded_stream(&mut stderr_pipe, stderr_limit);
        tokio::try_join!(read_stdout, read_stderr, child.wait())
    })
    .await;
    drop(stdout_pipe);
    drop(stderr_pipe);

    match wait_outcome {
        Ok(Ok(parts)) => Ok(parts),
        Ok(Err(error)) => {
            let _ = child.kill_tree().await;
            Err(ProcessProbeError::other(format!(
                "{name} {failure_label}: {error}"
            )))
        }
        Err(_) => {
            let _ = child.kill_tree().await;
            Err(ProcessProbeError::other(format!("{name} {timeout_label}")))
        }
    }
}

/// Runs `command` under `ManagedChild` tree ownership with bounded stdout/stderr capture and timeout,
/// returning the raw exit status so callers (such as auth probes) can inspect non-zero output.
pub async fn read_bounded_output_within(
    command: Command,
    name: &str,
    deadline: Duration,
    max_bytes: u64,
    capture_stderr: bool,
) -> Result<(Vec<u8>, Vec<u8>, std::process::ExitStatus), ProcessProbeError> {
    read_bounded_output_labeled(
        command,
        name,
        deadline,
        max_bytes,
        capture_stderr,
        "execution failed",
        "execution timed out",
    )
    .await
}

/// Runs `--version` under `ManagedChild` tree ownership with 64 KiB bounded stream capture.
async fn run_bounded_version_probe(
    mut command: Command,
    name: &str,
    deadline: Duration,
    capture_stderr: bool,
) -> Result<(Vec<u8>, Vec<u8>), ProcessProbeError> {
    const MAX_VERSION_STREAM_BYTES: u64 = 64 * 1024;
    command.arg("--version");
    let (stdout_bytes, stderr_bytes, status) = read_bounded_output_labeled(
        command,
        name,
        deadline,
        MAX_VERSION_STREAM_BYTES,
        capture_stderr,
        "version check failed",
        "version check timed out",
    )
    .await?;
    if !status.success() {
        return Err(ProcessProbeError::other(format!(
            "{name} version check failed ({status})"
        )));
    }
    Ok((stdout_bytes, stderr_bytes))
}

/// Runs `--version` against a CLI command with a caller-specified timeout budget under
/// `ManagedChild` process-tree ownership, reaping children/descendants on timeout and classifying
/// spawn failures as `LaunchFailed`.
pub async fn read_version_within(
    command: Command,
    name: &str,
    deadline: Duration,
) -> Result<String, ProcessProbeError> {
    let (stdout_bytes, _) = run_bounded_version_probe(command, name, deadline, false).await?;
    let stdout = String::from_utf8_lossy(&stdout_bytes);
    stdout
        .lines()
        .find(|line| !line.trim().is_empty())
        .map(|line| line.trim().into())
        .ok_or_else(|| ProcessProbeError::other(format!("{name} did not return a version")))
}

/// Runs `--version` under `ManagedChild` tree ownership, returning combined stdout/stderr capped at 64 KiB each.
pub async fn read_version_combined_within(
    command: Command,
    name: &str,
    deadline: Duration,
) -> Result<String, ProcessProbeError> {
    let (stdout_bytes, stderr_bytes) =
        run_bounded_version_probe(command, name, deadline, true).await?;
    Ok(format!(
        "{}\n{}",
        String::from_utf8_lossy(&stdout_bytes),
        String::from_utf8_lossy(&stderr_bytes)
    ))
}
