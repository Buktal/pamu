//! Multi-turn checkpoint scope aggregation handling chained renames (`a -> b -> c`) and
//! unbounded turn-file fallback queries when summaries exceed the persisted cap.

use std::{
    collections::{HashMap, HashSet},
    path::Path,
};

use uuid::Uuid;

use crate::{RuntimeError, git::cli::GitCli, storage::StoredTurnCheckpoint};

use super::{
    classify::normalize_rel_path,
    diff_ops::compute_unbounded_turn_files,
    types::{CheckpointFileChangeKind, CheckpointFileSummary},
};

/// Aggregated per-file plan computed before classifying disk state.
#[derive(Clone, Debug)]
pub(super) struct AggregatedFileSpec {
    pub path: String,
    pub old_path: Option<String>,
    pub old_path_before_commit: Option<String>,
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

/// Accumulates per-path restore specs and logical turn file paths while aggregating a scope.
#[derive(Default)]
struct ScopeAccumulator {
    order: Vec<String>,
    map: HashMap<String, AggregatedFileSpec>,
    turn_file_paths: HashMap<Uuid, Vec<String>>,
}

/// Rewrites every occurrence of `old_path` in prior turns' path lists to `new_path`, deduplicating per turn.
fn rewrite_turn_file_paths(
    turn_file_paths: &mut HashMap<Uuid, Vec<String>>,
    old_path: &str,
    new_path: &str,
) {
    for paths in turn_file_paths.values_mut() {
        let mut changed = false;
        for entry in paths.iter_mut() {
            if entry == old_path {
                *entry = new_path.to_string();
                changed = true;
            }
        }
        if changed {
            let mut seen = HashSet::with_capacity(paths.len());
            paths.retain(|item| seen.insert(item.clone()));
        }
    }
}

/// Merges one turn file entry that includes a rename `old_path` into the scope aggregation map.
fn merge_renamed_file_into_scope(
    acc: &mut ScopeAccumulator,
    turn_id: Uuid,
    file: CheckpointFileSummary,
    norm_path: String,
    old_path: String,
    (before_commit, after_commit): (&str, &str),
) {
    if let Some(prev) = acc.map.remove(&old_path) {
        acc.order.retain(|item| item != &old_path);
        rewrite_turn_file_paths(&mut acc.turn_file_paths, &old_path, &norm_path);
        merge_chained_rename_spec(
            acc,
            file,
            norm_path,
            old_path,
            prev,
            before_commit,
            after_commit,
        );
        return;
    }

    if let Some(existing) = acc.map.get_mut(&norm_path) {
        existing.old_path = Some(old_path);
        existing.old_path_before_commit = Some(before_commit.to_string());
        existing.additions = existing.additions.saturating_add(file.additions);
        existing.deletions = existing.deletions.saturating_add(file.deletions);
        existing.is_binary |= file.is_binary;
        existing.expected_after_commit = after_commit.to_string();
        if existing.kind == CheckpointFileChangeKind::Deleted {
            existing.kind = CheckpointFileChangeKind::Modified;
        }
        return;
    }

    acc.order.push(norm_path.clone());
    acc.map.insert(
        norm_path.clone(),
        AggregatedFileSpec {
            path: norm_path,
            old_path: Some(old_path),
            old_path_before_commit: Some(before_commit.to_string()),
            kind: file.kind,
            additions: file.additions,
            deletions: file.deletions,
            is_binary: file.is_binary,
            source_turn_id: turn_id,
            target_before_commit: before_commit.to_string(),
            expected_after_commit: after_commit.to_string(),
        },
    );
}

/// Applies an earlier scope entry (`prev`) whose path was subsequently renamed into `norm_path`.
fn merge_chained_rename_spec(
    acc: &mut ScopeAccumulator,
    file: CheckpointFileSummary,
    norm_path: String,
    old_path: String,
    prev: AggregatedFileSpec,
    before_commit: &str,
    after_commit: &str,
) {
    let (chained_old, chained_old_before, chained_target_before, chained_kind) =
        if prev.kind == CheckpointFileChangeKind::Added {
            (
                None,
                None,
                before_commit.to_string(),
                CheckpointFileChangeKind::Added,
            )
        } else {
            let origin_old = prev.old_path.unwrap_or(old_path);
            let origin_before = prev
                .old_path_before_commit
                .unwrap_or(prev.target_before_commit);
            if origin_old == norm_path {
                (
                    None,
                    None,
                    origin_before,
                    CheckpointFileChangeKind::Modified,
                )
            } else {
                (
                    Some(origin_old),
                    Some(origin_before),
                    before_commit.to_string(),
                    CheckpointFileChangeKind::Renamed,
                )
            }
        };

    if let Some(existing) = acc.map.get_mut(&norm_path) {
        existing.old_path = chained_old;
        existing.old_path_before_commit = chained_old_before;
        existing.additions = existing
            .additions
            .saturating_add(prev.additions)
            .saturating_add(file.additions);
        existing.deletions = existing
            .deletions
            .saturating_add(prev.deletions)
            .saturating_add(file.deletions);
        existing.is_binary |= prev.is_binary || file.is_binary;
        existing.expected_after_commit = after_commit.to_string();
        if existing.kind == CheckpointFileChangeKind::Deleted {
            existing.kind = CheckpointFileChangeKind::Modified;
        }
        return;
    }

    acc.order.push(norm_path.clone());
    acc.map.insert(
        norm_path.clone(),
        AggregatedFileSpec {
            path: norm_path,
            old_path: chained_old,
            old_path_before_commit: chained_old_before,
            kind: chained_kind,
            additions: prev.additions.saturating_add(file.additions),
            deletions: prev.deletions.saturating_add(file.deletions),
            is_binary: prev.is_binary || file.is_binary,
            source_turn_id: prev.source_turn_id,
            target_before_commit: chained_target_before,
            expected_after_commit: after_commit.to_string(),
        },
    );
}

/// Merges a turn's `CheckpointFileSummary` into the scope-wide path aggregation map, chaining
/// multi-turn renames so `old_path` retains the earliest pre-scope restore commit.
fn merge_file_into_scope_map(
    acc: &mut ScopeAccumulator,
    turn_id: Uuid,
    file: CheckpointFileSummary,
    before_commit: &str,
    after_commit: &str,
) {
    let norm_path = normalize_rel_path(&file.path);
    let norm_old = file
        .old_path
        .as_deref()
        .map(normalize_rel_path)
        .filter(|old| old != &norm_path);

    if let Some(old_path) = norm_old {
        merge_renamed_file_into_scope(
            acc,
            turn_id,
            file,
            norm_path,
            old_path,
            (before_commit, after_commit),
        );
        return;
    }

    let ScopeAccumulator {
        order,
        map,
        turn_file_paths: _,
    } = acc;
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
                old_path: None,
                old_path_before_commit: None,
                kind: file.kind,
                additions: file.additions,
                deletions: file.deletions,
                is_binary: file.is_binary,
                source_turn_id: turn_id,
                target_before_commit: before_commit.to_string(),
                expected_after_commit: after_commit.to_string(),
            },
        );
    }
}

