//! Tauri IPC command handlers for Pamu-managed Git worktrees: live reconciliation listing,
//! start-ref discovery, creation progress and cancellation, synchronous removal gate execution,
//! stale metadata pruning, and explicit branch rebuild recovery.

use std::{
    collections::HashMap,
    sync::{
        Mutex,
        atomic::{AtomicU64, Ordering},
    },
};

use pamu_agent_runtime::worktrees::{
    BulkCleanupManagedWorktreesRequest, BulkCleanupManagedWorktreesResult,
    ManagedWorktreeListResult, MergeBackManagedWorktreeRequest, MergeBackManagedWorktreeResult,
    PruneManagedWorktreesResult, RebuildThreadWorktreeResult, RemoveManagedWorktreeRequest,
    RemoveManagedWorktreeResult, StartWorktreeSetupRequest, WorktreeCreationRecord,
    WorktreeProbeUpdate, WorktreeSetupStartResult, WorktreeSetupWaitResult,
    WorktreeStartRefsResult,
};
use tauri::{State, ipc::Channel};
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

use crate::commands::{HostCommandError, HostResult, MainWindow};
use crate::host::DesktopHost;

/// Coordinates at most one active background worktree probe stream per `workspace_id`,
/// cancelling any superseded in-flight probe for the same workspace without affecting others.
#[derive(Default)]
pub struct WorktreeProbeCoordinator {
    active: Mutex<HashMap<Uuid, (u64, CancellationToken)>>,
    next_generation: AtomicU64,
}

impl WorktreeProbeCoordinator {
    /// Cancels any previous in-flight probe for `workspace_id` and registers a fresh child token
    /// tied to `shutdown`, returning `(generation, token)`.
    pub(crate) fn begin_probe(
        &self,
        workspace_id: Uuid,
        shutdown: &CancellationToken,
    ) -> (u64, CancellationToken) {
        let generation = self.next_generation.fetch_add(1, Ordering::Relaxed) + 1;
        let token = shutdown.child_token();
        let previous = self
            .active
            .lock()
            .expect("worktree probe coordinator lock poisoned")
            .insert(workspace_id, (generation, token.clone()));
        if let Some((_, old_token)) = previous {
            old_token.cancel();
        }
        (generation, token)
    }

    /// Cancels any in-flight probe for `workspace_id` when a refresh yields no probe targets.
    pub(crate) fn cancel_workspace(&self, workspace_id: Uuid) {
        if let Some((_, old_token)) = self
            .active
            .lock()
            .expect("worktree probe coordinator lock poisoned")
            .remove(&workspace_id)
        {
            old_token.cancel();
        }
    }

    /// Removes the tracked probe entry strictly if `generation` is still active for `workspace_id`.
    pub(crate) fn finish_probe(&self, workspace_id: Uuid, generation: u64) {
        let mut active = self
            .active
            .lock()
            .expect("worktree probe coordinator lock poisoned");
        if active
            .get(&workspace_id)
            .is_some_and(|(current_gen, _)| *current_gen == generation)
        {
            active.remove(&workspace_id);
        }
    }
}

/// Lists all Pamu-managed worktrees for `workspace_id` in two phases: returns fast metadata immediately
/// and streams bounded-parallel dirty/submodule probe updates keyed by `request_seq` over `on_probe`.
/// Cancels any superseded in-flight probe stream for the same `workspace_id`.
#[tauri::command]
pub async fn agent_list_managed_worktrees(
    main: MainWindow,
    host: State<'_, DesktopHost>,
    workspace_id: Uuid,
    request_seq: u32,
    on_probe: Channel<WorktreeProbeUpdate>,
) -> HostResult<ManagedWorktreeListResult> {
    let services = host.require_services()?;
    let (result, probe_targets) = services
        .worktrees
        .list_metadata(workspace_id)
        .await
        .map_err(HostCommandError::from)?;
    if probe_targets.is_empty() {
        services.worktree_probes.cancel_workspace(workspace_id);
    } else {
        let worktrees = services.worktrees.clone();
        let shutdown = host.exit.shutdown_token();
        let (generation, probe_cancel) = services
            .worktree_probes
            .begin_probe(workspace_id, &shutdown);
        let app = main.app_handle().clone();
        host.exit.track_background_task(async move {
            worktrees
                .stream_worktree_probes(
                    workspace_id,
                    request_seq,
                    probe_targets,
                    probe_cancel,
                    |update| on_probe.send(update).is_ok(),
                )
                .await;
            if let Some(desktop) = tauri::Manager::try_state::<DesktopHost>(&app)
                && let Some(opened) = desktop.services()
            {
                opened
                    .worktree_probes
                    .finish_probe(workspace_id, generation);
            }
        });
    }
    Ok(result)
}

