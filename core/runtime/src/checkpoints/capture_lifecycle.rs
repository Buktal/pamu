//! Automatic pre-turn (`before`) and post-turn (`after`) checkpoint capture lifecycle,
//! consecutive baseline timeout backoff, 64-checkpoint FIFO pruning, and thread/workspace
//! hidden Git ref + scratch capture index cleanup.

use std::{
    collections::{HashMap, HashSet},
    path::{Path, PathBuf},
    sync::Arc,
};

use uuid::Uuid;

use crate::{
    RuntimeError,
    error::CheckpointError,
    model::TurnStatus,
    storage::{StoredCheckpointRef, StoredTurnCheckpoint},
    support::now_epoch_millis,
    workspace::normalize_identity_key,
};

use super::{
    attribution::{ComputedTurnChanges, TurnChangesInput, compute_turn_changes},
    capture_index::{remove_capture_indexes_for_cwd, remove_capture_indexes_for_scopes},
    diff_ops::{delete_checkpoint_refs, list_checkpoint_refs},
    git_capture::{
        CaptureOutcome, CaptureSnapshotRequest, CapturedSnapshot, capture_checkpoint_snapshot,
    },
    service::{BASELINE_TIMEOUT_BACKOFF_THRESHOLD, CheckpointService},
    types::{
        CHECKPOINT_REFS_PREFIX, CheckpointStatus, TurnCheckpointSummary, after_ref_name,
        before_ref_name, thread_ref_prefix,
    },
};

/// Context carried while persisting a pre-turn `before` checkpoint capture outcome.
struct BeforeCaptureContext {
    thread_id: Uuid,
    turn_id: Uuid,
    workspace_id: Option<Uuid>,
    execution_root: String,
    root_key: String,
    now_ms: i64,
}

/// Parameters for persisting a status-only `StoredTurnCheckpoint` without Git ref coordinates.
struct StatusCheckpointInput {
    thread_id: Uuid,
    turn_id: Uuid,
    workspace_id: Option<Uuid>,
    execution_root: String,
    status: CheckpointStatus,
    error_code: Option<String>,
    error_message: Option<String>,
    now_ms: i64,
}

impl StatusCheckpointInput {
    /// Converts this status-only input into a persistable `StoredTurnCheckpoint` row.
    fn into_record(self) -> StoredTurnCheckpoint {
        StoredTurnCheckpoint {
            turn_id: self.turn_id,
            thread_id: self.thread_id,
            workspace_id: self.workspace_id,
            execution_root: self.execution_root,
            repo_root: None,
            status: self.status,
            before_ref: None,
            before_commit: None,
            before_head: None,
            after_ref: None,
            after_commit: None,
            after_head: None,
            files: Vec::new(),
            total_files: 0,
            total_additions: 0,
            total_deletions: 0,
            error_code: self.error_code,
            error_message: self.error_message,
            restored_at: None,
            created_at: self.now_ms,
            updated_at: self.now_ms,
        }
    }
}

impl CheckpointService {
    /// Captures the pre-turn `before` baseline snapshot under the configured 5-second budget.
    pub(super) async fn handle_capture_before(
        &self,
        thread_id: Uuid,
        turn_id: Uuid,
        workspace_id: Option<Uuid>,
        execution_root: PathBuf,
    ) {
        let exec_str = execution_root.to_string_lossy().into_owned();
        let root_key = normalize_identity_key(&exec_str);
        let now_ms = now_epoch_millis();

        if self.is_in_timeout_backoff(&root_key) {
            self.persist_status_checkpoint(StatusCheckpointInput {
                thread_id,
                turn_id,
                workspace_id,
                execution_root: exec_str,
                status: CheckpointStatus::SkippedTimeout,
                error_code: Some("checkpoint_baseline_timeout_backoff".into()),
                error_message: Some(
                    "Consecutive baseline captures timed out for this execution root; checkpoint skipped temporarily."
                        .into(),
                ),
                now_ms,
            })
            .await;
            return;
        }

        let request = CaptureSnapshotRequest {
            cwd: execution_root,
            checkpoint_ref: before_ref_name(thread_id, turn_id),
            scope_key: thread_id.to_string(),
            timeout: self.inner.policy.baseline_timeout,
        };
        let cli = Arc::clone(&self.inner.cli);
        let index_policy = self.inner.policy.capture_index_policy();
        let capture_result = self
            .run_blocking("checkpoint before capture failed", move || {
                capture_checkpoint_snapshot(&cli, &request, index_policy)
            })
            .await;

        self.record_before_capture_outcome(
            BeforeCaptureContext {
                thread_id,
                turn_id,
                workspace_id,
                execution_root: exec_str,
                root_key,
                now_ms,
            },
            capture_result,
        )
        .await;
    }

