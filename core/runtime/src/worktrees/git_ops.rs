//! Git CLI operations for managed worktrees: source repository inspection, `worktree list --porcelain -z`
//! parsing, ref namespace collision-safe branch naming, `-c status.showUntrackedFiles=normal` dirty
//! probing, submodule detection, `pamu-merge-base` config management, and metadata pruning.

use std::{
    collections::{HashMap, HashSet},
    path::{Path, PathBuf},
};

use tokio_util::sync::CancellationToken;
use uuid::Uuid;

use crate::{
    RuntimeError,
    error::{GitError, WorktreeError},
    git::cli::{DEFAULT_GIT_METADATA_MAX_BYTES, GitCli, GitRunOptions, map_git_command_error},
    workspace::{GitHeadState, normalize_identity_key, read_git_head_state},
};

use super::types::{WorktreeDirtySummary, WorktreeStartHead, WorktreeStartRefsResult};

/// Maximum random 8-hex branch candidate retries before giving up on collision avoidance.
const MAX_BRANCH_CANDIDATE_ATTEMPTS: usize = 64;

/// Resolved source Git repository metadata for a registered local workspace.
/// Works uniformly across standard repos, bare-repo linked worktrees, and submodule checkouts.
#[derive(Clone, Debug)]
pub(crate) struct SourceRepo {
    pub checkout_root: PathBuf,
    pub git_dir: PathBuf,
    pub git_common_dir: PathBuf,
    pub git_common_dir_key: String,
    pub relative_subdir: Option<PathBuf>,
    pub repo_name: String,
}

/// One parsed entry from `git worktree list --porcelain -z`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct PorcelainWorktree {
    pub path: PathBuf,
    pub head_oid: Option<String>,
    pub branch: Option<String>,
    pub bare: bool,
    pub detached: bool,
    pub locked: bool,
    pub lock_reason: Option<String>,
    pub prunable: bool,
    pub prunable_reason: Option<String>,
}

/// Resolves the enclosing Git repository for `workspace_path` using `(checkout_root, git_dir,
/// git_common_dir)` without assuming `<root>/.git` layout, supporting bare-repo linked worktrees
/// and submodule workspaces alongside standard repositories.
pub(crate) fn resolve_source_repo(
    cli: &GitCli,
    workspace_path: &Path,
) -> Result<SourceRepo, RuntimeError> {
    let resolved = cli.resolve_repository(workspace_path).map_err(|reason| {
        use crate::git::GitUnavailableReason;
        match reason {
            GitUnavailableReason::GitUnavailable => RuntimeError::Git(GitError::Unavailable),
            GitUnavailableReason::WorkspaceUnavailable => {
                RuntimeError::Core(crate::error::RuntimeCoreError::WorkspaceNotFound)
            }
            GitUnavailableReason::NotRepository => RuntimeError::Git(GitError::NotRepository),
        }
    })?;

    let relative_subdir = resolved
        .workspace_path
        .strip_prefix(&resolved.repo_root)
        .ok()
        .filter(|rel| !rel.as_os_str().is_empty())
        .map(Path::to_path_buf);
    let repo_name = derive_repo_dir_name(&resolved.repo_root, &resolved.git_common_dir);
    let git_common_dir_key =
        normalize_identity_key(&resolved.git_common_dir.to_string_lossy().replace('\\', "/"));

    Ok(SourceRepo {
        checkout_root: resolved.repo_root,
        git_dir: resolved.git_dir,
        git_common_dir: resolved.git_common_dir,
        git_common_dir_key,
        relative_subdir,
        repo_name,
    })
}

