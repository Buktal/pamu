//! Pure helpers for `PullRequestService`: remote-forge classification, provider error mapping,
//! suggested PR title/body drafting, and response builders for unavailable/prepared states.

use pamu_provider_api::redaction::{UrlRedactionPolicy, redact_url};

use crate::{
    GitError, PullRequestError, RuntimeError,
    git::GitUnavailableReason,
    git_delivery::{
        GitPushCommitSummary, LocalPrGitContext, PullRequestForgeKind,
        parse_remote_repository_async,
    },
};

use super::{
    provider::{ParsedRemoteRepository, ProviderAuthProbe, build_compare_url_for_head},
    service::ThreadLinkSync,
    types::{
        BranchPullRequestStatus, PreparePullRequestResult, PullRequestSnapshot,
        PullRequestTargetRemote, PullRequestUnavailableReason, ThreadPullRequestLink,
    },
};

/// Resolved push/target remote pair supporting same-repo PRs/MRs and cross-repository forks.
pub(super) struct ResolvedPrRemotes {
    pub target_repo: ParsedRemoteRepository,
    pub push_remote_name: Option<String>,
    pub target_remote_name: String,
    pub available_target_remotes: Vec<PullRequestTargetRemote>,
    pub is_cross_repo_fork: bool,
    pub head_owner: Option<String>,
    pub head_repository_key: Option<String>,
}

impl ResolvedPrRemotes {
    /// Returns `head_owner` only for cross-repository forks when constructing browser compare URLs.
    pub(super) fn compare_head_owner(&self) -> Option<&str> {
        self.is_cross_repo_fork
            .then_some(self.head_owner.as_deref())
            .flatten()
    }
}

/// Resolves target remote selection, cross-repo fork coordinates, and candidate target remotes
/// asynchronously using managed `ssh -G` host alias resolution when needed.
pub(super) async fn resolve_pr_remotes(
    ctx: &LocalPrGitContext,
    target_remote_override: Option<&str>,
) -> Result<Option<ResolvedPrRemotes>, String> {
    if ctx.available_remotes.is_empty() {
        return Ok(None);
    }
    let push_remote_name = ctx.push_remote.clone();
    let push_repo = match ctx.push_remote_url.as_deref() {
        Some(url) => parse_remote_repository_async(url).await,
        None => None,
    };

    let trimmed_override = target_remote_override
        .map(str::trim)
        .filter(|value| !value.is_empty());
    let (target_remote_name, target_url) = if let Some(requested) = trimmed_override {
        let Some((_, url)) = ctx.remote_urls.iter().find(|(name, _)| name == requested) else {
            return Err(format!("Configured Git remote '{requested}' was not found"));
        };
        (requested.to_string(), Some(url.as_str()))
    } else if let Some(target) = ctx.pr_target_remote.as_deref() {
        let url = ctx
            .pr_target_remote_url
            .as_deref()
            .or_else(|| {
                ctx.remote_urls
                    .iter()
                    .find(|(name, _)| name == target)
                    .map(|(_, url)| url.as_str())
            })
            .or(ctx.push_remote_url.as_deref());
        (target.to_string(), url)
    } else if let Some(push) = ctx.push_remote.as_deref() {
        (push.to_string(), ctx.push_remote_url.as_deref())
    } else {
        return Ok(None);
    };

    let target_repo = match target_url {
        Some(url) => match parse_remote_repository_async(url).await {
            Some(repo) => repo,
            None => return Ok(None),
        },
        None => return Ok(None),
    };

    let is_cross_repo_fork = push_repo.as_ref().is_some_and(|push| {
        push.host.eq_ignore_ascii_case(&target_repo.host)
            && !push
                .repository_key
                .eq_ignore_ascii_case(&target_repo.repository_key)
    });
    let head_owner = if is_cross_repo_fork {
        push_repo
            .as_ref()
            .and_then(|push| push.owner().map(str::to_string))
    } else {
        target_repo.owner().map(str::to_string)
    };
    let head_repository_key = if is_cross_repo_fork {
        push_repo.as_ref().map(|push| push.repository_key.clone())
    } else {
        None
    };

    let available_target_remotes =
        collect_available_target_remotes(&ctx.remote_urls, push_repo.as_ref()).await;

    Ok(Some(ResolvedPrRemotes {
        target_repo,
        push_remote_name,
        target_remote_name,
        available_target_remotes,
        is_cross_repo_fork,
        head_owner,
        head_repository_key,
    }))
}

/// Resolves all candidate target remotes compatible with `push_repo`'s host asynchronously.
async fn collect_available_target_remotes(
    remote_urls: &[(String, String)],
    push_repo: Option<&ParsedRemoteRepository>,
) -> Vec<PullRequestTargetRemote> {
    let mut targets = Vec::with_capacity(remote_urls.len());
    for (name, url) in remote_urls {
        let Some(repo) = parse_remote_repository_async(url).await else {
            continue;
        };
        if is_known_unsupported_forge(repo.forge_kind) {
            continue;
        }
        if let Some(push) = push_repo
            && !repo.host.eq_ignore_ascii_case(&push.host)
        {
            continue;
        }
        let cross_fork = push_repo.is_some_and(|push| {
            push.host.eq_ignore_ascii_case(&repo.host)
                && !push
                    .repository_key
                    .eq_ignore_ascii_case(&repo.repository_key)
        });
        targets.push(PullRequestTargetRemote {
            remote_name: name.clone(),
            host: repo.host,
            repository_key: repo.repository_key,
            forge_kind: repo.forge_kind,
            is_cross_repo_fork: cross_fork,
        });
    }
    targets
}

