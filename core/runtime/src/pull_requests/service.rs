//! Host-independent sibling `PullRequestService` coordinating PR status inspection, pre-flight
//! creation checks, duplicate-safe PR creation, bounded LRU caching with exponential failure
//! backoff, thread PR auto-linking, reverse linked-thread lookup, and active delivery exit barriers.

use std::sync::{Arc, Mutex as StdMutex, Weak};

use uuid::Uuid;

use crate::{
    AgentRuntime, GitError, PullRequestError, RuntimeError,
    git::{GitService, PushInvalidationTargets, PushSucceededHook, remote::LocalPrGitContext},
    support::now_epoch_millis,
    workspace::ExecutionRoot,
};

use super::{
    cache::{PullRequestCache, PullRequestCacheKey, PullRequestCacheLookup},
    delivery_registry::{
        ActiveGitDeliveryEntry, ActiveGitDeliveryRegistry, GitDeliveryExitSummaryProvider,
    },
    provider::{
        CreateProviderPullRequestParams, ParsedRemoteRepository, PullRequestProvider,
        parse_remote_repository,
    },
    support::{
        extract_branch_and_remote, git_unavailable_message, is_already_exists_pr_error,
        is_host_claimed_by_probe, is_known_unsupported_forge, map_git_unavailable_to_error,
        map_provider_error, unavailable_branch_status,
    },
    types::{
        ActiveGitDeliverySummary, BranchPullRequestStatus, BranchPullRequestStatusRequest,
        CreatePullRequestOutcome, CreatePullRequestRequest, CreatePullRequestResult,
        GitDeliveryKind, MAX_PULL_REQUESTS_PER_THREAD, PR_CACHE_MAX_ENTRIES, PR_CACHE_TTL_MS,
        PullRequestForgeKind, PullRequestLinkSource, PullRequestLinkedThread,
        PullRequestLinkedThreadsRequest, PullRequestSnapshot, PullRequestUnavailableReason,
        ThreadPullRequestLink,
    },
};

/// Injectable wall-clock provider returning epoch milliseconds (defaults to `now_epoch_millis`).
pub type PullRequestClock = Arc<dyn Fn() -> i64 + Send + Sync>;

/// Shared interior state backing cloned `PullRequestService` sibling handles.
pub(super) struct PullRequestServiceInner {
    pub(super) runtime: AgentRuntime,
    pub(super) git: GitService,
    pub(super) provider: Arc<dyn PullRequestProvider>,
    pub(super) delivery_registry: Arc<ActiveGitDeliveryRegistry>,
    pub(super) cache: StdMutex<PullRequestCache>,
    pub(super) clock: PullRequestClock,
}

/// Compact context for branch PR status cache lookup and provider fetch.
struct BranchStatusLookupContext {
    key: PullRequestCacheKey,
    repo: ParsedRemoteRepository,
    branch: String,
    compare_url: Option<String>,
    thread_id: Option<Uuid>,
    workspace_id: Uuid,
    now_ms: i64,
}

impl BranchStatusLookupContext {
    /// Builds an available `BranchPullRequestStatus` response from this lookup context.
    fn available_status(
        &self,
        pull_request: Option<PullRequestSnapshot>,
        from_cache: bool,
    ) -> BranchPullRequestStatus {
        // A successful cache hit for a previously-unknown custom host implies GHE support.
        let forge_kind = if self.repo.forge_kind == PullRequestForgeKind::Unknown {
            PullRequestForgeKind::GitHubEnterprise
        } else {
            self.repo.forge_kind
        };
        BranchPullRequestStatus {
            available: true,
            unavailable_reason: None,
            message: None,
            forge_kind,
            host: Some(self.repo.host.clone()),
            repository_key: Some(self.repo.repository_key.clone()),
            current_branch: Some(self.branch.clone()),
            pull_request,
            compare_url: self.compare_url.clone(),
            from_cache,
            retry_after_ms: None,
        }
    }

