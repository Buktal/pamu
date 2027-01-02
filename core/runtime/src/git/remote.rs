//! Pure-local Git remote push target resolution, alias-safe upstream vs first-publish planning,
//! bounded outgoing commit previews (50-commit cap), and local Git context collection for PRs.

use std::{
    future::Future,
    path::{Path, PathBuf},
    sync::Arc,
};

use pamu_provider_api::redaction::{UrlRedactionPolicy, redact_url};

use crate::{
    RuntimeError,
    git_delivery::{
        GIT_PUSH_PREVIEW_MAX_COMMITS, GitPushCommitSummary, GitPushFailureKind, GitPushPreview,
        ParsedRemoteRepository, PullRequestForgeKind, parse_remote_repository_async,
        parse_remote_repository_with_cached_alias,
    },
};

use super::{
    cli::{DEFAULT_GIT_METADATA_MAX_BYTES, GitCli, map_git_command_error, run_git_blocking},
    diff,
    remote_status::{
        git_ref_exists, normalize_base_branch_name, read_default_branch, read_local_remotes,
        resolve_primary_remote,
    },
    status::{ParsedPorcelainStatus, parse_status_porcelain_v2, read_optional_git_config},
};

pub(crate) use super::remote_status::collect_local_pr_git_context_async;

/// Resolved push destination derived purely from local Git refs and config.
#[derive(Clone, Debug)]
pub(crate) struct ResolvedPushPlan {
    pub local_branch: String,
    pub remote_name: String,
    pub raw_fetch_url: Option<String>,
    pub raw_remote_url: String,
    pub all_remote_urls: Vec<String>,
    pub redacted_remote_url: String,
    pub target_branch: String,
    pub upstream_branch: Option<String>,
    pub set_upstream: bool,
    pub is_default_branch: bool,
    pub default_branch: Option<String>,
    pub available_remotes: Vec<String>,
    pub dirty: bool,
    pub forge_kind: PullRequestForgeKind,
    pub comparison_base_ref: Option<String>,
    pub ahead_count: u32,
    pub behind_count: u32,
}

/// Compact context struct supplying inputs to push divergence calculation.
struct PushDivergenceInputs<'a> {
    local_branch: &'a str,
    remote_name: &'a str,
    target_branch: &'a str,
    parsed: &'a ParsedPorcelainStatus,
    default_branch: Option<&'a str>,
    uses_existing_own_upstream: bool,
}

/// Returns whether `upstream_branch` represents `local_branch`'s own remote branch rather than
/// an unrelated shared base branch (such as `origin/main`) that must never be overwritten on push.
pub(crate) fn is_alias_of_upstream_head(
    local_branch: &str,
    upstream_branch: &str,
    upstream_ref: &str,
) -> bool {
    local_branch == upstream_branch
        || (local_branch.ends_with(&format!("/{upstream_branch}"))
            && upstream_ref.ends_with(&format!("/{local_branch}")))
}

/// Returns whether a differently-named remote tracking branch is a legitimate renamed branch
/// upstream (distinct from the remote's default branch and the local branch's `pamu-merge-base`).
pub(crate) fn is_renamed_non_default_upstream(
    upstream_branch: &str,
    default_branch: Option<&str>,
    pamu_merge_base: Option<&str>,
) -> bool {
    if default_branch == Some(upstream_branch) || pamu_merge_base == Some(upstream_branch) {
        return false;
    }
    if default_branch.is_none() && matches!(upstream_branch, "main" | "master") {
        return false;
    }
    true
}

/// Splits an upstream ref (for example `origin/feat/x`) into `(remote_name, remote_branch)`
/// using longest-prefix matching against configured remotes.
pub(crate) fn split_upstream_ref(
    upstream_ref: &str,
    remotes: &[String],
) -> Option<(String, String)> {
    let mut best_remote: Option<&str> = None;
    for remote in remotes {
        let prefix = format!("{remote}/");
        if upstream_ref.starts_with(&prefix)
            && best_remote.is_none_or(|existing| remote.len() > existing.len())
        {
            best_remote = Some(remote.as_str());
        }
    }
    let remote = best_remote?;
    let branch = &upstream_ref[remote.len() + 1..];
    (!branch.is_empty()).then(|| (remote.to_string(), branch.to_string()))
}

