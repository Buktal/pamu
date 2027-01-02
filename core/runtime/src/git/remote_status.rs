//! Pure-local Git remote metadata discovery for `GitStatusSummary`: lists configured remotes,
//! resolves the primary remote following Git push precedence, determines the default branch
//! from local refs (`refs/remotes/<primary>/HEAD` falling back to `main`/`master`), and estimates
//! `ahead_count` without any network I/O when no upstream tracking branch is configured.

use std::{
    collections::HashMap,
    future::Future,
    path::{Path, PathBuf},
    sync::Arc,
};

use crate::{
    RuntimeError,
    git_delivery::{
        CheckedOutPullRequestRef, LocalPrGitContext, ParsedRemoteRepository, PullRequestForgeKind,
        parse_remote_repository_async,
    },
};

use super::{
    cli::{GitCli, run_git_blocking},
    remote::{
        count_commits_on_head, count_commits_range, is_alias_of_upstream_head,
        is_renamed_non_default_upstream, read_outgoing_commits, read_porcelain_branch_status,
        read_remote_url, split_upstream_ref,
    },
    status::{GitConfigSnapshot, ParsedPorcelainStatus, read_optional_git_config},
    types::GitUnavailableReason,
};

/// Maximum commit summaries collected when pre-filling a pull request title and body.
const PR_SUGGESTION_MAX_COMMITS: usize = 20;

/// Compact context struct supplying inputs to PR branch push-state evaluation.
struct PrPushStateInputs<'a> {
    branch: &'a str,
    remote: &'a str,
    parsed: &'a ParsedPorcelainStatus,
    default_branch: Option<&'a str>,
    pamu_merge_base: Option<&'a str>,
    remotes: &'a [String],
}

/// Pure-local remote tracking metadata collected without network I/O during status refresh.
#[derive(Debug, Default)]
pub(crate) struct LocalRemoteStatus {
    pub upstream_branch: Option<String>,
    pub ahead_count: u32,
    pub behind_count: u32,
    pub default_branch: Option<String>,
    pub remotes: Vec<String>,
}

/// Reads pure-local remote names, default branch, and ahead/behind counts without any network calls.
pub(crate) fn collect_local_remote_status(
    cli: &GitCli,
    repo_root: &Path,
    git_common_dir: &Path,
    parsed: &ParsedPorcelainStatus,
    config: &GitConfigSnapshot,
) -> LocalRemoteStatus {
    let remotes = read_configured_remotes(cli, repo_root, git_common_dir, config);
    let primary_remote =
        resolve_primary_remote_from_config(config, parsed.branch_name.as_deref(), &remotes);
    let needs_local_ahead =
        parsed.upstream_branch.is_none() && !parsed.detached_head && parsed.head_oid.is_some();
    let pamu_merge_base = if needs_local_ahead {
        parsed
            .branch_name
            .as_deref()
            .and_then(|branch| config.get_non_empty(&format!("branch.{branch}.pamu-merge-base")))
    } else {
        None
    };

    let patterns =
        collect_ref_probe_patterns(primary_remote.as_deref(), pamu_merge_base.as_deref());
    let refs = query_ref_candidates(cli, repo_root, &patterns);
    let default_branch = resolve_default_branch_from_refs(&refs, primary_remote.as_deref());

    let ahead_count = if parsed.upstream_branch.is_some() {
        parsed.ahead_count
    } else if !parsed.detached_head {
        compute_local_ahead_without_upstream(
            cli,
            repo_root,
            parsed.branch_name.as_deref(),
            primary_remote.as_deref(),
            default_branch.as_deref(),
            parsed.head_oid.as_deref(),
            pamu_merge_base.as_deref(),
            &refs,
            &remotes,
        )
    } else {
        0
    };

    LocalRemoteStatus {
        upstream_branch: parsed.upstream_branch.clone(),
        ahead_count,
        behind_count: parsed.behind_count,
        default_branch,
        remotes,
    }
}

