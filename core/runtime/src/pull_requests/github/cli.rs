//! GitHub CLI (`gh`) discovery, bounded concurrency/timeout subprocess execution with OS-verified
//! process-tree reclamation, and typed JSON/text parsers for `gh auth status`, `gh pr list`, and `gh pr view`.

use std::{
    collections::HashMap,
    env,
    path::{Path, PathBuf},
    process::Stdio,
    sync::{Arc, Mutex},
    time::Duration,
};

use pamu_platform::process;
use pamu_provider_api::redaction::{UrlRedactionPolicy, redact_url};
use serde::Deserialize;
use tokio::{process::Command, sync::Semaphore};
use tokio_util::task::AbortOnDropHandle;

use crate::{PullRequestError, RuntimeError};

pub use super::pr_parse::{parse_gh_pr_list_json, parse_gh_pr_view_json};
use crate::pull_requests::types::{GH_CLI_MAX_CONCURRENCY, GH_CLI_TIMEOUT_MS};

/// Maximum bytes buffered per stdout/stderr stream for a single `gh` CLI invocation (4 MiB).
const GH_MAX_STREAM_BYTES: usize = 4 * 1024 * 1024;

/// Controls how `GhCliRunner` locates the host `gh` executable.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub enum GhBinaryPolicy {
    #[default]
    Auto,
    Disabled,
    Custom(PathBuf),
}

/// Raw stdout/stderr and exit code returned by one bounded `gh` CLI invocation.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct GhCommandOutput {
    pub exit_code: Option<i32>,
    pub stdout: String,
    pub stderr: String,
    pub stdout_truncated: bool,
}

impl GhCommandOutput {
    /// Returns whether the `gh` command exited cleanly with exit code `0`.
    pub const fn succeeded(&self) -> bool {
        matches!(self.exit_code, Some(0))
    }
}

/// Bounded `gh` CLI subprocess runner enforcing `GH_PROMPT_DISABLED=1`, concurrency cap (4),
/// per-command timeout (30s), and OS-verified process-tree reclamation on timeout.
#[derive(Debug)]
pub struct GhCliRunner {
    policy: GhBinaryPolicy,
    cached_binary: Mutex<Option<PathBuf>>,
    semaphore: Arc<Semaphore>,
    timeout: Duration,
}

impl Default for GhCliRunner {
    /// Constructs a runner using auto-discovery, concurrency limit 4, and 30s timeout.
    fn default() -> Self {
        Self::new(GhBinaryPolicy::Auto)
    }
}

impl GhCliRunner {
    /// Constructs a runner with the given binary discovery policy and default production bounds.
    pub fn new(policy: GhBinaryPolicy) -> Self {
        Self::with_bounds(
            policy,
            GH_CLI_MAX_CONCURRENCY,
            Duration::from_millis(GH_CLI_TIMEOUT_MS),
        )
    }

    /// Constructs a runner with explicit concurrency and timeout bounds.
    pub fn with_bounds(policy: GhBinaryPolicy, max_concurrency: usize, timeout: Duration) -> Self {
        Self {
            policy,
            cached_binary: Mutex::new(None),
            semaphore: Arc::new(Semaphore::new(max_concurrency.max(1))),
            timeout,
        }
    }

    /// Resolves and caches the host `gh` binary path without permanently caching missing probes.
    pub fn resolve_binary(&self) -> Option<PathBuf> {
        match &self.policy {
            GhBinaryPolicy::Disabled => None,
            GhBinaryPolicy::Custom(path) => path.is_file().then(|| path.clone()),
            GhBinaryPolicy::Auto => {
                {
                    let mut cached = self.cached_binary.lock().expect("lock poisoned");
                    if let Some(path) = cached.as_ref() {
                        if path.is_file() {
                            return Some(path.clone());
                        }
                        *cached = None;
                    }
                }
                let discovered = discover_gh_binary()?;
                let mut cached = self.cached_binary.lock().expect("lock poisoned");
                *cached = Some(discovered.clone());
                Some(discovered)
            }
        }
    }

    /// Executes one `gh` CLI invocation under the concurrency semaphore and hard timeout.
    pub async fn run(
        &self,
        cwd: Option<&Path>,
        args: &[&str],
    ) -> Result<GhCommandOutput, RuntimeError> {
        self.run_inner(cwd, args, false).await
    }

