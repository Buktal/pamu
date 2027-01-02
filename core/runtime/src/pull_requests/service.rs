//! Host-independent sibling `PullRequestService` coordinating multi-forge PR/MR status
//! inspection, duplicate-safe creation, bounded LRU caching with exponential failure backoff,
//! thread auto-linking, reverse linked-thread lookup, on-demand review/log feedback, and exit barriers.

use std::sync::{Arc, Mutex as StdMutex, Weak};

use uuid::Uuid;

use crate::{
    AgentRuntime, GitError, PullRequestError, RuntimeError,
    git::{GitService, PushSucceededHook},
    git_delivery::{
        ActiveGitDeliveryEntry, ActiveGitDeliveryRegistry, GitDeliveryKind, LocalPrGitContext,
        ParsedRemoteRepository, PullRequestForgeKind, PushInvalidationTargets,
        build_compare_url_for_head, parse_remote_repository,
        parse_remote_repository_with_cached_alias,
    },
    model::{ExitBlockerSource, RuntimeExitSummary},
    support::now_epoch_millis,
    workspace::ExecutionRoot,
};

use super::{
    cache::{PullRequestCache, PullRequestCacheEntryLookup, PullRequestCacheKey},
    provider::{CreateProviderPullRequestParams, PullRequestProvider, PullRequestProviderRegistry},
    router::{HostForgeCache, resolve_provider_for_feedback, resolve_provider_for_repo},
    support::{
        ResolvedPrRemotes, build_thread_pull_request_link, extract_branch_and_remote,
        git_unavailable_message, is_already_exists_pr_error, is_known_unsupported_forge,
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
    pub(super) registry: PullRequestProviderRegistry,
    pub(super) host_forges: StdMutex<HostForgeCache>,
    pub(super) delivery_registry: Arc<ActiveGitDeliveryRegistry>,
    pub(super) cache: StdMutex<PullRequestCache>,
    pub(super) clock: PullRequestClock,
}

/// Compact context for branch PR/MR status cache lookup and provider fetch.
struct BranchStatusLookupContext {
    key: PullRequestCacheKey,
    repo: ParsedRemoteRepository,
    branch: String,
    lookup_head: String,
    head_owner: Option<String>,
    head_repository_key: Option<String>,
    is_cross_repository: bool,
    compare_url: Option<String>,
    thread_id: Option<Uuid>,
    now_ms: i64,
}

impl BranchStatusLookupContext {
    /// Builds an available `BranchPullRequestStatus` response preserving the resolved forge kind.
    fn available_status(
        &self,
        resolved_forge: PullRequestForgeKind,
        pull_request: Option<PullRequestSnapshot>,
        from_cache: bool,
    ) -> BranchPullRequestStatus {
        let forge_kind = if resolved_forge != PullRequestForgeKind::Unknown {
            resolved_forge
        } else if let Some(pr) = pull_request.as_ref()
            && pr.forge_kind != PullRequestForgeKind::Unknown
        {
            pr.forge_kind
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
        resolved_forge: PullRequestForgeKind,
        reason: PullRequestUnavailableReason,
        message: String,
        from_cache: bool,
        retry_after_ms: Option<i64>,
    ) -> BranchPullRequestStatus {
        let forge_kind = if reason == PullRequestUnavailableReason::UnsupportedHost {
            self.repo.forge_kind
        } else if resolved_forge != PullRequestForgeKind::Unknown {
            resolved_forge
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

/// Compact context struct supplying inputs to duplicate-safe PR/MR creation.
struct CreateExecutionParams<'a> {
    provider: &'a dyn PullRequestProvider,
    repo: &'a ParsedRemoteRepository,
    head_branch: &'a str,
    head_owner: Option<&'a str>,
    head_repository_key: Option<&'a str>,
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

/// Weak `ExitBlockerSource` reporting active remote pushes and PR/MR creations without cycles.
struct ServiceDeliveryExitProvider {
    weak: Weak<PullRequestServiceInner>,
}

impl ExitBlockerSource for ServiceDeliveryExitProvider {
    /// Appends deterministic summaries of all active remote push and PR/MR creation deliveries.
    fn collect_blockers(&self, summary: &mut RuntimeExitSummary) {
        let Some(inner) = self.weak.upgrade() else {
            return;
        };
        summary
            .active_git_deliveries
            .extend(inner.delivery_registry.exit_summaries(|_| None));
    }
}

/// Host-independent sibling service managing multi-forge pull/merge request discovery, creation,
/// bounded LRU caching with exponential failure backoff, thread linking, and feedback routing.
#[derive(Clone)]
pub struct PullRequestService {
    pub(super) inner: Arc<PullRequestServiceInner>,
}

impl PullRequestService {
    /// Creates a `PullRequestService` backed by a single GitHub `provider` with production bounds.
    pub fn new(
        runtime: AgentRuntime,
        git: GitService,
        provider: Arc<dyn PullRequestProvider>,
    ) -> Self {
        let registry = PullRequestProviderRegistry::single_github(provider);
        Self::with_registry(runtime, git, registry)
    }

    /// Creates a `PullRequestService` backed by a multi-forge `registry` with production cache bounds.
    pub fn with_registry(
        runtime: AgentRuntime,
        git: GitService,
        registry: PullRequestProviderRegistry,
    ) -> Self {
        Self::with_registry_and_cache(
            runtime,
            git,
            registry,
            PR_CACHE_MAX_ENTRIES,
            PR_CACHE_TTL_MS as i64,
            Arc::new(now_epoch_millis),
        )
    }

    /// Creates a `PullRequestService` backed by a single GitHub `provider` with explicit cache bounds and clock.
    pub fn with_cache_config(
        runtime: AgentRuntime,
        git: GitService,
        provider: Arc<dyn PullRequestProvider>,
        max_entries: usize,
        ttl_ms: i64,
        clock: PullRequestClock,
    ) -> Self {
        Self::with_registry_and_cache(
            runtime,
            git,
            PullRequestProviderRegistry::single_github(provider),
            max_entries,
            ttl_ms,
            clock,
        )
    }

    /// Creates a multi-forge `PullRequestService` with explicit cache bounds and clock for testing.
    pub fn with_registry_and_cache(
        runtime: AgentRuntime,
        git: GitService,
        registry: PullRequestProviderRegistry,
        max_entries: usize,
        ttl_ms: i64,
        clock: PullRequestClock,
    ) -> Self {
        let delivery_registry = git.delivery_registry();
        Self {
            inner: Arc::new(PullRequestServiceInner {
                runtime,
                git,
                registry,
                host_forges: StdMutex::new(HostForgeCache::new(max_entries)),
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
                let candidates = [
                    parse_remote_repository_with_cached_alias(raw_url),
                    parse_remote_repository(raw_url),
                ];
                for repo in candidates.into_iter().flatten() {
                    let pair = (repo.host, repo.repository_key);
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
        let mut cache = self.inner.cache.lock().expect("lock poisoned");
        cache.invalidate(host, repository_key, branch);
    }

    /// Inspects the current branch's PR/MR status, review decision, and deduplicated CI checks,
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
        if !ctx.detached_head
            && ctx.current_branch.is_some()
            && let Some(checked_out_pr) = ctx.checked_out_pr.clone()
        {
            return Ok(self
                .get_checked_out_pr_status(
                    &ctx,
                    checked_out_pr,
                    request.thread_id,
                    request.force_refresh,
                )
                .await);
        }

        let (branch, remotes, compare_url) = match extract_branch_and_remote(&ctx).await {
            Ok(parts) => parts,
            Err(status) => return Ok(*status),
        };
        let repo = remotes.target_repo;
        if is_known_unsupported_forge(repo.forge_kind)
            || !self.inner.registry.supports_or_can_probe(repo.forge_kind)
        {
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
        let lookup = BranchStatusLookupContext {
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
            head_repository_key: remotes.head_repository_key,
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

        Ok(self.resolve_provider_and_fetch_status(&ctx, lookup).await)
    }

    /// Resolves the matching forge provider, updates compare URLs for probed hosts, and fetches status.
    async fn resolve_provider_and_fetch_status(
        &self,
        ctx: &LocalPrGitContext,
        mut lookup: BranchStatusLookupContext,
    ) -> BranchPullRequestStatus {
        let resolved = match resolve_provider_for_repo(
            &self.inner.registry,
            &self.inner.host_forges,
            &lookup.repo,
        )
        .await
        {
            Ok(resolved) => resolved,
            Err(error) => return self.record_status_failure(&lookup, &error, lookup.now_ms),
        };

        if lookup.repo.forge_kind != resolved.forge_kind {
            lookup.repo.forge_kind = resolved.forge_kind;
            let base_branch = ctx
                .pamu_merge_base
                .as_deref()
                .or(ctx.default_branch.as_deref());
            lookup.compare_url = build_compare_url_for_head(
                &lookup.repo,
                base_branch,
                lookup
                    .is_cross_repository
                    .then_some(lookup.head_owner.as_deref())
                    .flatten(),
                &lookup.lookup_head,
            );
        }

        self.fetch_and_cache_branch_status(lookup, resolved.provider)
            .await
    }

    /// Creates a PR/MR (or returns `opened_existing` if an open PR/MR already exists),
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
        let (remotes, provider) = self
            .resolve_create_target(&ctx, request.target_remote.as_deref())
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

        let create_future = execute_create_or_reuse(CreateExecutionParams {
            provider: provider.as_ref(),
            repo: &repo,
            head_branch: &head_branch,
            head_owner: remotes.head_owner.as_deref(),
            head_repository_key: remotes.head_repository_key.as_deref(),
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

    /// Fetches unresolved inline review threads for a PR/MR on demand via the routed forge provider.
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
        let provider = resolve_provider_for_feedback(
            &self.inner.registry,
            &self.inner.host_forges,
            host,
            request.forge_kind,
        )
        .await?;
        provider
            .list_review_threads(host, repository_key, request.pr_number)
            .await
    }

    /// Fetches a bounded tail log excerpt for a failing CI check on demand via the routed forge provider.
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
        let provider = resolve_provider_for_feedback(
            &self.inner.registry,
            &self.inner.host_forges,
            request.host.trim(),
            request.forge_kind,
        )
        .await?;
        provider.get_check_log(request).await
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
            .lookup_with_forge(&lookup.key, lookup.now_ms);
        match entry {
            PullRequestCacheEntryLookup::Hit {
                forge_kind,
                snapshot,
            } => {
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
                Some(lookup.available_status(forge_kind, snapshot, true))
            }
            PullRequestCacheEntryLookup::Backoff {
                forge_kind,
                reason,
                message,
                retry_after_ms,
            } => Some(lookup.unavailable_status(
                forge_kind,
                reason,
                message,
                true,
                Some(retry_after_ms),
            )),
            PullRequestCacheEntryLookup::Miss => None,
        }
    }

    /// Fetches branch PR/MR status from `provider`, updates LRU cache / failure backoff, and auto-links `thread_id`.
    async fn fetch_and_cache_branch_status(
        &self,
        lookup: BranchStatusLookupContext,
        provider: Arc<dyn PullRequestProvider>,
    ) -> BranchPullRequestStatus {
        let branch_ref = lookup
            .repo
            .branch_ref(&lookup.lookup_head)
            .with_head_owner(lookup.head_owner.as_deref())
            .with_head_repository_key(lookup.head_repository_key.as_deref())
            .with_is_cross_repository(lookup.is_cross_repository);
        match provider.find_branch_pull_request(branch_ref).await {
            Ok(snapshot) => {
                let snapshot = snapshot.map(|pr| with_fallback_forge(pr, lookup.repo.forge_kind));
                let completed_ms = (self.inner.clock)();
                {
                    let mut cache = self.inner.cache.lock().expect("lock poisoned");
                    cache.record_success_with_forge(
                        lookup.key.clone(),
                        lookup.repo.forge_kind,
                        snapshot.clone(),
                        completed_ms,
                    );
                }
                if let (Some(thread_id), Some(pr)) = (lookup.thread_id, snapshot.as_ref()) {
                    self.sync_thread_link_best_effort(ThreadLinkSync {
                        thread_id,
                        snapshot: pr,
                        source: PullRequestLinkSource::Discovered,
                        now_ms: completed_ms,
                    })
                    .await;
                }
                lookup.available_status(lookup.repo.forge_kind, snapshot, false)
            }
            Err(error) => self.record_status_failure(&lookup, &error, (self.inner.clock)()),
        }
    }

    /// Records a failed branch PR lookup in cache backoff and returns the corresponding unavailable status.
    fn record_status_failure(
        &self,
        lookup: &BranchStatusLookupContext,
        error: &RuntimeError,
        recorded_at_ms: i64,
    ) -> BranchPullRequestStatus {
        let (reason, message) = map_provider_error(error);
        let mut cache = self.inner.cache.lock().expect("lock poisoned");
        let backoff_ms = cache.record_failure_with_forge(
            lookup.key.clone(),
            lookup.repo.forge_kind,
            reason,
            message.clone(),
            recorded_at_ms,
        );
        lookup.unavailable_status(
            lookup.repo.forge_kind,
            reason,
            message,
            false,
            Some(backoff_ms),
        )
    }

    /// Resolves and validates the target remote repository and provider for `create_pull_request`.
    async fn resolve_create_target(
        &self,
        ctx: &LocalPrGitContext,
        target_remote_override: Option<&str>,
    ) -> Result<(ResolvedPrRemotes, Arc<dyn PullRequestProvider>), RuntimeError> {
        if ctx.available_remotes.is_empty() || ctx.push_remote_url.is_none() {
            return Err(RuntimeError::Git(GitError::NoRemote));
        }
        let mut remotes = resolve_pr_remotes(ctx, target_remote_override)
            .await
            .map_err(|msg| RuntimeError::PullRequest(PullRequestError::CommandFailed(msg)))?
            .ok_or(RuntimeError::PullRequest(PullRequestError::UnsupportedHost))?;
        let resolved = resolve_provider_for_repo(
            &self.inner.registry,
            &self.inner.host_forges,
            &remotes.target_repo,
        )
        .await?;
        remotes.target_repo.forge_kind = resolved.forge_kind;
        Ok((remotes, resolved.provider))
    }

    /// Best-effort upsert of a `thread_pull_requests` association without failing PR inspection on thread caps.
    pub(super) async fn sync_thread_link_best_effort(&self, sync: ThreadLinkSync<'_>) {
        let link = build_thread_pull_request_link(&sync);
        let _ = self.inner.runtime.upsert_thread_pull_request(&link).await;
    }
}

/// Backfills `Unknown` forge kind on a provider snapshot using the resolved repository forge.
fn with_fallback_forge(
    mut pr: PullRequestSnapshot,
    fallback: PullRequestForgeKind,
) -> PullRequestSnapshot {
    if pr.forge_kind == PullRequestForgeKind::Unknown {
        pr.forge_kind = fallback;
    }
    pr
}

/// Checks for an existing open PR/MR before creating a new one, falling back to `opened_existing` on races.
async fn execute_create_or_reuse(
    params: CreateExecutionParams<'_>,
) -> Result<CreatePullRequestResult, RuntimeError> {
    let branch_ref = params
        .repo
        .branch_ref(params.head_branch)
        .with_head_owner(params.head_owner)
        .with_head_repository_key(params.head_repository_key)
        .with_is_cross_repository(params.is_cross_repository);
    if let Some(existing) = params.provider.find_open_pull_request(branch_ref).await? {
        return Ok(CreatePullRequestResult {
            outcome: CreatePullRequestOutcome::OpenedExisting,
            pull_request: with_fallback_forge(existing, params.repo.forge_kind),
        });
    }

    if !params.branch_pushed {
        return Err(RuntimeError::PullRequest(PullRequestError::BranchNotPushed));
    }

    match params
        .provider
        .create_pull_request(CreateProviderPullRequestParams {
            host: params.repo.host.clone(),
            repository_key: params.repo.repository_key.clone(),
            head_branch: params.head_branch.to_string(),
            head_owner: params.head_owner.map(str::to_string),
            head_repository_key: params.head_repository_key.map(str::to_string),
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
            pull_request: with_fallback_forge(pull_request, params.repo.forge_kind),
        }),
        Err(error) if is_already_exists_pr_error(&error) => {
            if let Some(existing) = params.provider.find_open_pull_request(branch_ref).await? {
                return Ok(CreatePullRequestResult {
                    outcome: CreatePullRequestOutcome::OpenedExisting,
                    pull_request: with_fallback_forge(existing, params.repo.forge_kind),
                });
            }
            Err(error)
        }
        Err(error) => Err(error),
    }
}
