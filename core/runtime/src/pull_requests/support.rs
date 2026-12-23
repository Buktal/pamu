//! Pure helpers for `PullRequestService`: remote-forge classification, provider error mapping,
//! suggested PR title/body drafting, and response builders for unavailable/prepared states.

use pamu_provider_api::redaction::{UrlRedactionPolicy, redact_url};

use crate::{
    GitError, PullRequestError, RuntimeError,
    git::GitUnavailableReason,
    git_delivery::{GitPushCommitSummary, LocalPrGitContext, PullRequestForgeKind},
};

use super::{
    provider::{
        ParsedRemoteRepository, ProviderAuthProbe, build_compare_url, parse_remote_repository,
    },
    types::{
        BranchPullRequestStatus, PreparePullRequestResult, PullRequestSnapshot,
        PullRequestUnavailableReason,
    },
};

/// Extracts `(branch, parsed_repo, compare_url)` from `LocalPrGitContext` or returns an unavailable status.
pub(super) fn extract_branch_and_remote(
    ctx: &LocalPrGitContext,
) -> Result<(String, ParsedRemoteRepository, Option<String>), Box<BranchPullRequestStatus>> {
    if ctx.detached_head || ctx.current_branch.is_none() {
        return Err(Box::new(unavailable_branch_status(
            PullRequestUnavailableReason::DetachedHead,
            "Cannot inspect pull requests from a detached HEAD state",
            None,
            None,
            None,
        )));
    }
    let branch = ctx.current_branch.clone().unwrap_or_default();
    if ctx.available_remotes.is_empty() || ctx.raw_remote_url.is_none() {
        return Err(Box::new(unavailable_branch_status(
            PullRequestUnavailableReason::NoRemote,
            "No Git remote is configured for this repository",
            None,
            Some(&branch),
            None,
        )));
    }
    let Some(repo) = ctx
        .raw_remote_url
        .as_deref()
        .and_then(parse_remote_repository)
    else {
        return Err(Box::new(unavailable_branch_status(
            PullRequestUnavailableReason::UnsupportedHost,
            "Remote URL does not point to a supported pull-request host",
            None,
            Some(&branch),
            None,
        )));
    };
    let base_branch = ctx
        .pamu_merge_base
        .as_deref()
        .or(ctx.default_branch.as_deref());
    let compare_url = build_compare_url(&repo, base_branch, &branch);
    Ok((branch, repo, compare_url))
}

/// Parses the primary remote URL for `prepare_pull_request` if any remote is configured.
pub(super) fn resolve_prepare_remote(ctx: &LocalPrGitContext) -> Option<ParsedRemoteRepository> {
    if ctx.available_remotes.is_empty() {
        return None;
    }
    ctx.raw_remote_url
        .as_deref()
        .and_then(parse_remote_repository)
}

/// Returns whether a forge kind is explicitly non-GitHub and cannot be served by `GitHubCliProvider`.
pub(super) const fn is_known_unsupported_forge(kind: PullRequestForgeKind) -> bool {
    matches!(
        kind,
        PullRequestForgeKind::GitLab
            | PullRequestForgeKind::Gitea
            | PullRequestForgeKind::Bitbucket
    )
}

/// Returns whether `probe` confirms `host` is claimed by an authenticated GitHub Enterprise CLI session.
pub(super) fn is_host_claimed_by_probe(probe: &ProviderAuthProbe, host: &str) -> bool {
    probe.installed
        && probe
            .claimed_hosts
            .iter()
            .any(|claimed| claimed.eq_ignore_ascii_case(host))
}

/// Validates CLI installation and authentication state on a `ProviderAuthProbe`.
pub(super) fn check_probe_readiness(
    probe: &ProviderAuthProbe,
) -> Option<(PullRequestUnavailableReason, &'static str)> {
    if !probe.installed {
        return Some((
            PullRequestUnavailableReason::GhNotInstalled,
            PullRequestError::GhNotInstalled.summary(),
        ));
    }
    if !probe.authenticated {
        return Some((
            PullRequestUnavailableReason::GhUnauthenticated,
            PullRequestError::GhUnauthenticated.summary(),
        ));
    }
    None
}

