//! Pre-flight pull-request readiness evaluation (`PullRequestService::prepare_pull_request`):
//! checks remote host support, CLI/auth state, existing open PRs, branch push status,
//! `pamu-merge-base` inheritance, `head == base` guards, and suggested title/body drafting.

use uuid::Uuid;

use crate::{
    PullRequestError, RuntimeError, git_delivery::PullRequestForgeKind, workspace::ExecutionRoot,
};

use super::{
    cache::PullRequestCacheKey,
    provider::{ProviderAuthProbe, build_compare_url_for_head},
    service::{PullRequestService, ThreadLinkSync},
    support::{
        PreparedBaseFields, PreparedOutcomeFields, build_prepared_outcome,
        build_suggested_pr_fields, check_probe_readiness, git_unavailable_message,
        is_host_claimed_by_probe, is_known_unsupported_forge, map_provider_error,
        resolve_pr_remotes, unavailable_prepare,
    },
    types::{
        PreparePullRequestRequest, PreparePullRequestResult, PullRequestLinkSource,
        PullRequestUnavailableReason,
    },
};

impl PullRequestService {
    /// Runs pre-flight checks for creating a pull request: CLI/auth readiness, existing open PR
    /// detection, branch push state, `pamu-merge-base` inheritance, `head == base` detection, and defaults.
    pub async fn prepare_pull_request(
        &self,
        request: PreparePullRequestRequest,
    ) -> Result<PreparePullRequestResult, RuntimeError> {
        let target = ExecutionRoot::new(request.workspace_id, request.worktree_path.clone());
        let (_resolved_root, context_result) = self
            .inner
            .git
            .collect_pr_git_context(target, request.target_remote.clone())
            .await?;
        let ctx = match context_result {
            Ok(ctx) => ctx,
            Err(reason) => {
                return Ok(unavailable_prepare(
                    PullRequestUnavailableReason::NotRepository,
                    git_unavailable_message(reason),
                ));
            }
        };

        if ctx.detached_head || ctx.current_branch.is_none() {
            return Ok(unavailable_prepare(
                PullRequestUnavailableReason::DetachedHead,
                "Cannot create a pull request from a detached HEAD state",
            ));
        }

        let head_branch = ctx.current_branch.clone().unwrap_or_default();
        let default_base = ctx
            .pamu_merge_base
            .clone()
            .or_else(|| ctx.default_branch.clone());
        let head_equals_base = default_base.as_deref() == Some(head_branch.as_str());
        let (suggested_title, suggested_body) =
            build_suggested_pr_fields(&head_branch, &ctx.commits_since_base);

        let remotes = match resolve_pr_remotes(&ctx, request.target_remote.as_deref()).await {
            Ok(Some(resolved)) => resolved,
            Ok(None) => {
                return Ok(build_no_remote_prepare_result(
                    ctx,
                    head_branch,
                    default_base,
                    head_equals_base,
                    suggested_title,
                    suggested_body,
                ));
            }
            Err(message) => {
                return Ok(unavailable_prepare(
                    PullRequestUnavailableReason::NoRemote,
                    &message,
                ));
            }
        };

        let lookup_head = ctx.pushed_remote_branch.as_deref().unwrap_or(&head_branch);
        let head_equals_base =
            !remotes.is_cross_repo_fork && default_base.as_deref() == Some(lookup_head);
        let compare_url = build_compare_url_for_head(
            &remotes.target_repo,
            default_base.as_deref(),
            remotes.compare_head_owner(),
            lookup_head,
        );
        let base = PreparedBaseFields {
            repo: remotes.target_repo,
            push_remote_name: remotes.push_remote_name,
            target_remote_name: remotes.target_remote_name,
            available_target_remotes: remotes.available_target_remotes,
            is_cross_repo_fork: remotes.is_cross_repo_fork,
            head_owner: remotes.head_owner,
            head_branch,
            pushed_remote_branch: ctx.pushed_remote_branch,
            default_base,
            branch_pushed: ctx.branch_pushed,
            ahead_count: ctx.ahead_count,
            behind_count: ctx.behind_count,
            head_equals_base,
            suggested_title,
            suggested_body,
            compare_url,
        };
        Ok(self.prepare_for_remote(request.thread_id, base).await)
    }