    /// Persists the `before` snapshot outcome (`capturing`, `non_git`, `skipped_timeout`, or `error`).
    async fn record_before_capture_outcome(
        &self,
        ctx: BeforeCaptureContext,
        capture_result: Result<CaptureOutcome, RuntimeError>,
    ) {
        match capture_result {
            Ok(CaptureOutcome::NonGit) => {
                self.record_timeout_reset(&ctx.root_key);
                self.persist_status_checkpoint(StatusCheckpointInput {
                    thread_id: ctx.thread_id,
                    turn_id: ctx.turn_id,
                    workspace_id: ctx.workspace_id,
                    execution_root: ctx.execution_root,
                    status: CheckpointStatus::NonGit,
                    error_code: None,
                    error_message: None,
                    now_ms: ctx.now_ms,
                })
                .await;
            }
            Ok(CaptureOutcome::Captured(snap)) => {
                self.record_timeout_reset(&ctx.root_key);
                self.inner
                    .before_timestamps
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner())
                    .insert(ctx.turn_id, snap.captured_at_secs);
                let record = StoredTurnCheckpoint {
                    turn_id: ctx.turn_id,
                    thread_id: ctx.thread_id,
                    workspace_id: ctx.workspace_id,
                    execution_root: ctx.execution_root,
                    repo_root: Some(snap.repo_root.to_string_lossy().into_owned()),
                    status: CheckpointStatus::Capturing,
                    before_ref: Some(snap.ref_name),
                    before_commit: Some(snap.commit_oid),
                    before_head: snap.head_oid,
                    after_ref: None,
                    after_commit: None,
                    after_head: None,
                    files: Vec::new(),
                    total_files: 0,
                    total_additions: 0,
                    total_deletions: 0,
                    error_code: None,
                    error_message: None,
                    restored_at: None,
                    created_at: ctx.now_ms,
                    updated_at: ctx.now_ms,
                };
                let _ = self
                    .inner
                    .runtime
                    .upsert_turn_checkpoint_and_broadcast(&record, false)
                    .await;
            }
            Err(err) if is_timeout_error(&err) => {
                self.record_timeout_increment(&ctx.root_key);
                self.persist_status_checkpoint(StatusCheckpointInput {
                    thread_id: ctx.thread_id,
                    turn_id: ctx.turn_id,
                    workspace_id: ctx.workspace_id,
                    execution_root: ctx.execution_root,
                    status: CheckpointStatus::SkippedTimeout,
                    error_code: Some("checkpoint_baseline_timeout".into()),
                    error_message: Some(
                        "Pre-turn baseline capture timed out; checkpoint skipped for this turn."
                            .into(),
                    ),
                    now_ms: ctx.now_ms,
                })
                .await;
            }
            Err(err) => {
                self.persist_status_checkpoint(StatusCheckpointInput {
                    thread_id: ctx.thread_id,
                    turn_id: ctx.turn_id,
                    workspace_id: ctx.workspace_id,
                    execution_root: ctx.execution_root,
                    status: CheckpointStatus::Error,
                    error_code: Some(err.code().as_str().to_string()),
                    error_message: Some(err.summary().to_string()),
                    now_ms: ctx.now_ms,
                })
                .await;
            }
        }
    }

    /// Persists a status-only checkpoint record (without Git refs) and broadcasts `TurnCheckpointUpdated`.
    async fn persist_status_checkpoint(&self, input: StatusCheckpointInput) {
        let record = input.into_record();
        let _ = self
            .inner
            .runtime
            .upsert_turn_checkpoint_and_broadcast(&record, true)
            .await;
    }

    /// Captures the post-turn `after` snapshot, attributes changes, clears empty refs, prunes FIFO,
    /// and returns `(turn_id, summary)` updates for synchronous broadcast right after terminal `TurnState`.
    pub(super) async fn handle_capture_after(
        &self,
        thread_id: Uuid,
        turn_id: Uuid,
        _terminal_status: TurnStatus,
    ) -> Vec<(Uuid, TurnCheckpointSummary)> {
        let Ok(Some(existing)) = self.inner.runtime.turn_checkpoint(thread_id, turn_id).await
        else {
            return Vec::new();
        };
        let root_key = normalize_identity_key(&existing.execution_root);

        if existing.status == CheckpointStatus::SkippedTimeout {
            self.probe_timeout_backoff_recovery(&existing.execution_root, &root_key, thread_id)
                .await;
            return Vec::new();
        }
        if existing.status != CheckpointStatus::Capturing {
            return Vec::new();
        }
        let before_captured_at_secs = self
            .inner
            .before_timestamps
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .remove(&turn_id);
        let Some(before_commit) = existing.before_commit.clone() else {
            return Vec::new();
        };
        let after_ref = after_ref_name(thread_id, turn_id);
        let outcome = self
            .capture_after_and_attribute(
                &existing,
                &before_commit,
                &after_ref,
                before_captured_at_secs,
            )
            .await;
        self.apply_after_capture_outcome(existing, &root_key, after_ref, outcome)
            .await
    }

    /// Executes blocking `after` snapshot capture, turn change attribution, and zero-change ref deletion.
    async fn capture_after_and_attribute(
        &self,
        existing: &StoredTurnCheckpoint,
        before_commit: &str,
        after_ref: &str,
        before_captured_at_secs: Option<i64>,
    ) -> Result<Option<(CapturedSnapshot, ComputedTurnChanges)>, RuntimeError> {
        let request = CaptureSnapshotRequest {
            cwd: PathBuf::from(&existing.execution_root),
            checkpoint_ref: after_ref.to_string(),
            scope_key: existing.thread_id.to_string(),
            timeout: self.inner.policy.git_op_timeout,
        };
        let cli = Arc::clone(&self.inner.cli);
        let index_policy = self.inner.policy.capture_index_policy();
        let before_commit = before_commit.to_string();
        let before_head = existing.before_head.clone();
        let before_ref = existing.before_ref.clone();

        self.run_blocking("checkpoint after capture failed", move || {
            match capture_checkpoint_snapshot(&cli, &request, index_policy)? {
                CaptureOutcome::NonGit => Ok(None),
                CaptureOutcome::Captured(snap) => {
                    let changes = compute_turn_changes(
                        &cli,
                        &TurnChangesInput {
                            cwd: &snap.repo_root,
                            before_commit: &before_commit,
                            after_commit: &snap.commit_oid,
                            before_head: before_head.as_deref(),
                            after_head: snap.head_oid.as_deref(),
                            before_captured_at_secs,
                        },
                    )?;
                    if changes.total_files == 0 {
                        let mut refs = vec![snap.ref_name.clone()];
                        if let Some(b_ref) = before_ref {
                            refs.push(b_ref);
                        }
                        let _ = delete_checkpoint_refs(&cli, &snap.repo_root, &refs);
                    }
                    Ok(Some((snap, changes)))
                }
            }
        })
        .await
    }

    /// Persists the final post-turn checkpoint record (`ready`, `empty`, `non_git`, or `error`),
    /// runs 64-checkpoint FIFO pruning when `ready`, and returns deferred broadcast summaries.
    async fn apply_after_capture_outcome(
        &self,
        mut record: StoredTurnCheckpoint,
        root_key: &str,
        after_ref: String,
        outcome: Result<Option<(CapturedSnapshot, ComputedTurnChanges)>, RuntimeError>,
    ) -> Vec<(Uuid, TurnCheckpointSummary)> {
        let thread_id = record.thread_id;
        let now_ms = now_epoch_millis();
        let mut should_prune = false;

        match outcome {
            Ok(None) => {
                self.record_timeout_reset(root_key);
                record.status = CheckpointStatus::NonGit;
                record.before_ref = None;
                record.before_commit = None;
            }
            Ok(Some((snap, changes))) if changes.total_files == 0 => {
                self.record_timeout_reset(root_key);
                record.repo_root = Some(snap.repo_root.to_string_lossy().into_owned());
                record.status = CheckpointStatus::Empty;
                record.before_ref = None;
                record.before_commit = None;
                record.after_ref = None;
                record.after_commit = None;
                record.after_head = snap.head_oid;
                record.files = Vec::new();
                record.total_files = 0;
                record.total_additions = 0;
                record.total_deletions = 0;
                record.error_code = None;
                record.error_message = None;
            }
            Ok(Some((snap, changes))) => {
                self.record_timeout_reset(root_key);
                record.repo_root = Some(snap.repo_root.to_string_lossy().into_owned());
                record.status = CheckpointStatus::Ready;
                record.after_ref = Some(snap.ref_name);
                record.after_commit = Some(snap.commit_oid);
                record.after_head = snap.head_oid;
                record.files = changes.files;
                record.total_files = changes.total_files;
                record.total_additions = changes.total_additions;
                record.total_deletions = changes.total_deletions;
                record.error_code = None;
                record.error_message = None;
                should_prune = true;
            }
            Err(err) => {
                if let Some(repo_root) = record.repo_root.clone()
                    && let Some(b_ref) = record.before_ref.clone()
                {
                    let cli = Arc::clone(&self.inner.cli);
                    let _ = self
                        .run_blocking("checkpoint error cleanup", move || {
                            let _ = delete_checkpoint_refs(
                                &cli,
                                Path::new(&repo_root),
                                &[b_ref, after_ref],
                            );
                            Ok(())
                        })
                        .await;
                }
                record.status = CheckpointStatus::Error;
                record.before_ref = None;
                record.after_ref = None;
                record.error_code = Some(err.code().as_str().to_string());
                record.error_message = Some(err.summary().to_string());
            }
        }
        record.updated_at = now_ms;
        let mut broadcasts = Vec::new();
        if self
            .inner
            .runtime
            .upsert_turn_checkpoint_and_broadcast(&record, false)
            .await
            .is_ok()
        {
            broadcasts.push((record.turn_id, record.to_summary()));
        }
        if should_prune {
            broadcasts.extend(self.prune_thread_checkpoints_if_needed(thread_id).await);
        }
        broadcasts
    }

    /// Probes whether an execution root in consecutive-timeout backoff has recovered on terminal turn settle.
    async fn probe_timeout_backoff_recovery(
        &self,
        execution_root: &str,
        root_key: &str,
        thread_id: Uuid,
    ) {
        let probe_ref = format!(
            "{}/probe-{}",
            thread_ref_prefix(thread_id).trim_end_matches('/'),
            Uuid::new_v4()
        );
        let request = CaptureSnapshotRequest {
            cwd: PathBuf::from(execution_root),
            checkpoint_ref: probe_ref.clone(),
            scope_key: thread_id.to_string(),
            timeout: self.inner.policy.baseline_timeout,
        };
        let cli = Arc::clone(&self.inner.cli);
        let index_policy = self.inner.policy.capture_index_policy();
        let ok = self
            .run_blocking("checkpoint timeout recovery probe", move || {
                match capture_checkpoint_snapshot(&cli, &request, index_policy)? {
                    CaptureOutcome::Captured(snap) => {
                        let _ = delete_checkpoint_refs(&cli, &snap.repo_root, &[probe_ref]);
                        Ok(true)
                    }
                    CaptureOutcome::NonGit => Ok(true),
                }
            })
            .await
            .unwrap_or(false);
        if ok {
            self.record_timeout_reset(root_key);
        }
    }

    /// Cleans up an orphaned `before` snapshot when a turn was cancelled before provider dispatch.
    pub(super) async fn handle_abort_before(&self, thread_id: Uuid, turn_id: Uuid) {
        self.inner
            .before_timestamps
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .remove(&turn_id);
        let Ok(Some(mut existing)) = self.inner.runtime.turn_checkpoint(thread_id, turn_id).await
        else {
            return;
        };
        if existing.status != CheckpointStatus::Capturing {
            return;
        }
        if let Some(repo_root) = existing.repo_root.clone()
            && let Some(b_ref) = existing.before_ref.clone()
        {
            let cli = Arc::clone(&self.inner.cli);
            let _ = self
                .run_blocking("checkpoint abort_before ref delete", move || {
                    let _ = delete_checkpoint_refs(&cli, Path::new(&repo_root), &[b_ref]);
                    Ok(())
                })
                .await;
        }
        existing.status = CheckpointStatus::Empty;
        existing.before_ref = None;
        existing.before_commit = None;
        existing.updated_at = now_epoch_millis();
        let _ = self
            .inner
            .runtime
            .upsert_turn_checkpoint_and_broadcast(&existing, false)
            .await;
    }

    /// Enforces `policy.max_checkpoints_per_thread` (default 64) by deleting the oldest hidden refs FIFO
    /// and returning updated `pruned` summaries for deferred broadcast.
    async fn prune_thread_checkpoints_if_needed(
        &self,
        thread_id: Uuid,
    ) -> Vec<(Uuid, TurnCheckpointSummary)> {
        let Ok(all_rows) = self.inner.runtime.list_thread_checkpoints(thread_id).await else {
            return Vec::new();
        };
        let retain_limit = self.inner.policy.max_checkpoints_per_thread;
        let retained: Vec<&StoredTurnCheckpoint> = all_rows
            .iter()
            .filter(|row| {
                matches!(
                    row.status,
                    CheckpointStatus::Ready
                        | CheckpointStatus::PartiallyRestored
                        | CheckpointStatus::Restored
                ) && (row.before_ref.is_some() || row.after_ref.is_some())
            })
            .collect();
        if retained.len() <= retain_limit {
            return Vec::new();
        }

        let overflow = &retained[retain_limit..];
        let mut refs_by_repo: HashMap<PathBuf, Vec<String>> = HashMap::new();
        let mut pruned_turn_ids = Vec::with_capacity(overflow.len());
        for row in overflow {
            pruned_turn_ids.push(row.turn_id);
            if let Some(repo_root) = row.repo_root.as_deref() {
                let entry = refs_by_repo.entry(PathBuf::from(repo_root)).or_default();
                if let Some(b_ref) = &row.before_ref {
                    entry.push(b_ref.clone());
                }
                if let Some(a_ref) = &row.after_ref {
                    entry.push(a_ref.clone());
                }
            }
        }

        let cli = Arc::clone(&self.inner.cli);
        let _ = self
            .run_blocking("checkpoint fifo prune refs", move || {
                for (repo_root, refs) in refs_by_repo {
                    if repo_root.is_dir() {
                        let _ = delete_checkpoint_refs(&cli, &repo_root, &refs);
                    }
                }
                Ok(())
            })
            .await;

        self.inner
            .runtime
            .mark_turn_checkpoints_pruned(thread_id, &pruned_turn_ids, now_epoch_millis())
            .await
            .unwrap_or_default()
    }

    /// Batch-deletes all hidden Git refs and scratch capture indexes owned by `thread_ids`.
    pub(super) async fn handle_cleanup_threads(
        &self,
        thread_ids: Vec<Uuid>,
        collected_refs: Vec<StoredCheckpointRef>,
    ) {
        let cli = Arc::clone(&self.inner.cli);
        let _ = self
            .run_blocking("checkpoint thread cleanup", move || {
                let mut refs_by_repo: HashMap<PathBuf, HashSet<String>> = HashMap::new();
                for item in collected_refs {
                    refs_by_repo
                        .entry(PathBuf::from(item.repo_root))
                        .or_default()
                        .insert(item.ref_name);
                }
                let scopes: Vec<String> = thread_ids.iter().map(Uuid::to_string).collect();
                for (repo_root, mut refs) in refs_by_repo {
                    if !repo_root.is_dir() {
                        continue;
                    }
                    for &thread_id in &thread_ids {
                        if let Ok(extra) =
                            list_checkpoint_refs(&cli, &repo_root, &thread_ref_prefix(thread_id))
                        {
                            refs.extend(extra);
                        }
                    }
                    let ref_list: Vec<String> = refs.into_iter().collect();
                    let _ = delete_checkpoint_refs(&cli, &repo_root, &ref_list);
                    if let Ok(resolved) = cli.resolve_repository(&repo_root) {
                        remove_capture_indexes_for_scopes(&resolved.git_common_dir, &scopes);
                    }
                }
                Ok(())
            })
            .await;
    }

    /// Batch-deletes any hidden Git refs and scratch capture indexes owned by a removed workspace.
    pub(super) async fn handle_cleanup_workspace(
        &self,
        workspace_path: PathBuf,
        collected_refs: Vec<StoredCheckpointRef>,
    ) {
        if collected_refs.is_empty() && !workspace_path.is_dir() {
            return;
        }
        let cli = Arc::clone(&self.inner.cli);
        let _ = self
            .run_blocking("checkpoint workspace cleanup", move || {
                let mut refs_by_repo: HashMap<PathBuf, Vec<String>> = HashMap::new();
                let mut scopes_by_repo: HashMap<PathBuf, HashSet<String>> = HashMap::new();
                for item in collected_refs {
                    let repo = PathBuf::from(item.repo_root);
                    if let Some(scope) = scope_from_checkpoint_ref(&item.ref_name) {
                        scopes_by_repo
                            .entry(repo.clone())
                            .or_default()
                            .insert(scope.to_string());
                    }
                    refs_by_repo.entry(repo).or_default().push(item.ref_name);
                }
                for (repo_root, refs) in refs_by_repo {
                    if !repo_root.is_dir() {
                        continue;
                    }
                    let _ = delete_checkpoint_refs(&cli, &repo_root, &refs);
                    if let Some(scope_set) = scopes_by_repo.remove(&repo_root)
                        && !scope_set.is_empty()
                        && let Ok(resolved) = cli.resolve_repository(&repo_root)
                    {
                        let scopes: Vec<String> = scope_set.into_iter().collect();
                        remove_capture_indexes_for_scopes(&resolved.git_common_dir, &scopes);
                    }
                }
                if workspace_path.is_dir()
                    && let Ok(resolved) = cli.resolve_repository(&workspace_path)
                {
                    remove_capture_indexes_for_cwd(&resolved.git_common_dir, &workspace_path);
                }
                Ok(())
            })
            .await;
    }

    /// Returns whether `root_key` has hit the consecutive baseline timeout backoff threshold.
    fn is_in_timeout_backoff(&self, root_key: &str) -> bool {
        self.inner
            .consecutive_timeouts
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .get(root_key)
            .copied()
            .unwrap_or(0)
            >= BASELINE_TIMEOUT_BACKOFF_THRESHOLD
    }

    /// Increments the consecutive baseline timeout count for `root_key`.
    fn record_timeout_increment(&self, root_key: &str) {
        let mut map = self
            .inner
            .consecutive_timeouts
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let counter = map.entry(root_key.to_string()).or_insert(0);
        *counter = counter.saturating_add(1);
    }

    /// Resets the consecutive baseline timeout backoff counter for `root_key`.
    fn record_timeout_reset(&self, root_key: &str) {
        self.inner
            .consecutive_timeouts
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .remove(root_key);
    }
}

/// Extracts the owning thread scope key from a hidden ref `refs/pamu/checkpoints/<scope>/...`.
fn scope_from_checkpoint_ref(ref_name: &str) -> Option<&str> {
    ref_name
        .strip_prefix(CHECKPOINT_REFS_PREFIX)?
        .strip_prefix('/')?
        .split('/')
        .next()
        .filter(|scope| !scope.is_empty())
}

/// Returns whether `error` represents a checkpoint Git subprocess or deadline timeout.
fn is_timeout_error(error: &RuntimeError) -> bool {
    matches!(error, RuntimeError::Checkpoint(CheckpointError::Timeout(_)))
}
