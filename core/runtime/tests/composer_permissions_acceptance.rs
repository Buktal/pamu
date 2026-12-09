//! Composer, attachments & permissions four-class capacity & failure acceptance matrix (Normal / Interrupted / At-limit / Over-limit):
//! 1. Managed turn attachments (8 vs 9 count, 50 MiB vs 50 MiB + 1 B, mid-stage cancel cleaning `.part`/staged,
//!    simulated read failure + manual retry, Provider inline cap < 50 MiB path degrade, 1 GiB quota with attachments
//!    blocking staging/sending and thread hard-delete immediately restoring writability).
//! 2. Structured `@` workspace references (valid file & directory, deleted before submit, `..` traversal /
//!    escaped directory link / unreadable file blocking `send_turn`, removing invalid ref unblocking, and
//!    plain-text `@everyone` / email / `@decorator` unaffected).
//! 3. Same-physical-directory FIFO Write Lease (concurrent `read_only`, strict FIFO write serialization across
//!    path alias & Windows case variation, mid-wait cancel, exit summary & shutdown, and crash-restart
//!    reconciliation of persisted `Queued` turns).
#![allow(clippy::disallowed_methods)]

mod common;

use std::{
    collections::HashMap,
    fs,
    path::{Path, PathBuf},
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
    time::Duration,
};

use pamu_agent_runtime::{
    AgentRuntime, DEFAULT_HISTORY_QUOTA_BYTES, INTERRUPTED_UNSTARTED_BY_EXIT_REASON,
    INTERRUPTED_UNSTARTED_BY_RESTART_REASON, MAX_TURN_ATTACHMENTS,
    MAX_TURN_ATTACHMENTS_TOTAL_BYTES, OVERSIZED_PASTE_TEXT_THRESHOLD_BYTES, RuntimeError,
    RuntimeServices, StorageQuotaConfig, StorageQuotaLevel,
    attachments::StageAttachmentInput,
    model::{
        CreateThread, PermissionMode, ProviderAuthStatus, ProviderCapabilities,
        ProviderDescription, ProviderSettings, ProviderStatus, TurnAttachmentDelivery,
        TurnAttachmentMeta, TurnAttachmentSource, TurnInput, TurnStatus, WorkspaceReference,
        WorkspaceReferenceKind,
    },
    workspace_files::WorkspaceReferenceIssue,
};
use pamu_provider_api::{
    ProviderAdapter, ProviderCommand, ProviderEvent, ProviderFuture, ProviderSession,
    SessionContext,
};
use tokio::sync::{Mutex, mpsc, oneshot};
use uuid::Uuid;

use common::wait_turn_terminal;

/// Minimal valid 1x1 transparent PNG encoded as base64.
const TINY_PNG_BASE64: &str =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";

/// Controlled fixture provider supporting immediate completion, inline cap inspection,
/// and gated holds for deterministic write-lease / crash-restart verification.
struct ComposerFixtureAdapter {
    id: &'static str,
    max_inline_total_bytes: Option<u64>,
    hold_turns: bool,
    active_count: Arc<AtomicUsize>,
    max_concurrent: Arc<AtomicUsize>,
    started_order: Arc<Mutex<Vec<Uuid>>>,
    received_inputs: Arc<Mutex<Vec<TurnInput>>>,
    gates: Arc<Mutex<HashMap<Uuid, oneshot::Sender<&'static str>>>>,
    started_tx: mpsc::UnboundedSender<Uuid>,
}

impl ComposerFixtureAdapter {
    /// Creates a new fixture provider with optional inline cap and turn-gating control.
    fn new(
        id: &'static str,
        max_inline_total_bytes: Option<u64>,
        hold_turns: bool,
    ) -> (Arc<Self>, mpsc::UnboundedReceiver<Uuid>) {
        let (started_tx, started_rx) = mpsc::unbounded_channel();
        (
            Arc::new(Self {
                id,
                max_inline_total_bytes,
                hold_turns,
                active_count: Arc::new(AtomicUsize::new(0)),
                max_concurrent: Arc::new(AtomicUsize::new(0)),
                started_order: Arc::new(Mutex::new(Vec::new())),
                received_inputs: Arc::new(Mutex::new(Vec::new())),
                gates: Arc::new(Mutex::new(HashMap::new())),
                started_tx,
            }),
            started_rx,
        )
    }

    /// Releases a held turn with `"complete"`, `"fail"`, or `"disconnect"`.
    async fn release(&self, turn_id: Uuid, outcome: &'static str) {
        let deadline = tokio::time::Instant::now() + Duration::from_secs(3);
        loop {
            if let Some(gate) = self.gates.lock().await.remove(&turn_id) {
                let _ = gate.send(outcome);
                return;
            }
            assert!(
                tokio::time::Instant::now() < deadline,
                "timed out waiting for gate for turn {turn_id}"
            );
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    }
}

impl ProviderAdapter for ComposerFixtureAdapter {
    /// Declares capabilities including configurable inline attachment cap for degrade testing.
    fn description(&self) -> ProviderDescription {
        ProviderDescription {
            id: self.id,
            name: "Composer Fixture",
            supports_server_url: false,
            capabilities: ProviderCapabilities {
                text_streaming: true,
                interrupt: true,
                approval: true,
                question: true,
                resume: true,
                image_inline: true,
                pdf_inline: true,
                max_inline_attachment_bytes: self.max_inline_total_bytes,
                max_inline_total_bytes: self.max_inline_total_bytes,
                ..ProviderCapabilities::default()
            },
        }
    }