    /// Probes forge support, CLI auth readiness, and existing open PR for `prepare_pull_request`.
    async fn prepare_for_remote(
        &self,
        thread_id: Option<Uuid>,
        mut base: PreparedBaseFields,
    ) -> PreparePullRequestResult {
        if is_known_unsupported_forge(base.repo.forge_kind) {
            return build_prepared_outcome(
                &base,
                PreparedOutcomeFields::unavailable(
                    PullRequestUnavailableReason::UnsupportedHost,
                    PullRequestError::UnsupportedHost.summary(),
                    None,
                    None,
                ),
            );
        }

        let probe = match self.inner.provider.probe_auth(&base.repo.host).await {
            Ok(probe) => probe,
            Err(error) => {
                let (reason, message) = map_provider_error(&error);
                return build_prepared_outcome(
                    &base,
                    PreparedOutcomeFields::unavailable(reason, message, None, None),
                );
            }
        };

        if base.repo.forge_kind == PullRequestForgeKind::Unknown {
            if is_host_claimed_by_probe(&probe, &base.repo.host) {
                base.repo.forge_kind = PullRequestForgeKind::GitHubEnterprise;
                base.compare_url = build_compare_url_for_head(
                    &base.repo,
                    base.default_base.as_deref(),
                    base.is_cross_repo_fork
                        .then_some(base.head_owner.as_deref())
                        .flatten(),
                    base.pushed_remote_branch
                        .as_deref()
                        .unwrap_or(&base.head_branch),
                );
            } else {
                return build_prepared_outcome(
                    &base,
                    PreparedOutcomeFields::unavailable(
                        PullRequestUnavailableReason::UnsupportedHost,
                        PullRequestError::UnsupportedHost.summary(),
                        probe.version,
                        probe.account,
                    ),
                );
            }
        }

        if let Some((reason, message)) = check_probe_readiness(&probe) {
            return build_prepared_outcome(
                &base,
                PreparedOutcomeFields::unavailable(reason, message, probe.version, None),
            );
        }

        self.finish_prepare_with_existing_pr(thread_id, base, probe)
            .await
    }

    /// Queries any existing open PR during `prepare_pull_request`, syncing cache and thread links when found.
    async fn finish_prepare_with_existing_pr(
        &self,
        thread_id: Option<Uuid>,
        base: PreparedBaseFields,
        probe: ProviderAuthProbe,
    ) -> PreparePullRequestResult {
        let lookup_head = base
            .pushed_remote_branch
            .as_deref()
            .unwrap_or(&base.head_branch);
        let existing_pr = match self
            .inner
            .provider
            .find_open_pull_request(
                base.repo
                    .branch_ref(lookup_head)
                    .with_head_owner(base.head_owner.as_deref())
                    .with_is_cross_repository(base.is_cross_repo_fork),
            )
            .await
        {
            Ok(existing) => existing,
            Err(error) => {
                let (reason, message) = map_provider_error(&error);
                return build_prepared_outcome(
                    &base,
                    PreparedOutcomeFields::unavailable(
                        reason,
                        message,
                        probe.version,
                        probe.account,
                    ),
                );
            }
        };

        let now_ms = (self.inner.clock)();
        if let Some(pr) = existing_pr.as_ref() {
            let key = PullRequestCacheKey::for_branch(
                &base.repo.host,
                &base.repo.repository_key,
                base.head_owner.as_deref(),
                base.is_cross_repo_fork,
                lookup_head,
            );
            self.inner
                .cache
                .lock()
                .expect("lock poisoned")
                .record_success(key, Some(pr.clone()), now_ms);
            if let Some(tid) = thread_id {
                self.sync_thread_link_best_effort(ThreadLinkSync {
                    thread_id: tid,
                    snapshot: pr,
                    source: PullRequestLinkSource::Discovered,
                    now_ms,
                })
                .await;
            }
        }

        let (ready, message) = if existing_pr.is_some() {
            (true, None)
        } else if base.head_equals_base {
            (
                false,
                Some(PullRequestError::HeadEqualsBase.summary().into()),
            )
        } else if !base.branch_pushed {
            (
                false,
                Some(PullRequestError::BranchNotPushed.summary().into()),
            )
        } else {
            (true, None)
        };

        build_prepared_outcome(
            &base,
            PreparedOutcomeFields {
                ready,
                unavailable_reason: None,
                message,
                existing_pr,
                gh_version: probe.version,
                gh_account: probe.account,
            },
        )
    }
}

/// Builds an unavailable `PreparePullRequestResult` when no supported remote URL is configured.
fn build_no_remote_prepare_result(
    ctx: crate::git_delivery::LocalPrGitContext,
    head_branch: String,
    default_base: Option<String>,
    head_equals_base: bool,
    suggested_title: String,
    suggested_body: String,
) -> PreparePullRequestResult {
    let no_remote = ctx.available_remotes.is_empty() || ctx.push_remote_url.is_none();
    PreparePullRequestResult {
        ready: false,
        unavailable_reason: Some(if no_remote {
            PullRequestUnavailableReason::NoRemote
        } else {
            PullRequestUnavailableReason::UnsupportedHost
        }),
        message: Some(if no_remote {
            "No Git remote is configured for this repository".into()
        } else {
            "Remote URL does not point to a supported pull-request host".into()
        }),
        forge_kind: PullRequestForgeKind::Unknown,
        host: None,
        repository_key: None,
        push_remote_name: ctx.push_remote,
        target_remote_name: ctx.pr_target_remote,
        available_target_remotes: Vec::new(),
        is_cross_repo_fork: false,
        head_owner: None,
        head_branch: Some(head_branch),
        pushed_remote_branch: ctx.pushed_remote_branch,
        default_base_branch: default_base,
        branch_pushed: ctx.branch_pushed,
        ahead_count: ctx.ahead_count,
        behind_count: ctx.behind_count,
        head_equals_base,
        existing_pull_request: None,
        suggested_title,
        suggested_body,
        compare_url: None,
        gh_version: None,
        gh_account: None,
    }
}
