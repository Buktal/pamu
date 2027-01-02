//! Synchronous in-memory removal lease gate preventing TOCTOU races between managed worktree
//! deletion and concurrent turn submissions, thread creations, or terminal launches.
//! Removal-gate protocol: callers register in-flight entry BEFORE checking
//! `is_removing`, and removers synchronously claim a lease then `settle()` all prior in-flight entries
//! before inspecting active turns and terminals.

use std::{
    collections::{HashMap, HashSet},
    path::Path,
    sync::{Arc, Mutex},
};

use tokio::sync::Notify;

use crate::{RuntimeError, error::WorktreeError, workspace::normalize_identity_key};

/// Internal mutex-guarded lease set and active operation map backing `WorktreeRemovalGate`.
#[derive(Default)]
struct RemovalGateState {
    leases: HashSet<String>,
    next_op_id: u64,
    inflight_ops: HashMap<u64, String>,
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
    op_id: u64,
}

impl Drop for RemovalOperationGuard {
    /// Removes this in-flight operation record and wakes any remover awaiting `settle()`.
    fn drop(&mut self) {
        let mut guard = self.gate.state.lock().expect("lock poisoned");
        guard.inflight_ops.remove(&self.op_id);
        self.gate.settled.notify_waiters();
    }
}

impl WorktreeRemovalGate {
    /// Synchronously claims a removal lease for `worktree_root`, returning `None` if an overlapping
    /// removal lease is already held.
    pub fn try_acquire(self: &Arc<Self>, worktree_root: &Path) -> Option<RemovalLeaseGuard> {
        let root_key = canonical_or_normalized_key(worktree_root);
        let mut guard = self.state.lock().expect("lock poisoned");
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
        let guard = self.state.lock().expect("lock poisoned");
        guard.leases.iter().any(|root| key_inside_root(root, &key))
    }

    /// Registers an in-flight operation BEFORE verifying `is_removing(path)`.
    /// Returns `Err(WorktreeError::Removing)` immediately if `path` is inside a removing worktree;
    /// otherwise returns an RAII guard scoped to `path` for overlap-aware `settle()` waits.
    pub fn enter_operation(
        self: &Arc<Self>,
        path: &Path,
    ) -> Result<RemovalOperationGuard, RuntimeError> {
        let key = canonical_or_normalized_key(path);
        let mut guard = self.state.lock().expect("lock poisoned");
        if guard.leases.iter().any(|root| key_inside_root(root, &key)) {
            return Err(RuntimeError::Worktree(WorktreeError::Removing));
        }
        let op_id = guard.next_op_id;
        guard.next_op_id = guard.next_op_id.wrapping_add(1);
        guard.inflight_ops.insert(op_id, key);
        Ok(RemovalOperationGuard {
            gate: Arc::clone(self),
            op_id,
        })
    }

    /// Waits until all in-flight operations overlapping `worktree_root` have dropped their guards.
    pub async fn settle(&self, worktree_root: &Path) {
        let root_key = canonical_or_normalized_key(worktree_root);
        loop {
            let notified = self.settled.notified();
            tokio::pin!(notified);
            // Register before locking `state` so the last `RemovalOperationGuard::drop` cannot race ahead of `.await`.
            notified.as_mut().enable();
            {
                let guard = self.state.lock().expect("lock poisoned");
                if !guard
                    .inflight_ops
                    .values()
                    .any(|op_key| keys_overlap(&root_key, op_key))
                {
                    return;
                }
            }
            notified.await;
        }
    }

    /// Releases a previously claimed removal lease key.
    fn release_key(&self, root_key: &str) {
        let mut guard = self.state.lock().expect("lock poisoned");
        guard.leases.remove(root_key);
    }
}

/// Canonicalizes `path` when present on disk and normalizes separators/casing into a stable key.
fn canonical_or_normalized_key(path: &Path) -> String {
    let resolved =
        pamu_platform::paths::canonicalize_normalized(path).unwrap_or_else(|_| path.to_path_buf());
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
