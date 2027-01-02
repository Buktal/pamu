//! Live worktree reconciliation, start-ref probing, porcelain lookup,
//! and removal blocker collection on `ManagedWorktreeService`.

use std::{
    collections::{HashMap, HashSet},
    path::{Path, PathBuf},
    sync::Arc,
};

use futures_util::stream::{self, StreamExt};
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

use crate::{
    RuntimeError,
    error::GitError,
    workspace::{extract_managed_worktree_parts, normalize_identity_key},
};

use super::{
    branch_merge_proof::is_branch_merged_read_only,
    git_ops::{
        PorcelainWorktree, SourceRepo, detect_initialized_submodules, list_merge_bases,
        list_porcelain_worktrees, list_start_refs, probe_dirty_status_cancellable,
        resolve_source_repo,
    },
    service::ManagedWorktreeService,
    types::{
        ManagedWorktreeHealth, ManagedWorktreeInfo, ManagedWorktreeListResult,
        ManagedWorktreeThreadRef, PAMU_CREATE_LOCK_REASON_PREFIX, WorktreeCreationRecord,
        WorktreeProbeUpdate, WorktreeRemovalBlocker, WorktreeRemovalBlockerKind,
        WorktreeStartRefsResult,
    },
};

/// Maximum number of concurrent per-worktree Git dirty/submodule probes during async enrichment.
pub const WORKTREE_PROBE_CONCURRENCY: usize = 4;

/// Verified on-disk linked worktree scheduled for asynchronous dirty, submodule, and merge-proof probing.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct WorktreeProbeTarget {
    pub path: String,
    pub worktree_toplevel: PathBuf,
    pub git_dir: PathBuf,
    pub checkout_root: PathBuf,
    pub git_common_dir: PathBuf,
    pub branch: Option<String>,
}

/// Shared immutable context passed while assembling metadata entries for one workspace.
struct MetadataBuildContext<'a> {
    workspace_id: Uuid,
    source: &'a SourceRepo,
    merge_bases: &'a HashMap<String, String>,
    threads_by_key: &'a HashMap<String, Vec<ManagedWorktreeThreadRef>>,
    active_creations: &'a [WorktreeCreationRecord],
}

/// Disk-verified porcelain entry ready to be assembled into a `ManagedWorktreeInfo` row.
struct VerifiedPorcelainCandidate {
    entry: PorcelainWorktree,
    bucket: String,
    repo_name: String,
    exists_on_disk: bool,
    verified_path: PathBuf,
    execution_path: PathBuf,
    git_dir: Option<PathBuf>,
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
    /// dirty status, and active creations for `workspace_id`, returning a complete snapshot.
    pub async fn list(
        &self,
        workspace_id: Uuid,
    ) -> Result<ManagedWorktreeListResult, RuntimeError> {
        let (mut result, targets) = self.list_metadata(workspace_id).await?;
        if targets.is_empty() {
            return Ok(result);
        }
        let mut updates = HashMap::with_capacity(targets.len());
        self.stream_worktree_probes(
            workspace_id,
            0,
            targets,
            CancellationToken::new(),
            |update| {
                updates.insert(update.path.clone(), update);
                true
            },
        )
        .await;
        for info in &mut result.worktrees {
            if let Some(update) = updates.remove(&info.path) {
                info.dirty = update.dirty;
                info.has_submodules = update.has_submodules;
                info.merged_into_target = update.merged_into_target;
                info.probe_pending = false;
            }
        }
        Ok(result)
    }

    /// Fast phase 1 listing: runs porcelain metadata, merge-base config, bidirectional path verification,
    /// and a single batched SQLite thread lookup without spawning per-worktree `git status` or `git ls-files`.
    pub async fn list_metadata(
        &self,
        workspace_id: Uuid,
    ) -> Result<(ManagedWorktreeListResult, Vec<WorktreeProbeTarget>), RuntimeError> {
        let workspace_path = self.inner.runtime.workspace_path(workspace_id).await?;
        let managed_roots = self.inner.runtime.managed_worktree_roots();
        let active_creations = self.inner.creations.active_records(Some(workspace_id));
        let Some(source) = self.resolve_optional_source_repo(&workspace_path).await? else {
            return Ok((
                ManagedWorktreeListResult {
                    workspace_id,
                    is_git_repo: false,
                    worktrees: Vec::new(),
                },
                Vec::new(),
            ));
        };

        let ((entries, merge_bases), threads_by_key) = tokio::try_join!(
            self.load_porcelain_and_merge_bases(&source),
            self.inner
                .runtime
                .list_worktree_thread_refs_for_workspace(workspace_id),
        )?;
        let verified_entries = self
            .verify_porcelain_entries(&workspace_path, &source, &managed_roots, entries)
            .await?;

        let ctx = MetadataBuildContext {
            workspace_id,
            source: &source,
            merge_bases: &merge_bases,
            threads_by_key: &threads_by_key,
            active_creations: &active_creations,
        };
        let mut worktrees = Vec::with_capacity(verified_entries.len());
        let mut probe_targets = Vec::with_capacity(verified_entries.len());
        let mut seen_keys = HashSet::with_capacity(verified_entries.len());
        for candidate in verified_entries {
            let (info, target) = self.build_metadata_entry(&ctx, candidate);
            seen_keys.insert(normalize_identity_key(&info.path));
            if let Some(probe_target) = target {
                probe_targets.push(probe_target);
            }
            worktrees.push(info);
        }
        append_in_flight_creation_entries(
            workspace_id,
            &active_creations,
            &managed_roots,
            &mut seen_keys,
            &mut worktrees,
        );

        Ok((
            ManagedWorktreeListResult {
                workspace_id,
                is_git_repo: true,
                worktrees,
            },
            probe_targets,
        ))
    }

