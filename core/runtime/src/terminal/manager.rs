//! Host-decoupled `TerminalManager` owning interactive PTY session lifecycles, global active PTY
//! concurrency upper bound (64 active PTYs globally including active sessions undergoing background
//! close reclamation; no per-execution-root cap), unified workspace path boundary `cwd` validation,
//! 64 KiB write validation, and parallel shutdown reclamation.

use std::{
    future::Future,
    path::{Path, PathBuf},
    pin::Pin,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
    },
};

use pamu_platform::paths::canonicalize_normalized;
use uuid::Uuid;

use crate::{
    RuntimeError,
    workspace::{ExecutionRoot, WorkspaceRoots, normalize_identity_key},
    worktrees::WorktreeRemovalGate,
};

use super::{
    backpressure::TerminalSubscription,
    live_pty::PtyLaunchCommand,
    model::{
        CreateTerminalInput, TERMINAL_DEFAULT_COLS, TERMINAL_DEFAULT_ROWS, TerminalPolicy,
        TerminalSessionInfo,
    },
    pty_session::{SessionHandle, SessionSpawnSpec},
    registry::{
        SessionRegistry, allocate_stable_label, evict_excess_exited_sessions, validate_cols,
        validate_rows, validate_terminal_cwd,
    },
    shell::{interactive_shell_args, normalize_terminal_shell_input, resolve_terminal_shell},
};

/// Trims `value` and maps empty strings to `None`.
fn normalize_trimmed_option(value: Option<&str>) -> Option<String> {
    value
        .map(str::trim)
        .filter(|trimmed| !trimmed.is_empty())
        .map(str::to_string)
}

/// Host-independent manager coordinating all active, exited, and closing terminal sessions in memory.
#[derive(Clone)]
pub struct TerminalManager {
    inner: Arc<TerminalManagerInner>,
}

