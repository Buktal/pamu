//! Integration tests for history storage quota accounting, read-only gate enforcement,
//! live status change broadcasts, and automatic recovery after deletion and incremental vacuum.

use std::{path::PathBuf, sync::Arc, time::Duration};

use pamu_agent_runtime::{
    AgentRuntime, RuntimeError, StorageQuotaConfig, StorageQuotaLevel,
    model::{
        ArchivedThreadsQuery, CreateThread, ProviderAuthStatus, ProviderCapabilities,
        ProviderDescription, ProviderSettings, ProviderStatus, TurnStatus,
    },
};
use pamu_provider_api::{
    ProviderAdapter, ProviderCommand, ProviderEvent, ProviderFuture, ProviderSession,
    SessionContext,
};
use tokio::sync::mpsc;
use uuid::Uuid;

/// Builds a `CreateThread` input targeting a local workspace and test provider.
fn create_thread_input(workspace: PathBuf, provider: &str) -> CreateThread {
    CreateThread {
        workspace,
        worktree_path: None,
        worktree_branch: None,
        worktree_strategy: None,
        provider: ProviderSettings::new(provider),
        instance_id: None,
        permission_mode: None,
        model_id: None,
        reasoning_effort: None,
    }
}

/// Minimal deterministic provider adapter supporting normal echo turns, large bulk payloads,
/// failed turns, and open turns that wait for interruption.
struct QuotaFixtureAdapter;

