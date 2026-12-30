//! Git tree inspection, batched `git hash-object` blob verification, repo-relative path safety,
//! and per-file restore conflict classification (`safe` / `already_at_baseline` / `external_modified` / `unavailable`).

use std::{
    collections::{HashMap, HashSet},
    fs,
    path::{Component, Path},
    time::Duration,
};

use pamu_platform::{
    fs_atomic::has_symlink_or_reparse_ancestor, paths::is_symlink_or_name_surrogate,
};
use uuid::Uuid;

use crate::{RuntimeError, git::cli::GitCli, storage::StoredTurnCheckpoint};

use super::{
    diff_ops::resolve_checkpoint_ref,
    git_capture::{TimedGitSpec, run_git_timed},
    types::{
        CheckpointFileChangeKind, CheckpointRestoreFileClassification, CheckpointRestoreFileReason,
    },
    worktree_apply::{hash_symlink_target, hash_worktree_files_batch, read_tree_entries_for_paths},
};

pub(super) use super::scope_aggregate::{
    AggregatedFileSpec, aggregate_scope_file_specs, collect_full_turn_paths,
    load_complete_checkpoint_files,
};

/// Mode and blob OID for one path inside a Git checkpoint tree.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct TreeEntry {
    pub mode: String,
    pub blob_oid: String,
}

/// Output of `classify_scope_entries` carrying classified entries, missing-ref flag, and complete per-turn paths.
pub(super) struct ScopeClassificationResult {
    pub entries: Vec<PlannedRestoreEntry>,
    pub any_ref_missing: bool,
    pub turn_file_paths: HashMap<Uuid, Vec<String>>,
}

/// Fully classified file restore plan shared by `preview_checkpoint_restore` and TOCTOU restore checks.
#[derive(Clone, Debug)]
pub(super) struct PlannedRestoreEntry {
    pub path: String,
    pub old_path: Option<String>,
    pub old_path_before_commit: Option<String>,
    pub kind: CheckpointFileChangeKind,
    pub additions: u32,
    pub deletions: u32,
    pub is_binary: bool,
    pub source_turn_id: Uuid,
    pub target_before_commit: String,
    pub before_entry: Option<TreeEntry>,
    pub old_path_before_entry: Option<TreeEntry>,
    pub classification: CheckpointRestoreFileClassification,
    pub default_selected: bool,
    pub reason: Option<CheckpointRestoreFileReason>,
}

/// Shared read-only context for classifying individual aggregated restore entries.
struct ClassifyContext<'a> {
    cli: &'a GitCli,
    repo_root: &'a Path,
    missing_commits: &'a HashSet<String>,
    tree_cache: &'a HashMap<String, HashMap<String, TreeEntry>>,
    disk_hashes: &'a HashMap<String, String>,
    timeout: Duration,
}

/// Resolved `before` and `after` tree entries for a file path and its optional rename source path.
struct SpecTreeEntries<'a> {
    before: Option<&'a TreeEntry>,
    after: Option<&'a TreeEntry>,
    old_before: Option<&'a TreeEntry>,
    old_after: Option<&'a TreeEntry>,
}

/// Normalizes a workspace- or repo-relative path to clean forward-slash form without leading `./`.
pub(super) fn normalize_rel_path(raw: &str) -> String {
    let mut normalized = raw.trim().replace('\\', "/");
    while let Some(stripped) = normalized.strip_prefix("./") {
        normalized = stripped.to_string();
    }
    normalized.trim_end_matches('/').to_string()
}

/// Validates that `path` is a safe repo-relative path without traversal, drive prefixes, or `.git` access.
pub(super) fn is_safe_repo_relative_path(path: &str) -> bool {
    if path.is_empty() || path.starts_with('/') || path.contains('\0') {
        return false;
    }
    let mut has_normal = false;
    for component in Path::new(path).components() {
        match component {
            Component::Normal(seg) => {
                if seg
                    .to_str()
                    .is_none_or(crate::workspace_files::validate::is_git_metadata_name)
                {
                    return false;
                }
                has_normal = true;
            }
            Component::CurDir
            | Component::ParentDir
            | Component::RootDir
            | Component::Prefix(_) => {
                return false;
            }
        }
    }
    has_normal
}