    /// Async phase 2 probing: runs cancellable dirty status and `.gitmodules`-scoped submodule
    /// detection with service-bounded concurrency, emitting completion updates in any order.
    pub async fn stream_worktree_probes<F>(
        &self,
        workspace_id: Uuid,
        request_seq: u32,
        targets: Vec<WorktreeProbeTarget>,
        cancel: CancellationToken,
        mut on_update: F,
    ) where
        F: FnMut(WorktreeProbeUpdate) -> bool,
    {
        let mut probes = stream::iter(targets)
            .map(|target| {
                let service = self.clone();
                let cancel = cancel.clone();
                async move {
                    if cancel.is_cancelled() {
                        return None;
                    }
                    service
                        .probe_single_worktree(workspace_id, request_seq, target, cancel)
                        .await
                }
            })
            .buffer_unordered(WORKTREE_PROBE_CONCURRENCY);

        while let Some(maybe_update) = probes.next().await {
            if cancel.is_cancelled() {
                break;
            }
            if let Some(update) = maybe_update
                && !on_update(update)
            {
                break;
            }
        }
    }

    /// Probes dirty counts and initialized submodules for one verified on-disk worktree under the
    /// service-wide probe semaphore, always emitting a clearing update on non-cancelled failure.
    async fn probe_single_worktree(
        &self,
        workspace_id: Uuid,
        request_seq: u32,
        target: WorktreeProbeTarget,
        cancel: CancellationToken,
    ) -> Option<WorktreeProbeUpdate> {
        let _permit = tokio::select! {
            biased;
            _ = cancel.cancelled() => return None,
            permit = Arc::clone(&self.inner.probe_semaphore).acquire_owned() => permit.ok()?,
        };
        let cli = Arc::clone(&self.inner.cli);
        let fallback_path = target.path.clone();
        let probe_cancel = cancel.clone();
        let result = self
            .run_blocking("worktree probe entry failed", move || {
                let dirty = probe_dirty_status_cancellable(
                    &cli,
                    &target.worktree_toplevel,
                    Some(&probe_cancel),
                )
                .ok();
                let has_submodules =
                    detect_initialized_submodules(&cli, &target.worktree_toplevel, &target.git_dir);
                let merged_into_target = if probe_cancel.is_cancelled() {
                    false
                } else {
                    target.branch.as_deref().is_some_and(|branch| {
                        is_branch_merged_read_only(
                            &cli,
                            &target.checkout_root,
                            &target.git_common_dir,
                            branch,
                        )
                    })
                };
                Ok(WorktreeProbeUpdate {
                    workspace_id,
                    request_seq,
                    path: target.path,
                    dirty,
                    has_submodules,
                    merged_into_target,
                })
            })
            .await;
        if cancel.is_cancelled() {
            return None;
        }
        Some(result.unwrap_or(WorktreeProbeUpdate {
            workspace_id,
            request_seq,
            path: fallback_path,
            dirty: None,
            has_submodules: false,
            merged_into_target: false,
        }))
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

    /// Filters porcelain entries to managed roots and verifies bidirectional Git ownership in one blocking pass.
    async fn verify_porcelain_entries(
        &self,
        workspace_path: &Path,
        source: &SourceRepo,
        managed_roots: &[PathBuf],
        entries: Vec<PorcelainWorktree>,
    ) -> Result<Vec<VerifiedPorcelainCandidate>, RuntimeError> {
        let ws_path = workspace_path.to_path_buf();
        let relative_subdir = source.relative_subdir.clone();
        let roots = managed_roots.to_vec();
        self.run_blocking("worktree verify entries failed", move || {
            let mut verified = Vec::new();
            for entry in entries.into_iter().filter(|entry| !entry.bare) {
                let exists_on_disk = !entry.prunable && entry.path.is_dir();
                let canonical_candidate = if exists_on_disk {
                    pamu_platform::paths::canonicalize_normalized(&entry.path)
                        .unwrap_or_else(|_| entry.path.clone())
                } else {
                    entry.path.clone()
                };
                let Some((bucket, repo_name)) =
                    extract_managed_worktree_parts(&canonical_candidate, &roots)
                else {
                    continue;
                };
                if !exists_on_disk {
                    let execution_path = match relative_subdir.as_deref() {
                        Some(subdir) => canonical_candidate.join(subdir),
                        None => canonical_candidate.clone(),
                    };
                    verified.push(VerifiedPorcelainCandidate {
                        entry,
                        bucket,
                        repo_name,
                        exists_on_disk: false,
                        verified_path: canonical_candidate,
                        execution_path,
                        git_dir: None,
                    });
                    continue;
                }
                let Some(linked) = crate::workspace::verify_linked_git_worktree_for_cleanup(
                    &ws_path,
                    &canonical_candidate,
                ) else {
                    continue;
                };
                verified.push(VerifiedPorcelainCandidate {
                    entry,
                    bucket,
                    repo_name,
                    exists_on_disk: true,
                    verified_path: linked.worktree_toplevel,
                    execution_path: linked.execution_path,
                    git_dir: Some(linked.git_dir),
                });
            }
            Ok(verified)
        })
        .await
    }

    /// Assembles one metadata-phase `ManagedWorktreeInfo` row and optional async probe target.
    fn build_metadata_entry(
        &self,
        ctx: &MetadataBuildContext<'_>,
        candidate: VerifiedPorcelainCandidate,
    ) -> (ManagedWorktreeInfo, Option<WorktreeProbeTarget>) {
        let thread_refs = lookup_thread_refs_for_worktree(
            ctx.threads_by_key,
            &candidate.entry.path,
            &candidate.verified_path,
        );
        let path_str = candidate.verified_path.to_string_lossy().into_owned();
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

        let health = classify_worktree_health(
            &candidate.entry,
            candidate.exists_on_disk,
            active_op_id,
            &thread_refs,
        );
        let merge_base = candidate
            .entry
            .branch
            .as_deref()
            .and_then(|branch| ctx.merge_bases.get(branch))
            .cloned();
        let exec_str = candidate.execution_path.to_string_lossy().into_owned();
        let exec_key = normalize_identity_key(&exec_str);
        let terminal_count = self
            .inner
            .terminals
            .count_for_execution_root(ctx.workspace_id, &exec_key);
        let probe_target = candidate.git_dir.map(|git_dir| WorktreeProbeTarget {
            path: path_str.clone(),
            worktree_toplevel: candidate.verified_path,
            git_dir,
            checkout_root: ctx.source.checkout_root.clone(),
            git_common_dir: ctx.source.git_common_dir.clone(),
            branch: candidate.entry.branch.clone(),
        });
        let probe_pending = probe_target.is_some();

        let info = ManagedWorktreeInfo {
            workspace_id: ctx.workspace_id,
            path: path_str,
            execution_path: exec_str,
            execution_root_key: exec_key,
            bucket: candidate.bucket,
            repo_name: candidate.repo_name,
            branch: candidate.entry.branch,
            head_oid: candidate.entry.head_oid,
            merge_base,
            health,
            locked: candidate.entry.locked,
            lock_reason: candidate.entry.lock_reason,
            prunable: candidate.entry.prunable || !candidate.exists_on_disk,
            prunable_reason: candidate.entry.prunable_reason,
            has_submodules: false,
            dirty: None,
            merged_into_target: false,
            probe_pending,
            threads: thread_refs,
            active_operation_id: active_op_id,
            terminal_count,
        };
        (info, probe_target)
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
                let real = pamu_platform::paths::canonicalize_normalized(&entry.path)
                    .unwrap_or_else(|_| entry.path.clone());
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
            merged_into_target: false,
            probe_pending: false,
            threads: Vec::new(),
            active_operation_id: Some(creation.operation_id),
            terminal_count: 0,
        });
    }
}

/// Looks up preloaded thread references matching either the raw porcelain path or canonicalized path.
fn lookup_thread_refs_for_worktree(
    threads_by_key: &HashMap<String, Vec<ManagedWorktreeThreadRef>>,
    raw_path: &Path,
    verified_path: &Path,
) -> Vec<ManagedWorktreeThreadRef> {
    let raw_key = normalize_identity_key(&raw_path.to_string_lossy());
    let verified_key = normalize_identity_key(&verified_path.to_string_lossy());
    if raw_key == verified_key {
        return threads_by_key
            .get(&verified_key)
            .cloned()
            .unwrap_or_default();
    }
    let mut merged = Vec::new();
    let mut seen = HashSet::new();
    for key in [&verified_key, &raw_key] {
        if let Some(items) = threads_by_key.get(key) {
            for item in items {
                if seen.insert(item.thread_id) {
                    merged.push(item.clone());
                }
            }
        }
    }
    merged.sort_by(|a, b| {
        b.updated_at
            .cmp(&a.updated_at)
            .then_with(|| b.thread_id.cmp(&a.thread_id))
    });
    merged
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
