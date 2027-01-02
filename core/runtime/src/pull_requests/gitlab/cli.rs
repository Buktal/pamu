//! GitLab CLI (`glab`) discovery, bounded concurrency/timeout subprocess execution with OS-verified
//! process-tree reclamation, host/port (`GITLAB_HOST`) validation, project path URL encoding,
//! `glab auth status` text parsing, and stderr error classification.

use std::{
    env,
    path::{Path, PathBuf},
    process::Stdio,
    sync::{Arc, Mutex},
    time::Duration,
};

use pamu_platform::process;
use pamu_provider_api::redaction::{UrlRedactionPolicy, redact_url};
use tokio::{process::Command, sync::Semaphore};
use tokio_util::task::AbortOnDropHandle;

use crate::{
    PullRequestError, RuntimeError,
    pull_requests::types::{GLAB_CLI_MAX_CONCURRENCY, GLAB_CLI_TIMEOUT_MS},
};

/// Maximum bytes buffered per stdout/stderr stream for a single `glab` CLI invocation (4 MiB).
const GLAB_MAX_STREAM_BYTES: usize = 4 * 1024 * 1024;

/// Percent-encoding set matching RFC 3986 unreserved characters for GitLab project path segments.
const GITLAB_PATH_ENCODE_SET: &percent_encoding::AsciiSet = &percent_encoding::NON_ALPHANUMERIC
    .remove(b'-')
    .remove(b'_')
    .remove(b'.')
    .remove(b'~');

/// Controls how `GlabCliRunner` locates the host `glab` executable.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub enum GlabBinaryPolicy {
    #[default]
    Auto,
    Disabled,
    Custom(PathBuf),
}

/// Raw stdout/stderr and exit code returned by one bounded `glab` CLI invocation.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct GlabCommandOutput {
    pub exit_code: Option<i32>,
    pub stdout: String,
    pub stderr: String,
    pub stdout_truncated: bool,
}

impl GlabCommandOutput {
    /// Returns whether the `glab` command exited cleanly with exit code `0`.
    pub const fn succeeded(&self) -> bool {
        matches!(self.exit_code, Some(0))
    }
}

/// Validated GitLab host authority distinguishing standard hosts (`--hostname`) from ported
/// self-hosted instances (`host:port`, forwarded exclusively via `GITLAB_HOST`).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct GitLabHostTarget {
    pub normalized: String,
    pub hostname: String,
    pub port: Option<u16>,
}

impl GitLabHostTarget {
    /// Returns whether this target requires `GITLAB_HOST` environment forwarding instead of `--hostname`.
    pub const fn uses_env_host(&self) -> bool {
        self.port.is_some()
    }

    /// Returns the `GITLAB_HOST` env value for ported hosts, or `None` when using `--hostname`.
    pub fn env_host(&self) -> Option<&str> {
        self.uses_env_host().then_some(self.normalized.as_str())
    }
}

/// Bounded `glab` CLI subprocess runner enforcing non-interactive env vars, concurrency cap (4),
/// per-command timeout (30s), and OS-verified process-tree reclamation on timeout.
#[derive(Debug)]
pub struct GlabCliRunner {
    policy: GlabBinaryPolicy,
    cached_binary: Mutex<Option<PathBuf>>,
    semaphore: Arc<Semaphore>,
    timeout: Duration,
}

impl Default for GlabCliRunner {
    /// Constructs a runner using auto-discovery, concurrency limit 4, and 30s timeout.
    fn default() -> Self {
        Self::new(GlabBinaryPolicy::Auto)
    }
}

impl GlabCliRunner {
    /// Constructs a runner with the given binary discovery policy and default production bounds.
    pub fn new(policy: GlabBinaryPolicy) -> Self {
        Self::with_bounds(
            policy,
            GLAB_CLI_MAX_CONCURRENCY,
            Duration::from_millis(GLAB_CLI_TIMEOUT_MS),
        )
    }

    /// Constructs a runner with explicit concurrency and timeout bounds.
    pub fn with_bounds(
        policy: GlabBinaryPolicy,
        max_concurrency: usize,
        timeout: Duration,
    ) -> Self {
        Self {
            policy,
            cached_binary: Mutex::new(None),
            semaphore: Arc::new(Semaphore::new(max_concurrency.max(1))),
            timeout,
        }
    }