/// Reads the push or fetch URL for `remote_name` without touching the network.
pub(crate) fn read_remote_url(
    cli: &GitCli,
    repo_root: &Path,
    remote_name: &str,
    for_push: bool,
) -> Option<String> {
    if for_push
        && let Ok(out) = cli.run(
            repo_root,
            &["remote", "get-url", "--push", "--", remote_name],
            &[],
            64 * 1024,
            None,
        )
        && out.succeeded()
    {
        let trimmed = out.stdout_lossy().trim().to_string();
        if !trimmed.is_empty() {
            return Some(trimmed);
        }
    }
    let out = cli
        .run(
            repo_root,
            &["remote", "get-url", "--", remote_name],
            &[],
            64 * 1024,
            None,
        )
        .ok()?;
    if !out.succeeded() {
        return None;
    }
    let trimmed = out.stdout_lossy().trim().to_string();
    (!trimmed.is_empty()).then_some(trimmed)
}

/// Runs `git status --porcelain=v2 --branch --untracked-files=normal -z` for fast local remote checks.
pub(crate) fn read_porcelain_branch_status(
    cli: &GitCli,
    repo_root: &Path,
) -> Result<ParsedPorcelainStatus, RuntimeError> {
    let output = cli.run(
        repo_root,
        &[
            "status",
            "--porcelain=v2",
            "--branch",
            "--untracked-files=normal",
            "-z",
        ],
        &[],
        DEFAULT_GIT_METADATA_MAX_BYTES,
        None,
    )?;
    if !output.succeeded() {
        return Err(map_git_command_error("git status", &output));
    }
    Ok(parse_status_porcelain_v2(&output.stdout_lossy()))
}

/// Validates detached HEAD, configured remotes, and any explicit remote override before planning a push.
fn validate_push_preconditions<'a>(
    cli: &GitCli,
    repo_root: &Path,
    parsed: &ParsedPorcelainStatus,
    available_remotes: &[String],
    remote_override: Option<&'a str>,
) -> Result<(String, Option<&'a str>), Box<GitPushPreview>> {
    let dirty = !parsed.entries.is_empty();
    if parsed.detached_head || parsed.branch_name.is_none() {
        let primary = resolve_primary_remote(cli, repo_root, None, available_remotes);
        let default_branch = read_default_branch(cli, repo_root, primary.as_deref());
        return Err(Box::new(unavailable_preview(
            GitPushFailureKind::DetachedHead,
            "Cannot push from a detached HEAD state",
            None,
            default_branch,
            available_remotes.to_vec(),
            dirty,
        )));
    }
    let local_branch = parsed.branch_name.clone().unwrap_or_default();

    if available_remotes.is_empty() {
        let default_branch = read_default_branch(cli, repo_root, None);
        let is_default = default_branch.as_deref() == Some(local_branch.as_str());
        let mut preview = unavailable_preview(
            GitPushFailureKind::NoRemote,
            "No Git remote is configured for this repository",
            Some(local_branch),
            default_branch,
            available_remotes.to_vec(),
            dirty,
        );
        preview.is_default_branch = is_default;
        return Err(Box::new(preview));
    }

    let trimmed_override = remote_override
        .map(str::trim)
        .filter(|value| !value.is_empty());
    if let Some(requested) = trimmed_override
        && !available_remotes.iter().any(|remote| remote == requested)
    {
        let default_branch = read_default_branch(cli, repo_root, None);
        return Err(Box::new(unavailable_preview(
            GitPushFailureKind::NoRemote,
            format!("Configured Git remote '{requested}' was not found"),
            Some(local_branch),
            default_branch,
            available_remotes.to_vec(),
            dirty,
        )));
    }

    Ok((local_branch, trimmed_override))
}