/// Aggregates affected files across `checkpoints`, loads tree blobs and live disk hashes in batches,
/// and classifies every path into `safe` / `external_modified` / `unavailable`.
pub(super) fn classify_scope_entries(
    cli: &GitCli,
    repo_root: &Path,
    checkpoints: &[StoredTurnCheckpoint],
    timeout: Duration,
) -> Result<ScopeClassificationResult, RuntimeError> {
    let missing_commits = collect_missing_commits(cli, repo_root, checkpoints, timeout)?;
    let aggregated = aggregate_scope_file_specs(cli, repo_root, checkpoints)?;
    let specs = aggregated.specs;
    let turn_file_paths = aggregated.turn_file_paths;
    let any_ref_missing = !missing_commits.is_empty()
        || checkpoints
            .first()
            .is_none_or(|c| c.before_commit.is_none() || c.after_commit.is_none());
    if specs.is_empty() {
        return Ok(ScopeClassificationResult {
            entries: Vec::new(),
            any_ref_missing,
            turn_file_paths,
        });
    }

    let tree_cache = load_needed_trees(cli, repo_root, &specs, &missing_commits, timeout)?;
    let disk_hashes = batch_hash_candidate_files(cli, repo_root, &specs, timeout)?;
    let ctx = ClassifyContext {
        cli,
        repo_root,
        missing_commits: &missing_commits,
        tree_cache: &tree_cache,
        disk_hashes: &disk_hashes,
        timeout,
    };

    let entries = specs
        .into_iter()
        .map(|spec| classify_single_spec(&ctx, spec))
        .collect();
    Ok(ScopeClassificationResult {
        entries,
        any_ref_missing,
        turn_file_paths,
    })
}

/// Collects every referenced checkpoint commit OID whose object or `before` ref is missing from Git.
pub(super) fn collect_missing_commits(
    cli: &GitCli,
    repo_root: &Path,
    checkpoints: &[StoredTurnCheckpoint],
    timeout: Duration,
) -> Result<HashSet<String>, RuntimeError> {
    let mut missing = HashSet::new();
    let mut valid = HashSet::new();
    for cp in checkpoints {
        for commit in [cp.before_commit.as_deref(), cp.after_commit.as_deref()]
            .into_iter()
            .flatten()
        {
            if valid.contains(commit) || missing.contains(commit) {
                continue;
            }
            if verify_commit_present(cli, repo_root, commit, timeout) {
                valid.insert(commit.to_string());
            } else {
                missing.insert(commit.to_string());
            }
        }
        if let Some(ref b_ref) = cp.before_ref
            && resolve_checkpoint_ref(cli, repo_root, b_ref)?.is_none()
            && let Some(ref b_commit) = cp.before_commit
        {
            missing.insert(b_commit.clone());
        }
    }
    Ok(missing)
}

/// Loads `git ls-tree -r -z` entries for every referenced `(commit, path)` pair in batched calls.
fn load_needed_trees(
    cli: &GitCli,
    repo_root: &Path,
    specs: &[AggregatedFileSpec],
    missing_commits: &HashSet<String>,
    timeout: Duration,
) -> Result<HashMap<String, HashMap<String, TreeEntry>>, RuntimeError> {
    let mut paths_by_commit: HashMap<String, HashSet<String>> = HashMap::new();
    for spec in specs {
        for commit in [
            Some(spec.target_before_commit.as_str()),
            Some(spec.expected_after_commit.as_str()),
            spec.old_path_before_commit.as_deref(),
        ]
        .into_iter()
        .flatten()
        {
            if missing_commits.contains(commit) {
                continue;
            }
            let set = paths_by_commit.entry(commit.to_string()).or_default();
            if is_safe_repo_relative_path(&spec.path) {
                set.insert(spec.path.clone());
            }
            if let Some(ref old_p) = spec.old_path
                && is_safe_repo_relative_path(old_p)
            {
                set.insert(old_p.clone());
            }
        }
    }
    let mut result = HashMap::new();
    for (commit, path_set) in paths_by_commit {
        let paths: Vec<String> = path_set.into_iter().collect();
        let entries = read_tree_entries_for_paths(cli, repo_root, &commit, &paths, timeout)?;
        result.insert(commit, entries);
    }
    Ok(result)
}

/// Computes repo-filtered Git blob hashes for all existing regular files referenced in `specs`,
/// including rename source `old_path` entries when present on disk.
fn batch_hash_candidate_files(
    cli: &GitCli,
    repo_root: &Path,
    specs: &[AggregatedFileSpec],
    timeout: Duration,
) -> Result<HashMap<String, String>, RuntimeError> {
    let mut regular_paths = Vec::new();
    let mut seen = HashSet::new();
    for spec in specs {
        let candidate_paths = std::iter::once(spec.path.as_str()).chain(spec.old_path.as_deref());
        for rel_path in candidate_paths {
            if is_safe_repo_relative_path(rel_path) && seen.insert(rel_path.to_string()) {
                if let Some(parent) = Path::new(rel_path).parent()
                    && !parent.as_os_str().is_empty()
                    && has_symlink_or_reparse_ancestor(repo_root, parent)
                {
                    continue;
                }
                let abs = repo_root.join(rel_path);
                if let Ok(meta) = fs::symlink_metadata(&abs)
                    && !is_symlink_or_name_surrogate(&abs, &meta).unwrap_or(true)
                    && meta.is_file()
                {
                    regular_paths.push(rel_path.to_string());
                }
            }
        }
    }
    hash_worktree_files_batch(cli, repo_root, &regular_paths, timeout)
}

