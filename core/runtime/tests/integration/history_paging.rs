//! Integration tests for bounded history pagination, 2 MiB byte budgets,
//! target-turn anchor windows, and 512/513 live subscription lag snapshot recovery.

use crate::common;
use crate::common::ProviderCapabilitiesTestExt;

use std::{path::Path, sync::Arc, time::Duration};

use pamu_agent_runtime::{
    AgentRuntime, HISTORY_PAGE_MAX_BYTES, HISTORY_PAGE_MAX_TURNS, RuntimeError, RuntimeOptions,
    SUBSCRIPTION_BUFFER_CAPACITY, StreamingConfig, model::HistoryPageDirection,
};
use pamu_provider_api::{
    ProviderAdapter, ProviderAuthStatus, ProviderCapabilities, ProviderCommand,
    ProviderDescription, ProviderEvent, ProviderFuture, ProviderSession, ProviderStatus,
    SessionContext, ToolKind, TurnStatus,
};
use rusqlite::Connection;
use tokio::sync::{Notify, broadcast, mpsc};
use uuid::Uuid;

use common::{encoded_turn_bytes, new_thread, seed_completed_turns_in_db};

/// Fast deterministic adapter supporting burst streaming for 512/513 lag recovery tests.
struct PagingFixtureAdapter {
    gate: Arc<Notify>,
    ready: Arc<Notify>,
}

impl PagingFixtureAdapter {
    /// Creates a new paging fixture adapter with synchronization signals for mid-stream checks.
    fn new() -> (Self, Arc<Notify>, Arc<Notify>) {
        let gate = Arc::new(Notify::new());
        let ready = Arc::new(Notify::new());
        (
            Self {
                gate: gate.clone(),
                ready: ready.clone(),
            },
            ready,
            gate,
        )
    }
}

impl ProviderAdapter for PagingFixtureAdapter {
    /// Returns the static descriptor for the paging fixture provider.
    fn description(&self) -> ProviderDescription {
        ProviderDescription {
            id: "paging-fixture",
            name: "Paging Fixture",
            supports_server_url: false,
            capabilities: ProviderCapabilities::default().with_overrides(|caps| {
                caps.text_streaming = true;
                caps.interrupt = true;
                caps.approval = false;
                caps.question = false;
                caps.resume = true;
            }),
        }
    }

    /// Reports available so tests can create threads directly against this adapter.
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

    /// Connects a scripted session that emits > 512 distinct events on `"burst-lag"` and pauses for gate release.
    fn connect(
        &self,
        _context: SessionContext,
    ) -> ProviderFuture<Result<ProviderSession, pamu_provider_api::ProviderError>> {
        let gate = self.gate.clone();
        let ready = self.ready.clone();
        Box::pin(async move {
            let (commands, mut input) = mpsc::channel(16);
            let (output, events) = mpsc::channel(1024);
            tokio::spawn(async move {
                while let Some(command) = input.recv().await {
                    match command {
                        ProviderCommand::Start { turn_id, input } => {
                            let prompt = input.prompt;
                            let _ = output.send(ProviderEvent::TurnStarted { turn_id }).await;
                            if prompt == "burst-lag" {
                                // Emit > SUBSCRIPTION_BUFFER_CAPACITY discrete tool-call updates (no per-step SQLite fsync)
                                // so live subscribers deterministically exceed the 512-event broadcast buffer.
                                let _ = output
                                    .send(ProviderEvent::ToolCallStarted {
                                        turn_id,
                                        call_id: "lag-burst".into(),
                                        kind: ToolKind::Other,
                                        tool_name: "Burst".into(),
                                        title: "step-0".into(),
                                        command: None,
                                        input: None,
                                    })
                                    .await;
                                for index in 1..(SUBSCRIPTION_BUFFER_CAPACITY + 20) {
                                    let _ = output
                                        .send(ProviderEvent::ToolCallUpdated {
                                            turn_id,
                                            call_id: "lag-burst".into(),
                                            kind: None,
                                            title: Some(format!("step-{index}")),
                                            command: None,
                                            input: None,
                                            status: None,
                                        })
                                        .await;
                                }
                                let _ = output
                                    .send(ProviderEvent::TextDelta {
                                        turn_id,
                                        text: "live-tail-after-lag".into(),
                                    })
                                    .await;
                                ready.notify_one();
                                gate.notified().await;
                            }
                            let _ = output
                                .send(ProviderEvent::TurnFinished {
                                    turn_id,
                                    status: TurnStatus::Completed,
                                    error: None,
                                    failure: None,
                                })
                                .await;
                        }
                        ProviderCommand::Interrupt { .. }
                        | ProviderCommand::Respond { .. }
                        | ProviderCommand::Compact { .. }
                        | ProviderCommand::CancelSubagent { .. }
                        | ProviderCommand::Steer { .. } => {}
                        ProviderCommand::Shutdown => break,
                    }
                }
            });
            Ok(ProviderSession { commands, events })
        })
    }
}