/// Resolves the controlled push plan or returns an unavailable `GitPushPreview` explaining why push cannot proceed.
pub(crate) fn resolve_push_plan(
    cli: &GitCli,
    repo_root: &Path,
    remote_override: Option<&str>,
) -> Result<Result<ResolvedPushPlan, GitPushPreview>, RuntimeError> {
    let parsed = read_porcelain_branch_status(cli, repo_root)?;
    let dirty = !parsed.entries.is_empty();
    let available_remotes = read_local_remotes(cli, repo_root);

    let (local_branch, trimmed_override) = match validate_push_preconditions(
        cli,
        repo_root,
        &parsed,
        &available_remotes,
        remote_override,
    ) {
        Ok(validated) => validated,
        Err(unavailable) => return Ok(Err(*unavailable)),
    };

    let (remote_name, target_branch, set_upstream, uses_existing_own_upstream) =
        determine_push_mapping(
            cli,
            repo_root,
            &local_branch,
            parsed.upstream_branch.as_deref(),
            trimmed_override,
            &available_remotes,
        );

    let raw_fetch_url = read_remote_url(cli, repo_root, &remote_name, false);
    let raw_remote_url = read_remote_url(cli, repo_root, &remote_name, true)
        .or_else(|| raw_fetch_url.clone())
        .unwrap_or_default();
    let all_remote_urls = available_remotes
        .iter()
        .filter_map(|remote| read_remote_url(cli, repo_root, remote, false))
        .collect();
    let redacted_remote_url = redact_url(&raw_remote_url, UrlRedactionPolicy::GitRemote);
    let forge_kind = parse_remote_repository_with_cached_alias(&raw_remote_url)
        .or_else(|| {
            raw_fetch_url
                .as_deref()
                .and_then(parse_remote_repository_with_cached_alias)
        })
        .map(|repo| repo.forge_kind)
        .unwrap_or(PullRequestForgeKind::Unknown);
    let default_branch = read_default_branch(cli, repo_root, Some(&remote_name));
    let is_default_branch = default_branch
        .as_deref()
        .is_some_and(|def| def == target_branch || def == local_branch);

    let (comparison_base_ref, ahead_count, behind_count) = compute_push_divergence(
        cli,
        repo_root,
        PushDivergenceInputs {
            local_branch: &local_branch,
            remote_name: &remote_name,
            target_branch: &target_branch,
            parsed: &parsed,
            default_branch: default_branch.as_deref(),
            uses_existing_own_upstream,
        },
    );

    Ok(Ok(ResolvedPushPlan {
        local_branch,
        remote_name,
        raw_fetch_url,
        raw_remote_url,
        all_remote_urls,
        redacted_remote_url,
        target_branch,
        upstream_branch: parsed.upstream_branch,
        set_upstream,
        is_default_branch,
        default_branch,
        available_remotes,
        dirty,
        forge_kind,
        comparison_base_ref,
        ahead_count,
        behind_count,
    }))
}

/// Pure-local push preview bundled with unredacted push/fetch URLs for async SSH alias lookup.
pub(crate) struct PushPreviewDraft {
    pub preview: GitPushPreview,
    pub raw_remote_url: Option<String>,
    pub raw_fetch_url: Option<String>,
}

/// Builds a pre-flight `PushPreviewDraft` with redacted URL and up to 50 pending commits.
pub(crate) fn preview_workspace_push(
    cli: &GitCli,
    repo_root: &Path,
    remote_override: Option<&str>,
) -> Result<PushPreviewDraft, RuntimeError> {
    let plan = match resolve_push_plan(cli, repo_root, remote_override)? {
        Ok(plan) => plan,
        Err(unavailable) => {
            return Ok(PushPreviewDraft {
                preview: unavailable,
                raw_remote_url: None,
                raw_fetch_url: None,
            });
        }
    };

    let (commits, commits_truncated) = read_outgoing_commits(
        cli,
        repo_root,
        plan.comparison_base_ref.as_deref(),
        plan.ahead_count,
        GIT_PUSH_PREVIEW_MAX_COMMITS,
    );

    let raw_remote_url = (!plan.raw_remote_url.is_empty()).then_some(plan.raw_remote_url);
    Ok(PushPreviewDraft {
        preview: GitPushPreview {
            available: true,
            failure_kind: None,
            message: None,
            local_branch: Some(plan.local_branch),
            remote_name: Some(plan.remote_name),
            remote_url: (!plan.redacted_remote_url.is_empty()).then_some(plan.redacted_remote_url),
            target_branch: Some(plan.target_branch),
            upstream_branch: plan.upstream_branch,
            set_upstream: plan.set_upstream,
            is_default_branch: plan.is_default_branch,
            default_branch: plan.default_branch,
            available_remotes: plan.available_remotes,
            ahead_count: plan.ahead_count,
            behind_count: plan.behind_count,
            commits,
            commits_truncated,
            dirty: plan.dirty,
            forge_kind: plan.forge_kind,
        },
        raw_remote_url,
        raw_fetch_url: plan.raw_fetch_url,
    })
}

