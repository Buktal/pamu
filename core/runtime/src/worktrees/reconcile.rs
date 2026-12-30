//! Live worktree reconciliation, start-ref probing, porcelain lookup,
//! and removal blocker collection on `ManagedWorktreeService`.

use std::{
    cmp::Reverse,
    collections::{HashMap, HashSet},
    num::NonZeroUsize,
    path::{Path, PathBuf},
    sync::Arc,
};

use futures_util::stream::{self, StreamExt};
use uuid::Uuid;

use crate::{
    RuntimeError,
    error::GitError,
    storage::worktree_lookup_keys,
    workspace::{extract_managed_worktree_parts, normalize_identity_key},
};

use super::{
    git_ops::{
        PorcelainWorktree, SourceRepo, detect_initialized_submodules, list_merge_bases,
        list_porcelain_worktrees, list_start_refs, probe_dirty_status, resolve_source_repo,
    },
    service::ManagedWorktreeService,
    types::{
        ManagedWorktreeHealth, ManagedWorktreeInfo, ManagedWorktreeListResult,
        ManagedWorktreeThreadRef, PAMU_CREATE_LOCK_REASON_PREFIX, WorktreeCreationRecord,
        WorktreeRemovalBlocker, WorktreeRemovalBlockerKind, WorktreeStartRefsResult,
    },
};

/// Minimum concurrent per-worktree Git probes during `ManagedWorktreeService::list`.
const MIN_LIST_PROBE_CONCURRENCY: usize = 2;

/// Maximum concurrent per-worktree Git probes during `ManagedWorktreeService::list`.
const MAX_LIST_PROBE_CONCURRENCY: usize = 6;

/// Shared immutable context passed while reconciling porcelain worktree entries for one workspace.
struct ReconcileContext<'a> {
    workspace_id: Uuid,
    workspace_path: &'a Path,
    source: &'a SourceRepo,
    managed_roots: &'a [PathBuf],
    merge_bases: &'a HashMap<String, String>,
    active_creations: &'a [WorktreeCreationRecord],
    threads_by_key: &'a HashMap<String, Vec<ManagedWorktreeThreadRef>>,
}

/// Disk-verified geometry and dirty/submodule snapshot for a single porcelain worktree entry.
struct InspectedDiskWorktree {
    verified_path: PathBuf,
    execution_path: PathBuf,
    dirty: Option<super::types::WorktreeDirtySummary>,
    has_submodules: bool,
}

impl ManagedWorktreeService {
    /// Lists available local branches, remote-tracking branches, and `HEAD` for `workspace_id` without fetching.
    pub async fn list_start_refs(
        &self,
        workspace_id: Uuid,
    ) -> Result<WorktreeStartRefsResult, RuntimeError> {
        let workspace_path = self.inner.runtime.workspace_path(workspace_id).await?;
        let cli = Arc::clone(&self.inner.cli);
        self.run_blocking(
            "worktree list start refs failed",
            move || match resolve_source_repo(&cli, &workspace_path) {
                Ok(source) => list_start_refs(&cli, workspace_id, &source),
                Err(RuntimeError::Git(GitError::NotRepository)) => Ok(WorktreeStartRefsResult {
                    workspace_id,
                    is_git_repo: false,
                    head: None,
                    local_branches: Vec::new(),
                    remote_branches: Vec::new(),
                }),
                Err(err) => Err(err),
            },
        )
        .await
    }

