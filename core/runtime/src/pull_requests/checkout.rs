//! Controlled PR/MR checkout into a fresh managed worktree with bidirectional thread linking,
//! cooperative cancellation across `ActiveCreationRegistry` and `ActiveGitDeliveryRegistry`,
//! atomic rollback on error/cancellation, and `branch.<name>.pamu-pr-ref` branch status inspection.

use std::{path::PathBuf, sync::Arc};

use tokio_util::sync::CancellationToken;
use uuid::Uuid;

use crate::{
    GitError, PullRequestError, RuntimeError, WorktreeError,
    git::remote_delivery::PrRefFetchOutcome,
    git_delivery::{
        ActiveGitDeliveryEntry, CheckedOutPullRequestRef, GitDeliveryKind, LocalPrGitContext,
        ParsedRemoteRepository, PullRequestForgeKind, parse_remote_repository, split_host_port,
    },
    model::{CreateThread, Thread},
    workspace::ExecutionRoot,
    worktrees::{ManagedWorktreeService, PrWorktreeCheckoutSpec},
};

use super::{
    cache::PullRequestCacheKey,
    provider::PullRequestProvider,
    reference::{ParsedPullRequestRef, PullRequestRefForgeHint, parse_pull_request_reference},
    router::resolve_provider_for_repo,
    service::{PullRequestService, ThreadLinkSync},
    support::{
        build_thread_pull_request_link, is_known_unsupported_forge, map_git_unavailable_to_error,
        resolve_pr_remotes,
    },
    types::{
        CheckoutPullRequestThreadOptions, CheckoutPullRequestWorktreeRequest,
        CheckoutPullRequestWorktreeResult, PullRequestLinkSource, PullRequestSnapshot,
        ThreadPullRequestLink,
    },
};

/// Resolved remote, repository coordinates, forge provider, and numeric PR/MR target for checkout.
struct ResolvedCheckoutTarget {
    remote_name: String,
    host: String,
    repository_key: String,
    forge_kind: PullRequestForgeKind,
    provider: Arc<dyn PullRequestProvider>,
    number: u64,
    is_custom_unknown_host: bool,
}

impl PullRequestService {
    /// Resolves a GitHub PR or GitLab MR by shorthand (`#123`, `!45`, `123`) or full URL,
    /// fetches its commit via controlled cancellable `git fetch`, checks out into a new managed
    /// worktree with branch-collision safety, optionally creates and links a thread, and rolls back
    /// atomically on resolve failure, auth failure, timeout, or cancellation.
    pub async fn checkout_pull_request_worktree(
        &self,
        worktrees: &ManagedWorktreeService,
        request: CheckoutPullRequestWorktreeRequest,
    ) -> Result<CheckoutPullRequestWorktreeResult, RuntimeError> {
        self.inner.runtime.ensure_not_shutting_down().await?;
        let parsed_ref =
            parse_pull_request_reference(&request.reference).map_err(RuntimeError::PullRequest)?;
        if let Some(ref custom) = request.branch_name
            && custom.trim().is_empty()
        {
            return Err(RuntimeError::Worktree(WorktreeError::InvalidBranchName));
        }

        let target = ExecutionRoot::new(request.workspace_id, None);
        let (resolved_root, ctx_res) = self.inner.git.collect_pr_git_context(target, None).await?;
        let ctx = ctx_res.map_err(map_git_unavailable_to_error)?;
        let workspace_path = resolved_root.execution_path.clone();

        let operation_id = request.operation_id.unwrap_or_else(Uuid::new_v4);
        let trimmed_ref = request.reference.trim().to_string();
        let cancel = worktrees.start_pr_checkout_operation(
            operation_id,
            request.workspace_id,
            Some(trimmed_ref),
        );

        let outcome = self
            .execute_pr_checkout(
                worktrees,
                &request,
                &ctx,
                &workspace_path,
                parsed_ref,
                operation_id,
                &cancel,
            )
            .await;

        match outcome {
            Ok(result) => {
                worktrees.finish_pr_checkout_success(operation_id, result.bootstrap.clone());
                Ok(result)
            }
            Err(err) => {
                worktrees.finish_pr_checkout_error(operation_id, &err);
                Err(err)
            }
        }
    }

