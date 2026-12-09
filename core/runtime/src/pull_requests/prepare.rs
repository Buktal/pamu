//! Pre-flight pull-request readiness evaluation (`PullRequestService::prepare_pull_request`):
//! checks remote host support, CLI/auth state, existing open PRs, branch push status,
//! `pamu-merge-base` inheritance, `head == base` guards, and suggested title/body drafting.

use uuid::Uuid;

use crate::{PullRequestError, RuntimeError, workspace::ExecutionRoot};

use super::{
    cache::PullRequestCacheKey,
    provider::{ProviderAuthProbe, build_compare_url},
    service::{PullRequestService, ThreadLinkSync},
    support::{
        PreparedBaseFields, PreparedOutcomeFields, build_prepared_outcome,
        build_suggested_pr_fields, check_probe_readiness, git_unavailable_message,
        is_host_claimed_by_probe, is_known_unsupported_forge, map_provider_error,
        resolve_prepare_remote, unavailable_prepare,
    },
    types::{
        PreparePullRequestRequest, PreparePullRequestResult, PullRequestForgeKind,
        PullRequestLinkSource, PullRequestUnavailableReason,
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
        let (resolved_root, context_result) = self.inner.git.collect_pr_git_context(target).await?;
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

        let Some(repo) = resolve_prepare_remote(&ctx) else {
            let no_remote = ctx.available_remotes.is_empty() || ctx.raw_remote_url.is_none();
            return Ok(PreparePullRequestResult {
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
                head_branch: Some(head_branch),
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
            });
        };

        let compare_url = build_compare_url(&repo, default_base.as_deref(), &head_branch);
        let base = PreparedBaseFields {
            repo,
            head_branch,
            default_base,
            branch_pushed: ctx.branch_pushed,
            ahead_count: ctx.ahead_count,
            behind_count: ctx.behind_count,
            head_equals_base,
            suggested_title,
            suggested_body,
            compare_url,
        };
        Ok(self
            .prepare_for_remote(resolved_root.workspace_id, request.thread_id, base)
            .await)
    }

    /// Probes forge support, CLI auth readiness, and existing open PR for `prepare_pull_request`.
    async fn prepare_for_remote(
        &self,
        workspace_id: Uuid,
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

        self.finish_prepare_with_existing_pr(workspace_id, thread_id, base, probe)
            .await
    }

    /// Queries any existing open PR during `prepare_pull_request`, syncing cache and thread links when found.
    async fn finish_prepare_with_existing_pr(
        &self,
        workspace_id: Uuid,
        thread_id: Option<Uuid>,
        base: PreparedBaseFields,
        probe: ProviderAuthProbe,
    ) -> PreparePullRequestResult {
        let existing_pr = match self
            .inner
            .provider
            .find_open_pull_request(base.repo.branch_ref(&base.head_branch))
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
            let key = PullRequestCacheKey::new(
                &base.repo.host,
                &base.repo.repository_key,
                &base.head_branch,
            );
            self.inner
                .cache
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .record_success(key, Some(pr.clone()), now_ms);
            if let Some(tid) = thread_id {
                self.sync_thread_link_best_effort(ThreadLinkSync {
                    thread_id: tid,
                    workspace_id: Some(workspace_id),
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
