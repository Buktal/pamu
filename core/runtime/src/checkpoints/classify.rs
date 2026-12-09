//! Git tree inspection, batched `git hash-object` blob verification, repo-relative path safety,
//! and per-file restore conflict classification (`safe` / `external_modified` / `unsaved_in_editor` / `unavailable`).

use std::{
    collections::{HashMap, HashSet},
    fs,
    path::{Component, Path},
    time::Duration,
};

use uuid::Uuid;

use crate::{RuntimeError, git::cli::GitCli, storage::StoredTurnCheckpoint};

use super::{
    attribution::{TurnChangesInput, compute_unbounded_turn_files},
    diff_ops::resolve_checkpoint_ref,
    git_exec::{CheckpointGitCall, CheckpointGitRunner},
    types::{
        CheckpointFileChangeKind, CheckpointFileSummary, CheckpointRestoreFileClassification,
        CheckpointRestoreFileReason,
    },
    worktree_apply::{
        hash_symlink_target, hash_worktree_files_batch, is_symlink_or_reparse_point,
        read_tree_entries_for_paths,
    },
};

/// Mode and blob OID for one path inside a Git checkpoint tree.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct TreeEntry {
    pub mode: String,
    pub blob_oid: String,
}

/// Aggregated per-file plan computed before classifying disk state.
#[derive(Clone, Debug)]
pub(super) struct AggregatedFileSpec {
    pub path: String,
    pub old_path: Option<String>,
    pub kind: CheckpointFileChangeKind,
    pub additions: u32,
    pub deletions: u32,
    pub is_binary: bool,
    pub source_turn_id: Uuid,
    pub target_before_commit: String,
    pub expected_after_commit: String,
}

/// Output of `aggregate_scope_file_specs` pairing deduplicated file specs with complete per-turn path sets.
pub(super) struct AggregatedScopeSpecs {
    pub specs: Vec<AggregatedFileSpec>,
    pub turn_file_paths: HashMap<Uuid, Vec<String>>,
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
    unsaved_set: &'a HashSet<String>,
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
    for component in Path::new(path).components() {
        match component {
            Component::Normal(seg) if seg.eq_ignore_ascii_case(".git") => return false,
            Component::Normal(_) | Component::CurDir => {}
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => return false,
        }
    }
    true
}

/// Aggregates affected files across `checkpoints`, loads tree blobs and live disk hashes in batches,
/// and classifies every path into `safe` / `external_modified` / `unsaved_in_editor` / `unavailable`.
pub(super) fn classify_scope_entries(
    cli: &GitCli,
    repo_root: &Path,
    execution_root: &Path,
    checkpoints: &[StoredTurnCheckpoint],
    unsaved_paths: &[String],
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
    let unsaved_set = build_normalized_unsaved_set(cli, execution_root, unsaved_paths);
    let disk_hashes = batch_hash_candidate_files(cli, repo_root, &specs, timeout)?;
    let ctx = ClassifyContext {
        cli,
        repo_root,
        missing_commits: &missing_commits,
        tree_cache: &tree_cache,
        unsaved_set: &unsaved_set,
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

/// Aggregates chronologically ordered checkpoints into one `AggregatedFileSpec` per affected path,
/// taking the earliest `before_commit` as restore target and the latest `after_commit` as expected state,
/// while recording each turn's complete normalized logical path set for per-turn status transitions.
pub(super) fn aggregate_scope_file_specs(
    cli: &GitCli,
    repo_root: &Path,
    checkpoints: &[StoredTurnCheckpoint],
) -> Result<AggregatedScopeSpecs, RuntimeError> {
    let mut order: Vec<String> = Vec::new();
    let mut map: HashMap<String, AggregatedFileSpec> = HashMap::new();
    let mut turn_file_paths: HashMap<Uuid, Vec<String>> = HashMap::new();

    for cp in checkpoints {
        let (Some(before_commit), Some(after_commit)) =
            (cp.before_commit.as_deref(), cp.after_commit.as_deref())
        else {
            continue;
        };
        let mut seen_in_turn = HashSet::new();
        let turn_paths = turn_file_paths.entry(cp.turn_id).or_default();
        for file in load_complete_checkpoint_files(cli, repo_root, cp)? {
            let norm_path = normalize_rel_path(&file.path);
            if seen_in_turn.insert(norm_path.clone()) {
                turn_paths.push(norm_path.clone());
            }
            let norm_old = file.old_path.as_deref().map(normalize_rel_path);
            if let Some(existing) = map.get_mut(&norm_path) {
                existing.additions = existing.additions.saturating_add(file.additions);
                existing.deletions = existing.deletions.saturating_add(file.deletions);
                existing.is_binary |= file.is_binary;
                existing.expected_after_commit = after_commit.to_string();
                if file.kind == CheckpointFileChangeKind::Deleted {
                    existing.kind = CheckpointFileChangeKind::Deleted;
                } else if existing.kind != CheckpointFileChangeKind::Added {
                    existing.kind = CheckpointFileChangeKind::Modified;
                }
            } else {
                order.push(norm_path.clone());
                map.insert(
                    norm_path.clone(),
                    AggregatedFileSpec {
                        path: norm_path,
                        old_path: norm_old,
                        kind: file.kind,
                        additions: file.additions,
                        deletions: file.deletions,
                        is_binary: file.is_binary,
                        source_turn_id: cp.turn_id,
                        target_before_commit: before_commit.to_string(),
                        expected_after_commit: after_commit.to_string(),
                    },
                );
            }
        }
    }
    let specs = order.into_iter().filter_map(|p| map.remove(&p)).collect();
    Ok(AggregatedScopeSpecs {
        specs,
        turn_file_paths,
    })
}

/// Returns all attributed `CheckpointFileSummary` items for one checkpoint, falling back to an
/// unbounded `compute_unbounded_turn_files` query if the persisted summary was truncated past 500 items.
pub(super) fn load_complete_checkpoint_files(
    cli: &GitCli,
    repo_root: &Path,
    cp: &StoredTurnCheckpoint,
) -> Result<Vec<CheckpointFileSummary>, RuntimeError> {
    if (cp.total_files as usize) <= cp.files.len() {
        return Ok(cp.files.clone());
    }
    let (Some(before_commit), Some(after_commit)) =
        (cp.before_commit.as_deref(), cp.after_commit.as_deref())
    else {
        return Ok(cp.files.clone());
    };
    compute_unbounded_turn_files(
        cli,
        &TurnChangesInput {
            cwd: repo_root,
            before_commit,
            after_commit,
            before_head: cp.before_head.as_deref(),
            after_head: cp.after_head.as_deref(),
            before_captured_at_secs: None,
        },
    )
}

/// Collects every repo-relative path (including rename old paths) attributed to one turn checkpoint.
pub(super) fn collect_full_turn_paths(
    cli: &GitCli,
    repo_root: &Path,
    cp: &StoredTurnCheckpoint,
) -> Result<Vec<String>, RuntimeError> {
    let files = load_complete_checkpoint_files(cli, repo_root, cp)?;
    let mut paths = Vec::with_capacity(files.len());
    let mut seen = HashSet::new();
    for file in files {
        if seen.insert(file.path.clone()) {
            paths.push(file.path);
        }
        if let Some(old_p) = file.old_path
            && seen.insert(old_p.clone())
        {
            paths.push(old_p);
        }
    }
    Ok(paths)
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
        for commit in [&spec.target_before_commit, &spec.expected_after_commit] {
            if missing_commits.contains(commit) {
                continue;
            }
            let set = paths_by_commit.entry(commit.clone()).or_default();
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
                let abs = repo_root.join(rel_path);
                if let Ok(meta) = fs::symlink_metadata(&abs)
                    && !is_symlink_or_reparse_point(&meta)
                    && meta.is_file()
                {
                    regular_paths.push(rel_path.to_string());
                }
            }
        }
    }
    hash_worktree_files_batch(cli, repo_root, &regular_paths, timeout)
}

