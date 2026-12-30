//! Weak-referenced per-repository async lock primitives preventing concurrent local `git` CLI
//! write subprocesses from racing on shared metadata (`common_dir`), branches, or worktree indexes (`git_dir`).
//!
//! Strict global lock order to prevent deadlocks:
//! `common_dir` (`read` or `write`) -> `worktree_add` -> `branch` -> `git_dir`. Never acquire a higher-tier lock while holding a lower one.

use std::{
    collections::HashMap,
    sync::{Arc, Weak},
};

use tokio::sync::{
    Mutex as AsyncMutex, OwnedMutexGuard, OwnedRwLockReadGuard, OwnedRwLockWriteGuard,
    RwLock as AsyncRwLock,
};

/// Weak-referenced per-key async mutex table serializing concurrent worktree/branch writes
/// while automatically pruning entries once all guards are dropped.
#[derive(Default)]
pub(crate) struct WeakKeyedLocks {
    pub(crate) entries: AsyncMutex<HashMap<String, Weak<AsyncMutex<()>>>>,
}

impl WeakKeyedLocks {
    /// Returns an existing or newly created async mutex for `key`, pruning expired weak handles.
    pub(crate) async fn get_or_create(&self, key: &str) -> Arc<AsyncMutex<()>> {
        let mut map = self.entries.lock().await;
        map.retain(|_, weak| weak.strong_count() > 0);
        if let Some(existing) = map.get(key).and_then(Weak::upgrade) {
            return existing;
        }
        let created = Arc::new(AsyncMutex::new(()));
        map.insert(key.to_string(), Arc::downgrade(&created));
        created
    }

    /// Acquires an owned per-key async mutex guard for `key`.
    pub(crate) async fn lock_owned(&self, key: &str) -> OwnedMutexGuard<()> {
        let mutex = self.get_or_create(key).await;
        mutex.lock_owned().await
    }
}

/// Weak-referenced per-key async `RwLock` table allowing parallel read-side worktree operations
/// while serializing shared repository metadata mutations (`prune`, `remove`, `create_branch`).
#[derive(Default)]
pub(crate) struct WeakKeyedRwLocks {
    entries: AsyncMutex<HashMap<String, Weak<AsyncRwLock<()>>>>,
}

impl WeakKeyedRwLocks {
    /// Returns an existing or newly created async `RwLock` for `key`, pruning expired weak handles.
    pub(crate) async fn get_or_create(&self, key: &str) -> Arc<AsyncRwLock<()>> {
        let mut map = self.entries.lock().await;
        map.retain(|_, weak| weak.strong_count() > 0);
        if let Some(existing) = map.get(key).and_then(Weak::upgrade) {
            return existing;
        }
        let created = Arc::new(AsyncRwLock::new(()));
        map.insert(key.to_string(), Arc::downgrade(&created));
        created
    }

    /// Acquires an owned shared read guard for `key`.
    pub(crate) async fn read_owned(&self, key: &str) -> OwnedRwLockReadGuard<()> {
        let rwlock = self.get_or_create(key).await;
        rwlock.read_owned().await
    }

    /// Acquires an owned exclusive write guard for `key`.
    pub(crate) async fn write_owned(&self, key: &str) -> OwnedRwLockWriteGuard<()> {
        let rwlock = self.get_or_create(key).await;
        rwlock.write_owned().await
    }
}

/// Shared lock coordinator across `GitService`, `CheckpointService`, and `ManagedWorktreeService`.
/// Enforces fixed acquisition order: `common_dir` -> `worktree_add` -> `branch` -> `git_dir`.
/// `checkpoint_capture` is an independent lock tier decoupled from `common_dir -> worktree_add -> branch -> git_dir`
/// and must never be nested inside or acquire those tiers, preventing local Git writes from blocking turns.
#[derive(Default)]
pub(crate) struct GitLockCoordinator {
    common_dir_locks: WeakKeyedRwLocks,
    worktree_add_locks: WeakKeyedLocks,
    branch_locks: WeakKeyedLocks,
    git_dir_locks: WeakKeyedLocks,
    checkpoint_capture_locks: WeakKeyedLocks,
}

impl GitLockCoordinator {
    /// Acquires a shared read guard on `common_dir_key` (allows concurrent checkouts/fetches, blocks prune/remove).
    pub(crate) async fn read_common_dir(&self, common_dir_key: &str) -> OwnedRwLockReadGuard<()> {
        self.common_dir_locks.read_owned(common_dir_key).await
    }

    /// Acquires an exclusive write guard on `common_dir_key` (serializes shared ref/config/prune/remove mutations).
    pub(crate) async fn write_common_dir(&self, common_dir_key: &str) -> OwnedRwLockWriteGuard<()> {
        self.common_dir_locks.write_owned(common_dir_key).await
    }

    /// Serializes concurrent `git worktree add` calls per repository so `.git/worktrees/<repoName>`
    /// basename allocation never races without blocking sibling worktree reads, commits, or fetches.
    pub(crate) async fn lock_worktree_add(&self, common_dir_key: &str) -> OwnedMutexGuard<()> {
        self.worktree_add_locks.lock_owned(common_dir_key).await
    }

    /// Acquires an exclusive guard for `(common_dir_key, branch)` to serialize concurrent branch creation/checkout.
    pub(crate) async fn lock_branch(
        &self,
        common_dir_key: &str,
        branch: &str,
    ) -> OwnedMutexGuard<()> {
        let key = format!("{common_dir_key}::{branch}");
        self.branch_locks.lock_owned(&key).await
    }

    /// Acquires an exclusive guard on `git_dir_key` (serializes per-worktree index/tree writes).
    pub(crate) async fn lock_git_dir(&self, git_dir_key: &str) -> OwnedMutexGuard<()> {
        self.git_dir_locks.lock_owned(git_dir_key).await
    }

    /// Acquires a dedicated checkpoint-capture guard decoupled from `git_dir` writes so sibling
    /// captures serialize without ever blocking Agent turns or `GitService` mutations.
    pub(crate) async fn lock_checkpoint_capture(&self, git_dir_key: &str) -> OwnedMutexGuard<()> {
        self.checkpoint_capture_locks.lock_owned(git_dir_key).await
    }
}