/// Resolves `forge_kind` for an available push preview asynchronously using `resolve_url`
/// when pure/cached parsing left it `Unknown` (for example `~/.ssh/config` host aliases).
pub(crate) async fn resolve_push_preview_forge_kind_with<F, Fut>(
    raw_remote_url: Option<&str>,
    raw_fetch_url: Option<&str>,
    fallback: PullRequestForgeKind,
    resolve_url: F,
) -> PullRequestForgeKind
where
    F: Fn(String) -> Fut,
    Fut: Future<Output = Option<ParsedRemoteRepository>>,
{
    if fallback != PullRequestForgeKind::Unknown {
        return fallback;
    }
    if let Some(url) = raw_remote_url.filter(|value| !value.is_empty())
        && let Some(repo) = resolve_url(url.to_string()).await
        && repo.forge_kind != PullRequestForgeKind::Unknown
    {
        return repo.forge_kind;
    }
    if let Some(url) = raw_fetch_url.filter(|value| !value.is_empty())
        && let Some(repo) = resolve_url(url.to_string()).await
    {
        return repo.forge_kind;
    }
    fallback
}

/// Builds a `GitPushPreview` and resolves SSH host aliases asynchronously outside blocking I/O.
pub(crate) async fn preview_workspace_push_async(
    cli: Arc<GitCli>,
    execution_path: PathBuf,
    remote_override: Option<String>,
) -> Result<GitPushPreview, RuntimeError> {
    let mut draft = run_git_blocking("git preview push task failed", move || {
        let repo = cli
            .resolve_repository(&execution_path)
            .map_err(diff::unavailable_reason_to_error)?;
        preview_workspace_push(&cli, &repo.repo_root, remote_override.as_deref())
    })
    .await?;
    if draft.preview.available && draft.preview.forge_kind == PullRequestForgeKind::Unknown {
        draft.preview.forge_kind = resolve_push_preview_forge_kind_with(
            draft.raw_remote_url.as_deref(),
            draft.raw_fetch_url.as_deref(),
            draft.preview.forge_kind,
            |url| async move { parse_remote_repository_async(&url).await },
        )
        .await;
    }
    Ok(draft.preview)
}

/// Resolves `(remote_name, target_branch, set_upstream, uses_existing_own_upstream)` honoring
/// Git push precedence, preserving renamed non-default upstreams, and guarding feature branches
/// against overwriting shared base upstreams (`origin/main` or `pamu-merge-base`).
fn determine_push_mapping(
    cli: &GitCli,
    repo_root: &Path,
    local_branch: &str,
    upstream_ref: Option<&str>,
    remote_override: Option<&str>,
    available_remotes: &[String],
) -> (String, String, bool, bool) {
    let configured_branch_remote =
        read_optional_git_config(cli, repo_root, &format!("branch.{local_branch}.remote"));
    let parsed_upstream = upstream_ref.and_then(|u| split_upstream_ref(u, available_remotes));
    let has_own_remote_upstream = configured_branch_remote.as_deref() != Some(".")
        && parsed_upstream
            .as_ref()
            .is_some_and(|(up_remote, up_branch)| {
                let is_own_alias = upstream_ref
                    .is_some_and(|u| is_alias_of_upstream_head(local_branch, up_branch, u));
                if is_own_alias {
                    return true;
                }
                let upstream_default = read_default_branch(cli, repo_root, Some(up_remote));
                let pamu_merge_base = read_optional_git_config(
                    cli,
                    repo_root,
                    &format!("branch.{local_branch}.pamu-merge-base"),
                )
                .map(|raw| normalize_base_branch_name(&raw, available_remotes))
                .filter(|value| !value.is_empty());
                is_renamed_non_default_upstream(
                    up_branch,
                    upstream_default.as_deref(),
                    pamu_merge_base.as_deref(),
                )
            });

    if let Some(requested_remote) = remote_override {
        if has_own_remote_upstream
            && let Some((up_remote, up_branch)) = parsed_upstream.as_ref()
            && up_remote == requested_remote
        {
            return (requested_remote.to_string(), up_branch.clone(), false, true);
        }
        return (
            requested_remote.to_string(),
            local_branch.to_string(),
            true,
            false,
        );
    }

    let primary_remote =
        resolve_primary_remote(cli, repo_root, Some(local_branch), available_remotes)
            .unwrap_or_else(|| available_remotes[0].clone());

    if has_own_remote_upstream && let Some((up_remote, up_branch)) = parsed_upstream {
        let same_remote = primary_remote == up_remote;
        // In a triangular fork setup (`pushRemote != branch.<name>.remote`), push to `pushRemote`
        // without overwriting the pull upstream tracking configuration.
        return (primary_remote, up_branch, false, same_remote);
    }

    // No upstream, local `.` upstream, or upstream points to a differently named base branch
    // (such as `origin/main`): always publish under `local_branch` with `--set-upstream`.
    (primary_remote, local_branch.to_string(), true, false)
}