    /// Executes one `gh` CLI invocation keeping the last `GH_MAX_STREAM_BYTES` of stdout for CI logs.
    pub async fn run_tail(
        &self,
        cwd: Option<&Path>,
        args: &[&str],
    ) -> Result<GhCommandOutput, RuntimeError> {
        self.run_inner(cwd, args, true).await
    }

    /// Shared `gh` subprocess execution supporting either prefix or tail bounded stdout capture.
    async fn run_inner(
        &self,
        cwd: Option<&Path>,
        args: &[&str],
        tail_stdout: bool,
    ) -> Result<GhCommandOutput, RuntimeError> {
        let binary = self
            .resolve_binary()
            .ok_or(RuntimeError::PullRequest(PullRequestError::GhNotInstalled))?;
        let _permit = self.semaphore.acquire().await.map_err(|_| {
            RuntimeError::PullRequest(PullRequestError::CommandFailed(
                "gh concurrency pool closed".into(),
            ))
        })?;

        let command = build_gh_command(&binary, cwd, args);
        let mut child = process::ManagedChild::spawn(command).map_err(|error| {
            RuntimeError::PullRequest(PullRequestError::CommandFailed(redact_url(
                &error,
                UrlRedactionPolicy::GitRemote,
            )))
        })?;

        let stdout_pipe = child.take_stdout();
        let stderr_pipe = child.take_stderr();
        let stdout_task = AbortOnDropHandle::new(tokio::spawn(async move {
            if tail_stdout {
                process::read_bounded_tail_utf8_lossy(stdout_pipe, GH_MAX_STREAM_BYTES).await
            } else {
                let text = process::read_bounded_utf8_lossy(stdout_pipe, GH_MAX_STREAM_BYTES).await;
                Ok((text, false))
            }
        }));
        let stderr_task = AbortOnDropHandle::new(tokio::spawn(async move {
            process::read_bounded_utf8_lossy(stderr_pipe, GH_MAX_STREAM_BYTES).await
        }));

        let wait_result = tokio::time::timeout(self.timeout, child.wait()).await;
        match wait_result {
            Ok(Ok(status)) => {
                let (stdout, stdout_truncated) = process::drain_pipe_task(stdout_task)
                    .await
                    .ok_or_else(|| {
                        RuntimeError::PullRequest(PullRequestError::CommandFailed(
                            "gh stdout pipe did not close cleanly after process exit".into(),
                        ))
                    })?
                    .map_err(|error| {
                        RuntimeError::PullRequest(PullRequestError::CommandFailed(format!(
                            "failed reading gh stdout stream: {error}"
                        )))
                    })?;
                let stderr = process::drain_pipe_task(stderr_task)
                    .await
                    .unwrap_or_default();
                Ok(GhCommandOutput {
                    exit_code: status.code(),
                    stdout,
                    stderr,
                    stdout_truncated,
                })
            }
            Ok(Err(error)) => {
                let _ = child.kill_tree().await;
                Err(RuntimeError::PullRequest(PullRequestError::CommandFailed(
                    error.to_string(),
                )))
            }
            Err(_) => {
                // Reclaim the entire spawned process tree immediately when `gh` exceeds its timeout.
                let _ = child.kill_tree().await;
                let _ = process::drain_pipe_task(stdout_task).await;
                let _ = process::drain_pipe_task(stderr_task).await;
                Err(RuntimeError::PullRequest(PullRequestError::Timeout(
                    format!("gh command timed out after {} ms", self.timeout.as_millis()),
                )))
            }
        }
    }
}

/// Discovers the host `gh` executable from `PAMU_GH_BINARY`, `PATH`, and platform fallback paths.
pub fn discover_gh_binary() -> Option<PathBuf> {
    if let Ok(override_path) = env::var("PAMU_GH_BINARY") {
        let trimmed = process::strip_outer_quotes(&override_path);
        if trimmed.is_empty() {
            return None;
        }
        let path = PathBuf::from(trimmed);
        return path.is_file().then_some(path);
    }

    let binary_name = if cfg!(windows) { "gh.exe" } else { "gh" };
    if let Some(found) = process::find_executable_in_path(binary_name) {
        return Some(found);
    }

    fallback_gh_paths()
        .into_iter()
        .find(|candidate| candidate.is_file())
}

