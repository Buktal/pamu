//! Core `CheckpointService` handle, configurable `CheckpointPolicy`, in-flight restore barrier
//! registry, runtime lifecycle hook adapters, and exit-summary integration.

use std::{
    collections::HashMap,
    future::Future,
    path::PathBuf,
    pin::Pin,
    sync::{Arc, Mutex as StdMutex, Weak},
    time::Duration,
};

use pamu_provider_api::TurnStatus;
use tokio::sync::Notify;
use uuid::Uuid;

use crate::{
    AgentRuntime, RuntimeError,
    error::CheckpointError,
    git::{
        cli::{GitCli, run_git_blocking},
        locks::GitLockCoordinator,
    },
    model::{ExitBlockerSource, RuntimeExitSummary},
    runtime::{CheckpointHookFuture, CheckpointLifecycleHook, PostTurnAfterGuard},
    storage::StoredCheckpointRef,
    workspace::normalize_identity_key,
    worktrees::WorktreeRemovalGate,
};

use super::{
    backoff::TimeoutBackoffTracker,
    types::{
        ActiveCheckpointRestoreSummary, CHECKPOINT_BASELINE_TIMEOUT_MS, CHECKPOINT_DIFF_MAX_BYTES,
        CHECKPOINT_GIT_OP_TIMEOUT_MS, MAX_CHECKPOINTS_PER_THREAD,
    },
};

/// Number of consecutive pre-turn baseline timeouts on one execution root before temporary backoff triggers.
pub(super) const BASELINE_TIMEOUT_BACKOFF_THRESHOLD: u32 = 2;

/// Upper bound on distinct execution roots tracked in `timeout_backoff` LRU cache.
pub(super) const MAX_CONSECUTIVE_TIMEOUT_ROOTS: usize = 128;

/// Maximum bounded wait for an in-flight checkpoint restore to finish during runtime shutdown.
const SHUTDOWN_RESTORE_DRAIN_BUDGET: Duration = Duration::from_secs(4);

/// Configurable timeouts and retention upper bounds injected when constructing `CheckpointService`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct CheckpointPolicy {
    pub baseline_timeout: Duration,
    pub git_op_timeout: Duration,
    pub max_checkpoints_per_thread: usize,
    pub diff_max_bytes: usize,
}

impl Default for CheckpointPolicy {
    /// Builds the ADR 0012 production policy (5s baseline, 30s Git op, 64/thread, 8 MiB diff).
    fn default() -> Self {
        Self {
            baseline_timeout: Duration::from_millis(CHECKPOINT_BASELINE_TIMEOUT_MS),
            git_op_timeout: Duration::from_millis(CHECKPOINT_GIT_OP_TIMEOUT_MS),
            max_checkpoints_per_thread: MAX_CHECKPOINTS_PER_THREAD,
            diff_max_bytes: CHECKPOINT_DIFF_MAX_BYTES,
        }
    }
}

/// Active in-flight restore/rollback entry registered for concurrency exclusion and exit barriers.
#[derive(Clone, Debug)]
pub(super) struct ActiveRestoreEntry {
    pub tx_id: Uuid,
    pub thread_id: Uuid,
    pub target_turn_id: Uuid,
    pub execution_root: String,
    pub execution_root_key: String,
    pub selected_file_count: u32,
}

/// In-memory registry of active checkpoint restore operations with shutdown drain notification.
#[derive(Default)]
pub(super) struct ActiveRestoreRegistry {
    entries: StdMutex<HashMap<Uuid, ActiveRestoreEntry>>,
    drained: Notify,
}

/// RAII guard unregistering an active checkpoint restore entry when the operation completes or fails.
pub(super) struct ActiveRestoreGuard {
    registry: Arc<ActiveRestoreRegistry>,
    tx_id: Uuid,
}

impl Drop for ActiveRestoreGuard {
    /// Removes the restore entry and notifies shutdown drain waiters when all restores settle.
    fn drop(&mut self) {
        let empty = {
            let mut guard = self.registry.entries.lock().expect("lock poisoned");
            guard.remove(&self.tx_id);
            guard.is_empty()
        };
        if empty {
            self.registry.drained.notify_waiters();
        }
    }
}