/// Lists configured remote names from `config`, falling back to `git remote` when legacy dirs exist.
pub(crate) fn read_configured_remotes(
    cli: &GitCli,
    repo_root: &Path,
    git_common_dir: &Path,
    config: &GitConfigSnapshot,
) -> Vec<String> {
    if has_legacy_remote_dirs(git_common_dir) {
        read_local_remotes(cli, repo_root)
    } else {
        config.configured_remotes()
    }
}

/// Returns whether legacy `.git/remotes` or `.git/branches` directories contain entries requiring `git remote` fallback.
fn has_legacy_remote_dirs(git_common_dir: &Path) -> bool {
    dir_has_entries(&git_common_dir.join("remotes"))
        || dir_has_entries(&git_common_dir.join("branches"))
}

/// Returns whether `path` is a non-empty directory (or exists but cannot be read as a directory).
fn dir_has_entries(path: &Path) -> bool {
    match std::fs::read_dir(path) {
        Ok(mut entries) => entries.next().is_some(),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => false,
        Err(_) => path.exists(),
    }
}

/// Shared push-remote precedence resolver parameterized by a Git config lookup closure.
fn resolve_primary_remote_with(
    current_branch: Option<&str>,
    remotes: &[String],
    mut get_config: impl FnMut(&str) -> Option<String>,
) -> Option<String> {
    if remotes.is_empty() {
        return None;
    }
    if let Some(branch) = current_branch
        && let Some(push_remote) = get_config(&format!("branch.{branch}.pushRemote"))
        && remotes.iter().any(|r| r == &push_remote)
    {
        return Some(push_remote);
    }
    if let Some(push_default) = get_config("remote.pushDefault")
        && remotes.iter().any(|r| r == &push_default)
    {
        return Some(push_default);
    }
    if let Some(branch) = current_branch
        && let Some(branch_remote) = get_config(&format!("branch.{branch}.remote"))
        && remotes.iter().any(|r| r == &branch_remote)
    {
        return Some(branch_remote);
    }
    if remotes.iter().any(|r| r == "origin") {
        return Some("origin".to_string());
    }
    remotes.first().cloned()
}

/// Resolves the primary local remote from a pre-fetched `GitConfigSnapshot` without spawning subprocesses.
pub(crate) fn resolve_primary_remote_from_config(
    config: &GitConfigSnapshot,
    current_branch: Option<&str>,
    remotes: &[String],
) -> Option<String> {
    resolve_primary_remote_with(current_branch, remotes, |key| config.get_non_empty(key))
}

/// Builds deduplicated ref patterns for a single batched `git for-each-ref` probe.
pub(crate) fn collect_ref_probe_patterns(
    primary_remote: Option<&str>,
    pamu_merge_base: Option<&str>,
) -> Vec<String> {
    let mut patterns = Vec::with_capacity(8);
    let mut push_unique = |pattern: String| {
        if !patterns.iter().any(|existing| existing == &pattern) {
            patterns.push(pattern);
        }
    };
    if let Some(remote) = primary_remote {
        push_unique(format!("refs/remotes/{remote}/HEAD"));
        push_unique(format!("refs/remotes/{remote}/main"));
        push_unique(format!("refs/remotes/{remote}/master"));
    }
    push_unique("refs/heads/main".to_string());
    push_unique("refs/heads/master".to_string());
    if let Some(merge_base) = pamu_merge_base {
        if merge_base.starts_with("refs/") {
            push_unique(merge_base.to_string());
        } else {
            push_unique(format!("refs/heads/{merge_base}"));
            push_unique(format!("refs/remotes/{merge_base}"));
            push_unique(format!("refs/tags/{merge_base}"));
        }
    }
    patterns
}

/// Runs a single scoped `git for-each-ref --format=%(refname)%00%(symref:short)` call for `patterns`.
pub(crate) fn query_ref_candidates(
    cli: &GitCli,
    repo_root: &Path,
    patterns: &[String],
) -> HashMap<String, Option<String>> {
    if patterns.is_empty() {
        return HashMap::new();
    }
    let mut args = Vec::with_capacity(patterns.len() + 2);
    args.push("for-each-ref");
    args.push("--format=%(refname)%00%(symref:short)");
    for pattern in patterns {
        args.push(pattern.as_str());
    }
    let Ok(output) = cli.run(repo_root, &args, &[], 64 * 1024, None) else {
        return HashMap::new();
    };
    if !output.succeeded() {
        return HashMap::new();
    }
    parse_for_each_ref_snapshot(&output.stdout_lossy())
}

