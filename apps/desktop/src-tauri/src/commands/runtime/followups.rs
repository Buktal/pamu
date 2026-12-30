//! Runtime Tauri IPC command handlers for persistent per-thread follow-up queues.

use pamu_agent_runtime::model::{
    EnqueueThreadFollowupInput, FollowupReorderDirection, ThreadFollowupQueueState,
    UpdateThreadFollowupInput,
};
use tauri::State;
use uuid::Uuid;

use crate::{
    commands::{HostCommandError, HostResult, MainWindow},
    host::DesktopHost,
};

/// Appends one follow-up item to `thread_id`'s SQLite-backed queue (claiming staged attachments).
#[tauri::command]
pub async fn agent_enqueue_thread_followup(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    thread_id: Uuid,
    input: EnqueueThreadFollowupInput,
) -> HostResult<ThreadFollowupQueueState> {
    host.require_services()?
        .runtime
        .enqueue_thread_followup(thread_id, input)
        .await
        .map_err(HostCommandError::from)
}

/// Replaces one queued follow-up item's payload in place without changing queue order.
#[tauri::command]
pub async fn agent_update_thread_followup(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    thread_id: Uuid,
    item_id: Uuid,
    input: UpdateThreadFollowupInput,
) -> HostResult<ThreadFollowupQueueState> {
    host.require_services()?
        .runtime
        .update_thread_followup(thread_id, item_id, input)
        .await
        .map_err(HostCommandError::from)
}

/// Removes one queued follow-up item and cleans up its claimed attachments.
#[tauri::command]
pub async fn agent_remove_thread_followup(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    thread_id: Uuid,
    item_id: Uuid,
) -> HostResult<ThreadFollowupQueueState> {
    host.require_services()?
        .runtime
        .remove_thread_followup(thread_id, item_id)
        .await
        .map_err(HostCommandError::from)
}

/// Moves one queued follow-up item one slot up or down inside `thread_id`'s queue.
#[tauri::command]
pub async fn agent_reorder_thread_followup(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    thread_id: Uuid,
    item_id: Uuid,
    direction: FollowupReorderDirection,
) -> HostResult<ThreadFollowupQueueState> {
    host.require_services()?
        .runtime
        .reorder_thread_followup(thread_id, item_id, direction)
        .await
        .map_err(HostCommandError::from)
}

/// Clears pause/edit state and promotes `item_id` immediately (interrupting any active turn).
#[tauri::command]
pub async fn agent_promote_thread_followup(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    thread_id: Uuid,
    item_id: Uuid,
) -> HostResult<ThreadFollowupQueueState> {
    host.require_services()?
        .runtime
        .promote_thread_followup(thread_id, item_id)
        .await
        .map_err(HostCommandError::from)
}

/// Resumes a paused follow-up queue and promotes its head item immediately when idle.
#[tauri::command]
pub async fn agent_resume_thread_followups(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    thread_id: Uuid,
) -> HostResult<ThreadFollowupQueueState> {
    host.require_services()?
        .runtime
        .resume_thread_followups(thread_id)
        .await
        .map_err(HostCommandError::from)
}

/// Toggles the transient edit-pause guard while the user edits a queued follow-up inline.
#[tauri::command]
pub async fn agent_set_thread_followup_editing(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    thread_id: Uuid,
    editing: bool,
) -> HostResult<ThreadFollowupQueueState> {
    host.require_services()?
        .runtime
        .set_thread_followup_editing(thread_id, editing)
        .await
        .map_err(HostCommandError::from)
}