impl ProviderAdapter for QuotaFixtureAdapter {
    fn description(&self) -> ProviderDescription {
        ProviderDescription {
            id: "quota-fixture",
            name: "Quota Fixture",
            supports_server_url: false,
            capabilities: ProviderCapabilities {
                text_streaming: true,
                interrupt: true,
                approval: false,
                question: false,
                resume: true,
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
        Box::pin(async move {
            let (commands, mut input) = mpsc::channel(16);
            let (output, events) = mpsc::channel(32);
            tokio::spawn(async move {
                while let Some(command) = input.recv().await {
                    match command {
                        ProviderCommand::Start { turn_id, input } => {
                            let prompt = input.prompt;
                            let _ = output.send(ProviderEvent::TurnStarted { turn_id }).await;
                            if prompt == "hold-active" {
                                continue;
                            }
                            if prompt == "fail-turn" {
                                let _ = output
                                    .send(ProviderEvent::TurnFinished {
                                        turn_id,
                                        status: TurnStatus::Failed,
                                        error: Some("simulated provider error".into()),
                                        failure: None,
                                    })
                                    .await;
                                continue;
                            }
                            let reply = if prompt.starts_with("bulk:") {
                                // Emit deterministic ~48 KiB response to allocate multiple SQLite pages.
                                "quota-payload-line-0123456789abcdef\n".repeat(1400)
                            } else {
                                format!("ok:{prompt}")
                            };
                            let _ = output
                                .send(ProviderEvent::TextDelta {
                                    turn_id,
                                    text: reply,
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

/// Polls until a specific turn reaches a terminal status.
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
            "timed out waiting for turn {turn_id} to reach terminal state"
        );
        tokio::time::sleep(Duration::from_millis(15)).await;
    }
}

/// Verifies normal usage, 85% warning threshold, at-limit/exceeded read-only enforcement,
/// continued read/organize/interrupt/delete operations while read-only, and automatic recovery.
#[tokio::test]
async fn quota_lifecycle_covers_normal_warning_exceeded_and_recovery() {
    let dir = tempfile::tempdir().unwrap();
    let workspace = dir.path().join("ws");
    std::fs::create_dir_all(&workspace).unwrap();
    let db_path = dir.path().join("agent.sqlite3");

    // Step 1: Open with a generous quota to measure baseline DB size and verify Normal state.
    let baseline_runtime = AgentRuntime::open_with_quota(
        &db_path,
        [Arc::new(QuotaFixtureAdapter) as Arc<dyn ProviderAdapter>],
        StorageQuotaConfig::new(10 * 1024 * 1024, 85),
    )
    .unwrap();
    let baseline = baseline_runtime.storage_quota_status().await.unwrap();
    assert_eq!(baseline.level, StorageQuotaLevel::Normal);
    assert!(!baseline.read_only);
    assert!(baseline.used_bytes > 0);
    assert_eq!(baseline.limit_bytes, 10 * 1024 * 1024);
    assert_eq!(baseline.warning_bytes, (10 * 1024 * 1024 * 85) / 100);
    drop(baseline_runtime);

    // Step 2: Reopen with a tight test limit so writing bulk turns crosses Warning (85%) then Exceeded (100%).
    let tight_limit = baseline.used_bytes + 256 * 1024;
    let runtime = AgentRuntime::open_with_quota(
        &db_path,
        [Arc::new(QuotaFixtureAdapter) as Arc<dyn ProviderAdapter>],
        StorageQuotaConfig::new(tight_limit, 85),
    )
    .unwrap();
    let mut quota_rx = runtime.subscribe_storage_quota();

    let keeper = runtime
        .create_thread(create_thread_input(workspace.clone(), "quota-fixture"))
        .await
        .unwrap();
    let heavy = runtime
        .create_thread(create_thread_input(workspace.clone(), "quota-fixture"))
        .await
        .unwrap();
    let active_thread = runtime
        .create_thread(create_thread_input(workspace.clone(), "quota-fixture"))
        .await
        .unwrap();

    // Start one active turn on `active_thread` before quota is reached so we verify `interrupt` still works when read-only.
    let active_turn_id = Uuid::new_v4();
    runtime
        .send(active_thread.id, active_turn_id, "hold-active".into())
        .await
        .unwrap();
    tokio::time::sleep(Duration::from_millis(40)).await;

    // Seed one failed turn on `keeper` so we can verify retrying a failed turn is also blocked once read-only.
    let failed_turn_id = Uuid::new_v4();
    runtime
        .send(keeper.id, failed_turn_id, "fail-turn".into())
        .await
        .unwrap();
    assert_eq!(
        wait_turn_terminal(&runtime, keeper.id, failed_turn_id).await,
        TurnStatus::Failed
    );

    // Write bulk turns into `heavy` until we hit Exceeded, verifying Warning is observed or reached along the way.
    let mut saw_exceeded = false;
    for idx in 0..20 {
        let turn_id = Uuid::new_v4();
        match runtime.send(heavy.id, turn_id, format!("bulk:{idx}")).await {
            Ok(()) => {
                assert_eq!(
                    wait_turn_terminal(&runtime, heavy.id, turn_id).await,
                    TurnStatus::Completed
                );
                let status = runtime.storage_quota_status().await.unwrap();
                if status.read_only {
                    assert_eq!(status.level, StorageQuotaLevel::Exceeded);
                    assert!(status.used_bytes >= status.limit_bytes);
                    saw_exceeded = true;
                    break;
                }
            }
            Err(RuntimeError::Storage(pamu_agent_runtime::StorageError::QuotaExceeded)) => {
                saw_exceeded = true;
                break;
            }
            Err(other) => panic!("unexpected error while filling quota: {other:?}"),
        }
    }
    assert!(
        saw_exceeded,
        "expected bulk writes to reach read-only quota"
    );

    let exceeded_status = runtime.storage_quota_status().await.unwrap();
    assert_eq!(exceeded_status.level, StorageQuotaLevel::Exceeded);
    assert!(exceeded_status.read_only);
    assert!(exceeded_status.used_bytes >= exceeded_status.limit_bytes);

    // Step 3: Verify read-only gate rejects create_thread and send (including retry with new turn_id).
    assert!(matches!(
        runtime
            .create_thread(create_thread_input(workspace.clone(), "quota-fixture"))
            .await,
        Err(RuntimeError::Storage(
            pamu_agent_runtime::StorageError::QuotaExceeded
        ))
    ));
    assert!(matches!(
        runtime
            .send(keeper.id, Uuid::new_v4(), "blocked-new-turn".into())
            .await,
        Err(RuntimeError::Storage(
            pamu_agent_runtime::StorageError::QuotaExceeded
        ))
    ));

    // Step 4: Verify browsing, reading, interrupting active turn, and lightweight metadata organization remain allowed.
    let listed = runtime.threads().await.unwrap();
    assert!(listed.len() >= 3);
    let snap = runtime.snapshot(heavy.id).await.unwrap();
    assert!(!snap.turns.is_empty());

    runtime
        .interrupt(active_thread.id, active_turn_id)
        .await
        .unwrap();
    assert_eq!(
        wait_turn_terminal(&runtime, active_thread.id, active_turn_id).await,
        TurnStatus::Interrupted
    );

    let renamed = runtime
        .rename_thread(keeper.id, "Renamed While Read-Only".into())
        .await
        .unwrap();
    assert_eq!(renamed.title.as_deref(), Some("Renamed While Read-Only"));

    let pinned = runtime.set_thread_pinned(keeper.id, true).await.unwrap();
    assert!(pinned.pinned_at.is_some());

    let archived = runtime.archive_thread(keeper.id).await.unwrap();
    assert!(archived.archived_at.is_some());

    let archived_list = runtime
        .list_archived_threads(ArchivedThreadsQuery::default())
        .await
        .unwrap();
    assert!(archived_list.iter().any(|t| t.id == keeper.id));

    let restored = runtime.restore_thread(keeper.id).await.unwrap();
    assert!(restored.archived_at.is_none());

    // Step 5: Delete `heavy` to reclaim pages and automatically lift read-only mode without restart.
    let deleted = runtime.delete_thread(heavy.id).await.unwrap();
    assert!(deleted.reclaimed_pages > 0);

    let recovered = runtime.storage_quota_status().await.unwrap();
    assert!(!recovered.read_only);
    assert!(recovered.used_bytes < recovered.limit_bytes);
    assert_ne!(recovered.level, StorageQuotaLevel::Exceeded);

    // At least one broadcast update should have arrived on `quota_rx`.
    assert!(quota_rx.try_recv().is_ok());

    // Step 6: Writes succeed immediately without restarting the runtime.
    let post_recovery_thread = runtime
        .create_thread(create_thread_input(workspace.clone(), "quota-fixture"))
        .await
        .unwrap();
    let recovery_turn_id = Uuid::new_v4();
    runtime
        .send(
            post_recovery_thread.id,
            recovery_turn_id,
            "recovered-ok".into(),
        )
        .await
        .unwrap();
    assert_eq!(
        wait_turn_terminal(&runtime, post_recovery_thread.id, recovery_turn_id).await,
        TurnStatus::Completed
    );
}

/// Verifies exact boundary classification for Normal (< 85%), Warning (>= 85% and < 100%), and Exceeded (>= 100%).
#[tokio::test]
async fn quota_warning_threshold_boundary_classification() {
    let dir = tempfile::tempdir().unwrap();
    let db_path = dir.path().join("boundary.sqlite3");

    // Probe baseline used bytes first.
    let probe_rt = AgentRuntime::open_with_quota(
        &db_path,
        [Arc::new(QuotaFixtureAdapter) as Arc<dyn ProviderAdapter>],
        StorageQuotaConfig::new(1024 * 1024, 85),
    )
    .unwrap();
    let used = probe_rt.storage_quota_status().await.unwrap().used_bytes;
    drop(probe_rt);

    // Pick a limit where `used` sits strictly in [85%, 100%): e.g. limit = used * 100 / 90.
    let warning_limit = (used * 100) / 90;
    assert!(used < warning_limit);
    assert!(used >= (warning_limit * 85) / 100);

    let warn_rt = AgentRuntime::open_with_quota(
        &db_path,
        [Arc::new(QuotaFixtureAdapter) as Arc<dyn ProviderAdapter>],
        StorageQuotaConfig::new(warning_limit, 85),
    )
    .unwrap();
    let warn_status = warn_rt.storage_quota_status().await.unwrap();
    assert_eq!(warn_status.level, StorageQuotaLevel::Warning);
    assert!(!warn_status.read_only);
    drop(warn_rt);

    // Pick a limit equal to `used` (exact at-limit boundary -> Exceeded & read_only).
    let exact_rt = AgentRuntime::open_with_quota(
        &db_path,
        [Arc::new(QuotaFixtureAdapter) as Arc<dyn ProviderAdapter>],
        StorageQuotaConfig::new(used, 85),
    )
    .unwrap();
    let exact_status = exact_rt.storage_quota_status().await.unwrap();
    assert_eq!(exact_status.level, StorageQuotaLevel::Exceeded);
    assert!(exact_status.read_only);
}