impl ActiveRestoreRegistry {
    /// Registers one active restore if no overlapping thread or execution root restore is in flight.
    pub(super) fn try_begin(
        self: &Arc<Self>,
        entry: ActiveRestoreEntry,
    ) -> Result<ActiveRestoreGuard, RuntimeError> {
        let mut guard = self.entries.lock().expect("lock poisoned");
        let conflict = guard.values().any(|existing| {
            existing.thread_id == entry.thread_id
                || roots_overlap(&existing.execution_root_key, &entry.execution_root_key)
        });
        if conflict {
            return Err(RuntimeError::Checkpoint(CheckpointError::RestoreBlocked));
        }
        let tx_id = entry.tx_id;
        guard.insert(tx_id, entry);
        Ok(ActiveRestoreGuard {
            registry: Arc::clone(self),
            tx_id,
        })
    }

    /// Returns whether any active restore currently targets `thread_id` or overlaps `root_key`.
    pub(super) fn has_active_for(&self, thread_id: Uuid, root_key: &str) -> bool {
        let guard = self.entries.lock().expect("lock poisoned");
        guard.values().any(|entry| {
            entry.thread_id == thread_id || roots_overlap(&entry.execution_root_key, root_key)
        })
    }

    /// Returns whether any active restore currently overlaps `root_key`.
    pub(super) fn has_active_for_root(&self, root_key: &str) -> bool {
        let normalized = normalize_identity_key(root_key);
        let guard = self.entries.lock().expect("lock poisoned");
        guard
            .values()
            .any(|entry| roots_overlap(&entry.execution_root_key, &normalized))
    }

    /// Projects all active restores into `ActiveCheckpointRestoreSummary` items for exit/update barriers.
    pub(super) fn exit_summaries(
        &self,
        title_lookup: impl Fn(Uuid) -> Option<String>,
    ) -> Vec<ActiveCheckpointRestoreSummary> {
        let guard = self.entries.lock().expect("lock poisoned");
        let mut out: Vec<ActiveCheckpointRestoreSummary> = guard
            .values()
            .map(|entry| ActiveCheckpointRestoreSummary {
                tx_id: entry.tx_id,
                thread_id: entry.thread_id,
                thread_title: title_lookup(entry.thread_id),
                target_turn_id: entry.target_turn_id,
                execution_root: entry.execution_root.clone(),
                selected_file_count: entry.selected_file_count,
            })
            .collect();
        out.sort_by_key(|item| item.tx_id);
        out
    }

    /// Waits until all active checkpoint restores finish, or returns once `budget` elapses.
    pub(super) async fn wait_until_drained(&self, budget: Duration) {
        let _ = tokio::time::timeout(budget, async {
            loop {
                let notified = self.drained.notified();
                tokio::pin!(notified);
                // Register before locking `entries` so the final Drop cannot race ahead of `.await`.
                notified.as_mut().enable();
                if self.entries.lock().expect("lock poisoned").is_empty() {
                    return;
                }
                notified.await;
            }
        })
        .await;
    }
}

/// Active in-flight post-turn `after` checkpoint capture slot for one thread.
struct InFlightAfterSlot {
    id: Uuid,
    cancel: tokio_util::sync::CancellationToken,
    done: Arc<Notify>,
}

/// Per-thread barrier registry coordinating async post-turn `after` captures against
/// subsequent `capture_before`, restore preview/apply, thread deletion, and shutdown.
#[derive(Default)]
pub(super) struct InFlightAfterRegistry {
    slots: StdMutex<HashMap<Uuid, Vec<InFlightAfterSlot>>>,
    drained: Notify,
}

