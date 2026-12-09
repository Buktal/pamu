//! Unit tests for `AttachmentManager` resource upper bounds and scope cleanup.

use pamu_provider_api::{
    ProviderCapabilities, TurnAttachmentDelivery, TurnAttachmentMeta, TurnAttachmentSource,
};
use uuid::Uuid;

use super::{StageAttachmentInput, StagedAttachment};

use super::*;

/// Converts a staged attachment handle into a claim request payload.
fn staged_to_meta(staged: &StagedAttachment) -> TurnAttachmentMeta {
    TurnAttachmentMeta {
        id: staged.id.clone(),
        file_name: staged.file_name.clone(),
        mime_type: staged.mime_type.clone(),
        size_bytes: staged.size_bytes,
        source: staged.source,
        delivery: TurnAttachmentDelivery::PathReference,
        claimed_path: None,
        thumbnail_data_url: staged.thumbnail_data_url.clone(),
    }
}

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

/// Verifies incremental claimed-byte accounting stays exact across claim, commit, rollback, thread delete,
/// and reopen, and that `claimed_bytes()` performs O(1) cached reads without traversing the filesystem.
#[tokio::test]
async fn claimed_bytes_updates_incrementally_and_reads_without_disk_traversal() {
    let dir = tempfile::tempdir().unwrap();
    let db_path = dir.path().join("agent.sqlite3");
    let manager = AttachmentManager::for_database(&db_path);
    assert_eq!(manager.claimed_bytes(), 0);

    let thread_a = Uuid::new_v4();
    let thread_b = Uuid::new_v4();
    let caps = ProviderCapabilities::default();

    // Staging alone must not increase claimed_bytes.
    let staged_a1 = manager
        .stage(
            thread_a.to_string(),
            None,
            StageAttachmentInput::Text {
                file_name: Some("a1.txt".into()),
                text: "a".repeat(120),
                source: TurnAttachmentSource::OversizedText,
            },
        )
        .await
        .unwrap();
    let staged_a2 = manager
        .stage(
            thread_a.to_string(),
            None,
            StageAttachmentInput::Text {
                file_name: Some("a2.txt".into()),
                text: "b".repeat(80),
                source: TurnAttachmentSource::OversizedText,
            },
        )
        .await
        .unwrap();
    assert_eq!(manager.claimed_bytes(), 0);

    // Claim + commit increments claimed_bytes immediately.
    let batch_a = manager
        .claim_for_turn(
            thread_a,
            &[staged_to_meta(&staged_a1), staged_to_meta(&staged_a2)],
            caps,
        )
        .unwrap();
    assert_eq!(manager.claimed_bytes(), 200);
    manager.commit_claimed(&batch_a);
    assert_eq!(manager.claimed_bytes(), 200);

    // Claim + rollback increments then restores exact byte total.
    let staged_b1 = manager
        .stage(
            thread_b.to_string(),
            None,
            StageAttachmentInput::Text {
                file_name: Some("b1.txt".into()),
                text: "c".repeat(350),
                source: TurnAttachmentSource::OversizedText,
            },
        )
        .await
        .unwrap();
    let batch_b_rollback = manager
        .claim_for_turn(thread_b, &[staged_to_meta(&staged_b1)], caps)
        .unwrap();
    assert_eq!(manager.claimed_bytes(), 550);
    manager.rollback_claimed(&batch_b_rollback);
    assert_eq!(manager.claimed_bytes(), 200);

    // Re-claiming staged_b1 succeeds because rollback preserved staged original.
    let batch_b_commit = manager
        .claim_for_turn(thread_b, &[staged_to_meta(&staged_b1)], caps)
        .unwrap();
    manager.commit_claimed(&batch_b_commit);
    assert_eq!(manager.claimed_bytes(), 550);

    // Writing an out-of-band file on disk does NOT change `claimed_bytes()` on an open manager,
    // proving checkpoint reads are O(1) cached loads rather than recursive directory scans.
    let external_dir = dir
        .path()
        .join("attachments")
        .join(Uuid::new_v4().to_string());
    fs::create_dir_all(&external_dir).unwrap();
    fs::write(external_dir.join("external.bin"), vec![1u8; 512]).unwrap();
    assert_eq!(manager.claimed_bytes(), 550);

    // A freshly opened manager reconciles all existing claimed directories once at startup.
    let reopened = AttachmentManager::for_database(&db_path);
    assert_eq!(reopened.claimed_bytes(), 550 + 512);

    // Deleting a thread directory subtracts only that thread's bytes.
    reopened.delete_thread_dir(thread_a);
    assert_eq!(reopened.claimed_bytes(), 350 + 512);
    reopened.delete_thread_dir(thread_b);
    assert_eq!(reopened.claimed_bytes(), 512);
    // Deleting an already-absent thread directory is an idempotent no-op.
    reopened.delete_thread_dir(thread_b);
    assert_eq!(reopened.claimed_bytes(), 512);
}
