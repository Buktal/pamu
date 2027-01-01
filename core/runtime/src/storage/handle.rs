//! Dedicated FIFO SQLite writer thread and `r2d2_sqlite` read-only connection pool handle.
//!
//! Decouples synchronous `rusqlite` I/O from `RuntimeInner::state`:
//! mutating transactions enqueue non-blockingly onto a FIFO writer lane and execute sequentially on
//! one dedicated OS thread so commits always preserve the exact in-memory state transition order,
//! while file-backed read queries execute concurrently across a bounded WAL read-only pool
//! (`SQLITE_OPEN_READ_ONLY`, `query_only = ON`) over `tokio::task::spawn_blocking`.

use std::{
    collections::HashMap,
    future::Future,
    path::Path,
    pin::Pin,
    sync::{
        Arc, Mutex as StdMutex, RwLock as StdRwLock,
        atomic::{AtomicBool, Ordering},
        mpsc as std_mpsc,
    },
    task::{Context, Poll},
};

use r2d2::{ManageConnection, Pool};
use r2d2_sqlite::SqliteConnectionManager;
use rusqlite::OpenFlags;
use tokio::sync::{mpsc as tokio_mpsc, oneshot};
use uuid::Uuid;

use crate::{RuntimeError, error::StorageError, model::ReconciledTurn};

use crate::storage::{Store, StoreOrigin};

/// Maximum pooled read-only SQLite connections servicing concurrent runtime queries.
const MAX_READ_POOL_SIZE: u32 = 4;

/// Maximum concurrent heavy history, trace, export, search, and MCP inspect queries permitted
/// to check out pooled SQLite read connections simultaneously (guarding the 4-connection pool).
pub const HEAVY_HISTORY_READ_MAX_CONCURRENCY: usize = 2;

/// Upper bound on queued SQLite writer jobs before rejecting further writes non-blockingly
/// (fail-fast overflow rather than blocking Tokio workers or `Mutex<State>`).
pub(crate) const WRITER_QUEUE_CAPACITY: usize = 2_048;

/// Wraps `r2d2_sqlite::SqliteConnectionManager` to yield read-only `Store` instances whose
/// `Drop` skips `PRAGMA optimize;`.
struct ReadOnlyStoreManager(SqliteConnectionManager, Arc<StoreOrigin>);

impl ManageConnection for ReadOnlyStoreManager {
    type Connection = Store;
    type Error = rusqlite::Error;

