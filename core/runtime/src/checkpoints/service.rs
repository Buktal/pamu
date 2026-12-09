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

use tokio::sync::Notify;
use uuid::Uuid;

use crate::{
    AgentRuntime, RuntimeError,
    error::{CheckpointError, StorageError},
    git::{GitBinaryPolicy, GitWriteLeaseGate, cli::GitCli},
    model::TurnStatus,
    runtime::{CheckpointExitSummaryProvider, CheckpointHookFuture, CheckpointLifecycleHook},
    storage::StoredCheckpointRef,
    workspace::normalize_identity_key,
    worktrees::WorktreeRemovalGate,
};

use super::{
    capture_index::CaptureIndexPolicy,
    diff_ops::resolve_checkpoint_ref,
    types::{
        ActiveCheckpointRestoreSummary, CAPTURE_INDEX_IDLE_TTL_MS, CHECKPOINT_BASELINE_TIMEOUT_MS,
        CHECKPOINT_DIFF_MAX_BYTES, CHECKPOINT_GIT_OP_TIMEOUT_MS, MAX_CAPTURE_INDEXES_PER_REPO,
        MAX_CHECKPOINTS_PER_THREAD,
    },
};

/// Number of consecutive pre-turn baseline timeouts on one execution root before temporary backoff triggers.
pub(super) const BASELINE_TIMEOUT_BACKOFF_THRESHOLD: u32 = 2;

/// Maximum bounded wait for an in-flight checkpoint restore to finish during runtime shutdown.
const SHUTDOWN_RESTORE_DRAIN_BUDGET: Duration = Duration::from_secs(4);

/// Configurable timeouts and retention upper bounds injected when constructing `CheckpointService`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct CheckpointPolicy {
    pub baseline_timeout: Duration,
    pub git_op_timeout: Duration,
    pub max_checkpoints_per_thread: usize,
    pub max_capture_indexes_per_repo: usize,
    pub capture_index_idle_ttl_ms: u64,
    pub diff_max_bytes: usize,
}

impl Default for CheckpointPolicy {
    /// Builds the ADR 0012 production policy (5s baseline, 30s Git op, 64/thread, 16/repo, 8 MiB diff).
    fn default() -> Self {
        Self {
            baseline_timeout: Duration::from_millis(CHECKPOINT_BASELINE_TIMEOUT_MS),
            git_op_timeout: Duration::from_millis(CHECKPOINT_GIT_OP_TIMEOUT_MS),
            max_checkpoints_per_thread: MAX_CHECKPOINTS_PER_THREAD,
            max_capture_indexes_per_repo: MAX_CAPTURE_INDEXES_PER_REPO,
            capture_index_idle_ttl_ms: CAPTURE_INDEX_IDLE_TTL_MS,
            diff_max_bytes: CHECKPOINT_DIFF_MAX_BYTES,
        }
    }
}

impl CheckpointPolicy {
    /// Projects this service policy into the scratch capture index LRU/TTL policy.
    pub(super) fn capture_index_policy(&self) -> CaptureIndexPolicy {
        CaptureIndexPolicy {
            max_indexes: self.max_capture_indexes_per_repo,
            idle_ttl_ms: self.capture_index_idle_ttl_ms,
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
            let mut guard = self
                .registry
                .entries
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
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
        let mut guard = self
            .entries
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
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
        let guard = self
            .entries
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard.values().any(|entry| {
            entry.thread_id == thread_id || roots_overlap(&entry.execution_root_key, root_key)
        })
    }

    /// Returns whether any active restore currently overlaps `root_key`.
    pub(super) fn has_active_for_root(&self, root_key: &str) -> bool {
        let normalized = normalize_identity_key(root_key);
        let guard = self
            .entries
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard
            .values()
            .any(|entry| roots_overlap(&entry.execution_root_key, &normalized))
    }

    /// Projects all active restores into `ActiveCheckpointRestoreSummary` items for exit/update barriers.
    pub(super) fn exit_summaries(
        &self,
        title_lookup: impl Fn(Uuid) -> Option<String>,
    ) -> Vec<ActiveCheckpointRestoreSummary> {
        let guard = self
            .entries
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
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
                {
                    let guard = self
                        .entries
                        .lock()
                        .unwrap_or_else(|poisoned| poisoned.into_inner());
                    if guard.is_empty() {
                        return;
                    }
                }
                notified.await;
            }
        })
        .await;
    }
}