/// Shared interior state of `TerminalManager` guarding the session registry, policy, and shutdown flag.
struct TerminalManagerInner {
    policy: TerminalPolicy,
    workspace_roots: WorkspaceRoots,
    removal_gate: Arc<WorktreeRemovalGate>,
    registry: Mutex<SessionRegistry>,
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
                registry: Mutex::new(SessionRegistry::default()),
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
                .registry
                .lock()
                .expect("lock poisoned")
                .sessions
                .remove(&terminal_id);
            return Err(error);
        }
        spawn_result
    }

    /// Validates `cwd` within the resolved `ExecutionRoot`, enforces the global active PTY cap
    /// (64 active globally including in-flight closes; exited sessions do not count), resolves the
    /// target shell, and spawns a new PTY session.
    pub async fn create(
        &self,
        input: CreateTerminalInput,
        configured_shell: Option<String>,
    ) -> Result<TerminalSessionInfo, RuntimeError> {
        self.create_with_optional_launch(input, configured_shell, None)
            .await
    }

    /// Spawns a dedicated PTY session executing `launch` directly as its root process (used by worktree setup).
    pub(crate) async fn create_script_session(
        &self,
        input: CreateTerminalInput,
        configured_shell: Option<String>,
        launch: PtyLaunchCommand,
    ) -> Result<TerminalSessionInfo, RuntimeError> {
        self.create_with_optional_launch(input, configured_shell, Some(launch))
            .await
    }

    /// Spawns a workspace-free setup PTY in the user's home directory running a host-resolved command
    /// under a shell verified to match `spec.shell_kind` (bypassing incompatible shell/env overrides).
    pub async fn create_setup_session(
        &self,
        spec: &super::setup::SetupCommandSpec,
        label: Option<String>,
        cols: Option<u16>,
        rows: Option<u16>,
        configured_shell: Option<String>,
    ) -> Result<TerminalSessionInfo, RuntimeError> {
        self.ensure_not_shutting_down()?;
        let cols = validate_cols(cols.unwrap_or(TERMINAL_DEFAULT_COLS))?;
        let rows = validate_rows(rows.unwrap_or(TERMINAL_DEFAULT_ROWS))?;
        let effective_shell =
            super::setup::resolve_setup_shell(spec.shell_kind, configured_shell.as_deref())?;
        let (canonical_cwd, launch) =
            super::setup::prepare_setup_session_launch(&spec.command, effective_shell.clone())
                .await?;
        let terminal_id = Uuid::new_v4();
        let workspace_id = Uuid::nil();
        let execution_root_key = super::setup::SETUP_TERMINAL_EXECUTION_ROOT_KEY.to_string();
        let session_label =
            normalize_trimmed_option(label.as_deref()).unwrap_or_else(|| "Setup".to_string());
        let (session, evicted_exited) = {
            let mut registry = self.inner.registry.lock().expect("lock poisoned");
            self.ensure_not_shutting_down()?;
            let evicted_exited = evict_excess_exited_sessions(
                &mut registry.sessions,
                workspace_id,
                &execution_root_key,
            );
            registry.check_global_active_cap(self.inner.policy.max_global_active)?;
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
                cols,
                rows,
                policy: self.inner.policy,
            });
            registry.sessions.insert(terminal_id, Arc::clone(&session));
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
            let mut registry = self.inner.registry.lock().expect("lock poisoned");
            self.ensure_not_shutting_down()?;
            let evicted_exited = evict_excess_exited_sessions(
                &mut registry.sessions,
                workspace_id,
                &execution_root_key,
            );
            registry.check_global_active_cap(self.inner.policy.max_global_active)?;

            let label = requested_label.unwrap_or_else(|| {
                allocate_stable_label(
                    &registry.sessions,
                    workspace_id,
                    &execution_root_key,
                    &canonical_cwd,
                )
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
                cols,
                rows,
                policy: self.inner.policy,
            });
            registry.sessions.insert(terminal_id, Arc::clone(&session));
            (session, evicted_exited)
        };
        for evicted in evicted_exited {
            evicted.close().await;
        }

        let launch = custom_launch.unwrap_or_else(|| PtyLaunchCommand {
            args: interactive_shell_args(&effective_shell, cfg!(windows)),
            program: effective_shell,
            extra_env: Vec::new(),
            temp_script: None,
        });
        self.spawn_terminal_session_pty(terminal_id, session, canonical_cwd, launch)
            .await
    }

    /// Lists all open terminal sessions across all execution roots (optionally filtered by `workspace_id`).
    pub fn list(&self, workspace_id: Option<Uuid>) -> Vec<TerminalSessionInfo> {
        let mut items: Vec<TerminalSessionInfo> = self
            .inner
            .registry
            .lock()
            .expect("lock poisoned")
            .sessions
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
                canonicalize_normalized(Path::new(raw))
                    .ok()
                    .map(|p| normalize_identity_key(&p.to_string_lossy()))
                    .unwrap_or_else(|| normalize_identity_key(raw))
            });
        let mut items: Vec<TerminalSessionInfo> = self
            .inner
            .registry
            .lock()
            .expect("lock poisoned")
            .sessions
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
            .registry
            .lock()
            .expect("lock poisoned")
            .sessions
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

    /// Removes and closes every open session matching `predicate` concurrently outside the
    /// registry lock, and awaits any already-closing matching sessions until OS reclamation completes.
    async fn close_sessions_matching(&self, predicate: impl Fn(&SessionHandle) -> bool) -> usize {
        let matched = self
            .inner
            .registry
            .lock()
            .expect("lock poisoned")
            .begin_close_matching(predicate);
        let closed_count = matched.newly_closed.len();
        let mut handles = Vec::with_capacity(closed_count + matched.already_closing.len());
        for (terminal_id, session) in matched.newly_closed {
            let inner = Arc::clone(&self.inner);
            handles.push(tokio::spawn(async move {
                session.close().await;
                inner
                    .registry
                    .lock()
                    .expect("lock poisoned")
                    .finish_close(terminal_id);
            }));
        }
        for session in matched.already_closing {
            handles.push(tokio::spawn(async move {
                session.wait_reclaimed().await;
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

        // Atomically enforce the global active PTY cap across open & closing sessions before spawning.
        {
            let registry = self.inner.registry.lock().expect("lock poisoned");
            self.ensure_not_shutting_down()?;
            if !registry.sessions.contains_key(&terminal_id) {
                return Err(RuntimeError::Terminal(
                    crate::error::TerminalError::NotFound,
                ));
            }
            registry.check_global_active_cap(self.inner.policy.max_global_active)?;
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

    /// Removes `terminal_id` from open listings immediately while tracking its active slot and
    /// shutdown barrier until its entire OS process tree has been reclaimed.
    pub async fn close(&self, terminal_id: Uuid) -> Result<(), RuntimeError> {
        let session = self
            .inner
            .registry
            .lock()
            .expect("lock poisoned")
            .begin_close(terminal_id)?;
        session.close().await;
        self.inner
            .registry
            .lock()
            .expect("lock poisoned")
            .finish_close(terminal_id);
        Ok(())
    }

    /// Stops accepting new sessions and waits for every open and in-flight closing PTY tree to reclaim.
    pub async fn shutdown_all(&self) {
        self.inner.shutting_down.store(true, Ordering::Release);
        let (open_sessions, closing_sessions) = self
            .inner
            .registry
            .lock()
            .expect("lock poisoned")
            .take_all_for_shutdown();

        let mut handles = Vec::with_capacity(open_sessions.len() + closing_sessions.len());
        for session in open_sessions {
            handles.push(tokio::spawn(async move {
                session.close().await;
            }));
        }
        for session in closing_sessions {
            handles.push(tokio::spawn(async move {
                session.wait_reclaimed().await;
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
            .registry
            .lock()
            .expect("lock poisoned")
            .sessions
            .get(&terminal_id)
            .cloned()
            .ok_or(RuntimeError::Terminal(
                crate::error::TerminalError::NotFound,
            ))
    }
}