/// Derives a sanitized repository folder name from standard `.git`, bare `*.git`, or checkout root paths.
pub(super) fn derive_repo_dir_name(checkout_root: &Path, git_common_dir: &Path) -> String {
    let common_name = git_common_dir.file_name().and_then(|name| name.to_str());
    let candidate = if let Some(name) = common_name
        && name.eq_ignore_ascii_case(".git")
    {
        git_common_dir
            .parent()
            .and_then(|parent| parent.file_name())
            .and_then(|name| name.to_str())
    } else if let Some(name) = common_name
        && name.len() > 4
        && name.as_bytes()[name.len() - 4..].eq_ignore_ascii_case(b".git")
    {
        Some(&name[..name.len() - 4])
    } else {
        None
    };
    let raw = candidate
        .or_else(|| checkout_root.file_name().and_then(|name| name.to_str()))
        .unwrap_or("");
    sanitize_repo_dir_name(Path::new(raw))
}

/// Derives a safe single-segment repository directory name from `source_root` for `<8-hex>/<repoName>`.
pub(crate) fn sanitize_repo_dir_name(source_root: &Path) -> String {
    let raw = source_root
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or("");
    crate::support::sanitize_file_name(raw, "repo")
}

/// Runs `git worktree list --porcelain -z` against `source_root` and parses every registered entry.
pub(crate) fn list_porcelain_worktrees(
    cli: &GitCli,
    source_root: &Path,
) -> Result<Vec<PorcelainWorktree>, RuntimeError> {
    let output = cli.run(
        source_root,
        &["worktree", "list", "--porcelain", "-z"],
        &[],
        DEFAULT_GIT_METADATA_MAX_BYTES,
        None,
    )?;
    if !output.succeeded() {
        return Err(map_git_command_error("git worktree list", &output));
    }
    Ok(parse_worktree_list_porcelain_z(&output.stdout))
}

/// Parses NUL-delimited `git worktree list --porcelain -z` bytes into structured `PorcelainWorktree` records.
pub(crate) fn parse_worktree_list_porcelain_z(raw: &[u8]) -> Vec<PorcelainWorktree> {
    let mut records = Vec::new();
    let mut current: Option<PorcelainWorktree> = None;

    for token_bytes in raw.split(|&byte| byte == 0) {
        if token_bytes.is_empty() {
            if let Some(entry) = current.take() {
                records.push(entry);
            }
            continue;
        }
        let field = String::from_utf8_lossy(token_bytes);
        let (key, value) = match field.split_once(' ') {
            Some((k, v)) => (k, v),
            None => (field.as_ref(), ""),
        };
        if key == "worktree" {
            if let Some(entry) = current.take() {
                records.push(entry);
            }
            current = Some(PorcelainWorktree {
                path: PathBuf::from(value),
                head_oid: None,
                branch: None,
                bare: false,
                detached: false,
                locked: false,
                lock_reason: None,
                prunable: false,
                prunable_reason: None,
            });
            continue;
        }
        let Some(entry) = current.as_mut() else {
            continue;
        };
        match key {
            "HEAD" if !value.is_empty() => entry.head_oid = Some(value.to_string()),
            "branch" if !value.is_empty() => {
                entry.branch = Some(
                    value
                        .strip_prefix("refs/heads/")
                        .unwrap_or(value)
                        .to_string(),
                );
            }
            "bare" => entry.bare = true,
            "detached" => entry.detached = true,
            "locked" => {
                entry.locked = true;
                let trimmed = value.trim();
                if !trimmed.is_empty() {
                    entry.lock_reason = Some(trimmed.to_string());
                }
            }
            "prunable" => {
                entry.prunable = true;
                let trimmed = value.trim();
                if !trimmed.is_empty() {
                    entry.prunable_reason = Some(trimmed.to_string());
                }
            }
            _ => {}
        }
    }
    if let Some(entry) = current {
        records.push(entry);
    }
    records
}

