//! Production `PullRequestProvider` backed by the host GitHub CLI (`gh`) reusing user-native
//! authentication without storing tokens, writing PR bodies via RAII temp files.

use std::{io::Write, path::Path, sync::Arc};

use crate::{PullRequestError, RuntimeError, support::now_epoch_millis};

use super::{
    github_cli::{
        GhBinaryPolicy, GhCliRunner, classify_gh_cli_failure, parse_gh_auth_status_json,
        parse_gh_auth_status_text, parse_gh_pr_list_json, parse_gh_pr_view_json,
        parse_gh_version_output,
    },
    provider::{
        CreateProviderPullRequestParams, ProviderAuthProbe, PullRequestBranchRef,
        PullRequestProvider, PullRequestProviderFuture,
    },
    types::{PullRequestSnapshot, PullRequestState},
};

/// JSON field list requested from `gh pr list --json` for fast branch PR discovery.
const GH_PR_LIST_FIELDS: &str =
    "number,url,title,state,isDraft,baseRefName,headRefName,headRepositoryOwner,author,updatedAt";

/// Complete JSON field list requested from `gh pr view --json` including reviews and CI checks.
const GH_PR_VIEW_FIELDS: &str = "number,url,title,state,isDraft,baseRefName,headRefName,headRepositoryOwner,author,reviewDecision,reviews,latestReviews,statusCheckRollup,mergeable,mergeStateStatus,additions,deletions,changedFiles,updatedAt";

/// RAII temporary markdown file holding a pull-request body passed to `gh pr create --body-file`.
struct TempBodyFile {
    path: tempfile::TempPath,
}

impl TempBodyFile {
    /// Creates a uniquely named `0600` temporary file via `tempfile` containing `body` and closes its write handle.
    fn create(body: &str) -> Result<Self, RuntimeError> {
        let mut file = tempfile::Builder::new()
            .prefix("pamu-pr-body-")
            .suffix(".md")
            .tempfile()?;
        file.write_all(body.as_bytes())?;
        file.flush()?;
        Ok(Self {
            path: file.into_temp_path(),
        })
    }

    /// Returns the filesystem path of the temporary body file.
    fn path(&self) -> &Path {
        self.path.as_ref()
    }
}

/// Concrete `PullRequestProvider` executing bounded `gh` CLI commands against GitHub / GitHub Enterprise.
#[derive(Clone, Debug)]
pub struct GitHubCliProvider {
    runner: Arc<GhCliRunner>,
}

impl Default for GitHubCliProvider {
    /// Builds a `GitHubCliProvider` using auto-discovered host `gh` with default concurrency/timeout bounds.
    fn default() -> Self {
        Self::new(GhBinaryPolicy::Auto)
    }
}

impl GitHubCliProvider {
    /// Builds a `GitHubCliProvider` with an explicit `GhBinaryPolicy`.
    pub fn new(policy: GhBinaryPolicy) -> Self {
        Self::from_runner(Arc::new(GhCliRunner::new(policy)))
    }

    /// Builds a `GitHubCliProvider` backed by a pre-configured `GhCliRunner`.
    pub fn from_runner(runner: Arc<GhCliRunner>) -> Self {
        Self { runner }
    }

    /// Lists pull requests for `branch` filtered by `state` (`open` or `all`), passing `owner:branch` for forks.
    async fn list_branch_prs(
        &self,
        branch: PullRequestBranchRef<'_>,
        state: &str,
    ) -> Result<Vec<PullRequestSnapshot>, RuntimeError> {
        let repo_arg = format_gh_repo_arg(branch.host, branch.repository_key);
        let head_arg =
            format_gh_head_arg(branch.repository_key, branch.head_branch, branch.head_owner);
        let output = self
            .runner
            .run(
                None,
                &[
                    "pr",
                    "list",
                    "--repo",
                    &repo_arg,
                    "--head",
                    &head_arg,
                    "--state",
                    state,
                    "--limit",
                    "10",
                    "--json",
                    GH_PR_LIST_FIELDS,
                ],
            )
            .await?;
        if !output.succeeded() {
            return Err(RuntimeError::PullRequest(classify_gh_cli_failure(
                &output.stderr,
            )));
        }
        parse_gh_pr_list_json(
            branch.host,
            branch.repository_key,
            &output.stdout,
            now_epoch_millis(),
        )
    }
}

