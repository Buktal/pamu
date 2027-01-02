//! Live PR/MR status inspection for managed worktree branches bound via `branch.<name>.pamu-pr-ref`.
//! Resolves the exact checked-out PR/MR directly by `(forge_kind, host, repository_key, pr_number)`
//! even when fork branch collision renamed the local branch to `pamu/pr-<num>-<hex>`.

use uuid::Uuid;

use crate::git_delivery::{
    CheckedOutPullRequestRef, LocalPrGitContext, ParsedRemoteRepository, PullRequestForgeKind,
    build_compare_url_for_head,
};

use super::{
    cache::{PullRequestCacheEntryLookup, PullRequestCacheKey},
    router::resolve_provider_for_feedback,
    service::{PullRequestService, ThreadLinkSync},
    support::map_provider_error,
    types::{
        BranchPullRequestStatus, PullRequestLinkSource, PullRequestSnapshot,
        PullRequestUnavailableReason,
    },
};

/// Borrowed context shared across cache lookup, live fetch, and response assembly for checked-out PRs.
struct CheckedOutPrContext<'a> {
    key: PullRequestCacheKey,
    repo: ParsedRemoteRepository,
    branch: &'a str,
    compare_url: Option<String>,
    thread_id: Option<Uuid>,
    now_ms: i64,
}

impl PullRequestService {
    /// Inspects live PR/MR status for a branch checked out via PR/MR checkout (`branch.<name>.pamu-pr-ref`),
    /// honoring fresh cache/backoff unless `force_refresh` is set and syncing `thread_pull_requests`.
    pub(super) async fn get_checked_out_pr_status(
        &self,
        ctx: &LocalPrGitContext,
        checked_out_pr: CheckedOutPullRequestRef,
        thread_id: Option<Uuid>,
        force_refresh: bool,
    ) -> BranchPullRequestStatus {
        let branch = ctx.current_branch.as_deref().unwrap_or("");
        let repo = ParsedRemoteRepository {
            host: checked_out_pr.host.clone(),
            repository_key: checked_out_pr.repository_key.clone(),
            forge_kind: checked_out_pr.forge_kind,
        };
        let lookup = CheckedOutPrContext {
            key: PullRequestCacheKey::new(&repo.host, &repo.repository_key, branch),
            compare_url: build_compare_url_for_head(
                &repo,
                ctx.pamu_merge_base
                    .as_deref()
                    .or(ctx.default_branch.as_deref()),
                None,
                branch,
            ),
            repo,
            branch,
            thread_id,
            now_ms: (self.inner.clock)(),
        };

        if !force_refresh && let Some(cached) = self.try_serve_checked_out_pr_cache(&lookup).await {
            return cached;
        }
        self.fetch_checked_out_pr_live(&lookup, &checked_out_pr)
            .await
    }

    /// Serves a fresh cached snapshot or active backoff window for a checked-out PR/MR branch.
    async fn try_serve_checked_out_pr_cache(
        &self,
        lookup: &CheckedOutPrContext<'_>,
    ) -> Option<BranchPullRequestStatus> {
        let entry = self
            .inner
            .cache
            .lock()
            .expect("lock poisoned")
            .lookup_with_forge(&lookup.key, lookup.now_ms);
        match entry {
            PullRequestCacheEntryLookup::Hit {
                forge_kind,
                snapshot,
            } => {
                let snapshot = snapshot.map(|boxed| *boxed);
                if let (Some(tid), Some(pr)) = (lookup.thread_id, snapshot.as_ref()) {
                    self.sync_thread_link_best_effort(ThreadLinkSync {
                        thread_id: tid,
                        snapshot: pr,
                        source: PullRequestLinkSource::Discovered,
                        now_ms: lookup.now_ms,
                    })
                    .await;
                }
                Some(build_available(lookup, forge_kind, snapshot, true))
            }
            PullRequestCacheEntryLookup::Backoff {
                forge_kind,
                reason,
                message,
                retry_after_ms,
            } => Some(build_unavailable(
                lookup,
                forge_kind,
                reason,
                message,
                true,
                Some(retry_after_ms),
            )),
            PullRequestCacheEntryLookup::Miss => None,
        }
    }

