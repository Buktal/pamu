//! Tracks Pamu-spawned subprocesses with OS-verified ownership so shutdown can reclaim entire
//! process trees without ever signalling external processes outside Pamu's ownership.
//! Windows binds each child to a `KILL_ON_JOB_CLOSE` Job Object; Unix isolates each child in its
//! own process group and only signals that PGID before the child handle is reaped.

use std::{
    collections::HashMap,
    io,
    process::ExitStatus,
    sync::{
        Arc, Mutex, OnceLock,
        atomic::{AtomicBool, AtomicU64, Ordering},
    },
};

use process_wrap::tokio::{ChildWrapper, CommandWrap, KillOnDrop};
use tokio::process::{ChildStderr, ChildStdin, ChildStdout, Command};

/// Maximum number of simultaneously tracked Pamu-spawned subprocesses.
/// Exceeding this bound rejects new spawns after pruning already-exited entries.
pub const MAX_MANAGED_PROCESSES: usize = 256;

static NEXT_PROCESS_ID: AtomicU64 = AtomicU64::new(1);

/// Internal registry holding termination handles for currently live Pamu-owned child processes.
/// Entries are pruned automatically when children exit or are dropped.
#[derive(Default)]
pub(crate) struct ProcessRegistry {
    pub(crate) entries: HashMap<u64, Arc<ProcessOwner>>,
}

impl ProcessRegistry {
    // Registers a verified owner handle while enforcing MAX_MANAGED_PROCESSES after pruning dead entries.
    pub(crate) fn register(&mut self, owner: Arc<ProcessOwner>) -> Result<u64, String> {
        self.prune_reaped();
        if self.entries.len() >= MAX_MANAGED_PROCESSES {
            return Err("受管子进程数量已达上限".into());
        }
        let id = NEXT_PROCESS_ID.fetch_add(1, Ordering::Relaxed);
        self.entries.insert(id, owner);
        Ok(id)
    }

    // Removes a child entry once reaped or dropped.
    fn unregister(&mut self, id: u64) {
        self.entries.remove(&id);
    }

    // Removes any entries already marked reaped to free slots before checking the upper bound.
    fn prune_reaped(&mut self) {
        self.entries.retain(|_, owner| !owner.is_reaped());
    }

    // Snapshots all active owners for bulk reclamation during forced shutdown.
    fn snapshot_live(&mut self) -> Vec<Arc<ProcessOwner>> {
        self.prune_reaped();
        self.entries.values().cloned().collect()
    }
}

/// Returns the process-wide registry of Pamu-owned subprocess handles.
fn global_registry() -> &'static Mutex<ProcessRegistry> {
    static REGISTRY: OnceLock<Mutex<ProcessRegistry>> = OnceLock::new();
    REGISTRY.get_or_init(|| Mutex::new(ProcessRegistry::default()))
}

/// Holds OS-verified process-tree termination state shared between `ManagedChild` and the registry.
pub(crate) struct ProcessOwner {
    pub(crate) reaped: AtomicBool,
    pub(crate) platform: PlatformOwner,
}

impl ProcessOwner {
    // Marks the process as reaped so no further termination signal can target a recycled PID.
    pub(crate) fn mark_reaped(&self) {
        self.reaped.store(true, Ordering::Release);
    }

    // Reports whether the underlying child has already been reaped.
    fn is_reaped(&self) -> bool {
        self.reaped.load(Ordering::Acquire)
    }

    // Forcefully terminates the verified process tree if the child has not been reaped yet.
    fn terminate_tree(&self) -> bool {
        if self.is_reaped() {
            return false;
        }
        self.platform.terminate_tree()
    }

    // Sends a graceful process-group termination signal on Unix if the child has not been reaped yet.
    fn terminate_tree_graceful(&self) -> bool {
        if self.is_reaped() {
            return false;
        }
        self.platform.terminate_tree_graceful()
    }
}

/// Registers a verified `ProcessOwner` in the global reclamation registry, terminating its tree on overflow.
fn register_process_owner(owner: &Arc<ProcessOwner>) -> Result<u64, String> {
    let mut registry = global_registry()
        .lock()
        .expect("process registry lock poisoned");
    match registry.register(Arc::clone(owner)) {
        Ok(id) => Ok(id),
        Err(error) => {
            owner.terminate_tree();
            Err(error)
        }
    }
}