/// Parses `git for-each-ref --format=%(refname)%00%(symref:short)` output into an exact ref map.
pub(crate) fn parse_for_each_ref_snapshot(stdout: &str) -> HashMap<String, Option<String>> {
    let mut refs = HashMap::new();
    for line in stdout.lines() {
        if line.is_empty() {
            continue;
        }
        let (refname, symref) = match line.split_once('\0') {
            Some((name, sym)) => {
                let trimmed = sym.trim();
                (
                    name.trim(),
                    (!trimmed.is_empty()).then(|| trimmed.to_string()),
                )
            }
            None => (line.trim(), None),
        };
        if !refname.is_empty() {
            refs.insert(refname.to_string(), symref);
        }
    }
    refs
}

/// Resolves the repository default branch from a pre-fetched `for-each-ref` map.
pub(crate) fn resolve_default_branch_from_refs(
    refs: &HashMap<String, Option<String>>,
    primary_remote: Option<&str>,
) -> Option<String> {
    if let Some(remote) = primary_remote {
        let head_ref = format!("refs/remotes/{remote}/HEAD");
        if let Some(Some(symref_short)) = refs.get(&head_ref) {
            let prefix = format!("{remote}/");
            if let Some(branch) = symref_short.strip_prefix(&prefix)
                && !branch.is_empty()
            {
                return Some(branch.to_string());
            }
        }
        for candidate in ["main", "master"] {
            if refs.contains_key(&format!("refs/remotes/{remote}/{candidate}")) {
                return Some(candidate.to_string());
            }
        }
    }
    for candidate in ["main", "master"] {
        if refs.contains_key(&format!("refs/heads/{candidate}")) {
            return Some(candidate.to_string());
        }
    }
    None
}

/// Lists configured local Git remote names via `git remote` without contacting any remote server.
pub(crate) fn read_local_remotes(cli: &GitCli, repo_root: &Path) -> Vec<String> {
    let Ok(output) = cli.run(repo_root, &["remote"], &[], 64 * 1024, None) else {
        return Vec::new();
    };
    if !output.succeeded() {
        return Vec::new();
    }
    let mut remotes = Vec::new();
    for line in output.stdout_lossy().lines() {
        let trimmed = line.trim();
        if !trimmed.is_empty() && !remotes.iter().any(|existing| existing == trimmed) {
            remotes.push(trimmed.to_string());
        }
    }
    remotes
}

/// Resolves the primary local remote following Git's push-remote precedence without network I/O.
pub(crate) fn resolve_primary_remote(
    cli: &GitCli,
    repo_root: &Path,
    current_branch: Option<&str>,
    remotes: &[String],
) -> Option<String> {
    resolve_primary_remote_with(current_branch, remotes, |key| {
        read_optional_git_config(cli, repo_root, key)
    })
}

/// Resolves the repository default branch locally from `refs/remotes/<primary>/HEAD`, falling back to `main` / `master`.
pub(crate) fn read_default_branch(
    cli: &GitCli,
    repo_root: &Path,
    primary_remote: Option<&str>,
) -> Option<String> {
    let patterns = collect_ref_probe_patterns(primary_remote, None);
    let refs = query_ref_candidates(cli, repo_root, &patterns);
    resolve_default_branch_from_refs(&refs, primary_remote)
}

