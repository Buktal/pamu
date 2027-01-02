//! Production `PullRequestProvider` backed by the host GitLab CLI (`glab`), reusing user-native
//! authentication without storing tokens, forwarding ported hosts via `GITLAB_HOST`, supporting
//! nested subgroups and cross-fork MRs via URL-encoded `glab api`, and never retrying write ops.

use std::{collections::HashSet, io::Write, path::Path, sync::Arc};

use serde::Serialize;

use crate::{
    PullRequestError, RuntimeError,
    pull_requests::{
        checks::unavailable_check_log,
        provider::{
            CreateProviderPullRequestParams, ProviderAuthProbe, PullRequestBranchRef,
            PullRequestProvider, PullRequestProviderFuture,
        },
        types::{
            PR_REVIEW_THREADS_MAX_ITEMS, PullRequestCheckLogRequest, PullRequestCheckLogResult,
            PullRequestCheckLogUnavailableReason, PullRequestReviewThreadsResult,
            PullRequestSnapshot,
        },
    },
    support::now_epoch_millis,
};

use super::{
    cli::{
        GitLabHostTarget, GlabBinaryPolicy, GlabCliRunner, GlabCommandOutput,
        classify_glab_cli_failure, encode_gitlab_project_path, encode_gitlab_query_value,
        parse_glab_auth_status_text, parse_glab_version_output, validate_gitlab_host,
    },
    feedback::{
        MAX_GITLAB_DISCUSSION_PAGES, build_gitlab_check_log_excerpt_result,
        classify_gitlab_unavailable_log_reason, parse_gitlab_discussions_page_json,
        parse_gitlab_job_target,
    },
    mr_parse::{
        GitLabApprovalsJson, GitLabMergeRequestJson, build_gitlab_snapshot,
        parse_gitlab_approvals_json, parse_gitlab_mr_detail_json, parse_gitlab_mr_list_json,
        parse_gitlab_project_id_json, select_best_gitlab_mr,
    },
    pipelines::fetch_gitlab_pipeline_checks,
};

/// Maximum discussions requested per page from GitLab REST API.
const GITLAB_DISCUSSIONS_PER_PAGE: usize = 100;

/// RAII `0600` temporary JSON payload file passed to `glab api --method POST --input`.
struct TempJsonFile {
    path: tempfile::TempPath,
}

impl TempJsonFile {
    /// Serializes `payload` into a unique `0600` temporary JSON file and closes the write handle.
    fn create<T: Serialize>(payload: &T) -> Result<Self, RuntimeError> {
        let bytes = serde_json::to_vec(payload).map_err(|error| {
            RuntimeError::PullRequest(PullRequestError::CommandFailed(format!(
                "Failed to serialize GitLab merge request payload: {error}"
            )))
        })?;
        let mut file = tempfile::Builder::new()
            .prefix("pamu-glab-mr-")
            .suffix(".json")
            .tempfile()?;
        file.write_all(&bytes)?;
        file.flush()?;
        Ok(Self {
            path: file.into_temp_path(),
        })
    }

    /// Returns the filesystem path of the temporary JSON payload file.
    fn path(&self) -> &Path {
        self.path.as_ref()
    }
}

/// Request body serialized for `POST projects/<encoded>/merge_requests`.
#[derive(Serialize)]
struct CreateGitLabMrPayload<'a> {
    source_branch: &'a str,
    target_branch: &'a str,
    title: &'a str,
    description: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    target_project_id: Option<u64>,
}

/// Concrete `PullRequestProvider` executing bounded `glab` CLI commands against GitLab.com and
/// self-hosted GitLab instances (including ported domains and nested subgroups).
#[derive(Clone, Debug)]
pub struct GitLabCliProvider {
    runner: Arc<GlabCliRunner>,
}

impl Default for GitLabCliProvider {
    /// Builds a `GitLabCliProvider` using auto-discovered host `glab` with default bounds.
    fn default() -> Self {
        Self::new(GlabBinaryPolicy::Auto)
    }
}

impl GitLabCliProvider {
    /// Builds a `GitLabCliProvider` with an explicit `GlabBinaryPolicy`.
    pub fn new(policy: GlabBinaryPolicy) -> Self {
        Self::from_runner(Arc::new(GlabCliRunner::new(policy)))
    }

    /// Builds a `GitLabCliProvider` backed by a pre-configured `GlabCliRunner`.
    pub fn from_runner(runner: Arc<GlabCliRunner>) -> Self {
        Self { runner }
    }

