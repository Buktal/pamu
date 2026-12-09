//! Runtime Tauri IPC command handlers for managed turn attachment staging, cancellation, and previews.

use pamu_agent_runtime::{
    AttachmentService,
    attachments::{StageAttachmentInput, StagedAttachment},
};
use tauri::State;
use uuid::Uuid;

use crate::commands::{HostCommandError, HostResult, MainWindow};

/// Phase-1 attachment staging command writing validated inputs into `<data>/attachments/staged/`.
#[tauri::command]
pub async fn agent_stage_attachment(
    main: MainWindow,
    attachments: State<'_, AttachmentService>,
    scope_key: String,
    staging_id: Option<String>,
    input: StageAttachmentInput,
) -> HostResult<StagedAttachment> {
    attachments
        .stage(scope_key, staging_id, input)
        .await
        .map_err(|err| HostCommandError::from_runtime_app(main.app_handle(), err))
}

/// Cancels an in-flight staging job or deletes an already-staged pending attachment file.
#[tauri::command]
pub async fn agent_cancel_staged_attachment(
    _main: MainWindow,
    attachments: State<'_, AttachmentService>,
    attachment_id: String,
) -> HostResult<()> {
    attachments
        .cancel_staged(&attachment_id)
        .await
        .map_err(HostCommandError::from)
}

/// Reads an image attachment preview as a bounded `data:<mime>;base64,...` URL from claimed or staged storage.
#[tauri::command]
pub async fn agent_get_attachment_preview(
    _main: MainWindow,
    attachments: State<'_, AttachmentService>,
    thread_id: Option<Uuid>,
    attachment_id: String,
) -> HostResult<Option<String>> {
    attachments
        .read_preview(thread_id, &attachment_id)
        .await
        .map_err(HostCommandError::from)
}

crate::define_command_fragment!(
    pub(crate) const COMMAND_FRAGMENT => [
        agent_stage_attachment,
        agent_cancel_staged_attachment,
        agent_get_attachment_preview,
    ]
);
