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

use pamu_adapter_support::process::{ManagedChild, command as build_tokio_process_command};
use pamu_provider_api::util::{find_executable_in_path, strip_outer_quotes};
use serde::Deserialize;
use tokio::{
    io::{AsyncRead, AsyncReadExt},
    process::Command,
    sync::Semaphore,
};

use crate::{PullRequestError, RuntimeError};

use super::{
    checks::{
        RawPullRequestCheck, check_group_for_status, dedupe_and_sort_checks, rollup_check_statuses,
    },
    provider::redact_remote_url_credentials,
    types::{
        GH_CLI_MAX_CONCURRENCY, GH_CLI_TIMEOUT_MS, PullRequestCheck, PullRequestCheckStatus,
        PullRequestMergeability, PullRequestReviewDecision, PullRequestReviewer,
        PullRequestReviewerState, PullRequestSnapshot, PullRequestState,
    },
};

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
        let binary = self
            .resolve_binary()
            .ok_or(RuntimeError::PullRequest(PullRequestError::GhNotInstalled))?;
        let _permit = self.semaphore.acquire().await.map_err(|_| {
            RuntimeError::PullRequest(PullRequestError::CommandFailed(
                "gh concurrency pool closed".into(),
            ))
        })?;

        let command = build_gh_command(&binary, cwd, args);
        let mut child = ManagedChild::spawn(command).map_err(|error| {
            RuntimeError::PullRequest(PullRequestError::CommandFailed(
                redact_remote_url_credentials(&error),
            ))
        })?;

        let stdout_pipe = child.take_stdout();
        let stderr_pipe = child.take_stderr();
        let stdout_task = tokio::spawn(async move { read_bounded_async(stdout_pipe).await });
        let stderr_task = tokio::spawn(async move { read_bounded_async(stderr_pipe).await });

        let wait_result = tokio::time::timeout(self.timeout, child.wait()).await;
        match wait_result {
            Ok(Ok(status)) => {
                let stdout = stdout_task.await.unwrap_or_default();
                let stderr = stderr_task.await.unwrap_or_default();
                Ok(GhCommandOutput {
                    exit_code: status.code(),
                    stdout,
                    stderr,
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
                let _ = stdout_task.await;
                let _ = stderr_task.await;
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
        let trimmed = strip_outer_quotes(&override_path);
        if trimmed.is_empty() {
            return None;
        }
        let path = PathBuf::from(trimmed);
        return path.is_file().then_some(path);
    }

    let binary_name = if cfg!(windows) { "gh.exe" } else { "gh" };
    if let Some(found) = find_executable_in_path(binary_name) {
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
        if let Some(local_app_data) = env::var_os("LOCALAPPDATA") {
            paths.push(PathBuf::from(local_app_data).join(r"Programs\GitHub CLI\gh.exe"));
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
    let mut command = build_tokio_process_command(binary);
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

/// Reads an async pipe up to `GH_MAX_STREAM_BYTES` and drains excess bytes so children never block.
async fn read_bounded_async<R: AsyncRead + Unpin>(mut pipe: Option<R>) -> String {
    let Some(ref mut reader) = pipe else {
        return String::new();
    };
    let mut collected = Vec::new();
    let mut chunk = [0u8; 8192];
    loop {
        match reader.read(&mut chunk).await {
            Ok(0) | Err(_) => break,
            Ok(n) => {
                if collected.len() < GH_MAX_STREAM_BYTES {
                    let take = (GH_MAX_STREAM_BYTES - collected.len()).min(n);
                    collected.extend_from_slice(&chunk[..take]);
                }
            }
        }
    }
    String::from_utf8_lossy(&collected).into_owned()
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

/// Fallback plain-text parser for older `gh auth status` versions lacking `--json hosts`.
pub fn parse_gh_auth_status_text(output: &str) -> GhAuthStatus {
    let mut accounts = Vec::new();
    let mut current_host: Option<String> = None;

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
            continue;
        }
        if let Some(host) = current_host.as_deref()
            && let Some(login) = extract_logged_in_account(trimmed)
        {
            accounts.push(GhAuthAccount {
                host: host.to_string(),
                login,
                authenticated: true,
                active: true,
                error: None,
            });
        }
    }
    GhAuthStatus { accounts }
}

/// Extracts the account login from `Logged in to <host> account <login> (...)` or `as <login>` lines.
fn extract_logged_in_account(line: &str) -> Option<String> {
    let marker = "Logged in to ";
    let idx = line.find(marker)?;
    let rest = &line[idx + marker.len()..];
    let tokens: Vec<&str> = rest.split_whitespace().collect();
    // Matches `<host> account <login>` or `<host> as <login>`.
    if tokens.len() >= 3 && matches!(tokens[1], "account" | "as") {
        let login = tokens[2].trim_matches(|ch: char| matches!(ch, '(' | ')' | ',' | '.'));
        if !login.is_empty() {
            return Some(login.to_string());
        }
    }
    None
}

/// Classifies a failed `gh` CLI stderr payload into a stable `PullRequestError` with redacted URLs.
pub fn classify_gh_cli_failure(stderr: &str) -> PullRequestError {
    let redacted = redact_remote_url_credentials(stderr.trim());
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
    PullRequestError::CommandFailed(if redacted.is_empty() {
        "gh command exited with non-zero status".to_string()
    } else {
        redacted
    })
}

/// Raw JSON schema for `gh pr view --json ...` and elements of `gh pr list --json ...`.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct GhPullRequestJson {
    number: u64,
    url: String,
    title: String,
    state: String,
    #[serde(default)]
    is_draft: bool,
    base_ref_name: String,
    head_ref_name: String,
    #[serde(default)]
    author: Option<GhActorJson>,
    #[serde(default)]
    review_decision: Option<String>,
    #[serde(default)]
    reviews: Vec<GhReviewJson>,
    #[serde(default)]
    latest_reviews: Vec<GhReviewJson>,
    #[serde(default)]
    status_check_rollup: Vec<GhCheckJson>,
    #[serde(default)]
    mergeable: Option<String>,
    #[serde(default)]
    merge_state_status: Option<String>,
    #[serde(default)]
    additions: u32,
    #[serde(default)]
    deletions: u32,
    #[serde(default)]
    changed_files: u32,
    #[serde(default)]
    updated_at: String,
}

#[derive(Deserialize)]
struct GhActorJson {
    #[serde(default)]
    login: Option<String>,
    #[serde(default)]
    name: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct GhReviewJson {
    #[serde(default)]
    author: Option<GhActorJson>,
    #[serde(default)]
    state: Option<String>,
    #[serde(default)]
    submitted_at: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct GhCheckJson {
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    context: Option<String>,
    #[serde(default)]
    workflow_name: Option<String>,
    #[serde(default)]
    status: Option<String>,
    #[serde(default)]
    conclusion: Option<String>,
    #[serde(default)]
    state: Option<String>,
    #[serde(default)]
    description: Option<String>,
    #[serde(default)]
    details_url: Option<String>,
    #[serde(default)]
    target_url: Option<String>,
    #[serde(default)]
    started_at: Option<String>,
    #[serde(default)]
    completed_at: Option<String>,
    #[serde(default)]
    is_required: Option<bool>,
}

/// Parses a single `gh pr view --json ...` JSON document into a normalized `PullRequestSnapshot`.
pub fn parse_gh_pr_view_json(
    host: &str,
    repository_key: &str,
    json: &str,
    fetched_at: i64,
) -> Result<PullRequestSnapshot, RuntimeError> {
    let raw: GhPullRequestJson = serde_json::from_str(json.trim()).map_err(|error| {
        RuntimeError::PullRequest(PullRequestError::CommandFailed(format!(
            "Failed to parse gh pr view JSON: {error}"
        )))
    })?;
    Ok(convert_gh_pr_json(host, repository_key, raw, fetched_at))
}

/// Parses a `gh pr list --json ...` JSON array into normalized `PullRequestSnapshot` records.
pub fn parse_gh_pr_list_json(
    host: &str,
    repository_key: &str,
    json: &str,
    fetched_at: i64,
) -> Result<Vec<PullRequestSnapshot>, RuntimeError> {
    let items: Vec<GhPullRequestJson> = serde_json::from_str(json.trim()).map_err(|error| {
        RuntimeError::PullRequest(PullRequestError::CommandFailed(format!(
            "Failed to parse gh pr list JSON: {error}"
        )))
    })?;
    Ok(items
        .into_iter()
        .map(|raw| convert_gh_pr_json(host, repository_key, raw, fetched_at))
        .collect())
}

/// Converts one deserialized `gh` pull request object into Pamu's `PullRequestSnapshot` DTO.
fn convert_gh_pr_json(
    host: &str,
    repository_key: &str,
    raw: GhPullRequestJson,
    fetched_at: i64,
) -> PullRequestSnapshot {
    let state = parse_gh_pr_state(&raw.state, raw.is_draft);
    let review_decision = parse_gh_review_decision(raw.review_decision.as_deref());
    let mergeability = parse_gh_mergeability(raw.mergeable.as_deref());
    let reviewers = collect_latest_reviewers(&raw.latest_reviews, &raw.reviews);
    let raw_checks: Vec<RawPullRequestCheck> = raw
        .status_check_rollup
        .into_iter()
        .enumerate()
        .filter_map(|(sequence, check)| convert_gh_check(check, sequence))
        .collect();
    let checks = dedupe_and_sort_checks(raw_checks);
    let check_statuses: Vec<PullRequestCheckStatus> =
        checks.iter().map(|check| check.status).collect();
    let checks_state = rollup_check_statuses(&check_statuses);

    PullRequestSnapshot {
        host: host.trim().to_ascii_lowercase(),
        repository_key: repository_key.trim().to_string(),
        number: raw.number,
        url: raw.url,
        title: raw.title,
        state,
        is_draft: raw.is_draft || state == PullRequestState::Draft,
        head_branch: raw.head_ref_name,
        base_branch: raw.base_ref_name,
        author_login: raw.author.and_then(|actor| actor.login),
        review_decision,
        reviewers,
        checks_state,
        checks,
        mergeability,
        merge_state_status: raw.merge_state_status.filter(|s| !s.trim().is_empty()),
        additions: raw.additions,
        deletions: raw.deletions,
        changed_files: raw.changed_files,
        updated_at: raw.updated_at,
        fetched_at,
    }
}

/// Maps GitHub PR `state` + `isDraft` fields to `PullRequestState`.
fn parse_gh_pr_state(state: &str, is_draft: bool) -> PullRequestState {
    match state.trim().to_ascii_uppercase().as_str() {
        "MERGED" => PullRequestState::Merged,
        "CLOSED" => PullRequestState::Closed,
        _ if is_draft => PullRequestState::Draft,
        _ => PullRequestState::Open,
    }
}

/// Maps GitHub GraphQL `reviewDecision` values to `PullRequestReviewDecision`.
fn parse_gh_review_decision(raw: Option<&str>) -> PullRequestReviewDecision {
    match raw
        .map(str::trim)
        .unwrap_or("")
        .to_ascii_uppercase()
        .as_str()
    {
        "APPROVED" => PullRequestReviewDecision::Approved,
        "CHANGES_REQUESTED" => PullRequestReviewDecision::ChangesRequested,
        "REVIEW_REQUIRED" => PullRequestReviewDecision::ReviewRequired,
        _ => PullRequestReviewDecision::None,
    }
}

/// Maps GitHub GraphQL `mergeable` values to `PullRequestMergeability`.
fn parse_gh_mergeability(raw: Option<&str>) -> PullRequestMergeability {
    match raw
        .map(str::trim)
        .unwrap_or("")
        .to_ascii_uppercase()
        .as_str()
    {
        "MERGEABLE" => PullRequestMergeability::Mergeable,
        "CONFLICTING" => PullRequestMergeability::Conflicting,
        _ => PullRequestMergeability::Unknown,
    }
}

/// Deduplicates reviewers by login, preferring `latestReviews` when populated and keeping latest verdict.
fn collect_latest_reviewers(
    latest_reviews: &[GhReviewJson],
    all_reviews: &[GhReviewJson],
) -> Vec<PullRequestReviewer> {
    let source = if !latest_reviews.is_empty() {
        latest_reviews
    } else {
        all_reviews
    };
    let mut by_login: HashMap<String, PullRequestReviewer> = HashMap::new();
    for review in source {
        let Some(actor) = review.author.as_ref() else {
            continue;
        };
        let Some(login) = actor
            .login
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        else {
            continue;
        };
        let state = parse_gh_reviewer_state(review.state.as_deref());
        let reviewer = PullRequestReviewer {
            login: login.to_string(),
            name: actor.name.clone().filter(|s| !s.trim().is_empty()),
            state,
            submitted_at: review.submitted_at.clone().filter(|s| !s.trim().is_empty()),
        };
        let key = login.to_ascii_lowercase();
        let replace = match by_login.get(&key) {
            None => true,
            Some(existing) => match (
                reviewer.submitted_at.as_deref(),
                existing.submitted_at.as_deref(),
            ) {
                (Some(new_ts), Some(old_ts)) => {
                    super::checks::compare_iso_timestamps(new_ts, old_ts).is_ge()
                }
                (Some(_), None) => true,
                (None, Some(_)) => false,
                (None, None) => true,
            },
        };
        if replace {
            by_login.insert(key, reviewer);
        }
    }
    let mut out: Vec<PullRequestReviewer> = by_login.into_values().collect();
    out.sort_by(|left, right| {
        left.login
            .to_ascii_lowercase()
            .cmp(&right.login.to_ascii_lowercase())
    });
    out
}

/// Maps GitHub review state strings to `PullRequestReviewerState`.
fn parse_gh_reviewer_state(raw: Option<&str>) -> PullRequestReviewerState {
    match raw
        .map(str::trim)
        .unwrap_or("")
        .to_ascii_uppercase()
        .as_str()
    {
        "APPROVED" => PullRequestReviewerState::Approved,
        "CHANGES_REQUESTED" => PullRequestReviewerState::ChangesRequested,
        "DISMISSED" => PullRequestReviewerState::Dismissed,
        "PENDING" => PullRequestReviewerState::Pending,
        _ => PullRequestReviewerState::Commented,
    }
}

/// Converts one `CheckRun` or `StatusContext` entry from `statusCheckRollup` into `RawPullRequestCheck`.
fn convert_gh_check(raw: GhCheckJson, sequence: usize) -> Option<RawPullRequestCheck> {
    let name = raw
        .name
        .or(raw.context)
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())?;
    let status = resolve_gh_check_status(
        raw.status.as_deref(),
        raw.conclusion.as_deref(),
        raw.state.as_deref(),
    );
    let workflow_name = raw
        .workflow_name
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty());
    let details_url = raw
        .details_url
        .or(raw.target_url)
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty());
    let timestamp = raw
        .completed_at
        .clone()
        .or_else(|| raw.started_at.clone())
        .filter(|value| !value.trim().is_empty());

    Some(RawPullRequestCheck {
        check: PullRequestCheck {
            name,
            workflow_name: workflow_name.clone(),
            status,
            group: check_group_for_status(status),
            description: raw
                .description
                .map(|value| value.trim().to_string())
                .filter(|value| !value.is_empty()),
            details_url,
            is_required: raw.is_required.unwrap_or(false),
            started_at: raw.started_at.filter(|value| !value.trim().is_empty()),
            completed_at: raw.completed_at.filter(|value| !value.trim().is_empty()),
        },
        workflow_name,
        timestamp,
        sequence,
    })
}

/// Resolves a `CheckRun` `(status, conclusion)` or `StatusContext` `state` into `PullRequestCheckStatus`.
fn resolve_gh_check_status(
    status: Option<&str>,
    conclusion: Option<&str>,
    context_state: Option<&str>,
) -> PullRequestCheckStatus {
    if let Some(concl) = conclusion.map(str::trim).filter(|s| !s.is_empty()) {
        return match concl.to_ascii_uppercase().as_str() {
            "SUCCESS" => PullRequestCheckStatus::Success,
            "FAILURE" | "STARTUP_FAILURE" => PullRequestCheckStatus::Failure,
            "CANCELLED" | "STALE" => PullRequestCheckStatus::Cancelled,
            "TIMED_OUT" => PullRequestCheckStatus::TimedOut,
            "ACTION_REQUIRED" => PullRequestCheckStatus::ActionRequired,
            "NEUTRAL" => PullRequestCheckStatus::Neutral,
            "SKIPPED" => PullRequestCheckStatus::Skipped,
            _ => PullRequestCheckStatus::Pending,
        };
    }
    if let Some(run_status) = status.map(str::trim).filter(|s| !s.is_empty()) {
        return match run_status.to_ascii_uppercase().as_str() {
            "IN_PROGRESS" => PullRequestCheckStatus::InProgress,
            "QUEUED" | "WAITING" | "REQUESTED" => PullRequestCheckStatus::Queued,
            "COMPLETED" => PullRequestCheckStatus::Success,
            _ => PullRequestCheckStatus::Pending,
        };
    }
    match context_state
        .map(str::trim)
        .unwrap_or("")
        .to_ascii_uppercase()
        .as_str()
    {
        "SUCCESS" => PullRequestCheckStatus::Success,
        "FAILURE" | "ERROR" => PullRequestCheckStatus::Failure,
        "EXPECTED" | "PENDING" => PullRequestCheckStatus::Pending,
        _ => PullRequestCheckStatus::Pending,
    }
}