    /// Executes a `glab api` request forwarding ported hosts via `GITLAB_HOST` and standard hosts via `--hostname`.
    async fn api_request(
        &self,
        target: &GitLabHostTarget,
        extra_args: &[&str],
        endpoint: &str,
        tail_stdout: bool,
    ) -> Result<GlabCommandOutput, RuntimeError> {
        let mut args: Vec<&str> = vec!["api"];
        if !target.uses_env_host() {
            args.push("--hostname");
            args.push(&target.hostname);
        }
        args.extend_from_slice(extra_args);
        args.push(endpoint);
        if tail_stdout {
            self.runner
                .run_tail_for_host(target.env_host(), &args)
                .await
        } else {
            self.runner.run_for_host(target.env_host(), &args).await
        }
    }

    /// Resolves a GitLab project's numeric ID via `GET projects/<encoded>`.
    async fn fetch_project_id(
        &self,
        target: &GitLabHostTarget,
        repository_key: &str,
    ) -> Result<u64, RuntimeError> {
        let encoded = encode_gitlab_project_path(repository_key)?;
        let endpoint = format!("projects/{encoded}");
        let output = self.api_request(target, &[], &endpoint, false).await?;
        if !output.succeeded() {
            return Err(RuntimeError::PullRequest(classify_glab_cli_failure(
                &output.stderr,
            )));
        }
        parse_gitlab_project_id_json(&output.stdout)
    }

    /// Lists merge requests matching `branch` for `state` (`opened` or `all`), disambiguating forks.
    async fn list_branch_mrs(
        &self,
        branch: PullRequestBranchRef<'_>,
        state: &str,
    ) -> Result<(Vec<GitLabMergeRequestJson>, Option<u64>), RuntimeError> {
        let target = validate_gitlab_host(branch.host)?;
        validate_gitlab_branch("head", branch.head_branch)?;
        let encoded_target = encode_gitlab_project_path(branch.repository_key)?;
        let encoded_branch = encode_gitlab_query_value(branch.head_branch);

        let source_project_id = match branch.head_repository_key {
            Some(source_repo) if !source_repo.eq_ignore_ascii_case(branch.repository_key) => {
                Some(self.fetch_project_id(&target, source_repo).await?)
            }
            _ => None,
        };

        let endpoint = format!(
            "projects/{encoded_target}/merge_requests?state={state}&source_branch={encoded_branch}&per_page=20&order_by=updated_at&sort=desc"
        );
        let output = self.api_request(&target, &[], &endpoint, false).await?;
        if !output.succeeded() {
            return Err(RuntimeError::PullRequest(classify_glab_cli_failure(
                &output.stderr,
            )));
        }
        let mrs = parse_gitlab_mr_list_json(&output.stdout)?;
        Ok((mrs, source_project_id))
    }

    /// Best-effort fetch of MR approval status (falls back to `None` when approvals are unavailable on Free tier).
    async fn fetch_approvals_best_effort(
        &self,
        target: &GitLabHostTarget,
        encoded_repo: &str,
        mr_iid: u64,
    ) -> Result<Option<GitLabApprovalsJson>, RuntimeError> {
        let endpoint = format!("projects/{encoded_repo}/merge_requests/{mr_iid}/approvals");
        let output = self.api_request(target, &[], &endpoint, false).await?;
        if output.succeeded() {
            return Ok(parse_gitlab_approvals_json(&output.stdout).ok());
        }
        let classified = classify_glab_cli_failure(&output.stderr);
        if matches!(classified, PullRequestError::GlabUnauthenticated) {
            return Err(RuntimeError::PullRequest(classified));
        }
        Ok(None)
    }