    /// Reconciles live `git worktree list --porcelain -z`, managed roots, associated threads,
    /// dirty status, and active creations for `workspace_id`.
    pub async fn list(
        &self,
        workspace_id: Uuid,
    ) -> Result<ManagedWorktreeListResult, RuntimeError> {
        let git_spawns_before = self.inner.cli.spawn_count();
        let ls_files_before = self.inner.cli.ls_files_count();
        let sqlite_reads_before = self.inner.runtime.store_read_count();
        let workspace_path = self.inner.runtime.workspace_path(workspace_id).await?;
        let managed_roots = self.inner.runtime.managed_worktree_roots();
        let active_creations = self.inner.creations.active_records(Some(workspace_id));
        let Some(source) = self.resolve_optional_source_repo(&workspace_path).await? else {
            return Ok(ManagedWorktreeListResult {
                workspace_id,
                is_git_repo: false,
                worktrees: Vec::new(),
            });
        };

        let ((entries, merge_bases), threads_by_key) = tokio::try_join!(
            self.load_porcelain_and_merge_bases(&source),
            self.inner
                .runtime
                .list_worktree_thread_refs_by_workspace(workspace_id),
        )?;
        let ctx = ReconcileContext {
            workspace_id,
            workspace_path: &workspace_path,
            source: &source,
            managed_roots: &managed_roots,
            merge_bases: &merge_bases,
            active_creations: &active_creations,
            threads_by_key: &threads_by_key,
        };

        let mut reconciled = stream::iter(entries.into_iter().filter(|entry| !entry.bare))
            .map(|entry| self.reconcile_porcelain_entry(&ctx, entry))
            .buffered(list_probe_concurrency());
        let mut worktrees = Vec::new();
        let mut seen_keys = HashSet::new();
        while let Some(result) = reconciled.next().await {
            if let Some(info) = result? {
                seen_keys.insert(normalize_identity_key(&info.path));
                worktrees.push(info);
            }
        }
        append_in_flight_creation_entries(
            workspace_id,
            &active_creations,
            &managed_roots,
            &mut seen_keys,
            &mut worktrees,
        );

        log::debug!(
            target: "pamu::worktrees",
            workspace_id:% = workspace_id,
            worktrees = worktrees.len(),
            git_spawns = self.inner.cli.spawn_count().saturating_sub(git_spawns_before),
            git_ls_files = self.inner.cli.ls_files_count().saturating_sub(ls_files_before),
            sqlite_reads = self.inner.runtime.store_read_count().saturating_sub(sqlite_reads_before);
            "reconciled managed worktree listing"
        );

        Ok(ManagedWorktreeListResult {
            workspace_id,
            is_git_repo: true,
            worktrees,
        })
    }

    /// Resolves `SourceRepo` for `workspace_path`, returning `Ok(None)` when it is not a Git repository.
    async fn resolve_optional_source_repo(
        &self,
        workspace_path: &Path,
    ) -> Result<Option<SourceRepo>, RuntimeError> {
        let cli = Arc::clone(&self.inner.cli);
        let ws_path = workspace_path.to_path_buf();
        self.run_blocking(
            "worktree resolve repo failed",
            move || match resolve_source_repo(&cli, &ws_path) {
                Ok(source) => Ok(Some(source)),
                Err(RuntimeError::Git(GitError::NotRepository)) => Ok(None),
                Err(err) => Err(err),
            },
        )
        .await
    }

    /// Loads `git worktree list --porcelain -z` entries alongside `branch.*.pamu-merge-base` config values.
    async fn load_porcelain_and_merge_bases(
        &self,
        source: &SourceRepo,
    ) -> Result<(Vec<PorcelainWorktree>, HashMap<String, String>), RuntimeError> {
        let cli = Arc::clone(&self.inner.cli);
        let source_root = source.checkout_root.clone();
        let common_dir = source.git_common_dir.clone();
        self.run_blocking("worktree list porcelain failed", move || {
            let entries = list_porcelain_worktrees(&cli, &source_root)?;
            let bases = list_merge_bases(&cli, &common_dir);
            Ok((entries, bases))
        })
        .await
    }