/// Returns whether a provider creation error indicates a concurrent duplicate PR already exists.
pub(super) fn is_already_exists_pr_error(error: &RuntimeError) -> bool {
    match error {
        RuntimeError::PullRequest(PullRequestError::CommandFailed(detail)) => {
            let lower = detail.to_ascii_lowercase();
            lower.contains("already exists") && lower.contains("pull request")
        }
        _ => false,
    }
}

/// Maps a provider `RuntimeError` into a stable `(PullRequestUnavailableReason, redacted_message)` pair.
pub(super) fn map_provider_error(error: &RuntimeError) -> (PullRequestUnavailableReason, String) {
    match error {
        RuntimeError::PullRequest(PullRequestError::GhNotInstalled) => (
            PullRequestUnavailableReason::GhNotInstalled,
            PullRequestError::GhNotInstalled.summary().to_string(),
        ),
        RuntimeError::PullRequest(PullRequestError::GhUnauthenticated) => (
            PullRequestUnavailableReason::GhUnauthenticated,
            PullRequestError::GhUnauthenticated.summary().to_string(),
        ),
        RuntimeError::PullRequest(PullRequestError::PermissionDenied) => (
            PullRequestUnavailableReason::GhPermissionDenied,
            PullRequestError::PermissionDenied.summary().to_string(),
        ),
        RuntimeError::PullRequest(PullRequestError::Timeout(_)) => (
            PullRequestUnavailableReason::GhTimeout,
            PullRequestError::Timeout(String::new())
                .summary()
                .to_string(),
        ),
        RuntimeError::PullRequest(PullRequestError::UnsupportedHost) => (
            PullRequestUnavailableReason::UnsupportedHost,
            PullRequestError::UnsupportedHost.summary().to_string(),
        ),
        RuntimeError::PullRequest(PullRequestError::CommandFailed(detail)) => (
            PullRequestUnavailableReason::GhFailed,
            redact_url(detail, UrlRedactionPolicy::GitRemote),
        ),
        other => (
            PullRequestUnavailableReason::GhFailed,
            redact_url(other.summary(), UrlRedactionPolicy::GitRemote),
        ),
    }
}

/// Maps a local `GitUnavailableReason` into a descriptive English diagnostic string.
pub(super) const fn git_unavailable_message(reason: GitUnavailableReason) -> &'static str {
    match reason {
        GitUnavailableReason::GitUnavailable => "Local git CLI is not available on this machine",
        GitUnavailableReason::NotRepository => "Workspace is not inside a Git repository",
        GitUnavailableReason::WorkspaceUnavailable => "Workspace directory is unavailable on disk",
    }
}

/// Maps a local `GitUnavailableReason` into a throwing `RuntimeError` for mutating PR creation.
pub(super) const fn map_git_unavailable_to_error(reason: GitUnavailableReason) -> RuntimeError {
    match reason {
        GitUnavailableReason::GitUnavailable => RuntimeError::Git(GitError::Unavailable),
        GitUnavailableReason::NotRepository | GitUnavailableReason::WorkspaceUnavailable => {
            RuntimeError::Git(GitError::NotRepository)
        }
    }
}

/// Builds suggested PR title and markdown commit bullet summary from branch name and commits since base.
pub(super) fn build_suggested_pr_fields(
    head_branch: &str,
    commits: &[GitPushCommitSummary],
) -> (String, String) {
    if commits.len() == 1 {
        let subject = commits[0].subject.trim();
        let title = if subject.is_empty() {
            humanize_branch_name(head_branch)
        } else {
            subject.to_string()
        };
        return (title, String::new());
    }
    let title = humanize_branch_name(head_branch);
    let body = commits
        .iter()
        .filter(|commit| !commit.subject.trim().is_empty())
        .map(|commit| format!("- {} ({})", commit.subject.trim(), commit.short_oid))
        .collect::<Vec<_>>()
        .join("\n");
    (title, body)
}

/// Converts a Git branch name (for example `feat/push-engine_v2`) into a readable title draft.
fn humanize_branch_name(branch: &str) -> String {
    let tail = branch.rsplit('/').next().unwrap_or(branch).trim();
    let replaced = tail.replace(['-', '_'], " ");
    let collapsed: Vec<&str> = replaced.split_whitespace().collect();
    if collapsed.is_empty() {
        return branch.to_string();
    }
    let joined = collapsed.join(" ");
    let mut chars = joined.chars();
    match chars.next() {
        Some(first) => format!("{}{}", first.to_uppercase(), chars.as_str()),
        None => branch.to_string(),
    }
}