    /// Resolves and caches the host `glab` binary path without permanently caching missing probes.
    pub fn resolve_binary(&self) -> Option<PathBuf> {
        match &self.policy {
            GlabBinaryPolicy::Disabled => None,
            GlabBinaryPolicy::Custom(path) => path.is_file().then(|| path.clone()),
            GlabBinaryPolicy::Auto => {
                {
                    let mut cached = self.cached_binary.lock().expect("lock poisoned");
                    if let Some(path) = cached.as_ref() {
                        if path.is_file() {
                            return Some(path.clone());
                        }
                        *cached = None;
                    }
                }
                let discovered = discover_glab_binary()?;
                let mut cached = self.cached_binary.lock().expect("lock poisoned");
                *cached = Some(discovered.clone());
                Some(discovered)
            }
        }
    }

    /// Executes one `glab` CLI invocation under the concurrency semaphore and hard timeout.
    pub async fn run_for_host(
        &self,
        gitlab_host_env: Option<&str>,
        args: &[&str],
    ) -> Result<GlabCommandOutput, RuntimeError> {
        self.run_inner(gitlab_host_env, args, false).await
    }

    /// Executes one `glab` CLI invocation keeping the last `GLAB_MAX_STREAM_BYTES` of stdout for job traces.
    pub async fn run_tail_for_host(
        &self,
        gitlab_host_env: Option<&str>,
        args: &[&str],
    ) -> Result<GlabCommandOutput, RuntimeError> {
        self.run_inner(gitlab_host_env, args, true).await
    }

    /// Shared `glab` subprocess execution supporting prefix or tail bounded stdout capture.
    async fn run_inner(
        &self,
        gitlab_host_env: Option<&str>,
        args: &[&str],
        tail_stdout: bool,
    ) -> Result<GlabCommandOutput, RuntimeError> {
        let binary = self.resolve_binary().ok_or(RuntimeError::PullRequest(
            PullRequestError::GlabNotInstalled,
        ))?;
        let _permit = self.semaphore.acquire().await.map_err(|_| {
            RuntimeError::PullRequest(PullRequestError::CommandFailed(
                "glab concurrency pool closed".into(),
            ))
        })?;

        let command = build_glab_command(&binary, gitlab_host_env, args);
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
                process::read_bounded_tail_utf8_lossy(stdout_pipe, GLAB_MAX_STREAM_BYTES).await
            } else {
                let text =
                    process::read_bounded_utf8_lossy(stdout_pipe, GLAB_MAX_STREAM_BYTES).await;
                Ok((text, false))
            }
        }));
        let stderr_task = AbortOnDropHandle::new(tokio::spawn(async move {
            process::read_bounded_utf8_lossy(stderr_pipe, GLAB_MAX_STREAM_BYTES).await
        }));

        let wait_result = tokio::time::timeout(self.timeout, child.wait()).await;
        match wait_result {
            Ok(Ok(status)) => {
                let (stdout, stdout_truncated) = process::drain_pipe_task(stdout_task)
                    .await
                    .ok_or_else(|| {
                        RuntimeError::PullRequest(PullRequestError::CommandFailed(
                            "glab stdout pipe did not close cleanly after process exit".into(),
                        ))
                    })?
                    .map_err(|error| {
                        RuntimeError::PullRequest(PullRequestError::CommandFailed(format!(
                            "failed reading glab stdout stream: {error}"
                        )))
                    })?;
                let stderr = process::drain_pipe_task(stderr_task)
                    .await
                    .unwrap_or_default();
                Ok(GlabCommandOutput {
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
                let _ = child.kill_tree().await;
                let _ = process::drain_pipe_task(stdout_task).await;
                let _ = process::drain_pipe_task(stderr_task).await;
                Err(RuntimeError::PullRequest(PullRequestError::Timeout(
                    format!(
                        "glab command timed out after {} ms",
                        self.timeout.as_millis()
                    ),
                )))
            }
        }
    }
}

/// Discovers the host `glab` executable from `PAMU_GLAB_BINARY`, `PATH`, and platform fallback paths.
pub fn discover_glab_binary() -> Option<PathBuf> {
    if let Ok(override_path) = env::var("PAMU_GLAB_BINARY") {
        let trimmed = process::strip_outer_quotes(&override_path);
        if trimmed.is_empty() {
            return None;
        }
        let path = PathBuf::from(trimmed);
        return path.is_file().then_some(path);
    }

    let binary_name = if cfg!(windows) { "glab.exe" } else { "glab" };
    if let Some(found) = process::find_executable_in_path(binary_name) {
        return Some(found);
    }

    fallback_glab_paths()
        .into_iter()
        .find(|candidate| candidate.is_file())
}

