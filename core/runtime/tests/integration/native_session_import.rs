//! End-to-end runtime integration tests for external native session discovery & import:
//! - 500 vs 501 cursor pagination truncation and scan timeout (`NativeSessionScanTimeout`)
//! - Single active `(instance_id, native_session)` deduplication against `threads` (released on provider switch)
//! - External live process lock rejection (`NativeSessionExternalLockHeld`) + `import_as_copy` clone
//! - Mandatory `FullAccess` permission clamping, 200/201 turns & 4 MiB / 4 MiB+1 B history truncation
//! - Zero workspace file mutations, zero forged checkpoints, and direct
//!   native `resume` on the first follow-up turn without handoff prefix.

use crate::common;
use crate::common::ProviderCapabilitiesTestExt;

use std::{
    collections::HashMap,
    fs,
    path::PathBuf,
    sync::{Arc, Mutex as StdMutex},
    time::Duration,
};

use pamu_agent_runtime::{
    CommandFailureCode, ImportPolicy, RuntimeOptions,
    session_ops::{
        ImportNativeSessionItem, ImportNativeSessionOutcomeKind, ImportNativeSessionsRequest,
        ListNativeSessionsRequest, NATIVE_SESSION_IMPORT_MAX_BYTES,
        NATIVE_SESSION_IMPORT_MAX_TURNS, TurnKind,
    },
};
use pamu_provider_api::{
    ExternalSessionLockStatus, ForkNativeSessionRequest, ForkNativeSessionResult,
    ImportedToolSummary, ImportedTurnRecord, NativeSessionHistory, NativeSessionListPage,
    NativeSessionListRequest, NativeSessionOpError, NativeSessionSummary, PermissionMode,
    ProviderAdapter, ProviderAuthStatus, ProviderCapabilities, ProviderCommand,
    ProviderDescription, ProviderEvent, ProviderFuture, ProviderSession, ProviderStatus,
    SessionContext, TurnInput, TurnStatus,
};
use rusqlite::params;
use tokio::sync::mpsc;
use uuid::Uuid;

use common::wait_turn_terminal;

/// Recorded follow-up turn dispatch captured by `MockImportAdapter::connect`.
#[derive(Clone, Debug)]
struct CapturedDispatch {
    native_session_id: Option<String>,
    prompt: String,
    permission_mode: PermissionMode,
}

/// Configurable in-memory provider adapter exercising every native session import path.
struct MockImportAdapter {
    id: &'static str,
    sessions: Arc<StdMutex<Vec<NativeSessionSummary>>>,
    histories: Arc<StdMutex<HashMap<String, NativeSessionHistory>>>,
    locks: Arc<StdMutex<HashMap<String, ExternalSessionLockStatus>>>,
    list_delay: Duration,
    captured: Arc<StdMutex<Vec<CapturedDispatch>>>,
}

impl MockImportAdapter {
    /// Creates a new configurable mock adapter registered under `id`.
    fn new(id: &'static str) -> Self {
        Self {
            id,
            sessions: Arc::new(StdMutex::new(Vec::new())),
            histories: Arc::new(StdMutex::new(HashMap::new())),
            locks: Arc::new(StdMutex::new(HashMap::new())),
            list_delay: Duration::ZERO,
            captured: Arc::new(StdMutex::new(Vec::new())),
        }
    }
}

impl ProviderAdapter for MockImportAdapter {
    /// Returns static metadata advertising native session listing and forking support.
    fn description(&self) -> ProviderDescription {
        ProviderDescription {
            id: self.id,
            name: "Mock Import Provider",
            supports_server_url: false,
            capabilities: ProviderCapabilities::default().with_overrides(|caps| {
                caps.list_native_sessions = true;
                caps.fork_session = true;
            }),
        }
    }

