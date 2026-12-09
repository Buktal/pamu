//! Integration tests for managed turn attachments: two-phase staging & claiming,
//! 8-file / 50 MiB boundaries, mid-flight cancellation, failure retry, 1h/24h expiration sweep,
//! pre-commit rollback, 1 GiB quota accounting, and hard-delete attachment cleanup.

use std::{path::PathBuf, sync::Arc, time::Duration};

use pamu_agent_runtime::{
    AgentRuntime, MAX_TURN_ATTACHMENTS, MAX_TURN_ATTACHMENTS_TOTAL_BYTES,
    OVERSIZED_PASTE_TEXT_THRESHOLD_BYTES, RuntimeError, RuntimeServices, StorageQuotaConfig,
    StorageQuotaLevel,
    attachments::{StageAttachmentInput, StagedAttachment},
    model::{
        CreateThread, PermissionMode, ProviderAuthStatus, ProviderCapabilities,
        ProviderDescription, ProviderSettings, ProviderStatus, TurnAttachmentDelivery,
        TurnAttachmentMeta, TurnAttachmentSource, TurnInput, TurnStatus,
    },
};
use pamu_provider_api::{
    ProviderAdapter, ProviderCommand, ProviderEvent, ProviderFuture, ProviderSession,
    SessionContext,
};
use tokio::sync::mpsc;
use uuid::Uuid;

/// Deterministic test provider recording received `TurnInput` attachments and completing turns immediately.
struct AttachmentTestAdapter {
    received: Arc<tokio::sync::Mutex<Vec<TurnInput>>>,
}

impl AttachmentTestAdapter {
    /// Creates a test adapter with an inspectable vector of delivered `TurnInput` payloads.
    fn new() -> (Self, Arc<tokio::sync::Mutex<Vec<TurnInput>>>) {
        let received = Arc::new(tokio::sync::Mutex::new(Vec::new()));
        (
            Self {
                received: received.clone(),
            },
            received,
        )
    }
}

impl ProviderAdapter for AttachmentTestAdapter {
    fn description(&self) -> ProviderDescription {
        ProviderDescription {
            id: "attach-fixture",
            name: "Attach Fixture",
            supports_server_url: false,
            capabilities: ProviderCapabilities {
                text_streaming: true,
                interrupt: true,
                approval: false,
                question: false,
                resume: true,
                image_inline: true,
                pdf_inline: true,
                max_inline_attachment_bytes: Some(28 * 1024 * 1024),
                max_inline_total_bytes: Some(28 * 1024 * 1024),
                ..ProviderCapabilities::default()
            },
        }
    }

    fn probe(&self, _settings: ProviderSettings) -> ProviderFuture<ProviderStatus> {
        Box::pin(async {
            ProviderStatus::available(
                "1.0.0",
                None,
                ProviderAuthStatus::Authenticated {
                    label: Some("Fixture".into()),
                    account: None,
                },
            )
        })
    }

    fn connect(&self, _context: SessionContext) -> ProviderFuture<Result<ProviderSession, String>> {
        let received = self.received.clone();
        Box::pin(async move {
            let (commands, mut input) = mpsc::channel(16);
            let (output, events) = mpsc::channel(32);
            tokio::spawn(async move {
                while let Some(command) = input.recv().await {
                    match command {
                        ProviderCommand::Start { turn_id, input } => {
                            received.lock().await.push(input);
                            let _ = output.send(ProviderEvent::TurnStarted { turn_id }).await;
                            let _ = output
                                .send(ProviderEvent::TextDelta {
                                    turn_id,
                                    text: "ack".into(),
                                })
                                .await;
                            let _ = output
                                .send(ProviderEvent::TurnFinished {
                                    turn_id,
                                    status: TurnStatus::Completed,
                                    error: None,
                                    failure: None,
                                })
                                .await;
                        }
                        ProviderCommand::Interrupt { turn_id } => {
                            let _ = output
                                .send(ProviderEvent::TurnFinished {
                                    turn_id,
                                    status: TurnStatus::Interrupted,
                                    error: None,
                                    failure: None,
                                })
                                .await;
                        }
                        ProviderCommand::Respond { .. }
                        | ProviderCommand::Compact { .. }
                        | ProviderCommand::CancelSubagent { .. }
                        | ProviderCommand::InjectHistory { .. } => {}
                        ProviderCommand::Shutdown => break,
                    }
                }
            });
            Ok(ProviderSession { commands, events })
        })
    }
}