    /// Runs `glab auth status` probing with `--all` fallback and self-hosted `--hostname` / `GITLAB_HOST`.
    async fn probe_auth_status(
        &self,
        target: &GitLabHostTarget,
    ) -> Result<super::cli::GlabAuthStatus, RuntimeError> {
        if target.uses_env_host() {
            let primary = self
                .runner
                .run_for_host(target.env_host(), &["auth", "status"])
                .await?;
            let mut status =
                parse_glab_auth_status_text(&format!("{}\n{}", primary.stdout, primary.stderr));
            if primary.succeeded()
                && status.active_account_for_host(&target.normalized).is_none()
                && let Some(bare) = status.active_account_for_host(&target.hostname).cloned()
            {
                status.accounts.push(super::cli::GlabAuthAccount {
                    host: target.normalized.clone(),
                    login: bare.login,
                    authenticated: true,
                });
            }
            if status.active_account_for_host(&target.normalized).is_none() {
                let fallback = self
                    .runner
                    .run_for_host(target.env_host(), &["auth", "status", "--all"])
                    .await?;
                status.merge(parse_glab_auth_status_text(&format!(
                    "{}\n{}",
                    fallback.stdout, fallback.stderr
                )));
            }
            return Ok(status);
        }

        let primary = self.runner.run_for_host(None, &["auth", "status"]).await?;
        let mut status =
            parse_glab_auth_status_text(&format!("{}\n{}", primary.stdout, primary.stderr));

        if status.active_account_for_host(&target.normalized).is_none() {
            let all_out = self
                .runner
                .run_for_host(None, &["auth", "status", "--all"])
                .await?;
            status.merge(parse_glab_auth_status_text(&format!(
                "{}\n{}",
                all_out.stdout, all_out.stderr
            )));
        }

        if status.active_account_for_host(&target.normalized).is_none()
            && target.hostname != "gitlab.com"
        {
            let host_out = self
                .runner
                .run_for_host(None, &["auth", "status", "--hostname", &target.hostname])
                .await?;
            status.merge(parse_glab_auth_status_text(&format!(
                "{}\n{}",
                host_out.stdout, host_out.stderr
            )));
        }

        Ok(status)
    }
}