impl PullRequestProvider for GitHubCliProvider {
    /// Probes local `gh` installation, semantic version, and active authentication for `host`.
    fn probe_auth<'a>(
        &'a self,
        host: &'a str,
    ) -> PullRequestProviderFuture<'a, Result<ProviderAuthProbe, RuntimeError>> {
        Box::pin(async move {
            if self.runner.resolve_binary().is_none() {
                return Ok(ProviderAuthProbe::default());
            }

            let version_out = self.runner.run(None, &["--version"]).await?;
            let version = parse_gh_version_output(&version_out.stdout);

            let json_out = self
                .runner
                .run(None, &["auth", "status", "--json", "hosts"])
                .await?;
            let auth = if let Some(parsed) = parse_gh_auth_status_json(&json_out.stdout) {
                parsed
            } else {
                let text_out = self.runner.run(None, &["auth", "status"]).await?;
                let combined = format!("{}\n{}", text_out.stdout, text_out.stderr);
                parse_gh_auth_status_text(&combined)
            };

            let active = auth.active_account_for_host(host);
            Ok(ProviderAuthProbe {
                installed: true,
                version,
                authenticated: active.is_some(),
                account: active.map(|acc| acc.login.clone()),
                claimed_hosts: auth.authenticated_hosts(),
            })
        })
    }

    /// Finds an open pull request for `branch` and hydrates full review/check details.
    fn find_open_pull_request<'a>(
        &'a self,
        branch: PullRequestBranchRef<'a>,
    ) -> PullRequestProviderFuture<'a, Result<Option<PullRequestSnapshot>, RuntimeError>> {
        Box::pin(async move {
            let candidates = self.list_branch_prs(branch, "open").await?;
            let Some(chosen) =
                select_best_branch_pr(candidates, branch.head_branch, branch.head_owner, true)
            else {
                return Ok(None);
            };
            let detailed = self
                .view_pull_request(branch.host, branch.repository_key, chosen.number)
                .await?;
            Ok(Some(detailed))
        })
    }

    /// Finds the most relevant pull request (preferring open, else latest merged/closed) and hydrates full details.
    fn find_branch_pull_request<'a>(
        &'a self,
        branch: PullRequestBranchRef<'a>,
    ) -> PullRequestProviderFuture<'a, Result<Option<PullRequestSnapshot>, RuntimeError>> {
        Box::pin(async move {
            let candidates = self.list_branch_prs(branch, "all").await?;
            let Some(chosen) =
                select_best_branch_pr(candidates, branch.head_branch, branch.head_owner, false)
            else {
                return Ok(None);
            };
            let detailed = self
                .view_pull_request(branch.host, branch.repository_key, chosen.number)
                .await?;
            Ok(Some(detailed))
        })
    }

    /// Fetches full details, reviewer verdicts, mergeability, and deduplicated CI checks for `#pr_number`.
    fn view_pull_request<'a>(
        &'a self,
        host: &'a str,
        repository_key: &'a str,
        pr_number: u64,
    ) -> PullRequestProviderFuture<'a, Result<PullRequestSnapshot, RuntimeError>> {
        Box::pin(async move {
            let repo_arg = format_gh_repo_arg(host, repository_key);
            let number_str = pr_number.to_string();
            let output = self
                .runner
                .run(
                    None,
                    &[
                        "pr",
                        "view",
                        &number_str,
                        "--repo",
                        &repo_arg,
                        "--json",
                        GH_PR_VIEW_FIELDS,
                    ],
                )
                .await?;
            if !output.succeeded() {
                return Err(RuntimeError::PullRequest(classify_gh_cli_failure(
                    &output.stderr,
                )));
            }
            parse_gh_pr_view_json(host, repository_key, &output.stdout, now_epoch_millis())
        })
    }

    /// Creates a pull request using an RAII body temp file and returns its freshly hydrated snapshot.
    fn create_pull_request<'a>(
        &'a self,
        params: CreateProviderPullRequestParams,
    ) -> PullRequestProviderFuture<'a, Result<PullRequestSnapshot, RuntimeError>> {
        Box::pin(async move {
            let body_file = TempBodyFile::create(&params.body)?;
            let body_path = body_file.path().to_string_lossy().into_owned();
            let repo_arg = format_gh_repo_arg(&params.host, &params.repository_key);
            let head_arg = format_gh_head_arg(
                &params.repository_key,
                &params.head_branch,
                params.head_owner.as_deref(),
            );

            let mut args: Vec<&str> = vec![
                "pr",
                "create",
                "--repo",
                &repo_arg,
                "--base",
                &params.base_branch,
                "--head",
                &head_arg,
                "--title",
                &params.title,
                "--body-file",
                &body_path,
            ];
            if params.draft {
                args.push("--draft");
            }

            let output = self.runner.run(None, &args).await?;
            drop(body_file);
            if !output.succeeded() {
                return Err(RuntimeError::PullRequest(classify_gh_cli_failure(
                    &output.stderr,
                )));
            }

            if let Some(pr_number) = parse_pr_number_from_url(&output.stdout) {
                return self
                    .view_pull_request(&params.host, &params.repository_key, pr_number)
                    .await;
            }
            self.find_open_pull_request(
                PullRequestBranchRef::new(
                    &params.host,
                    &params.repository_key,
                    &params.head_branch,
                )
                .with_head_owner(params.head_owner.as_deref()),
            )
            .await?
            .ok_or_else(|| {
                RuntimeError::PullRequest(PullRequestError::CommandFailed(
                    "gh pr create succeeded but the created pull request could not be resolved"
                        .into(),
                ))
            })
        })
    }
}