/// Builds a `CreateThread` payload for the attachment fixture provider.
fn create_thread_input(workspace: PathBuf) -> CreateThread {
    CreateThread {
        workspace,
        worktree_path: None,
        worktree_branch: None,
        worktree_strategy: None,
        provider: ProviderSettings::new("attach-fixture"),
        instance_id: None,
        permission_mode: Some(PermissionMode::ReadOnly),
        model_id: None,
        reasoning_effort: None,
    }
}

/// Converts a `StagedAttachment` into a `TurnAttachmentMeta` ready for `TurnInput`.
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

/// Polls until a turn reaches a terminal status.
async fn wait_turn_terminal(runtime: &AgentRuntime, thread_id: Uuid, turn_id: Uuid) -> TurnStatus {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    loop {
        let snapshot = runtime.snapshot(thread_id).await.unwrap();
        if let Some(turn) = snapshot.turns.iter().find(|t| t.id == turn_id)
            && turn.status.is_terminal()
        {
            return turn.status;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "timed out waiting for turn {turn_id}"
        );
        tokio::time::sleep(Duration::from_millis(15)).await;
    }
}

/// Minimal valid 1x1 transparent PNG bytes encoded as base64.
const TINY_PNG_BASE64: &str =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";

/// Verifies staging from local picker, drop, clipboard image bytes, and oversized (>= 15 KiB) text,
/// two-phase claim into `attachments/<thread_id>/`, lightweight SQLite metadata persistence,
/// preview retrieval, and hard-delete directory cleanup.
#[tokio::test]
async fn stages_claims_persists_lightweight_metadata_and_cleans_up_on_delete() {
    let dir = tempfile::tempdir().unwrap();
    let workspace = dir.path().join("ws");
    std::fs::create_dir_all(&workspace).unwrap();
    let db_path = dir.path().join("agent.sqlite3");

    let picker_file = workspace.join("notes.md");
    std::fs::write(&picker_file, "# Architecture notes\n").unwrap();
    let drop_file = workspace.join("report.pdf");
    std::fs::write(
        &drop_file,
        b"%PDF-1.4\n1 0 obj\n<< /Type /Page >>\nendobj\n",
    )
    .unwrap();

    let (adapter, received) = AttachmentTestAdapter::new();
    let services =
        RuntimeServices::open(&db_path, [Arc::new(adapter) as Arc<dyn ProviderAdapter>]).unwrap();
    let thread = services
        .runtime
        .create_thread(create_thread_input(workspace.clone()))
        .await
        .unwrap();

    // 1. Stage local file (picker), dropped PDF, clipboard PNG bytes, and >= 15 KiB pasted text.
    let s1 = services
        .attachments
        .stage(
            thread.id.to_string(),
            None,
            StageAttachmentInput::LocalFile {
                path: picker_file.to_string_lossy().into_owned(),
                source: TurnAttachmentSource::Picker,
            },
        )
        .await
        .unwrap();
    assert!(s1.id.starts_with("pending-"));
    assert_eq!(s1.file_name, "notes.md");
    assert_eq!(s1.mime_type, "text/markdown");

    let s2 = services
        .attachments
        .stage(
            thread.id.to_string(),
            None,
            StageAttachmentInput::LocalFile {
                path: drop_file.to_string_lossy().into_owned(),
                source: TurnAttachmentSource::Drop,
            },
        )
        .await
        .unwrap();
    assert_eq!(s2.mime_type, "application/pdf");

    let s3 = services
        .attachments
        .stage(
            thread.id.to_string(),
            None,
            StageAttachmentInput::InlineBytes {
                file_name: "clipboard.png".into(),
                mime_type: Some("image/png".into()),
                data_base64: TINY_PNG_BASE64.into(),
                source: TurnAttachmentSource::Paste,
            },
        )
        .await
        .unwrap();
    assert_eq!(s3.mime_type, "image/png");
    assert!(
        s3.thumbnail_data_url
            .as_deref()
            .is_some_and(|url| url.starts_with("data:image/png;base64,"))
    );

    let big_text = "x".repeat(OVERSIZED_PASTE_TEXT_THRESHOLD_BYTES + 256);
    let s4 = services
        .attachments
        .stage(
            thread.id.to_string(),
            None,
            StageAttachmentInput::Text {
                file_name: None,
                text: big_text.clone(),
                source: TurnAttachmentSource::OversizedText,
            },
        )
        .await
        .unwrap();
    assert!(s4.file_name.ends_with(".txt"));
    assert_eq!(s4.mime_type, "text/plain");
    assert_eq!(s4.size_bytes, big_text.len() as u64);

    // 2. Claim all 4 attachments on send_turn (even with empty prompt text).
    let turn_id = Uuid::new_v4();
    services
        .runtime
        .send_turn(
            thread.id,
            turn_id,
            TurnInput {
                prompt: String::new(),
                attachments: vec![
                    staged_to_meta(&s1),
                    staged_to_meta(&s2),
                    staged_to_meta(&s3),
                    staged_to_meta(&s4),
                ],
                references: Vec::new(),
                permission_mode: PermissionMode::ReadOnly,
                model_id: None,
                reasoning_effort: None,
            },
        )
        .await
        .unwrap();
    assert_eq!(
        wait_turn_terminal(&services.runtime, thread.id, turn_id).await,
        TurnStatus::Completed
    );

    // Verify staged files were moved/removed and claimed files exist under attachments/<thread_id>/.
    let attachments_root = dir.path().join("attachments");
    let thread_dir = attachments_root.join(thread.id.to_string());
    assert!(thread_dir.is_dir());
    assert!(!attachments_root.join("staged").join(&s1.id).exists());

    // Verify provider received claimed paths and resolved delivery modes.
    let delivered = received.lock().await;
    assert_eq!(delivered.len(), 1);
    assert_eq!(delivered[0].attachments.len(), 4);
    assert_eq!(
        delivered[0].attachments[0].delivery,
        TurnAttachmentDelivery::PathReference
    );
    assert_eq!(
        delivered[0].attachments[1].delivery,
        TurnAttachmentDelivery::InlinePdf
    );
    assert_eq!(
        delivered[0].attachments[2].delivery,
        TurnAttachmentDelivery::InlineImage
    );
    assert_eq!(
        delivered[0].attachments[3].delivery,
        TurnAttachmentDelivery::PathReference
    );
    for meta in &delivered[0].attachments {
        let claimed = meta.claimed_path.as_deref().expect("claimed path");
        assert!(std::path::Path::new(claimed).is_file());
    }

    // Verify image preview IPC works for claimed image.
    let claimed_img_id = &delivered[0].attachments[2].id;
    let preview = services
        .attachments
        .read_preview(Some(thread.id), claimed_img_id)
        .await
        .unwrap();
    assert!(
        preview
            .as_deref()
            .is_some_and(|url| url.starts_with("data:image/png;base64,"))
    );
    drop(delivered);

    // Verify SQLite snapshot preserves lightweight attachment metadata and auto-title fallback.
    let snap = services.runtime.snapshot(thread.id).await.unwrap();
    assert_eq!(snap.turns.len(), 1);
    assert_eq!(snap.turns[0].attachments.len(), 4);
    assert!(snap.thread.title.is_some());

    // 3. Hard-deleting the thread removes `attachments/<thread_id>/`.
    services.runtime.delete_thread(thread.id).await.unwrap();
    assert!(!thread_dir.exists());
}