/// Aggregates chronologically ordered checkpoints into one `AggregatedFileSpec` per affected path,
/// taking the earliest `before_commit` as restore target and the latest `after_commit` as expected state,
/// while recording each turn's complete normalized logical path set for per-turn status transitions.
pub(super) fn aggregate_scope_file_specs(
    cli: &GitCli,
    repo_root: &Path,
    checkpoints: &[StoredTurnCheckpoint],
) -> Result<AggregatedScopeSpecs, RuntimeError> {
    let mut acc = ScopeAccumulator::default();

    for cp in checkpoints {
        let (Some(before_commit), Some(after_commit)) =
            (cp.before_commit.as_deref(), cp.after_commit.as_deref())
        else {
            continue;
        };
        let mut seen_in_turn = HashSet::new();
        for file in load_complete_checkpoint_files(cli, repo_root, cp)? {
            let norm_path = normalize_rel_path(&file.path);
            if seen_in_turn.insert(norm_path.clone()) {
                acc.turn_file_paths
                    .entry(cp.turn_id)
                    .or_default()
                    .push(norm_path);
            }
            merge_file_into_scope_map(&mut acc, cp.turn_id, file, before_commit, after_commit);
        }
    }
    let specs = acc
        .order
        .into_iter()
        .filter_map(|p| acc.map.remove(&p))
        .collect();
    Ok(AggregatedScopeSpecs {
        specs,
        turn_file_paths: acc.turn_file_paths,
    })
}

/// Returns all attributed `CheckpointFileSummary` items for one checkpoint, falling back to an
/// unbounded `compute_unbounded_turn_files` query if the persisted summary was truncated past 500 items.
pub(super) fn load_complete_checkpoint_files(
    cli: &GitCli,
    repo_root: &Path,
    cp: &StoredTurnCheckpoint,
) -> Result<Vec<CheckpointFileSummary>, RuntimeError> {
    if (cp.file_count as usize) <= cp.files.len() {
        return Ok(cp.files.clone());
    }
    let (Some(before_commit), Some(after_commit)) =
        (cp.before_commit.as_deref(), cp.after_commit.as_deref())
    else {
        return Ok(cp.files.clone());
    };
    compute_unbounded_turn_files(cli, repo_root, before_commit, after_commit)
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