    /// Fetches live PR/MR status via `provider.view_pull_request`, updating cache and thread links.
    async fn fetch_checked_out_pr_live(
        &self,
        lookup: &CheckedOutPrContext<'_>,
        pr_ref: &CheckedOutPullRequestRef,
    ) -> BranchPullRequestStatus {
        let provider = match resolve_provider_for_feedback(
            &self.inner.registry,
            &self.inner.host_forges,
            &pr_ref.host,
            Some(pr_ref.forge_kind),
        )
        .await
        {
            Ok(provider) => provider,
            Err(error) => {
                let (reason, message) = map_provider_error(&error);
                let backoff_ms = self
                    .inner
                    .cache
                    .lock()
                    .expect("lock poisoned")
                    .record_failure_with_forge(
                        lookup.key.clone(),
                        pr_ref.forge_kind,
                        reason,
                        message.clone(),
                        lookup.now_ms,
                    );
                return build_unavailable(
                    lookup,
                    pr_ref.forge_kind,
                    reason,
                    message,
                    false,
                    Some(backoff_ms),
                );
            }
        };

        match provider
            .view_pull_request(&pr_ref.host, &pr_ref.repository_key, pr_ref.pr_number)
            .await
        {
            Ok(mut snapshot) => {
                if snapshot.forge_kind == PullRequestForgeKind::Unknown {
                    snapshot.forge_kind = pr_ref.forge_kind;
                }
                let completed_ms = (self.inner.clock)();
                self.inner
                    .cache
                    .lock()
                    .expect("lock poisoned")
                    .record_success_with_forge(
                        lookup.key.clone(),
                        snapshot.forge_kind,
                        Some(snapshot.clone()),
                        completed_ms,
                    );
                if let Some(tid) = lookup.thread_id {
                    self.sync_thread_link_best_effort(ThreadLinkSync {
                        thread_id: tid,
                        snapshot: &snapshot,
                        source: PullRequestLinkSource::Discovered,
                        now_ms: completed_ms,
                    })
                    .await;
                }
                build_available(lookup, snapshot.forge_kind, Some(snapshot), false)
            }
            Err(error) => {
                let completed_ms = (self.inner.clock)();
                let (reason, message) = map_provider_error(&error);
                let backoff_ms = self
                    .inner
                    .cache
                    .lock()
                    .expect("lock poisoned")
                    .record_failure_with_forge(
                        lookup.key.clone(),
                        pr_ref.forge_kind,
                        reason,
                        message.clone(),
                        completed_ms,
                    );
                build_unavailable(
                    lookup,
                    pr_ref.forge_kind,
                    reason,
                    message,
                    false,
                    Some(backoff_ms),
                )
            }
        }
    }
}

/// Builds an available `BranchPullRequestStatus` for a branch bound via `branch.<name>.pamu-pr-ref`.
fn build_available(
    lookup: &CheckedOutPrContext<'_>,
    forge_kind: PullRequestForgeKind,
    pull_request: Option<PullRequestSnapshot>,
    from_cache: bool,
) -> BranchPullRequestStatus {
    let effective_forge = if forge_kind != PullRequestForgeKind::Unknown {
        forge_kind
    } else {
        lookup.repo.forge_kind
    };
    BranchPullRequestStatus {
        available: true,
        unavailable_reason: None,
        message: None,
        forge_kind: effective_forge,
        host: Some(lookup.repo.host.clone()),
        repository_key: Some(lookup.repo.repository_key.clone()),
        current_branch: Some(lookup.branch.to_string()),
        pull_request,
        compare_url: lookup.compare_url.clone(),
        from_cache,
        retry_after_ms: None,
    }
}

/// Builds an unavailable `BranchPullRequestStatus` for a branch bound via `branch.<name>.pamu-pr-ref`.
fn build_unavailable(
    lookup: &CheckedOutPrContext<'_>,
    forge_kind: PullRequestForgeKind,
    reason: PullRequestUnavailableReason,
    message: String,
    from_cache: bool,
    retry_after_ms: Option<i64>,
) -> BranchPullRequestStatus {
    BranchPullRequestStatus {
        available: false,
        unavailable_reason: Some(reason),
        message: Some(message),
        forge_kind,
        host: Some(lookup.repo.host.clone()),
        repository_key: Some(lookup.repo.repository_key.clone()),
        current_branch: Some(lookup.branch.to_string()),
        pull_request: None,
        compare_url: lookup.compare_url.clone(),
        from_cache,
        retry_after_ms,
    }
}