/// Returns platform-standard installation paths for GitLab CLI outside minimal `PATH` environments.
fn fallback_glab_paths() -> Vec<PathBuf> {
    #[cfg(windows)]
    {
        let mut paths = vec![
            PathBuf::from(r"C:\Program Files\glab\glab.exe"),
            PathBuf::from(r"C:\Program Files (x86)\glab\glab.exe"),
        ];
        if let Some(local_app_data) = pamu_platform::paths::local_app_data_dir() {
            paths.push(local_app_data.join(r"Programs\glab\glab.exe"));
        }
        if let Some(home) = pamu_platform::paths::user_home_dir() {
            paths.push(home.join(r"scoop\shims\glab.exe"));
        }
        paths
    }
    #[cfg(not(windows))]
    {
        vec![
            PathBuf::from("/opt/homebrew/bin/glab"),
            PathBuf::from("/usr/local/bin/glab"),
            PathBuf::from("/usr/bin/glab"),
        ]
    }
}

/// Builds a non-interactive `glab` `Command`, setting or clearing `GITLAB_HOST` deterministically.
fn build_glab_command(binary: &Path, gitlab_host_env: Option<&str>, args: &[&str]) -> Command {
    let mut command = process::command(binary);
    command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .env("GLAB_NO_PROMPT", "1")
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("NO_COLOR", "1")
        .env("CLICOLOR", "0")
        .env("GLAB_CHECK_UPDATE", "false")
        .env("GLAB_SEND_TELEMETRY", "false");
    match gitlab_host_env {
        Some(host) => {
            command.env("GITLAB_HOST", host);
        }
        None => {
            command.env_remove("GITLAB_HOST");
        }
    }
    command.args(args);
    command
}

/// Validates a GitLab host (`gitlab.com`, `gitlab.corp.internal`, or `host:8443`), rejecting flag injection.
pub fn validate_gitlab_host(host: &str) -> Result<GitLabHostTarget, RuntimeError> {
    let normalized = host.trim().to_ascii_lowercase();
    if normalized.is_empty()
        || normalized.starts_with('-')
        || normalized
            .chars()
            .any(|c| !matches!(c, 'a'..='z' | '0'..='9' | '.' | '-' | ':' | '[' | ']'))
    {
        return Err(RuntimeError::PullRequest(PullRequestError::CommandFailed(
            format!("Invalid GitLab host '{host}'"),
        )));
    }

    let (hostname, raw_port) = split_gitlab_host_and_port(&normalized).ok_or_else(|| {
        RuntimeError::PullRequest(PullRequestError::CommandFailed(format!(
            "Invalid GitLab host '{host}'"
        )))
    })?;

    if !is_valid_hostname_labels(hostname) {
        return Err(RuntimeError::PullRequest(PullRequestError::CommandFailed(
            format!("Invalid GitLab host '{host}'"),
        )));
    }

    let port = match raw_port {
        None => None,
        Some(raw) => {
            let parsed = raw.parse::<u16>().ok().filter(|p| *p > 0).ok_or_else(|| {
                RuntimeError::PullRequest(PullRequestError::CommandFailed(format!(
                    "Invalid GitLab host port in '{host}'"
                )))
            })?;
            (parsed != 443).then_some(parsed)
        }
    };

    let canonical = match port {
        Some(p) if hostname.contains(':') => format!("[{hostname}]:{p}"),
        Some(p) => format!("{hostname}:{p}"),
        None => hostname.to_string(),
    };
    Ok(GitLabHostTarget {
        normalized: canonical,
        hostname: hostname.to_string(),
        port,
    })
}

/// Splits a normalized host authority (including bracketed IPv6) into `(hostname, Option<port>)`.
fn split_gitlab_host_and_port(normalized: &str) -> Option<(&str, Option<&str>)> {
    if let Some(rest) = normalized.strip_prefix('[') {
        let close = rest.find(']')?;
        let host = &rest[..close];
        let tail = &rest[close + 1..];
        if host.is_empty() {
            return None;
        }
        return if tail.is_empty() {
            Some((host, None))
        } else {
            tail.strip_prefix(':').map(|port| (host, Some(port)))
        };
    }
    if normalized.contains('[') || normalized.contains(']') {
        return None;
    }
    match normalized.split_once(':') {
        Some((h, p)) if !p.contains(':') => Some((h, Some(p))),
        Some(_) => None,
        None => Some((normalized, None)),
    }
}

