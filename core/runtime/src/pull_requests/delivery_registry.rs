//! Shared in-flight remote delivery registry tracking active Git pushes and pull-request
//! creations for cancellation, shutdown process-tree reclamation, and exit/update barriers.

use std::{
    collections::HashMap,
    future::Future,
    pin::Pin,
    sync::{
        Arc, Mutex as StdMutex,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};

use tokio::sync::Notify;
use uuid::Uuid;

use super::types::{ActiveGitDeliverySummary, GitDeliveryKind};

/// Maximum wait during runtime shutdown for cancelled remote deliveries to unwind cleanly.
const DELIVERY_SHUTDOWN_DRAIN_BUDGET: Duration = Duration::from_secs(3);

/// Runtime-internal provider supplying active remote Git delivery summaries to `AgentRuntime::exit_summary`.
pub(crate) trait GitDeliveryExitSummaryProvider: Send + Sync {
    /// Returns deterministic summaries of all currently active remote push or PR creation operations.
    fn active_git_deliveries(&self) -> Vec<ActiveGitDeliverySummary>;
}

/// Metadata registered while one remote Git push or pull-request creation is in flight.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct ActiveGitDeliveryEntry {
    pub operation_id: String,
    pub kind: GitDeliveryKind,
    pub workspace_id: Uuid,
    pub execution_root: String,
    pub branch_name: Option<String>,
    pub remote_name: Option<String>,
}

/// Stored entry pairing delivery metadata with cooperative cancellation signaling.
struct ActiveDeliverySlot {
    entry: ActiveGitDeliveryEntry,
    cancelled: Arc<AtomicBool>,
    cancel_notify: Arc<Notify>,
}

/// RAII guard unregistering an active remote delivery entry when the operation completes or fails.
pub(crate) struct ActiveGitDeliveryGuard {
    registry: Arc<ActiveGitDeliveryRegistry>,
    operation_id: String,
    cancelled: Arc<AtomicBool>,
    cancel_notify: Arc<Notify>,
}

impl ActiveGitDeliveryGuard {
    /// Returns whether this operation has been cancelled by the user or runtime shutdown.
    pub(crate) fn is_cancelled(&self) -> bool {
        self.cancelled.load(Ordering::Acquire)
    }

    /// Waits until this operation is cancelled without losing early cancellation notifications.
    pub(crate) async fn cancelled(&self) {
        loop {
            let notified = self.cancel_notify.notified();
            if self.is_cancelled() {
                return;
            }
            notified.await;
            if self.is_cancelled() {
                return;
            }
        }
    }
}

impl Drop for ActiveGitDeliveryGuard {
    /// Removes the active operation and wakes shutdown drain waiters once the registry empties.
    fn drop(&mut self) {
        let empty = {
            let mut entries = self
                .registry
                .entries
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            entries.remove(&self.operation_id);
            entries.is_empty()
        };
        if empty {
            self.registry.drained.notify_waiters();
        }
    }
}

/// Shared registry coordinating active pushes and PR creations across `GitService`,
/// `PullRequestService`, `AgentRuntime::exit_summary`, and runtime shutdown cancellation.
#[derive(Default)]
pub(crate) struct ActiveGitDeliveryRegistry {
    entries: StdMutex<HashMap<String, ActiveDeliverySlot>>,
    drained: Notify,
}

impl ActiveGitDeliveryRegistry {
    /// Registers an in-flight delivery operation and returns an RAII guard with its cancellation handle.
    pub(crate) fn register(
        self: &Arc<Self>,
        entry: ActiveGitDeliveryEntry,
    ) -> ActiveGitDeliveryGuard {
        let operation_id = entry.operation_id.clone();
        let cancelled = Arc::new(AtomicBool::new(false));
        let cancel_notify = Arc::new(Notify::new());
        let mut entries = self
            .entries
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        entries.insert(
            operation_id.clone(),
            ActiveDeliverySlot {
                entry,
                cancelled: Arc::clone(&cancelled),
                cancel_notify: Arc::clone(&cancel_notify),
            },
        );
        ActiveGitDeliveryGuard {
            registry: Arc::clone(self),
            operation_id,
            cancelled,
            cancel_notify,
        }
    }

    /// Signals cancellation for `operation_id`, returning `true` when an active operation matched.
    pub(crate) fn cancel(&self, operation_id: &str) -> bool {
        let trimmed = operation_id.trim();
        if trimmed.is_empty() {
            return false;
        }
        let entries = self
            .entries
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let Some(slot) = entries.get(trimmed) else {
            return false;
        };
        slot.cancelled.store(true, Ordering::Release);
        slot.cancel_notify.notify_waiters();
        true
    }

    /// Signals cancellation for every active remote delivery operation during runtime shutdown.
    pub(crate) fn cancel_all(&self) -> usize {
        let entries = self
            .entries
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let count = entries.len();
        for slot in entries.values() {
            slot.cancelled.store(true, Ordering::Release);
            slot.cancel_notify.notify_waiters();
        }
        count
    }

    /// Waits up to `budget` for all active remote deliveries to unwind and reclaim child processes.
    pub(crate) async fn wait_until_drained(&self, budget: Duration) {
        let _ = tokio::time::timeout(budget, async {
            loop {
                let notified = self.drained.notified();
                {
                    let entries = self
                        .entries
                        .lock()
                        .unwrap_or_else(|poisoned| poisoned.into_inner());
                    if entries.is_empty() {
                        return;
                    }
                }
                notified.await;
            }
        })
        .await;
    }

    /// Returns a weak async shutdown callback cancelling all active remote deliveries and draining briefly.
    pub(crate) fn weak_shutdown_callback(
        self: &Arc<Self>,
    ) -> impl Fn() -> Pin<Box<dyn Future<Output = ()> + Send>> + Send + Sync + 'static {
        let weak = Arc::downgrade(self);
        move || {
            let upgraded = weak.upgrade();
            Box::pin(async move {
                if let Some(registry) = upgraded {
                    let cancelled = registry.cancel_all();
                    if cancelled > 0 {
                        registry
                            .wait_until_drained(DELIVERY_SHUTDOWN_DRAIN_BUDGET)
                            .await;
                    }
                }
            })
        }
    }

    /// Projects all currently active remote deliveries into sorted `ActiveGitDeliverySummary` items.
    pub(crate) fn exit_summaries(
        &self,
        workspace_name_lookup: impl Fn(Uuid) -> Option<String>,
    ) -> Vec<ActiveGitDeliverySummary> {
        let entries = self
            .entries
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let mut out: Vec<ActiveGitDeliverySummary> = entries
            .values()
            .map(|slot| ActiveGitDeliverySummary {
                operation_id: slot.entry.operation_id.clone(),
                kind: slot.entry.kind,
                workspace_id: slot.entry.workspace_id,
                workspace_name: workspace_name_lookup(slot.entry.workspace_id),
                execution_root: slot.entry.execution_root.clone(),
                branch_name: slot.entry.branch_name.clone(),
                remote_name: slot.entry.remote_name.clone(),
            })
            .collect();
        out.sort_by(|left, right| left.operation_id.cmp(&right.operation_id));
        out
    }
}