    /// Executes the admitted PR/MR resolve, controlled remote fetch, managed worktree checkout,
    /// cache warm, and optional atomic thread creation + bidirectional link persistence.
    #[expect(
        clippy::too_many_arguments,
        reason = "orchestrates validated checkout state across resolve, fetch, worktree, and thread phases"
    )]
    async fn execute_pr_checkout(
        &self,
        worktrees: &ManagedWorktreeService,
        request: &CheckoutPullRequestWorktreeRequest,
        ctx: &LocalPrGitContext,
        workspace_path: &std::path::Path,
        parsed_ref: ParsedPullRequestRef,
        operation_id: Uuid,
        cancel: &CancellationToken,
    ) -> Result<CheckoutPullRequestWorktreeResult, RuntimeError> {
        let delivery_guard = self.inner.delivery_registry.register_with_token(
            ActiveGitDeliveryEntry {
                operation_id: operation_id.to_string(),
                kind: GitDeliveryKind::CheckoutPullRequest,
                workspace_id: request.workspace_id,
                execution_root: workspace_path.to_string_lossy().into_owned(),
                branch_name: None,
                remote_name: None,
            },
            cancel.clone(),
        );

        let target = tokio::select! {
            biased;
            _ = cancel.cancelled() => {
                return Err(RuntimeError::Worktree(WorktreeError::CreateCancelled));
            }
            resolved = self.resolve_checkout_target(ctx, parsed_ref) => resolved?,
        };

        let snapshot = self.fetch_pr_snapshot_cancellable(&target, cancel).await?;

        let temp_fetch_ref = format!("refs/pamu/pr-fetch/{operation_id}");
        let fetch_res = self
            .fetch_pr_commit_cancellable(
                worktrees,
                workspace_path,
                operation_id,
                &target,
                &snapshot,
                &temp_fetch_ref,
                &delivery_guard,
            )
            .await;
        drop(delivery_guard);
        if let Err(err) = fetch_res {
            self.inner
                .git
                .delete_temp_ref_best_effort(workspace_path, &temp_fetch_ref)
                .await;
            return Err(err);
        }

        if cancel.is_cancelled() {
            self.inner
                .git
                .delete_temp_ref_best_effort(workspace_path, &temp_fetch_ref)
                .await;
            return Err(RuntimeError::Worktree(WorktreeError::CreateCancelled));
        }

        let checked_out_pr = CheckedOutPullRequestRef {
            forge_kind: snapshot.forge_kind,
            host: snapshot.host.clone(),
            repository_key: snapshot.repository_key.clone(),
            pr_number: snapshot.number,
        };
        let (worktree, bootstrap, branch_renamed_on_collision) = worktrees
            .create_worktree_from_fetched_pr(
                PrWorktreeCheckoutSpec {
                    workspace_id: request.workspace_id,
                    workspace_path: workspace_path.to_path_buf(),
                    operation_id,
                    temp_fetch_ref,
                    target_remote_name: target.remote_name.clone(),
                    preferred_head_branch: snapshot.head_branch.clone(),
                    custom_branch_name: request.branch_name.clone(),
                    base_branch: snapshot.base_branch.clone(),
                    checked_out_pr,
                },
                cancel,
            )
            .await?;

        let (thread, thread_link) = self
            .create_optional_checkout_thread(
                worktrees,
                workspace_path,
                &worktree,
                request.thread.as_ref(),
                &snapshot,
            )
            .await?;
        self.warm_checkout_pr_cache(worktree.branch.as_deref(), &snapshot);

        Ok(CheckoutPullRequestWorktreeResult {
            operation_id,
            worktree,
            bootstrap,
            pull_request: snapshot,
            branch_renamed_on_collision,
            thread,
            thread_link,
        })
    }

    /// Creates and links a thread when `thread_opts` is provided on PR/MR checkout.
    async fn create_optional_checkout_thread(
        &self,
        worktrees: &ManagedWorktreeService,
        workspace_path: &std::path::Path,
        worktree: &crate::worktrees::ManagedWorktreeInfo,
        thread_opts: Option<&CheckoutPullRequestThreadOptions>,
        snapshot: &PullRequestSnapshot,
    ) -> Result<(Option<Thread>, Option<ThreadPullRequestLink>), RuntimeError> {
        let Some(opts) = thread_opts else {
            return Ok((None, None));
        };
        let (created_thread, link) = self
            .create_and_link_checkout_thread(
                worktrees,
                workspace_path,
                &worktree.path,
                worktree.branch.as_deref(),
                opts,
                snapshot,
            )
            .await?;
        Ok((Some(created_thread), Some(link)))
    }

    /// Seeds the in-memory branch PR status cache so opening the new thread shows status immediately.
    fn warm_checkout_pr_cache(&self, branch: Option<&str>, snapshot: &PullRequestSnapshot) {
        let Some(branch) = branch else {
            return;
        };
        let now_ms = (self.inner.clock)();
        let key = PullRequestCacheKey::new(&snapshot.host, &snapshot.repository_key, branch);
        self.inner
            .cache
            .lock()
            .expect("lock poisoned")
            .record_success_with_forge(key, snapshot.forge_kind, Some(snapshot.clone()), now_ms);
    }

    /// Matches a parsed PR/MR shorthand or URL against the workspace's configured Git remotes and providers.
    async fn resolve_checkout_target(
        &self,
        ctx: &LocalPrGitContext,
        parsed_ref: ParsedPullRequestRef,
    ) -> Result<ResolvedCheckoutTarget, RuntimeError> {
        if ctx.available_remotes.is_empty() || ctx.remote_urls.is_empty() {
            return Err(RuntimeError::Git(GitError::NoRemote));
        }

        match parsed_ref {
            ParsedPullRequestRef::Url {
                host,
                repository_key,
                number,
                forge_hint,
            } => {
                let (remote_name, matched_repo) = match_remote_for_url(ctx, &host, &repository_key)
                    .ok_or(RuntimeError::PullRequest(
                        PullRequestError::RepositoryMismatch,
                    ))?;
                if is_known_unsupported_forge(matched_repo.forge_kind) {
                    return Err(RuntimeError::PullRequest(PullRequestError::UnsupportedHost));
                }
                let forge_kind = match forge_hint {
                    PullRequestRefForgeHint::GitLab => PullRequestForgeKind::GitLab,
                    PullRequestRefForgeHint::GitHub => {
                        if host.eq_ignore_ascii_case("github.com") {
                            PullRequestForgeKind::GitHub
                        } else {
                            PullRequestForgeKind::GitHubEnterprise
                        }
                    }
                    PullRequestRefForgeHint::Auto => matched_repo.forge_kind,
                };
                let provider = self
                    .inner
                    .registry
                    .provider_for_forge(forge_kind)
                    .ok_or(RuntimeError::PullRequest(PullRequestError::UnsupportedHost))?;
                Ok(ResolvedCheckoutTarget {
                    remote_name,
                    host,
                    repository_key,
                    forge_kind,
                    provider,
                    number,
                    is_custom_unknown_host: matched_repo.forge_kind
                        == PullRequestForgeKind::Unknown,
                })
            }
            ParsedPullRequestRef::Number { number, forge_hint } => {
                self.resolve_shorthand_checkout_target(ctx, number, forge_hint)
                    .await
            }
        }
    }

    /// Resolves a shorthand `#123`, `!45`, or `123` reference using the workspace's target Git remote.
    async fn resolve_shorthand_checkout_target(
        &self,
        ctx: &LocalPrGitContext,
        number: u64,
        forge_hint: PullRequestRefForgeHint,
    ) -> Result<ResolvedCheckoutTarget, RuntimeError> {
        let remotes = resolve_pr_remotes(ctx, None)
            .await
            .map_err(|msg| RuntimeError::PullRequest(PullRequestError::CommandFailed(msg)))?
            .ok_or(RuntimeError::PullRequest(PullRequestError::UnsupportedHost))?;
        let repo = remotes.target_repo;
        if is_known_unsupported_forge(repo.forge_kind) {
            return Err(RuntimeError::PullRequest(PullRequestError::UnsupportedHost));
        }

        let is_custom_unknown_host = repo.forge_kind == PullRequestForgeKind::Unknown;
        let (forge_kind, provider) = match (repo.forge_kind, forge_hint) {
            (
                PullRequestForgeKind::GitHub | PullRequestForgeKind::GitHubEnterprise,
                PullRequestRefForgeHint::GitLab,
            )
            | (PullRequestForgeKind::GitLab, PullRequestRefForgeHint::GitHub) => {
                return Err(RuntimeError::PullRequest(
                    PullRequestError::InvalidReference,
                ));
            }
            (PullRequestForgeKind::Unknown, PullRequestRefForgeHint::GitHub) => {
                let provider = self
                    .inner
                    .registry
                    .github()
                    .cloned()
                    .ok_or(RuntimeError::PullRequest(PullRequestError::UnsupportedHost))?;
                (PullRequestForgeKind::GitHubEnterprise, provider)
            }
            (PullRequestForgeKind::Unknown, PullRequestRefForgeHint::GitLab) => {
                let provider = self
                    .inner
                    .registry
                    .gitlab()
                    .cloned()
                    .ok_or(RuntimeError::PullRequest(PullRequestError::UnsupportedHost))?;
                (PullRequestForgeKind::GitLab, provider)
            }
            _ => {
                let resolved =
                    resolve_provider_for_repo(&self.inner.registry, &self.inner.host_forges, &repo)
                        .await?;
                (resolved.forge_kind, resolved.provider)
            }
        };

        Ok(ResolvedCheckoutTarget {
            remote_name: remotes.target_remote_name,
            host: repo.host,
            repository_key: repo.repository_key,
            forge_kind,
            provider,
            number,
            is_custom_unknown_host,
        })
    }

    /// Fetches full PR/MR metadata via `provider.view_pull_request` with cooperative cancellation.
    async fn fetch_pr_snapshot_cancellable(
        &self,
        target: &ResolvedCheckoutTarget,
        cancel: &CancellationToken,
    ) -> Result<PullRequestSnapshot, RuntimeError> {
        let mut snapshot = tokio::select! {
            biased;
            _ = cancel.cancelled() => {
                return Err(RuntimeError::Worktree(WorktreeError::CreateCancelled));
            }
            res = target.provider.view_pull_request(&target.host, &target.repository_key, target.number) => res?,
        };
        if snapshot.forge_kind == PullRequestForgeKind::Unknown {
            snapshot.forge_kind = target.forge_kind;
        }
        if target.is_custom_unknown_host {
            self.inner
                .host_forges
                .lock()
                .expect("lock poisoned")
                .record(&target.host, snapshot.forge_kind);
        }
        Ok(snapshot)
    }

    /// Runs controlled cancellable `git fetch` for the forge's PR/MR ref into `temp_fetch_ref`,
    /// falling back to `refs/heads/<head_branch>` strictly for same-repo PRs when the forge ref is absent.
    #[expect(
        clippy::too_many_arguments,
        reason = "carries checkout operation context into controlled remote git fetch with progress logging"
    )]
    async fn fetch_pr_commit_cancellable(
        &self,
        worktrees: &ManagedWorktreeService,
        workspace_path: &std::path::Path,
        operation_id: Uuid,
        target: &ResolvedCheckoutTarget,
        snapshot: &PullRequestSnapshot,
        temp_fetch_ref: &str,
        delivery_guard: &crate::git_delivery::ActiveGitDeliveryGuard,
    ) -> Result<(), RuntimeError> {
        let primary_remote_ref = if target.forge_kind == PullRequestForgeKind::GitLab {
            format!("refs/merge-requests/{}/head", target.number)
        } else {
            format!("refs/pull/{}/head", target.number)
        };
        worktrees.append_creation_output(
            operation_id,
            &format!(
                "Fetching {} from remote {}...\n",
                primary_remote_ref, target.remote_name
            ),
        );

        match self
            .inner
            .git
            .fetch_pr_ref(
                workspace_path,
                &target.remote_name,
                &primary_remote_ref,
                temp_fetch_ref,
                delivery_guard,
            )
            .await?
        {
            PrRefFetchOutcome::Fetched { output_excerpt } => {
                if let Some(excerpt) = output_excerpt {
                    worktrees.append_creation_output(operation_id, &format!("{excerpt}\n"));
                }
                return Ok(());
            }
            PrRefFetchOutcome::RemoteRefMissing { output_excerpt } => {
                if let Some(excerpt) = output_excerpt {
                    worktrees.append_creation_output(operation_id, &format!("{excerpt}\n"));
                }
            }
        }

        if !can_fallback_to_head_branch(target.forge_kind, &target.repository_key, snapshot) {
            return Err(RuntimeError::PullRequest(PullRequestError::NotFound));
        }
        let head_branch = snapshot.head_branch.trim();

        let fallback_ref = format!("refs/heads/{head_branch}");
        worktrees.append_creation_output(
            operation_id,
            &format!(
                "Falling back to {} from remote {}...\n",
                fallback_ref, target.remote_name
            ),
        );
        match self
            .inner
            .git
            .fetch_pr_ref(
                workspace_path,
                &target.remote_name,
                &fallback_ref,
                temp_fetch_ref,
                delivery_guard,
            )
            .await?
        {
            PrRefFetchOutcome::Fetched { output_excerpt } => {
                if let Some(excerpt) = output_excerpt {
                    worktrees.append_creation_output(operation_id, &format!("{excerpt}\n"));
                }
                Ok(())
            }
            PrRefFetchOutcome::RemoteRefMissing { .. } => {
                Err(RuntimeError::PullRequest(PullRequestError::NotFound))
            }
        }
    }

    /// Creates a thread bound to the checked-out PR/MR worktree and immediately persists its
    /// `thread_pull_requests` association (`source = "linked"`), rolling back cleanly on failure.
    async fn create_and_link_checkout_thread(
        &self,
        worktrees: &ManagedWorktreeService,
        workspace_path: &std::path::Path,
        worktree_path: &str,
        worktree_branch: Option<&str>,
        opts: &CheckoutPullRequestThreadOptions,
        snapshot: &PullRequestSnapshot,
    ) -> Result<(Thread, ThreadPullRequestLink), RuntimeError> {
        let thread = match self
            .inner
            .runtime
            .create_thread(CreateThread {
                workspace: workspace_path.to_path_buf(),
                worktree_path: Some(PathBuf::from(worktree_path)),
                worktree_branch: worktree_branch.map(str::to_string),
                worktree_strategy: None,
                provider: opts.provider.clone(),
                instance_id: opts.instance_id.clone(),
                permission_mode: opts.permission_mode,
                model_id: opts.model_id.clone(),
                reasoning_effort: opts.reasoning_effort.clone(),
                side_chat_parent_thread_id: None,
            })
            .await
        {
            Ok(thread) => thread,
            Err(err) => {
                worktrees
                    .rollback_new_worktree(workspace_path, worktree_path, worktree_branch)
                    .await;
                return Err(err);
            }
        };

        let link = build_thread_pull_request_link(&ThreadLinkSync {
            thread_id: thread.id,
            snapshot,
            source: PullRequestLinkSource::Linked,
            now_ms: (self.inner.clock)(),
        });
        match self.inner.runtime.upsert_thread_pull_request(&link).await {
            Ok(persisted) => Ok((thread, persisted)),
            Err(err) => {
                let _ = self.inner.runtime.delete_thread(thread.id).await;
                worktrees
                    .rollback_new_worktree(workspace_path, worktree_path, worktree_branch)
                    .await;
                Err(err)
            }
        }
    }
}