/// Marks a `ProcessOwner` reaped and removes its entry from the global reclamation registry.
fn unregister_process_owner(id: u64, owner: &ProcessOwner) {
    owner.mark_reaped();
    let mut registry = global_registry()
        .lock()
        .expect("process registry lock poisoned");
    registry.unregister(id);
}

/// Standalone OS-verified process-tree guard for externally spawned child PIDs (such as `portable-pty` shells).
/// Binds the process to a Windows `KILL_ON_JOB_CLOSE` Job Object or Unix isolated PGID and registers it
/// in the global reclamation registry so shutdown and the 15s exit watchdog reclaim its entire subtree.
pub struct ManagedProcessGuard {
    id: u64,
    owner: Arc<ProcessOwner>,
}

impl ManagedProcessGuard {
    /// Attaches an externally spawned child PID (such as a PTY shell leader) to OS-verified tree ownership.
    pub fn attach_pid(pid: u32) -> Result<Self, String> {
        let platform = PlatformOwner::attach_pid(pid);
        let owner = Arc::new(ProcessOwner {
            reaped: AtomicBool::new(false),
            platform,
        });
        let id = register_process_owner(&owner)?;
        Ok(Self { id, owner })
    }

    /// Sends a graceful termination signal to the tracked process group on Unix (`SIGHUP`/`SIGTERM`).
    /// Returns `false` on Windows where graceful PTY shutdown is driven by closing the ConPTY handle.
    pub fn terminate_graceful(&self) -> bool {
        self.owner.terminate_tree_graceful()
    }

    /// Forcefully terminates the verified process tree (child and all descendants).
    pub fn terminate_tree(&self) -> bool {
        self.owner.terminate_tree()
    }

    /// Reports whether this guard has already been marked reaped.
    pub fn is_reaped(&self) -> bool {
        self.owner.is_reaped()
    }

    /// Marks the underlying process as reaped and removes its entry from the global reclamation registry.
    pub fn mark_reaped(&self) {
        unregister_process_owner(self.id, &self.owner);
    }
}

impl Drop for ManagedProcessGuard {
    // Terminates any still-live owned tree on drop and unregisters from the global table.
    fn drop(&mut self) {
        if !self.owner.is_reaped() {
            let _ = self.owner.terminate_tree();
        }
        self.mark_reaped();
    }
}

/// Structured subprocess spawn failure distinguishing capacity rejection from OS launch errors.
pub(crate) enum ManagedSpawnError {
    CapReached(String),
    Io(io::Error),
}

impl From<ManagedSpawnError> for String {
    // Converts ManagedSpawnError into the user-displayable launch error text.
    fn from(error: ManagedSpawnError) -> Self {
        match error {
            ManagedSpawnError::CapReached(msg) => msg,
            ManagedSpawnError::Io(err) => format!("无法启动 Provider 进程：{err}"),
        }
    }
}

/// Subprocess wrapper guaranteeing OS-verified tree ownership via `process-wrap` and automatic
/// registry cleanup. Dropping or closing a `ManagedChild` cleans up the entire process subtree.
pub struct ManagedChild {
    id: u64,
    child: Box<dyn ChildWrapper>,
    owner: Arc<ProcessOwner>,
}

impl ManagedChild {
    /// Spawns a command under `process-wrap` process-tree ownership and registers it for reclamation.
    pub fn spawn(command: Command) -> Result<Self, String> {
        Self::spawn_classified(command).map_err(String::from)
    }

