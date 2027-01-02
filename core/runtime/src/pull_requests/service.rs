//! Host-independent sibling `PullRequestService` coordinating PR status inspection, pre-flight
//! creation checks, duplicate-safe PR creation, bounded LRU caching with exponential failure
//! backoff, thread PR auto-linking, reverse linked-thread lookup, and active delivery exit barriers.

use std::sync::{Arc, Mutex as StdMutex, Weak};

use uuid::Uuid;

use crate::{
    AgentRuntime, GitError, PullRequestError, RuntimeError,
    git::{GitService, PushSucceededHook},
    git_delivery::{
        ActiveGitDeliveryEntry, ActiveGitDeliveryRegistry, GitDeliveryKind, LocalPrGitContext,
        ParsedRemoteRepository, PullRequestForgeKind, PushInvalidationTargets,
        parse_remote_repository, parse_remote_repository_with_cached_alias,
    },
    model::{ExitBlockerSource, RuntimeExitSummary},
    support::now_epoch_millis,
    workspace::ExecutionRoot,
};

use super::{
    cache::{PullRequestCache, PullRequestCacheKey, PullRequestCacheLookup},
    provider::{CreateProviderPullRequestParams, PullRequestProvider},
    support::{
        ResolvedPrRemotes, extract_branch_and_remote, git_unavailable_message,
        is_already_exists_pr_error, is_host_claimed_by_probe, is_known_unsupported_forge,
        map_git_unavailable_to_error, map_provider_error, resolve_pr_remotes,
        unavailable_branch_status,
    },
    types::{
        BranchPullRequestStatus, BranchPullRequestStatusRequest, CreatePullRequestOutcome,
        CreatePullRequestRequest, CreatePullRequestResult, PR_CACHE_MAX_ENTRIES, PR_CACHE_TTL_MS,
        PullRequestCheckLogRequest, PullRequestCheckLogResult, PullRequestLinkSource,
        PullRequestLinkedThread, PullRequestLinkedThreadsRequest, PullRequestReviewThreadsRequest,
        PullRequestReviewThreadsResult, PullRequestSnapshot, PullRequestUnavailableReason,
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
    lookup_head: String,
    head_owner: Option<String>,
    is_cross_repository: bool,
    compare_url: Option<String>,
    thread_id: Option<Uuid>,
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
    head_owner: Option<&'a str>,
    is_cross_repository: bool,
    base_branch: &'a str,
    title: String,
    body: String,
    draft: bool,
    branch_pushed: bool,
}

/// Compact context struct describing a local thread-to-PR auto-link synchronization.
pub(super) struct ThreadLinkSync<'a> {
    pub(super) thread_id: Uuid,
    pub(super) snapshot: &'a PullRequestSnapshot,
    pub(super) source: PullRequestLinkSource,
    pub(super) now_ms: i64,
}

/// Weak `ExitBlockerSource` reporting active remote pushes and PR creations without
/// retaining a strong reference cycle back to `AgentRuntime`.
struct ServiceDeliveryExitProvider {
    weak: Weak<PullRequestServiceInner>,
}