/// Lists local branches, remote-tracking branches (excluding `*/HEAD`), and current `HEAD`
/// without performing any network `git fetch`.
pub(crate) fn list_start_refs(
    cli: &GitCli,
    workspace_id: Uuid,
    source: &SourceRepo,
) -> Result<WorktreeStartRefsResult, RuntimeError> {
    let head_out = cli.run(
        &source.checkout_root,
        &["rev-parse", "--verify", "--quiet", "HEAD"],
        &[],
        DEFAULT_GIT_METADATA_MAX_BYTES,
        None,
    )?;
    let head = if head_out.succeeded() {
        let oid = head_out.stdout_lossy().trim().to_string();
        if oid.is_empty() {
            None
        } else {
            let short_oid = oid.chars().take(7).collect();
            let branch = match read_git_head_state(&source.git_dir) {
                GitHeadState::Branch(name) => Some(name),
                _ => {
                    let sym = cli.run(
                        &source.checkout_root,
                        &["symbolic-ref", "--quiet", "--short", "HEAD"],
                        &[],
                        DEFAULT_GIT_METADATA_MAX_BYTES,
                        None,
                    )?;
                    sym.succeeded()
                        .then(|| sym.stdout_lossy().trim().to_string())
                        .filter(|v| !v.is_empty())
                }
            };
            Some(WorktreeStartHead {
                oid,
                short_oid,
                branch,
            })
        }
    } else {
        None
    };

    let refs_out = cli.run(
        &source.checkout_root,
        &[
            "for-each-ref",
            "--sort=-committerdate",
            "--format=%(refname)",
            "refs/heads",
            "refs/remotes",
        ],
        &[],
        DEFAULT_GIT_METADATA_MAX_BYTES,
        None,
    )?;
    let mut local_branches = Vec::new();
    let mut remote_branches = Vec::new();
    if refs_out.succeeded() {
        for line in refs_out.stdout_lossy().lines() {
            let trimmed = line.trim();
            if let Some(name) = trimmed.strip_prefix("refs/heads/") {
                local_branches.push(name.to_string());
            } else if let Some(name) = trimmed.strip_prefix("refs/remotes/")
                && !name.ends_with("/HEAD")
            {
                remote_branches.push(name.to_string());
            }
        }
    }

    Ok(WorktreeStartRefsResult {
        workspace_id,
        is_git_repo: true,
        head,
        local_branches,
        remote_branches,
    })
}

/// Resolves `start_ref` (or `HEAD`) into `(commit_oid, merge_base_ref)` without running `git fetch`
/// or switching branches, and validates monorepo subdirectory existence in the resolved tree.
pub(crate) fn resolve_start_commit_and_merge_base(
    cli: &GitCli,
    source: &SourceRepo,
    start_ref: Option<&str>,
) -> Result<(String, String), RuntimeError> {
    let explicit = start_ref.map(str::trim).filter(|value| !value.is_empty());
    let target_ref = explicit.unwrap_or("HEAD");
    let commit_spec = format!("{target_ref}^{{commit}}");
    let resolved = cli.run(
        &source.checkout_root,
        &[
            "rev-parse",
            "--verify",
            "--quiet",
            "--end-of-options",
            &commit_spec,
        ],
        &[],
        DEFAULT_GIT_METADATA_MAX_BYTES,
        None,
    )?;
    let commit_oid = resolved.stdout_lossy().trim().to_string();
    if !resolved.succeeded() || commit_oid.is_empty() {
        return Err(RuntimeError::Worktree(WorktreeError::InvalidStartRef));
    }

    if let Some(subdir) = source.relative_subdir.as_deref() {
        verify_monorepo_subdir_in_commit(cli, &source.checkout_root, &commit_oid, subdir)?;
    }

    let merge_base = if let Some(explicit_ref) = explicit {
        explicit_ref.to_string()
    } else {
        let sym = cli.run(
            &source.checkout_root,
            &["symbolic-ref", "--quiet", "--short", "HEAD"],
            &[],
            DEFAULT_GIT_METADATA_MAX_BYTES,
            None,
        )?;
        sym.succeeded()
            .then(|| sym.stdout_lossy().trim().to_string())
            .filter(|name| !name.is_empty())
            .unwrap_or_else(|| commit_oid.clone())
    };

    Ok((commit_oid, merge_base))
}

