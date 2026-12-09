//! Pure-local Git remote metadata discovery for `GitStatusSummary`: lists configured remotes,
//! resolves the primary remote following Git push precedence, determines the default branch
//! from local refs (`refs/remotes/<primary>/HEAD` falling back to `main`/`master`), and estimates
//! `ahead_count` without any network I/O when no upstream tracking branch is configured.

use std::path::Path;

use super::{
    cli::GitCli,
    status::{ParsedPorcelainStatus, read_optional_git_config},
};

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
    parsed: &ParsedPorcelainStatus,
) -> LocalRemoteStatus {
    let remotes = read_local_remotes(cli, repo_root);
    let primary_remote =
        resolve_primary_remote(cli, repo_root, parsed.branch_name.as_deref(), &remotes);
    let default_branch = read_default_branch(cli, repo_root, primary_remote.as_deref());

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
    if remotes.is_empty() {
        return None;
    }
    if let Some(branch) = current_branch
        && let Some(push_remote) =
            read_optional_git_config(cli, repo_root, &format!("branch.{branch}.pushRemote"))
        && remotes.iter().any(|r| r == &push_remote)
    {
        return Some(push_remote);
    }
    if let Some(push_default) = read_optional_git_config(cli, repo_root, "remote.pushDefault")
        && remotes.iter().any(|r| r == &push_default)
    {
        return Some(push_default);
    }
    if let Some(branch) = current_branch
        && let Some(branch_remote) =
            read_optional_git_config(cli, repo_root, &format!("branch.{branch}.remote"))
        && remotes.iter().any(|r| r == &branch_remote)
    {
        return Some(branch_remote);
    }
    if remotes.iter().any(|r| r == "origin") {
        return Some("origin".to_string());
    }
    remotes.first().cloned()
}

/// Resolves the repository default branch locally from `refs/remotes/<primary>/HEAD`, falling back to `main` / `master`.
pub(crate) fn read_default_branch(
    cli: &GitCli,
    repo_root: &Path,
    primary_remote: Option<&str>,
) -> Option<String> {
    if let Some(remote) = primary_remote {
        let head_ref = format!("refs/remotes/{remote}/HEAD");
        if let Ok(output) = cli.run(
            repo_root,
            &["symbolic-ref", "--quiet", "--short", &head_ref],
            &[],
            64 * 1024,
            None,
        ) && output.succeeded()
        {
            let trimmed = output.stdout_lossy().trim().to_string();
            let prefix = format!("{remote}/");
            if let Some(branch) = trimmed.strip_prefix(&prefix)
                && !branch.is_empty()
            {
                return Some(branch.to_string());
            }
        }
        for candidate in ["main", "master"] {
            if git_ref_exists(
                cli,
                repo_root,
                &format!("refs/remotes/{remote}/{candidate}"),
            ) {
                return Some(candidate.to_string());
            }
        }
    }
    for candidate in ["main", "master"] {
        if git_ref_exists(cli, repo_root, &format!("refs/heads/{candidate}")) {
            return Some(candidate.to_string());
        }
    }
    None
}

/// Estimates unpushed local commits relative to `pamu-merge-base`, remote default branch, or local default branch
/// when the current branch does not yet have an upstream tracking reference.
fn compute_local_ahead_without_upstream(
    cli: &GitCli,
    repo_root: &Path,
    current_branch: Option<&str>,
    primary_remote: Option<&str>,
    default_branch: Option<&str>,
    head_oid: Option<&str>,
    remotes: &[String],
) -> u32 {
    if head_oid.is_none() {
        return 0;
    }
    if let Some(branch) = current_branch
        && let Some(merge_base_ref) =
            read_optional_git_config(cli, repo_root, &format!("branch.{branch}.pamu-merge-base"))
        && let Some(count) = count_commits_since_ref(cli, repo_root, &merge_base_ref)
    {
        return count;
    }
    if let (Some(remote), Some(def_branch)) = (primary_remote, default_branch) {
        let remote_ref = format!("refs/remotes/{remote}/{def_branch}");
        if let Some(count) = count_commits_since_ref(cli, repo_root, &remote_ref) {
            return count;
        }
    }
    if let Some(def_branch) = default_branch
        && current_branch != Some(def_branch)
    {
        let local_ref = format!("refs/heads/{def_branch}");
        if let Some(count) = count_commits_since_ref(cli, repo_root, &local_ref) {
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

/// Counts commits reachable from `HEAD` but not from `base_ref` (`<base_ref>..HEAD`).
fn count_commits_since_ref(cli: &GitCli, repo_root: &Path, base_ref: &str) -> Option<u32> {
    if !git_ref_exists(cli, repo_root, base_ref) {
        return None;
    }
    let range = format!("{base_ref}..HEAD");
    let output = cli
        .run(repo_root, &["rev-list", "--count", &range], &[], 4096, None)
        .ok()?;
    if !output.succeeded() {
        return None;
    }
    output.stdout_lossy().trim().parse::<u32>().ok()
}

/// Counts total commits reachable from `HEAD` when publishing an initial branch to an empty remote.
fn count_commits_on_head(cli: &GitCli, repo_root: &Path) -> Option<u32> {
    let output = cli
        .run(repo_root, &["rev-list", "--count", "HEAD"], &[], 4096, None)
        .ok()?;
    if !output.succeeded() {
        return None;
    }
    output.stdout_lossy().trim().parse::<u32>().ok()
}