    /// Reports available so acceptance tests run deterministically without external CLIs.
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

    /// Spawns a controlled session loop recording `TurnInput` payloads and optionally gating completion.
    fn connect(&self, _context: SessionContext) -> ProviderFuture<Result<ProviderSession, String>> {
        let hold_turns = self.hold_turns;
        let active_count = Arc::clone(&self.active_count);
        let max_concurrent = Arc::clone(&self.max_concurrent);
        let started_order = Arc::clone(&self.started_order);
        let received_inputs = Arc::clone(&self.received_inputs);
        let gates = Arc::clone(&self.gates);
        let started_tx = self.started_tx.clone();
        Box::pin(async move {
            let (cmd_tx, mut cmd_rx) = mpsc::channel(32);
            let (evt_tx, evt_rx) = mpsc::channel(64);
            tokio::spawn(async move {
                while let Some(command) = cmd_rx.recv().await {
                    match command {
                        ProviderCommand::Start { turn_id, input } => {
                            let current = active_count.fetch_add(1, Ordering::SeqCst) + 1;
                            max_concurrent.fetch_max(current, Ordering::SeqCst);
                            started_order.lock().await.push(turn_id);
                            received_inputs.lock().await.push(input);
                            let _ = evt_tx.send(ProviderEvent::TurnStarted { turn_id }).await;
                            let _ = started_tx.send(turn_id);

                            let outcome = if hold_turns {
                                let (tx, mut rx) = oneshot::channel();
                                gates.lock().await.insert(turn_id, tx);
                                loop {
                                    tokio::select! {
                                        res = &mut rx => break res.unwrap_or("complete"),
                                        cmd = cmd_rx.recv() => match cmd {
                                            Some(ProviderCommand::Interrupt { .. }) => break "interrupt",
                                            Some(ProviderCommand::Shutdown) | None => break "shutdown",
                                            _ => {}
                                        }
                                    }
                                }
                            } else {
                                "complete"
                            };

                            gates.lock().await.remove(&turn_id);
                            active_count.fetch_sub(1, Ordering::SeqCst);
                            match outcome {
                                "complete" => {
                                    let _ = evt_tx
                                        .send(ProviderEvent::TextDelta {
                                            turn_id,
                                            text: "ok".into(),
                                        })
                                        .await;
                                    let _ = evt_tx
                                        .send(ProviderEvent::TurnFinished {
                                            turn_id,
                                            status: TurnStatus::Completed,
                                            error: None,
                                            failure: None,
                                        })
                                        .await;
                                }
                                "fail" => {
                                    let _ = evt_tx
                                        .send(ProviderEvent::TurnFinished {
                                            turn_id,
                                            status: TurnStatus::Failed,
                                            error: Some("simulated failure".into()),
                                            failure: None,
                                        })
                                        .await;
                                }
                                "interrupt" | "shutdown" => {
                                    let _ = evt_tx
                                        .send(ProviderEvent::TurnFinished {
                                            turn_id,
                                            status: TurnStatus::Interrupted,
                                            error: None,
                                            failure: None,
                                        })
                                        .await;
                                    if outcome == "shutdown" {
                                        return;
                                    }
                                }
                                "disconnect" => return,
                                _ => {}
                            }
                        }
                        ProviderCommand::Shutdown => return,
                        ProviderCommand::Interrupt { .. }
                        | ProviderCommand::Respond { .. }
                        | ProviderCommand::Compact { .. }
                        | ProviderCommand::CancelSubagent { .. }
                        | ProviderCommand::InjectHistory { .. } => {}
                    }
                }
            });
            Ok(ProviderSession {
                commands: cmd_tx,
                events: evt_rx,
            })
        })
    }
}

/// Converts a `StagedAttachment` into a `TurnAttachmentMeta` suitable for `TurnInput`.
fn staged_to_meta(
    staged: &pamu_agent_runtime::attachments::StagedAttachment,
) -> TurnAttachmentMeta {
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

/// Creates a thread bound to `workspace`, `provider_id`, and `permission_mode`.
async fn create_bound_thread(
    runtime: &AgentRuntime,
    workspace: &Path,
    provider_id: &str,
    permission_mode: PermissionMode,
) -> Uuid {
    runtime
        .create_thread(CreateThread {
            workspace: workspace.to_path_buf(),
            worktree_path: None,
            worktree_branch: None,
            worktree_strategy: None,
            provider: ProviderSettings::new(provider_id),
            instance_id: None,
            permission_mode: Some(permission_mode),
            model_id: None,
            reasoning_effort: None,
        })
        .await
        .unwrap()
        .id
}

/// Locks attachment and composer capacity bounds to ADR 0006 specifications.
#[test]
fn verifies_composer_production_capacity_constants() {
    assert_eq!(MAX_TURN_ATTACHMENTS, 8);
    assert_eq!(MAX_TURN_ATTACHMENTS_TOTAL_BYTES, 52_428_800);
    assert_eq!(OVERSIZED_PASTE_TEXT_THRESHOLD_BYTES, 15_360);
    assert_eq!(DEFAULT_HISTORY_QUOTA_BYTES, 1_073_741_824);
}

/// Four-class attachment acceptance matrix: normal submit, mid-stage cancel cleaning `.part`/staged,
/// failure + retry, exact 8 vs 9 count, exact 50 MiB vs 50 MiB + 1B, Provider inline cap < 50 MiB
/// path degrade, and 1 GiB quota enforcement with thread hard-delete recovery.
#[tokio::test]
async fn composer_attachments_four_class_acceptance_matrix() {
    let dir = tempfile::tempdir().unwrap();
    let workspace = dir.path().join("ws-attach");
    fs::create_dir_all(&workspace).unwrap();
    let db_path = dir.path().join("agent.sqlite3");

    // Provider with 28 MiB inline cap (< 50 MiB) matching Claude Code budget.
    let (adapter, _rx) =
        ComposerFixtureAdapter::new("composer-attach", Some(28 * 1024 * 1024), false);
    let services =
        RuntimeServices::open(&db_path, [Arc::clone(&adapter) as Arc<dyn ProviderAdapter>])
            .unwrap();
    let thread = create_bound_thread(
        &services.runtime,
        &workspace,
        "composer-attach",
        PermissionMode::ReadOnly,
    )
    .await;

    // 1. Normal: stage image + oversized text, claim, verify claimed files & lightweight SQLite metadata.
    let staged_img = services
        .attachments
        .stage(
            thread.to_string(),
            None,
            StageAttachmentInput::InlineBytes {
                file_name: "normal.png".into(),
                mime_type: Some("image/png".into()),
                data_base64: TINY_PNG_BASE64.into(),
                source: TurnAttachmentSource::Paste,
            },
        )
        .await
        .unwrap();
    let staged_txt = services
        .attachments
        .stage(
            thread.to_string(),
            None,
            StageAttachmentInput::Text {
                file_name: None,
                text: "L".repeat(OVERSIZED_PASTE_TEXT_THRESHOLD_BYTES),
                source: TurnAttachmentSource::OversizedText,
            },
        )
        .await
        .unwrap();
    let normal_turn = Uuid::new_v4();
    services
        .runtime
        .send_turn(
            thread,
            normal_turn,
            TurnInput {
                prompt: "Normal attachments".into(),
                attachments: vec![staged_to_meta(&staged_img), staged_to_meta(&staged_txt)],
                references: vec![],
                permission_mode: PermissionMode::ReadOnly,
                model_id: None,
                reasoning_effort: None,
            },
        )
        .await
        .unwrap();
    assert_eq!(
        wait_turn_terminal(&services.runtime, thread, normal_turn).await,
        TurnStatus::Completed
    );

    // 2. Interrupted (cancel cleans `.part` and staged files; simulated failure + manual retry succeeds).
    let staged_dir = dir.path().join("attachments").join("staged");
    let cancel_src = workspace.join("cancel-me.txt");
    fs::write(&cancel_src, "temp").unwrap();
    let staged_cancel = services
        .attachments
        .stage(
            thread.to_string(),
            Some("pending-composer-cancel".into()),
            StageAttachmentInput::LocalFile {
                path: cancel_src.to_string_lossy().into_owned(),
                source: TurnAttachmentSource::Picker,
            },
        )
        .await
        .unwrap();
    // Simulate a leftover `.part` alongside the staged artifact; cancel must delete both.
    let part_file = staged_dir.join(format!("{}.part", staged_cancel.id));
    fs::write(&part_file, b"partial-bytes").unwrap();
    services
        .attachments
        .cancel_staged(&staged_cancel.id)
        .await
        .unwrap();
    assert!(!staged_dir.join(&staged_cancel.id).exists());
    assert!(!part_file.exists());

    let retry_file = workspace.join("retry-source.txt");
    let err = services
        .attachments
        .stage(
            thread.to_string(),
            Some("pending-composer-retry".into()),
            StageAttachmentInput::LocalFile {
                path: retry_file.to_string_lossy().into_owned(),
                source: TurnAttachmentSource::Drop,
            },
        )
        .await
        .unwrap_err();
    assert!(matches!(
        err,
        RuntimeError::Attachment(pamu_agent_runtime::AttachmentError::Invalid(_))
    ));
    fs::write(&retry_file, "now readable").unwrap();
    let recovered_stage = services
        .attachments
        .stage(
            thread.to_string(),
            Some("pending-composer-retry".into()),
            StageAttachmentInput::LocalFile {
                path: retry_file.to_string_lossy().into_owned(),
                source: TurnAttachmentSource::Drop,
            },
        )
        .await
        .unwrap();
    assert_eq!(recovered_stage.id, "pending-composer-retry");
    services
        .attachments
        .cancel_staged(&recovered_stage.id)
        .await
        .unwrap();

    // 3. At-limit vs Over-limit: exact 8 vs 9th rejected.
    let mut nine = Vec::new();
    for idx in 0..=MAX_TURN_ATTACHMENTS {
        let path = workspace.join(format!("count-{idx}.txt"));
        fs::write(&path, format!("v{idx}")).unwrap();
        let staged = services
            .attachments
            .stage(
                thread.to_string(),
                None,
                StageAttachmentInput::LocalFile {
                    path: path.to_string_lossy().into_owned(),
                    source: TurnAttachmentSource::Picker,
                },
            )
            .await
            .unwrap();
        nine.push(staged);
    }
    assert!(matches!(
        services
            .runtime
            .send_turn(
                thread,
                Uuid::new_v4(),
                TurnInput {
                    prompt: "9 attachments".into(),
                    attachments: nine.iter().map(staged_to_meta).collect(),
                    references: vec![],
                    permission_mode: PermissionMode::ReadOnly,
                    model_id: None,
                    reasoning_effort: None,
                },
            )
            .await,
        Err(RuntimeError::Attachment(
            pamu_agent_runtime::AttachmentError::CountLimitExceeded
        ))
    ));
    let exact_8_turn = Uuid::new_v4();
    services
        .runtime
        .send_turn(
            thread,
            exact_8_turn,
            TurnInput {
                prompt: "exact 8 attachments".into(),
                attachments: nine
                    .iter()
                    .take(MAX_TURN_ATTACHMENTS)
                    .map(staged_to_meta)
                    .collect(),
                references: vec![],
                permission_mode: PermissionMode::ReadOnly,
                model_id: None,
                reasoning_effort: None,
            },
        )
        .await
        .unwrap();
    assert_eq!(
        wait_turn_terminal(&services.runtime, thread, exact_8_turn).await,
        TurnStatus::Completed
    );
    services
        .attachments
        .cancel_staged(&nine[8].id)
        .await
        .unwrap();

    // 4. Exact 50 MiB (52,428,800 B) vs 50 MiB + 1B + Provider inline cap (< 50 MiB) path degrade.
    let exact_50m_pdf = workspace.join("exact-50m.pdf");
    {
        let f = fs::File::create(&exact_50m_pdf).unwrap();
        f.set_len(MAX_TURN_ATTACHMENTS_TOTAL_BYTES).unwrap();
    }
    let one_byte = workspace.join("extra-1b.txt");
    fs::write(&one_byte, b"1").unwrap();

    let s_50m = services
        .attachments
        .stage(
            thread.to_string(),
            None,
            StageAttachmentInput::LocalFile {
                path: exact_50m_pdf.to_string_lossy().into_owned(),
                source: TurnAttachmentSource::Picker,
            },
        )
        .await
        .unwrap();
    let s_1b = services
        .attachments
        .stage(
            thread.to_string(),
            None,
            StageAttachmentInput::LocalFile {
                path: one_byte.to_string_lossy().into_owned(),
                source: TurnAttachmentSource::Picker,
            },
        )
        .await
        .unwrap();

    // 50 MiB + 1 B combined must be rejected.
    assert!(matches!(
        services
            .runtime
            .send_turn(
                thread,
                Uuid::new_v4(),
                TurnInput {
                    prompt: "50 MiB + 1 B".into(),
                    attachments: vec![staged_to_meta(&s_50m), staged_to_meta(&s_1b)],
                    references: vec![],
                    permission_mode: PermissionMode::ReadOnly,
                    model_id: None,
                    reasoning_effort: None,
                },
            )
            .await,
        Err(RuntimeError::Attachment(
            pamu_agent_runtime::AttachmentError::SizeLimitExceeded
        ))
    ));
    services.attachments.cancel_staged(&s_1b.id).await.unwrap();

    // Exact 50 MiB PDF succeeds and degrades from InlinePdf -> PathReference because provider inline cap is 28 MiB!
    let exact_50m_turn = Uuid::new_v4();
    services
        .runtime
        .send_turn(
            thread,
            exact_50m_turn,
            TurnInput {
                prompt: "exact 50 MiB degraded".into(),
                attachments: vec![staged_to_meta(&s_50m)],
                references: vec![],
                permission_mode: PermissionMode::ReadOnly,
                model_id: None,
                reasoning_effort: None,
            },
        )
        .await
        .unwrap();
    assert_eq!(
        wait_turn_terminal(&services.runtime, thread, exact_50m_turn).await,
        TurnStatus::Completed
    );
    let delivered = adapter.received_inputs.lock().await;
    let last_input = delivered.last().unwrap();
    assert_eq!(last_input.attachments.len(), 1);
    assert_eq!(
        last_input.attachments[0].size_bytes,
        MAX_TURN_ATTACHMENTS_TOTAL_BYTES
    );
    assert_eq!(
        last_input.attachments[0].delivery,
        TurnAttachmentDelivery::PathReference,
        "50 MiB PDF must degrade to PathReference when provider inline cap is 28 MiB"
    );
    drop(delivered);
    services.runtime.shutdown().await;
    drop(services);

    // 5. Quota accounting with claimed attachments: hitting limit blocks staging/sending; hard-delete restores writability.
    let quota_dir = tempfile::tempdir().unwrap();
    let quota_ws = quota_dir.path().join("ws");
    fs::create_dir_all(&quota_ws).unwrap();
    let quota_db = quota_dir.path().join("agent.sqlite3");
    let (probe_adapter, _) = ComposerFixtureAdapter::new("composer-q", None, false);
    let probe_rt = AgentRuntime::open_with_quota(
        &quota_db,
        [probe_adapter as Arc<dyn ProviderAdapter>],
        StorageQuotaConfig::new(10 * 1024 * 1024, 85),
    )
    .unwrap();
    let base_used = probe_rt.storage_quota_status().await.unwrap().used_bytes;
    drop(probe_rt);

    let tight_limit = base_used + 256 * 1024;
    let (q_adapter, _) = ComposerFixtureAdapter::new("composer-q", None, false);
    let q_services = RuntimeServices::open_with_quota(
        &quota_db,
        [q_adapter as Arc<dyn ProviderAdapter>],
        StorageQuotaConfig::new(tight_limit, 85),
    )
    .unwrap();
    let heavy_thread = create_bound_thread(
        &q_services.runtime,
        &quota_ws,
        "composer-q",
        PermissionMode::ReadOnly,
    )
    .await;
    let peer_thread = create_bound_thread(
        &q_services.runtime,
        &quota_ws,
        "composer-q",
        PermissionMode::ReadOnly,
    )
    .await;

    let heavy_bin = quota_ws.join("heavy.bin");
    fs::write(&heavy_bin, vec![7u8; 320 * 1024]).unwrap();
    let staged_heavy = q_services
        .attachments
        .stage(
            heavy_thread.to_string(),
            None,
            StageAttachmentInput::LocalFile {
                path: heavy_bin.to_string_lossy().into_owned(),
                source: TurnAttachmentSource::Picker,
            },
        )
        .await
        .unwrap();
    let heavy_turn = Uuid::new_v4();
    q_services
        .runtime
        .send_turn(
            heavy_thread,
            heavy_turn,
            TurnInput {
                prompt: "push over quota".into(),
                attachments: vec![staged_to_meta(&staged_heavy)],
                references: vec![],
                permission_mode: PermissionMode::ReadOnly,
                model_id: None,
                reasoning_effort: None,
            },
        )
        .await
        .unwrap();
    assert_eq!(
        wait_turn_terminal(&q_services.runtime, heavy_thread, heavy_turn).await,
        TurnStatus::Completed
    );

    let exceeded = q_services.runtime.storage_quota_status().await.unwrap();
    assert_eq!(exceeded.level, StorageQuotaLevel::Exceeded);
    assert!(exceeded.read_only);
    assert!(matches!(
        q_services
            .attachments
            .stage(
                peer_thread.to_string(),
                None,
                StageAttachmentInput::Text {
                    file_name: Some("blocked.txt".into()),
                    text: "blocked".into(),
                    source: TurnAttachmentSource::OversizedText,
                },
            )
            .await,
        Err(RuntimeError::Storage(
            pamu_agent_runtime::StorageError::QuotaExceeded
        ))
    ));

    // Hard-deleting heavy_thread deletes attachments/<heavy_thread>/ and immediately restores writability.
    q_services
        .runtime
        .delete_thread(heavy_thread)
        .await
        .unwrap();
    let recovered = q_services.runtime.storage_quota_status().await.unwrap();
    assert!(!recovered.read_only);
    assert!(recovered.used_bytes < tight_limit);
    let ok_turn = Uuid::new_v4();
    q_services
        .runtime
        .send(peer_thread, ok_turn, "writable again".into())
        .await
        .unwrap();
    assert_eq!(
        wait_turn_terminal(&q_services.runtime, peer_thread, ok_turn).await,
        TurnStatus::Completed
    );
    q_services.runtime.shutdown().await;
}

/// Invalid workspace reference acceptance matrix: valid file & dir, deleted before submit,
/// `..` traversal / `.git` escape / escaped external directory link, unreadable file,
/// one-click removal unblocking submit, and plain-text `@everyone` / email / `@decorator` unaffected.
#[tokio::test]
async fn composer_invalid_references_four_class_acceptance_matrix() {
    let dir = tempfile::tempdir().unwrap();
    let workspace = dir.path().join("repo");
    let outside = dir.path().join("outside-secret");
    fs::create_dir_all(workspace.join("src")).unwrap();
    fs::create_dir_all(workspace.join(".git")).unwrap();
    fs::create_dir_all(&outside).unwrap();
    fs::write(workspace.join("src/lib.rs"), "pub fn ok() {}").unwrap();
    fs::write(workspace.join("src/vanish.rs"), "pub fn bye() {}").unwrap();
    fs::write(workspace.join("src/locked.rs"), "pub fn locked() {}").unwrap();
    fs::write(workspace.join(".git/HEAD"), "ref: refs/heads/main\n").unwrap();
    fs::write(outside.join("secret.txt"), "top-secret").unwrap();

    // Create an out-of-workspace directory junction (Windows) or symlink (Unix) inside workspace.
    let escape_link = workspace.join("src/escape-link");
    let created_escape_link = create_dir_link(&escape_link, &outside);

    let (adapter, _) = ComposerFixtureAdapter::new("composer-ref", None, false);
    let services = RuntimeServices::open(
        &dir.path().join("agent.sqlite3"),
        [adapter as Arc<dyn ProviderAdapter>],
    )
    .unwrap();
    let thread = create_bound_thread(
        &services.runtime,
        &workspace,
        "composer-ref",
        PermissionMode::ReadOnly,
    )
    .await;

    // 1. Valid file & directory references pass validation and submit cleanly.
    let valid_file = WorkspaceReference {
        relative_path: "src/lib.rs".into(),
        label: "lib.rs".into(),
        kind: WorkspaceReferenceKind::File,
    };
    let valid_dir = WorkspaceReference {
        relative_path: "src".into(),
        label: "src".into(),
        kind: WorkspaceReferenceKind::Directory,
    };
    let ok_vals = services
        .workspace_files
        .validate_references(
            workspace.clone(),
            vec![valid_file.clone(), valid_dir.clone()],
        )
        .await
        .unwrap();
    assert!(ok_vals.iter().all(|v| v.valid && v.issue.is_none()));

    let valid_turn = Uuid::new_v4();
    services
        .runtime
        .send_turn(
            thread,
            valid_turn,
            TurnInput {
                prompt: "Inspect [lib.rs](./src/lib.rs) and [src](./src/)".into(),
                attachments: vec![],
                references: vec![valid_file.clone(), valid_dir.clone()],
                permission_mode: PermissionMode::ReadOnly,
                model_id: None,
                reasoning_effort: None,
            },
        )
        .await
        .unwrap();
    assert_eq!(
        wait_turn_terminal(&services.runtime, thread, valid_turn).await,
        TurnStatus::Completed
    );

    // 2. Plain-text `@everyone`, `user@example.com`, `@decorator` with empty `references` pass unhindered.
    let plain_turn = Uuid::new_v4();
    services
        .runtime
        .send_turn(
            thread,
            plain_turn,
            TurnInput {
                prompt: "Ping @everyone and user@example.com regarding @decorator".into(),
                attachments: vec![],
                references: vec![],
                permission_mode: PermissionMode::ReadOnly,
                model_id: None,
                reasoning_effort: None,
            },
        )
        .await
        .unwrap();
    assert_eq!(
        wait_turn_terminal(&services.runtime, thread, plain_turn).await,
        TurnStatus::Completed
    );

    // 3. Deleted file, `..` traversal, `.git` metadata, escaped link, and unreadable file all report exact issues and block submit.
    fs::remove_file(workspace.join("src/vanish.rs")).unwrap();
    let _exclusive_lock = lock_file_unreadable(&workspace.join("src/locked.rs"));

    let mut invalid_refs = vec![
        WorkspaceReference {
            relative_path: "src/vanish.rs".into(),
            label: "vanish.rs".into(),
            kind: WorkspaceReferenceKind::File,
        },
        WorkspaceReference {
            relative_path: "../outside-secret/secret.txt".into(),
            label: "secret.txt".into(),
            kind: WorkspaceReferenceKind::File,
        },
        WorkspaceReference {
            relative_path: ".git/HEAD".into(),
            label: "HEAD".into(),
            kind: WorkspaceReferenceKind::File,
        },
        WorkspaceReference {
            relative_path: "src/locked.rs".into(),
            label: "locked.rs".into(),
            kind: WorkspaceReferenceKind::File,
        },
    ];
    if created_escape_link {
        invalid_refs.push(WorkspaceReference {
            relative_path: "src/escape-link/secret.txt".into(),
            label: "secret.txt".into(),
            kind: WorkspaceReferenceKind::File,
        });
    }

    let issues = services
        .workspace_files
        .validate_references(workspace.clone(), invalid_refs.clone())
        .await
        .unwrap();
    assert_eq!(issues[0].issue, Some(WorkspaceReferenceIssue::Missing));
    assert_eq!(
        issues[1].issue,
        Some(WorkspaceReferenceIssue::OutOfWorkspace)
    );
    assert_eq!(
        issues[2].issue,
        Some(WorkspaceReferenceIssue::OutOfWorkspace)
    );
    if _exclusive_lock.is_some() {
        assert_eq!(issues[3].issue, Some(WorkspaceReferenceIssue::Unreadable));
    }
    if created_escape_link {
        assert_eq!(
            issues[4].issue,
            Some(WorkspaceReferenceIssue::OutOfWorkspace)
        );
    }

    // Submitting while any invalid reference remains must be rejected at the runtime boundary.
    assert!(matches!(
        services
            .runtime
            .send_turn(
                thread,
                Uuid::new_v4(),
                TurnInput {
                    prompt: "blocked".into(),
                    attachments: vec![],
                    references: vec![valid_file.clone(), invalid_refs[0].clone()],
                    permission_mode: PermissionMode::ReadOnly,
                    model_id: None,
                    reasoning_effort: None,
                },
            )
            .await,
        Err(RuntimeError::WorkspaceFile(
            pamu_agent_runtime::WorkspaceFileError::InvalidReference
        ))
    ));

    // Removing the invalid reference unblocks submit immediately.
    let unblocked_turn = Uuid::new_v4();
    services
        .runtime
        .send_turn(
            thread,
            unblocked_turn,
            TurnInput {
                prompt: "unblocked".into(),
                attachments: vec![],
                references: vec![valid_file],
                permission_mode: PermissionMode::ReadOnly,
                model_id: None,
                reasoning_effort: None,
            },
        )
        .await
        .unwrap();
    assert_eq!(
        wait_turn_terminal(&services.runtime, thread, unblocked_turn).await,
        TurnStatus::Completed
    );

    drop(_exclusive_lock);
    restore_file_readable(&workspace.join("src/locked.rs"));
    services.runtime.shutdown().await;
}

/// Same-physical-directory FIFO Write Lease + crash-restart reconciliation matrix:
/// concurrent `read_only`, FIFO mutating serialization across path alias & case variation,
/// mid-wait cancel, exit summary / shutdown, and crash-restart reconciliation of persisted `Queued` turns.
#[tokio::test]
async fn composer_write_lease_fifo_and_crash_restart_reconciliation_matrix() {
    let dir = tempfile::tempdir().unwrap();
    let repo = dir.path().join("MixedCaseRepo");
    let nested = repo.join("sub");
    fs::create_dir_all(&nested).unwrap();
    let alias_repo = nested.join("..");
    // On Windows, lowercase path exercises platform case-insensitive physical identity normalization.
    let case_variant_repo = PathBuf::from(repo.to_string_lossy().to_lowercase());
    let db_path = dir.path().join("lease-composer.sqlite3");

    // Part 1: Concurrent read_only + FIFO write serialization across path alias & case variant + cancel + shutdown.
    let (adapter1, mut started_rx1) = ComposerFixtureAdapter::new("composer-lease", None, true);
    let runtime1 = AgentRuntime::open(
        &db_path,
        [Arc::clone(&adapter1) as Arc<dyn ProviderAdapter>],
    )
    .unwrap();

    let ro_a =
        create_bound_thread(&runtime1, &repo, "composer-lease", PermissionMode::ReadOnly).await;
    let ro_b = create_bound_thread(
        &runtime1,
        &alias_repo,
        "composer-lease",
        PermissionMode::ReadOnly,
    )
    .await;
    let ro_t1 = Uuid::new_v4();
    let ro_t2 = Uuid::new_v4();
    runtime1.send(ro_a, ro_t1, "ro1".into()).await.unwrap();
    runtime1.send(ro_b, ro_t2, "ro2".into()).await.unwrap();
    let _ = tokio::time::timeout(Duration::from_secs(3), started_rx1.recv())
        .await
        .unwrap()
        .unwrap();
    let _ = tokio::time::timeout(Duration::from_secs(3), started_rx1.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(adapter1.max_concurrent.load(Ordering::SeqCst), 2);
    adapter1.release(ro_t1, "complete").await;
    adapter1.release(ro_t2, "complete").await;
    assert_eq!(
        wait_turn_terminal(&runtime1, ro_a, ro_t1).await,
        TurnStatus::Completed
    );
    assert_eq!(
        wait_turn_terminal(&runtime1, ro_b, ro_t2).await,
        TurnStatus::Completed
    );

    let w_holder =
        create_bound_thread(&runtime1, &repo, "composer-lease", PermissionMode::Ask).await;
    let w_cancel = create_bound_thread(
        &runtime1,
        &alias_repo,
        "composer-lease",
        PermissionMode::AutoEdit,
    )
    .await;
    let w_next_path = if cfg!(windows) {
        case_variant_repo.as_path()
    } else {
        alias_repo.as_path()
    };
    let w_next = create_bound_thread(
        &runtime1,
        w_next_path,
        "composer-lease",
        PermissionMode::FullAccess,
    )
    .await;

    let t_hold = Uuid::new_v4();
    let t_cancel = Uuid::new_v4();
    let t_next = Uuid::new_v4();
    runtime1
        .send(w_holder, t_hold, "hold".into())
        .await
        .unwrap();
    assert_eq!(
        tokio::time::timeout(Duration::from_secs(3), started_rx1.recv())
            .await
            .unwrap()
            .unwrap(),
        t_hold
    );
    runtime1
        .send(w_cancel, t_cancel, "queued-cancel".into())
        .await
        .unwrap();
    runtime1
        .send(w_next, t_next, "queued-next".into())
        .await
        .unwrap();

    // Exit summary reflects both active holder and queued waiters.
    let summary = runtime1.exit_summary().await;
    assert!(summary.has_pending_work());
    assert!(
        summary
            .active_turns
            .iter()
            .any(|t| t.turn_id == t_cancel && t.status == TurnStatus::Queued)
    );
    assert!(
        summary
            .active_turns
            .iter()
            .any(|t| t.turn_id == t_next && t.status == TurnStatus::Queued)
    );

    // Mid-wait cancel settles `t_cancel` immediately and advances `t_next` to position 1.
    runtime1.interrupt(w_cancel, t_cancel).await.unwrap();
    assert_eq!(
        runtime1.snapshot(w_cancel).await.unwrap().turns[0].status,
        TurnStatus::Interrupted
    );
    assert_eq!(
        runtime1.snapshot(w_next).await.unwrap().turns[0]
            .queue
            .as_ref()
            .unwrap()
            .position,
        1
    );

    // Graceful shutdown settles queued `t_next` with exit-unstarted reason.
    let outcome = runtime1.shutdown().await;
    assert!(outcome.graceful);
    let snap_next = runtime1.snapshot(w_next).await.unwrap();
    assert_eq!(snap_next.turns[0].status, TurnStatus::Interrupted);
    assert_eq!(
        snap_next.turns[0].error.as_deref(),
        Some(INTERRUPTED_UNSTARTED_BY_EXIT_REASON)
    );
    drop(runtime1);

    // Part 2: Crash-restart reconciliation of a persisted `Queued` turn (drop without `shutdown()`).
    let (adapter2, mut started_rx2) = ComposerFixtureAdapter::new("composer-lease", None, true);
    let runtime2 = AgentRuntime::open(
        &db_path,
        [Arc::clone(&adapter2) as Arc<dyn ProviderAdapter>],
    )
    .unwrap();
    let crash_holder =
        create_bound_thread(&runtime2, &repo, "composer-lease", PermissionMode::Ask).await;
    let crash_queued = create_bound_thread(
        &runtime2,
        &alias_repo,
        "composer-lease",
        PermissionMode::AutoEdit,
    )
    .await;
    let crash_hold_turn = Uuid::new_v4();
    let crash_queued_turn = Uuid::new_v4();
    runtime2
        .send(crash_holder, crash_hold_turn, "crash-hold".into())
        .await
        .unwrap();
    assert_eq!(
        tokio::time::timeout(Duration::from_secs(3), started_rx2.recv())
            .await
            .unwrap()
            .unwrap(),
        crash_hold_turn
    );
    runtime2
        .send(crash_queued, crash_queued_turn, "crash-queued".into())
        .await
        .unwrap();
    assert_eq!(
        runtime2.snapshot(crash_queued).await.unwrap().turns[0].status,
        TurnStatus::Queued
    );
    // Simulate unexpected crash/kill by dropping runtime without calling `shutdown()`.
    drop(runtime2);

    // Reopen runtime: startup reconciliation must settle the `Queued` turn to Interrupted with restart reason.
    let (adapter3, _started_rx3) = ComposerFixtureAdapter::new("composer-lease", None, false);
    let runtime3 = AgentRuntime::open(
        &db_path,
        [Arc::clone(&adapter3) as Arc<dyn ProviderAdapter>],
    )
    .unwrap();
    let reconciled = runtime3.reconciled_turns();
    assert!(
        reconciled
            .iter()
            .any(|item| item.turn_id == crash_queued_turn),
        "startup reconciliation must report previously Queued turn"
    );
    let queued_after_crash = runtime3.snapshot(crash_queued).await.unwrap();
    assert_eq!(queued_after_crash.turns[0].status, TurnStatus::Interrupted);
    assert_eq!(
        queued_after_crash.turns[0].error.as_deref(),
        Some(INTERRUPTED_UNSTARTED_BY_RESTART_REASON)
    );
    assert_eq!(queued_after_crash.turns[0].queue, None);

    // New mutating turn on the same directory acquires the write lease immediately after crash recovery.
    let post_crash_turn = Uuid::new_v4();
    runtime3
        .send(crash_queued, post_crash_turn, "post-crash write".into())
        .await
        .unwrap();
    assert_eq!(
        wait_turn_terminal(&runtime3, crash_queued, post_crash_turn).await,
        TurnStatus::Completed
    );
    runtime3.shutdown().await;
}

/// Creates a directory junction (Windows) or symlink (Unix) pointing to `target`, returning whether creation succeeded.
fn create_dir_link(link_path: &Path, target: &Path) -> bool {
    #[cfg(windows)]
    {
        std::process::Command::new("cmd")
            .args([
                "/C",
                "mklink",
                "/J",
                &link_path.to_string_lossy(),
                &target.to_string_lossy(),
            ])
            .output()
            .is_ok_and(|out| out.status.success())
    }
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(target, link_path).is_ok()
    }
}

/// Makes `path` temporarily unreadable to `fs::File::open` (exclusive share_mode=0 lock on Windows; mode 000 on Unix).
fn lock_file_unreadable(path: &Path) -> Option<fs::File> {
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        fs::OpenOptions::new()
            .read(true)
            .write(true)
            .share_mode(0)
            .open(path)
            .ok()
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(path, fs::Permissions::from_mode(0o000));
        fs::File::open("/dev/null").ok()
    }
}

/// Restores readable permissions on Unix so temp directories clean up cleanly.
fn restore_file_readable(path: &Path) {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(path, fs::Permissions::from_mode(0o644));
    }
    #[cfg(not(unix))]
    {
        let _ = path;
    }
}