/// Returns platform-standard installation paths for GitHub CLI outside minimal `PATH` environments.
fn fallback_gh_paths() -> Vec<PathBuf> {
    #[cfg(windows)]
    {
        let mut paths = vec![
            PathBuf::from(r"C:\Program Files\GitHub CLI\gh.exe"),
            PathBuf::from(r"C:\Program Files (x86)\GitHub CLI\gh.exe"),
        ];
        if let Some(local_app_data) = pamu_platform::paths::local_app_data_dir() {
            paths.push(local_app_data.join(r"Programs\GitHub CLI\gh.exe"));
        }
        paths
    }
    #[cfg(not(windows))]
    {
        vec![
            PathBuf::from("/opt/homebrew/bin/gh"),
            PathBuf::from("/usr/local/bin/gh"),
            PathBuf::from("/usr/bin/gh"),
        ]
    }
}

/// Builds a non-interactive `gh` `Command` with prompt suppression and no console window on Windows.
fn build_gh_command(binary: &Path, cwd: Option<&Path>, args: &[&str]) -> Command {
    let mut command = process::command(binary);
    if let Some(dir) = cwd {
        command.current_dir(dir);
    }
    command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .env("GH_PROMPT_DISABLED", "1")
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("NO_COLOR", "1")
        .env("CLICOLOR", "0")
        .args(args);

    command
}

/// Parsed authenticated account entry from `gh auth status`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct GhAuthAccount {
    pub host: String,
    pub login: String,
    pub authenticated: bool,
    pub active: bool,
    pub error: Option<String>,
}

/// Aggregated host authentication status parsed from `gh auth status` JSON or plain-text output.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct GhAuthStatus {
    pub accounts: Vec<GhAuthAccount>,
}

impl GhAuthStatus {
    /// Returns the active (or first) authenticated account matching `host`, case-insensitively.
    pub fn active_account_for_host(&self, host: &str) -> Option<&GhAuthAccount> {
        let needle = host.trim().to_ascii_lowercase();
        self.accounts
            .iter()
            .find(|acc| acc.host == needle && acc.authenticated && acc.active)
            .or_else(|| {
                self.accounts
                    .iter()
                    .find(|acc| acc.host == needle && acc.authenticated)
            })
    }

    /// Returns every distinct host claimed by at least one authenticated account.
    pub fn authenticated_hosts(&self) -> Vec<String> {
        let mut hosts = Vec::new();
        for account in &self.accounts {
            if account.authenticated && !hosts.contains(&account.host) {
                hosts.push(account.host.clone());
            }
        }
        hosts
    }
}

/// Extracts the semantic version string from `gh --version` output (for example `"2.67.0"`).
pub fn parse_gh_version_output(stdout: &str) -> Option<String> {
    let first_line = stdout.lines().next()?.trim();
    let rest = first_line
        .strip_prefix("gh version ")
        .or_else(|| first_line.strip_prefix("gh "))?;
    let version = rest.split_whitespace().next()?.trim();
    (!version.is_empty()).then(|| version.to_string())
}

/// Raw JSON schema emitted by `gh auth status --json hosts`.
#[derive(Deserialize)]
struct GhAuthStatusJson {
    hosts: HashMap<String, Vec<GhAuthAccountJson>>,
}

/// Raw per-account entry emitted inside `gh auth status --json hosts`.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct GhAuthAccountJson {
    state: String,
    #[serde(default)]
    error: Option<String>,
    #[serde(default)]
    active: bool,
    host: String,
    login: String,
}

/// Parses `gh auth status --json hosts` output into structured per-host accounts.
pub fn parse_gh_auth_status_json(stdout: &str) -> Option<GhAuthStatus> {
    let parsed: GhAuthStatusJson = serde_json::from_str(stdout.trim()).ok()?;
    let mut accounts = Vec::new();
    for entries in parsed.hosts.into_values() {
        for entry in entries {
            let host = entry.host.trim().to_ascii_lowercase();
            let login = entry.login.trim().to_string();
            if host.is_empty() || login.is_empty() {
                continue;
            }
            accounts.push(GhAuthAccount {
                host,
                login,
                authenticated: entry.state.eq_ignore_ascii_case("success"),
                active: entry.active,
                error: entry
                    .error
                    .map(|text| text.trim().to_string())
                    .filter(|text| !text.is_empty()),
            });
        }
    }
    Some(GhAuthStatus { accounts })
}