/// Formats `--repo` as `owner/repo` on `github.com` and `host/owner/repo` on GitHub Enterprise hosts.
pub(crate) fn format_gh_repo_arg(host: &str, repository_key: &str) -> String {
    let normalized_host = host.trim().to_ascii_lowercase();
    let repo = repository_key.trim().trim_matches('/');
    if normalized_host.is_empty() || normalized_host == "github.com" {
        repo.to_string()
    } else {
        format!("{normalized_host}/{repo}")
    }
}

/// Extracts the numeric pull-request ID from a `gh pr create` URL line (for example `.../pull/42`).
pub(crate) fn parse_pr_number_from_url(stdout: &str) -> Option<u64> {
    for line in stdout.lines().rev() {
        let trimmed = line.trim();
        if let Some(idx) = trimmed.rfind("/pull/") {
            let tail = &trimmed[idx + "/pull/".len()..];
            let digits: String = tail.chars().take_while(|ch| ch.is_ascii_digit()).collect();
            if let Ok(number) = digits.parse::<u64>()
                && number > 0
            {
                return Some(number);
            }
        }
    }
    None
}

/// Formats `--head` as `<owner>:<branch>` when targeting a cross-repository fork PR.
pub(crate) fn format_gh_head_arg(
    target_repository_key: &str,
    head_branch: &str,
    head_owner: Option<&str>,
) -> String {
    let target_owner = target_repository_key.trim().split('/').next().unwrap_or("");
    if let Some(owner) = head_owner.map(str::trim).filter(|s| !s.is_empty())
        && !owner.eq_ignore_ascii_case(target_owner)
    {
        return format!("{owner}:{head_branch}");
    }
    head_branch.to_string()
}

/// Selects the highest-priority pull request matching `head_branch` and optional case-insensitive `head_owner`.
pub(crate) fn select_best_branch_pr(
    mut candidates: Vec<PullRequestSnapshot>,
    head_branch: &str,
    head_owner: Option<&str>,
    open_only: bool,
) -> Option<PullRequestSnapshot> {
    let owner_filter = head_owner.map(str::trim).filter(|s| !s.is_empty());
    candidates.retain(|pr| {
        if pr.head_branch != head_branch || (open_only && !pr.state.is_open()) {
            return false;
        }
        match (owner_filter, pr.head_owner.as_deref()) {
            (Some(expected), Some(actual)) => actual.eq_ignore_ascii_case(expected),
            (Some(_), None) => false,
            (None, _) => true,
        }
    });
    candidates.sort_by(|left, right| {
        pr_state_priority(left.state)
            .cmp(&pr_state_priority(right.state))
            .then_with(|| {
                super::checks::compare_iso_timestamps(&right.updated_at, &left.updated_at)
            })
            .then_with(|| right.number.cmp(&left.number))
    });
    candidates.into_iter().next()
}

/// Ranks open/draft pull requests ahead of merged and closed pull requests during branch lookup.
const fn pr_state_priority(state: PullRequestState) -> u8 {
    match state {
        PullRequestState::Open | PullRequestState::Draft => 0,
        PullRequestState::Merged => 1,
        PullRequestState::Closed => 2,
    }
}