/// Classifies one aggregated file entry against ref presence, submodules, unsaved buffers, and live disk state.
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
    let old_path_before_entry = spec
        .old_path
        .as_deref()
        .and_then(|p| lookup(&spec.target_before_commit, p));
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
    if is_path_in_unsaved_set(&spec.path, ctx.unsaved_set)
        || spec
            .old_path
            .as_deref()
            .is_some_and(|p| is_path_in_unsaved_set(p, ctx.unsaved_set))
    {
        return (
            CheckpointRestoreFileClassification::UnsavedInEditor,
            Some(CheckpointRestoreFileReason::UnsavedInEditor),
        );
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

/// Compares one path's live disk state against its expected `after_commit` tree entry.
fn inspect_disk_against_expected(
    ctx: &ClassifyContext<'_>,
    rel_path: &str,
    expected_after: Option<&TreeEntry>,
) -> (
    CheckpointRestoreFileClassification,
    Option<CheckpointRestoreFileReason>,
) {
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
            Some(m) if m.is_dir() && !is_symlink_or_reparse_point(&m) => (
                CheckpointRestoreFileClassification::Unavailable,
                Some(CheckpointRestoreFileReason::TypeIncompatible),
            ),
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

    if is_symlink_or_reparse_point(&meta) || meta.is_dir() {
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

/// Normalizes execution-root-relative (and optionally repo-relative) unsaved buffer paths for matching.
fn build_normalized_unsaved_set(
    cli: &GitCli,
    execution_root: &Path,
    unsaved_paths: &[String],
) -> HashSet<String> {
    let prefix = cli
        .resolve_repository(execution_root)
        .ok()
        .and_then(|r| r.workspace_prefix);
    let mut set = HashSet::new();
    for raw in unsaved_paths {
        let norm = normalize_rel_path(raw);
        if norm.is_empty() {
            continue;
        }
        set.insert(canonical_path_key(&norm));
        if let Some(ref p) = prefix {
            let prefixed = if norm == *p || norm.starts_with(&format!("{p}/")) {
                norm.clone()
            } else {
                format!("{p}/{norm}")
            };
            set.insert(canonical_path_key(&prefixed));
        }
    }
    set
}

/// Checks whether repo-relative `path` matches any normalized entry in `unsaved_set`.
fn is_path_in_unsaved_set(path: &str, unsaved_set: &HashSet<String>) -> bool {
    unsaved_set.contains(&canonical_path_key(path))
}

/// Case-folds paths on Windows for case-insensitive path matching while keeping POSIX case-sensitive.
fn canonical_path_key(path: &str) -> String {
    #[cfg(windows)]
    {
        path.to_lowercase()
    }
    #[cfg(not(windows))]
    {
        path.to_string()
    }
}

/// Verifies that `commit_oid` exists as a commit object in `repo_root`.
fn verify_commit_present(
    cli: &GitCli,
    repo_root: &Path,
    commit_oid: &str,
    timeout: Duration,
) -> bool {
    let runner = CheckpointGitRunner::new(cli);
    let target = format!("{commit_oid}^{{commit}}");
    runner
        .run(CheckpointGitCall {
            cwd: repo_root,
            args: &["cat-file", "-e", &target],
            stdin: None,
            extra_env: &[],
            timeout,
            max_stdout_bytes: 256,
        })
        .is_ok_and(|out| out.succeeded())
}