/// Fallback plain-text parser for `gh auth status` output, handling multi-account `Active account:`
/// lines, inline `Logged in to <host> ...` fallbacks, and legacy `gh < 2.40` single-account output.
pub fn parse_gh_auth_status_text(output: &str) -> GhAuthStatus {
    let mut accounts: Vec<GhAuthAccount> = Vec::new();
    let mut current_host: Option<String> = None;
    let mut last_account_idx: Option<usize> = None;
    let mut hosts_with_active_flag: HashMap<String, bool> = HashMap::new();

    for raw_line in output.lines() {
        let trimmed = raw_line.trim();
        if trimmed.is_empty() {
            continue;
        }
        // Host header lines appear unindented (e.g. `github.com` or `ghe.corp.example`).
        if !raw_line.starts_with(char::is_whitespace)
            && !trimmed.contains(' ')
            && trimmed.contains('.')
        {
            current_host = Some(trimmed.to_ascii_lowercase());
            last_account_idx = None;
            continue;
        }
        if let Some((inline_host, login)) = extract_logged_in_account(trimmed) {
            let host = current_host
                .clone()
                .unwrap_or_else(|| inline_host.to_ascii_lowercase());
            accounts.push(GhAuthAccount {
                host,
                login,
                authenticated: true,
                active: false,
                error: None,
            });
            last_account_idx = Some(accounts.len() - 1);
            continue;
        }
        if let Some(active) = extract_active_account_flag(trimmed)
            && let Some(idx) = last_account_idx
        {
            accounts[idx].active = active;
            hosts_with_active_flag.insert(accounts[idx].host.clone(), true);
        }
    }

    // Legacy `gh < 2.40` output omits `Active account:`; treat the first account per host as active.
    let mut legacy_active_assigned: HashMap<String, bool> = HashMap::new();
    for account in &mut accounts {
        if hosts_with_active_flag.contains_key(&account.host) {
            continue;
        }
        if !legacy_active_assigned.contains_key(&account.host) {
            account.active = true;
            legacy_active_assigned.insert(account.host.clone(), true);
        }
    }
    GhAuthStatus { accounts }
}

/// Extracts `(host, login)` from `Logged in to <host> account <login> (...)` or `as <login>` lines.
fn extract_logged_in_account(line: &str) -> Option<(String, String)> {
    let marker = "Logged in to ";
    let idx = line.find(marker)?;
    let rest = &line[idx + marker.len()..];
    let tokens: Vec<&str> = rest.split_whitespace().collect();
    // Matches `<host> account <login>` or `<host> as <login>`.
    if tokens.len() >= 3 && matches!(tokens[1], "account" | "as") {
        let host = tokens[0].trim_matches(|ch: char| matches!(ch, '(' | ')' | ',' | ':'));
        let login = tokens[2].trim_matches(|ch: char| matches!(ch, '(' | ')' | ',' | '.'));
        if !host.is_empty() && !login.is_empty() {
            return Some((host.to_string(), login.to_string()));
        }
    }
    None
}

/// Parses an indented `Active account: true|false` line emitted by `gh auth status` (>= 2.40).
fn extract_active_account_flag(trimmed_line: &str) -> Option<bool> {
    let lower = trimmed_line.to_ascii_lowercase();
    let idx = lower.find("active account:")?;
    let val = lower[idx + "active account:".len()..].trim();
    if val.starts_with("true") {
        Some(true)
    } else if val.starts_with("false") {
        Some(false)
    } else {
        None
    }
}

/// Classifies a failed `gh` CLI stderr payload into a stable `PullRequestError` with redacted URLs.
pub fn classify_gh_cli_failure(stderr: &str) -> PullRequestError {
    let redacted = redact_url(stderr.trim(), UrlRedactionPolicy::GitRemote);
    let lower = redacted.to_ascii_lowercase();
    if lower.contains("not logged into any github hosts")
        || lower.contains("gh auth login")
        || lower.contains("authentication required")
        || lower.contains("http 401")
    {
        return PullRequestError::GhUnauthenticated;
    }
    if lower.contains("http 403")
        || lower.contains("resource not accessible")
        || lower.contains("must have push access")
        || lower.contains("permission denied")
        || lower.contains("forbidden")
    {
        return PullRequestError::PermissionDenied;
    }
    if lower.contains("could not resolve to a pullrequest")
        || lower.contains("no pull requests found")
        || lower.contains("http 404")
        || lower.contains("404 not found")
    {
        return PullRequestError::NotFound;
    }
    PullRequestError::CommandFailed(if redacted.is_empty() {
        "gh command exited with non-zero status".to_string()
    } else {
        redacted
    })
}