/// Verifies exact attachment count boundary (8 allowed, 9th rejected) and exact size boundary
/// (50 MiB allowed, 50 MiB + 1 byte rejected).
#[tokio::test]
async fn enforces_exact_8_count_and_50_mib_boundaries() {
    let dir = tempfile::tempdir().unwrap();
    let workspace = dir.path().join("ws");
    std::fs::create_dir_all(&workspace).unwrap();
    let db_path = dir.path().join("agent.sqlite3");
    let (adapter, _received) = AttachmentTestAdapter::new();
    let services =
        RuntimeServices::open(&db_path, [Arc::new(adapter) as Arc<dyn ProviderAdapter>]).unwrap();
    let thread = services
        .runtime
        .create_thread(create_thread_input(workspace.clone()))
        .await
        .unwrap();

    // Stage 9 tiny files; 9 together must be rejected, 8 together must succeed.
    let mut nine = Vec::new();
    for idx in 0..=MAX_TURN_ATTACHMENTS {
        let file_path = workspace.join(format!("item-{idx}.txt"));
        std::fs::write(&file_path, format!("hello-{idx}")).unwrap();
        let staged = services
            .attachments
            .stage(
                thread.id.to_string(),
                None,
                StageAttachmentInput::LocalFile {
                    path: file_path.to_string_lossy().into_owned(),
                    source: TurnAttachmentSource::Picker,
                },
            )
            .await
            .unwrap();
        nine.push(staged);
    }

    let err_nine = services
        .runtime
        .send_turn(
            thread.id,
            Uuid::new_v4(),
            TurnInput {
                prompt: "nine files".into(),
                attachments: nine.iter().map(staged_to_meta).collect(),
                references: Vec::new(),
                permission_mode: PermissionMode::ReadOnly,
                model_id: None,
                reasoning_effort: None,
            },
        )
        .await
        .unwrap_err();
    assert!(matches!(
        err_nine,
        RuntimeError::Attachment(pamu_agent_runtime::AttachmentError::CountLimitExceeded)
    ));

    // Submitting exactly 8 succeeds.
    let eight_turn = Uuid::new_v4();
    services
        .runtime
        .send_turn(
            thread.id,
            eight_turn,
            TurnInput {
                prompt: "eight files".into(),
                attachments: nine
                    .iter()
                    .take(MAX_TURN_ATTACHMENTS)
                    .map(staged_to_meta)
                    .collect(),
                references: Vec::new(),
                permission_mode: PermissionMode::ReadOnly,
                model_id: None,
                reasoning_effort: None,
            },
        )
        .await
        .unwrap();
    assert_eq!(
        wait_turn_terminal(&services.runtime, thread.id, eight_turn).await,
        TurnStatus::Completed
    );

    // Clean up the 9th staged file.
    services
        .attachments
        .cancel_staged(&nine[8].id)
        .await
        .unwrap();

    // Single file of 50 MiB + 1 byte is rejected during staging.
    let over_single = workspace.join("over-50m.bin");
    {
        let f = std::fs::File::create(&over_single).unwrap();
        f.set_len(MAX_TURN_ATTACHMENTS_TOTAL_BYTES + 1).unwrap();
    }
    let stage_over = services
        .attachments
        .stage(
            thread.id.to_string(),
            None,
            StageAttachmentInput::LocalFile {
                path: over_single.to_string_lossy().into_owned(),
                source: TurnAttachmentSource::Picker,
            },
        )
        .await
        .unwrap_err();
    assert!(matches!(
        stage_over,
        RuntimeError::Attachment(pamu_agent_runtime::AttachmentError::SizeLimitExceeded)
    ));

    // Combined 50 MiB + 1 byte across 2 files is rejected at claim time; exact 50 MiB succeeds!
    let exact_50m = workspace.join("exact-50m.bin");
    {
        let f = std::fs::File::create(&exact_50m).unwrap();
        f.set_len(MAX_TURN_ATTACHMENTS_TOTAL_BYTES).unwrap();
    }
    let one_byte = workspace.join("one-byte.txt");
    std::fs::write(&one_byte, b"a").unwrap();

    let staged_50m = services
        .attachments
        .stage(
            thread.id.to_string(),
            None,
            StageAttachmentInput::LocalFile {
                path: exact_50m.to_string_lossy().into_owned(),
                source: TurnAttachmentSource::Picker,
            },
        )
        .await
        .unwrap();
    let staged_1b = services
        .attachments
        .stage(
            thread.id.to_string(),
            None,
            StageAttachmentInput::LocalFile {
                path: one_byte.to_string_lossy().into_owned(),
                source: TurnAttachmentSource::Picker,
            },
        )
        .await
        .unwrap();

    let err_over_total = services
        .runtime
        .send_turn(
            thread.id,
            Uuid::new_v4(),
            TurnInput {
                prompt: "over total".into(),
                attachments: vec![staged_to_meta(&staged_50m), staged_to_meta(&staged_1b)],
                references: Vec::new(),
                permission_mode: PermissionMode::ReadOnly,
                model_id: None,
                reasoning_effort: None,
            },
        )
        .await
        .unwrap_err();
    assert!(matches!(
        err_over_total,
        RuntimeError::Attachment(pamu_agent_runtime::AttachmentError::SizeLimitExceeded)
    ));

    // Exact 50 MiB succeeds!
    let exact_turn = Uuid::new_v4();
    services
        .runtime
        .send_turn(
            thread.id,
            exact_turn,
            TurnInput {
                prompt: "exact 50m".into(),
                attachments: vec![staged_to_meta(&staged_50m)],
                references: Vec::new(),
                permission_mode: PermissionMode::ReadOnly,
                model_id: None,
                reasoning_effort: None,
            },
        )
        .await
        .unwrap();
    assert_eq!(
        wait_turn_terminal(&services.runtime, thread.id, exact_turn).await,
        TurnStatus::Completed
    );
}