    // Spawns a command under process-wrap ownership while preserving raw io::Error vs cap classification.
    pub(crate) fn spawn_classified(command: Command) -> Result<Self, ManagedSpawnError> {
        // Reserve capacity before spawning so overflow never leaves an untracked child process.
        {
            let mut registry = global_registry()
                .lock()
                .expect("process registry lock poisoned");
            registry.prune_reaped();
            if registry.entries.len() >= MAX_MANAGED_PROCESSES {
                return Err(ManagedSpawnError::CapReached(
                    "受管子进程数量已达上限".into(),
                ));
            }
        }
        let mut wrapped = CommandWrap::from(command);
        #[cfg(windows)]
        {
            wrapped
                .wrap(process_wrap::tokio::CreationFlags(
                    pamu_provider_api::util::WINDOWS_CREATE_NO_WINDOW,
                ))
                .wrap(process_wrap::tokio::JobObject);
        }
        #[cfg(unix)]
        {
            wrapped.wrap(process_wrap::tokio::ProcessGroup::leader());
        }
        wrapped.wrap(KillOnDrop);

        let mut child = wrapped.spawn().map_err(ManagedSpawnError::Io)?;
        let owner = Arc::new(ProcessOwner {
            reaped: AtomicBool::new(false),
            platform: PlatformOwner::attach(child.as_ref()),
        });
        let id = match register_process_owner(&owner) {
            Ok(id) => id,
            Err(error) => {
                let _ = child.start_kill();
                return Err(ManagedSpawnError::CapReached(error));
            }
        };
        Ok(Self { id, child, owner })
    }

    /// Returns the OS process identifier while the child is still running.
    pub fn id(&self) -> Option<u32> {
        self.child.id()
    }

    /// Takes the child's stdin pipe if configured as piped.
    pub fn take_stdin(&mut self) -> Option<ChildStdin> {
        self.child.stdin().take()
    }

    /// Takes the child's stdout pipe if configured as piped.
    pub fn take_stdout(&mut self) -> Option<ChildStdout> {
        self.child.stdout().take()
    }

    /// Takes the child's stderr pipe if configured as piped.
    pub fn take_stderr(&mut self) -> Option<ChildStderr> {
        self.child.stderr().take()
    }

    /// Polls for process exit without blocking, releasing ownership tracking once reaped.
    pub fn try_wait(&mut self) -> io::Result<Option<ExitStatus>> {
        let status = self.child.try_wait()?;
        if status.is_some() {
            self.release_tracking();
        }
        Ok(status)
    }

    /// Waits asynchronously for the direct child process to exit and releases ownership tracking.
    pub async fn wait(&mut self) -> io::Result<ExitStatus> {
        let status = self.child.wait().await?;
        self.release_tracking();
        Ok(status)
    }

    /// Terminates the verified process tree (child and descendants) and reaps the direct child.
    pub async fn kill_tree(&mut self) -> io::Result<()> {
        let _ = self.child.start_kill();
        let _ = self.owner.terminate_tree();
        let _ = self.child.wait().await;
        self.release_tracking();
        Ok(())
    }

    // Marks the child reaped and removes its entry from the global reclamation registry.
    fn release_tracking(&self) {
        unregister_process_owner(self.id, &self.owner);
    }
}

impl Drop for ManagedChild {
    // Terminates any still-live owned tree on drop and unregisters from the global table.
    fn drop(&mut self) {
        if self.child.try_wait().ok().flatten().is_none() {
            let _ = self.child.start_kill();
            let _ = self.owner.terminate_tree();
        }
        self.release_tracking();
    }
}

/// Terminates all currently tracked Pamu-spawned child process trees and returns how many were signalled.
pub fn reclaim_all_managed_processes() -> usize {
    let owners = {
        let mut registry = global_registry()
            .lock()
            .expect("process registry lock poisoned");
        registry.snapshot_live()
    };
    let mut reclaimed = 0usize;
    for owner in owners {
        if owner.terminate_tree() {
            reclaimed += 1;
        }
    }
    reclaimed
}

/// Reports whether an OS process with the given PID is currently alive.
pub fn is_process_alive(pid: u32) -> bool {
    platform::is_process_alive(pid)
}

/// Reports whether `pid` belongs to the current Pamu process or any live Pamu-managed child/descendant
/// process tree tracked in the global ownership registry.
pub fn is_pamu_owned_pid(pid: u32) -> bool {
    if pid == 0 {
        return false;
    }
    if pid == std::process::id() {
        return true;
    }
    let owners = {
        let mut registry = global_registry()
            .lock()
            .expect("process registry lock poisoned");
        registry.snapshot_live()
    };
    owners
        .iter()
        .any(|owner| !owner.is_reaped() && owner.platform.owns_pid(pid))
}