impl PullRequestProvider for GitLabCliProvider {
    /// Probes local `glab` installation, version, and host authentication state.
    fn probe_auth<'a>(
        &'a self,
        host: &'a str,
    ) -> PullRequestProviderFuture<'a, Result<ProviderAuthProbe, RuntimeError>> {
        Box::pin(async move {
            if self.runner.resolve_binary().is_none() {
                return Ok(ProviderAuthProbe::default());
            }
            let target = validate_gitlab_host(host)?;
            let version_out = self.runner.run_for_host(None, &["--version"]).await?;
            let version = parse_glab_version_output(&version_out.stdout);
            let auth = self.probe_auth_status(&target).await?;
            let active = auth.active_account_for_host(&target.normalized);
            Ok(ProviderAuthProbe {
                installed: true,
                version,
                authenticated: active.is_some(),
                account: active.map(|acc| acc.login.clone()),
                claimed_hosts: auth.authenticated_hosts(),
            })
        })
    }

    /// Finds an open merge request for `branch` and hydrates approvals and bounded pipeline checks.
    fn find_open_pull_request<'a>(
        &'a self,
        branch: PullRequestBranchRef<'a>,
    ) -> PullRequestProviderFuture<'a, Result<Option<PullRequestSnapshot>, RuntimeError>> {
        Box::pin(async move {
            let (candidates, source_project_id) = self.list_branch_mrs(branch, "opened").await?;
            let Some(chosen) =
                select_best_gitlab_mr(candidates, branch.head_branch, source_project_id, true)
            else {
                return Ok(None);
            };
            let detailed = self
                .view_pull_request(branch.host, branch.repository_key, chosen.iid)
                .await?;
            Ok(Some(detailed))
        })
    }

    /// Finds the most relevant merge request (preferring open, else latest merged/closed) and hydrates it.
    fn find_branch_pull_request<'a>(
        &'a self,
        branch: PullRequestBranchRef<'a>,
    ) -> PullRequestProviderFuture<'a, Result<Option<PullRequestSnapshot>, RuntimeError>> {
        Box::pin(async move {
            let (candidates, source_project_id) = self.list_branch_mrs(branch, "all").await?;
            let Some(chosen) =
                select_best_gitlab_mr(candidates, branch.head_branch, source_project_id, false)
            else {
                return Ok(None);
            };
            let detailed = self
                .view_pull_request(branch.host, branch.repository_key, chosen.iid)
                .await?;
            Ok(Some(detailed))
        })
    }

    /// Fetches full GitLab merge request details, approvals, and bounded child bridge pipeline checks.
    fn view_pull_request<'a>(
        &'a self,
        host: &'a str,
        repository_key: &'a str,
        pr_number: u64,
    ) -> PullRequestProviderFuture<'a, Result<PullRequestSnapshot, RuntimeError>> {
        Box::pin(async move {
            let target = validate_gitlab_host(host)?;
            let encoded_repo = encode_gitlab_project_path(repository_key)?;
            let endpoint = format!("projects/{encoded_repo}/merge_requests/{pr_number}");
            let output = self.api_request(&target, &[], &endpoint, false).await?;
            if !output.succeeded() {
                return Err(RuntimeError::PullRequest(classify_glab_cli_failure(
                    &output.stderr,
                )));
            }
            let mr = parse_gitlab_mr_detail_json(&output.stdout)?;
            let approvals = self
                .fetch_approvals_best_effort(&target, &encoded_repo, pr_number)
                .await?;
            let checks = match mr.effective_pipeline() {
                Some(pipeline) => {
                    fetch_gitlab_pipeline_checks(&self.runner, &target, &encoded_repo, pipeline)
                        .await?
                }
                None => Vec::new(),
            };
            Ok(build_gitlab_snapshot(
                &target.normalized,
                repository_key,
                &mr,
                approvals.as_ref(),
                checks,
                now_epoch_millis(),
            ))
        })
    }

    /// Creates a GitLab merge request via a single non-retried URL-encoded `glab api` POST call.
    fn create_pull_request<'a>(
        &'a self,
        params: CreateProviderPullRequestParams,
    ) -> PullRequestProviderFuture<'a, Result<PullRequestSnapshot, RuntimeError>> {
        Box::pin(async move {
            let target = validate_gitlab_host(&params.host)?;
            validate_gitlab_branch("head", &params.head_branch)?;
            validate_gitlab_branch("base", &params.base_branch)?;

            let effective_title = format_gitlab_mr_title(&params.title, params.draft);
            let is_cross_fork = params
                .head_repository_key
                .as_deref()
                .is_some_and(|src| !src.eq_ignore_ascii_case(&params.repository_key));

            let (post_project_path, target_project_id) = if is_cross_fork {
                let source_repo = params
                    .head_repository_key
                    .as_deref()
                    .unwrap_or(&params.repository_key);
                let target_id = self
                    .fetch_project_id(&target, &params.repository_key)
                    .await?;
                (source_repo, Some(target_id))
            } else {
                (params.repository_key.as_str(), None)
            };

            let encoded_post_project = encode_gitlab_project_path(post_project_path)?;
            let payload_file = TempJsonFile::create(&CreateGitLabMrPayload {
                source_branch: &params.head_branch,
                target_branch: &params.base_branch,
                title: &effective_title,
                description: &params.body,
                target_project_id,
            })?;
            let payload_path = payload_file.path().to_string_lossy().into_owned();
            let endpoint = format!("projects/{encoded_post_project}/merge_requests");

            // Never retry this non-idempotent POST write operation on failure.
            let output = self
                .api_request(
                    &target,
                    &[
                        "--method",
                        "POST",
                        "--header",
                        "Content-Type: application/json",
                        "--input",
                        &payload_path,
                    ],
                    &endpoint,
                    false,
                )
                .await?;
            drop(payload_file);

            if !output.succeeded() {
                return Err(RuntimeError::PullRequest(classify_glab_cli_failure(
                    &output.stderr,
                )));
            }
            let created = parse_gitlab_mr_detail_json(&output.stdout)?;
            self.view_pull_request(&target.normalized, &params.repository_key, created.iid)
                .await
        })
    }

    /// Queries unresolved GitLab MR discussions via paginated `glab api`, bounded to 50 threads.
    fn list_review_threads<'a>(
        &'a self,
        host: &'a str,
        repository_key: &'a str,
        pr_number: u64,
    ) -> PullRequestProviderFuture<'a, Result<PullRequestReviewThreadsResult, RuntimeError>> {
        Box::pin(async move {
            let target = validate_gitlab_host(host)?;
            let encoded_repo = encode_gitlab_project_path(repository_key)?;
            let mut collected = Vec::new();
            let mut seen_ids: HashSet<String> = HashSet::new();
            let mut total_unresolved: usize = 0;
            let mut truncated = false;

            for page_num in 1..=MAX_GITLAB_DISCUSSION_PAGES {
                let endpoint = format!(
                    "projects/{encoded_repo}/merge_requests/{pr_number}/discussions?per_page={GITLAB_DISCUSSIONS_PER_PAGE}&page={page_num}"
                );
                let output = self.api_request(&target, &[], &endpoint, false).await?;
                if !output.succeeded() {
                    return Err(RuntimeError::PullRequest(classify_glab_cli_failure(
                        &output.stderr,
                    )));
                }
                let page = parse_gitlab_discussions_page_json(
                    &target.normalized,
                    repository_key,
                    pr_number,
                    &output.stdout,
                )?;
                truncated |= page.comments_truncated;
                let fresh: Vec<_> = page
                    .threads
                    .into_iter()
                    .filter(|thread| seen_ids.insert(thread.id.clone()))
                    .collect();
                total_unresolved = total_unresolved.saturating_add(fresh.len());
                collected.extend(fresh);

                let maybe_more_pages = page.raw_count >= GITLAB_DISCUSSIONS_PER_PAGE;
                if collected.len() >= PR_REVIEW_THREADS_MAX_ITEMS {
                    truncated |= maybe_more_pages || collected.len() > PR_REVIEW_THREADS_MAX_ITEMS;
                    collected.truncate(PR_REVIEW_THREADS_MAX_ITEMS);
                    break;
                }
                if !maybe_more_pages {
                    break;
                }
                if page_num == MAX_GITLAB_DISCUSSION_PAGES {
                    truncated = true;
                }
            }

            Ok(PullRequestReviewThreadsResult {
                threads: collected,
                total_unresolved_count: u32::try_from(total_unresolved).unwrap_or(u32::MAX),
                truncated,
                fetched_at: now_epoch_millis(),
            })
        })
    }

    /// Fetches a bounded failing GitLab CI job trace tail excerpt (`<= 16 KiB` / `200` lines).
    fn get_check_log<'a>(
        &'a self,
        request: PullRequestCheckLogRequest,
    ) -> PullRequestProviderFuture<'a, Result<PullRequestCheckLogResult, RuntimeError>> {
        Box::pin(async move {
            let fetched_at = now_epoch_millis();
            let Some(details_url) = request
                .details_url
                .as_deref()
                .map(str::trim)
                .filter(|url| !url.is_empty())
            else {
                return Ok(unavailable_check_log(
                    None,
                    None,
                    PullRequestCheckLogUnavailableReason::NonGithubActions,
                    "In-app failure logs are only available for GitLab CI jobs.",
                    fetched_at,
                ));
            };
            let Some(job_target) = parse_gitlab_job_target(&request.host, details_url) else {
                return Ok(unavailable_check_log(
                    None,
                    None,
                    PullRequestCheckLogUnavailableReason::NonGithubActions,
                    "In-app failure logs are unavailable for external commit checks.",
                    fetched_at,
                ));
            };

            let host_target = validate_gitlab_host(&request.host)?;
            let encoded_project = encode_gitlab_project_path(&job_target.project_path)?;
            let endpoint = format!(
                "projects/{encoded_project}/jobs/{}/trace",
                job_target.job_id
            );
            let output = self.api_request(&host_target, &[], &endpoint, true).await?;
            if output.succeeded() {
                return Ok(build_gitlab_check_log_excerpt_result(
                    job_target.job_id,
                    &output.stdout,
                    output.stdout_truncated,
                    fetched_at,
                ));
            }

            let classified = classify_glab_cli_failure(&output.stderr);
            if matches!(
                classified,
                PullRequestError::GlabUnauthenticated | PullRequestError::PermissionDenied
            ) {
                return Err(RuntimeError::PullRequest(classified));
            }
            let reason = classify_gitlab_unavailable_log_reason(&output.stderr);
            let message = match reason {
                PullRequestCheckLogUnavailableReason::LogsExpired => {
                    "GitLab CI job logs for this run have expired or been erased."
                }
                _ => "Failure logs could not be loaded for this GitLab job.",
            };
            Ok(unavailable_check_log(
                None,
                Some(job_target.job_id),
                reason,
                message,
                fetched_at,
            ))
        })
    }
}

/// Rejects empty or control-character GitLab branch names before API submission.
fn validate_gitlab_branch(label: &str, value: &str) -> Result<(), RuntimeError> {
    if value.is_empty() || value.chars().any(char::is_control) {
        return Err(RuntimeError::PullRequest(PullRequestError::CommandFailed(
            format!("Invalid GitLab {label} branch '{value}'"),
        )));
    }
    Ok(())
}

/// Prefixes a GitLab merge request title with `Draft: ` when `draft` is requested.
fn format_gitlab_mr_title(title: &str, draft: bool) -> String {
    let trimmed = title.trim();
    if !draft {
        return trimmed.to_string();
    }
    let lower = trimmed.to_ascii_lowercase();
    if lower.starts_with("draft:") || lower.starts_with("wip:") || lower.starts_with("[wip]") {
        trimmed.to_string()
    } else {
        format!("Draft: {trimmed}")
    }
}