impl InFlightAfterRegistry {
    /// Synchronously registers one post-turn capture slot with a caller-owned cancellation token.
    pub(super) fn begin_with_cancel(
        self: &Arc<Self>,
        thread_id: Uuid,
        cancel: tokio_util::sync::CancellationToken,
    ) -> PostTurnAfterGuard {
        let id = Uuid::new_v4();
        let done = Arc::new(Notify::new());
        {
            let mut guard = self.slots.lock().expect("lock poisoned");
            guard.entry(thread_id).or_default().push(InFlightAfterSlot {
                id,
                cancel: cancel.clone(),
                done: Arc::clone(&done),
            });
        }
        let registry = Arc::clone(self);
        PostTurnAfterGuard::new(cancel, move || {
            let empty = {
                let mut guard = registry.slots.lock().expect("lock poisoned");
                if let Some(entries) = guard.get_mut(&thread_id) {
                    entries.retain(|slot| slot.id != id);
                    if entries.is_empty() {
                        guard.remove(&thread_id);
                    }
                }
                guard.is_empty()
            };
            done.notify_waiters();
            if empty {
                registry.drained.notify_waiters();
            }
        })
    }

    /// Synchronously registers one post-turn capture slot and returns its RAII release guard.
    pub(super) fn begin(self: &Arc<Self>, thread_id: Uuid) -> PostTurnAfterGuard {
        self.begin_with_cancel(thread_id, tokio_util::sync::CancellationToken::new())
    }

    /// Awaits completion of every currently registered post-turn capture on `thread_id`.
    pub(super) async fn wait_for_thread(&self, thread_id: Uuid) {
        loop {
            let done = {
                let guard = self.slots.lock().expect("lock poisoned");
                guard
                    .get(&thread_id)
                    .and_then(|entries| entries.first())
                    .map(|slot| Arc::clone(&slot.done))
            };
            let Some(done) = done else {
                return;
            };
            let notified = done.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            let still_present = self
                .slots
                .lock()
                .expect("lock poisoned")
                .get(&thread_id)
                .is_some_and(|entries| entries.iter().any(|slot| Arc::ptr_eq(&slot.done, &done)));
            if still_present {
                notified.await;
            }
        }
    }

    /// Cancels all in-flight post-turn captures for `thread_ids` and waits up to `budget` for exit.
    pub(super) async fn cancel_and_wait_threads(&self, thread_ids: &[Uuid], budget: Duration) {
        {
            let guard = self.slots.lock().expect("lock poisoned");
            for thread_id in thread_ids {
                if let Some(entries) = guard.get(thread_id) {
                    for slot in entries {
                        slot.cancel.cancel();
                    }
                }
            }
        }
        let _ = tokio::time::timeout(budget, async {
            for &thread_id in thread_ids {
                self.wait_for_thread(thread_id).await;
            }
        })
        .await;
    }

    /// Cancels all in-flight post-turn captures across all threads and waits up to `budget`.
    pub(super) async fn cancel_all_and_wait(&self, budget: Duration) {
        {
            let guard = self.slots.lock().expect("lock poisoned");
            for entries in guard.values() {
                for slot in entries {
                    slot.cancel.cancel();
                }
            }
        }
        let _ = tokio::time::timeout(budget, async {
            loop {
                let notified = self.drained.notified();
                tokio::pin!(notified);
                notified.as_mut().enable();
                if self.slots.lock().expect("lock poisoned").is_empty() {
                    return;
                }
                notified.await;
            }
        })
        .await;
    }
}

/// Shared interior state backing cloned `CheckpointService` handles.
pub(crate) struct CheckpointServiceInner {
    pub(super) policy: CheckpointPolicy,
    pub(crate) cli: Arc<GitCli>,
    pub(crate) locks: Arc<GitLockCoordinator>,
    pub(super) runtime: AgentRuntime,
    pub(super) removal_gate: Arc<WorktreeRemovalGate>,
    pub(super) active_restores: Arc<ActiveRestoreRegistry>,
    pub(super) in_flight_after: Arc<InFlightAfterRegistry>,
    pub(super) timeout_backoff: TimeoutBackoffTracker,
}

/// Host-independent sibling service owning automatic workspace checkpoint capture,
/// conflict-classified restore previews, bounded unified diffs, and transactional file restore.
#[derive(Clone)]
pub struct CheckpointService {
    pub(crate) inner: Arc<CheckpointServiceInner>,
}

