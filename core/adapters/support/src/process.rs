//! Shared CLI discovery, executable resolution, Windows `.cmd`/`.bat` shim parsing,
//! version probing, and managed subprocess launching for provider adapters.

use std::{
    env,
    ffi::OsStr,
    fmt,
    fs::File,
    io::Read,
    path::{Path, PathBuf},
    process::Stdio,
    time::Duration,
};

use pamu_provider_api::{ProviderUnavailableKind, util};
pub use process_wrap::std::ChildWrapper as StdChildWrapper;
use serde::{Serialize, de::DeserializeOwned};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader, Lines},
    process::{ChildStdin, ChildStdout, Command},
    time::timeout,
};

pub use crate::process_tree::{
    MAX_MANAGED_PROCESSES, ManagedChild, ManagedProcessGuard, ManagedSpawnError, is_pamu_owned_pid,
    is_process_alive, reclaim_all_managed_processes,
};

// npm/pnpm/scoop `.cmd` wrappers are tiny scripts; cap reads to avoid scanning real binaries.
const MAX_CMD_SHIM_BYTES: u64 = 64 * 1024;

/// Typed CLI resolution or version-probe failure carrying the structured
/// `ProviderUnavailableKind` alongside its display message, produced where the message is
/// formatted so probes can build structured `ProviderStatus::Unavailable` outcomes without
/// re-parsing text. Converts losslessly to a plain `String` for message-only call sites.
#[derive(Clone, Debug)]
pub struct CliProbeError {
    /// Structured readiness classification matching the formatted failure message.
    pub kind: ProviderUnavailableKind,
    /// Display message surfaced as `ProviderStatus::Unavailable` reason text.
    pub message: String,
}

impl CliProbeError {
    /// Wraps a plain failure message as an unclassified (`Other`) probe error.
    pub fn other(message: impl Into<String>) -> Self {
        Self {
            kind: ProviderUnavailableKind::Other,
            message: message.into(),
        }
    }
}