/// Verifies that a monorepo workspace's relative subdirectory exists as a tree in `commit_oid`.
pub(crate) fn verify_monorepo_subdir_in_commit(
    cli: &GitCli,
    checkout_root: &Path,
    commit_oid: &str,
    relative_subdir: &Path,
) -> Result<(), RuntimeError> {
    let posix = relative_subdir
        .to_string_lossy()
        .replace('\\', "/")
        .trim_matches('/')
        .to_string();
    if posix.is_empty() {
        return Ok(());
    }
    let tree_spec = format!("{commit_oid}:{posix}");
    let out = cli.run(
        checkout_root,
        &["cat-file", "-t", &tree_spec],
        &[],
        DEFAULT_GIT_METADATA_MAX_BYTES,
        None,
    )?;
    if !out.succeeded() || out.stdout_lossy().trim() != "tree" {
        return Err(RuntimeError::Worktree(WorktreeError::StartRefMissingSubdir));
    }
    Ok(())
}

/// Lists all local branch short names under `refs/heads`.
pub(crate) fn list_local_branch_names(
    cli: &GitCli,
    source_root: &Path,
) -> Result<Vec<String>, RuntimeError> {
    let out = cli.run(
        source_root,
        &["for-each-ref", "--format=%(refname:short)", "refs/heads"],
        &[],
        DEFAULT_GIT_METADATA_MAX_BYTES,
        None,
    )?;
    if !out.succeeded() {
        return Err(map_git_command_error("git for-each-ref", &out));
    }
    Ok(out
        .stdout_lossy()
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .map(str::to_string)
        .collect())
}

/// Validates a custom branch name or allocates a collision-free `pamu/<8-hex>` (flattening to
/// `pamu-<8-hex>` when a parent ref such as `refs/heads/pamu` blocks the namespace).
pub(crate) fn choose_worktree_branch_name(
    cli: &GitCli,
    source_root: &Path,
    custom_branch: Option<&str>,
) -> Result<String, RuntimeError> {
    let trimmed_custom = match custom_branch {
        Some(raw) => {
            let trimmed = raw.trim();
            if trimmed.is_empty() {
                return Err(RuntimeError::Worktree(WorktreeError::InvalidBranchName));
            }
            let check = cli.run(
                source_root,
                &["check-ref-format", "--branch", trimmed],
                &[],
                DEFAULT_GIT_METADATA_MAX_BYTES,
                None,
            )?;
            if !check.succeeded() {
                return Err(RuntimeError::Worktree(WorktreeError::InvalidBranchName));
            }
            Some(trimmed)
        }
        None => None,
    };

    let existing = list_local_branch_names(cli, source_root)?;
    let hex_stream = (0..MAX_BRANCH_CANDIDATE_ATTEMPTS).map(|_| random_8_hex());
    resolve_branch_name_against_existing(&existing, trimmed_custom, hex_stream)
}

