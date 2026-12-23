//! External write-lease coordination seam shared between `GitService` and `AgentRuntime`'s
//! `WriteLeaseRegistry`, guaranteeing RAII release on completion, error, or future cancellation.

use std::{
    collections::HashMap,
    future::Future,
    pin::Pin,
    sync::{Arc, Mutex as StdMutex, Weak},
};

use tokio::sync::{Mutex as AsyncMutex, OwnedMutexGuard};
use uuid::Uuid;

use crate::{
    RuntimeError,
    model::{ActiveLocalGitWriteSummary, LocalGitWriteKind},
};

/// Weak-referenced per-key async mutex table serializing concurrent repo/common-dir writes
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

/// Boxed future returning a boolean lease-busy check.
pub type LeaseBoolFuture<'a> = Pin<Box<dyn Future<Output = bool> + Send + 'a>>;

/// Boxed future returning a fallible unit admission check.
pub type LeaseCheckFuture<'a> = Pin<Box<dyn Future<Output = Result<(), RuntimeError>> + Send + 'a>>;

/// Boxed future returning an acquired transient external write-lease guard.
pub type LeaseAcquireFuture<'a> =
    Pin<Box<dyn Future<Output = Result<ExternalWriteLeaseGuard, RuntimeError>> + Send + 'a>>;

/// Boxed future completing asynchronous lease release.
pub type LeaseReleaseFuture<'a> = Pin<Box<dyn Future<Output = ()> + Send + 'a>>;

/// Releaser invoked by `ExternalWriteLeaseGuard` on explicit `.release().await` or `Drop`.
pub trait ExternalLeaseReleaser: Send + Sync {
    /// Deterministically releases `lease_id` and promotes any queued waiters.
    fn release_async(&self, lease_id: Uuid) -> LeaseReleaseFuture<'_>;

    /// Best-effort synchronous or background release when the guard drops without `.release().await`.
    fn release_on_drop(&self, lease_id: Uuid);
}

/// RAII guard owning one transient local Git write lease and guaranteeing release on completion, error, or drop.
pub struct ExternalWriteLeaseGuard {
    releaser: Option<Arc<dyn ExternalLeaseReleaser>>,
    lease_id: Option<Uuid>,
}

impl ExternalWriteLeaseGuard {
    /// Creates an active RAII lease guard bound to `lease_id` and `releaser`.
    pub fn new(releaser: Arc<dyn ExternalLeaseReleaser>, lease_id: Uuid) -> Self {
        Self {
            releaser: Some(releaser),
            lease_id: Some(lease_id),
        }
    }

    /// Creates an inert no-op guard for standalone `GitService` instances without an active runtime lease registry.
    pub fn noop() -> Self {
        Self {
            releaser: None,
            lease_id: None,
        }
    }

    /// Deterministically releases the transient Git write lease and promotes any waiting Agent turns.
    pub async fn release(mut self) {
        if let (Some(releaser), Some(lease_id)) = (self.releaser.take(), self.lease_id.take()) {
            releaser.release_async(lease_id).await;
        }
    }
}

impl Drop for ExternalWriteLeaseGuard {
    /// Releases the transient lease if the owning future was dropped or cancelled before calling `release`.
    fn drop(&mut self) {
        if let (Some(releaser), Some(lease_id)) = (self.releaser.take(), self.lease_id.take()) {
            releaser.release_on_drop(lease_id);
        }
    }
}

/// Coordinates mutual exclusion between local Git write mutations and active Agent write turns sharing a repository.
pub trait GitWriteLeaseGate: Send + Sync {
    /// Returns whether an active Agent write turn holds a lease overlapping `scope_key`.
    fn is_repo_busy(&self, scope_key: &str) -> LeaseBoolFuture<'_>;

    /// Verifies that the owner is not shutting down and no overlapping Agent write turn holds `scope_key`.
    fn ensure_repo_idle(&self, scope_key: &str) -> LeaseCheckFuture<'_>;

    /// Acquires a transient external write lease on `scope_key`, failing with `GitError::WriteLeaseBusy` if busy.
    fn try_acquire(&self, scope_key: String) -> LeaseAcquireFuture<'_>;
}

/// Permissive `GitWriteLeaseGate` used by standalone `GitService` instances outside `AgentRuntime`.
pub(crate) struct NoopWriteLeaseGate;

impl GitWriteLeaseGate for NoopWriteLeaseGate {
    /// Standalone Git services have no concurrent Agent turns.
    fn is_repo_busy(&self, _scope_key: &str) -> LeaseBoolFuture<'_> {
        Box::pin(async { false })
    }

    /// Standalone Git services are always idle.
    fn ensure_repo_idle(&self, _scope_key: &str) -> LeaseCheckFuture<'_> {
        Box::pin(async { Ok(()) })
    }

    /// Returns a no-op guard immediately.
    fn try_acquire(&self, _scope_key: String) -> LeaseAcquireFuture<'_> {
        Box::pin(async { Ok(ExternalWriteLeaseGuard::noop()) })
    }
}

/// RAII drop guard unregistering an active local Git write operation on completion, error, or cancellation.
pub(super) struct ActiveLocalGitWriteGuard {
    registry: Arc<StdMutex<HashMap<String, ActiveLocalGitWriteSummary>>>,
    operation_id: String,
}

impl ActiveLocalGitWriteGuard {
    /// Registers one in-flight local Git write operation and returns its auto-cleaning drop guard.
    pub(super) fn enter(
        registry: Arc<StdMutex<HashMap<String, ActiveLocalGitWriteSummary>>>,
        workspace_id: Uuid,
        kind: LocalGitWriteKind,
        detail: Option<String>,
    ) -> Self {
        let operation_id = Uuid::new_v4().to_string();
        registry.lock().expect("lock poisoned").insert(
            operation_id.clone(),
            ActiveLocalGitWriteSummary {
                operation_id: operation_id.clone(),
                workspace_id,
                workspace_name: None,
                kind,
                detail,
            },
        );
        Self {
            registry,
            operation_id,
        }
    }
}

impl Drop for ActiveLocalGitWriteGuard {
    /// Unregisters the tracked local Git write operation even if the future fails or is dropped early.
    fn drop(&mut self) {
        self.registry
            .lock()
            .expect("lock poisoned")
            .remove(&self.operation_id);
    }
}