impl fmt::Display for CliProbeError {
    /// Renders the underlying failure message.
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for CliProbeError {}

impl From<CliProbeError> for String {
    /// Flattens the typed error into its display message for message-only call chains.
    fn from(error: CliProbeError) -> String {
        error.message
    }
}

impl From<String> for CliProbeError {
    /// Wraps a plain message error as an unclassified (`Other`) probe error.
    fn from(message: String) -> Self {
        Self::other(message)
    }
}

impl From<&str> for CliProbeError {
    /// Wraps a plain message error as an unclassified (`Other`) probe error.
    fn from(message: &str) -> Self {
        Self::other(message)
    }
}

/// Returns a trimmed owned string only when the optional input contains visible characters.
pub fn non_empty_trimmed(value: Option<&str>) -> Option<String> {
    let trimmed = value?.trim();
    (!trimmed.is_empty()).then(|| trimmed.into())
}

/// Normalizes a manually configured executable path by trimming whitespace and outer quotes.
pub fn sanitize_configured_path(raw: Option<&Path>) -> Option<PathBuf> {
    let unquoted = util::strip_outer_quotes(raw?.to_str()?);
    (!unquoted.is_empty()).then(|| PathBuf::from(unquoted))
}

/// Returns the current user's home directory (`%USERPROFILE%` on Windows, `$HOME` on Unix).
pub fn user_home_dir() -> Option<PathBuf> {
    let home = if cfg!(windows) {
        env::var_os("USERPROFILE")
    } else {
        env::var_os("HOME")
    }?;
    let path = PathBuf::from(home);
    path.is_absolute().then_some(path)
}

/// Returns the user-local binary directory (`%USERPROFILE%\.local\bin` or `$HOME/.local/bin`).
pub fn local_bin_dir() -> Option<PathBuf> {
    Some(user_home_dir()?.join(".local").join("bin"))
}

/// Returns whether `path` points inside Windows' `Microsoft\WindowsApps` execution-alias directory.
pub fn is_windows_apps_dir(path: &Path) -> bool {
    let mut saw_microsoft = false;
    for component in path.components() {
        let Some(name) = component.as_os_str().to_str() else {
            saw_microsoft = false;
            continue;
        };
        if saw_microsoft && name.eq_ignore_ascii_case("WindowsApps") {
            return true;
        }
        saw_microsoft = name.eq_ignore_ascii_case("Microsoft");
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

/// Returns `%LOCALAPPDATA%` on Windows for vendor-managed CLI installer locations.
pub fn local_app_data_dir() -> Option<PathBuf> {
    if !cfg!(windows) {
        return None;
    }
    let path = PathBuf::from(env::var_os("LOCALAPPDATA")?);
    path.is_absolute().then_some(path)
}

/// Resolves an executable from a custom path override or from `PATH`.
pub fn resolve_executable(
    name: &str,
    configured: Option<&Path>,
    entry_point: impl Fn(&Path) -> Option<PathBuf>,
) -> Result<PathBuf, CliProbeError> {
    resolve_executable_with_fallbacks(name, configured, &[], entry_point)
}

/// Resolves an executable from a custom override, `PATH`, or vendor default install directories,
/// classifying failures as `ExecutableNotFound` (custom path) or `NotOnPath` (`PATH` lookup).
pub fn resolve_executable_with_fallbacks(
    name: &str,
    configured: Option<&Path>,
    fallback_dirs: &[PathBuf],
    entry_point: impl Fn(&Path) -> Option<PathBuf>,
) -> Result<PathBuf, CliProbeError> {
    if let Some(path) = sanitize_configured_path(configured) {
        return entry_point(&path).ok_or_else(|| CliProbeError {
            kind: ProviderUnavailableKind::ExecutableNotFound,
            message: format!("找不到可执行的 {}：{}", name, path.display()),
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
    Err(CliProbeError {
        kind: ProviderUnavailableKind::NotOnPath,
        message: format!("在 PATH 中找不到 {name}"),
    })
}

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

pub fn is_node_script(path: &Path) -> bool {
    path.extension().is_some_and(|extension| {
        ["js", "mjs", "cjs"]
            .iter()
            .any(|kind| extension.eq_ignore_ascii_case(kind))
    })
}

pub fn node_script_entry(path: &Path) -> Option<PathBuf> {
    if is_node_script(path) && path.is_file() {
        return std::path::absolute(path).ok();
    }
    None
}

/// Resolves a Windows `.cmd`/`.bat` shim to the native binary or Node script it launches.
pub fn cmd_shim_entry(path: &Path) -> Option<PathBuf> {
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
    let text = String::from_utf8_lossy(&bytes);
    let target = parse_cmd_shim_target(&text, path)?;
    native_entry(&target).or_else(|| node_script_entry(&target))
}

/// Extracts the last relative `%dp0%...` or `%~dp0...` executable target from a Windows shim.
pub(crate) fn parse_cmd_shim_target(text: &str, shim: &Path) -> Option<PathBuf> {
    let base = shim.parent()?;
    let mut candidate: Option<PathBuf> = None;
    let mut rest = text;
    while let Some(start) = rest.find('"') {
        rest = &rest[start + 1..];
        let Some(end) = rest.find('"') else { break };
        let token = &rest[..end];
        rest = &rest[end + 1..];
        let relative = token
            .strip_prefix("%dp0%\\")
            .or_else(|| token.strip_prefix("%~dp0\\"))
            .or_else(|| token.strip_prefix("%dp0%/"))
            .or_else(|| token.strip_prefix("%~dp0/"))
            .or_else(|| token.strip_prefix("%~dp0"));
        let Some(relative) = relative.filter(|value| !value.is_empty()) else {
            continue;
        };
        if relative.contains('%') {
            continue;
        }
        let target = base.join(relative);
        let is_node = target
            .file_name()
            .and_then(|name| name.to_str())
            .is_some_and(|name| {
                name.eq_ignore_ascii_case("node") || name.eq_ignore_ascii_case("node.exe")
            });
        if !is_node {
            candidate = Some(target);
        }
    }
    candidate
}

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

pub fn cli_command(path: &Path) -> Result<Command, String> {
    if !is_node_script(path) {
        return Ok(command(path));
    }
    let node = resolve_executable("node", None, native_entry)?;
    let mut command = command(&node);
    command.arg(path);
    Ok(command)
}

/// Applies configured global outbound proxy environment overrides (`Direct` / `Custom`) onto a Tokio command.
fn apply_outbound_proxy_tokio_env(command: &mut Command) {
    for (key, value) in crate::http::current_outbound_proxy().child_env_overrides() {
        match value {
            Some(val) => {
                command.env(key, val);
            }
            None => {
                command.env_remove(key);
            }
        }
    }
}

/// Applies configured global outbound proxy environment overrides (`Direct` / `Custom`) onto a std command.
fn apply_outbound_proxy_std_env(command: &mut std::process::Command) {
    for (key, value) in crate::http::current_outbound_proxy().child_env_overrides() {
        match value {
            Some(val) => {
                command.env(key, val);
            }
            None => {
                command.env_remove(key);
            }
        }
    }
}

/// Constructs the single sanctioned `tokio::process::Command` with Pamu's non-interactive defaults.
#[allow(clippy::disallowed_methods)]
pub fn command(path: &Path) -> Command {
    let mut command = Command::new(path);
    command.kill_on_drop(true).env("MISE_OFFLINE", "1");
    apply_outbound_proxy_tokio_env(&mut command);
    #[cfg(windows)]
    command.creation_flags(util::WINDOWS_CREATE_NO_WINDOW);
    command
}

/// Constructs a sanitized `std::process::Command` with Windows hidden-console defaults.
#[allow(clippy::disallowed_methods)]
pub fn std_command(program: impl AsRef<OsStr>) -> std::process::Command {
    let mut command = std::process::Command::new(program);
    apply_outbound_proxy_std_env(&mut command);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(util::WINDOWS_CREATE_NO_WINDOW);
    }
    command
}

/// Owned `std::process` child handle supervised by `process-wrap` (`JobObject` / `ProcessGroup`).
/// Automatically terminates the process tree and reaps the child if dropped before exit.
pub struct StdManagedChild(Box<dyn StdChildWrapper>);

impl StdManagedChild {
    /// Takes the child's stdin pipe if configured as piped.
    pub fn take_stdin(&mut self) -> Option<std::process::ChildStdin> {
        self.0.stdin().take()
    }

    /// Takes the child's stdout pipe if configured as piped.
    pub fn take_stdout(&mut self) -> Option<std::process::ChildStdout> {
        self.0.stdout().take()
    }

    /// Takes the child's stderr pipe if configured as piped.
    pub fn take_stderr(&mut self) -> Option<std::process::ChildStderr> {
        self.0.stderr().take()
    }

    /// Polls for process exit without blocking.
    pub fn try_wait(&mut self) -> std::io::Result<Option<std::process::ExitStatus>> {
        self.0.try_wait()
    }

    /// Waits for the wrapped process (and job/group descendants) to exit.
    pub fn wait(&mut self) -> std::io::Result<std::process::ExitStatus> {
        self.0.wait()
    }

    /// Forcefully terminates the process tree (`JobObject` / `ProcessGroup`) and reaps the child.
    pub fn kill_tree(&mut self) -> std::io::Result<()> {
        let _ = self.0.start_kill();
        let _ = self.0.wait();
        Ok(())
    }
}

impl Drop for StdManagedChild {
    fn drop(&mut self) {
        if self.0.try_wait().ok().flatten().is_none() {
            let _ = self.kill_tree();
        }
    }
}

/// Spawns a `std::process::Command` under `process-wrap` JobObject / ProcessGroup supervision.
pub fn spawn_std_wrapped(command: std::process::Command) -> std::io::Result<StdManagedChild> {
    let mut wrapped = process_wrap::std::CommandWrap::from(command);
    #[cfg(windows)]
    {
        wrapped
            .wrap(process_wrap::std::CreationFlags(
                util::WINDOWS_CREATE_NO_WINDOW,
            ))
            .wrap(process_wrap::std::JobObject);
    }
    #[cfg(unix)]
    {
        wrapped.wrap(process_wrap::std::ProcessGroup::leader());
    }
    wrapped.spawn().map(StdManagedChild)
}

/// Creates a Windows NTFS directory junction directly via the `junction` crate (zero shell invocation).
#[cfg(windows)]
pub fn create_windows_junction(link: &Path, target: &Path) -> Result<(), String> {
    let abs_target = std::path::absolute(target).unwrap_or_else(|_| target.to_path_buf());
    junction::create(&abs_target, link).map_err(|err| format!("创建目录联接点失败：{err}"))
}

/// Runs `--version` against a CLI command with the default 6-second probe timeout.
pub async fn read_version(command: Command, name: &str) -> Result<String, CliProbeError> {
    read_version_within(command, name, Duration::from_secs(6)).await
}

/// Reads up to `limit` bytes from `reader`, draining any remainder into `sink` to avoid EPIPE.
async fn read_bounded_stream<R: tokio::io::AsyncRead + Unpin>(
    mut reader: R,
    limit: u64,
) -> std::io::Result<Vec<u8>> {
    let mut buf = Vec::new();
    {
        let mut capped = (&mut reader).take(limit);
        capped.read_to_end(&mut buf).await?;
    }
    let _ = tokio::io::copy(&mut reader, &mut tokio::io::sink()).await?;
    Ok(buf)
}

/// Runs `--version` under `ManagedChild` tree ownership with 64 KiB bounded stream capture.
async fn run_bounded_version_probe(
    mut command: Command,
    name: &str,
    deadline: Duration,
    capture_stderr: bool,
) -> Result<(Vec<u8>, Vec<u8>), CliProbeError> {
    const MAX_VERSION_STREAM_BYTES: u64 = 64 * 1024;
    command
        .arg("--version")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    let mut child = ManagedChild::spawn_classified(command).map_err(|err| match err {
        ManagedSpawnError::Io(error) => CliProbeError {
            kind: ProviderUnavailableKind::LaunchFailed,
            message: format!("无法启动 {name}：{error}"),
        },
        ManagedSpawnError::CapReached(msg) => CliProbeError::other(msg),
    })?;

    let stdout_pipe = child
        .take_stdout()
        .ok_or_else(|| CliProbeError::other(format!("{name} 缺少 stdout")))?;
    let mut stderr_pipe = child
        .take_stderr()
        .ok_or_else(|| CliProbeError::other(format!("{name} 缺少 stderr")))?;

    let wait_outcome = timeout(deadline, async {
        let read_stdout = read_bounded_stream(stdout_pipe, MAX_VERSION_STREAM_BYTES);
        let read_stderr = async {
            if capture_stderr {
                read_bounded_stream(&mut stderr_pipe, MAX_VERSION_STREAM_BYTES).await
            } else {
                let _ = tokio::io::copy(&mut stderr_pipe, &mut tokio::io::sink()).await?;
                Ok(Vec::new())
            }
        };
        tokio::try_join!(read_stdout, read_stderr, child.wait())
    })
    .await;

    let (stdout_bytes, stderr_bytes, status) = match wait_outcome {
        Ok(Ok(parts)) => parts,
        Ok(Err(error)) => {
            let _ = child.kill_tree().await;
            return Err(CliProbeError::other(format!(
                "{name} 版本探测失败：{error}"
            )));
        }
        Err(_) => {
            let _ = child.kill_tree().await;
            return Err(CliProbeError::other(format!("{name} 版本探测超时")));
        }
    };

    if !status.success() {
        return Err(CliProbeError::other(format!(
            "{name} 版本探测失败（{status}）"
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
) -> Result<String, CliProbeError> {
    let (stdout_bytes, _) = run_bounded_version_probe(command, name, deadline, false).await?;
    let stdout = String::from_utf8_lossy(&stdout_bytes);
    stdout
        .lines()
        .find(|line| !line.trim().is_empty())
        .map(|line| line.trim().into())
        .ok_or_else(|| CliProbeError::other(format!("{name} 未返回版本")))
}

/// Runs `--version` under `ManagedChild` tree ownership, returning combined stdout/stderr capped at 64 KiB each.
pub async fn read_version_combined_within(
    command: Command,
    name: &str,
    deadline: Duration,
) -> Result<String, CliProbeError> {
    let (stdout_bytes, stderr_bytes) =
        run_bounded_version_probe(command, name, deadline, true).await?;
    Ok(format!(
        "{}\n{}",
        String::from_utf8_lossy(&stdout_bytes),
        String::from_utf8_lossy(&stderr_bytes)
    ))
}

pub struct JsonProcess {
    child: ManagedChild,
    stdin: ChildStdin,
    stdout: Lines<BufReader<ChildStdout>>,
}

// Spawns the line-protocol subprocess under verified process-tree ownership and splits out its pipes.
pub fn spawn_piped(
    mut command: Command,
) -> Result<(ManagedChild, ChildStdin, ChildStdout), String> {
    command
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    let mut child = ManagedChild::spawn(command)?;
    let stdin = child.take_stdin().ok_or("Provider 缺少 stdin")?;
    let stdout = child.take_stdout().ok_or("Provider 缺少 stdout")?;
    Ok((child, stdin, stdout))
}

impl JsonProcess {
    pub fn spawn(command: Command) -> Result<Self, String> {
        let (child, stdin, stdout) = spawn_piped(command)?;
        Ok(Self {
            child,
            stdin,
            stdout: BufReader::new(stdout).lines(),
        })
    }

    pub async fn send<T: Serialize>(&mut self, message: &T) -> Result<(), String> {
        let mut bytes = serde_json::to_vec(message).map_err(|error| error.to_string())?;
        bytes.push(b'\n');
        timeout(Duration::from_secs(5), self.stdin.write_all(&bytes))
            .await
            .map_err(|_| "Provider 进程读取命令超时".to_string())?
            .map_err(|error| format!("无法写入 Provider 进程：{error}"))
    }

    pub async fn receive<T: DeserializeOwned>(&mut self) -> Result<Option<T>, String> {
        self.stdout
            .next_line()
            .await
            .map_err(|error| format!("无法读取 Provider 进程：{error}"))?
            .map(|line| {
                serde_json::from_str(&line)
                    .map_err(|error| format!("Provider 事件格式错误：{error}"))
            })
            .transpose()
    }

    pub async fn close(self) {
        let Self {
            mut child, stdin, ..
        } = self;
        drop(stdin);
        if timeout(Duration::from_secs(4), child.wait()).await.is_err() {
            let _ = child.kill_tree().await;
        }
    }
}