/// Estimates unpushed local commits relative to `pamu-merge-base`, remote default branch, or local default branch
/// when the current branch does not yet have an upstream tracking reference.
#[expect(
    clippy::too_many_arguments,
    reason = "shares pre-fetched ref snapshot and parsed status inputs across local ahead fallbacks"
)]
fn compute_local_ahead_without_upstream(
    cli: &GitCli,
    repo_root: &Path,
    current_branch: Option<&str>,
    primary_remote: Option<&str>,
    default_branch: Option<&str>,
    head_oid: Option<&str>,
    pamu_merge_base: Option<&str>,
    refs: &HashMap<String, Option<String>>,
    remotes: &[String],
) -> u32 {
    if head_oid.is_none() {
        return 0;
    }
    if let Some(merge_base_ref) = pamu_merge_base {
        let resolved_in_refs = if merge_base_ref.starts_with("refs/") {
            refs.contains_key(merge_base_ref)
        } else {
            refs.contains_key(&format!("refs/heads/{merge_base_ref}"))
                || refs.contains_key(&format!("refs/remotes/{merge_base_ref}"))
                || refs.contains_key(&format!("refs/tags/{merge_base_ref}"))
        };
        if (resolved_in_refs || !merge_base_ref.starts_with("refs/"))
            && let Some(count) = count_commits_since_ref_unchecked(cli, repo_root, merge_base_ref)
        {
            return count;
        }
    }
    if let (Some(remote), Some(def_branch)) = (primary_remote, default_branch) {
        let remote_ref = format!("refs/remotes/{remote}/{def_branch}");
        let known_missing =
            matches!(def_branch, "main" | "master") && !refs.contains_key(&remote_ref);
        if !known_missing
            && let Some(count) = count_commits_since_ref_unchecked(cli, repo_root, &remote_ref)
        {
            return count;
        }
    }
    if let Some(def_branch) = default_branch
        && current_branch != Some(def_branch)
    {
        let local_ref = format!("refs/heads/{def_branch}");
        let known_missing =
            matches!(def_branch, "main" | "master") && !refs.contains_key(&local_ref);
        if !known_missing
            && let Some(count) = count_commits_since_ref_unchecked(cli, repo_root, &local_ref)
        {
            return count;
        }
    }
    if !remotes.is_empty() {
        return count_commits_on_head(cli, repo_root).unwrap_or(0);
    }
    0
}

/// Checks whether a local Git reference resolves cleanly via `git rev-parse --verify --quiet`.
pub(crate) fn git_ref_exists(cli: &GitCli, repo_root: &Path, ref_name: &str) -> bool {
    cli.run(
        repo_root,
        &["rev-parse", "--verify", "--quiet", ref_name],
        &[],
        4096,
        None,
    )
    .is_ok_and(|out| out.succeeded())
}

/// Counts commits reachable from `HEAD` but not from `base_ref` (`<base_ref>..HEAD`) without a separate `rev-parse`.
fn count_commits_since_ref_unchecked(
    cli: &GitCli,
    repo_root: &Path,
    base_ref: &str,
) -> Option<u32> {
    let range = format!("{base_ref}..HEAD");
    let output = cli
        .run(repo_root, &["rev-list", "--count", &range], &[], 4096, None)
        .ok()?;
    if !output.succeeded() {
        return None;
    }
    output.stdout_lossy().trim().parse::<u32>().ok()
}

/// Pure-local Git remote metadata collected prior to async SSH host alias resolution.
pub(crate) struct LocalPrGitPreliminary {
    pub repo_root: PathBuf,
    pub parsed: ParsedPorcelainStatus,
    pub available_remotes: Vec<String>,
    pub remote_urls: Vec<(String, String)>,
    pub push_remote: Option<String>,
    pub push_remote_url: Option<String>,
    pub upstream_remote_url: Option<String>,
    pub fixed_target_remote: Option<String>,
}