    /// Opens and configures one pooled read-only WAL `Store` connection.
    fn connect(&self) -> Result<Self::Connection, Self::Error> {
        let connection = self.0.connect()?;
        Ok(Store::from_read_only_connection(
            connection,
            Arc::clone(&self.1),
        ))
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

/// Boxed operation executed sequentially on the dedicated SQLite writer thread.
enum WriterJob {
    Run(Box<dyn FnOnce(&mut Store) + Send + 'static>),
    ReleaseHandles {
        readers: Arc<StdRwLock<Option<Pool<ReadOnlyStoreManager>>>>,
        reply: oneshot::Sender<Result<(), RuntimeError>>,
    },
}

/// Awaitable handle for an ordered SQLite write already enqueued onto the FIFO writer lane.
pub(crate) struct PendingStoreWrite<R = ()> {
    rx: oneshot::Receiver<Result<R, RuntimeError>>,
}

impl<R> PendingStoreWrite<R> {
    /// Returns a pending handle that resolves immediately to `Err(error)`.
    fn immediate_err(error: RuntimeError) -> Self {
        let (tx, rx) = oneshot::channel();
        let _ = tx.send(Err(error));
        Self { rx }
    }
}

impl<R> Future for PendingStoreWrite<R> {
    type Output = Result<R, RuntimeError>;

    /// Polls the underlying oneshot receiver and maps closed writer channels to `StorageError::Io`.
    fn poll(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Self::Output> {
        Pin::new(&mut self.rx).poll(cx).map(|received| {
            received.unwrap_or_else(|_| {
                Err(RuntimeError::Storage(StorageError::Io(
                    std::io::Error::other("sqlite writer thread terminated"),
                )))
            })
        })
    }
}

/// Owns the dedicated SQLite writer channel and joins the OS thread when the final handle drops.
struct StoreWriterInner {
    tx: StdMutex<Option<tokio_mpsc::Sender<WriterJob>>>,
    thread: StdMutex<Option<std::thread::JoinHandle<()>>>,
}

impl StoreWriterInner {
    /// Non-blockingly enqueues a writer job onto the bounded FIFO channel, failing fast on overflow
    /// so callers holding `Mutex<State>` on Tokio workers never block OS threads.
    fn try_send_job(&self, job: WriterJob) -> Result<(), StorageError> {
        let tx = {
            let guard = self.tx.lock().expect("lock poisoned");
            guard.clone()
        };
        let Some(tx) = tx else {
            return Err(StorageError::Io(std::io::Error::other(
                "sqlite writer thread closed",
            )));
        };
        match tx.try_send(job) {
            Ok(()) => Ok(()),
            Err(tokio_mpsc::error::TrySendError::Full(_)) => {
                Err(StorageError::Io(std::io::Error::new(
                    std::io::ErrorKind::WouldBlock,
                    "sqlite writer queue capacity reached",
                )))
            }
            Err(tokio_mpsc::error::TrySendError::Closed(_)) => Err(StorageError::Io(
                std::io::Error::other("sqlite writer thread closed"),
            )),
        }
    }

    /// Reserves a bounded FIFO writer channel permit asynchronously so cancellation cannot leak state.
    async fn reserve_job_permit(&self) -> Result<tokio_mpsc::OwnedPermit<WriterJob>, StorageError> {
        let tx = {
            let guard = self.tx.lock().expect("lock poisoned");
            guard.clone()
        };
        let Some(tx) = tx else {
            return Err(StorageError::Io(std::io::Error::other(
                "sqlite writer thread closed",
            )));
        };
        tx.reserve_owned()
            .await
            .map_err(|_| StorageError::Io(std::io::Error::other("sqlite writer thread closed")))
    }

    /// Asynchronously enqueues a writer job with genuine async backpressure (never blocks Tokio workers).
    async fn send_job_async(&self, job: WriterJob) -> Result<(), StorageError> {
        let tx = {
            let guard = self.tx.lock().expect("lock poisoned");
            guard.clone()
        };
        let Some(tx) = tx else {
            return Err(StorageError::Io(std::io::Error::other(
                "sqlite writer thread closed",
            )));
        };
        tx.send(job)
            .await
            .map_err(|_| StorageError::Io(std::io::Error::other("sqlite writer thread closed")))
    }

    /// Synchronously enqueues a writer job from a blocking thread (`spawn_blocking`), preserving backpressure.
    fn blocking_send_job(&self, job: WriterJob) -> Result<(), StorageError> {
        let tx = {
            let guard = self.tx.lock().expect("lock poisoned");
            guard.clone()
        };
        let Some(tx) = tx else {
            return Err(StorageError::Io(std::io::Error::other(
                "sqlite writer thread closed",
            )));
        };
        tx.blocking_send(job)
            .map_err(|_| StorageError::Io(std::io::Error::other("sqlite writer thread closed")))
    }

    /// Closes the channel and takes the writer thread handle for off-worker joining.
    fn take_thread_for_join(&self) -> Option<std::thread::JoinHandle<()>> {
        if let Ok(mut guard) = self.tx.lock() {
            guard.take();
        }
        self.thread.lock().ok().and_then(|mut guard| guard.take())
    }
}

impl Drop for StoreWriterInner {
    /// Closes the writer channel and joins the dedicated SQLite thread if not already joined.
    fn drop(&mut self) {
        if let Some(handle) = self.take_thread_for_join()
            && handle.join().is_err()
        {
            log::error!(target: "pamu::storage", "sqlite writer thread panicked during shutdown");
        }
    }
}

/// Shareable concurrency handle separating SQLite's FIFO exclusive writer from pooled WAL readers.
#[derive(Clone)]
pub(crate) struct StoreHandle {
    /// Declared before `writer` so pooled read-only WAL handles close before the final writer
    /// connection drops and runs its closing WAL checkpoint cleanly.
    readers: Arc<StdRwLock<Option<Pool<ReadOnlyStoreManager>>>>,
    writer: Arc<StoreWriterInner>,
    closed: Arc<AtomicBool>,
    pending_seq_advances: Arc<StdMutex<HashMap<Uuid, i64>>>,
    heavy_read_semaphore: Arc<tokio::sync::Semaphore>,
}

impl StoreHandle {
    /// Opens the exclusive writer store at `path` (initializing the current baseline and WAL first),
    /// spawns its dedicated FIFO writer thread, and initializes the read-only WAL pool for file DBs.
    pub fn open(path: &Path) -> Result<(Self, Vec<ReconciledTurn>), RuntimeError> {
        Self::open_with_queue_capacity(path, WRITER_QUEUE_CAPACITY)
    }

    /// Opens the store with an explicit bounded writer queue capacity.
    pub(crate) fn open_with_queue_capacity(
        path: &Path,
        queue_capacity: usize,
    ) -> Result<(Self, Vec<ReconciledTurn>), RuntimeError> {
        let (store, reconciled) = Store::open(path)?;
        let pool = match &store.origin {
            Some(origin) => Some(build_read_pool(path, Arc::clone(origin))?),
            None => None,
        };
        let (writer_tx, writer_rx) = tokio_mpsc::channel::<WriterJob>(queue_capacity.max(1));
        let thread = std::thread::Builder::new()
            .name("pamu-sqlite-writer".to_string())
            .spawn(move || run_writer_loop(store, writer_rx))
            .map_err(|err| {
                RuntimeError::Storage(StorageError::Io(std::io::Error::other(format!(
                    "failed to spawn sqlite writer thread: {err}"
                ))))
            })?;
        Ok((
            Self {
                writer: Arc::new(StoreWriterInner {
                    tx: StdMutex::new(Some(writer_tx)),
                    thread: StdMutex::new(Some(thread)),
                }),
                readers: Arc::new(StdRwLock::new(pool)),
                closed: Arc::new(AtomicBool::new(false)),
                pending_seq_advances: Arc::new(StdMutex::new(HashMap::new())),
                heavy_read_semaphore: Arc::new(tokio::sync::Semaphore::new(
                    HEAVY_HISTORY_READ_MAX_CONCURRENCY,
                )),
            },
            reconciled,
        ))
    }

    /// Returns the shared `Semaphore(2)` bounding concurrent heavy SQLite history reads.
    pub fn heavy_read_semaphore(&self) -> Arc<tokio::sync::Semaphore> {
        Arc::clone(&self.heavy_read_semaphore)
    }

    /// Executes a heavy read-only query under the shared `Semaphore(2)` so bulk history/search
    /// or MCP inspection workloads never saturate the 4-connection WAL read pool.
    pub async fn read_heavy<R, F>(&self, f: F) -> Result<R, RuntimeError>
    where
        F: FnOnce(&Store) -> Result<R, RuntimeError> + Send + 'static,
        R: Send + 'static,
    {
        let _permit = self.heavy_read_semaphore.acquire().await.map_err(|_| {
            RuntimeError::Storage(StorageError::Io(std::io::Error::other(
                "sqlite heavy read semaphore closed",
            )))
        })?;
        self.read(f).await
    }

    /// Executes a read-only closure on a pooled WAL connection via `spawn_blocking`,
    /// routing in-memory stores through the exclusive writer lane and rejecting released handles.
    pub async fn read<R, F>(&self, f: F) -> Result<R, RuntimeError>
    where
        F: FnOnce(&Store) -> Result<R, RuntimeError> + Send + 'static,
        R: Send + 'static,
    {
        self.ensure_open()?;
        let has_pool = self.readers.read().expect("lock poisoned").is_some();
        if !has_pool {
            return self.write(move |store| f(store)).await;
        }
        let this = self.clone();
        let handle = tokio::task::spawn_blocking(move || this.with_reader_sync(f));
        await_blocking_task(handle).await
    }

    /// Non-blockingly enqueues a write closure onto the FIFO writer lane, returning an awaitable
    /// `PendingStoreWrite<R>` so callers can preserve commit ordering across `Mutex<State>` releases.
    pub fn enqueue_write<R, F>(&self, f: F) -> PendingStoreWrite<R>
    where
        F: FnOnce(&mut Store) -> Result<R, RuntimeError> + Send + 'static,
        R: Send + 'static,
    {
        if let Err(err) = self.ensure_open() {
            return PendingStoreWrite::immediate_err(err);
        }
        let (reply_tx, reply_rx) = oneshot::channel();
        let job = WriterJob::Run(Box::new(move |store| {
            let _ = reply_tx.send(f(store));
        }));
        if let Err(err) = self.writer.try_send_job(job) {
            return PendingStoreWrite::immediate_err(RuntimeError::Storage(err));
        }
        PendingStoreWrite { rx: reply_rx }
    }

    /// Coalesces monotonic `threads.seq` advances per `thread_id` onto a single in-flight FIFO
    /// writer job with genuine async backpressure so rapid metadata updates never drop writes.
    pub async fn advance_thread_seq_coalesced(
        &self,
        thread_id: Uuid,
        seq: i64,
    ) -> Result<(), RuntimeError> {
        self.ensure_open()?;
        {
            let mut pending = self.pending_seq_advances.lock().expect("lock poisoned");
            if let Some(existing) = pending.get_mut(&thread_id) {
                *existing = (*existing).max(seq);
                return Ok(());
            }
        }
        // Reserve the writer permit before inserting into `pending_seq_advances` so cancelling
        // while waiting for backpressure never leaves a stranded map entry behind.
        let permit = self.writer.reserve_job_permit().await?;
        {
            let mut pending = self.pending_seq_advances.lock().expect("lock poisoned");
            if let Some(existing) = pending.get_mut(&thread_id) {
                *existing = (*existing).max(seq);
                return Ok(());
            }
            pending.insert(thread_id, seq);
        }
        let pending_map = Arc::clone(&self.pending_seq_advances);
        let (reply_tx, reply_rx) = oneshot::channel();
        let job = WriterJob::Run(Box::new(move |store| {
            let latest_seq = pending_map
                .lock()
                .expect("lock poisoned")
                .remove(&thread_id)
                .unwrap_or(seq);
            let _ = reply_tx.send(store.advance_thread_seq(thread_id, latest_seq));
        }));
        permit.send(job);
        PendingStoreWrite { rx: reply_rx }.await
    }

    /// Synchronously enqueues a write closure onto the FIFO writer lane from a non-Tokio context
    /// with blocking backpressure (never drops silently).
    pub(crate) fn write_blocking<F>(&self, context: &'static str, f: F)
    where
        F: FnOnce(&mut Store) -> Result<(), RuntimeError> + Send + 'static,
    {
        if self.ensure_open().is_err() {
            return;
        }
        let job = WriterJob::Run(Box::new(move |store| {
            if let Err(err) = f(store) {
                log::warn!(target: "pamu::storage", "{context} failed: {err}");
            }
        }));
        if let Err(err) = self.writer.blocking_send_job(job) {
            log::warn!(target: "pamu::storage", "failed to enqueue {context}: {err}");
        }
    }

    /// Executes a write closure sequentially on the exclusive FIFO writer lane with async backpressure.
    pub async fn write<R, F>(&self, f: F) -> Result<R, RuntimeError>
    where
        F: FnOnce(&mut Store) -> Result<R, RuntimeError> + Send + 'static,
        R: Send + 'static,
    {
        self.ensure_open()?;
        let (reply_tx, reply_rx) = oneshot::channel();
        let job = WriterJob::Run(Box::new(move |store| {
            let _ = reply_tx.send(f(store));
        }));
        self.writer
            .send_job_async(job)
            .await
            .map_err(RuntimeError::Storage)?;
        PendingStoreWrite { rx: reply_rx }.await
    }

    /// Synchronously executes a one-time startup write during `RuntimeBuilder::build()` before any
    /// runtime state lock exists, keeping on-disk SQLite state quiescent once construction returns.
    pub fn run_startup_init_sync<R, F>(&self, f: F) -> Result<R, RuntimeError>
    where
        F: FnOnce(&mut Store) -> Result<R, RuntimeError> + Send + 'static,
        R: Send + 'static,
    {
        self.ensure_open()?;
        let (reply_tx, reply_rx) = std_mpsc::sync_channel(1);
        let job = WriterJob::Run(Box::new(move |store| {
            let _ = reply_tx.send(f(store));
        }));
        self.writer
            .try_send_job(job)
            .map_err(RuntimeError::Storage)?;
        reply_rx.recv().map_err(|_| {
            RuntimeError::Storage(StorageError::Io(std::io::Error::other(
                "sqlite writer thread terminated",
            )))
        })?
    }

    /// Synchronously executes a read-only closure on a pooled WAL connection, or routes
    /// through the writer lane when running against an in-memory store.
    pub(crate) fn read_sync<R, F>(&self, f: F) -> Result<R, RuntimeError>
    where
        F: FnOnce(&Store) -> Result<R, RuntimeError> + Send + 'static,
        R: Send + 'static,
    {
        self.ensure_open()?;
        let has_pool = self.readers.read().expect("lock poisoned").is_some();
        if has_pool {
            return self.with_reader_sync(f);
        }
        let (reply_tx, reply_rx) = std_mpsc::sync_channel(1);
        let job = WriterJob::Run(Box::new(move |store| {
            let _ = reply_tx.send(f(store));
        }));
        self.writer
            .try_send_job(job)
            .map_err(RuntimeError::Storage)?;
        reply_rx.recv().map_err(|_| {
            RuntimeError::Storage(StorageError::Io(std::io::Error::other(
                "sqlite writer thread terminated",
            )))
        })?
    }

    /// Synchronously executes a read-only closure on a pooled WAL connection inside `spawn_blocking`.
    fn with_reader_sync<R, F>(&self, f: F) -> Result<R, RuntimeError>
    where
        F: FnOnce(&Store) -> Result<R, RuntimeError> + Send + 'static,
        R: Send + 'static,
    {
        let readers_guard = self.readers.read().expect("lock poisoned");
        self.ensure_open()?;
        if let Some(pool) = readers_guard.as_ref() {
            let conn = pool.get().map_err(|err| {
                RuntimeError::Storage(StorageError::Io(std::io::Error::other(format!(
                    "sqlite read pool unavailable: {err}"
                ))))
            })?;
            return f(&conn);
        }
        drop(readers_guard);
        let (reply_tx, reply_rx) = std_mpsc::sync_channel(1);
        let job = WriterJob::Run(Box::new(move |store| {
            let _ = reply_tx.send(f(store));
        }));
        self.writer
            .blocking_send_job(job)
            .map_err(RuntimeError::Storage)?;
        reply_rx.recv().map_err(|_| {
            RuntimeError::Storage(StorageError::Io(std::io::Error::other(
                "sqlite writer thread terminated",
            )))
        })?
    }

    /// Releases non-essential SQLite page-cache memory on both the writer and all idle pooled WAL readers.
    pub async fn shrink_memory(&self) -> Result<(), RuntimeError> {
        self.write(|store| store.shrink_memory()).await?;
        self.ensure_open()?;
        let this = self.clone();
        let handle = tokio::task::spawn_blocking(move || {
            let guard = this.readers.read().expect("lock poisoned");
            let Some(pool) = guard.as_ref() else {
                return Ok(());
            };
            // Check out all pool slots simultaneously so each physical WAL reader shrinks its page cache.
            let mut conns = Vec::with_capacity(MAX_READ_POOL_SIZE as usize);
            for _ in 0..MAX_READ_POOL_SIZE {
                match pool.try_get() {
                    Some(conn) => conns.push(conn),
                    None => break,
                }
            }
            for conn in &conns {
                let _ = conn.shrink_memory();
            }
            Ok(())
        });
        await_blocking_task(handle).await
    }

    /// Drains all previously enqueued writes, drops the read pool, replaces the writer with
    /// an in-memory DB, and joins the dedicated writer OS thread off the Tokio worker pool.
    pub async fn release_handles(&self) -> Result<(), RuntimeError> {
        self.closed.store(true, Ordering::Release);
        let (reply_tx, reply_rx) = oneshot::channel();
        let job = WriterJob::ReleaseHandles {
            readers: Arc::clone(&self.readers),
            reply: reply_tx,
        };
        if self.writer.send_job_async(job).await.is_ok() {
            reply_rx.await.unwrap_or(Ok(()))?;
        }
        if let Some(handle) = self.writer.take_thread_for_join() {
            let _ = tokio::task::spawn_blocking(move || {
                if handle.join().is_err() {
                    log::error!(target: "pamu::storage", "sqlite writer thread panicked during release");
                }
            })
            .await;
        }
        Ok(())
    }

    /// Rejects asynchronous store work once handle release begins.
    fn ensure_open(&self) -> Result<(), RuntimeError> {
        if self.closed.load(Ordering::Acquire) {
            Err(crate::RuntimeCoreError::ShuttingDown.into())
        } else {
            Ok(())
        }
    }
}

/// Runs all enqueued SQLite writer jobs sequentially until all `StoreHandle` clones drop.
fn run_writer_loop(mut store: Store, mut rx: tokio_mpsc::Receiver<WriterJob>) {
    while let Some(job) = rx.blocking_recv() {
        match job {
            WriterJob::Run(func) => func(&mut store),
            WriterJob::ReleaseHandles { readers, reply } => {
                let mut readers_guard = readers.write().expect("lock poisoned");
                *readers_guard = None;
                drop(readers_guard);
                let result = Store::open_in_memory().map(|mem| {
                    store = mem;
                });
                let _ = reply.send(result);
            }
        }
    }
}

/// Builds a bounded read-only `r2d2` connection pool over `path` in WAL snapshot mode.
fn build_read_pool(
    path: &Path,
    origin: Arc<StoreOrigin>,
) -> Result<Pool<ReadOnlyStoreManager>, RuntimeError> {
    let flags = OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX;
    let manager = SqliteConnectionManager::file(path)
        .with_flags(flags)
        .with_init(|conn| {
            conn.execute_batch(
                "PRAGMA busy_timeout = 5000;
                 PRAGMA trusted_schema = OFF;
                 PRAGMA query_only = ON;
                 PRAGMA foreign_keys = ON;
                 PRAGMA temp_store = MEMORY;
                 PRAGMA cache_size = -16384;
                 PRAGMA mmap_size = 0;",
            )
        });
    Pool::builder()
        .max_size(MAX_READ_POOL_SIZE)
        .build(ReadOnlyStoreManager(manager, origin))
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