    /// Reconciles one `PorcelainWorktree` entry against managed roots, bidirectional Git checks,
    /// associated threads, dirty state, and active creation records.
    async fn reconcile_porcelain_entry(
        &self,
        ctx: &ReconcileContext<'_>,
        entry: PorcelainWorktree,
    ) -> Result<Option<ManagedWorktreeInfo>, RuntimeError> {
        let exists_on_disk = !entry.prunable && entry.path.is_dir();
        let canonical_candidate = if exists_on_disk {
            dunce::canonicalize(&entry.path).unwrap_or_else(|_| entry.path.clone())
        } else {
            entry.path.clone()
        };
        let Some((bucket, repo_name)) =
            extract_managed_worktree_parts(&canonical_candidate, ctx.managed_roots)
        else {
            return Ok(None);
        };
        let Some(disk) = self
            .inspect_porcelain_disk_state(ctx, canonical_candidate, exists_on_disk)
            .await?
        else {
            return Ok(None);
        };

        let thread_refs = resolve_worktree_thread_refs(ctx.threads_by_key, &disk.verified_path);
        let path_str = disk.verified_path.to_string_lossy().into_owned();
        let path_key = normalize_identity_key(&path_str);
        let active_op_id = ctx
            .active_creations
            .iter()
            .find(|rec| {
                rec.worktree_path
                    .as_deref()
                    .is_some_and(|raw| normalize_identity_key(raw) == path_key)
            })
            .map(|rec| rec.operation_id);

        let health = classify_worktree_health(&entry, exists_on_disk, active_op_id, &thread_refs);
        let merge_base = entry
            .branch
            .as_deref()
            .and_then(|branch| ctx.merge_bases.get(branch))
            .cloned();
        let exec_str = disk.execution_path.to_string_lossy().into_owned();
        let exec_key = normalize_identity_key(&exec_str);
        let terminal_count = self
            .inner
            .terminals
            .count_for_execution_root(ctx.workspace_id, &exec_key);

        Ok(Some(ManagedWorktreeInfo {
            workspace_id: ctx.workspace_id,
            path: path_str,
            execution_path: exec_str,
            execution_root_key: exec_key,
            bucket,
            repo_name,
            branch: entry.branch.clone(),
            head_oid: entry.head_oid.clone(),
            merge_base,
            health,
            locked: entry.locked,
            lock_reason: entry.lock_reason.clone(),
            prunable: entry.prunable || !exists_on_disk,
            prunable_reason: entry.prunable_reason.clone(),
            has_submodules: disk.has_submodules,
            dirty: disk.dirty,
            threads: thread_refs,
            active_operation_id: active_op_id,
            terminal_count,
        }))
    }

    /// Verifies bidirectional Git ownership and probes dirty/submodule state for an on-disk worktree entry.
    async fn inspect_porcelain_disk_state(
        &self,
        ctx: &ReconcileContext<'_>,
        canonical_candidate: PathBuf,
        exists_on_disk: bool,
    ) -> Result<Option<InspectedDiskWorktree>, RuntimeError> {
        if !exists_on_disk {
            let execution_path = match ctx.source.relative_subdir.as_deref() {
                Some(subdir) => canonical_candidate.join(subdir),
                None => canonical_candidate.clone(),
            };
            return Ok(Some(InspectedDiskWorktree {
                verified_path: canonical_candidate,
                execution_path,
                dirty: None,
                has_submodules: false,
            }));
        }

        let cli = Arc::clone(&self.inner.cli);
        let ws_path = ctx.workspace_path.to_path_buf();
        self.run_blocking("worktree inspect entry failed", move || {
            let Some(verified) = crate::workspace::verify_linked_git_worktree_for_cleanup(
                &ws_path,
                &canonical_candidate,
            ) else {
                return Ok(None);
            };
            let dirty = probe_dirty_status(&cli, &verified.worktree_toplevel).ok();
            let has_submodules =
                detect_initialized_submodules(&verified.worktree_toplevel, &verified.git_dir);
            Ok(Some(InspectedDiskWorktree {
                verified_path: verified.worktree_toplevel,
                execution_path: verified.execution_path,
                dirty,
                has_submodules,
            }))
        })
        .await
    }