/// Collects local Git branch and remote metadata prior to resolving SSH host aliases asynchronously.
pub(crate) fn prepare_local_pr_git_context(
    cli: &GitCli,
    repo_root: PathBuf,
    target_remote_override: Option<&str>,
) -> Result<LocalPrGitPreliminary, RuntimeError> {
    let parsed = read_porcelain_branch_status(cli, &repo_root)?;
    let available_remotes = read_local_remotes(cli, &repo_root);
    let push_remote = resolve_primary_remote(
        cli,
        &repo_root,
        parsed.branch_name.as_deref(),
        &available_remotes,
    );
    let remote_urls: Vec<(String, String)> = available_remotes
        .iter()
        .filter_map(|remote| {
            read_remote_url(cli, &repo_root, remote, false).map(|url| (remote.clone(), url))
        })
        .collect();
    let push_remote_url = push_remote.as_deref().and_then(|remote| {
        remote_urls
            .iter()
            .find(|(name, _)| name == remote)
            .map(|(_, url)| url.clone())
    });
    let upstream_remote_url = remote_urls
        .iter()
        .find(|(name, _)| name == "upstream")
        .map(|(_, url)| url.clone());
    let overridden_target = target_remote_override
        .map(str::trim)
        .filter(|name| !name.is_empty() && available_remotes.iter().any(|r| r == *name))
        .map(str::to_string);
    let fixed_target_remote = overridden_target.or_else(|| {
        available_remotes.iter().find_map(|remote| {
            let key = format!("remote.{remote}.gh-resolved");
            read_optional_git_config(cli, &repo_root, &key)
                .is_some_and(|val| val.trim().eq_ignore_ascii_case("base"))
                .then(|| remote.clone())
        })
    });
    Ok(LocalPrGitPreliminary {
        repo_root,
        parsed,
        available_remotes,
        remote_urls,
        push_remote,
        push_remote_url,
        upstream_remote_url,
        fixed_target_remote,
    })
}

/// Resolves the default PR target remote using `resolve_url` (for async SSH alias resolution):
/// prefers an explicit override or `remote.<r>.gh-resolved = base`, then `upstream` on the same
/// resolved host as `push_remote`, else `push_remote`.
pub(crate) async fn resolve_pr_target_remote_with<F, Fut>(
    preliminary: &LocalPrGitPreliminary,
    resolve_url: F,
) -> Option<String>
where
    F: Fn(String) -> Fut,
    Fut: Future<Output = Option<ParsedRemoteRepository>>,
{
    if let Some(fixed) = preliminary.fixed_target_remote.as_ref() {
        return Some(fixed.clone());
    }
    if let (Some(push_url), Some(upstream_url)) = (
        preliminary.push_remote_url.as_deref(),
        preliminary.upstream_remote_url.as_deref(),
    ) && let Some(push_repo) = resolve_url(push_url.to_string()).await
        && let Some(upstream_repo) = resolve_url(upstream_url.to_string()).await
        && upstream_repo.host.eq_ignore_ascii_case(&push_repo.host)
        && matches!(
            push_repo.forge_kind,
            PullRequestForgeKind::GitHub
                | PullRequestForgeKind::GitHubEnterprise
                | PullRequestForgeKind::GitLab
                | PullRequestForgeKind::Unknown
        )
    {
        return Some("upstream".to_string());
    }
    preliminary.push_remote.clone()
}

/// Reads Pamu branch metadata (`pamu-merge-base` and `pamu-pr-ref`) for the checked-out branch.
fn read_branch_pamu_metadata(
    cli: &GitCli,
    repo_root: &Path,
    branch: Option<&str>,
    available_remotes: &[String],
) -> (Option<String>, Option<CheckedOutPullRequestRef>) {
    let Some(branch) = branch else {
        return (None, None);
    };
    let merge_base =
        read_optional_git_config(cli, repo_root, &format!("branch.{branch}.pamu-merge-base"))
            .map(|raw| normalize_base_branch_name(&raw, available_remotes))
            .filter(|value| !value.is_empty());
    let checked_out_pr =
        read_optional_git_config(cli, repo_root, &format!("branch.{branch}.pamu-pr-ref"))
            .and_then(|raw| CheckedOutPullRequestRef::parse_git_config_value(&raw));
    (merge_base, checked_out_pr)
}