/// Validates DNS labels (or IPv6 literal) for a GitLab hostname.
fn is_valid_hostname_labels(hostname: &str) -> bool {
    if hostname.is_empty() {
        return false;
    }
    if hostname.contains(':') {
        return hostname
            .chars()
            .all(|c| c.is_ascii_hexdigit() || c == ':' || c == '.');
    }
    !hostname.starts_with('.')
        && !hostname.ends_with('.')
        && !hostname.contains("..")
        && hostname
            .split('.')
            .all(|label| !label.is_empty() && !label.starts_with('-') && !label.ends_with('-'))
}

/// Validates a GitLab `group/(subgroup/...)/project` path, rejecting flag injection and traversal.
pub fn validate_gitlab_repository_key(repository_key: &str) -> Result<String, RuntimeError> {
    let trimmed = repository_key.trim().trim_matches('/');
    let segments: Vec<&str> = trimmed.split('/').collect();
    if segments.len() < 2
        || segments.iter().any(|seg| {
            seg.is_empty()
                || *seg == "."
                || *seg == ".."
                || seg.starts_with('-')
                || !seg
                    .chars()
                    .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
        })
    {
        return Err(RuntimeError::PullRequest(PullRequestError::CommandFailed(
            format!("Invalid GitLab repository path '{repository_key}'"),
        )));
    }
    Ok(segments.join("/"))
}

/// URL-encodes a validated GitLab project path (`team/sub/service` -> `team%2Fsub%2Fservice`).
pub fn encode_gitlab_project_path(repository_key: &str) -> Result<String, RuntimeError> {
    let validated = validate_gitlab_repository_key(repository_key)?;
    Ok(percent_encoding::utf8_percent_encode(&validated, GITLAB_PATH_ENCODE_SET).to_string())
}

/// Percent-encodes a GitLab query parameter value (such as a branch name containing `/`).
pub(super) fn encode_gitlab_query_value(value: &str) -> String {
    percent_encoding::utf8_percent_encode(value, GITLAB_PATH_ENCODE_SET).to_string()
}

/// Parsed host authentication entry from `glab auth status`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct GlabAuthAccount {
    pub host: String,
    pub login: String,
    pub authenticated: bool,
}

/// Aggregated GitLab host authentication status parsed from `glab auth status` output.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct GlabAuthStatus {
    pub accounts: Vec<GlabAuthAccount>,
}

impl GlabAuthStatus {
    /// Returns the authenticated account matching `host`, case-insensitively.
    pub fn active_account_for_host(&self, host: &str) -> Option<&GlabAuthAccount> {
        let needle = normalize_status_host(host);
        self.accounts
            .iter()
            .find(|acc| acc.authenticated && acc.host == needle)
    }

    /// Returns every distinct host claimed by at least one authenticated `glab` session.
    pub fn authenticated_hosts(&self) -> Vec<String> {
        let mut hosts = Vec::new();
        for account in &self.accounts {
            if account.authenticated && !hosts.contains(&account.host) {
                hosts.push(account.host.clone());
            }
        }
        hosts
    }

    /// Merges newly parsed accounts without discarding existing authenticated entries.
    pub fn merge(&mut self, other: GlabAuthStatus) {
        for account in other.accounts {
            if let Some(existing) = self
                .accounts
                .iter_mut()
                .find(|entry| entry.host == account.host)
            {
                if account.authenticated && !existing.authenticated {
                    *existing = account;
                }
            } else {
                self.accounts.push(account);
            }
        }
    }
}

/// Extracts the semantic version string from `glab --version` output (e.g., `"1.53.0"`).
pub fn parse_glab_version_output(stdout: &str) -> Option<String> {
    let first_line = stdout.lines().next()?.trim();
    let rest = first_line
        .strip_prefix("glab version ")
        .or_else(|| first_line.strip_prefix("glab "))?;
    let version = rest.split_whitespace().next()?.trim();
    (!version.is_empty()).then(|| version.to_string())
}