/// Weak `ExitBlockerSource` bridging `AgentRuntime::exit_summary` to `CheckpointService`.
struct ServiceExitProvider {
    weak: Weak<CheckpointServiceInner>,
}

impl ExitBlockerSource for ServiceExitProvider {
    /// Appends exit-barrier summaries for all in-flight checkpoint restores and rollbacks.
    fn collect_blockers(&self, summary: &mut RuntimeExitSummary) {
        let Some(inner) = self.weak.upgrade() else {
            return;
        };
        summary
            .active_checkpoint_restores
            .extend(inner.active_restores.exit_summaries(|_| None));
    }
}

/// Weak `CheckpointLifecycleHook` bridging `AgentRuntime` turn and deletion events to `CheckpointService`.
struct ServiceLifecycleHook {
    weak: Weak<CheckpointServiceInner>,
}

impl CheckpointLifecycleHook for ServiceLifecycleHook {
    /// Synchronously registers an in-flight post-turn `after` barrier slot for `thread_id`.
    fn begin_post_turn_after(&self, thread_id: Uuid, _turn_id: Uuid) -> PostTurnAfterGuard {
        match self.weak.upgrade() {
            Some(inner) => inner.in_flight_after.begin(thread_id),
            None => PostTurnAfterGuard::new(tokio_util::sync::CancellationToken::new(), || {}),
        }
    }

    /// Captures the pre-turn baseline snapshot for a mutating turn.
    fn capture_before(
        &self,
        thread_id: Uuid,
        turn_id: Uuid,
        _workspace_id: Option<Uuid>,
        execution_root: PathBuf,
        cancel: tokio_util::sync::CancellationToken,
    ) -> CheckpointHookFuture<'_, ()> {
        let weak = self.weak.clone();
        Box::pin(async move {
            if let Some(inner) = weak.upgrade() {
                CheckpointService { inner }
                    .handle_capture_before(thread_id, turn_id, execution_root, cancel)
                    .await;
            }
        })
    }

    /// Captures the post-turn snapshot, persists attributed changes, enforces FIFO pruning, and returns deferred broadcasts.
    fn capture_after(
        &self,
        thread_id: Uuid,
        turn_id: Uuid,
        terminal_status: TurnStatus,
        cancel: tokio_util::sync::CancellationToken,
    ) -> CheckpointHookFuture<'_, Vec<(Uuid, super::types::TurnCheckpointSummary)>> {
        let weak = self.weak.clone();
        Box::pin(async move {
            if let Some(inner) = weak.upgrade() {
                CheckpointService { inner }
                    .handle_capture_after(thread_id, turn_id, terminal_status, cancel)
                    .await
            } else {
                Vec::new()
            }
        })
    }

    /// Removes an orphaned pre-turn baseline snapshot when a turn aborts prior to provider launch.
    fn abort_before(&self, thread_id: Uuid, turn_id: Uuid) -> CheckpointHookFuture<'_, ()> {
        let weak = self.weak.clone();
        Box::pin(async move {
            if let Some(inner) = weak.upgrade() {
                CheckpointService { inner }
                    .handle_abort_before(thread_id, turn_id)
                    .await;
            }
        })
    }

    /// Batch-deletes hidden refs and scratch capture indexes owned by deleted threads.
    fn cleanup_threads(
        &self,
        thread_ids: Vec<Uuid>,
        refs: Vec<StoredCheckpointRef>,
    ) -> CheckpointHookFuture<'_, ()> {
        let weak = self.weak.clone();
        Box::pin(async move {
            if let Some(inner) = weak.upgrade() {
                CheckpointService { inner }
                    .handle_cleanup_threads(thread_ids, refs)
                    .await;
            }
        })
    }

    /// Batch-deletes hidden refs and scratch capture indexes owned by a removed workspace.
    fn cleanup_workspace(
        &self,
        workspace_path: PathBuf,
        refs: Vec<StoredCheckpointRef>,
    ) -> CheckpointHookFuture<'_, ()> {
        let weak = self.weak.clone();
        Box::pin(async move {
            if let Some(inner) = weak.upgrade() {
                CheckpointService { inner }
                    .handle_cleanup_workspace(workspace_path, refs)
                    .await;
            }
        })
    }

    /// Reports whether `execution_root` is currently in consecutive-timeout backoff mode.
    fn is_execution_root_in_timeout_backoff(&self, execution_root: &str) -> bool {
        let Some(inner) = self.weak.upgrade() else {
            return false;
        };
        let key = normalize_identity_key(execution_root);
        inner.timeout_backoff.is_in_backoff(&key)
    }

    /// Reports whether any active checkpoint restore currently targets `execution_root_key`.
    fn has_active_restore_for_execution_root(&self, execution_root_key: &str) -> bool {
        let Some(inner) = self.weak.upgrade() else {
            return false;
        };
        inner
            .active_restores
            .has_active_for_root(execution_root_key)
    }
}