/// Lists local branches, remote-tracking branches, and current HEAD available as start refs without fetching.
#[tauri::command]
pub async fn agent_list_worktree_start_refs(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    workspace_id: Uuid,
) -> HostResult<WorktreeStartRefsResult> {
    host.require_services()?
        .worktrees
        .list_start_refs(workspace_id)
        .await
        .map_err(HostCommandError::from)
}

/// Requests cancellation of an in-flight managed worktree creation operation and rolls back partial artifacts.
#[tauri::command]
pub async fn agent_cancel_worktree_creation(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    operation_id: Uuid,
) -> HostResult<bool> {
    Ok(host
        .require_services()?
        .worktrees
        .cancel_creation(operation_id))
}

/// Returns active and recently settled in-memory worktree creation records (optionally filtered by workspace).
#[tauri::command]
pub async fn agent_list_worktree_creations(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    workspace_id: Option<Uuid>,
) -> HostResult<Vec<WorktreeCreationRecord>> {
    Ok(host
        .require_services()?
        .worktrees
        .list_creations(workspace_id))
}

/// Removes a managed worktree through the synchronous removal gate while preserving its Git local branch.
#[tauri::command]
pub async fn agent_remove_managed_worktree(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    request: RemoveManagedWorktreeRequest,
) -> HostResult<RemoveManagedWorktreeResult> {
    host.require_services()?
        .worktrees
        .remove(request)
        .await
        .map_err(HostCommandError::from)
}

/// Prunes stale `prunable` managed worktree metadata records for `workspace_id`.
#[tauri::command]
pub async fn agent_prune_managed_worktrees(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    workspace_id: Uuid,
) -> HostResult<PruneManagedWorktreesResult> {
    host.require_services()?
        .worktrees
        .prune(workspace_id)
        .await
        .map_err(HostCommandError::from)
}

/// Merges a clean managed worktree branch locally back into its target branch with conflict preflight
/// and optional post-merge worktree removal and merged branch deletion.
#[tauri::command]
pub async fn agent_merge_back_managed_worktree(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    request: MergeBackManagedWorktreeRequest,
) -> HostResult<MergeBackManagedWorktreeResult> {
    host.require_services()?
        .worktrees
        .merge_back(request)
        .await
        .map_err(HostCommandError::from)
}

/// Cleans up all eligible clean merged, clean unlinked, and unlocked missing/prunable worktrees
/// for `request.workspace_id` while safely skipping dirty, locked, submodule-containing, or busy entries.
#[tauri::command]
pub async fn agent_bulk_cleanup_managed_worktrees(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    request: BulkCleanupManagedWorktreesRequest,
) -> HostResult<BulkCleanupManagedWorktreesResult> {
    host.require_services()?
        .worktrees
        .bulk_cleanup(request)
        .await
        .map_err(HostCommandError::from)
}

/// Rebuilds a missing managed worktree for `thread_id` from its preserved local branch and restores writability.
#[tauri::command]
pub async fn agent_rebuild_thread_worktree(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    thread_id: Uuid,
) -> HostResult<RebuildThreadWorktreeResult> {
    host.require_services()?
        .worktrees
        .rebuild_thread_worktree(thread_id)
        .await
        .map_err(HostCommandError::from)
}

/// Spawns a dedicated Setup PTY executing the verified worktree's `.pamu/worktree-setup.json` script.
#[tauri::command]
pub async fn agent_start_worktree_setup(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    request: StartWorktreeSetupRequest,
) -> HostResult<WorktreeSetupStartResult> {
    let services = host.require_services()?;
    let configured_shell = services.settings.current().terminal_shell;
    services
        .worktrees
        .start_setup(request, configured_shell)
        .await
        .map_err(HostCommandError::from)
}

/// Awaits settlement of a Setup PTY session and returns its authoritative OS exit code and cancel flag.
#[tauri::command]
pub async fn agent_wait_worktree_setup(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    terminal_id: Uuid,
) -> HostResult<WorktreeSetupWaitResult> {
    host.require_services()?
        .worktrees
        .wait_setup(terminal_id)
        .await
        .map_err(HostCommandError::from)
}