    /// Always reports available for tests.
    fn probe(
        &self,
        _settings: pamu_provider_api::ResolvedProviderLaunch,
    ) -> ProviderFuture<ProviderStatus> {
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

    /// Connects a stub session recording incoming `SessionContext.native_session` and `TurnInput.prompt`.
    fn connect(
        &self,
        context: SessionContext,
    ) -> ProviderFuture<Result<ProviderSession, pamu_provider_api::ProviderError>> {
        let captured = self.captured.clone();
        Box::pin(async move {
            let (cmd_tx, mut cmd_rx) = mpsc::channel::<ProviderCommand>(16);
            let (evt_tx, evt_rx) = mpsc::channel::<ProviderEvent>(32);
            let resumed_session = context.native_session_id.clone();
            tokio::spawn(async move {
                while let Some(cmd) = cmd_rx.recv().await {
                    match cmd {
                        ProviderCommand::Shutdown => break,
                        ProviderCommand::Start { turn_id, input } => {
                            let TurnInput {
                                prompt,
                                permission_mode,
                                ..
                            } = input;
                            captured.lock().unwrap().push(CapturedDispatch {
                                native_session_id: resumed_session.clone(),
                                prompt: prompt.clone(),
                                permission_mode,
                            });
                            let _ = evt_tx.send(ProviderEvent::TurnStarted { turn_id }).await;
                            let _ = evt_tx
                                .send(ProviderEvent::TextDelta {
                                    turn_id,
                                    text: format!("resumed:{prompt}"),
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
                        _ => {}
                    }
                }
            });
            Ok(ProviderSession {
                commands: cmd_tx,
                events: evt_rx,
            })
        })
    }

    /// Paginates the configured in-memory summaries with optional artificial delay.
    fn list_native_sessions(
        &self,
        request: NativeSessionListRequest,
        _settings: pamu_provider_api::ResolvedProviderLaunch,
    ) -> ProviderFuture<Result<NativeSessionListPage, NativeSessionOpError>> {
        let sessions = self.sessions.lock().unwrap().clone();
        let delay = self.list_delay;
        Box::pin(async move {
            if !delay.is_zero() {
                tokio::time::sleep(delay).await;
            }
            let offset = request
                .cursor
                .as_deref()
                .and_then(|c| c.parse::<usize>().ok())
                .unwrap_or(0);
            let limit = request.limit.max(1) as usize;
            let page_items: Vec<NativeSessionSummary> =
                sessions.iter().skip(offset).take(limit).cloned().collect();
            let next_offset = offset + page_items.len();
            let next_cursor = (next_offset < sessions.len()).then(|| next_offset.to_string());
            Ok(NativeSessionListPage {
                sessions: page_items,
                next_cursor,
                truncated: false,
            })
        })
    }

    /// Returns the configured history record for `native_session` or `NotFound`.
    fn read_native_session_history(
        &self,
        native_session_id: String,
        _workspace: Option<PathBuf>,
        _settings: pamu_provider_api::ResolvedProviderLaunch,
    ) -> ProviderFuture<Result<NativeSessionHistory, NativeSessionOpError>> {
        let history = self
            .histories
            .lock()
            .unwrap()
            .get(&native_session_id)
            .cloned();
        Box::pin(async move { history.ok_or(NativeSessionOpError::NotFound(native_session_id)) })
    }

    /// Returns the configured external lock status for `native_session`.
    fn check_native_session_external_lock(
        &self,
        native_session_id: String,
        _workspace: Option<PathBuf>,
        _settings: pamu_provider_api::ResolvedProviderLaunch,
    ) -> ProviderFuture<Result<ExternalSessionLockStatus, NativeSessionOpError>> {
        let status = self
            .locks
            .lock()
            .unwrap()
            .get(&native_session_id)
            .cloned()
            .unwrap_or(ExternalSessionLockStatus::Free);
        Box::pin(async move { Ok(status) })
    }

    /// Produces a deterministic independent copy session ID when `import_as_copy` is used.
    fn fork_native_session(
        &self,
        request: ForkNativeSessionRequest,
        _settings: pamu_provider_api::ResolvedProviderLaunch,
    ) -> ProviderFuture<Result<ForkNativeSessionResult, NativeSessionOpError>> {
        Box::pin(async move {
            Ok(ForkNativeSessionResult {
                native_session_id: format!("{}-copy", request.source_native_session_id),
                continuation_identity: Some("mock-identity".into()),
                title: request.title.map(|t| format!("{t} (副本)")),
            })
        })
    }
}

/// Builds `count` synthetic native session summaries rooted at `workspace`.
fn build_summaries(count: usize, workspace: &std::path::Path) -> Vec<NativeSessionSummary> {
    (0..count)
        .map(|i| NativeSessionSummary {
            native_session_id: format!("sess-{i:04}"),
            title: Some(format!("Session #{i}")),
            preview: Some(format!("Prompt #{i}")),
            workspace_path: Some(workspace.to_path_buf()),
            updated_at: Some(1_730_000_000_000 - i as i64),
            created_at: Some(1_730_000_000_000 - i as i64),
            message_count: Some(2),
            model_id: Some("mock-model".into()),
            external_lock_pid: None,
        })
        .collect()
}

#[tokio::test]
async fn list_native_sessions_enforces_500_vs_501_pagination_cap_and_scan_timeout() {
    let temp = tempfile::tempdir().unwrap();
    let workspace = temp.path().join("repo");
    fs::create_dir_all(&workspace).unwrap();

    // 1. Exact 500 sessions across 5 pages of 100 → NOT truncated.
    let adapter_500 = Arc::new(MockImportAdapter::new("mock-import"));
    *adapter_500.sessions.lock().unwrap() = build_summaries(500, &workspace);
    let runtime_500 = pamu_agent_runtime::RuntimeBuilder::new(
        temp.path().join("db-500.sqlite3"),
        [adapter_500.clone() as Arc<dyn ProviderAdapter>],
    )
    .build()
    .unwrap();

    let mut cursor = None;
    let mut collected_500 = 0usize;
    let mut last_truncated = true;
    for _ in 0..10 {
        let page = runtime_500
            .list_native_sessions(ListNativeSessionsRequest {
                instance_id: "mock-import".into(),
                workspace_path: Some(workspace.clone()),
                cursor,
                limit: Some(100),
            })
            .await
            .unwrap();
        collected_500 += page.sessions.len();
        last_truncated = page.truncated;
        cursor = page.next_cursor;
        if cursor.is_none() {
            break;
        }
    }
    assert_eq!(collected_500, 500);
    assert!(
        !last_truncated,
        "exactly 500 sessions must not be marked truncated"
    );

    // 2. 501 sessions across pages → capped at 500 with `truncated == true` and `next_cursor == None`.
    *adapter_500.sessions.lock().unwrap() = build_summaries(501, &workspace);
    let mut cursor = None;
    let mut collected_501 = 0usize;
    let mut final_truncated = false;
    for _ in 0..10 {
        let page = runtime_500
            .list_native_sessions(ListNativeSessionsRequest {
                instance_id: "mock-import".into(),
                workspace_path: Some(workspace.clone()),
                cursor,
                limit: Some(100),
            })
            .await
            .unwrap();
        collected_501 += page.sessions.len();
        final_truncated = page.truncated;
        cursor = page.next_cursor;
        if cursor.is_none() {
            break;
        }
    }
    assert_eq!(collected_501, 500, "scan cap must stop at 500 items");
    assert!(final_truncated, "501st session must trigger truncated=true");

    // 3. Exceeding `scan_timeout` returns typed `NativeSessionScanTimeout`.
    let mut slow_adapter = MockImportAdapter::new("mock-slow");
    slow_adapter.list_delay = Duration::from_millis(250);
    let slow_runtime = pamu_agent_runtime::RuntimeBuilder::new(
        temp.path().join("db-slow.sqlite3"),
        [Arc::new(slow_adapter) as Arc<dyn ProviderAdapter>],
    )
    .runtime_options(RuntimeOptions {
        import: ImportPolicy {
            scan_timeout: Duration::from_millis(40),
            ..ImportPolicy::default()
        },
        ..RuntimeOptions::default()
    })
    .build()
    .unwrap();
    let timeout_err = slow_runtime
        .list_native_sessions(ListNativeSessionsRequest {
            instance_id: "mock-slow".into(),
            workspace_path: Some(workspace),
            cursor: None,
            limit: None,
        })
        .await
        .expect_err("slow scan must surface NativeSessionScanTimeout");
    assert!(matches!(
        timeout_err,
        pamu_agent_runtime::RuntimeError::SessionOps(
            pamu_agent_runtime::SessionOpsError::NativeSessionScanTimeout(_)
        )
    ));
}

#[tokio::test]
async fn import_enforces_dual_dedup_across_active_and_post_switch_historical_bindings() {
    let temp = tempfile::tempdir().unwrap();
    let workspace = temp.path().join("repo");
    fs::create_dir_all(&workspace).unwrap();
    let db_path = temp.path().join("dedup.sqlite3");

    let adapter = Arc::new(MockImportAdapter::new("mock-a"));
    adapter.sessions.lock().unwrap().push(NativeSessionSummary {
        native_session_id: "ext-dedup-1".into(),
        title: Some("Original External Session".into()),
        preview: Some("Inspect storage".into()),
        workspace_path: Some(workspace.clone()),
        updated_at: Some(1_730_000_000_000),
        created_at: Some(1_730_000_000_000),
        message_count: Some(1),
        model_id: None,
        external_lock_pid: None,
    });
    adapter.histories.lock().unwrap().insert(
        "ext-dedup-1".into(),
        NativeSessionHistory {
            native_session_id: "ext-dedup-1".into(),
            title: Some("Original External Session".into()),
            workspace_path: Some(workspace.clone()),
            turns: vec![ImportedTurnRecord {
                prompt: "Inspect storage".into(),
                response: "Checked schema".into(),
                tool_summaries: vec![],
                native_turn_ref: None,
                started_at: Some(1_730_000_000_000),
                completed_at: Some(1_730_000_001_000),
            }],
            truncated: false,
            omitted_turns: 0,
            source_permission_mode: None,
        },
    );

    let runtime = pamu_agent_runtime::RuntimeBuilder::new(
        &db_path,
        [adapter.clone() as Arc<dyn ProviderAdapter>],
    )
    .build()
    .unwrap();

    // First import succeeds and marks the thread as imported with an `Imported` session binding.
    let first = runtime
        .import_native_sessions(ImportNativeSessionsRequest {
            instance_id: "mock-a".into(),
            items: vec![ImportNativeSessionItem {
                native_session_id: "ext-dedup-1".into(),
                workspace_id: None,
                workspace_path: Some(workspace.clone()),
                import_as_copy: false,
            }],
        })
        .await
        .unwrap();
    assert_eq!(first.imported_count, 1);
    assert_eq!(first.skipped_count, 0);
    assert_eq!(first.failed_count, 0);
    let imported_thread = first.outcomes[0].thread.clone().expect("imported thread");
    assert!(imported_thread.imported_at.is_some());
    assert_eq!(
        imported_thread.native_session_id.as_deref(),
        Some("ext-dedup-1")
    );

    // Immediate re-import converges to `imported_thread.id`.
    let second = runtime
        .import_native_sessions(ImportNativeSessionsRequest {
            instance_id: "mock-a".into(),
            items: vec![ImportNativeSessionItem {
                native_session_id: "ext-dedup-1".into(),
                workspace_id: None,
                workspace_path: Some(workspace.clone()),
                import_as_copy: false,
            }],
        })
        .await
        .unwrap();
    assert_eq!(second.imported_count, 0);
    assert_eq!(second.skipped_count, 1);
    assert_eq!(
        second.outcomes[0].kind,
        ImportNativeSessionOutcomeKind::AlreadyImported
    );
    assert_eq!(
        second.outcomes[0].existing_thread_id,
        Some(imported_thread.id)
    );

    // Switching `imported_thread` onto another provider (`mock-b`) overwrites its single active
    // `(instance_id, native_session)` binding on `threads`, releasing `('mock-a', 'ext-dedup-1')`.
    {
        let conn = rusqlite::Connection::open(&db_path).unwrap();
        conn.execute(
            "UPDATE threads SET instance_id = 'mock-b', provider_id = 'mock-b', native_session_id = 'mock-b-sess' WHERE id = ?",
            params![imported_thread.id],
        )
        .unwrap();
    }

    // While `'mock-a'` retains a parked cursor in `thread_session_cursors`, listing & non-copy
    // re-import still deduplicate back to `imported_thread.id`.
    let parked_listed = runtime
        .list_native_sessions(ListNativeSessionsRequest {
            instance_id: "mock-a".into(),
            workspace_path: Some(workspace.clone()),
            cursor: None,
            limit: None,
        })
        .await
        .unwrap();
    assert_eq!(parked_listed.sessions.len(), 1);
    assert_eq!(
        parked_listed.sessions[0].existing_thread_id,
        Some(imported_thread.id)
    );
    let parked_reimport = runtime
        .import_native_sessions(ImportNativeSessionsRequest {
            instance_id: "mock-a".into(),
            items: vec![ImportNativeSessionItem {
                native_session_id: "ext-dedup-1".into(),
                workspace_id: None,
                workspace_path: Some(workspace.clone()),
                import_as_copy: false,
            }],
        })
        .await
        .unwrap();
    assert_eq!(parked_reimport.imported_count, 0);
    assert_eq!(parked_reimport.skipped_count, 1);
    assert_eq!(
        parked_reimport.outcomes[0].kind,
        ImportNativeSessionOutcomeKind::AlreadyImported
    );

    // Deleting the parked cursor row (representing FreshStart or eviction) releases `('mock-a', 'ext-dedup-1')`.
    {
        let conn = rusqlite::Connection::open(&db_path).unwrap();
        conn.execute(
            "DELETE FROM thread_session_cursors WHERE thread_id = ? AND instance_id = 'mock-a'",
            params![imported_thread.id],
        )
        .unwrap();
    }

    // Without an active binding or parked cursor pointing at `('mock-a', 'ext-dedup-1')`, listing & re-import treat it as fresh.
    let listed = runtime
        .list_native_sessions(ListNativeSessionsRequest {
            instance_id: "mock-a".into(),
            workspace_path: Some(workspace.clone()),
            cursor: None,
            limit: None,
        })
        .await
        .unwrap();
    assert_eq!(listed.sessions.len(), 1);
    assert_eq!(listed.sessions[0].existing_thread_id, None);

    let post_switch_import = runtime
        .import_native_sessions(ImportNativeSessionsRequest {
            instance_id: "mock-a".into(),
            items: vec![ImportNativeSessionItem {
                native_session_id: "ext-dedup-1".into(),
                workspace_id: None,
                workspace_path: Some(workspace),
                import_as_copy: false,
            }],
        })
        .await
        .unwrap();
    assert_eq!(post_switch_import.imported_count, 1);
    assert_eq!(post_switch_import.skipped_count, 0);
    assert_eq!(
        post_switch_import.outcomes[0].kind,
        ImportNativeSessionOutcomeKind::Imported
    );
    assert_eq!(runtime.threads().await.unwrap().len(), 2);
}

#[tokio::test]
async fn import_blocks_external_lock_and_clones_independent_copy_on_import_as_copy() {
    let temp = tempfile::tempdir().unwrap();
    let workspace = temp.path().join("repo");
    fs::create_dir_all(&workspace).unwrap();

    let adapter = Arc::new(MockImportAdapter::new("claude-mock"));
    adapter.sessions.lock().unwrap().push(NativeSessionSummary {
        native_session_id: "ext-locked".into(),
        title: Some("Active Terminal Session".into()),
        preview: None,
        workspace_path: Some(workspace.clone()),
        updated_at: Some(1_730_000_000_000),
        created_at: None,
        message_count: Some(1),
        model_id: None,
        external_lock_pid: Some(4242),
    });
    adapter.locks.lock().unwrap().insert(
        "ext-locked".into(),
        ExternalSessionLockStatus::Held {
            pid: Some(4242),
            process_name: Some("claude".into()),
        },
    );
    adapter.histories.lock().unwrap().insert(
        "ext-locked".into(),
        NativeSessionHistory {
            native_session_id: "ext-locked".into(),
            title: Some("Active Terminal Session".into()),
            workspace_path: Some(workspace.clone()),
            turns: vec![ImportedTurnRecord {
                prompt: "Run tests".into(),
                response: "Running".into(),
                tool_summaries: vec![],
                native_turn_ref: None,
                started_at: Some(100),
                completed_at: Some(200),
            }],
            truncated: false,
            omitted_turns: 0,
            source_permission_mode: None,
        },
    );

    let runtime = pamu_agent_runtime::RuntimeBuilder::new(
        temp.path().join("lock.sqlite3"),
        [adapter.clone() as Arc<dyn ProviderAdapter>],
    )
    .build()
    .unwrap();

    let listed = runtime
        .list_native_sessions(ListNativeSessionsRequest {
            instance_id: "claude-mock".into(),
            workspace_path: Some(workspace.clone()),
            cursor: None,
            limit: None,
        })
        .await
        .unwrap();
    assert_eq!(
        listed.sessions[0].external_lock,
        ExternalSessionLockStatus::Held {
            pid: Some(4242),
            process_name: Some("claude-mock".into()),
        }
    );

    // Direct import without `import_as_copy` is rejected with `NativeSessionExternalLockHeld`.
    let blocked = runtime
        .import_native_sessions(ImportNativeSessionsRequest {
            instance_id: "claude-mock".into(),
            items: vec![ImportNativeSessionItem {
                native_session_id: "ext-locked".into(),
                workspace_id: None,
                workspace_path: Some(workspace.clone()),
                import_as_copy: false,
            }],
        })
        .await
        .unwrap();
    assert_eq!(blocked.imported_count, 0);
    assert_eq!(blocked.failed_count, 1);
    assert_eq!(
        blocked.outcomes[0].kind,
        ImportNativeSessionOutcomeKind::Failed
    );
    assert_eq!(
        blocked.outcomes[0].failure_code,
        Some(CommandFailureCode::NativeSessionExternalLockHeld)
    );

    // Enabling `import_as_copy` clones an independent native session without disturbing the external lock.
    let cloned = runtime
        .import_native_sessions(ImportNativeSessionsRequest {
            instance_id: "claude-mock".into(),
            items: vec![ImportNativeSessionItem {
                native_session_id: "ext-locked".into(),
                workspace_id: None,
                workspace_path: Some(workspace),
                import_as_copy: true,
            }],
        })
        .await
        .unwrap();
    assert_eq!(cloned.imported_count, 1);
    assert_eq!(cloned.failed_count, 0);
    let thread = cloned.outcomes[0].thread.as_ref().unwrap();
    assert_eq!(thread.native_session_id.as_deref(), Some("ext-locked-copy"));
}

#[tokio::test]
async fn import_clamps_full_access_enforces_200_turns_4mib_zero_disk_edits_and_direct_resume() {
    let temp = tempfile::tempdir().unwrap();
    let workspace = temp.path().join("repo");
    fs::create_dir_all(&workspace).unwrap();
    let sentinel_file = workspace.join("app.rs");
    let original_bytes = b"fn main() { println!(\"untouched\"); }\n";
    fs::write(&sentinel_file, original_bytes).unwrap();

    let adapter = Arc::new(MockImportAdapter::new("mock-bounds"));
    let make_turns = |count: usize| -> Vec<ImportedTurnRecord> {
        (1..=count)
            .map(|n| ImportedTurnRecord {
                prompt: format!("Prompt #{n}"),
                response: format!("Answer #{n}"),
                tool_summaries: vec![ImportedToolSummary {
                    tool_name: "read".into(),
                    title: format!("Read file {n}"),
                    summary: Some("ok".into()),
                }],
                native_turn_ref: Some(format!("ref-{n}")),
                started_at: Some(1_730_000_000_000 + n as i64 * 1000),
                completed_at: Some(1_730_000_000_500 + n as i64 * 1000),
            })
            .collect()
    };

    // Case A: Exact 200 turns + external FullAccess -> NOT truncated, permission clamped to Ask.
    adapter.histories.lock().unwrap().insert(
        "sess-200".into(),
        NativeSessionHistory {
            native_session_id: "sess-200".into(),
            title: Some("Exact 200 Turns".into()),
            workspace_path: Some(workspace.clone()),
            turns: make_turns(NATIVE_SESSION_IMPORT_MAX_TURNS),
            truncated: false,
            omitted_turns: 0,
            source_permission_mode: Some(PermissionMode::FullAccess),
        },
    );

    // Case B: 201 turns -> truncated to 200 most recent turns (turn #1 omitted, turn #201 retained).
    adapter.histories.lock().unwrap().insert(
        "sess-201".into(),
        NativeSessionHistory {
            native_session_id: "sess-201".into(),
            title: Some("Overflow 201 Turns".into()),
            workspace_path: Some(workspace.clone()),
            turns: make_turns(NATIVE_SESSION_IMPORT_MAX_TURNS + 1),
            truncated: false,
            omitted_turns: 0,
            source_permission_mode: None,
        },
    );

    // Case C: Exact 4 MiB across 4 turns (1 MiB each) -> NOT truncated.
    let one_mib = NATIVE_SESSION_IMPORT_MAX_BYTES / 4;
    let exact_4mib_turns: Vec<ImportedTurnRecord> = (0..4)
        .map(|i| ImportedTurnRecord {
            prompt: "p".repeat(one_mib / 2),
            response: "r".repeat(one_mib - one_mib / 2),
            tool_summaries: vec![],
            native_turn_ref: Some(format!("4m-{i}")),
            started_at: Some(1000 + i as i64),
            completed_at: Some(1500 + i as i64),
        })
        .collect();
    adapter.histories.lock().unwrap().insert(
        "sess-4mib".into(),
        NativeSessionHistory {
            native_session_id: "sess-4mib".into(),
            title: Some("Exact 4MiB".into()),
            workspace_path: Some(workspace.clone()),
            turns: exact_4mib_turns.clone(),
            truncated: false,
            omitted_turns: 0,
            source_permission_mode: None,
        },
    );

    // Case D: 4 MiB + 1 byte -> truncated (oldest 1 MiB turn dropped, 3 newest turns kept).
    let mut overflow_4mib_turns = exact_4mib_turns;
    overflow_4mib_turns[3].response.push('!');
    adapter.histories.lock().unwrap().insert(
        "sess-4mib-plus-1".into(),
        NativeSessionHistory {
            native_session_id: "sess-4mib-plus-1".into(),
            title: Some("4MiB Plus One Byte".into()),
            workspace_path: Some(workspace.clone()),
            turns: overflow_4mib_turns,
            truncated: false,
            omitted_turns: 0,
            source_permission_mode: None,
        },
    );

    let runtime = pamu_agent_runtime::RuntimeBuilder::new(
        temp.path().join("bounds.sqlite3"),
        [adapter.clone() as Arc<dyn ProviderAdapter>],
    )
    .build()
    .unwrap();

    let batch = runtime
        .import_native_sessions(ImportNativeSessionsRequest {
            instance_id: "mock-bounds".into(),
            items: vec![
                ImportNativeSessionItem {
                    native_session_id: "sess-200".into(),
                    workspace_id: None,
                    workspace_path: Some(workspace.clone()),
                    import_as_copy: false,
                },
                ImportNativeSessionItem {
                    native_session_id: "sess-201".into(),
                    workspace_id: None,
                    workspace_path: Some(workspace.clone()),
                    import_as_copy: false,
                },
                ImportNativeSessionItem {
                    native_session_id: "sess-4mib".into(),
                    workspace_id: None,
                    workspace_path: Some(workspace.clone()),
                    import_as_copy: false,
                },
                ImportNativeSessionItem {
                    native_session_id: "sess-4mib-plus-1".into(),
                    workspace_id: None,
                    workspace_path: Some(workspace.clone()),
                    import_as_copy: false,
                },
            ],
        })
        .await
        .unwrap();

    assert_eq!(batch.imported_count, 4);
    assert_eq!(batch.skipped_count, 0);
    assert_eq!(batch.failed_count, 0);

    // Verify Case A: 200 turns exact + FullAccess clamped to Ask.
    let out_200 = &batch.outcomes[0];
    assert_eq!(out_200.imported_turn_count, 200);
    assert!(!out_200.history_truncated);
    assert!(out_200.permission_clamped);
    let thread_200 = out_200.thread.as_ref().unwrap();
    assert_eq!(thread_200.permission_mode, PermissionMode::Ask);
    assert_ne!(thread_200.permission_mode, PermissionMode::FullAccess);

    // Verify Case B: 201 turns -> truncated to 200 newest turns; imported turns have zero checkpoints.
    let out_201 = &batch.outcomes[1];
    assert_eq!(out_201.imported_turn_count, 200);
    assert!(out_201.history_truncated);
    let thread_201 = out_201.thread.as_ref().unwrap();
    let snap_201 = runtime.snapshot(thread_201.id).await.unwrap();
    let newest_turn = snap_201.turns.last().unwrap();
    assert_eq!(newest_turn.kind, TurnKind::Imported);
    assert_eq!(newest_turn.prompt, "Prompt #201");
    assert!(newest_turn.checkpoint.is_none());

    // Verify Case C & D: exact 4 MiB not truncated, 4 MiB + 1 byte truncated to 3 turns.
    assert_eq!(batch.outcomes[2].imported_turn_count, 4);
    assert!(!batch.outcomes[2].history_truncated);
    assert_eq!(batch.outcomes[3].imported_turn_count, 3);
    assert!(batch.outcomes[3].history_truncated);

    // Verify ZERO files touched in the workspace directory.
    assert_eq!(fs::read(&sentinel_file).unwrap(), original_bytes);
    let dir_entries: Vec<_> = fs::read_dir(&workspace).unwrap().collect();
    assert_eq!(dir_entries.len(), 1);

    // Verify first follow-up turn resumes directly via `native_session` with ZERO handoff prefix!
    let turn_id = Uuid::new_v4();
    runtime
        .send(thread_200.id, turn_id, "Continue right here".into())
        .await
        .unwrap();
    wait_turn_terminal(&runtime, thread_200.id, turn_id).await;

    let dispatches = adapter.captured.lock().unwrap().clone();
    assert_eq!(dispatches.len(), 1);
    assert_eq!(dispatches[0].native_session_id.as_deref(), Some("sess-200"));
    assert_eq!(dispatches[0].prompt, "Continue right here");
    assert_eq!(dispatches[0].permission_mode, PermissionMode::Ask);
}