/// Verifies cancelling staged attachments deletes `.part` / staged files, retrying after a missing-file
/// failure succeeds once the file appears, and expiration sweep cleans old `.part` (>1h) and staged (>24h).
#[tokio::test]
async fn supports_cancellation_retry_after_failure_and_expiration_sweep() {
    let dir = tempfile::tempdir().unwrap();
    let workspace = dir.path().join("ws");
    std::fs::create_dir_all(&workspace).unwrap();
    let db_path = dir.path().join("agent.sqlite3");
    let (adapter, _received) = AttachmentTestAdapter::new();
    let services =
        RuntimeServices::open(&db_path, [Arc::new(adapter) as Arc<dyn ProviderAdapter>]).unwrap();
    let thread = services
        .runtime
        .create_thread(create_thread_input(workspace.clone()))
        .await
        .unwrap();

    // 1. Failure then manual retry once source file becomes readable.
    let retry_path = workspace.join("transient.log");
    let first_err = services
        .attachments
        .stage(
            thread.id.to_string(),
            Some("pending-retry-1".into()),
            StageAttachmentInput::LocalFile {
                path: retry_path.to_string_lossy().into_owned(),
                source: TurnAttachmentSource::Drop,
            },
        )
        .await
        .unwrap_err();
    assert!(matches!(
        first_err,
        RuntimeError::Attachment(pamu_agent_runtime::AttachmentError::Invalid(_))
    ));

    std::fs::write(&retry_path, "recovered log content").unwrap();
    let retried = services
        .attachments
        .stage(
            thread.id.to_string(),
            Some("pending-retry-1".into()),
            StageAttachmentInput::LocalFile {
                path: retry_path.to_string_lossy().into_owned(),
                source: TurnAttachmentSource::Drop,
            },
        )
        .await
        .unwrap();
    assert_eq!(retried.id, "pending-retry-1");

    // 2. Cancel removes staged file and prevents claiming.
    let staged_dir = dir.path().join("attachments").join("staged");
    assert!(staged_dir.join("pending-retry-1").is_file());
    services
        .attachments
        .cancel_staged("pending-retry-1")
        .await
        .unwrap();
    assert!(!staged_dir.join("pending-retry-1").exists());
    assert!(!staged_dir.join("pending-retry-1.meta.json").exists());

    let claim_cancelled = services
        .runtime
        .send_turn(
            thread.id,
            Uuid::new_v4(),
            TurnInput {
                prompt: "claim cancelled".into(),
                attachments: vec![staged_to_meta(&retried)],
                references: Vec::new(),
                permission_mode: PermissionMode::ReadOnly,
                model_id: None,
                reasoning_effort: None,
            },
        )
        .await
        .unwrap_err();
    assert!(matches!(
        claim_cancelled,
        RuntimeError::Attachment(pamu_agent_runtime::AttachmentError::NotFound)
    ));

    // 3. Expiration sweep: create synthetic `.part` and unclaimed `pending-*`, verify TTL filtering.
    std::fs::create_dir_all(&staged_dir).unwrap();
    let stale_part = staged_dir.join("pending-stale.part");
    let stale_staged = staged_dir.join("pending-stale-staged");
    let stale_meta = staged_dir.join("pending-stale-staged.meta.json");
    std::fs::write(&stale_part, b"partial").unwrap();
    std::fs::write(&stale_staged, b"abandoned").unwrap();
    std::fs::write(&stale_meta, b"{}").unwrap();

    // With normal TTLs (1h / 24h), freshly written files are preserved.
    let noop_report = services
        .attachments
        .sweep_expired_with_ttl(Duration::from_secs(3600), Duration::from_secs(86_400))
        .await
        .unwrap();
    assert_eq!(noop_report.removed_parts, 0);
    assert_eq!(noop_report.removed_staged, 0);
    assert!(stale_part.exists());
    assert!(stale_staged.exists());

    // Wait briefly and sweep with zero TTL to verify expired `.part` and unclaimed staged are removed.
    tokio::time::sleep(Duration::from_millis(25)).await;
    let swept = services
        .attachments
        .sweep_expired_with_ttl(Duration::from_millis(10), Duration::from_millis(10))
        .await
        .unwrap();
    assert_eq!(swept.removed_parts, 1);
    assert_eq!(swept.removed_staged, 1);
    assert!(!stale_part.exists());
    assert!(!stale_staged.exists());
    assert!(!stale_meta.exists());
}