impl ExitBlockerSource for ServiceDeliveryExitProvider {
    /// Appends deterministic summaries of all active remote push and PR creation deliveries.
    fn collect_blockers(&self, summary: &mut RuntimeExitSummary) {
        let Some(inner) = self.weak.upgrade() else {
            return;
        };
        summary
            .active_git_deliveries
            .extend(inner.delivery_registry.exit_summaries(|_| None));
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

    /// Returns a weak exit-blocker source reporting active remote deliveries to `AgentRuntime::exit_summary`.
    pub(crate) fn weak_exit_blocker_source(&self) -> Arc<dyn ExitBlockerSource> {
        Arc::new(ServiceDeliveryExitProvider {
            weak: Arc::downgrade(&self.inner),
        })
    }

    /// Returns a weak post-push hook invalidating cached PR snapshots for every pushed remote URL and branch pair.
    /// Parses remote URLs (including any already-cached SSH host aliases) strictly BEFORE locking `inner.cache`.
    pub(crate) fn weak_push_succeeded_hook(&self) -> PushSucceededHook {
        let weak = Arc::downgrade(&self.inner);
        Arc::new(move |targets: &PushInvalidationTargets| {
            let Some(inner) = weak.upgrade() else {
                return;
            };
            let mut repo_targets = Vec::with_capacity(targets.remote_urls.len());
            for raw_url in &targets.remote_urls {
                if let Some(repo) = parse_remote_repository_with_cached_alias(raw_url) {
                    let pair = (repo.host, repo.repository_key);
                    if !repo_targets.contains(&pair) {
                        repo_targets.push(pair);
                    }
                }
                if let Some(raw_repo) = parse_remote_repository(raw_url) {
                    let pair = (raw_repo.host, raw_repo.repository_key);
                    if !repo_targets.contains(&pair) {
                        repo_targets.push(pair);
                    }
                }
            }
            let mut cache = inner.cache.lock().expect("lock poisoned");
            for (host, repository_key) in &repo_targets {
                for branch in &targets.branches {
                    cache.invalidate(host, repository_key, branch);
                }
            }
        })
    }

    /// Invalidates any cached PR snapshot or failure backoff window for `(host, repository_key, branch)`.
    pub fn invalidate_branch_cache(&self, host: &str, repository_key: &str, branch: &str) {
        self.inner
            .cache
            .lock()
            .expect("lock poisoned")
            .invalidate(host, repository_key, branch);
    }

    /// Inspects the current branch's pull-request status, review decision, and deduplicated CI checks,
    /// serving fresh cache hits / backoff windows unless `force_refresh` is set, and auto-linking `thread_id`.
    pub async fn get_branch_pull_request(
        &self,
        request: BranchPullRequestStatusRequest,
    ) -> Result<BranchPullRequestStatus, RuntimeError> {
        let target = ExecutionRoot::new(request.workspace_id, request.worktree_path.clone());
        let (_resolved_root, context_result) =
            self.inner.git.collect_pr_git_context(target, None).await?;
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

        let (branch, remotes, compare_url) = match extract_branch_and_remote(&ctx).await {
            Ok(parts) => parts,
            Err(status) => return Ok(*status),
        };
        let repo = remotes.target_repo;
        if is_known_unsupported_forge(repo.forge_kind) {
            return Ok(unavailable_branch_status(
                PullRequestUnavailableReason::UnsupportedHost,
                PullRequestError::UnsupportedHost.summary(),
                Some(&repo),
                Some(&branch),
                compare_url,
            ));
        }
        let lookup_head = ctx
            .pushed_remote_branch
            .clone()
            .unwrap_or_else(|| branch.clone());

        let mut lookup = BranchStatusLookupContext {
            key: PullRequestCacheKey::for_branch(
                &repo.host,
                &repo.repository_key,
                remotes.head_owner.as_deref(),
                remotes.is_cross_repo_fork,
                &lookup_head,
            ),
            repo,
            branch,
            lookup_head,
            head_owner: remotes.head_owner,
            is_cross_repository: remotes.is_cross_repo_fork,
            compare_url,
            thread_id: request.thread_id,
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
                    .expect("lock poisoned")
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
        let (resolved_root, context_result) = self
            .inner
            .git
            .collect_pr_git_context(target, request.target_remote.clone())
            .await?;
        let ctx = context_result.map_err(map_git_unavailable_to_error)?;

        if ctx.detached_head || ctx.current_branch.is_none() {
            return Err(RuntimeError::Git(GitError::DetachedHead));
        }
        let head_branch = ctx
            .pushed_remote_branch
            .clone()
            .or_else(|| ctx.current_branch.clone())
            .unwrap_or_default();
        let remotes = self
            .resolve_supported_repo_for_create(&ctx, request.target_remote.as_deref())
            .await?;
        if !remotes.is_cross_repo_fork && head_branch == base_branch {
            return Err(RuntimeError::PullRequest(PullRequestError::HeadEqualsBase));
        }
        let repo = remotes.target_repo;

        let delivery_guard = self
            .inner
            .delivery_registry
            .register(ActiveGitDeliveryEntry {
                operation_id: Uuid::new_v4().to_string(),
                kind: GitDeliveryKind::CreatePullRequest,
                workspace_id: resolved_root.workspace_id,
                execution_root: resolved_root.execution_path.to_string_lossy().into_owned(),
                branch_name: Some(head_branch.clone()),
                remote_name: Some(remotes.target_remote_name.clone()),
            });

        let create_future = self.execute_create_or_reuse(CreateExecutionParams {
            repo: &repo,
            head_branch: &head_branch,
            head_owner: remotes.head_owner.as_deref(),
            is_cross_repository: remotes.is_cross_repo_fork,
            base_branch: &base_branch,
            title,
            body: request.body,
            draft: request.draft,
            branch_pushed: ctx.branch_pushed,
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
            self.sync_thread_link_best_effort(ThreadLinkSync {
                thread_id,
                snapshot: &outcome.pull_request,
                source: link_source,
                now_ms: (self.inner.clock)(),
            })
            .await;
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

    /// Fetches unresolved inline review threads for a pull request on demand via the active provider.
    pub async fn list_pull_request_review_threads(
        &self,
        request: PullRequestReviewThreadsRequest,
    ) -> Result<PullRequestReviewThreadsResult, RuntimeError> {
        let host = request.host.trim();
        let repository_key = request.repository_key.trim();
        if host.is_empty() || repository_key.is_empty() || request.pr_number == 0 {
            return Err(RuntimeError::PullRequest(PullRequestError::CommandFailed(
                "Invalid pull request review threads request".into(),
            )));
        }
        self.inner
            .provider
            .list_review_threads(host, repository_key, request.pr_number)
            .await
    }

    /// Fetches a bounded tail log excerpt for a failing CI check on demand via the active provider.
    pub async fn get_pull_request_check_log(
        &self,
        request: PullRequestCheckLogRequest,
    ) -> Result<PullRequestCheckLogResult, RuntimeError> {
        if request.host.trim().is_empty()
            || request.repository_key.trim().is_empty()
            || request.pr_number == 0
            || request.check_name.trim().is_empty()
        {
            return Err(RuntimeError::PullRequest(PullRequestError::CommandFailed(
                "Invalid pull request check log request".into(),
            )));
        }
        self.inner.provider.get_check_log(request).await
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
            .expect("lock poisoned")
            .lookup(&lookup.key, lookup.now_ms);
        match entry {
            PullRequestCacheLookup::Hit(snapshot) => {
                let snapshot = snapshot.map(|boxed| *boxed);
                if let (Some(thread_id), Some(pr)) = (lookup.thread_id, snapshot.as_ref()) {
                    self.sync_thread_link_best_effort(ThreadLinkSync {
                        thread_id,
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
            .find_branch_pull_request(
                lookup
                    .repo
                    .branch_ref(&lookup.lookup_head)
                    .with_head_owner(lookup.head_owner.as_deref())
                    .with_is_cross_repository(lookup.is_cross_repository),
            )
            .await
        {
            Ok(snapshot) => {
                let completed_ms = (self.inner.clock)();
                self.inner
                    .cache
                    .lock()
                    .expect("lock poisoned")
                    .record_success(lookup.key.clone(), snapshot.clone(), completed_ms);
                if let (Some(thread_id), Some(pr)) = (lookup.thread_id, snapshot.as_ref()) {
                    self.sync_thread_link_best_effort(ThreadLinkSync {
                        thread_id,
                        snapshot: pr,
                        source: PullRequestLinkSource::Discovered,
                        now_ms: completed_ms,
                    })
                    .await;
                }
                lookup.available_status(snapshot, false)
            }
            Err(error) => {
                let completed_ms = (self.inner.clock)();
                let (reason, message) = map_provider_error(&error);
                let backoff_ms = self
                    .inner
                    .cache
                    .lock()
                    .expect("lock poisoned")
                    .record_failure(lookup.key.clone(), reason, message.clone(), completed_ms);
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
            let probe = match self.inner.provider.probe_auth(&repo.host).await {
                Ok(probe) => probe,
                Err(error) => {
                    let (reason, message) = map_provider_error(&error);
                    return Err(Box::new(unavailable_branch_status(
                        reason,
                        &message,
                        Some(&repo),
                        Some(branch),
                        compare_url.clone(),
                    )));
                }
            };
            if is_host_claimed_by_probe(&probe, &repo.host) {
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
        target_remote_override: Option<&str>,
    ) -> Result<ResolvedPrRemotes, RuntimeError> {
        if ctx.available_remotes.is_empty() || ctx.push_remote_url.is_none() {
            return Err(RuntimeError::Git(GitError::NoRemote));
        }
        let mut remotes = resolve_pr_remotes(ctx, target_remote_override)
            .await
            .map_err(|msg| RuntimeError::PullRequest(PullRequestError::CommandFailed(msg)))?
            .ok_or(RuntimeError::PullRequest(PullRequestError::UnsupportedHost))?;
        if is_known_unsupported_forge(remotes.target_repo.forge_kind) {
            return Err(RuntimeError::PullRequest(PullRequestError::UnsupportedHost));
        }
        if remotes.target_repo.forge_kind == PullRequestForgeKind::Unknown {
            let probe = self
                .inner
                .provider
                .probe_auth(&remotes.target_repo.host)
                .await?;
            if is_host_claimed_by_probe(&probe, &remotes.target_repo.host) {
                remotes.target_repo.forge_kind = PullRequestForgeKind::GitHubEnterprise;
            } else {
                return Err(RuntimeError::PullRequest(PullRequestError::UnsupportedHost));
            }
        }
        Ok(remotes)
    }

    /// Checks for an existing open PR before creating a new one, falling back to `opened_existing` on races.
    async fn execute_create_or_reuse(
        &self,
        params: CreateExecutionParams<'_>,
    ) -> Result<CreatePullRequestResult, RuntimeError> {
        if let Some(existing) = self
            .inner
            .provider
            .find_open_pull_request(
                params
                    .repo
                    .branch_ref(params.head_branch)
                    .with_head_owner(params.head_owner)
                    .with_is_cross_repository(params.is_cross_repository),
            )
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

        match self
            .inner
            .provider
            .create_pull_request(CreateProviderPullRequestParams {
                host: params.repo.host.clone(),
                repository_key: params.repo.repository_key.clone(),
                head_branch: params.head_branch.to_string(),
                head_owner: params.head_owner.map(str::to_string),
                is_cross_repository: params.is_cross_repository,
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
                    .find_open_pull_request(
                        params
                            .repo
                            .branch_ref(params.head_branch)
                            .with_head_owner(params.head_owner)
                            .with_is_cross_repository(params.is_cross_repository),
                    )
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
