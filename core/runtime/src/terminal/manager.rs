//! Host-decoupled `TerminalManager` owning interactive PTY session lifecycles, global active PTY
//! concurrency upper bound (64 active PTYs globally; no per-execution-root cap), unified workspace
//! path boundary `cwd` validation, 64 KiB write validation, and parallel shutdown reclamation.

use std::{
    collections::{HashMap, HashSet},
    future::Future,
    path::{Path, PathBuf},
    pin::Pin,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
    },
};

use uuid::Uuid;

use crate::{
    RuntimeError,
    workspace::{ExecutionRoot, WorkspaceRoots, normalize_identity_key},
    workspace_files::resolve_workspace_directory_path,
    worktrees::WorktreeRemovalGate,
};

use super::{
    backpressure::TerminalSubscription,
    live_pty::PtyLaunchCommand,
    model::{
        CreateTerminalInput, TERMINAL_DEFAULT_COLS, TERMINAL_DEFAULT_ROWS, TERMINAL_MAX_COLS,
        TERMINAL_MAX_ROWS, TERMINAL_MIN_COLS, TERMINAL_MIN_ROWS, TerminalPolicy,
        TerminalSessionInfo,
    },
    pty_session::{SessionHandle, SessionSpawnSpec},
    shell::{normalize_terminal_shell_input, resolve_terminal_shell},
};

/// Trims `value` and maps empty strings to `None`.
fn normalize_trimmed_option(value: Option<&str>) -> Option<String> {
    value
        .map(str::trim)
        .filter(|trimmed| !trimmed.is_empty())
        .map(str::to_string)
}

/// Host-independent manager coordinating all active and exited terminal sessions in memory.
#[derive(Clone)]
pub struct TerminalManager {
    inner: Arc<TerminalManagerInner>,
}

/// Shared interior state of `TerminalManager` guarding the session registry, policy, and shutdown flag.
struct TerminalManagerInner {
    policy: TerminalPolicy,
    workspace_roots: WorkspaceRoots,
    removal_gate: Arc<WorktreeRemovalGate>,
    sessions: Mutex<HashMap<Uuid, Arc<SessionHandle>>>,
    shutting_down: AtomicBool,
}

impl TerminalManager {
    /// Creates a `TerminalManager` enforcing `policy` and resolving registered workspaces through `workspace_roots`.
    pub fn new(policy: TerminalPolicy, workspace_roots: WorkspaceRoots) -> Self {
        Self::with_removal_gate(
            policy,
            workspace_roots,
            Arc::new(WorktreeRemovalGate::default()),
        )
    }

    /// Creates a `TerminalManager` coordinated with a shared `WorktreeRemovalGate` (used by `RuntimeServices`).
    pub(crate) fn with_removal_gate(
        policy: TerminalPolicy,
        workspace_roots: WorkspaceRoots,
        removal_gate: Arc<WorktreeRemovalGate>,
    ) -> Self {
        Self {
            inner: Arc::new(TerminalManagerInner {
                policy,
                workspace_roots,
                removal_gate,
                sessions: Mutex::new(HashMap::new()),
                shutting_down: AtomicBool::new(false),
            }),
        }
    }

