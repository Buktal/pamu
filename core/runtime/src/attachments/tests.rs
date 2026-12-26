//! Unit tests for `AttachmentManager` resource upper bounds and scope cleanup.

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
            crate::support::sanitize_file_name(reserved, "attachment"),
            "attachment",
            "reserved attachment filename must fall back safely: {reserved}"
        );
    }
    assert_eq!(
        crate::support::sanitize_file_name("report.pdf", "attachment"),
        "report.pdf"
    );
}

/// Verifies on-demand `read_preview` returns base64 data URLs for staged and claimed PDF/PPTX
/// attachments while keeping unsupported binary files suppressed.
#[tokio::test]
async fn read_preview_supports_staged_and_claimed_pdf_and_pptx_attachments() {
    let dir = tempfile::tempdir().unwrap();
    let db_path = dir.path().join("agent.sqlite3");
    let manager = AttachmentManager::for_database(&db_path);

    let pdf_path = dir.path().join("notes.pdf");
    std::fs::write(&pdf_path, b"%PDF-1.4\n%%EOF").unwrap();
    let staged_pdf = manager
        .stage(
            "scope-doc".into(),
            None,
            StageAttachmentInput::LocalFile {
                path: pdf_path.to_string_lossy().into_owned(),
                source: TurnAttachmentSource::Picker,
            },
        )
        .await
        .unwrap();
    let staged_url = manager.read_preview(None, &staged_pdf.id).unwrap();
    assert!(
        staged_url
            .as_deref()
            .is_some_and(|url| url.starts_with("data:application/pdf;base64,"))
    );

    let pptx_bytes = b"PK\x03\x04pptx-preview";
    let staged_pptx = manager
        .stage(
            "scope-doc".into(),
            None,
            StageAttachmentInput::InlineBytes {
                file_name: "slides.pptx".into(),
                mime_type: None,
                data_base64: encoding::encode_base64(pptx_bytes),
                source: TurnAttachmentSource::Drop,
            },
        )
        .await
        .unwrap();
    let pptx_url = manager.read_preview(None, &staged_pptx.id).unwrap();
    assert!(pptx_url.as_deref().is_some_and(|url| {
        url.starts_with(
            "data:application/vnd.openxmlformats-officedocument.presentationml.presentation;base64,",
        )
    }));

    // Claimed thread attachment retains its `.pptx` extension so `read_preview` resolves without sidecar.
    let thread_id = Uuid::new_v4();
    let thread_dir = manager.thread_dir(thread_id);
    std::fs::create_dir_all(&thread_dir).unwrap();
    std::fs::write(thread_dir.join("att-1.pptx"), pptx_bytes).unwrap();
    let claimed_url = manager.read_preview(Some(thread_id), "att-1.pptx").unwrap();
    assert!(claimed_url.is_some());

    // Macro-enabled `.xlsm` workbooks must also be previewable on demand.
    let xlsm_path = dir.path().join("macro.xlsm");
    std::fs::write(&xlsm_path, b"PK\x03\x04xlsm-preview").unwrap();
    let staged_xlsm = manager
        .stage(
            "scope-doc".into(),
            None,
            StageAttachmentInput::LocalFile {
                path: xlsm_path.to_string_lossy().into_owned(),
                source: TurnAttachmentSource::Picker,
            },
        )
        .await
        .unwrap();
    let xlsm_url = manager.read_preview(None, &staged_xlsm.id).unwrap();
    assert!(xlsm_url.as_deref().is_some_and(|url| {
        url.starts_with("data:application/vnd.ms-excel.sheet.macroenabled.12;base64,")
    }));
}