/// Controls how a caller-requested branch name behaves when colliding with an existing ref.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum BranchCollisionPolicy<'a> {
    StrictCustom(Option<&'a str>),
    PreferOrFallback(Option<&'a str>),
}

/// Shared ref-namespace collision resolver enforcing case-insensitive parent/child ref rules.
pub(crate) fn allocate_collision_free_branch_name(
    existing_branches: &[String],
    policy: BranchCollisionPolicy<'_>,
    fallback_prefix: &str,
    hex_candidates: impl IntoIterator<Item = String>,
) -> Result<(String, bool), RuntimeError> {
    // Reserve lowercase variants so loose refs never collide on case-insensitive filesystems.
    let branches: HashSet<String> = existing_branches.iter().map(|n| n.to_lowercase()).collect();
    let mut blocked = branches.clone();
    for branch in &branches {
        let segs: Vec<&str> = branch.split('/').collect();
        for idx in 1..segs.len() {
            blocked.insert(segs[..idx].join("/"));
        }
    }
    let collides = |name: &str| {
        let lower = name.to_lowercase();
        let segs: Vec<&str> = lower.split('/').collect();
        blocked.contains(&lower) || (1..segs.len()).any(|i| branches.contains(&segs[..i].join("/")))
    };

    match policy {
        BranchCollisionPolicy::StrictCustom(Some(custom)) if collides(custom) => {
            return Err(RuntimeError::Worktree(WorktreeError::BranchAlreadyExists));
        }
        BranchCollisionPolicy::StrictCustom(Some(custom)) => {
            return Ok((custom.to_string(), false));
        }
        BranchCollisionPolicy::PreferOrFallback(Some(head)) => {
            let trimmed = head.trim();
            if !trimmed.is_empty() && !collides(trimmed) {
                return Ok((trimmed.to_string(), false));
            }
        }
        _ => {}
    }

    let sep = if branches.contains("pamu") { '-' } else { '/' };
    for suffix in hex_candidates {
        let candidate = format!("pamu{sep}{fallback_prefix}{suffix}");
        if !collides(&candidate) {
            return Ok((candidate, true));
        }
    }
    Err(RuntimeError::Worktree(WorktreeError::BranchAlreadyExists))
}

/// Pure ref-namespace collision resolver enforcing case-insensitive parent/child ref rules.
pub(crate) fn resolve_branch_name_against_existing(
    existing_branches: &[String],
    custom_branch: Option<&str>,
    hex_candidates: impl IntoIterator<Item = String>,
) -> Result<String, RuntimeError> {
    allocate_collision_free_branch_name(
        existing_branches,
        BranchCollisionPolicy::StrictCustom(custom_branch),
        "",
        hex_candidates,
    )
    .map(|(branch, _)| branch)
}

/// Generates an 8-character lowercase hexadecimal identifier using OS randomness via UUID v4.
pub(crate) fn random_8_hex() -> String {
    let bytes = *Uuid::new_v4().as_bytes();
    format!(
        "{:02x}{:02x}{:02x}{:02x}",
        bytes[0], bytes[1], bytes[2], bytes[3]
    )
}

/// Probes staged, unstaged, and untracked changes inside `worktree_root`, forcing
/// `-c status.showUntrackedFiles=normal` so user Git config can never hide untracked files.
pub(crate) fn probe_dirty_status(
    cli: &GitCli,
    worktree_root: &Path,
) -> Result<WorktreeDirtySummary, RuntimeError> {
    probe_dirty_status_cancellable(cli, worktree_root, None)
}

/// Probes staged, unstaged, and untracked changes inside `worktree_root`, honoring optional cancellation.
pub(crate) fn probe_dirty_status_cancellable(
    cli: &GitCli,
    worktree_root: &Path,
    cancel: Option<&CancellationToken>,
) -> Result<WorktreeDirtySummary, RuntimeError> {
    let dot_git = worktree_root.join(".git");
    let git_dir_str = dot_git.to_string_lossy().into_owned();
    let work_tree_str = worktree_root.to_string_lossy().into_owned();
    let extra_env = [
        ("GIT_DIR", git_dir_str.as_str()),
        ("GIT_WORK_TREE", work_tree_str.as_str()),
    ];
    let output = cli.run_with_options_cancellable(
        GitRunOptions {
            cwd: worktree_root,
            args: &[
                "-c",
                "status.showUntrackedFiles=normal",
                "status",
                "--porcelain=v1",
                "-z",
                "--ignore-submodules=none",
            ],
            stdin: None,
            extra_env: &extra_env,
            timeout: None,
            max_stdout_bytes: DEFAULT_GIT_METADATA_MAX_BYTES,
            truncate_prefix_bytes: None,
        },
        cancel,
    )?;
    if !output.succeeded() {
        return Err(map_git_command_error("git status", &output));
    }
    Ok(parse_porcelain_v1_z_dirty(&output.stdout))
}

/// Parses `git status --porcelain=v1 -z` bytes into staged, unstaged, untracked, and total dirty counts.
pub(crate) fn parse_porcelain_v1_z_dirty(raw: &[u8]) -> WorktreeDirtySummary {
    let mut staged_count = 0usize;
    let mut unstaged_count = 0usize;
    let mut untracked_count = 0usize;
    let mut total_count = 0usize;
    let mut tokens = raw.split(|&b| b == 0).peekable();

    while let Some(entry) = tokens.next() {
        if entry.len() < 3 || entry[2] != b' ' {
            continue;
        }
        let x = entry[0] as char;
        let y = entry[1] as char;
        // Rename/copy porcelain v1 -z records emit the original path as the following NUL token.
        if matches!(x, 'R' | 'C') || matches!(y, 'R' | 'C') {
            let _ = tokens.next();
        }
        if x == '!' && y == '!' {
            continue;
        }
        if x == '?' && y == '?' {
            untracked_count += 1;
            total_count += 1;
            continue;
        }
        let mut entry_dirty = false;
        if x != ' ' && x != '?' {
            staged_count += 1;
            entry_dirty = true;
        }
        if y != ' ' && y != '?' {
            unstaged_count += 1;
            entry_dirty = true;
        }
        if entry_dirty {
            total_count += 1;
        }
    }

    WorktreeDirtySummary {
        staged_count,
        unstaged_count,
        untracked_count,
        total_count,
        is_dirty: total_count > 0,
    }
}

pub(crate) use super::submodules::{
    detect_initialized_submodules, detect_initialized_submodules_strict,
};

/// Persists `branch.<branch_name>.pamu-merge-base` inside the shared repository Git config.
pub(crate) fn set_merge_base_config(
    cli: &GitCli,
    git_common_dir: &Path,
    branch_name: &str,
    merge_base: &str,
) -> Result<(), RuntimeError> {
    let git_dir_arg = format!("--git-dir={}", git_common_dir.to_string_lossy());
    let key = format!("branch.{branch_name}.pamu-merge-base");
    let out = cli.run(
        git_common_dir,
        &[&git_dir_arg, "config", &key, merge_base],
        &[],
        DEFAULT_GIT_METADATA_MAX_BYTES,
        None,
    )?;
    if !out.succeeded() {
        return Err(map_git_command_error("git config pamu-merge-base", &out));
    }
    Ok(())
}

/// Batch-reads all `branch.<name>.pamu-merge-base` entries for one repository in a single `git config` call.
pub(crate) fn list_merge_bases(cli: &GitCli, git_common_dir: &Path) -> HashMap<String, String> {
    let git_dir_arg = format!("--git-dir={}", git_common_dir.to_string_lossy());
    let Ok(out) = cli.run(
        git_common_dir,
        &[
            &git_dir_arg,
            "config",
            "--get-regexp",
            r"^branch\..*\.pamu-merge-base$",
        ],
        &[],
        DEFAULT_GIT_METADATA_MAX_BYTES,
        None,
    ) else {
        return HashMap::new();
    };
    if !out.succeeded() {
        return HashMap::new();
    }
    let mut map = HashMap::new();
    for line in out.stdout_lossy().lines() {
        let Some((key, value)) = line.split_once(' ') else {
            continue;
        };
        if let Some(rest) = key.strip_prefix("branch.")
            && let Some(branch) = rest.strip_suffix(".pamu-merge-base")
        {
            map.insert(branch.to_string(), value.trim().to_string());
        }
    }
    map
}

/// Unlocks a linked worktree via `git worktree unlock`, falling back to removing `<admin_dir>/locked`
/// directly when the working directory is already missing on disk and `git worktree unlock` rejects it.
pub(crate) fn unlock_worktree_best_effort(
    cli: &GitCli,
    git_common_dir: &Path,
    worktree_path: &Path,
) {
    let git_dir_arg = format!("--git-dir={}", git_common_dir.to_string_lossy());
    let path_str = worktree_path.to_string_lossy().into_owned();
    let unlocked = cli
        .run(
            git_common_dir,
            &[&git_dir_arg, "worktree", "unlock", "--", &path_str],
            &[],
            DEFAULT_GIT_METADATA_MAX_BYTES,
            None,
        )
        .is_ok_and(|out| out.succeeded());
    if !unlocked {
        remove_admin_lock_marker_for_path(git_common_dir, worktree_path);
    }
}

/// Removes `<git_common_dir>/worktrees/<admin>/locked` for the admin entry whose `gitdir` points to `worktree_path/.git`.
fn remove_admin_lock_marker_for_path(git_common_dir: &Path, worktree_path: &Path) {
    let worktrees_dir = git_common_dir.join("worktrees");
    let Ok(entries) = std::fs::read_dir(&worktrees_dir) else {
        return;
    };
    let wanted_wt_key = normalize_identity_key(&worktree_path.to_string_lossy());
    let wanted_dot_git_key = normalize_identity_key(&worktree_path.join(".git").to_string_lossy());

    for entry in entries.flatten() {
        let admin_dir = entry.path();
        if !admin_dir.is_dir() {
            continue;
        }
        let Ok(raw_gitdir) = std::fs::read_to_string(admin_dir.join("gitdir")) else {
            continue;
        };
        let trimmed = raw_gitdir.trim();
        if trimmed.is_empty() {
            continue;
        }
        let gitdir_key = normalize_identity_key(trimmed);
        let parent_key = Path::new(trimmed)
            .parent()
            .map(|parent| normalize_identity_key(&parent.to_string_lossy()));
        if gitdir_key == wanted_dot_git_key || parent_key.as_deref() == Some(wanted_wt_key.as_str())
        {
            let _ = std::fs::remove_file(admin_dir.join("locked"));
            break;
        }
    }
}

/// Runs `git worktree prune` against `git_common_dir` to drop stale `prunable` worktree metadata.
pub(crate) fn prune_worktrees(cli: &GitCli, git_common_dir: &Path) -> Result<(), RuntimeError> {
    let git_dir_arg = format!("--git-dir={}", git_common_dir.to_string_lossy());
    let out = cli.run(
        git_common_dir,
        &[&git_dir_arg, "worktree", "prune"],
        &[],
        DEFAULT_GIT_METADATA_MAX_BYTES,
        None,
    )?;
    if !out.succeeded() {
        return Err(map_git_command_error("git worktree prune", &out));
    }
    Ok(())
}

/// Deletes a freshly created temporary local branch during creation rollback ONLY if no remaining
/// worktree currently checks out that branch.
pub(crate) fn delete_branch_for_rollback_if_unused(
    cli: &GitCli,
    source_root: &Path,
    git_common_dir: &Path,
    branch_name: &str,
) {
    // Fail closed if worktree enumeration fails so a live branch is never force-deleted blindly.
    let Ok(entries) = list_porcelain_worktrees(cli, source_root) else {
        return;
    };
    if entries
        .iter()
        .any(|entry| entry.branch.as_deref() == Some(branch_name))
    {
        return;
    }
    let git_dir_arg = format!("--git-dir={}", git_common_dir.to_string_lossy());
    let _ = cli.run(
        git_common_dir,
        &[&git_dir_arg, "branch", "-D", "--", branch_name],
        &[],
        DEFAULT_GIT_METADATA_MAX_BYTES,
        None,
    );
}

/// Verifies whether `refs/heads/<branch_name>` currently exists as a local branch.
pub(crate) fn local_branch_exists(
    cli: &GitCli,
    git_common_dir: &Path,
    branch_name: &str,
) -> Result<bool, RuntimeError> {
    let git_dir_arg = format!("--git-dir={}", git_common_dir.to_string_lossy());
    let full_ref = format!("refs/heads/{branch_name}");
    let out = cli.run(
        git_common_dir,
        &[
            &git_dir_arg,
            "show-ref",
            "--verify",
            "--quiet",
            "--",
            &full_ref,
        ],
        &[],
        DEFAULT_GIT_METADATA_MAX_BYTES,
        None,
    )?;
    Ok(out.exit_code == Some(0))
}