    /// Builds an unavailable `BranchPullRequestStatus` response carrying failure reason and backoff.
    fn unavailable_status(
        &self,
        reason: PullRequestUnavailableReason,
        message: String,
        from_cache: bool,
        retry_after_ms: Option<i64>,
    ) -> BranchPullRequestStatus {
        let forge_kind = if self.repo.forge_kind == PullRequestForgeKind::Unknown
            && reason != PullRequestUnavailableReason::UnsupportedHost
        {
            PullRequestForgeKind::GitHubEnterprise
        } else {
            self.repo.forge_kind
        };
        BranchPullRequestStatus {
            available: false,
            unavailable_reason: Some(reason),
            message: Some(message),
            forge_kind,
            host: Some(self.repo.host.clone()),
            repository_key: Some(self.repo.repository_key.clone()),
            current_branch: Some(self.branch.clone()),
            pull_request: None,
            compare_url: self.compare_url.clone(),
            from_cache,
            retry_after_ms,
        }
    }
}

/// Compact context struct supplying inputs to duplicate-safe PR creation.
struct CreateExecutionParams<'a> {
    repo: &'a ParsedRemoteRepository,
    head_branch: &'a str,
    base_branch: &'a str,
    title: String,
    body: String,
    draft: bool,
    branch_pushed: bool,
    thread_id: Option<Uuid>,
}

/// Compact context struct describing a local thread-to-PR auto-link synchronization.
pub(super) struct ThreadLinkSync<'a> {
    pub(super) thread_id: Uuid,
    pub(super) workspace_id: Option<Uuid>,
    pub(super) snapshot: &'a PullRequestSnapshot,
    pub(super) source: PullRequestLinkSource,
    pub(super) now_ms: i64,
}

/// Weak `GitDeliveryExitSummaryProvider` reporting active remote pushes and PR creations without
/// retaining a strong reference cycle back to `AgentRuntime`.
struct ServiceDeliveryExitProvider {
    weak: Weak<PullRequestServiceInner>,
}

impl GitDeliveryExitSummaryProvider for ServiceDeliveryExitProvider {
    /// Returns deterministic summaries of all active remote push and PR creation deliveries.
    fn active_git_deliveries(&self) -> Vec<ActiveGitDeliverySummary> {
        let Some(inner) = self.weak.upgrade() else {
            return Vec::new();
        };
        inner
            .delivery_registry
            .exit_summaries(|workspace_id| inner.runtime.cached_workspace_name_sync(workspace_id))
    }
}

/// Host-independent sibling service managing pull-request discovery, creation, bounded LRU caching
/// with exponential failure backoff, thread PR auto-linking, and reverse thread lookup.
#[derive(Clone)]
pub struct PullRequestService {
    pub(super) inner: Arc<PullRequestServiceInner>,
}

impl PullRequestService {
    /// Creates a `PullRequestService` backed by `provider` with production cache bounds (128 entries, 60s TTL).
    pub fn new(
        runtime: AgentRuntime,
        git: GitService,
        provider: Arc<dyn PullRequestProvider>,
    ) -> Self {
        Self::with_cache_config(
            runtime,
            git,
            provider,
            PR_CACHE_MAX_ENTRIES,
            PR_CACHE_TTL_MS as i64,
            Arc::new(now_epoch_millis),
        )
    }

    /// Creates a `PullRequestService` with explicit cache bounds and clock source for deterministic testing.
    pub fn with_cache_config(
        runtime: AgentRuntime,
        git: GitService,
        provider: Arc<dyn PullRequestProvider>,
        max_entries: usize,
        ttl_ms: i64,
        clock: PullRequestClock,
    ) -> Self {
        let delivery_registry = git.delivery_registry();
        Self {
            inner: Arc::new(PullRequestServiceInner {
                runtime,
                git,
                provider,
                delivery_registry,
                cache: StdMutex::new(PullRequestCache::new(max_entries, ttl_ms)),
                clock,
            }),
        }
    }

    /// Returns a weak exit-summary provider reporting active remote deliveries to `AgentRuntime::exit_summary`.
    pub(crate) fn weak_exit_summary_provider(&self) -> Arc<dyn GitDeliveryExitSummaryProvider> {
        Arc::new(ServiceDeliveryExitProvider {
            weak: Arc::downgrade(&self.inner),
        })
    }

