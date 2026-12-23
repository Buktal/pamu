//! Runtime Tauri IPC command handlers for managed turn attachment staging, cancellation, and previews.

use pamu_agent_runtime::attachments::{StageAttachmentInput, StagedAttachment};
use tauri::State;
use uuid::Uuid;

use crate::{
    commands::{HostCommandError, HostResult, MainWindow},
    host::DesktopHost,
};

/// Phase-1 attachment staging command writing validated inputs into `<data>/attachments/staged/`.
#[tauri::command]
pub async fn agent_stage_attachment(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    scope_key: String,
    staging_id: Option<String>,
    input: StageAttachmentInput,
) -> HostResult<StagedAttachment> {
    host.require_services()?
        .attachments
        .stage(scope_key, staging_id, input)
        .await
        .map_err(HostCommandError::from)
}

/// Cancels an in-flight staging job or deletes an already-staged pending attachment file.
#[tauri::command]
pub async fn agent_cancel_staged_attachment(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    attachment_id: String,
) -> HostResult<()> {
    host.require_services()?
        .attachments
        .cancel_staged(&attachment_id)
        .await
        .map_err(HostCommandError::from)
}

/// Reads an image attachment preview as a bounded `data:<mime>;base64,...` URL from claimed or staged storage.
#[tauri::command]
pub async fn agent_get_attachment_preview(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    thread_id: Option<Uuid>,
    attachment_id: String,
) -> HostResult<Option<String>> {
    host.require_services()?
        .attachments
        .read_preview(thread_id, &attachment_id)
        .await
        .map_err(HostCommandError::from)
}