/// Opens a runtime against `db_path` with a fresh `PagingFixtureAdapter`.
fn open_paging_runtime(db_path: &Path) -> AgentRuntime {
    let (adapter, _, _) = PagingFixtureAdapter::new();
    pamu_agent_runtime::RuntimeBuilder::new(db_path, [Arc::new(adapter) as _])
        .build()
        .unwrap()
}

/// Verifies normal (<200), exact cap (200), and over-cap (201 & 450) turn pagination and cursor validation.
#[tokio::test]
async fn paginates_normal_exact_cap_and_over_cap_turn_counts_without_gaps_or_dupes() {
    let dir = tempfile::tempdir().unwrap();
    let workspace = dir.path().join("repo");
    std::fs::create_dir_all(&workspace).unwrap();
    let db_path = dir.path().join("agent.sqlite3");
    let runtime = open_paging_runtime(&db_path);

    let thread_exact = new_thread(&runtime, &workspace, "paging-fixture").await;
    let thread_201 = new_thread(&runtime, &workspace, "paging-fixture").await;
    let thread_450 = new_thread(&runtime, &workspace, "paging-fixture").await;
    drop(runtime);

    let exact_ids =
        seed_completed_turns_in_db(&db_path, thread_exact, HISTORY_PAGE_MAX_TURNS, |i| {
            (format!("prompt-{i}"), format!("reply-{i}"))
        });
    let ids_201 =
        seed_completed_turns_in_db(&db_path, thread_201, HISTORY_PAGE_MAX_TURNS + 1, |i| {
            (format!("p201-{i}"), format!("r201-{i}"))
        });
    let ids_450 = seed_completed_turns_in_db(&db_path, thread_450, 450, |i| {
        (format!("p450-{i}"), format!("r450-{i}"))
    });
    let runtime = open_paging_runtime(&db_path);

    // 1. Exact 200-turn boundary fits in a single latest snapshot with no older cursor.
    let exact_snap = runtime.snapshot(thread_exact).await.unwrap();
    assert_eq!(exact_snap.turns.len(), HISTORY_PAGE_MAX_TURNS);
    assert_eq!(exact_snap.total_turn_count, HISTORY_PAGE_MAX_TURNS as u64);
    assert!(!exact_snap.has_more_history);
    assert!(exact_snap.older_cursor.is_none());
    assert_eq!(
        exact_snap.turns.iter().map(|t| t.id).collect::<Vec<_>>(),
        exact_ids
    );

    // 2. 201 turns triggers cursor paging with 200 turns in snapshot and 1 turn on the older page.
    let snap_201 = runtime.snapshot(thread_201).await.unwrap();
    assert_eq!(snap_201.turns.len(), HISTORY_PAGE_MAX_TURNS);
    assert_eq!(snap_201.total_turn_count, 201);
    assert!(snap_201.has_more_history);
    let cursor = snap_201
        .older_cursor
        .clone()
        .expect("expected older cursor");
    assert_eq!(snap_201.turns.first().unwrap().id, ids_201[1]);
    assert_eq!(snap_201.turns.last().unwrap().id, ids_201[200]);

    let older_201 = runtime
        .get_thread_history_page(thread_201, cursor, HistoryPageDirection::Older)
        .await
        .unwrap();
    assert_eq!(older_201.turns.len(), 1);
    assert_eq!(older_201.turns[0].id, ids_201[0]);
    assert!(!older_201.has_more_history);
    assert!(older_201.older_cursor.is_none());
    assert!(older_201.has_newer_history);
    assert!(older_201.newer_cursor.is_some());

    // 3. Invalid cursor is rejected with InvalidHistoryCursor.
    let err = runtime
        .get_thread_history_page(
            thread_201,
            "not-a-valid-cursor".into(),
            HistoryPageDirection::Older,
        )
        .await
        .unwrap_err();
    assert!(matches!(
        err,
        RuntimeError::Storage(pamu_agent_runtime::StorageError::InvalidHistoryCursor)
    ));

    // 4. 450 turns walks backwards across 3 pages and reconstructs the exact full ordered timeline.
    let snap_450 = runtime.snapshot(thread_450).await.unwrap();
    assert_eq!(snap_450.turns.len(), 200);
    assert_eq!(snap_450.total_turn_count, 450);

    let mut pages_newest_first = vec![snap_450.turns];
    let mut next_cursor = snap_450.older_cursor;
    while let Some(c) = next_cursor {
        let page = runtime
            .get_thread_history_page(thread_450, c, HistoryPageDirection::Older)
            .await
            .unwrap();
        assert!(!page.turns.is_empty());
        assert!(page.turns.len() <= HISTORY_PAGE_MAX_TURNS);
        pages_newest_first.push(page.turns);
        next_cursor = if page.has_more_history {
            page.older_cursor
        } else {
            assert!(page.older_cursor.is_none());
            None
        };
    }
    assert_eq!(pages_newest_first.len(), 3);
    pages_newest_first.reverse();
    let reconstructed: Vec<Uuid> = pages_newest_first
        .into_iter()
        .flatten()
        .map(|turn| turn.id)
        .collect();
    assert_eq!(reconstructed, ids_450);
}