    /// Returns a weak async shutdown callback reclaiming all PTY sessions without retaining a strong cycle.
    pub(crate) fn weak_shutdown_callback(
        &self,
    ) -> impl Fn() -> Pin<Box<dyn Future<Output = ()> + Send>> + Send + Sync + 'static {
        let weak = Arc::downgrade(&self.inner);
        move || {
            let upgraded = weak.upgrade().map(|inner| TerminalManager { inner });
            Box::pin(async move {
                if let Some(manager) = upgraded {
                    manager.shutdown_all().await;
                }
            })
        }
    }

    /// Spawns the PTY backing `session` on a blocking thread and removes the reservation on error.
    async fn spawn_terminal_session_pty(
        &self,
        terminal_id: Uuid,
        session: Arc<SessionHandle>,
        canonical_cwd: PathBuf,
        launch: PtyLaunchCommand,
    ) -> Result<TerminalSessionInfo, RuntimeError> {
        let spawn_result = match tokio::task::spawn_blocking(move || {
            session.spawn_pty_with_launch(&canonical_cwd, launch, false)
        })
        .await
        {
            Ok(result) => result,
            Err(_) => Err(RuntimeError::Terminal(
                crate::error::TerminalError::SpawnFailed("终端启动任务异常中止".into()),
            )),
        };

        if let Err(error) = spawn_result {
            self.inner
                .sessions
                .lock()
                .expect("lock poisoned")
                .remove(&terminal_id);
            return Err(error);
        }
        spawn_result
    }

    /// Validates `cwd` within the resolved `ExecutionRoot`, enforces the global active PTY cap
    /// (64 active globally; exited sessions do not count), resolves the target shell, and spawns a new PTY session.
    pub async fn create(
        &self,
        input: CreateTerminalInput,
        configured_shell: Option<String>,
    ) -> Result<TerminalSessionInfo, RuntimeError> {
        self.create_with_optional_launch(input, configured_shell, None, None)
            .await
    }

    /// Spawns a dedicated PTY session executing `launch` directly as its root process (used by worktree setup).
    pub(crate) async fn create_script_session(
        &self,
        input: CreateTerminalInput,
        configured_shell: Option<String>,
        launch: PtyLaunchCommand,
    ) -> Result<TerminalSessionInfo, RuntimeError> {
        self.create_with_optional_launch(input, configured_shell, Some(launch), None)
            .await
    }

    /// Spawns a dedicated PTY session tagged with `script_id` executing `launch` directly as its root process.
    pub(crate) async fn create_script_session_with_id(
        &self,
        input: CreateTerminalInput,
        configured_shell: Option<String>,
        launch: PtyLaunchCommand,
        script_id: Option<String>,
    ) -> Result<TerminalSessionInfo, RuntimeError> {
        self.create_with_optional_launch(input, configured_shell, Some(launch), script_id)
            .await
    }

    /// Spawns a workspace-free setup PTY in the user's home directory running a host-resolved command.
    /// Counts toward the global active PTY cap and reclaims its process tree via `ManagedProcessGuard`.
    pub async fn create_setup_session(
        &self,
        command: &str,
        label: Option<String>,
        cols: Option<u16>,
        rows: Option<u16>,
        configured_shell: Option<String>,
    ) -> Result<TerminalSessionInfo, RuntimeError> {
        self.ensure_not_shutting_down()?;
        let cols = validate_cols(cols.unwrap_or(TERMINAL_DEFAULT_COLS))?;
        let rows = validate_rows(rows.unwrap_or(TERMINAL_DEFAULT_ROWS))?;
        let effective_shell = resolve_terminal_shell(configured_shell.as_deref()).effective_shell;
        let (canonical_cwd, launch) =
            super::setup::prepare_setup_session_launch(command, effective_shell.clone()).await?;
        let terminal_id = Uuid::new_v4();
        let workspace_id = Uuid::nil();
        let execution_root_key = super::setup::SETUP_TERMINAL_EXECUTION_ROOT_KEY.to_string();
        let session_label =
            normalize_trimmed_option(label.as_deref()).unwrap_or_else(|| "Setup".to_string());
        let (session, evicted_exited) = {
            let mut sessions = self.inner.sessions.lock().expect("lock poisoned");
            self.ensure_not_shutting_down()?;
            let evicted_exited =
                evict_excess_exited_sessions(&mut sessions, workspace_id, &execution_root_key);
            self.check_global_active_cap(&sessions)?;
            let session = SessionHandle::new(SessionSpawnSpec {
                terminal_id,
                workspace_id,
                worktree_path: None,
                execution_root_key,
                cwd: canonical_cwd.to_string_lossy().into_owned(),
                relative_cwd: None,
                shell: effective_shell,
                explicit_shell: None,
                label: session_label,
                script_id: None,
                cols,
                rows,
                policy: self.inner.policy,
            });
            sessions.insert(terminal_id, Arc::clone(&session));
            (session, evicted_exited)
        };
        for evicted in evicted_exited {
            evicted.close().await;
        }
        self.spawn_terminal_session_pty(terminal_id, session, canonical_cwd, launch)
            .await
    }

    /// Waits until `terminal_id` exits, errors, or is closed, returning `(session_info, cancelled)`.
    pub(crate) async fn wait_settled(
        &self,
        terminal_id: Uuid,
    ) -> Result<(TerminalSessionInfo, bool), RuntimeError> {
        let session = self.get_session(terminal_id)?;
        Ok(session.wait_settled().await)
    }

    /// Shared creation path handling root validation, global cap reservation, and optional script launch.
    async fn create_with_optional_launch(
        &self,
        input: CreateTerminalInput,
        configured_shell: Option<String>,
        custom_launch: Option<PtyLaunchCommand>,
        script_id: Option<String>,
    ) -> Result<TerminalSessionInfo, RuntimeError> {
        self.ensure_not_shutting_down()?;
        let resolved_root = self
            .inner
            .workspace_roots
            .resolve_execution_root_for_write(ExecutionRoot::new(
                input.workspace_id,
                input.worktree_path.clone(),
            ))
            .await?;
        let execution_path = resolved_root.execution_path.clone();
        let validated_worktree_path = resolved_root.worktree_path.clone();
        let execution_root_key = resolved_root.execution_root_key.clone();
        // Register in-flight startup with the synchronous worktree removal gate before checking caps or inserting the session.
        let _removal_guard = if validated_worktree_path.is_some() {
            Some(self.inner.removal_gate.enter_operation(&execution_path)?)
        } else {
            None
        };

        let cols = validate_cols(input.cols.unwrap_or(TERMINAL_DEFAULT_COLS))?;
        let rows = validate_rows(input.rows.unwrap_or(TERMINAL_DEFAULT_ROWS))?;
        let explicit_shell =
            normalize_terminal_shell_input(input.shell.as_deref()).map_err(|reason| {
                RuntimeError::Terminal(crate::error::TerminalError::InvalidShell(reason.into()))
            })?;
        let effective_shell = explicit_shell
            .clone()
            .unwrap_or_else(|| resolve_terminal_shell(configured_shell.as_deref()).effective_shell);

        let relative_cwd = normalize_trimmed_option(input.cwd.as_deref());
        let relative_for_validate = relative_cwd.clone();
        let canonical_cwd = tokio::task::spawn_blocking(move || {
            validate_terminal_cwd(&execution_path, relative_for_validate.as_deref())
        })
        .await
        .map_err(|_| {
            RuntimeError::Storage(crate::error::StorageError::Io(std::io::Error::other(
                "terminal cwd validation failed",
            )))
        })??;

        let terminal_id = Uuid::new_v4();
        let workspace_id = input.workspace_id;
        let requested_label = normalize_trimmed_option(input.label.as_deref());

        // Reserve the global active PTY slot atomically before spawning OS processes.
        let (session, evicted_exited) = {
            let mut sessions = self.inner.sessions.lock().expect("lock poisoned");
            self.ensure_not_shutting_down()?;
            let evicted_exited =
                evict_excess_exited_sessions(&mut sessions, workspace_id, &execution_root_key);
            self.check_global_active_cap(&sessions)?;

            let label = requested_label.unwrap_or_else(|| {
                allocate_stable_label(&sessions, workspace_id, &execution_root_key, &canonical_cwd)
            });
            let session = SessionHandle::new(SessionSpawnSpec {
                terminal_id,
                workspace_id,
                worktree_path: validated_worktree_path,
                execution_root_key,
                cwd: canonical_cwd.to_string_lossy().into_owned(),
                relative_cwd,
                shell: effective_shell.clone(),
                explicit_shell,
                label,
                script_id: normalize_trimmed_option(script_id.as_deref()),
                cols,
                rows,
                policy: self.inner.policy,
            });
            sessions.insert(terminal_id, Arc::clone(&session));
            (session, evicted_exited)
        };
        drop(_removal_guard);
        for evicted in evicted_exited {
            evicted.close().await;
        }

        let launch = custom_launch.unwrap_or_else(|| PtyLaunchCommand {
            program: effective_shell,
            args: Vec::new(),
            temp_script: None,
        });
        self.spawn_terminal_session_pty(terminal_id, session, canonical_cwd, launch)
            .await
    }

    /// Lists all open terminal sessions across all execution roots (optionally filtered by `workspace_id`).
    pub fn list(&self, workspace_id: Option<Uuid>) -> Vec<TerminalSessionInfo> {
        let mut items: Vec<TerminalSessionInfo> = self
            .inner
            .sessions
            .lock()
            .expect("lock poisoned")
            .values()
            .filter(|session| workspace_id.is_none_or(|id| session.workspace_id() == id))
            .map(|session| session.info())
            .collect();
        items.sort_by_key(|info| (info.created_at, info.terminal_id));
        items
    }

    /// Lists all open terminal sessions belonging to `workspace_id` across its main root and all worktrees.
    pub fn list_for_workspace(&self, workspace_id: Uuid) -> Vec<TerminalSessionInfo> {
        self.list(Some(workspace_id))
    }

    /// Lists open terminal sessions strictly for one execution root:
    /// - `(Some(ws), None)` returns ONLY main-root terminals (`worktree_path.is_none()`).
    /// - `(Some(ws), Some(wt))` returns ONLY terminals bound to `wt`.
    /// - `(None, None)` returns all open sessions globally.
    pub fn list_for_execution_root(
        &self,
        workspace_id: Option<Uuid>,
        worktree_path: Option<&str>,
    ) -> Vec<TerminalSessionInfo> {
        let filter_wt_key = worktree_path
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(|raw| {
                dunce::canonicalize(raw)
                    .ok()
                    .map(|p| normalize_identity_key(&p.to_string_lossy()))
                    .unwrap_or_else(|| normalize_identity_key(raw))
            });
        let mut items: Vec<TerminalSessionInfo> = self
            .inner
            .sessions
            .lock()
            .expect("lock poisoned")
            .values()
            .filter(|session| workspace_id.is_none_or(|id| session.workspace_id() == id))
            .filter(|session| match filter_wt_key.as_deref() {
                Some(wanted_key) => session
                    .worktree_path()
                    .is_some_and(|stored| normalize_identity_key(&stored) == wanted_key),
                None => workspace_id.is_none() || session.worktree_path().is_none(),
            })
            .map(|session| session.info())
            .collect();
        items.sort_by_key(|info| (info.created_at, info.terminal_id));
        items
    }

    /// Counts all open terminal sessions (active or exited) bound to `execution_root_key`.
    pub fn count_for_execution_root(&self, workspace_id: Uuid, execution_root_key: &str) -> usize {
        let wanted = normalize_identity_key(execution_root_key);
        self.inner
            .sessions
            .lock()
            .expect("lock poisoned")
            .values()
            .filter(|session| {
                session.workspace_id() == workspace_id
                    && normalize_identity_key(session.execution_root_key()) == wanted
            })
            .count()
    }

    /// Terminates and removes all open terminal sessions (active or exited) bound to
    /// `execution_root_key` so subsequent worktree directory removal holds no lingering PTY handles.
    pub async fn close_for_execution_root(
        &self,
        workspace_id: Uuid,
        execution_root_key: &str,
    ) -> usize {
        let wanted = normalize_identity_key(execution_root_key);
        self.close_sessions_matching(|session| {
            session.workspace_id() == workspace_id
                && normalize_identity_key(session.execution_root_key()) == wanted
        })
        .await
    }

    /// Stops all active (`starting` or `running`) sessions tagged with `script_id` inside
    /// `execution_root_key`, reclaiming each process tree through `ManagedProcessGuard`.
    pub(crate) async fn stop_active_script_sessions(
        &self,
        workspace_id: Uuid,
        execution_root_key: &str,
        script_id: &str,
    ) -> Vec<Uuid> {
        let wanted_root = normalize_identity_key(execution_root_key);
        let targets: Vec<(Uuid, Arc<SessionHandle>)> = {
            let sessions = self.inner.sessions.lock().expect("lock poisoned");
            sessions
                .iter()
                .filter(|(_, session)| {
                    session.workspace_id() == workspace_id
                        && normalize_identity_key(session.execution_root_key()) == wanted_root
                        && session.script_id().as_deref() == Some(script_id)
                        && session.info().status.is_active_pty()
                })
                .map(|(&id, session)| (id, Arc::clone(session)))
                .collect()
        };
        let mut stopped_ids = Vec::with_capacity(targets.len());
        for (id, session) in targets {
            if session.stop().await.is_ok() {
                stopped_ids.push(id);
            }
        }
        stopped_ids
    }

    /// Terminates and removes all open terminal sessions (active or exited) belonging to `workspace_id`.
    pub async fn close_for_workspace(&self, workspace_id: Uuid) -> usize {
        self.close_sessions_matching(|session| session.workspace_id() == workspace_id)
            .await
    }

    /// Returns a weak async workspace-removing callback closing all terminals bound to the workspace.
    pub(crate) fn weak_workspace_removing_callback(
        &self,
    ) -> impl Fn(Uuid) -> Pin<Box<dyn Future<Output = ()> + Send>> + Send + Sync + 'static {
        let weak = Arc::downgrade(&self.inner);
        move |workspace_id| {
            let weak = weak.clone();
            Box::pin(async move {
                if let Some(inner) = weak.upgrade() {
                    let manager = TerminalManager { inner };
                    let _ = manager.close_for_workspace(workspace_id).await;
                }
            })
        }
    }

    /// Removes and closes every session matching `predicate` concurrently outside the registry lock.
    async fn close_sessions_matching(&self, predicate: impl Fn(&SessionHandle) -> bool) -> usize {
        let targets: Vec<Arc<SessionHandle>> = {
            let mut sessions = self.inner.sessions.lock().expect("lock poisoned");
            let ids: Vec<Uuid> = sessions
                .iter()
                .filter(|(_, session)| predicate(session))
                .map(|(&id, _)| id)
                .collect();
            ids.into_iter()
                .filter_map(|id| sessions.remove(&id))
                .collect()
        };
        let closed_count = targets.len();
        let mut handles = Vec::with_capacity(closed_count);
        for session in targets {
            handles.push(tokio::spawn(async move {
                session.close().await;
            }));
        }
        for handle in handles {
            let _ = handle.await;
        }
        closed_count
    }

    /// Returns the workspace identifier and optional worktree path owning `terminal_id` (used internally on restart).
    fn session_execution_root(&self, terminal_id: Uuid) -> Result<ExecutionRoot, RuntimeError> {
        let session = self.get_session(terminal_id)?;
        Ok(ExecutionRoot::new(
            session.workspace_id(),
            session.worktree_path(),
        ))
    }

    /// Attaches a subscriber to `terminal_id`, returning an atomic snapshot + live bounded event stream.
    pub fn attach(&self, terminal_id: Uuid) -> Result<TerminalSubscription, RuntimeError> {
        self.get_session(terminal_id)?.attach()
    }

    /// Explicitly detaches one subscriber handle without stopping the underlying PTY session.
    pub fn detach(&self, terminal_id: Uuid, subscription_id: Uuid) -> Result<(), RuntimeError> {
        if let Ok(session) = self.get_session(terminal_id) {
            session.detach(subscription_id);
        }
        Ok(())
    }

    /// Validates UTF-8 payload size (<= 64 KiB) and writes it into the running PTY stdin.
    pub async fn write(&self, terminal_id: Uuid, data: String) -> Result<(), RuntimeError> {
        if data.len() > self.inner.policy.max_write_bytes {
            return Err(RuntimeError::Terminal(
                crate::error::TerminalError::WriteTooLarge,
            ));
        }
        let session = self.get_session(terminal_id)?;
        tokio::task::spawn_blocking(move || session.write_bytes(data.as_bytes()))
            .await
            .map_err(|_| {
                RuntimeError::Storage(crate::error::StorageError::Io(std::io::Error::other(
                    "terminal write task failed",
                )))
            })?
    }

    /// Validates `{cols, rows}` and resizes the terminal session's PTY grid.
    pub async fn resize(
        &self,
        terminal_id: Uuid,
        cols: u16,
        rows: u16,
    ) -> Result<TerminalSessionInfo, RuntimeError> {
        let cols = validate_cols(cols)?;
        let rows = validate_rows(rows)?;
        let session = self.get_session(terminal_id)?;
        tokio::task::spawn_blocking(move || session.resize(cols, rows))
            .await
            .map_err(|_| {
                RuntimeError::Storage(crate::error::StorageError::Io(std::io::Error::other(
                    "terminal resize task failed",
                )))
            })?
    }

    /// Gracefully stops a running PTY and force-reclaims its OS process tree after the grace timeout.
    pub async fn stop(&self, terminal_id: Uuid) -> Result<TerminalSessionInfo, RuntimeError> {
        let session = self.get_session(terminal_id)?;
        session.stop().await
    }

    /// Stops any active process in `terminal_id`, re-validates `cwd` against the registered workspace root,
    /// atomically reserves a `Starting` global active slot under the session-registry lock, and spawns a fresh PTY.
    pub async fn restart(
        &self,
        terminal_id: Uuid,
        configured_shell: Option<String>,
    ) -> Result<TerminalSessionInfo, RuntimeError> {
        self.ensure_not_shutting_down()?;
        let target_root = self.session_execution_root(terminal_id)?;
        let resolved_root = self
            .inner
            .workspace_roots
            .resolve_execution_root_for_write(target_root)
            .await?;
        let execution_path = resolved_root.execution_path;
        let _removal_guard = if resolved_root.worktree_path.is_some() {
            Some(self.inner.removal_gate.enter_operation(&execution_path)?)
        } else {
            None
        };
        let session = self.get_session(terminal_id)?;
        // Serialize concurrent restarts on the same terminal so two spawns can never race on `*live_slot`.
        let _restart_guard = session.lock_restart().await;
        self.ensure_not_shutting_down()?;
        let _ = session.stop().await?;

        let relative_cwd = session.relative_cwd();
        let canonical_cwd = match tokio::task::spawn_blocking(move || {
            validate_terminal_cwd(&execution_path, relative_cwd.as_deref())
        })
        .await
        .map_err(|_| {
            RuntimeError::Storage(crate::error::StorageError::Io(std::io::Error::other(
                "terminal cwd validation failed",
            )))
        })? {
            Ok(path) => path,
            Err(error) => {
                session.mark_error(error.to_string());
                return Err(error);
            }
        };

        // Atomically enforce the global active PTY cap before releasing `sessions`.
        {
            let sessions = self.inner.sessions.lock().expect("lock poisoned");
            self.ensure_not_shutting_down()?;
            if !sessions.contains_key(&terminal_id) {
                return Err(RuntimeError::Terminal(
                    crate::error::TerminalError::NotFound,
                ));
            }
            self.check_global_active_cap(&sessions)?;
            session.reserve_restart_slot()?;
        }

        let effective_shell = session
            .explicit_shell()
            .unwrap_or_else(|| resolve_terminal_shell(configured_shell.as_deref()).effective_shell);

        let session_for_spawn = Arc::clone(&session);
        let cwd_for_spawn = canonical_cwd.clone();
        let shell_for_spawn = effective_shell.clone();
        let spawn_result = match tokio::task::spawn_blocking(move || {
            session_for_spawn.spawn_pty(&cwd_for_spawn, &shell_for_spawn, true)
        })
        .await
        {
            Ok(result) => result,
            Err(_) => Err(RuntimeError::Terminal(
                crate::error::TerminalError::SpawnFailed("终端重启任务异常中止".into()),
            )),
        };

        match spawn_result {
            Ok(info) => Ok(info),
            Err(error) => {
                session.mark_error(error.to_string());
                Err(error)
            }
        }
    }

    /// Clears the in-memory scrollback buffer for `terminal_id` and broadcasts `Cleared`.
    pub fn clear(&self, terminal_id: Uuid) -> Result<(), RuntimeError> {
        self.get_session(terminal_id)?.clear()
    }

    /// Terminates the PTY process tree, emits `Closed`, and removes `terminal_id` from the manager.
    pub async fn close(&self, terminal_id: Uuid) -> Result<(), RuntimeError> {
        let session = self
            .inner
            .sessions
            .lock()
            .expect("lock poisoned")
            .remove(&terminal_id)
            .ok_or(RuntimeError::Terminal(
                crate::error::TerminalError::NotFound,
            ))?;
        session.close().await;
        Ok(())
    }

    /// Stops accepting new sessions and terminates/reclaims every managed PTY process tree in parallel.
    pub async fn shutdown_all(&self) {
        self.inner.shutting_down.store(true, Ordering::Release);
        let sessions: Vec<Arc<SessionHandle>> = {
            let mut guard = self.inner.sessions.lock().expect("lock poisoned");
            guard.drain().map(|(_, session)| session).collect()
        };

        let mut handles = Vec::with_capacity(sessions.len());
        for session in sessions {
            handles.push(tokio::spawn(async move {
                session.close().await;
            }));
        }
        for handle in handles {
            let _ = handle.await;
        }
    }

    /// Rejects creating or restarting terminals once manager shutdown has started.
    fn ensure_not_shutting_down(&self) -> Result<(), RuntimeError> {
        if self.inner.shutting_down.load(Ordering::Acquire) {
            return Err(RuntimeError::Core(
                crate::error::RuntimeCoreError::ShuttingDown,
            ));
        }
        Ok(())
    }

    /// Looks up one open terminal session by ID.
    fn get_session(&self, terminal_id: Uuid) -> Result<Arc<SessionHandle>, RuntimeError> {
        self.inner
            .sessions
            .lock()
            .expect("lock poisoned")
            .get(&terminal_id)
            .cloned()
            .ok_or(RuntimeError::Terminal(
                crate::error::TerminalError::NotFound,
            ))
    }

    /// Enforces the global active PTY ceiling (`starting | running`) without evicting existing sessions.
    fn check_global_active_cap(
        &self,
        sessions: &HashMap<Uuid, Arc<SessionHandle>>,
    ) -> Result<(), RuntimeError> {
        let active = sessions
            .values()
            .filter(|session| session.is_active_pty())
            .count();
        if active >= self.inner.policy.max_global_active {
            return Err(RuntimeError::Terminal(
                crate::error::TerminalError::GlobalLimitReached,
            ));
        }
        Ok(())
    }
}