/// Optional test-only fault hook invoked mid-restore to exercise automatic `pre-restore` rollback.
#[cfg(test)]
pub(crate) type RestoreFaultHook =
    Arc<dyn Fn(&std::path::Path) -> Result<(), RuntimeError> + Send + Sync>;

/// Shared interior state backing cloned `CheckpointService` handles.
pub(super) struct CheckpointServiceInner {
    pub(super) policy: CheckpointPolicy,
    pub(super) cli: Arc<GitCli>,
    pub(super) runtime: AgentRuntime,
    pub(super) write_lease_gate: Arc<dyn GitWriteLeaseGate>,
    pub(super) removal_gate: Arc<WorktreeRemovalGate>,
    pub(super) active_restores: Arc<ActiveRestoreRegistry>,
    pub(super) consecutive_timeouts: StdMutex<HashMap<String, u32>>,
    pub(super) before_timestamps: StdMutex<HashMap<Uuid, i64>>,
    #[cfg(test)]
    pub(super) restore_fault_hook: StdMutex<Option<RestoreFaultHook>>,
}

/// Host-independent sibling service owning automatic workspace checkpoint capture,
/// conflict-classified restore previews, bounded unified diffs, and transactional file restore.
#[derive(Clone)]
pub struct CheckpointService {
    pub(super) inner: Arc<CheckpointServiceInner>,
}

/// Weak `CheckpointExitSummaryProvider` bridging `AgentRuntime::exit_summary` to `CheckpointService`.
struct ServiceExitProvider {
    weak: Weak<CheckpointServiceInner>,
}

impl CheckpointExitSummaryProvider for ServiceExitProvider {
    /// Returns exit-barrier summaries for all in-flight checkpoint restores and rollbacks.
    fn active_checkpoint_restores(&self) -> Vec<ActiveCheckpointRestoreSummary> {
        let Some(inner) = self.weak.upgrade() else {
            return Vec::new();
        };
        inner
            .active_restores
            .exit_summaries(|thread_id| inner.runtime.cached_thread_title_sync(thread_id))
    }
}

/// Weak `CheckpointLifecycleHook` bridging `AgentRuntime` turn and deletion events to `CheckpointService`.
struct ServiceLifecycleHook {
    weak: Weak<CheckpointServiceInner>,
}