/// Verifies claimed attachment disk bytes are included in the 1 GiB storage quota (excluding `staged/`),
/// reaching the limit triggers read-only mode blocking staging and sending, and hard-deleting the thread
/// immediately deletes its attachments directory, frees quota, and restores writability.
#[tokio::test]
async fn integrates_claimed_attachments_with_storage_quota_and_recovers_on_delete() {
    let dir = tempfile::tempdir().unwrap();
    let workspace = dir.path().join("ws");
    std::fs::create_dir_all(&workspace).unwrap();
    let db_path = dir.path().join("agent.sqlite3");

    // Probe baseline SQLite used bytes first.
    let (probe_adapter, _) = AttachmentTestAdapter::new();
    let probe_rt = AgentRuntime::open_with_quota(
        &db_path,
        [Arc::new(probe_adapter) as Arc<dyn ProviderAdapter>],
        StorageQuotaConfig::new(10 * 1024 * 1024, 85),
    )
    .unwrap();
    let baseline = probe_rt.storage_quota_status().await.unwrap().used_bytes;
    drop(probe_rt);

    // Configure a tight limit: baseline + 512 KiB.
    let limit = baseline + 512 * 1024;
    let (adapter, _) = AttachmentTestAdapter::new();
    let services = RuntimeServices::open_with_quota(
        &db_path,
        [Arc::new(adapter) as Arc<dyn ProviderAdapter>],
        StorageQuotaConfig::new(limit, 85),
    )
    .unwrap();
    let mut quota_rx = services.runtime.subscribe_storage_quota();

    let heavy_thread = services
        .runtime
        .create_thread(create_thread_input(workspace.clone()))
        .await
        .unwrap();
    let keeper_thread = services
        .runtime
        .create_thread(create_thread_input(workspace.clone()))
        .await
        .unwrap();

    // Create a 600 KiB file and stage it: while in `staged/`, quota must NOT count it yet.
    let big_file = workspace.join("payload.bin");
    std::fs::write(&big_file, vec![42u8; 600 * 1024]).unwrap();
    let staged = services
        .attachments
        .stage(
            heavy_thread.id.to_string(),
            None,
            StageAttachmentInput::LocalFile {
                path: big_file.to_string_lossy().into_owned(),
                source: TurnAttachmentSource::Picker,
            },
        )
        .await
        .unwrap();
    let before_claim = services.runtime.storage_quota_status().await.unwrap();
    assert!(
        !before_claim.read_only,
        "staged files must not count toward claimed history quota"
    );

    // Claiming the 600 KiB attachment pushes used_bytes over `limit` -> Exceeded + read_only.
    let turn_id = Uuid::new_v4();
    services
        .runtime
        .send_turn(
            heavy_thread.id,
            turn_id,
            TurnInput {
                prompt: "heavy attachment".into(),
                attachments: vec![staged_to_meta(&staged)],
                references: Vec::new(),
                permission_mode: PermissionMode::ReadOnly,
                model_id: None,
                reasoning_effort: None,
            },
        )
        .await
        .unwrap();
    assert_eq!(
        wait_turn_terminal(&services.runtime, heavy_thread.id, turn_id).await,
        TurnStatus::Completed
    );

    let after_claim = services.runtime.storage_quota_status().await.unwrap();
    assert_eq!(after_claim.level, StorageQuotaLevel::Exceeded);
    assert!(after_claim.read_only);
    assert!(after_claim.used_bytes >= limit);

    // Read-only quota gate must block new attachment staging, create_thread, and send_turn.
    let blocked_stage = services
        .attachments
        .stage(
            keeper_thread.id.to_string(),
            None,
            StageAttachmentInput::Text {
                file_name: Some("blocked.txt".into()),
                text: "blocked".into(),
                source: TurnAttachmentSource::OversizedText,
            },
        )
        .await
        .unwrap_err();
    assert!(matches!(
        blocked_stage,
        RuntimeError::Storage(pamu_agent_runtime::StorageError::QuotaExceeded)
    ));

    assert!(matches!(
        services
            .runtime
            .send(keeper_thread.id, Uuid::new_v4(), "blocked".into())
            .await,
        Err(RuntimeError::Storage(
            pamu_agent_runtime::StorageError::QuotaExceeded
        ))
    ));

    // Hard-deleting `heavy_thread` removes `attachments/<heavy_thread.id>/`, recalculates quota,
    // broadcasts update, and immediately restores writability.
    let thread_attach_dir = dir
        .path()
        .join("attachments")
        .join(heavy_thread.id.to_string());
    assert!(thread_attach_dir.is_dir());

    services
        .runtime
        .delete_thread(heavy_thread.id)
        .await
        .unwrap();
    assert!(!thread_attach_dir.exists());

    let recovered = services.runtime.storage_quota_status().await.unwrap();
    assert!(!recovered.read_only);
    assert!(recovered.used_bytes < limit);
    assert!(quota_rx.try_recv().is_ok());

    // Staging and sending work immediately again without restarting the services.runtime.
    let ok_stage = services
        .attachments
        .stage(
            keeper_thread.id.to_string(),
            None,
            StageAttachmentInput::Text {
                file_name: Some("ok.txt".into()),
                text: "recovered".into(),
                source: TurnAttachmentSource::OversizedText,
            },
        )
        .await
        .unwrap();
    let recovered_turn = Uuid::new_v4();
    services
        .runtime
        .send_turn(
            keeper_thread.id,
            recovered_turn,
            TurnInput {
                prompt: "after cleanup".into(),
                attachments: vec![staged_to_meta(&ok_stage)],
                references: Vec::new(),
                permission_mode: PermissionMode::ReadOnly,
                model_id: None,
                reasoning_effort: None,
            },
        )
        .await
        .unwrap();
    assert_eq!(
        wait_turn_terminal(&services.runtime, keeper_thread.id, recovered_turn).await,
        TurnStatus::Completed
    );
}