/// Verifies the 2 MiB encoded byte budget splits multi-turn pages AND always admits >= 1 full oversized (>2 MiB) turn without deadlocking.
#[tokio::test]
async fn enforces_two_mib_byte_budget_and_admits_single_oversized_turn_without_deadlock() {
    let dir = tempfile::tempdir().unwrap();
    let workspace = dir.path().join("repo");
    std::fs::create_dir_all(&workspace).unwrap();
    let db_path = dir.path().join("agent.sqlite3");
    let runtime = open_paging_runtime(&db_path);

    let thread_multi = new_thread(&runtime, &workspace, "paging-fixture").await;
    let thread_huge = new_thread(&runtime, &workspace, "paging-fixture").await;
    drop(runtime);

    // 1. Multi-turn byte budget: 8 turns of ~450 KiB each (~3.6 MiB total) split across pages <= 2 MiB.
    let medium_block = "M".repeat(220 * 1024);
    let ids_multi = seed_completed_turns_in_db(&db_path, thread_multi, 8, |i| {
        (format!("med-{i}"), medium_block.clone())
    });

    // 2. Single oversized turn (> 2 MiB): latest turn is 2.4 MiB, preceded by 2 ordinary turns.
    let huge_payload = "H".repeat(1_250 * 1024); // Appears in both turn.response and assistant_text item => > 2.4 MiB JSON.
    let ids_huge = seed_completed_turns_in_db(&db_path, thread_huge, 3, |i| {
        if i == 2 {
            ("huge-turn".into(), huge_payload.clone())
        } else {
            (format!("small-{i}"), format!("ok-{i}"))
        }
    });
    let runtime = open_paging_runtime(&db_path);

    let snap_multi = runtime.snapshot(thread_multi).await.unwrap();
    assert!(snap_multi.turns.len() < 8);
    assert!(snap_multi.turns.len() >= 2);
    assert!(snap_multi.has_more_history);
    let page_bytes: usize = snap_multi.turns.iter().map(encoded_turn_bytes).sum();
    assert!(page_bytes <= HISTORY_PAGE_MAX_BYTES);

    let mut collected_rev = vec![snap_multi.turns];
    let mut cursor = snap_multi.older_cursor;
    while let Some(c) = cursor {
        let page = runtime
            .get_thread_history_page(thread_multi, c, HistoryPageDirection::Older)
            .await
            .unwrap();
        let bytes: usize = page.turns.iter().map(encoded_turn_bytes).sum();
        assert!(bytes <= HISTORY_PAGE_MAX_BYTES);
        collected_rev.push(page.turns);
        cursor = page.older_cursor;
    }
    collected_rev.reverse();
    let reconstructed_multi: Vec<Uuid> = collected_rev
        .into_iter()
        .flatten()
        .map(|turn| turn.id)
        .collect();
    assert_eq!(reconstructed_multi, ids_multi);

    // Verify single oversized turn (> 2 MiB) snapshot and older page.
    let snap_huge = runtime.snapshot(thread_huge).await.unwrap();
    assert_eq!(snap_huge.turns.len(), 1);
    assert_eq!(snap_huge.turns[0].id, ids_huge[2]);
    assert!(encoded_turn_bytes(&snap_huge.turns[0]) > HISTORY_PAGE_MAX_BYTES);
    assert!(snap_huge.has_more_history);
    let older_cursor = snap_huge
        .older_cursor
        .clone()
        .expect("oversized turn must still expose older_cursor");

    let older_page = runtime
        .get_thread_history_page(thread_huge, older_cursor, HistoryPageDirection::Older)
        .await
        .unwrap();
    assert_eq!(
        older_page.turns.iter().map(|t| t.id).collect::<Vec<_>>(),
        vec![ids_huge[0], ids_huge[1]]
    );
    assert!(!older_page.has_more_history);
    assert!(older_page.older_cursor.is_none());
}