/// Finishes pure-local PR Git context assembly once `pr_target_remote` has been resolved.
pub(crate) fn finish_local_pr_git_context(
    cli: &GitCli,
    preliminary: LocalPrGitPreliminary,
    pr_target_remote: Option<String>,
) -> LocalPrGitContext {
    let LocalPrGitPreliminary {
        repo_root,
        parsed,
        available_remotes,
        remote_urls,
        push_remote,
        push_remote_url,
        ..
    } = preliminary;
    let repo_root = repo_root.as_path();
    let pr_target_remote_url = pr_target_remote.as_deref().and_then(|target| {
        remote_urls
            .iter()
            .find(|(name, _)| name == target)
            .map(|(_, url)| url.clone())
    });
    let target_or_primary = pr_target_remote.as_deref().or(push_remote.as_deref());
    let default_branch = read_default_branch(cli, repo_root, target_or_primary);
    let (pamu_merge_base, checked_out_pr) = read_branch_pamu_metadata(
        cli,
        repo_root,
        parsed.branch_name.as_deref(),
        &available_remotes,
    );

    let (branch_pushed, ahead_count, behind_count, pushed_remote_branch) =
        match (parsed.branch_name.as_deref(), push_remote.as_deref()) {
            (Some(branch), Some(remote)) if !parsed.detached_head => compute_pr_branch_push_state(
                cli,
                repo_root,
                PrPushStateInputs {
                    branch,
                    remote,
                    parsed: &parsed,
                    default_branch: default_branch.as_deref(),
                    pamu_merge_base: pamu_merge_base.as_deref(),
                    remotes: &available_remotes,
                },
            ),
            _ => (false, 0, 0, None),
        };

    let allow_same = pr_target_remote.as_deref() != push_remote.as_deref();
    let branch_ref = parsed.branch_name.as_deref();
    let base_ref = resolve_pr_base_ref(
        cli,
        repo_root,
        target_or_primary,
        pamu_merge_base.as_deref(),
        branch_ref,
        allow_same,
    )
    .or_else(|| {
        resolve_pr_base_ref(
            cli,
            repo_root,
            target_or_primary,
            default_branch.as_deref(),
            branch_ref,
            allow_same,
        )
    });
    let commits_since_base = if parsed.head_oid.is_some() && !parsed.detached_head {
        read_outgoing_commits(
            cli,
            repo_root,
            base_ref.as_deref(),
            1,
            PR_SUGGESTION_MAX_COMMITS,
        )
        .0
    } else {
        Vec::new()
    };

    LocalPrGitContext {
        current_branch: parsed.branch_name,
        detached_head: parsed.detached_head,
        available_remotes,
        remote_urls,
        push_remote,
        push_remote_url,
        pr_target_remote,
        pr_target_remote_url,
        pushed_remote_branch,
        default_branch,
        pamu_merge_base,
        checked_out_pr,
        branch_pushed,
        ahead_count,
        behind_count,
        commits_since_base,
    }
}

/// Collects local PR Git metadata while resolving SSH host aliases asynchronously outside blocking I/O.
pub(crate) async fn collect_local_pr_git_context_async(
    cli: Arc<GitCli>,
    execution_path: PathBuf,
    target_remote_override: Option<String>,
) -> Result<Result<LocalPrGitContext, GitUnavailableReason>, RuntimeError> {
    let cli_prepare = Arc::clone(&cli);
    let preliminary = run_git_blocking("git pr context task failed", move || {
        let repo = match cli_prepare.resolve_repository(&execution_path) {
            Ok(repo) => repo,
            Err(reason) => return Ok(Err(reason)),
        };
        Ok(Ok(prepare_local_pr_git_context(
            &cli_prepare,
            repo.repo_root,
            target_remote_override.as_deref(),
        )?))
    })
    .await?;
    let preliminary = match preliminary {
        Ok(prep) => prep,
        Err(reason) => return Ok(Err(reason)),
    };
    let pr_target_remote = resolve_pr_target_remote_with(&preliminary, |url| async move {
        parse_remote_repository_async(&url).await
    })
    .await;
    let context = run_git_blocking("git pr context finalize task failed", move || {
        Ok(finish_local_pr_git_context(
            &cli,
            preliminary,
            pr_target_remote,
        ))
    })
    .await?;
    Ok(Ok(context))
}