#[cfg(windows)]
mod platform {
    use std::{
        any::Any,
        ffi::c_void,
        mem::size_of,
        os::windows::io::{AsHandle, AsRawHandle},
        ptr,
        sync::Mutex,
    };

    use process_wrap::tokio::{ChildWrapper, JobObjectChild, JobObjectHandle};
    use windows_sys::Win32::{
        Foundation::{
            CloseHandle, DUPLICATE_SAME_ACCESS, DuplicateHandle, ERROR_ACCESS_DENIED, GetLastError,
            HANDLE, STILL_ACTIVE,
        },
        System::{
            JobObjects::{
                AssignProcessToJobObject, CreateJobObjectW, IsProcessInJob,
                JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
                JobObjectExtendedLimitInformation, SetInformationJobObject, TerminateJobObject,
            },
            Threading::{
                GetCurrentProcess, GetExitCodeProcess, OpenProcess,
                PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_SET_QUOTA, PROCESS_TERMINATE,
                TerminateProcess,
            },
        },
    };

    /// Wraps an owned Win32 kernel handle closed automatically on drop.
    struct OwnedHandle(HANDLE);

    // SAFETY: Win32 Job Object and process handles are kernel handles safe to send behind a Mutex.
    unsafe impl Send for OwnedHandle {}

    impl Drop for OwnedHandle {
        // Closes the kernel handle; for Job Objects this also triggers KILL_ON_JOB_CLOSE.
        fn drop(&mut self) {
            if !self.0.is_null() {
                // SAFETY: `self.0` is an exclusively owned valid handle.
                unsafe {
                    CloseHandle(self.0);
                }
            }
        }
    }

    enum WindowsHandle {
        WrappedJob(JobObjectHandle),
        OwnedJob(OwnedHandle),
        Process(OwnedHandle),
    }

    /// Windows ownership handle backed by a `KILL_ON_JOB_CLOSE` Job Object with a duplicated process-handle fallback.
    pub(crate) struct PlatformOwner {
        pid: Option<u32>,
        handle: Mutex<Option<WindowsHandle>>,
    }

    // Checks whether an OS process with the given PID is currently alive on Windows.
    pub(super) fn is_process_alive(pid: u32) -> bool {
        if pid == 0 {
            return false;
        }
        // SAFETY: Standard Win32 limited query handle opened and closed within this helper.
        unsafe {
            let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
            if handle.is_null() {
                return GetLastError() == ERROR_ACCESS_DENIED;
            }
            let mut exit_code: u32 = 0;
            let ok = GetExitCodeProcess(handle, &raw mut exit_code) != 0;
            CloseHandle(handle);
            ok && exit_code == STILL_ACTIVE as u32
        }
    }

    // Walks `process-wrap` wrapper layers to clone the active JobObjectHandle without creating a second Job Object.
    fn find_job_handle(mut child: &dyn ChildWrapper) -> Option<JobObjectHandle> {
        loop {
            if let Some(job_child) = (child as &dyn Any).downcast_ref::<JobObjectChild>() {
                return Some(job_child.job_handle().clone());
            }
            let next = child.inner();
            if std::ptr::eq(child, next) {
                return None;
            }
            child = next;
        }
    }

    impl PlatformOwner {
        // Reuses the `process-wrap` JobObjectHandle directly, falling back to a duplicated process handle.
        pub(super) fn attach(child: &dyn ChildWrapper) -> Self {
            let pid = child.id();
            if let Some(job) = find_job_handle(child) {
                return Self {
                    pid,
                    handle: Mutex::new(Some(WindowsHandle::WrappedJob(job))),
                };
            }
            let Some(raw_handle) = child.process_handle().map(|handle| handle.as_raw_handle())
            else {
                return Self {
                    pid,
                    handle: Mutex::new(None),
                };
            };
            let fallback =
                duplicate_process_handle(raw_handle as HANDLE).map(WindowsHandle::Process);
            Self {
                pid,
                handle: Mutex::new(fallback),
            }
        }