/// Verifies target-turn anchor loading lands accurately across pages and supports both older and newer stepping.
#[tokio::test]
async fn anchors_around_target_turn_and_steps_both_older_and_newer_to_boundaries() {
    let dir = tempfile::tempdir().unwrap();
    let workspace = dir.path().join("repo");
    std::fs::create_dir_all(&workspace).unwrap();
    let db_path = dir.path().join("agent.sqlite3");
    let runtime = open_paging_runtime(&db_path);
    let thread_id = new_thread(&runtime, &workspace, "paging-fixture").await;
    drop(runtime);

    let all_ids = seed_completed_turns_in_db(&db_path, thread_id, 450, |i| {
        (format!("anchor-p-{i}"), format!("anchor-r-{i}"))
    });
    let runtime = open_paging_runtime(&db_path);

    // Anchor on turn index 150 (deep inside older history, with > 100 turns on both sides).
    let target_id = all_ids[150];
    let anchored = runtime
        .get_thread_history_around_turn(thread_id, target_id)
        .await
        .unwrap();
    assert_eq!(anchored.anchor_turn_id, Some(target_id));
    assert_eq!(anchored.total_turn_count, 450);
    assert_eq!(anchored.turns.len(), HISTORY_PAGE_MAX_TURNS);
    assert!(anchored.turns.iter().any(|turn| turn.id == target_id));
    assert!(anchored.has_more_history);
    assert!(anchored.has_newer_history);

    // Walk older from the anchor window down to turn 0.
    let mut prefix_pages = Vec::new();
    let mut older_cursor = anchored.older_cursor.clone();
    while let Some(c) = older_cursor {
        let page = runtime
            .get_thread_history_page(thread_id, c, HistoryPageDirection::Older)
            .await
            .unwrap();
        prefix_pages.push(page.turns);
        older_cursor = page.older_cursor;
    }
    prefix_pages.reverse();

    // Walk newer from the anchor window up to turn 449.
    let mut suffix_pages = Vec::new();
    let mut newer_cursor = anchored.newer_cursor.clone();
    while let Some(c) = newer_cursor {
        let page = runtime
            .get_thread_history_page(thread_id, c, HistoryPageDirection::Newer)
            .await
            .unwrap();
        suffix_pages.push(page.turns);
        newer_cursor = page.newer_cursor;
    }

    let mut reconstructed = Vec::with_capacity(450);
    for page in prefix_pages {
        reconstructed.extend(page.into_iter().map(|turn| turn.id));
    }
    reconstructed.extend(anchored.turns.into_iter().map(|turn| turn.id));
    for page in suffix_pages {
        reconstructed.extend(page.into_iter().map(|turn| turn.id));
    }
    assert_eq!(reconstructed, all_ids);

    // Unknown turn ID returns TurnNotFound.
    let missing = runtime
        .get_thread_history_around_turn(thread_id, Uuid::new_v4())
        .await
        .unwrap_err();
    assert!(matches!(
        missing,
        RuntimeError::Core(pamu_agent_runtime::RuntimeCoreError::TurnNotFound)
    ));
}