impl CheckpointService {
    /// Reports whether any active checkpoint restore currently targets `thread_id` or overlaps `execution_root`.
    pub fn has_active_restore(&self, thread_id: Uuid, execution_root: &std::path::Path) -> bool {
        let root_key = normalize_identity_key(&execution_root.to_string_lossy());
        self.inner
            .active_restores
            .has_active_for(thread_id, &root_key)
    }

    /// Creates a `CheckpointService` wired to shared `cli`, `locks`, `runtime`, and `removal_gate`.
    pub(crate) fn new(
        policy: CheckpointPolicy,
        cli: Arc<GitCli>,
        locks: Arc<GitLockCoordinator>,
        runtime: AgentRuntime,
        removal_gate: Arc<WorktreeRemovalGate>,
    ) -> Self {
        Self {
            inner: Arc::new(CheckpointServiceInner {
                policy,
                cli,
                locks,
                runtime,
                removal_gate,
                active_restores: Arc::new(ActiveRestoreRegistry::default()),
                in_flight_after: Arc::new(InFlightAfterRegistry::default()),
                timeout_backoff: TimeoutBackoffTracker::new(),
            }),
        }
    }

    /// Returns a weak exit-blocker source reporting in-flight restores to `AgentRuntime::exit_summary`.
    pub(crate) fn weak_exit_blocker_source(&self) -> Arc<dyn ExitBlockerSource> {
        Arc::new(ServiceExitProvider {
            weak: Arc::downgrade(&self.inner),
        })
    }

    /// Returns a weak lifecycle hook wired into `AgentRuntime` turn and deletion boundaries.
    pub(crate) fn weak_lifecycle_hook(&self) -> Arc<dyn CheckpointLifecycleHook> {
        Arc::new(ServiceLifecycleHook {
            weak: Arc::downgrade(&self.inner),
        })
    }