        // Opens a live child PID and binds it to a KILL_ON_JOB_CLOSE Job Object, falling back to the opened handle.
        pub(super) fn attach_pid(pid: u32) -> Self {
            // SAFETY: Standard Win32 OpenProcess with quota + terminate rights for an owned child PID.
            let raw_process = unsafe { OpenProcess(PROCESS_SET_QUOTA | PROCESS_TERMINATE, 0, pid) };
            if raw_process.is_null() {
                return Self {
                    pid: Some(pid),
                    handle: Mutex::new(None),
                };
            }
            let owned_process = OwnedHandle(raw_process);
            if let Some(job) = create_and_assign_job(owned_process.0) {
                return Self {
                    pid: Some(pid),
                    handle: Mutex::new(Some(WindowsHandle::OwnedJob(job))),
                };
            }
            Self {
                pid: Some(pid),
                handle: Mutex::new(Some(WindowsHandle::Process(owned_process))),
            }
        }

        // Reports whether `pid` is this child or a live descendant inside its Windows Job Object.
        pub(super) fn owns_pid(&self, pid: u32) -> bool {
            if self.pid == Some(pid) {
                return true;
            }
            let guard = self.handle.lock().expect("platform handle lock poisoned");
            let job_raw: HANDLE = match guard.as_ref() {
                Some(WindowsHandle::WrappedJob(job)) => job.as_handle().as_raw_handle() as HANDLE,
                Some(WindowsHandle::OwnedJob(job)) => job.0,
                Some(WindowsHandle::Process(_)) | None => return false,
            };
            // SAFETY: Queries job membership using a read-only process handle closed before returning.
            unsafe {
                let proc_handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
                if proc_handle.is_null() {
                    return false;
                }
                let mut in_job: i32 = 0;
                let ok = IsProcessInJob(proc_handle, job_raw, &raw mut in_job) != 0;
                CloseHandle(proc_handle);
                ok && in_job != 0
            }
        }

        // Windows graceful PTY shutdown is driven by closing the ConPTY handle; no separate OS signal is used.
        pub(super) fn terminate_tree_graceful(&self) -> bool {
            false
        }

        // Terminates every process in the verified Job Object tree, or the verified child process handle on fallback.
        pub(super) fn terminate_tree(&self) -> bool {
            let guard = self.handle.lock().expect("platform handle lock poisoned");
            match guard.as_ref() {
                Some(WindowsHandle::WrappedJob(job)) => job.terminate(1).is_ok(),
                // SAFETY: `job.0` is an active Job Object handle protected by `self.handle`.
                Some(WindowsHandle::OwnedJob(job)) => unsafe { TerminateJobObject(job.0, 1) != 0 },
                // SAFETY: `proc_handle.0` is a duplicated handle to the exact child spawned by Pamu.
                Some(WindowsHandle::Process(proc_handle)) => unsafe {
                    TerminateProcess(proc_handle.0, 1) != 0
                },
                None => false,
            }
        }

        #[cfg(test)]
        // Constructs an inert Windows owner handle for deterministic registry cap tests.
        pub(crate) fn empty_for_test() -> Self {
            Self {
                pid: None,
                handle: Mutex::new(None),
            }
        }
    }

    // Creates a KILL_ON_JOB_CLOSE Job Object and assigns the child process handle to it.
    fn create_and_assign_job(raw_process: HANDLE) -> Option<OwnedHandle> {
        // SAFETY: Null security attributes and name create an anonymous local Job Object.
        let job = unsafe { CreateJobObjectW(ptr::null(), ptr::null()) };
        if job.is_null() {
            return None;
        }
        let handle = OwnedHandle(job);
        let mut limits: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = unsafe { std::mem::zeroed() };
        limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        // SAFETY: `limits` matches `JobObjectExtendedLimitInformation` and its exact byte size.
        let configured = unsafe {
            SetInformationJobObject(
                handle.0,
                JobObjectExtendedLimitInformation,
                (&raw const limits).cast::<c_void>(),
                size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
            )
        };
        if configured == 0 {
            return None;
        }
        // SAFETY: `raw_process` is the live OS handle of the child process owned by `Child`.
        let assigned = unsafe { AssignProcessToJobObject(handle.0, raw_process) };
        (assigned != 0).then_some(handle)
    }