/// Parses plain-text `glab auth status` output (combining stdout and stderr across old/new `glab`).
pub fn parse_glab_auth_status_text(output: &str) -> GlabAuthStatus {
    let mut accounts: Vec<GlabAuthAccount> = Vec::new();
    let mut current_host: Option<String> = None;

    for raw_line in output.lines() {
        let trimmed = raw_line.trim();
        if trimmed.is_empty() {
            continue;
        }
        if !raw_line.starts_with(char::is_whitespace)
            && !trimmed.contains(' ')
            && (trimmed.contains('.') || trimmed.contains(':'))
        {
            let host = normalize_status_host(trimmed);
            if !host.is_empty() {
                current_host = Some(host);
            }
            continue;
        }

        if let Some((inline_host, login)) = extract_glab_logged_in_account(trimmed) {
            let host = normalize_status_host(&inline_host);
            let effective_host = if host.is_empty() {
                current_host.clone().unwrap_or_default()
            } else {
                current_host = Some(host.clone());
                host
            };
            if !effective_host.is_empty() {
                upsert_parsed_account(&mut accounts, effective_host, login, true);
            }
            continue;
        }

        if is_glab_auth_failure_line(trimmed)
            && let Some(host) = current_host.as_deref()
            && let Some(existing) = accounts.iter_mut().find(|acc| acc.host == host)
        {
            existing.authenticated = false;
        }
    }

    GlabAuthStatus { accounts }
}

/// Upserts a parsed `glab` host account entry inside `accounts`.
fn upsert_parsed_account(
    accounts: &mut Vec<GlabAuthAccount>,
    host: String,
    login: String,
    authenticated: bool,
) {
    if let Some(existing) = accounts.iter_mut().find(|acc| acc.host == host) {
        existing.login = login;
        existing.authenticated = authenticated;
    } else {
        accounts.push(GlabAuthAccount {
            host,
            login,
            authenticated,
        });
    }
}

/// Extracts `(host, login)` from `✓ Logged in to <host> as <login> (...)` status lines.
fn extract_glab_logged_in_account(line: &str) -> Option<(String, String)> {
    if line.starts_with('x') || line.starts_with('✗') || line.starts_with('×') {
        return None;
    }
    let marker = "Logged in to ";
    let idx = line.find(marker)?;
    let rest = &line[idx + marker.len()..];
    let tokens: Vec<&str> = rest.split_whitespace().collect();
    if tokens.len() >= 3 && matches!(tokens[1], "as" | "account") {
        let host = tokens[0].trim_matches(|ch: char| matches!(ch, '(' | ')' | ',' | '/'));
        let login = tokens[2].trim_matches(|ch: char| matches!(ch, '(' | ')' | ',' | '.'));
        if !host.is_empty() && !login.is_empty() {
            return Some((host.to_string(), login.to_string()));
        }
    }
    None
}

/// Detects per-host error lines inside `glab auth status` output indicating an invalid or expired token.
fn is_glab_auth_failure_line(trimmed: &str) -> bool {
    let lower = trimmed.to_ascii_lowercase();
    lower.contains("api call failed")
        || lower.contains("401 unauthorized")
        || lower.contains("invalid token")
        || lower.contains("no token provided")
        || lower.contains("not logged in")
}

/// Normalizes a host printed by `glab auth status` (stripping scheme, trailing slashes, and `:443`).
fn normalize_status_host(raw: &str) -> String {
    let trimmed = raw
        .trim()
        .trim_start_matches("https://")
        .trim_start_matches("http://")
        .trim_end_matches('/')
        .to_ascii_lowercase();
    trimmed.strip_suffix(":443").unwrap_or(&trimmed).to_string()
}

/// Classifies a failed `glab` CLI stderr payload into a stable `PullRequestError` with redacted URLs.
pub fn classify_glab_cli_failure(stderr: &str) -> PullRequestError {
    let redacted = redact_url(stderr.trim(), UrlRedactionPolicy::GitRemote);
    let lower = redacted.to_ascii_lowercase();
    if lower.contains("not logged in")
        || lower.contains("no token provided")
        || lower.contains("glab auth login")
        || lower.contains("401 unauthorized")
        || lower.contains("http 401")
        || lower.contains("invalid_token")
        || lower.contains("authentication required")
    {
        return PullRequestError::GlabUnauthenticated;
    }
    if lower.contains("403 forbidden")
        || lower.contains("http 403")
        || lower.contains("permission denied")
        || lower.contains("you are not allowed")
        || lower.contains("forbidden")
    {
        return PullRequestError::PermissionDenied;
    }
    if lower.contains("404 not found")
        || lower.contains("http 404")
        || lower.contains("404 merge request")
        || lower.contains("404 project not found")
    {
        return PullRequestError::NotFound;
    }
    PullRequestError::CommandFailed(if redacted.is_empty() {
        "glab command exited with non-zero status".to_string()
    } else {
        redacted
    })
}