/// Computes `(comparison_base_ref, ahead_count, behind_count)` for the resolved push destination.
fn compute_push_divergence(
    cli: &GitCli,
    repo_root: &Path,
    inputs: PushDivergenceInputs<'_>,
) -> (Option<String>, u32, u32) {
    if inputs.parsed.head_oid.is_none() {
        return (None, 0, 0);
    }
    if inputs.uses_existing_own_upstream
        && let Some(up_ref) = inputs.parsed.upstream_branch.as_deref()
    {
        let ahead = count_commits_range(cli, repo_root, up_ref, "HEAD")
            .unwrap_or(inputs.parsed.ahead_count);
        return (Some(up_ref.to_string()), ahead, inputs.parsed.behind_count);
    }

    let target_remote_ref = format!(
        "refs/remotes/{}/{}",
        inputs.remote_name, inputs.target_branch
    );
    if git_ref_exists(cli, repo_root, &target_remote_ref) {
        let ahead = count_commits_range(cli, repo_root, &target_remote_ref, "HEAD").unwrap_or(0);
        let behind = count_commits_range(cli, repo_root, "HEAD", &target_remote_ref).unwrap_or(0);
        return (Some(target_remote_ref), ahead, behind);
    }

    // First publish: compare against `pamu-merge-base`, existing base upstream, remote default, or local default.
    if let Some(merge_base) = read_optional_git_config(
        cli,
        repo_root,
        &format!("branch.{}.pamu-merge-base", inputs.local_branch),
    ) && let Some(count) = count_commits_range(cli, repo_root, &merge_base, "HEAD")
    {
        return (Some(merge_base), count, 0);
    }
    if let Some(up_ref) = inputs.parsed.upstream_branch.as_deref()
        && let Some(count) = count_commits_range(cli, repo_root, up_ref, "HEAD")
    {
        return (Some(up_ref.to_string()), count, 0);
    }
    if let Some(def_branch) = inputs.default_branch {
        let remote_def = format!("refs/remotes/{}/{def_branch}", inputs.remote_name);
        if let Some(count) = count_commits_range(cli, repo_root, &remote_def, "HEAD") {
            return (Some(remote_def), count, 0);
        }
        if def_branch != inputs.local_branch {
            let local_def = format!("refs/heads/{def_branch}");
            if let Some(count) = count_commits_range(cli, repo_root, &local_def, "HEAD") {
                return (Some(local_def), count, 0);
            }
        }
    }

    let total = count_commits_on_head(cli, repo_root).unwrap_or(0);
    (None, total, 0)
}