    /// Loads associated active and archived thread references bound to `worktree_path` in `workspace_id`.
    pub(super) async fn associated_thread_refs(
        &self,
        workspace_id: Uuid,
        worktree_path: &Path,
    ) -> Result<Vec<ManagedWorktreeThreadRef>, RuntimeError> {
        let associated = self
            .inner
            .runtime
            .find_threads_by_worktree_path(worktree_path)
            .await?;
        Ok(associated
            .into_iter()
            .filter(|thread| thread.workspace_id == Some(workspace_id))
            .map(|thread| ManagedWorktreeThreadRef {
                thread_id: thread.id,
                title: thread.title,
                archived: thread.archived_at.is_some(),
                updated_at: thread.updated_at,
            })
            .collect())
    }

    /// Collects all live occupancy blockers for one worktree (`Creating`, `ActiveTurn`,
    /// `PendingInteraction`), optionally ignoring `exclude_thread_id`.
    /// Open terminal sessions are closed automatically during removal instead of blocking.
    pub(super) async fn collect_blockers(
        &self,
        worktree_toplevel: &Path,
        execution_root_key: &str,
        exclude_thread_id: Option<Uuid>,
    ) -> Vec<WorktreeRemovalBlocker> {
        let mut blockers = Vec::new();

        let creating = self.inner.creations.active_for_path(worktree_toplevel);
        if !creating.is_empty() {
            blockers.push(WorktreeRemovalBlocker {
                kind: WorktreeRemovalBlockerKind::Creating,
                count: creating.len(),
                labels: creating
                    .into_iter()
                    .filter_map(|rec| rec.branch_name)
                    .collect(),
            });
        }

        let thread_activity = self
            .inner
            .runtime
            .blocking_thread_activity_for_execution_root(execution_root_key, exclude_thread_id)
            .await;
        if !thread_activity.active_turns.is_empty() {
            blockers.push(WorktreeRemovalBlocker {
                kind: WorktreeRemovalBlockerKind::ActiveTurn,
                count: thread_activity.active_turns.len(),
                labels: thread_activity.active_turns,
            });
        }
        if !thread_activity.pending_interactions.is_empty() {
            blockers.push(WorktreeRemovalBlocker {
                kind: WorktreeRemovalBlockerKind::PendingInteraction,
                count: thread_activity.pending_interactions.len(),
                labels: thread_activity.pending_interactions,
            });
        }

        blockers
    }

    /// Finds the registered `PorcelainWorktree` matching `candidate_path` in `source_root`.
    pub(super) async fn find_registered_porcelain(
        &self,
        source_root: &Path,
        candidate_path: &Path,
    ) -> Result<Option<PorcelainWorktree>, RuntimeError> {
        let cli = Arc::clone(&self.inner.cli);
        let source_root = source_root.to_path_buf();
        let wanted_key = normalize_identity_key(&candidate_path.to_string_lossy());
        self.run_blocking("worktree lookup porcelain failed", move || {
            let entries = list_porcelain_worktrees(&cli, &source_root)?;
            Ok(entries.into_iter().find(|entry| {
                let real = dunce::canonicalize(&entry.path).unwrap_or_else(|_| entry.path.clone());
                normalize_identity_key(&real.to_string_lossy()) == wanted_key
            }))
        })
        .await
    }
}

/// Returns the bounded per-worktree probe concurrency clamped between 2 and 6 workers.
fn list_probe_concurrency() -> usize {
    std::thread::available_parallelism()
        .map(NonZeroUsize::get)
        .unwrap_or(MIN_LIST_PROBE_CONCURRENCY)
        .clamp(MIN_LIST_PROBE_CONCURRENCY, MAX_LIST_PROBE_CONCURRENCY)
}