/// Reports whether PR/MR checkout may safely fall back to `refs/heads/<head_branch>` on the
/// target remote when the forge's dedicated PR/MR ref is absent.
/// Refuses empty branch names, GitHub cross-repo forks, and any GitLab MR not positively
/// confirmed as same-project (`head_owner` matching the target repository owner).
pub(super) fn can_fallback_to_head_branch(
    forge_kind: PullRequestForgeKind,
    target_repository_key: &str,
    snapshot: &PullRequestSnapshot,
) -> bool {
    let head_branch = snapshot.head_branch.trim();
    if head_branch.is_empty() {
        return false;
    }
    let target_owner = target_repository_key.split('/').next().unwrap_or("");
    if forge_kind == PullRequestForgeKind::GitLab {
        return !target_owner.is_empty()
            && snapshot
                .head_owner
                .as_deref()
                .is_some_and(|owner| owner.eq_ignore_ascii_case(target_owner));
    }
    !snapshot
        .head_owner
        .as_deref()
        .is_some_and(|owner| !owner.eq_ignore_ascii_case(target_owner))
}

/// Finds the workspace Git remote matching `(host, repository_key)`, tolerating SSH remotes without
/// an HTTP port when matching ported self-hosted HTTPS URLs (for example `gitlab.local:8443`).
fn match_remote_for_url(
    ctx: &LocalPrGitContext,
    url_host: &str,
    url_repo_key: &str,
) -> Option<(String, ParsedRemoteRepository)> {
    let url_bare_host = split_host_port(url_host).0;
    let mut exact_matches: Vec<(String, ParsedRemoteRepository)> = Vec::new();
    let mut bare_host_matches: Vec<(String, ParsedRemoteRepository)> = Vec::new();

    for (name, raw_url) in &ctx.remote_urls {
        let Some(parsed) = parse_remote_repository(raw_url) else {
            continue;
        };
        if !parsed.repository_key.eq_ignore_ascii_case(url_repo_key) {
            continue;
        }
        if parsed.host.eq_ignore_ascii_case(url_host) {
            exact_matches.push((name.clone(), parsed));
        } else if split_host_port(&parsed.host)
            .0
            .eq_ignore_ascii_case(url_bare_host)
        {
            bare_host_matches.push((name.clone(), parsed));
        }
    }

    let pool = if !exact_matches.is_empty() {
        exact_matches
    } else {
        bare_host_matches
    };
    if pool.is_empty() {
        return None;
    }
    if let Some(target) = ctx.pr_target_remote.as_deref()
        && let Some(found) = pool.iter().find(|(name, _)| name == target)
    {
        return Some(found.clone());
    }
    if let Some(found) = pool.iter().find(|(name, _)| name == "origin") {
        return Some(found.clone());
    }
    pool.into_iter().next()
}