/// Reads up to `limit` outgoing commit summaries using `git log -n <limit + 1>`, reporting truncation accurately.
pub(super) fn read_outgoing_commits(
    cli: &GitCli,
    repo_root: &Path,
    base_ref: Option<&str>,
    ahead_count: u32,
    limit: usize,
) -> (Vec<GitPushCommitSummary>, bool) {
    if ahead_count == 0 {
        return (Vec::new(), false);
    }
    let probe_limit = (limit + 1).to_string();
    let range = base_ref.map(|base| format!("{base}..HEAD"));
    let mut args = vec![
        "log",
        "-n",
        probe_limit.as_str(),
        "--format=%H%x1f%h%x1f%s%x1f%an%x1f%at%x1e",
    ];
    if let Some(ref rev_range) = range {
        args.push(rev_range.as_str());
    } else {
        args.push("HEAD");
    }

    let Ok(output) = cli.run(repo_root, &args, &[], DEFAULT_GIT_METADATA_MAX_BYTES, None) else {
        return (Vec::new(), ahead_count as usize > limit);
    };
    if !output.succeeded() {
        return (Vec::new(), ahead_count as usize > limit);
    }

    let mut commits = parse_commit_summaries(&output.stdout_lossy());
    let truncated = commits.len() > limit || ahead_count as usize > limit;
    commits.truncate(limit);
    (commits, truncated)
}

/// Parses `\x1e`-delimited, `\x1f`-separated `git log` records into `GitPushCommitSummary` values.
fn parse_commit_summaries(stdout: &str) -> Vec<GitPushCommitSummary> {
    let mut out = Vec::new();
    for record in stdout.split('\x1e') {
        let trimmed = record.trim();
        if trimmed.is_empty() {
            continue;
        }
        let mut fields = trimmed.split('\x1f');
        let Some(oid) = fields.next().map(str::trim).filter(|s| !s.is_empty()) else {
            continue;
        };
        let short_oid = fields
            .next()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| &oid[..oid.len().min(7)]);
        let subject = fields.next().unwrap_or("").trim();
        let author_name = fields.next().unwrap_or("").trim();
        let authored_at = fields
            .next()
            .and_then(|raw| raw.trim().parse::<i64>().ok())
            .unwrap_or(0);
        out.push(GitPushCommitSummary {
            oid: oid.to_string(),
            short_oid: short_oid.to_string(),
            subject: subject.to_string(),
            author_name: author_name.to_string(),
            authored_at,
        });
    }
    out
}

/// Counts commits reachable from `to_ref` excluding `from_ref` (`<from_ref>..<to_ref>`).
pub(super) fn count_commits_range(
    cli: &GitCli,
    repo_root: &Path,
    from_ref: &str,
    to_ref: &str,
) -> Option<u32> {
    if !git_ref_exists(cli, repo_root, from_ref) || !git_ref_exists(cli, repo_root, to_ref) {
        return None;
    }
    let range = format!("{from_ref}..{to_ref}");
    let output = cli
        .run(repo_root, &["rev-list", "--count", &range], &[], 4096, None)
        .ok()?;
    if !output.succeeded() {
        return None;
    }
    output.stdout_lossy().trim().parse::<u32>().ok()
}

/// Counts total commits reachable from `HEAD` when publishing an initial branch with no shared base ref.
pub(super) fn count_commits_on_head(cli: &GitCli, repo_root: &Path) -> Option<u32> {
    let output = cli
        .run(repo_root, &["rev-list", "--count", "HEAD"], &[], 4096, None)
        .ok()?;
    if !output.succeeded() {
        return None;
    }
    output.stdout_lossy().trim().parse::<u32>().ok()
}

/// Constructs an unavailable `GitPushPreview` carrying a structured failure kind and English message.
fn unavailable_preview(
    failure_kind: GitPushFailureKind,
    message: impl Into<String>,
    local_branch: Option<String>,
    default_branch: Option<String>,
    available_remotes: Vec<String>,
    dirty: bool,
) -> GitPushPreview {
    GitPushPreview {
        available: false,
        failure_kind: Some(failure_kind),
        message: Some(message.into()),
        local_branch,
        remote_name: None,
        remote_url: None,
        target_branch: None,
        upstream_branch: None,
        set_upstream: false,
        is_default_branch: false,
        default_branch,
        available_remotes,
        ahead_count: 0,
        behind_count: 0,
        commits: Vec::new(),
        commits_truncated: false,
        dirty,
        forge_kind: PullRequestForgeKind::Unknown,
    }
}