/// Builds an unavailable `BranchPullRequestStatus` response carrying structured reason and optional compare URL.
pub(super) fn unavailable_branch_status(
    reason: PullRequestUnavailableReason,
    message: &str,
    repo: Option<&ParsedRemoteRepository>,
    branch: Option<&str>,
    compare_url: Option<String>,
) -> BranchPullRequestStatus {
    BranchPullRequestStatus {
        available: false,
        unavailable_reason: Some(reason),
        message: Some(message.to_string()),
        forge_kind: repo
            .map(|r| r.forge_kind)
            .unwrap_or(PullRequestForgeKind::Unknown),
        host: repo.map(|r| r.host.clone()),
        repository_key: repo.map(|r| r.repository_key.clone()),
        current_branch: branch.map(str::to_string),
        pull_request: None,
        compare_url,
        from_cache: false,
        retry_after_ms: None,
    }
}

/// Builds an unavailable `PreparePullRequestResult` before remote resolution succeeds.
pub(super) fn unavailable_prepare(
    reason: PullRequestUnavailableReason,
    message: &str,
) -> PreparePullRequestResult {
    PreparePullRequestResult {
        ready: false,
        unavailable_reason: Some(reason),
        message: Some(message.to_string()),
        forge_kind: PullRequestForgeKind::Unknown,
        host: None,
        repository_key: None,
        head_branch: None,
        default_base_branch: None,
        branch_pushed: false,
        ahead_count: 0,
        behind_count: 0,
        head_equals_base: false,
        existing_pull_request: None,
        suggested_title: String::new(),
        suggested_body: String::new(),
        compare_url: None,
        gh_version: None,
        gh_account: None,
    }
}

/// Builds a `PreparePullRequestResult` from resolved remote context, probe metadata, and optional existing PR.
pub(super) fn build_prepared_outcome(
    base: &PreparedBaseFields,
    outcome: PreparedOutcomeFields,
) -> PreparePullRequestResult {
    PreparePullRequestResult {
        ready: outcome.ready,
        unavailable_reason: outcome.unavailable_reason,
        message: outcome.message,
        forge_kind: base.repo.forge_kind,
        host: Some(base.repo.host.clone()),
        repository_key: Some(base.repo.repository_key.clone()),
        head_branch: Some(base.head_branch.clone()),
        default_base_branch: base.default_base.clone(),
        branch_pushed: base.branch_pushed,
        ahead_count: base.ahead_count,
        behind_count: base.behind_count,
        head_equals_base: base.head_equals_base,
        existing_pull_request: outcome.existing_pr,
        suggested_title: base.suggested_title.clone(),
        suggested_body: base.suggested_body.clone(),
        compare_url: base.compare_url.clone(),
        gh_version: outcome.gh_version,
        gh_account: outcome.gh_account,
    }
}

/// Shared local Git and remote metadata collected once per `prepare_pull_request` call.
pub(super) struct PreparedBaseFields {
    pub repo: ParsedRemoteRepository,
    pub head_branch: String,
    pub default_base: Option<String>,
    pub branch_pushed: bool,
    pub ahead_count: u32,
    pub behind_count: u32,
    pub head_equals_base: bool,
    pub suggested_title: String,
    pub suggested_body: String,
    pub compare_url: Option<String>,
}

/// Provider-derived readiness and existing-PR fields merged into `PreparePullRequestResult`.
pub(super) struct PreparedOutcomeFields {
    pub ready: bool,
    pub unavailable_reason: Option<PullRequestUnavailableReason>,
    pub message: Option<String>,
    pub existing_pr: Option<PullRequestSnapshot>,
    pub gh_version: Option<String>,
    pub gh_account: Option<String>,
}

impl PreparedOutcomeFields {
    /// Builds a non-ready outcome carrying a structured unavailability reason and message.
    pub(super) fn unavailable(
        reason: PullRequestUnavailableReason,
        message: impl Into<String>,
        gh_version: Option<String>,
        gh_account: Option<String>,
    ) -> Self {
        Self {
            ready: false,
            unavailable_reason: Some(reason),
            message: Some(message.into()),
            existing_pr: None,
            gh_version,
            gh_account,
        }
    }
}
