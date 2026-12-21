//! Unit tests for `AttachmentManager` resource upper bounds and scope cleanup.

#![allow(clippy::too_many_lines)]

use pamu_provider_api::TurnAttachmentSource;
use uuid::Uuid;

use super::*;

/// Verifies `scope_semaphores` stays bounded at or below `MAX_TRACKED_STAGING_SCOPES`
/// when staging across many scopes, and removes thread entries on `delete_thread_dir`.
#[tokio::test]
async fn scope_semaphores_evicts_idle_scopes_at_upper_bound_and_removes_on_delete() {
    let dir = tempfile::tempdir().unwrap();
    let db_path = dir.path().join("agent.sqlite3");
    let manager = AttachmentManager::for_database(&db_path);

    let thread_id = Uuid::new_v4();
    let thread_scope = thread_id.to_string();

    // Stage one attachment under `thread_scope` and confirm it is tracked.
    let staged = manager
        .stage(
            thread_scope.clone(),
            None,
            StageAttachmentInput::Text {
                file_name: Some("note.txt".into()),
                text: "hello".into(),
                source: TurnAttachmentSource::OversizedText,
            },
        )
        .await
        .unwrap();
    assert!(staged.id.starts_with("pending-"));
    assert!(
        manager
            .scope_semaphores
            .lock()
            .unwrap()
            .contains_key(&thread_scope)
    );

    // Deleting the thread directory also evicts its scope semaphore entry.
    manager.delete_thread_dir(thread_id);
    assert!(
        !manager
            .scope_semaphores
            .lock()
            .unwrap()
            .contains_key(&thread_scope)
    );

    // Staging across more than `MAX_TRACKED_STAGING_SCOPES` distinct scopes prunes idle semaphores.
    for idx in 0..(MAX_TRACKED_STAGING_SCOPES + 16) {
        let scope = format!("scope-{idx}");
        let _ = manager
            .stage(
                scope,
                None,
                StageAttachmentInput::Text {
                    file_name: Some("item.txt".into()),
                    text: "x".into(),
                    source: TurnAttachmentSource::OversizedText,
                },
            )
            .await
            .unwrap();
    }

    let tracked = manager.scope_semaphores.lock().unwrap().len();
    assert!(
        tracked <= MAX_TRACKED_STAGING_SCOPES,
        "expected tracked scope semaphores ({tracked}) <= {MAX_TRACKED_STAGING_SCOPES}"
    );
}

/// Verifies Windows reserved device names with leading dots or stripped trailing punctuation
/// fall back safely while ordinary filenames remain unchanged.
#[test]
fn sanitize_file_name_blocks_windows_reserved_device_bypass_inputs() {
    for reserved in [".CON", "CON:", "..NUL.txt", "CON/"] {
        assert_eq!(
            encoding::sanitize_file_name(reserved, "attachment"),
            "attachment",
            "reserved attachment filename must fall back safely: {reserved}"
        );
    }
    assert_eq!(
        encoding::sanitize_file_name("report.pdf", "attachment"),
        "report.pdf"
    );
}