/// Extracts `(branch, resolved_remotes, compare_url)` from `LocalPrGitContext` or returns an unavailable status.
pub(super) async fn extract_branch_and_remote(
    ctx: &LocalPrGitContext,
) -> Result<(String, ResolvedPrRemotes, Option<String>), Box<BranchPullRequestStatus>> {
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
    if ctx.available_remotes.is_empty() || ctx.push_remote_url.is_none() {
        return Err(Box::new(unavailable_branch_status(
            PullRequestUnavailableReason::NoRemote,
            "No Git remote is configured for this repository",
            None,
            Some(&branch),
            None,
        )));
    }
    let Some(remotes) = resolve_pr_remotes(ctx, None).await.ok().flatten() else {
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
    let lookup_head = ctx.pushed_remote_branch.as_deref().unwrap_or(&branch);
    let compare_url = build_compare_url_for_head(
        &remotes.target_repo,
        base_branch,
        remotes.compare_head_owner(),
        lookup_head,
    );
    Ok((branch, remotes, compare_url))
}

/// Returns whether a forge kind is explicitly unsupported by all built-in CLI providers.
pub(super) const fn is_known_unsupported_forge(kind: PullRequestForgeKind) -> bool {
    matches!(
        kind,
        PullRequestForgeKind::Gitea | PullRequestForgeKind::Bitbucket
    )
}

/// Returns whether `probe` confirms `host` is claimed by an authenticated CLI session.
pub(super) fn is_host_claimed_by_probe(probe: &ProviderAuthProbe, host: &str) -> bool {
    probe.installed
        && probe
            .claimed_hosts
            .iter()
            .any(|claimed| claimed.eq_ignore_ascii_case(host))
}

/// Validates CLI installation and authentication state on a `ProviderAuthProbe` for `forge_kind`.
pub(super) fn check_probe_readiness(
    forge_kind: PullRequestForgeKind,
    probe: &ProviderAuthProbe,
) -> Option<(PullRequestUnavailableReason, &'static str)> {
    let is_gitlab = forge_kind == PullRequestForgeKind::GitLab;
    if !probe.installed {
        return Some(if is_gitlab {
            (
                PullRequestUnavailableReason::GlabNotInstalled,
                PullRequestError::GlabNotInstalled.summary(),
            )
        } else {
            (
                PullRequestUnavailableReason::GhNotInstalled,
                PullRequestError::GhNotInstalled.summary(),
            )
        });
    }
    if !probe.authenticated {
        return Some(if is_gitlab {
            (
                PullRequestUnavailableReason::GlabUnauthenticated,
                PullRequestError::GlabUnauthenticated.summary(),
            )
        } else {
            (
                PullRequestUnavailableReason::GhUnauthenticated,
                PullRequestError::GhUnauthenticated.summary(),
            )
        });
    }
    None
}

/// Returns whether a provider creation error indicates a concurrent duplicate PR or MR already exists.
pub(super) fn is_already_exists_pr_error(error: &RuntimeError) -> bool {
    match error {
        RuntimeError::PullRequest(PullRequestError::CommandFailed(detail)) => {
            let lower = detail.to_ascii_lowercase();
            lower.contains("already exists")
                && (lower.contains("pull request") || lower.contains("merge request"))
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
        RuntimeError::PullRequest(PullRequestError::GlabNotInstalled) => (
            PullRequestUnavailableReason::GlabNotInstalled,
            PullRequestError::GlabNotInstalled.summary().to_string(),
        ),
        RuntimeError::PullRequest(PullRequestError::GlabUnauthenticated) => (
            PullRequestUnavailableReason::GlabUnauthenticated,
            PullRequestError::GlabUnauthenticated.summary().to_string(),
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
        push_remote_name: None,
        target_remote_name: None,
        available_target_remotes: Vec::new(),
        is_cross_repo_fork: false,
        head_owner: None,
        head_branch: None,
        pushed_remote_branch: None,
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
        push_remote_name: base.push_remote_name.clone(),
        target_remote_name: Some(base.target_remote_name.clone()),
        available_target_remotes: base.available_target_remotes.clone(),
        is_cross_repo_fork: base.is_cross_repo_fork,
        head_owner: base.head_owner.clone(),
        head_branch: Some(base.head_branch.clone()),
        pushed_remote_branch: base.pushed_remote_branch.clone(),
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
    pub push_remote_name: Option<String>,
    pub target_remote_name: String,
    pub available_target_remotes: Vec<PullRequestTargetRemote>,
    pub is_cross_repo_fork: bool,
    pub head_owner: Option<String>,
    pub head_repository_key: Option<String>,
    pub head_branch: String,
    pub pushed_remote_branch: Option<String>,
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

/// Builds a persisted `ThreadPullRequestLink` record from a `ThreadLinkSync` payload.
pub(super) fn build_thread_pull_request_link(sync: &ThreadLinkSync<'_>) -> ThreadPullRequestLink {
    ThreadPullRequestLink {
        thread_id: sync.thread_id,
        host: sync.snapshot.host.clone(),
        repository_key: sync.snapshot.repository_key.clone(),
        pr_number: sync.snapshot.number,
        url: sync.snapshot.url.clone(),
        title: sync.snapshot.title.clone(),
        state: sync.snapshot.state,
        head_branch: sync.snapshot.head_branch.clone(),
        base_branch: sync.snapshot.base_branch.clone(),
        review_decision: sync.snapshot.review_decision,
        checks_state: sync.snapshot.checks_state,
        mergeability: sync.snapshot.mergeability,
        source: sync.source,
        linked_at: sync.now_ms,
        updated_at: sync.now_ms,
    }
}
