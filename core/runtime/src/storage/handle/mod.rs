//! Dedicated SQLite writer mutex and `r2d2_sqlite` read-only connection pool handle.
//!
//! Decouples synchronous `rusqlite` I/O from `RuntimeInner::state` over `tokio::task::spawn_blocking`:
//! mutating transactions serialize on the exclusive writer connection, while read queries execute
//! concurrently across a bounded WAL read-only pool (`SQLITE_OPEN_READ_ONLY`, `query_only = ON`)
//! without waiting on active writers or runtime state locks.
//!
//! Lock order invariant: callers may acquire `RuntimeInner::state` before locking `StoreHandle`,
//! and `release_handles` acquires `readers` (write) before `writer`, never the reverse.

use std::{
    path::Path,
    sync::{Arc, Mutex as StdMutex, RwLock as StdRwLock},
};

use r2d2::{ManageConnection, Pool};
use r2d2_sqlite::SqliteConnectionManager;
use rusqlite::OpenFlags;

use crate::{RuntimeError, error::StorageError, model::ReconciledTurn};

use super::{DiskSpaceProbe, Store};

/// Maximum pooled read-only SQLite connections servicing concurrent runtime queries.
const MAX_READ_POOL_SIZE: u32 = 4;

/// Wraps `r2d2_sqlite::SqliteConnectionManager` to yield read-only `Store` instances whose
/// `Drop` skips `PRAGMA optimize;`.
struct ReadOnlyStoreManager(SqliteConnectionManager);

impl ManageConnection for ReadOnlyStoreManager {
    type Connection = Store;
    type Error = rusqlite::Error;

    /// Opens and configures one pooled read-only WAL `Store` connection.
    fn connect(&self) -> Result<Self::Connection, Self::Error> {
        let connection = self.0.connect()?;
        Ok(Store::from_read_only_connection(connection))
    }

    /// Validates that a pooled read-only connection remains healthy before checkout.
    fn is_valid(&self, store: &mut Self::Connection) -> Result<(), Self::Error> {
        self.0.is_valid(&mut store.connection)
    }

    /// Reports whether a pooled read-only connection should be discarded.
    fn has_broken(&self, store: &mut Self::Connection) -> bool {
        self.0.has_broken(&mut store.connection)
    }
}

/// Shareable concurrency handle separating SQLite's exclusive writer from pooled WAL readers.
#[derive(Clone)]
pub(crate) struct StoreHandle {
    writer: Arc<StdMutex<Store>>,
    readers: Arc<StdRwLock<Option<Pool<ReadOnlyStoreManager>>>>,
}

impl StoreHandle {
    /// Opens the exclusive writer store at `path` (running migrations and WAL setup first)
    /// and initializes the read-only WAL pool for file-backed databases.
    pub fn open_with_probe(
        path: &Path,
        probe: &dyn DiskSpaceProbe,
    ) -> Result<(Self, Vec<ReconciledTurn>), RuntimeError> {
        let (store, reconciled) = Store::open_with_probe(path, probe)?;
        let pool = if path == Path::new(":memory:") {
            None
        } else {
            Some(build_read_pool(path)?)
        };
        Ok((
            Self {
                writer: Arc::new(StdMutex::new(store)),
                readers: Arc::new(StdRwLock::new(pool)),
            },
            reconciled,
        ))
    }

    /// Executes a read-only closure on a pooled WAL connection via `spawn_blocking`,
    /// falling back to the writer connection only after `release_handles` swaps in memory.
    pub async fn read<R, F>(&self, f: F) -> Result<R, RuntimeError>
    where
        F: FnOnce(&Store) -> Result<R, RuntimeError> + Send + 'static,
        R: Send + 'static,
    {
        let this = self.clone();
        let handle = tokio::task::spawn_blocking(move || this.with_reader_sync(f));
        await_blocking_task(handle).await
    }

    /// Executes a write closure sequentially on the exclusive writer connection via `spawn_blocking`.
    pub async fn write<R, F>(&self, f: F) -> Result<R, RuntimeError>
    where
        F: FnOnce(&mut Store) -> Result<R, RuntimeError> + Send + 'static,
        R: Send + 'static,
    {
        let this = self.clone();
        let handle = tokio::task::spawn_blocking(move || this.with_writer_sync(f));
        await_blocking_task(handle).await
    }

    /// Synchronously executes a read-only closure on a pooled WAL connection (for atomic
    /// snapshot + subscription registration where state coordination cannot cross `.await`).
    pub fn with_reader_sync<R>(
        &self,
        f: impl FnOnce(&Store) -> Result<R, RuntimeError>,
    ) -> Result<R, RuntimeError> {
        let readers_guard = self.readers.read().expect("lock poisoned");
        if let Some(pool) = readers_guard.as_ref() {
            let conn = pool.get().map_err(|err| {
                RuntimeError::Storage(StorageError::Io(std::io::Error::other(format!(
                    "sqlite read pool unavailable: {err}"
                ))))
            })?;
            return f(&conn);
        }
        drop(readers_guard);
        let writer_guard = self.writer.lock().expect("lock poisoned");
        f(&writer_guard)
    }

    /// Synchronously acquires the exclusive writer connection for atomic state-and-DB transitions.
    pub fn with_writer_sync<R>(&self, f: impl FnOnce(&mut Store) -> R) -> R {
        let mut guard = self.writer.lock().expect("lock poisoned");
        f(&mut guard)
    }

    /// Drops the read pool and replaces the writer with an in-memory DB to release OS file locks.
    pub async fn release_handles(&self) -> Result<(), RuntimeError> {
        let writer = Arc::clone(&self.writer);
        let readers = Arc::clone(&self.readers);
        let handle = tokio::task::spawn_blocking(move || {
            // Drop all pooled read connections while holding the write gate before resetting the writer.
            let mut readers_guard = readers.write().expect("lock poisoned");
            *readers_guard = None;
            drop(readers_guard);

            let mut writer_guard = writer.lock().expect("lock poisoned");
            *writer_guard = Store::open_in_memory()?;
            Ok(())
        });
        await_blocking_task(handle).await
    }
}

/// Builds a bounded read-only `r2d2` connection pool over `path` in WAL snapshot mode.
fn build_read_pool(path: &Path) -> Result<Pool<ReadOnlyStoreManager>, RuntimeError> {
    let flags = OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX;
    let manager = SqliteConnectionManager::file(path)
        .with_flags(flags)
        .with_init(|conn| {
            conn.execute_batch(
                "PRAGMA busy_timeout = 5000;
                 PRAGMA query_only = ON;
                 PRAGMA foreign_keys = ON;
                 PRAGMA temp_store = MEMORY;",
            )
        });
    Pool::builder()
        .max_size(MAX_READ_POOL_SIZE)
        .build(ReadOnlyStoreManager(manager))
        .map_err(|err| {
            RuntimeError::Storage(StorageError::Io(std::io::Error::other(format!(
                "sqlite read pool init failed: {err}"
            ))))
        })
}

/// Awaits a `spawn_blocking` task, resuming panics cleanly and mapping cancellation to `StorageError::Io`.
async fn await_blocking_task<R>(
    handle: tokio::task::JoinHandle<Result<R, RuntimeError>>,
) -> Result<R, RuntimeError> {
    match handle.await {
        Ok(result) => result,
        Err(err) if err.is_panic() => std::panic::resume_unwind(err.into_panic()),
        Err(err) => Err(RuntimeError::Storage(StorageError::Io(
            std::io::Error::other(format!("sqlite blocking task cancelled: {err}")),
        ))),
    }
}