/// Classifies one aggregated file entry against ref presence, submodules, and live disk state.
fn classify_single_spec(
    ctx: &ClassifyContext<'_>,
    spec: AggregatedFileSpec,
) -> PlannedRestoreEntry {
    let lookup = |commit: &str, path: &str| {
        ctx.tree_cache
            .get(commit)
            .and_then(|t| t.get(path))
            .cloned()
    };
    let before_entry = lookup(&spec.target_before_commit, &spec.path);
    let after_entry = lookup(&spec.expected_after_commit, &spec.path);
    let old_before_commit = spec
        .old_path_before_commit
        .as_deref()
        .unwrap_or(&spec.target_before_commit);
    let old_path_before_entry = spec
        .old_path
        .as_deref()
        .and_then(|p| lookup(old_before_commit, p));
    let old_path_after_entry = spec
        .old_path
        .as_deref()
        .and_then(|p| lookup(&spec.expected_after_commit, p));

    let trees = SpecTreeEntries {
        before: before_entry.as_ref(),
        after: after_entry.as_ref(),
        old_before: old_path_before_entry.as_ref(),
        old_after: old_path_after_entry.as_ref(),
    };
    let (classification, reason) = compute_file_classification(ctx, &spec, &trees);
    PlannedRestoreEntry {
        path: spec.path,
        old_path: spec.old_path,
        old_path_before_commit: spec.old_path_before_commit,
        kind: spec.kind,
        additions: spec.additions,
        deletions: spec.deletions,
        is_binary: spec.is_binary,
        source_turn_id: spec.source_turn_id,
        target_before_commit: spec.target_before_commit,
        before_entry,
        old_path_before_entry,
        classification,
        default_selected: classification == CheckpointRestoreFileClassification::Safe,
        reason,
    }
}

/// Evaluates the exact `CheckpointRestoreFileClassification` and optional reason tag for one entry.
fn compute_file_classification(
    ctx: &ClassifyContext<'_>,
    spec: &AggregatedFileSpec,
    trees: &SpecTreeEntries<'_>,
) -> (
    CheckpointRestoreFileClassification,
    Option<CheckpointRestoreFileReason>,
) {
    if !is_safe_repo_relative_path(&spec.path)
        || spec
            .old_path
            .as_deref()
            .is_some_and(|p| !is_safe_repo_relative_path(p))
    {
        return (
            CheckpointRestoreFileClassification::Unavailable,
            Some(CheckpointRestoreFileReason::InvalidPath),
        );
    }
    if ctx.missing_commits.contains(&spec.target_before_commit)
        || ctx.missing_commits.contains(&spec.expected_after_commit)
        || spec
            .old_path_before_commit
            .as_deref()
            .is_some_and(|commit| ctx.missing_commits.contains(commit))
    {
        return (
            CheckpointRestoreFileClassification::Unavailable,
            Some(CheckpointRestoreFileReason::CheckpointRefMissing),
        );
    }
    let is_submodule = [trees.before, trees.after, trees.old_before, trees.old_after]
        .into_iter()
        .flatten()
        .any(|entry| entry.mode == "160000");
    if is_submodule {
        return (
            CheckpointRestoreFileClassification::Unavailable,
            Some(CheckpointRestoreFileReason::SubmoduleUnsupported),
        );
    }
    if disk_matches_tree_entry(ctx, &spec.path, trees.before)
        && spec
            .old_path
            .as_deref()
            .is_none_or(|old_p| disk_matches_tree_entry(ctx, old_p, trees.old_before))
    {
        return (CheckpointRestoreFileClassification::AlreadyAtBaseline, None);
    }
    let primary = inspect_disk_against_expected(ctx, &spec.path, trees.after);
    if primary.0 != CheckpointRestoreFileClassification::Safe {
        return primary;
    }
    if let Some(ref old_p) = spec.old_path {
        let secondary = inspect_disk_against_expected(ctx, old_p, trees.old_after);
        if secondary.0 != CheckpointRestoreFileClassification::Safe {
            return secondary;
        }
    }
    (CheckpointRestoreFileClassification::Safe, None)
}