/// Verifies 512/513 live subscription buffer lag recovery returns a bounded latest snapshot with intact live turn and cursor continuity.
#[tokio::test]
async fn recovers_bounded_latest_snapshot_after_512_event_subscription_lag() {
    let dir = tempfile::tempdir().unwrap();
    let workspace = dir.path().join("repo");
    std::fs::create_dir_all(&workspace).unwrap();
    let db_path = dir.path().join("agent.sqlite3");
    let setup_rt = open_paging_runtime(&db_path);
    let thread_id = new_thread(&setup_rt, &workspace, "paging-fixture").await;
    drop(setup_rt);

    // Enable persistent WAL mode before opening the burst runtime so 530 commits avoid NTFS fsync stalls.
    let conn = Connection::open(&db_path).unwrap();
    conn.execute_batch("PRAGMA journal_mode = WAL;").unwrap();
    drop(conn);

    let historical_ids = seed_completed_turns_in_db(&db_path, thread_id, 205, |i| {
        (format!("hist-{i}"), format!("done-{i}"))
    });

    let (adapter, ready, gate) = PagingFixtureAdapter::new();
    let runtime = pamu_agent_runtime::RuntimeBuilder::new(&db_path, [Arc::new(adapter) as _])
        .runtime_options(RuntimeOptions {
            streaming: StreamingConfig {
                batch_interval: Duration::from_millis(1),
                checkpoint_interval: Duration::from_secs(60),
            },
            ..RuntimeOptions::default()
        })
        .build()
        .unwrap();

    // Subscribe BEFORE starting the burst turn and intentionally do not drain events to force >512 lag.
    let mut sub = runtime.subscribe(thread_id).await.unwrap();
    assert_eq!(sub.snapshot.turns.len(), HISTORY_PAGE_MAX_TURNS);
    assert_eq!(sub.snapshot.total_turn_count, 205);
    assert!(sub.snapshot.has_more_history);

    let live_turn_id = Uuid::new_v4();
    runtime
        .send(thread_id, live_turn_id, "burst-lag".into())
        .await
        .unwrap();
    tokio::time::timeout(Duration::from_secs(5), ready.notified())
        .await
        .expect("timed out waiting for burst-lag turn");

    // Wait until the runtime has processed the final burst text delta into the broadcast channel.
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            let snap = runtime.snapshot(thread_id).await.unwrap();
            if snap
                .turns
                .last()
                .is_some_and(|turn| turn.response == "live-tail-after-lag")
            {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("timed out waiting for runtime to process burst-lag events");

    // Attempting to receive on the lagged channel must observe RecvError::Lagged.
    let lag_result = sub.events.recv().await;
    assert!(matches!(
        lag_result,
        Err(broadcast::error::RecvError::Lagged(_))
    ));

    // Re-fetching snapshot after lag returns a bounded 200-turn latest page containing the live in-memory turn.
    let recovered = runtime.snapshot(thread_id).await.unwrap();
    assert_eq!(recovered.turns.len(), HISTORY_PAGE_MAX_TURNS);
    assert_eq!(recovered.total_turn_count, 206);
    assert!(recovered.has_more_history);
    assert!(recovered.seq > sub.snapshot.seq + SUBSCRIPTION_BUFFER_CAPACITY as i64);
    let last_turn = recovered.turns.last().unwrap();
    assert_eq!(last_turn.id, live_turn_id);
    assert_eq!(last_turn.response, "live-tail-after-lag");
    assert_eq!(last_turn.status, TurnStatus::Running);

    // Paging older from the recovered snapshot reaches the exact 6 earliest historical turns without gaps.
    let older = runtime
        .get_thread_history_page(
            thread_id,
            recovered.older_cursor.clone().unwrap(),
            HistoryPageDirection::Older,
        )
        .await
        .unwrap();
    assert_eq!(
        older.turns.iter().map(|t| t.id).collect::<Vec<_>>(),
        historical_ids[0..6]
    );
    assert!(!older.has_more_history);

    gate.notify_one();
    let _ = runtime.shutdown().await;
}