    /// Returns a weak async shutdown hook cancelling in-flight captures and waiting for restores/captures to drain.
    pub(crate) fn weak_shutdown_callback(
        &self,
    ) -> impl Fn() -> Pin<Box<dyn Future<Output = ()> + Send>> + Send + Sync + 'static {
        let weak = Arc::downgrade(&self.inner);
        move || {
            let upgraded = weak.upgrade();
            Box::pin(async move {
                if let Some(inner) = upgraded {
                    tokio::join!(
                        inner
                            .timeout_backoff
                            .cancel_all_and_wait_probes(SHUTDOWN_RESTORE_DRAIN_BUDGET),
                        inner
                            .in_flight_after
                            .cancel_all_and_wait(SHUTDOWN_RESTORE_DRAIN_BUDGET),
                    );
                    inner
                        .active_restores
                        .wait_until_drained(SHUTDOWN_RESTORE_DRAIN_BUDGET)
                        .await;
                }
            })
        }
    }

    /// Awaits any in-flight post-turn `after` checkpoint capture for `thread_id`.
    pub(super) async fn wait_for_in_flight_after(&self, thread_id: Uuid) {
        self.inner.in_flight_after.wait_for_thread(thread_id).await;
    }

    /// Cancels and awaits any in-flight post-turn `after` captures for `thread_ids`.
    pub(super) async fn cancel_and_wait_in_flight_after(&self, thread_ids: &[Uuid]) {
        self.inner
            .in_flight_after
            .cancel_and_wait_threads(thread_ids, SHUTDOWN_RESTORE_DRAIN_BUDGET)
            .await;
    }

    /// Removes any consecutive-timeout backoff entries matching or nested under normalized `root_key`.
    pub(crate) fn clear_timeout_backoff_for_root_key(&self, root_key: &str) {
        self.inner.timeout_backoff.clear_for_root_key(root_key);
    }

    /// Returns whether `root_key` has hit the consecutive baseline timeout backoff threshold.
    pub(super) fn is_in_timeout_backoff(&self, root_key: &str) -> bool {
        self.inner.timeout_backoff.is_in_backoff(root_key)
    }

    /// Increments the consecutive baseline timeout count for `root_key` under the bounded LRU cap.
    pub(super) fn record_timeout_increment(&self, root_key: &str) {
        self.inner
            .timeout_backoff
            .record_timeout(root_key, crate::support::now_epoch_millis());
    }

    /// Resets the consecutive baseline timeout backoff counter for `root_key`.
    pub(super) fn record_timeout_reset(&self, root_key: &str) {
        self.inner.timeout_backoff.reset(root_key);
    }

    /// Runs a blocking Git/filesystem closure on Tokio's blocking thread pool with unified error mapping.
    pub(super) async fn run_blocking<T, F>(
        &self,
        label: &'static str,
        operation: F,
    ) -> Result<T, RuntimeError>
    where
        T: Send + 'static,
        F: FnOnce() -> Result<T, RuntimeError> + Send + 'static,
    {
        run_git_blocking(label, operation).await
    }
}

/// Returns whether two normalized execution root keys are identical or ancestor/descendant paths.
pub(super) fn roots_overlap(left: &str, right: &str) -> bool {
    pamu_platform::paths::identity_keys_overlap(left, right)
}

/// Overflow checkpoint turn IDs and hidden refs grouped for one repository root.
pub(super) struct RepoPruneBatch {
    pub(super) turn_ids: Vec<Uuid>,
    pub(super) refs: Vec<String>,
}

/// Partitioned FIFO prune plan separating ref-less rows from repo-backed batches.
pub(super) struct FifoPrunePlan {
    pub(super) db_only_turn_ids: Vec<Uuid>,
    pub(super) repo_batches: HashMap<PathBuf, RepoPruneBatch>,
}

/// Groups overflow `ready`/`restored` checkpoints past `retain_limit` into ref-less turn IDs and per-repo ref batches.
pub(super) fn collect_fifo_prune_batches(
    all_rows: &[crate::storage::StoredTurnCheckpoint],
    retain_limit: usize,
) -> FifoPrunePlan {
    let retained: Vec<&crate::storage::StoredTurnCheckpoint> = all_rows
        .iter()
        .filter(|row| {
            matches!(
                row.status,
                super::types::CheckpointStatus::Ready
                    | super::types::CheckpointStatus::PartiallyRestored
                    | super::types::CheckpointStatus::Restored
            ) && (row.before_ref.is_some() || row.after_ref.is_some())
        })
        .collect();
    if retained.len() <= retain_limit {
        return FifoPrunePlan {
            db_only_turn_ids: Vec::new(),
            repo_batches: HashMap::new(),
        };
    }

    let mut db_only_turn_ids = Vec::new();
    let mut repo_batches: HashMap<PathBuf, RepoPruneBatch> = HashMap::new();
    for row in &retained[retain_limit..] {
        let Some(repo_root) = row.repo_root.as_deref() else {
            db_only_turn_ids.push(row.turn_id);
            continue;
        };
        let entry = repo_batches
            .entry(PathBuf::from(repo_root))
            .or_insert_with(|| RepoPruneBatch {
                turn_ids: Vec::new(),
                refs: Vec::new(),
            });
        entry.turn_ids.push(row.turn_id);
        entry.refs.extend(row.before_ref.iter().cloned());
        entry.refs.extend(row.after_ref.iter().cloned());
    }
    FifoPrunePlan {
        db_only_turn_ids,
        repo_batches,
    }
}