/// Resolves compact thread references for `worktree_path` from a workspace batch map using both
/// raw and canonicalized identity keys, preserving `updated_at DESC, id DESC` ordering.
fn resolve_worktree_thread_refs(
    threads_by_key: &HashMap<String, Vec<ManagedWorktreeThreadRef>>,
    worktree_path: &Path,
) -> Vec<ManagedWorktreeThreadRef> {
    let Some((raw_key, canonical_key)) = worktree_lookup_keys(worktree_path) else {
        return Vec::new();
    };
    if raw_key == canonical_key {
        return threads_by_key.get(&raw_key).cloned().unwrap_or_default();
    }
    match (
        threads_by_key.get(&raw_key),
        threads_by_key.get(&canonical_key),
    ) {
        (Some(raw_refs), None) => raw_refs.clone(),
        (None, Some(canon_refs)) => canon_refs.clone(),
        (None, None) => Vec::new(),
        (Some(raw_refs), Some(canon_refs)) => {
            let mut seen = HashSet::with_capacity(raw_refs.len() + canon_refs.len());
            let mut merged = Vec::with_capacity(raw_refs.len() + canon_refs.len());
            for item in raw_refs.iter().chain(canon_refs.iter()) {
                if seen.insert(item.thread_id) {
                    merged.push(item.clone());
                }
            }
            merged.sort_by_key(|item| (Reverse(item.updated_at), Reverse(item.thread_id)));
            merged
        }
    }
}

/// Appends in-flight creation entries whose allocated paths are not yet visible in `git worktree list`.
fn append_in_flight_creation_entries(
    workspace_id: Uuid,
    active_creations: &[WorktreeCreationRecord],
    managed_roots: &[PathBuf],
    seen_keys: &mut HashSet<String>,
    worktrees: &mut Vec<ManagedWorktreeInfo>,
) {
    for creation in active_creations {
        let Some(wt_path) = creation.worktree_path.as_deref() else {
            continue;
        };
        if !seen_keys.insert(normalize_identity_key(wt_path)) {
            continue;
        }
        let Some((bucket, repo_name)) =
            extract_managed_worktree_parts(Path::new(wt_path), managed_roots)
        else {
            continue;
        };
        let exec_path = creation
            .execution_path
            .clone()
            .unwrap_or_else(|| wt_path.to_string());
        let exec_key = normalize_identity_key(&exec_path);
        worktrees.push(ManagedWorktreeInfo {
            workspace_id,
            path: wt_path.to_string(),
            execution_path: exec_path,
            execution_root_key: exec_key,
            bucket,
            repo_name,
            branch: creation.branch_name.clone(),
            head_oid: None,
            merge_base: creation.start_ref.clone(),
            health: ManagedWorktreeHealth::Creating,
            locked: true,
            lock_reason: Some(format!(
                "{PAMU_CREATE_LOCK_REASON_PREFIX}{}",
                creation.operation_id
            )),
            prunable: false,
            prunable_reason: None,
            has_submodules: false,
            dirty: None,
            threads: Vec::new(),
            active_operation_id: Some(creation.operation_id),
            terminal_count: 0,
        });
    }
}

/// Derives `ManagedWorktreeHealth` from live creation state, on-disk presence, crash-lock marker, and threads.
fn classify_worktree_health(
    entry: &PorcelainWorktree,
    exists_on_disk: bool,
    active_op_id: Option<Uuid>,
    thread_refs: &[ManagedWorktreeThreadRef],
) -> ManagedWorktreeHealth {
    let is_crash_leftover = entry.locked
        && entry
            .lock_reason
            .as_deref()
            .is_some_and(|reason| reason.starts_with(PAMU_CREATE_LOCK_REASON_PREFIX))
        && active_op_id.is_none();
    if active_op_id.is_some() {
        ManagedWorktreeHealth::Creating
    } else if !exists_on_disk {
        ManagedWorktreeHealth::Missing
    } else if is_crash_leftover {
        ManagedWorktreeHealth::CrashLeftover
    } else if thread_refs.is_empty() {
        ManagedWorktreeHealth::Orphan
    } else {
        ManagedWorktreeHealth::Ready
    }
}