    // Duplicates the child's OS process handle so fallback termination stays bound to the exact spawned process.
    fn duplicate_process_handle(raw_process: HANDLE) -> Option<OwnedHandle> {
        let mut duplicated: HANDLE = ptr::null_mut();
        // SAFETY: Duplicates `raw_process` within the current process using standard Win32 handle duplication.
        let ok = unsafe {
            let current = GetCurrentProcess();
            DuplicateHandle(
                current,
                raw_process,
                current,
                &raw mut duplicated,
                0,
                0,
                DUPLICATE_SAME_ACCESS,
            )
        };
        (ok != 0 && !duplicated.is_null()).then_some(OwnedHandle(duplicated))
    }
}

#[cfg(unix)]
mod platform {
    use std::io;

    use process_wrap::tokio::ChildWrapper;

    /// Unix ownership handle backed by the child's isolated process group ID (`pgid == pid`).
    pub(crate) struct PlatformOwner {
        pgid: Option<libc::pid_t>,
    }

    // Checks whether an OS process with the given PID is currently alive on Unix.
    pub(super) fn is_process_alive(pid: u32) -> bool {
        let Ok(raw_pid) = libc::pid_t::try_from(pid) else {
            return false;
        };
        if raw_pid <= 0 {
            return false;
        }
        // SAFETY: Signal 0 only tests process existence without delivering a signal.
        unsafe {
            libc::kill(raw_pid, 0) == 0
                || io::Error::last_os_error().raw_os_error() == Some(libc::EPERM)
        }
    }

    impl PlatformOwner {
        // Records the child's process group identifier while the `Child` handle remains unreaped.
        pub(super) fn attach(child: &dyn ChildWrapper) -> Self {
            let pgid = child
                .id()
                .and_then(|pid| libc::pid_t::try_from(pid).ok())
                .filter(|pgid| *pgid > 0);
            Self { pgid }
        }

        // Records a PTY session leader PID whose `setsid()` places it in its own process group (`pgid == pid`).
        pub(super) fn attach_pid(pid: u32) -> Self {
            let pgid = libc::pid_t::try_from(pid).ok().filter(|pgid| *pgid > 0);
            Self { pgid }
        }

        // Reports whether `pid` belongs to this child's isolated process group.
        pub(super) fn owns_pid(&self, pid: u32) -> bool {
            let Some(pgid) = self.pgid else {
                return false;
            };
            let Ok(raw_pid) = libc::pid_t::try_from(pid) else {
                return false;
            };
            if raw_pid <= 0 {
                return false;
            }
            if raw_pid == pgid {
                return true;
            }
            // SAFETY: `getpgid` queries the process group of `raw_pid` without side effects.
            unsafe { libc::getpgid(raw_pid) == pgid }
        }

        // Signals the isolated process group with SIGHUP and SIGTERM for graceful interactive shell exit.
        pub(super) fn terminate_tree_graceful(&self) -> bool {
            let Some(pgid) = self.pgid else {
                return false;
            };
            // SAFETY: `pgid` belongs to a Pamu-spawned isolated process group and is guaranteed unreaped.
            let hup = unsafe { libc::killpg(pgid, libc::SIGHUP) == 0 };
            let term = unsafe { libc::killpg(pgid, libc::SIGTERM) == 0 };
            hup || term
        }

        // Signals the isolated process group with SIGKILL while `ProcessOwner` guarantees it is unreaped.
        pub(super) fn terminate_tree(&self) -> bool {
            let Some(pgid) = self.pgid else {
                return false;
            };
            // SAFETY: `pgid` was created via `process_group(0)` and `ProcessOwner` ensures it is unreaped.
            unsafe { libc::killpg(pgid, libc::SIGKILL) == 0 }
        }

        #[cfg(test)]
        // Constructs an inert Unix owner handle for deterministic registry cap tests.
        pub(crate) fn empty_for_test() -> Self {
            Self { pgid: None }
        }
    }
}

pub(crate) use platform::PlatformOwner;