impl CheckpointLifecycleHook for ServiceLifecycleHook {
    /// Captures the pre-turn baseline snapshot for a mutating turn.
    fn capture_before(
        &self,
        thread_id: Uuid,
        turn_id: Uuid,
        workspace_id: Option<Uuid>,
        execution_root: PathBuf,
    ) -> CheckpointHookFuture<'_, ()> {
        let weak = self.weak.clone();
        Box::pin(async move {
            if let Some(inner) = weak.upgrade() {
                CheckpointService { inner }
                    .handle_capture_before(thread_id, turn_id, workspace_id, execution_root)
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
    ) -> CheckpointHookFuture<'_, Vec<(Uuid, super::types::TurnCheckpointSummary)>> {
        let weak = self.weak.clone();
        Box::pin(async move {
            if let Some(inner) = weak.upgrade() {
                CheckpointService { inner }
                    .handle_capture_after(thread_id, turn_id, terminal_status)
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

    /// Probes whether an interrupted restore's `pre-restore` hidden ref still resolves in Git.
    fn is_pre_restore_ref_available(
        &self,
        repo_root: PathBuf,
        ref_name: String,
    ) -> CheckpointHookFuture<'_, bool> {
        let weak = self.weak.clone();
        Box::pin(async move {
            let Some(inner) = weak.upgrade() else {
                return false;
            };
            let cli = Arc::clone(&inner.cli);
            tokio::task::spawn_blocking(move || {
                resolve_checkpoint_ref(&cli, &repo_root, &ref_name)
                    .ok()
                    .flatten()
                    .is_some()
            })
            .await
            .unwrap_or(false)
        })
    }

    /// Reports whether `execution_root` is currently in consecutive-timeout backoff mode.
    fn is_execution_root_in_timeout_backoff(&self, execution_root: &str) -> bool {
        let Some(inner) = self.weak.upgrade() else {
            return false;
        };
        let key = normalize_identity_key(execution_root);
        inner
            .consecutive_timeouts
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .get(&key)
            .copied()
            .unwrap_or(0)
            >= BASELINE_TIMEOUT_BACKOFF_THRESHOLD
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
    /// Creates a `CheckpointService` wired to `runtime`, `write_lease_gate`, and `removal_gate`.
    pub(crate) fn new(
        policy: CheckpointPolicy,
        git_binary: GitBinaryPolicy,
        runtime: AgentRuntime,
        write_lease_gate: Arc<dyn GitWriteLeaseGate>,
        removal_gate: Arc<WorktreeRemovalGate>,
    ) -> Self {
        Self {
            inner: Arc::new(CheckpointServiceInner {
                policy,
                cli: Arc::new(GitCli::new(git_binary)),
                runtime,
                write_lease_gate,
                removal_gate,
                active_restores: Arc::new(ActiveRestoreRegistry::default()),
                consecutive_timeouts: StdMutex::new(HashMap::new()),
                before_timestamps: StdMutex::new(HashMap::new()),
                #[cfg(test)]
                restore_fault_hook: StdMutex::new(None),
            }),
        }
    }

    /// Installs a test-only fault hook invoked after restore writes and before verification/commit.
    #[cfg(test)]
    pub(crate) fn set_restore_fault_hook(&self, hook: Option<RestoreFaultHook>) {
        *self
            .inner
            .restore_fault_hook
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = hook;
    }

    /// Returns a weak exit-summary provider reporting in-flight restores to `AgentRuntime::exit_summary`.
    pub(crate) fn weak_exit_summary_provider(&self) -> Arc<dyn CheckpointExitSummaryProvider> {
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

    /// Returns a weak async shutdown hook waiting briefly for active restores to finish cleanly.
    pub(crate) fn weak_shutdown_callback(
        &self,
    ) -> impl Fn() -> Pin<Box<dyn Future<Output = ()> + Send>> + Send + Sync + 'static {
        let weak = Arc::downgrade(&self.inner);
        move || {
            let upgraded = weak.upgrade();
            Box::pin(async move {
                if let Some(inner) = upgraded {
                    inner
                        .active_restores
                        .wait_until_drained(SHUTDOWN_RESTORE_DRAIN_BUDGET)
                        .await;
                }
            })
        }
    }

    /// Resolves `(workspace_id, execution_root_keys)` for `thread_id` so the desktop host can inject
    /// matching unsaved editor buffer paths from `ExitCoordinator` before previewing or restoring.
    pub async fn resolve_thread_unsaved_scope(
        &self,
        thread_id: Uuid,
    ) -> Result<Option<(Uuid, Vec<String>)>, RuntimeError> {
        let thread = self.inner.runtime.thread_record(thread_id).await?;
        let Some(workspace_id) = thread.workspace_id else {
            return Ok(None);
        };
        let mut keys = Vec::new();
        let exec_str = thread.execution_root().to_string_lossy().into_owned();
        if let Some(wt) = thread.worktree_path.as_deref() {
            let wt_str = wt.to_string_lossy().into_owned();
            keys.push(exec_str.clone());
            if normalize_identity_key(&wt_str) != normalize_identity_key(&exec_str) {
                keys.push(wt_str);
            }
        } else {
            // Empty key matches workspace main directory registrations in `ExitCoordinator`.
            keys.push(String::new());
            keys.push(exec_str);
        }
        Ok(Some((workspace_id, keys)))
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
        tokio::task::spawn_blocking(operation)
            .await
            .map_err(|_| RuntimeError::Storage(StorageError::Io(std::io::Error::other(label))))?
    }
}

/// Returns whether two normalized execution root keys are identical or ancestor/descendant paths.
pub(super) fn roots_overlap(left: &str, right: &str) -> bool {
    if left == right {
        return true;
    }
    is_root_ancestor(left, right) || is_root_ancestor(right, left)
}

/// Returns whether `parent` is a strict path-segment ancestor of `child`.
fn is_root_ancestor(parent: &str, child: &str) -> bool {
    child
        .strip_prefix(parent)
        .is_some_and(|rest| rest.starts_with('/') || rest.starts_with('\\'))
}
