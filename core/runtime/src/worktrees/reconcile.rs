//! Live worktree reconciliation, start-ref probing, capacity counting, porcelain lookup,
//! and removal blocker collection on `ManagedWorktreeService`.

use std::{
    collections::{HashMap, HashSet},
    path::{Path, PathBuf},
    sync::Arc,
};

use uuid::Uuid;

use crate::{
    RuntimeError,
    error::GitError,
    workspace::{
        extract_managed_worktree_parts, normalize_identity_key, verify_linked_git_worktree,
    },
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

/// Shared immutable context passed while reconciling porcelain worktree entries for one workspace.
struct ReconcileContext<'a> {
    workspace_id: Uuid,
    workspace_path: &'a Path,
    source: &'a SourceRepo,
    managed_roots: &'a [PathBuf],
    merge_bases: &'a HashMap<String, String>,
    active_creations: &'a [WorktreeCreationRecord],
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
        let workspace_path = self.inner.runtime.workspace_path(workspace_id).await?;
        let managed_roots = self.inner.runtime.managed_worktree_roots();
        let active_creations = self.inner.creations.active_records(Some(workspace_id));
        let Some(source) = self.resolve_optional_source_repo(&workspace_path).await? else {
            return Ok(ManagedWorktreeListResult {
                workspace_id,
                is_git_repo: false,
                workspace_count: 0,
                workspace_limit: self.inner.policy.max_per_workspace,
                global_count: 0,
                global_limit: self.inner.policy.max_global,
                worktrees: Vec::new(),
            });
        };

        let (entries, merge_bases) = self.load_porcelain_and_merge_bases(&source).await?;
        let ctx = ReconcileContext {
            workspace_id,
            workspace_path: &workspace_path,
            source: &source,
            managed_roots: &managed_roots,
            merge_bases: &merge_bases,
            active_creations: &active_creations,
        };

        let mut worktrees = Vec::new();
        let mut seen_keys = HashSet::new();
        for entry in entries.into_iter().filter(|entry| !entry.bare) {
            if let Some(info) = self.reconcile_porcelain_entry(&ctx, &entry).await? {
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

        let (workspace_count, global_count) = self
            .count_capacity_usage(&source.git_common_dir_key, workspace_id, &managed_roots)
            .await?;
        Ok(ManagedWorktreeListResult {
            workspace_id,
            is_git_repo: true,
            workspace_count,
            workspace_limit: self.inner.policy.max_per_workspace,
            global_count,
            global_limit: self.inner.policy.max_global,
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
        let source_root = source.source_root.clone();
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
        entry: &PorcelainWorktree,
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

        let thread_refs = self
            .associated_thread_refs(ctx.workspace_id, &disk.verified_path)
            .await?;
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

        let health = classify_worktree_health(entry, exists_on_disk, active_op_id, &thread_refs);
        let merge_base = entry
            .branch
            .as_deref()
            .and_then(|branch| ctx.merge_bases.get(branch))
            .cloned();
        let exec_str = disk.execution_path.to_string_lossy().into_owned();
        let exec_key = normalize_identity_key(&exec_str);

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
            let Some(verified) = verify_linked_git_worktree(&ws_path, &canonical_candidate) else {
                return Ok(None);
            };
            let dirty = probe_dirty_status(&cli, &verified.worktree_toplevel).ok();
            let has_submodules =
                detect_initialized_submodules(&cli, &verified.worktree_toplevel, &verified.git_dir);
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

    /// Collects all live occupancy blockers for one worktree (`Creating`, `ActiveTurn`, `QueuedTurn`,
    /// `PendingInteraction`, `ActiveTerminal`, `UnsavedFile`), optionally ignoring `exclude_thread_id`.
    pub(super) async fn collect_blockers(
        &self,
        workspace_id: Uuid,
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
        if !thread_activity.queued_turns.is_empty() {
            blockers.push(WorktreeRemovalBlocker {
                kind: WorktreeRemovalBlockerKind::QueuedTurn,
                count: thread_activity.queued_turns.len(),
                labels: thread_activity.queued_turns,
            });
        }
        if !thread_activity.pending_interactions.is_empty() {
            blockers.push(WorktreeRemovalBlocker {
                kind: WorktreeRemovalBlockerKind::PendingInteraction,
                count: thread_activity.pending_interactions.len(),
                labels: thread_activity.pending_interactions,
            });
        }

        let terminal_labels = self
            .inner
            .terminals
            .active_terminal_labels_for_execution_root(workspace_id, execution_root_key);
        if !terminal_labels.is_empty() {
            blockers.push(WorktreeRemovalBlocker {
                kind: WorktreeRemovalBlockerKind::ActiveTerminal,
                count: terminal_labels.len(),
                labels: terminal_labels,
            });
        }

        let unsaved_provider = self
            .inner
            .unsaved_provider
            .read()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone();
        let mut unsaved =
            unsaved_provider.unsaved_files_for_execution_root(workspace_id, execution_root_key);
        let toplevel_key = normalize_identity_key(&worktree_toplevel.to_string_lossy());
        if toplevel_key != execution_root_key {
            let mut seen_paths: HashSet<String> = unsaved
                .iter()
                .map(|item| item.relative_path.clone())
                .collect();
            for item in
                unsaved_provider.unsaved_files_for_execution_root(workspace_id, &toplevel_key)
            {
                if seen_paths.insert(item.relative_path.clone()) {
                    unsaved.push(item);
                }
            }
        }
        if !unsaved.is_empty() {
            blockers.push(WorktreeRemovalBlocker {
                kind: WorktreeRemovalBlockerKind::UnsavedFile,
                count: unsaved.len(),
                labels: unsaved.into_iter().map(|item| item.relative_path).collect(),
            });
        }

        blockers
    }

    /// Counts current managed worktrees (including in-flight creations) for `(workspace_id, global)`.
    pub(super) async fn count_capacity_usage(
        &self,
        target_common_dir_key: &str,
        target_workspace_id: Uuid,
        managed_roots: &[PathBuf],
    ) -> Result<(usize, usize), RuntimeError> {
        let workspaces = self.inner.runtime.workspaces().await?;
        let active_creations = self.inner.creations.active_records(None);
        let cli = Arc::clone(&self.inner.cli);
        let target_key = target_common_dir_key.to_string();
        let roots = managed_roots.to_vec();

        let (mut ws_paths, mut global_paths) = self
            .run_blocking("worktree count capacity failed", move || {
                let mut seen_repos = HashSet::new();
                let mut ws_paths = HashSet::new();
                let mut global_paths = HashSet::new();

                for workspace in workspaces {
                    if !workspace.available {
                        continue;
                    }
                    let Ok(source) = resolve_source_repo(&cli, &workspace.path) else {
                        continue;
                    };
                    if !seen_repos.insert(source.git_common_dir_key.clone()) {
                        continue;
                    }
                    let Ok(entries) = list_porcelain_worktrees(&cli, &source.source_root) else {
                        continue;
                    };
                    let is_target_repo = source.git_common_dir_key == target_key;
                    for entry in entries {
                        if entry.bare {
                            continue;
                        }
                        if extract_managed_worktree_parts(&entry.path, &roots).is_none() {
                            continue;
                        }
                        let real = dunce::canonicalize(&entry.path).unwrap_or(entry.path);
                        let key =
                            normalize_identity_key(&real.to_string_lossy().replace('\\', "/"));
                        global_paths.insert(key.clone());
                        if is_target_repo {
                            ws_paths.insert(key);
                        }
                    }
                }
                Ok((ws_paths, global_paths))
            })
            .await?;

        let mut ws_extra = 0usize;
        let mut global_extra = 0usize;
        for creation in active_creations {
            match creation.worktree_path.as_deref() {
                Some(path) => {
                    let key = normalize_identity_key(&path.replace('\\', "/"));
                    if global_paths.insert(key.clone()) {
                        if creation.workspace_id == target_workspace_id {
                            ws_paths.insert(key);
                        }
                    } else if creation.workspace_id == target_workspace_id {
                        ws_paths.insert(key);
                    }
                }
                None => {
                    global_extra += 1;
                    if creation.workspace_id == target_workspace_id {
                        ws_extra += 1;
                    }
                }
            }
        }

        Ok((ws_paths.len() + ws_extra, global_paths.len() + global_extra))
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
