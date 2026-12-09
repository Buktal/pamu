//! Synchronous in-memory removal lease gate preventing TOCTOU races between managed worktree
//! deletion and concurrent turn submissions, thread creations, or terminal launches.
//! Removal-gate protocol: callers register in-flight entry BEFORE checking
//! `is_removing`, and removers synchronously claim a lease then `settle()` all prior in-flight entries
//! before inspecting active turns, terminals, and unsaved buffers.

use std::{
    collections::HashSet,
    path::Path,
    sync::{Arc, Mutex},
};

use tokio::sync::Notify;

use crate::{RuntimeError, error::WorktreeError, workspace::normalize_identity_key};

/// Internal mutex-guarded lease set and in-flight operation counter backing `WorktreeRemovalGate`.
#[derive(Default)]
struct RemovalGateState {
    leases: HashSet<String>,
    inflight_ops: usize,
}

/// Process-local synchronous removal gate shared across `ManagedWorktreeService`, `AgentRuntime`,
/// and `TerminalManager` to block new work while a managed worktree is being removed.
#[derive(Default)]
pub struct WorktreeRemovalGate {
    state: Mutex<RemovalGateState>,
    settled: Notify,
}

/// RAII lease guard releasing a claimed worktree removal lease on drop.
pub struct RemovalLeaseGuard {
    gate: Arc<WorktreeRemovalGate>,
    root_key: String,
}

impl Drop for RemovalLeaseGuard {
    /// Releases the removal lease when the removal attempt finishes or unwinds.
    fn drop(&mut self) {
        self.gate.release_key(&self.root_key);
    }
}

/// RAII operation guard tracking one in-flight turn/thread/terminal startup operation against the gate.
pub struct RemovalOperationGuard {
    gate: Arc<WorktreeRemovalGate>,
}

impl Drop for RemovalOperationGuard {
    /// Decrements the in-flight operation count and wakes any remover awaiting `settle()`.
    fn drop(&mut self) {
        let mut guard = self
            .gate
            .state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard.inflight_ops = guard.inflight_ops.saturating_sub(1);
        if guard.inflight_ops == 0 {
            self.gate.settled.notify_waiters();
        }
    }
}

impl WorktreeRemovalGate {
    /// Synchronously claims a removal lease for `worktree_root`, returning `None` if an overlapping
    /// removal lease is already held.
    pub fn try_acquire(self: &Arc<Self>, worktree_root: &Path) -> Option<RemovalLeaseGuard> {
        let root_key = canonical_or_normalized_key(worktree_root);
        let mut guard = self
            .state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if guard
            .leases
            .iter()
            .any(|existing| keys_overlap(existing, &root_key))
        {
            return None;
        }
        guard.leases.insert(root_key.clone());
        Some(RemovalLeaseGuard {
            gate: Arc::clone(self),
            root_key,
        })
    }

    /// Returns whether `path` matches or resides beneath any worktree currently holding a removal lease.
    pub fn is_removing(&self, path: &Path) -> bool {
        let key = canonical_or_normalized_key(path);
        let guard = self
            .state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard.leases.iter().any(|root| key_inside_root(root, &key))
    }

    /// Registers an in-flight operation BEFORE verifying `is_removing(path)`.
    /// Returns `Err(WorktreeError::Removing)` immediately if `path` is inside a removing worktree;
    /// otherwise returns an RAII guard that keeps `settle()` waiting until the operation finishes registering.
    pub fn enter_operation(
        self: &Arc<Self>,
        path: &Path,
    ) -> Result<RemovalOperationGuard, RuntimeError> {
        let key = canonical_or_normalized_key(path);
        let mut guard = self
            .state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if guard.leases.iter().any(|root| key_inside_root(root, &key)) {
            return Err(RuntimeError::Worktree(WorktreeError::Removing));
        }
        guard.inflight_ops += 1;
        Ok(RemovalOperationGuard {
            gate: Arc::clone(self),
        })
    }

    /// Waits until all in-flight operations registered before `try_acquire` have dropped their guards.
    pub async fn settle(&self) {
        loop {
            let notified = self.settled.notified();
            {
                let guard = self
                    .state
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                if guard.inflight_ops == 0 {
                    return;
                }
            }
            notified.await;
        }
    }

    /// Releases a previously claimed removal lease key.
    fn release_key(&self, root_key: &str) {
        let mut guard = self
            .state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard.leases.remove(root_key);
    }
}

/// Canonicalizes `path` when present on disk and normalizes separators/casing into a stable key.
fn canonical_or_normalized_key(path: &Path) -> String {
    let resolved = dunce::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    normalize_identity_key(&resolved.to_string_lossy().replace('\\', "/"))
}

/// Returns whether `candidate` equals `root` or lies strictly underneath `root` on a segment boundary.
fn key_inside_root(root: &str, candidate: &str) -> bool {
    if root == candidate {
        return true;
    }
    candidate
        .strip_prefix(root)
        .is_some_and(|rest| rest.starts_with('/') || rest.starts_with('\\'))
}

/// Returns whether two normalized path keys refer to the same directory or an ancestor/descendant pair.
fn keys_overlap(left: &str, right: &str) -> bool {
    key_inside_root(left, right) || key_inside_root(right, left)
}
