//! Shared CLI discovery, executable resolution, Windows `.cmd`/`.bat` shim parsing,
//! version probing, and supervised subprocess launching across runtime, adapters, and host.

use std::{
    env,
    ffi::OsStr,
    fs::File,
    io::Read,
    path::{Path, PathBuf},
};

use tokio::process::Command;

pub use crate::command_resolve::{resolve_command_for_spawn, tokenize_cli_args};
pub use crate::process_io::{
    DEFAULT_PIPE_DRAIN_TIMEOUT, MAX_PROBE_TIMEOUT_SECS, bounded_timeout_from_env, drain_pipe_task,
    drain_pipe_task_within, read_bounded_output_within, read_bounded_stream,
    read_bounded_stream_tail, read_bounded_tail_utf8_lossy, read_bounded_utf8_lossy, read_version,
    read_version_combined_within, read_version_within,
};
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

/// Resolves an executable command name or explicit path on the local host (`PATH` / `PATHEXT` via `which`),
/// honoring any macOS/Linux hydrated login-shell `PATH` snapshot.
pub fn find_executable_in_path(candidate: impl AsRef<OsStr>) -> Option<PathBuf> {
    match crate::login_shell_env::effective_path_env() {
        Some(path_env) => {
            let cwd = env::current_dir().unwrap_or_default();
            which::which_in(candidate, Some(path_env), cwd).ok()
        }
        None => which::which(candidate).ok(),
    }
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
    let path_env = crate::login_shell_env::effective_path_env()?;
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

    let path = crate::login_shell_env::effective_path_env().unwrap_or_default();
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

/// Applies hydrated macOS/Linux login-shell env and global outbound proxy + custom CA overrides
/// onto a Tokio command. Explicit caller/instance `.env(...)` calls applied afterward take precedence.
fn apply_outbound_proxy_tokio_env(command: &mut Command) {
    for (key, value) in crate::login_shell_env::child_env_overrides() {
        command.env(key, value);
    }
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

/// Applies hydrated macOS/Linux login-shell env and global outbound proxy + custom CA overrides
/// onto a std command. Explicit caller/instance `.env(...)` calls applied afterward take precedence.
fn apply_outbound_proxy_std_env(command: &mut std::process::Command) {
    for (key, value) in crate::login_shell_env::child_env_overrides() {
        command.env(key, value);
    }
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