/// Evaluates whether the current branch has been pushed to its remote, ahead/behind counts,
/// and the remote branch name (`pushed_remote_branch`), supporting renamed non-default upstreams.
fn compute_pr_branch_push_state(
    cli: &GitCli,
    repo_root: &Path,
    inputs: PrPushStateInputs<'_>,
) -> (bool, u32, u32, Option<String>) {
    if inputs.parsed.head_oid.is_none() {
        return (false, 0, 0, None);
    }
    let configured_branch_remote =
        read_optional_git_config(cli, repo_root, &format!("branch.{}.remote", inputs.branch));
    if configured_branch_remote.as_deref() != Some(".")
        && let Some(up_ref) = inputs.parsed.upstream_branch.as_deref()
        && let Some((up_remote, up_branch)) = split_upstream_ref(up_ref, inputs.remotes)
        && up_remote == inputs.remote
    {
        let is_own_alias = is_alias_of_upstream_head(inputs.branch, &up_branch, up_ref);
        let is_renamed_non_default = is_renamed_non_default_upstream(
            &up_branch,
            inputs.default_branch,
            inputs.pamu_merge_base,
        );
        if is_own_alias || is_renamed_non_default {
            return (
                true,
                inputs.parsed.ahead_count,
                inputs.parsed.behind_count,
                Some(up_branch),
            );
        }
    }

    let target_remote_ref = format!("refs/remotes/{}/{}", inputs.remote, inputs.branch);
    if git_ref_exists(cli, repo_root, &target_remote_ref) {
        let ahead = count_commits_range(cli, repo_root, &target_remote_ref, "HEAD").unwrap_or(0);
        let behind = count_commits_range(cli, repo_root, "HEAD", &target_remote_ref).unwrap_or(0);
        return (true, ahead, behind, Some(inputs.branch.to_string()));
    }

    let base_ref = resolve_pr_base_ref(
        cli,
        repo_root,
        Some(inputs.remote),
        inputs.pamu_merge_base,
        Some(inputs.branch),
        false,
    )
    .or_else(|| {
        resolve_pr_base_ref(
            cli,
            repo_root,
            Some(inputs.remote),
            inputs.default_branch,
            Some(inputs.branch),
            false,
        )
    });
    let ahead = match base_ref.as_deref() {
        Some(base) => count_commits_range(cli, repo_root, base, "HEAD").unwrap_or(0),
        None => count_commits_on_head(cli, repo_root).unwrap_or(0),
    };
    (false, ahead, 0, None)
}

/// Resolves an existing local or remote-tracking Git ref corresponding to `base_branch` for PR log comparison.
fn resolve_pr_base_ref(
    cli: &GitCli,
    repo_root: &Path,
    primary_remote: Option<&str>,
    base_branch: Option<&str>,
    current_branch: Option<&str>,
    allow_same_branch_name: bool,
) -> Option<String> {
    let base = base_branch?.trim();
    if base.is_empty() {
        return None;
    }
    let same_branch = current_branch == Some(base);
    if same_branch && !allow_same_branch_name {
        return None;
    }
    if let Some(remote) = primary_remote {
        let remote_ref = format!("refs/remotes/{remote}/{base}");
        if git_ref_exists(cli, repo_root, &remote_ref) {
            return Some(remote_ref);
        }
    }
    // For cross-repo forks with matching branch names (e.g. `fork:main -> upstream:main`),
    // never fall back to local `refs/heads/<base>` which would diff `HEAD..HEAD`.
    if same_branch {
        return None;
    }
    let local_ref = format!("refs/heads/{base}");
    if git_ref_exists(cli, repo_root, &local_ref) {
        return Some(local_ref);
    }
    git_ref_exists(cli, repo_root, base).then(|| base.to_string())
}

/// Normalizes a stored `pamu-merge-base` ref (`origin/main`, `refs/heads/main`, `refs/remotes/origin/main`)
/// into a plain remote branch name (`main`).
pub(crate) fn normalize_base_branch_name(raw: &str, remotes: &[String]) -> String {
    let trimmed = raw.trim();
    if let Some(local) = trimmed.strip_prefix("refs/heads/") {
        return local.to_string();
    }
    if let Some(remote_tail) = trimmed.strip_prefix("refs/remotes/") {
        if let Some((_, branch)) = split_upstream_ref(remote_tail, remotes) {
            return branch;
        }
        if let Some((_, branch)) = remote_tail.split_once('/') {
            return branch.to_string();
        }
    }
    if let Some((_, branch)) = split_upstream_ref(trimmed, remotes) {
        return branch;
    }
    trimmed.to_string()
}