/// Returns whether `rel_path`'s live disk state already matches `expected_before`.
fn disk_matches_tree_entry(
    ctx: &ClassifyContext<'_>,
    rel_path: &str,
    expected_before: Option<&TreeEntry>,
) -> bool {
    inspect_disk_against_expected(ctx, rel_path, expected_before).0
        == CheckpointRestoreFileClassification::Safe
}

/// Compares one path's live disk state against its expected `after_commit` tree entry.
fn inspect_disk_against_expected(
    ctx: &ClassifyContext<'_>,
    rel_path: &str,
    expected_after: Option<&TreeEntry>,
) -> (
    CheckpointRestoreFileClassification,
    Option<CheckpointRestoreFileReason>,
) {
    if let Some(parent) = Path::new(rel_path).parent()
        && !parent.as_os_str().is_empty()
        && has_symlink_or_reparse_ancestor(ctx.repo_root, parent)
    {
        return (
            CheckpointRestoreFileClassification::Unavailable,
            Some(CheckpointRestoreFileReason::TypeIncompatible),
        );
    }
    let abs_path = ctx.repo_root.join(rel_path);
    let meta = match fs::symlink_metadata(&abs_path) {
        Ok(meta) => Some(meta),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => None,
        Err(_) => {
            return (
                CheckpointRestoreFileClassification::Unavailable,
                Some(CheckpointRestoreFileReason::UnreadableDiskEntry),
            );
        }
    };

    let Some(expected) = expected_after else {
        return match meta {
            None => (CheckpointRestoreFileClassification::Safe, None),
            Some(m)
                if m.is_dir() && !is_symlink_or_name_surrogate(&abs_path, &m).unwrap_or(true) =>
            {
                (
                    CheckpointRestoreFileClassification::Unavailable,
                    Some(CheckpointRestoreFileReason::TypeIncompatible),
                )
            }
            Some(_) => (
                CheckpointRestoreFileClassification::ExternalModified,
                Some(CheckpointRestoreFileReason::RecreatedOnDisk),
            ),
        };
    };

    let Some(meta) = meta else {
        return (
            CheckpointRestoreFileClassification::ExternalModified,
            Some(CheckpointRestoreFileReason::DeletedOnDisk),
        );
    };

    if expected.mode == "120000" {
        let matches = meta.file_type().is_symlink()
            && hash_symlink_target(ctx.cli, ctx.repo_root, &abs_path, ctx.timeout)
                .is_some_and(|oid| oid == expected.blob_oid);
        return if matches {
            (CheckpointRestoreFileClassification::Safe, None)
        } else {
            (
                CheckpointRestoreFileClassification::ExternalModified,
                Some(CheckpointRestoreFileReason::ModifiedOnDisk),
            )
        };
    }

    if is_symlink_or_name_surrogate(&abs_path, &meta).unwrap_or(true) || meta.is_dir() {
        return (
            CheckpointRestoreFileClassification::Unavailable,
            Some(CheckpointRestoreFileReason::TypeIncompatible),
        );
    }

    if ctx.disk_hashes.get(rel_path).map(String::as_str) == Some(expected.blob_oid.as_str()) {
        (CheckpointRestoreFileClassification::Safe, None)
    } else {
        (
            CheckpointRestoreFileClassification::ExternalModified,
            Some(CheckpointRestoreFileReason::ModifiedOnDisk),
        )
    }
}

/// Reports whether `commit_oid` contains a tree entry at repo-relative `rel_path`.
pub(super) fn commit_contains_path(
    cli: &GitCli,
    cwd: &Path,
    commit_oid: &str,
    rel_path: &str,
    timeout: Duration,
) -> bool {
    let target = format!("{commit_oid}:{rel_path}");
    let spec = TimedGitSpec {
        cwd,
        stdin: None,
        extra_env: &[],
        timeout,
        max_stdout_bytes: 256,
        cancel: None,
    };
    run_git_timed(cli, &["cat-file", "-e", &target], spec).is_ok_and(|out| out.succeeded())
}

/// Verifies that `commit_oid` exists as a commit object in `repo_root`.
fn verify_commit_present(cli: &GitCli, cwd: &Path, commit_oid: &str, timeout: Duration) -> bool {
    let target = format!("{commit_oid}^{{commit}}");
    let spec = TimedGitSpec {
        cwd,
        stdin: None,
        extra_env: &[],
        timeout,
        max_stdout_bytes: 256,
        cancel: None,
    };
    run_git_timed(cli, &["cat-file", "-e", &target], spec).is_ok_and(|out| out.succeeded())
}
