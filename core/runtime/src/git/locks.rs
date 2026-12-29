//! Weak-referenced per-repository async mutex table preventing concurrent local `git` CLI
//! write subprocesses from racing on `.git/index.lock`.

use std::{
    collections::HashMap,
    sync::{Arc, Weak},
};

use tokio::sync::{Mutex as AsyncMutex, OwnedMutexGuard};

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