/// Maximum retained exited terminal tabs per execution root before evicting the oldest exited tab.
const MAX_EXITED_TERMINALS_PER_ROOT: usize = 16;
/// Maximum retained exited terminal tabs globally before evicting the oldest exited tab.
const MAX_GLOBAL_EXITED_TERMINALS: usize = 64;

/// Evicts the oldest non-active (`Exited`/`Error`) terminal sessions exceeding per-root or global caps
/// so retained scrollback buffers and exited OS process guards never grow without bound.
fn evict_excess_exited_sessions(
    sessions: &mut HashMap<Uuid, Arc<SessionHandle>>,
    workspace_id: Uuid,
    execution_root_key: &str,
) -> Vec<Arc<SessionHandle>> {
    let mut evicted = Vec::new();
    let mut root_exited: Vec<(i64, Uuid)> = sessions
        .iter()
        .filter(|(_, s)| {
            !s.is_active_pty()
                && s.workspace_id() == workspace_id
                && s.execution_root_key() == execution_root_key
        })
        .map(|(&id, s)| (s.info().updated_at, id))
        .collect();
    if root_exited.len() > MAX_EXITED_TERMINALS_PER_ROOT {
        root_exited.sort_unstable();
        let excess = root_exited.len() - MAX_EXITED_TERMINALS_PER_ROOT;
        for (_, id) in root_exited.into_iter().take(excess) {
            if let Some(session) = sessions.remove(&id) {
                evicted.push(session);
            }
        }
    }

    let mut global_exited: Vec<(i64, Uuid)> = sessions
        .iter()
        .filter(|(_, s)| !s.is_active_pty())
        .map(|(&id, s)| (s.info().updated_at, id))
        .collect();
    if global_exited.len() > MAX_GLOBAL_EXITED_TERMINALS {
        global_exited.sort_unstable();
        let excess = global_exited.len() - MAX_GLOBAL_EXITED_TERMINALS;
        for (_, id) in global_exited.into_iter().take(excess) {
            if let Some(session) = sessions.remove(&id) {
                evicted.push(session);
            }
        }
    }
    evicted
}