    /// Returns a weak post-push hook invalidating cached PR snapshots for every pushed remote URL and branch pair.
    pub(crate) fn weak_push_succeeded_hook(&self) -> PushSucceededHook {
        let weak = Arc::downgrade(&self.inner);
        Arc::new(move |targets: &PushInvalidationTargets| {
            let Some(inner) = weak.upgrade() else {
                return;
            };
            let mut cache = inner
                .cache
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            for raw_url in &targets.remote_urls {
                if let Some(repo) = parse_remote_repository(raw_url) {
                    for branch in &targets.branches {
                        cache.invalidate(&repo.host, &repo.repository_key, branch);
                    }
                }
            }
        })
    }

    /// Invalidates any cached PR snapshot or failure backoff window for `(host, repository_key, branch)`.
    pub fn invalidate_branch_cache(&self, host: &str, repository_key: &str, branch: &str) {
        self.inner
            .cache
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .invalidate(host, repository_key, branch);
    }

    /// Inspects the current branch's pull-request status, review decision, and deduplicated CI checks,
    /// serving fresh cache hits / backoff windows unless `force_refresh` is set, and auto-linking `thread_id`.
    pub async fn get_branch_pull_request(
        &self,
        request: BranchPullRequestStatusRequest,
    ) -> Result<BranchPullRequestStatus, RuntimeError> {
        let target = ExecutionRoot::new(request.workspace_id, request.worktree_path.clone());
        let (resolved_root, context_result) = self.inner.git.collect_pr_git_context(target).await?;
        let ctx = match context_result {
            Ok(ctx) => ctx,
            Err(reason) => {
                return Ok(unavailable_branch_status(
                    PullRequestUnavailableReason::NotRepository,
                    git_unavailable_message(reason),
                    None,
                    None,
                    None,
                ));
            }
        };

        let (branch, repo, compare_url) = match extract_branch_and_remote(&ctx) {
            Ok(parts) => parts,
            Err(status) => return Ok(*status),
        };
        if is_known_unsupported_forge(repo.forge_kind) {
            return Ok(unavailable_branch_status(
                PullRequestUnavailableReason::UnsupportedHost,
                PullRequestError::UnsupportedHost.summary(),
                Some(&repo),
                Some(&branch),
                compare_url,
            ));
        }

        let mut lookup = BranchStatusLookupContext {
            key: PullRequestCacheKey::new(&repo.host, &repo.repository_key, &branch),
            repo,
            branch,
            compare_url,
            thread_id: request.thread_id,
            workspace_id: resolved_root.workspace_id,
            now_ms: (self.inner.clock)(),
        };
        if !request.force_refresh
            && let Some(cached) = self.try_serve_cached_status(&lookup).await
        {
            return Ok(cached);
        }

        match self
            .resolve_supported_repo_for_status(lookup.repo, &lookup.branch, &lookup.compare_url)
            .await
        {
            Ok(supported) => lookup.repo = supported,
            Err(status) => {
                let mut status = *status;
                let reason = status
                    .unavailable_reason
                    .unwrap_or(PullRequestUnavailableReason::UnsupportedHost);
                let message = status
                    .message
                    .clone()
                    .unwrap_or_else(|| PullRequestError::UnsupportedHost.summary().to_string());
                let backoff_ms = self
                    .inner
                    .cache
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner())
                    .record_failure(lookup.key, reason, message, lookup.now_ms);
                status.retry_after_ms = Some(backoff_ms);
                return Ok(status);
            }
        }
        Ok(self.fetch_and_cache_branch_status(lookup).await)
    }

    /// Creates a pull request (or returns `opened_existing` if an open PR already exists),
    /// registers an active delivery exit barrier, links `thread_id`, and invalidates cached status.
    pub async fn create_pull_request(
        &self,
        request: CreatePullRequestRequest,
    ) -> Result<CreatePullRequestResult, RuntimeError> {
        self.inner.runtime.ensure_not_shutting_down().await?;
        let title = request.title.trim().to_string();
        if title.is_empty() {
            return Err(RuntimeError::PullRequest(PullRequestError::EmptyTitle));
        }
        let base_branch = request.base_branch.trim().to_string();
        if base_branch.is_empty()
            || base_branch.starts_with('-')
            || base_branch.chars().any(char::is_control)
        {
            return Err(RuntimeError::PullRequest(PullRequestError::CommandFailed(
                "Invalid pull request base branch name".into(),
            )));
        }

        let target = ExecutionRoot::new(request.workspace_id, request.worktree_path.clone());
        let (resolved_root, context_result) = self.inner.git.collect_pr_git_context(target).await?;
        let ctx = context_result.map_err(map_git_unavailable_to_error)?;

        if ctx.detached_head || ctx.current_branch.is_none() {
            return Err(RuntimeError::Git(GitError::DetachedHead));
        }
        let head_branch = ctx.current_branch.clone().unwrap_or_default();
        if head_branch == base_branch {
            return Err(RuntimeError::PullRequest(PullRequestError::HeadEqualsBase));
        }
        let repo = self.resolve_supported_repo_for_create(&ctx).await?;

        let delivery_guard = self
            .inner
            .delivery_registry
            .register(ActiveGitDeliveryEntry {
                operation_id: Uuid::new_v4().to_string(),
                kind: GitDeliveryKind::CreatePullRequest,
                workspace_id: resolved_root.workspace_id,
                execution_root: resolved_root.execution_path.to_string_lossy().into_owned(),
                branch_name: Some(head_branch.clone()),
                remote_name: ctx.primary_remote.clone(),
            });

        let create_future = self.execute_create_or_reuse(CreateExecutionParams {
            repo: &repo,
            head_branch: &head_branch,
            base_branch: &base_branch,
            title,
            body: request.body,
            draft: request.draft,
            branch_pushed: ctx.branch_pushed,
            thread_id: request.thread_id,
        });
        let outcome = tokio::select! {
            biased;
            _ = delivery_guard.cancelled() => {
                return Err(RuntimeError::PullRequest(PullRequestError::CommandFailed(
                    "Pull request creation was cancelled".into(),
                )));
            }
            res = create_future => res?,
        };
        drop(delivery_guard);

        self.invalidate_branch_cache(&repo.host, &repo.repository_key, &head_branch);

        if let Some(thread_id) = request.thread_id {
            let link_source = match outcome.outcome {
                CreatePullRequestOutcome::Created => PullRequestLinkSource::Created,
                CreatePullRequestOutcome::OpenedExisting => PullRequestLinkSource::Discovered,
            };
            self.sync_thread_link_enforcing_cap(ThreadLinkSync {
                thread_id,
                workspace_id: Some(resolved_root.workspace_id),
                snapshot: &outcome.pull_request,
                source: link_source,
                now_ms: (self.inner.clock)(),
            })
            .await?;
        }
        Ok(outcome)
    }

    /// Lists all persisted pull requests associated with `thread_id`, ordered most recently updated first.
    pub async fn list_thread_pull_requests(
        &self,
        thread_id: Uuid,
    ) -> Result<Vec<ThreadPullRequestLink>, RuntimeError> {
        self.inner
            .runtime
            .list_thread_pull_requests(thread_id)
            .await
    }

    /// Reverse-looks up all non-deleted local threads associated with `(host, repository_key, pr_number)`.
    pub async fn list_pull_request_linked_threads(
        &self,
        request: PullRequestLinkedThreadsRequest,
    ) -> Result<Vec<PullRequestLinkedThread>, RuntimeError> {
        self.inner
            .runtime
            .list_pull_request_linked_threads(
                request.workspace_id,
                &request.host,
                &request.repository_key,
                request.pr_number,
            )
            .await
    }

    /// Attempts to satisfy a branch status request from fresh cache or active failure backoff.
    async fn try_serve_cached_status(
        &self,
        lookup: &BranchStatusLookupContext,
    ) -> Option<BranchPullRequestStatus> {
        let entry = self
            .inner
            .cache
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .lookup(&lookup.key, lookup.now_ms);
        match entry {
            PullRequestCacheLookup::Hit(snapshot) => {
                let snapshot = snapshot.map(|boxed| *boxed);
                if let (Some(thread_id), Some(pr)) = (lookup.thread_id, snapshot.as_ref()) {
                    self.sync_thread_link_best_effort(ThreadLinkSync {
                        thread_id,
                        workspace_id: Some(lookup.workspace_id),
                        snapshot: pr,
                        source: PullRequestLinkSource::Discovered,
                        now_ms: lookup.now_ms,
                    })
                    .await;
                }
                Some(lookup.available_status(snapshot, true))
            }
            PullRequestCacheLookup::Backoff {
                reason,
                message,
                retry_after_ms,
            } => Some(lookup.unavailable_status(reason, message, true, Some(retry_after_ms))),
            PullRequestCacheLookup::Miss => None,
        }
    }

    /// Fetches branch PR status from `provider`, updates LRU cache / failure backoff, and auto-links `thread_id`.
    async fn fetch_and_cache_branch_status(
        &self,
        lookup: BranchStatusLookupContext,
    ) -> BranchPullRequestStatus {
        match self
            .inner
            .provider
            .find_branch_pull_request(lookup.repo.branch_ref(&lookup.branch))
            .await
        {
            Ok(snapshot) => {
                self.inner
                    .cache
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner())
                    .record_success(lookup.key.clone(), snapshot.clone(), lookup.now_ms);
                if let (Some(thread_id), Some(pr)) = (lookup.thread_id, snapshot.as_ref()) {
                    self.sync_thread_link_best_effort(ThreadLinkSync {
                        thread_id,
                        workspace_id: Some(lookup.workspace_id),
                        snapshot: pr,
                        source: PullRequestLinkSource::Discovered,
                        now_ms: lookup.now_ms,
                    })
                    .await;
                }
                lookup.available_status(snapshot, false)
            }
            Err(error) => {
                let (reason, message) = map_provider_error(&error);
                let backoff_ms = self
                    .inner
                    .cache
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner())
                    .record_failure(lookup.key.clone(), reason, message.clone(), lookup.now_ms);
                lookup.unavailable_status(reason, message, false, Some(backoff_ms))
            }
        }
    }

    /// Resolves whether a parsed remote repository is supported by the active provider for status queries.
    async fn resolve_supported_repo_for_status(
        &self,
        mut repo: ParsedRemoteRepository,
        branch: &str,
        compare_url: &Option<String>,
    ) -> Result<ParsedRemoteRepository, Box<BranchPullRequestStatus>> {
        if is_known_unsupported_forge(repo.forge_kind) {
            return Err(Box::new(unavailable_branch_status(
                PullRequestUnavailableReason::UnsupportedHost,
                PullRequestError::UnsupportedHost.summary(),
                Some(&repo),
                Some(branch),
                compare_url.clone(),
            )));
        }
        if repo.forge_kind == PullRequestForgeKind::Unknown {
            let claimed = self
                .inner
                .provider
                .probe_auth(&repo.host)
                .await
                .ok()
                .is_some_and(|probe| is_host_claimed_by_probe(&probe, &repo.host));
            if claimed {
                repo.forge_kind = PullRequestForgeKind::GitHubEnterprise;
            } else {
                return Err(Box::new(unavailable_branch_status(
                    PullRequestUnavailableReason::UnsupportedHost,
                    PullRequestError::UnsupportedHost.summary(),
                    Some(&repo),
                    Some(branch),
                    compare_url.clone(),
                )));
            }
        }
        Ok(repo)
    }

    /// Resolves and validates the target remote repository for `create_pull_request`.
    async fn resolve_supported_repo_for_create(
        &self,
        ctx: &LocalPrGitContext,
    ) -> Result<ParsedRemoteRepository, RuntimeError> {
        if ctx.available_remotes.is_empty() || ctx.raw_remote_url.is_none() {
            return Err(RuntimeError::Git(GitError::NoRemote));
        }
        let Some(mut repo) = ctx
            .raw_remote_url
            .as_deref()
            .and_then(parse_remote_repository)
        else {
            return Err(RuntimeError::PullRequest(PullRequestError::UnsupportedHost));
        };
        if is_known_unsupported_forge(repo.forge_kind) {
            return Err(RuntimeError::PullRequest(PullRequestError::UnsupportedHost));
        }
        if repo.forge_kind == PullRequestForgeKind::Unknown {
            let probe = self.inner.provider.probe_auth(&repo.host).await?;
            if is_host_claimed_by_probe(&probe, &repo.host) {
                repo.forge_kind = PullRequestForgeKind::GitHubEnterprise;
            } else {
                return Err(RuntimeError::PullRequest(PullRequestError::UnsupportedHost));
            }
        }
        Ok(repo)
    }

    /// Checks for an existing open PR before creating a new one, falling back to `opened_existing` on races.
    async fn execute_create_or_reuse(
        &self,
        params: CreateExecutionParams<'_>,
    ) -> Result<CreatePullRequestResult, RuntimeError> {
        if let Some(existing) = self
            .inner
            .provider
            .find_open_pull_request(params.repo.branch_ref(params.head_branch))
            .await?
        {
            return Ok(CreatePullRequestResult {
                outcome: CreatePullRequestOutcome::OpenedExisting,
                pull_request: existing,
            });
        }

        if !params.branch_pushed {
            return Err(RuntimeError::PullRequest(PullRequestError::BranchNotPushed));
        }

        // Enforce the per-thread 16 open PR ceiling before calling the remote provider so we never
        // mint an orphaned remote pull request that cannot be linked to the requesting thread.
        if let Some(thread_id) = params.thread_id {
            self.ensure_thread_pr_link_capacity(thread_id).await?;
        }

        match self
            .inner
            .provider
            .create_pull_request(CreateProviderPullRequestParams {
                host: params.repo.host.clone(),
                repository_key: params.repo.repository_key.clone(),
                head_branch: params.head_branch.to_string(),
                base_branch: params.base_branch.to_string(),
                title: params.title,
                body: params.body,
                draft: params.draft,
            })
            .await
        {
            Ok(pull_request) => Ok(CreatePullRequestResult {
                outcome: CreatePullRequestOutcome::Created,
                pull_request,
            }),
            Err(error) if is_already_exists_pr_error(&error) => {
                if let Some(existing) = self
                    .inner
                    .provider
                    .find_open_pull_request(params.repo.branch_ref(params.head_branch))
                    .await?
                {
                    return Ok(CreatePullRequestResult {
                        outcome: CreatePullRequestOutcome::OpenedExisting,
                        pull_request: existing,
                    });
                }
                Err(error)
            }
            Err(error) => Err(error),
        }
    }

    /// Rejects adding a new PR link when `thread_id` already holds 16 open/draft pull requests.
    async fn ensure_thread_pr_link_capacity(&self, thread_id: Uuid) -> Result<(), RuntimeError> {
        let links = self
            .inner
            .runtime
            .list_thread_pull_requests(thread_id)
            .await?;
        if links.len() >= MAX_PULL_REQUESTS_PER_THREAD
            && links.iter().all(|link| link.state.is_open())
        {
            return Err(RuntimeError::PullRequest(
                PullRequestError::ThreadPullRequestLimitReached,
            ));
        }
        Ok(())
    }

    /// Upserts a `thread_pull_requests` association while propagating `ThreadPullRequestLimitReached`.
    async fn sync_thread_link_enforcing_cap(
        &self,
        sync: ThreadLinkSync<'_>,
    ) -> Result<(), RuntimeError> {
        let link = build_thread_pull_request_link(&sync);
        match self.inner.runtime.upsert_thread_pull_request(&link).await {
            Ok(_) => Ok(()),
            Err(
                error @ RuntimeError::PullRequest(PullRequestError::ThreadPullRequestLimitReached),
            ) => Err(error),
            Err(_) => Ok(()),
        }
    }

    /// Best-effort upsert of a `thread_pull_requests` association without failing PR inspection on thread caps.
    pub(super) async fn sync_thread_link_best_effort(&self, sync: ThreadLinkSync<'_>) {
        let link = build_thread_pull_request_link(&sync);
        let _ = self.inner.runtime.upsert_thread_pull_request(&link).await;
    }
}

/// Builds a persisted `ThreadPullRequestLink` record from a `ThreadLinkSync` payload.
fn build_thread_pull_request_link(sync: &ThreadLinkSync<'_>) -> ThreadPullRequestLink {
    ThreadPullRequestLink {
        thread_id: sync.thread_id,
        workspace_id: sync.workspace_id,
        host: sync.snapshot.host.clone(),
        repository_key: sync.snapshot.repository_key.clone(),
        pr_number: sync.snapshot.number,
        url: sync.snapshot.url.clone(),
        title: sync.snapshot.title.clone(),
        state: sync.snapshot.state,
        is_draft: sync.snapshot.is_draft,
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