/// Validates that `workspace_root` exists on disk as a directory and resolves an optional
/// workspace-relative `cwd` strictly through Pamu's unified workspace path boundary.
pub(crate) fn validate_terminal_cwd(
    workspace_root: &Path,
    relative_cwd: Option<&str>,
) -> Result<PathBuf, RuntimeError> {
    if workspace_root.as_os_str().is_empty() {
        return Err(RuntimeError::Core(
            crate::error::RuntimeCoreError::WorkspaceNotFound,
        ));
    }
    let canonical_root = dunce::canonicalize(workspace_root).map_err(|_| {
        RuntimeError::WorkspaceFile(crate::error::WorkspaceFileError::EntryNotFound)
    })?;
    if !canonical_root.is_dir() {
        return Err(RuntimeError::WorkspaceFile(
            crate::error::WorkspaceFileError::PathNotDirectory,
        ));
    }
    let resolved = resolve_workspace_directory_path(&canonical_root, relative_cwd)?;
    Ok(resolved.canonical_path)
}

/// Validates PTY column count bounds.
fn validate_cols(cols: u16) -> Result<u16, RuntimeError> {
    if !(TERMINAL_MIN_COLS..=TERMINAL_MAX_COLS).contains(&cols) {
        return Err(RuntimeError::Terminal(
            crate::error::TerminalError::InvalidSize,
        ));
    }
    Ok(cols)
}

/// Validates PTY row count bounds.
fn validate_rows(rows: u16) -> Result<u16, RuntimeError> {
    if !(TERMINAL_MIN_ROWS..=TERMINAL_MAX_ROWS).contains(&rows) {
        return Err(RuntimeError::Terminal(
            crate::error::TerminalError::InvalidSize,
        ));
    }
    Ok(rows)
}

/// Computes the smallest available stable tab label (`<dir>`, `<dir> 2`, ...) in one execution root.
fn allocate_stable_label(
    sessions: &HashMap<Uuid, Arc<SessionHandle>>,
    workspace_id: Uuid,
    execution_root_key: &str,
    canonical_cwd: &Path,
) -> String {
    let base = canonical_cwd
        .file_name()
        .and_then(|name| name.to_str())
        .filter(|name| !name.is_empty())
        .unwrap_or("terminal");
    let used: HashSet<String> = sessions
        .values()
        .filter(|session| {
            session.workspace_id() == workspace_id
                && session.execution_root_key() == execution_root_key
        })
        .map(|session| session.info().label)
        .collect();
    if !used.contains(base) {
        return base.to_string();
    }
    let mut index = 2usize;
    loop {
        let candidate = format!("{base} {index}");
        if !used.contains(&candidate) {
            return candidate;
        }
        index += 1;
    }
}
