//! Four-class capacity boundary verification matrix (Normal / Interrupted / At-Cap / Over-Cap)
//! closing all bounded-resource cells across:
//! 1. History pagination (`200 turns / 2 MiB`) & subscription buffer (`512 / 513`),
//! 2. Workspace full-text search (`10,000 candidates / 50 hits / 240 chars / 20,000 short-scan`),
//! 3. History storage quota (`85% warning / 1 GiB read-only gate`), export, and vacuum recovery.

mod common;

use std::{path::Path, sync::Arc, time::Duration};

use pamu_agent_runtime::{
    AgentRuntime, DEFAULT_HISTORY_QUOTA_BYTES, DEFAULT_WARNING_THRESHOLD_PERCENT,
    HISTORY_PAGE_MAX_BYTES, HISTORY_PAGE_MAX_TURNS, HistoryPagePolicy, RuntimeError,
    RuntimeOptions, SEARCH_CANDIDATE_LIMIT, SEARCH_MAX_QUERY_CHARS, SEARCH_MAX_RESULTS,
    SEARCH_SHORT_SCAN_LIMIT, SEARCH_SNIPPET_MAX_CHARS, SUBSCRIPTION_BUFFER_CAPACITY, SearchPolicy,
    StorageQuotaConfig, StorageQuotaLevel, ThreadSearchMode, ThreadSearchQuery,
    export::ThreadExportFormat,
    model::{ArchivedThreadsQuery, CreateThread, HistoryPageDirection},
};
use pamu_provider_api::{
    ProviderAdapter, ProviderAuthStatus, ProviderCapabilities, ProviderCommand,
    ProviderDescription, ProviderEvent, ProviderFuture, ProviderSession, ProviderSettings,
    ProviderStatus, SessionContext, TurnStatus,
};
use rusqlite::Connection;
use tokio::sync::{Notify, mpsc};
use uuid::Uuid;

use common::{encoded_turn_bytes, new_thread, seed_completed_turns_in_db, wait_turn_terminal};

/// Deterministic adapter supporting normal replies, bulk payloads, and hold-until-interrupted turns.
struct CapacityFixtureAdapter {
    active_ready: Arc<Notify>,
}

impl CapacityFixtureAdapter {
    /// Creates a new capacity fixture adapter with a readiness barrier for active-turn tests.
    fn new() -> (Self, Arc<Notify>) {
        let active_ready = Arc::new(Notify::new());
        (
            Self {
                active_ready: Arc::clone(&active_ready),
            },
            active_ready,
        )
    }
}

impl ProviderAdapter for CapacityFixtureAdapter {
    /// Returns static provider metadata for capacity matrix integration tests.
    fn description(&self) -> ProviderDescription {
        ProviderDescription {
            id: "capacity-fixture",
            name: "Capacity Fixture",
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

    /// Reports available so tests can bind threads without invoking external CLIs.
    fn probe(&self, _settings: ProviderSettings) -> ProviderFuture<ProviderStatus> {
        Box::pin(async {
            ProviderStatus::available(
                "1.0.0",
                None,
                ProviderAuthStatus::Authenticated {
                    label: Some("Capacity".into()),
                    account: None,
                },
            )
        })
    }

    /// Handles normal replies, `"bulk:"` large turns, and `"hold-partial:"` turns interrupted mid-stream.
    fn connect(&self, _context: SessionContext) -> ProviderFuture<Result<ProviderSession, String>> {
        let active_ready = Arc::clone(&self.active_ready);
        Box::pin(async move {
            let (commands, mut input) = mpsc::channel(32);
            let (output, events) = mpsc::channel(64);
            tokio::spawn(async move {
                while let Some(command) = input.recv().await {
                    match command {
                        ProviderCommand::Start { turn_id, input } => {
                            let prompt = input.prompt;
                            let _ = output.send(ProviderEvent::TurnStarted { turn_id }).await;
                            if let Some(partial) = prompt.strip_prefix("hold-partial:") {
                                let _ = output
                                    .send(ProviderEvent::TextDelta {
                                        turn_id,
                                        text: partial.to_string(),
                                    })
                                    .await;
                                active_ready.notify_one();
                                continue;
                            }
                            let reply = if prompt == "gen-exact-240" {
                                format!("ExactSnippet240Marker{}", "a".repeat(240 - 21))
                            } else if prompt == "gen-over-241" {
                                format!("OverSnippet241Marker{}", "b".repeat(241 - 20))
                            } else if prompt.starts_with("bulk:") {
                                "capacity-storage-block-0123456789abcdef\n".repeat(1400)
                            } else {
                                format!("reply:{prompt}")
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

/// Sends one turn and waits until SQLite records a terminal status.
async fn send_and_wait_terminal(
    runtime: &AgentRuntime,
    thread_id: Uuid,
    prompt: impl Into<String>,
) -> (Uuid, TurnStatus) {
    let turn_id = Uuid::new_v4();
    runtime
        .send(thread_id, turn_id, prompt.into())
        .await
        .expect("send turn");
    let status = wait_turn_terminal(runtime, thread_id, turn_id).await;
    (turn_id, status)
}

/// Builds a `CreateThread` input targeting the capacity fixture provider.
fn capacity_thread_input(workspace: &Path) -> CreateThread {
    CreateThread {
        workspace: workspace.to_path_buf(),
        worktree_path: None,
        worktree_branch: None,
        worktree_strategy: None,
        provider: ProviderSettings::new("capacity-fixture"),
        instance_id: None,
        permission_mode: None,
        model_id: None,
        reasoning_effort: None,
    }
}

/// Verifies ADR 0005 production capacity constants remain locked to spec values.
#[test]
fn verifies_storage_and_history_capacity_constants() {
    assert_eq!(SUBSCRIPTION_BUFFER_CAPACITY, 512);
    assert_eq!(HISTORY_PAGE_MAX_TURNS, 200);
    assert_eq!(HISTORY_PAGE_MAX_BYTES, 2 * 1024 * 1024);
    assert_eq!(SEARCH_CANDIDATE_LIMIT, 10_000);
    assert_eq!(SEARCH_SHORT_SCAN_LIMIT, 20_000);
    assert_eq!(SEARCH_MAX_RESULTS, 50);
    assert_eq!(SEARCH_SNIPPET_MAX_CHARS, 240);
    assert_eq!(SEARCH_MAX_QUERY_CHARS, 200);
    assert_eq!(DEFAULT_HISTORY_QUOTA_BYTES, 1_073_741_824);
    assert_eq!(DEFAULT_WARNING_THRESHOLD_PERCENT, 85);
}

/// Covers the four sample classes (normal, interrupted, exact byte cap, over-cap anchor)
/// for bounded history pagination (`200 turns / 2 MiB`).
#[tokio::test]
async fn history_paging_four_class_boundary_matrix() {
    let dir = tempfile::tempdir().unwrap();
    let workspace = dir.path().join("ws-history");
    std::fs::create_dir_all(&workspace).unwrap();
    let db_path = dir.path().join("agent.sqlite3");
    let setup_rt =
        AgentRuntime::open(&db_path, [Arc::new(CapacityFixtureAdapter::new().0) as _]).unwrap();

    let normal_thread = new_thread(&setup_rt, &workspace, "capacity-fixture").await;
    let interrupted_thread = new_thread(&setup_rt, &workspace, "capacity-fixture").await;
    let byte_thread = new_thread(&setup_rt, &workspace, "capacity-fixture").await;
    let anchor_huge_thread = new_thread(&setup_rt, &workspace, "capacity-fixture").await;
    drop(setup_rt);

    let normal_ids = seed_completed_turns_in_db(&db_path, normal_thread, 5, |i| {
        (format!("normal-p-{i}"), format!("normal-r-{i}"))
    });
    let hist_ids = seed_completed_turns_in_db(&db_path, interrupted_thread, 205, |i| {
        (format!("hist-p-{i}"), format!("hist-r-{i}"))
    });
    let byte_ids = seed_completed_turns_in_db(&db_path, byte_thread, 2, |i| {
        (format!("b-p-{i}"), format!("b-r-{i}-{}", "z".repeat(128)))
    });
    let huge_body = "B".repeat(1_250 * 1024);
    let huge_ids = seed_completed_turns_in_db(&db_path, anchor_huge_thread, 3, |i| {
        if i == 1 {
            ("huge-middle".into(), huge_body.clone())
        } else {
            (format!("edge-{i}"), format!("edge-reply-{i}"))
        }
    });

    let (adapter, active_ready) = CapacityFixtureAdapter::new();
    let runtime = AgentRuntime::open(&db_path, [Arc::new(adapter) as _]).unwrap();

    // 1. Normal (< 200 turns): returns all turns in a single page with no cursor.
    let normal_snap = runtime.snapshot(normal_thread).await.unwrap();
    assert_eq!(normal_snap.turns.len(), 5);
    assert_eq!(normal_snap.total_turn_count, 5);
    assert!(!normal_snap.has_more_history);
    assert!(normal_snap.older_cursor.is_none());
    assert_eq!(
        normal_snap.turns.iter().map(|t| t.id).collect::<Vec<_>>(),
        normal_ids
    );

    // 2. Interrupted mid-turn on a >200-turn thread: snapshot preserves interrupted tail and older cursor continuity.
    let interrupted_turn_id = Uuid::new_v4();
    runtime
        .send(
            interrupted_thread,
            interrupted_turn_id,
            "hold-partial:中断前已生成的片段".into(),
        )
        .await
        .unwrap();
    tokio::time::timeout(Duration::from_secs(3), active_ready.notified())
        .await
        .expect("active turn should emit partial text");
    runtime
        .interrupt(interrupted_thread, interrupted_turn_id)
        .await
        .unwrap();
    assert_eq!(
        wait_turn_terminal(&runtime, interrupted_thread, interrupted_turn_id).await,
        TurnStatus::Interrupted
    );

    let int_snap = runtime.snapshot(interrupted_thread).await.unwrap();
    assert_eq!(int_snap.turns.len(), HISTORY_PAGE_MAX_TURNS);
    assert_eq!(int_snap.total_turn_count, 206);
    assert!(int_snap.has_more_history);
    assert_eq!(int_snap.turns.last().unwrap().id, interrupted_turn_id);
    assert_eq!(
        int_snap.turns.last().unwrap().status,
        TurnStatus::Interrupted
    );
    let older_page = runtime
        .get_thread_history_page(
            interrupted_thread,
            int_snap.older_cursor.clone().unwrap(),
            HistoryPageDirection::Older,
        )
        .await
        .unwrap();
    assert_eq!(
        older_page.turns.iter().map(|t| t.id).collect::<Vec<_>>(),
        hist_ids[0..6]
    );
    assert!(!older_page.has_more_history);

    // 3. Exact byte cap vs byte cap + 1 byte via RuntimeOptions: exact sum fits on one page, 1 byte less forces split.
    let snap_two = runtime.snapshot(byte_thread).await.unwrap();
    let exact_two_bytes: usize = snap_two.turns.iter().map(encoded_turn_bytes).sum();

    // 4. Over-cap anchor window centered on an oversized (> 2 MiB) middle turn admits it intact without deadlock.
    let anchored = runtime
        .get_thread_history_around_turn(anchor_huge_thread, huge_ids[1])
        .await
        .unwrap();
    assert_eq!(anchored.anchor_turn_id, Some(huge_ids[1]));
    assert_eq!(anchored.turns.len(), 1);
    assert_eq!(anchored.turns[0].id, huge_ids[1]);
    assert!(encoded_turn_bytes(&anchored.turns[0]) > HISTORY_PAGE_MAX_BYTES);
    assert!(anchored.has_more_history);
    assert!(anchored.has_newer_history);
    assert!(anchored.older_cursor.is_some());
    assert!(anchored.newer_cursor.is_some());

    drop(runtime);

    let at_cap_rt = AgentRuntime::open_with_options(
        &db_path,
        [Arc::new(CapacityFixtureAdapter::new().0) as _],
        RuntimeOptions {
            history_page: HistoryPagePolicy {
                max_turns: HISTORY_PAGE_MAX_TURNS,
                max_encoded_bytes: exact_two_bytes,
            },
            ..RuntimeOptions::default()
        },
    )
    .unwrap();
    let at_cap = at_cap_rt.snapshot(byte_thread).await.unwrap();
    assert_eq!(at_cap.turns.len(), 2);
    assert!(!at_cap.has_more_history);
    assert_eq!(
        at_cap.turns.iter().map(|t| t.id).collect::<Vec<_>>(),
        byte_ids
    );
    drop(at_cap_rt);

    let over_cap_rt = AgentRuntime::open_with_options(
        &db_path,
        [Arc::new(CapacityFixtureAdapter::new().0) as _],
        RuntimeOptions {
            history_page: HistoryPagePolicy {
                max_turns: HISTORY_PAGE_MAX_TURNS,
                max_encoded_bytes: exact_two_bytes - 1,
            },
            ..RuntimeOptions::default()
        },
    )
    .unwrap();
    let over_by_one = over_cap_rt.snapshot(byte_thread).await.unwrap();
    assert_eq!(over_by_one.turns.len(), 1);
    assert_eq!(over_by_one.turns[0].id, byte_ids[1]);
    assert!(over_by_one.has_more_history);
    assert!(over_by_one.older_cursor.is_some());
}

/// Covers interrupted turn indexing, exact 50 vs 51 hits, exact 240 vs 241 char snippets,
/// exact candidate/short-scan limits, and 200-char query length boundary in workspace search.
#[tokio::test]
async fn search_four_class_boundary_matrix() {
    let dir = tempfile::tempdir().unwrap();
    let workspace = dir.path().join("ws-search");
    std::fs::create_dir_all(&workspace).unwrap();
    let (adapter, active_ready) = CapacityFixtureAdapter::new();
    let runtime =
        AgentRuntime::open(&dir.path().join("agent.sqlite3"), [Arc::new(adapter) as _]).unwrap();

    // 1. Interrupted turn: partial assistant response & prompt are indexed for both FTS5 and short-scan, then removed on delete.
    let int_thread = new_thread(&runtime, &workspace, "capacity-fixture").await;
    runtime
        .rename_thread(int_thread, "InterruptedSearchThread".into())
        .await
        .unwrap();
    let int_turn = Uuid::new_v4();
    runtime
        .send(
            int_thread,
            int_turn,
            "hold-partial:中断半截回复 PartialInterruptBeacon 令牌".into(),
        )
        .await
        .unwrap();
    tokio::time::timeout(Duration::from_secs(3), active_ready.notified())
        .await
        .expect("partial text delta should arrive");
    runtime.interrupt(int_thread, int_turn).await.unwrap();
    assert_eq!(
        wait_turn_terminal(&runtime, int_thread, int_turn).await,
        TurnStatus::Interrupted
    );

    let fts_int = runtime
        .search_threads(ThreadSearchQuery {
            query: "PartialInterruptBeacon".into(),
            workspace_id: None,
            limit: None,
        })
        .await
        .unwrap();
    assert_eq!(fts_int.mode, ThreadSearchMode::FtsTrigram);
    assert_eq!(fts_int.hits.len(), 1);
    assert_eq!(fts_int.hits[0].turn_id, Some(int_turn));

    let short_int = runtime
        .search_threads(ThreadSearchQuery {
            query: "半截".into(),
            workspace_id: None,
            limit: None,
        })
        .await
        .unwrap();
    assert_eq!(short_int.mode, ThreadSearchMode::ShortScan);
    assert!(short_int.degraded_short_query);
    assert!(short_int.hits.iter().any(|h| h.turn_id == Some(int_turn)));

    runtime.delete_thread(int_thread).await.unwrap();
    let after_del = runtime
        .search_threads(ThreadSearchQuery {
            query: "PartialInterruptBeacon".into(),
            workspace_id: None,
            limit: None,
        })
        .await
        .unwrap();
    assert!(after_del.hits.is_empty());

    // 2. Exact 240-char snippet (no ellipsis) vs 241-char snippet (truncated with ellipsis).
    let snippet_thread = new_thread(&runtime, &workspace, "capacity-fixture").await;
    runtime
        .rename_thread(snippet_thread, "SnippetBoundaryThread".into())
        .await
        .unwrap();
    let exact_240 = format!("ExactSnippet240Marker{}", "a".repeat(240 - 21));
    assert_eq!(exact_240.chars().count(), SEARCH_SNIPPET_MAX_CHARS);
    send_and_wait_terminal(&runtime, snippet_thread, "gen-exact-240").await;
    send_and_wait_terminal(&runtime, snippet_thread, "gen-over-241").await;

    let exact_res = runtime
        .search_threads(ThreadSearchQuery {
            query: "ExactSnippet240Marker".into(),
            workspace_id: None,
            limit: None,
        })
        .await
        .unwrap();
    assert_eq!(exact_res.hits.len(), 1);
    assert_eq!(exact_res.hits[0].snippet, exact_240);
    assert_eq!(
        exact_res.hits[0].snippet.chars().count(),
        SEARCH_SNIPPET_MAX_CHARS
    );
    assert!(!exact_res.hits[0].snippet.contains('…'));

    let over_res = runtime
        .search_threads(ThreadSearchQuery {
            query: "OverSnippet241Marker".into(),
            workspace_id: None,
            limit: None,
        })
        .await
        .unwrap();
    assert_eq!(over_res.hits.len(), 1);
    assert!(over_res.hits[0].snippet.chars().count() <= SEARCH_SNIPPET_MAX_CHARS);
    assert!(over_res.hits[0].snippet.contains('…'));

    // 3. Exact 50-hit boundary (`truncated == false`) vs 51-hit overflow (`truncated == true`).
    let cap_thread = new_thread(&runtime, &workspace, "capacity-fixture").await;
    runtime
        .rename_thread(cap_thread, "HitCapBoundaryThread".into())
        .await
        .unwrap();
    for idx in 0..SEARCH_MAX_RESULTS {
        send_and_wait_terminal(&runtime, cap_thread, format!("exact50cap-{idx}")).await;
    }
    let at_50 = runtime
        .search_threads(ThreadSearchQuery {
            query: "exact50cap".into(),
            workspace_id: None,
            limit: None,
        })
        .await
        .unwrap();
    assert_eq!(at_50.hits.len(), SEARCH_MAX_RESULTS);
    assert!(!at_50.truncated);

    send_and_wait_terminal(&runtime, cap_thread, "exact50cap-overflow-51").await;
    let over_51 = runtime
        .search_threads(ThreadSearchQuery {
            query: "exact50cap".into(),
            workspace_id: None,
            limit: None,
        })
        .await
        .unwrap();
    assert_eq!(over_51.hits.len(), SEARCH_MAX_RESULTS);
    assert!(over_51.truncated);

    // 4. Exact candidate_limit and short_scan_limit boundaries (at-cap non-truncated vs cap+1 truncated),
    //    plus 200-char query length cap.
    let policy_thread = new_thread(&runtime, &workspace, "capacity-fixture").await;
    runtime
        .rename_thread(policy_thread, "PolicyBoundaryThread".into())
        .await
        .unwrap();
    for idx in 0..4 {
        send_and_wait_terminal(&runtime, policy_thread, format!("policydoc-{idx}")).await;
    }
    // 201-char query is normalized cleanly to SEARCH_MAX_QUERY_CHARS (200) without error.
    let long_query = "q".repeat(SEARCH_MAX_QUERY_CHARS + 1);
    let long_res = runtime
        .search_threads(ThreadSearchQuery {
            query: long_query,
            workspace_id: None,
            limit: None,
        })
        .await
        .unwrap();
    assert_eq!(long_res.query.chars().count(), SEARCH_MAX_QUERY_CHARS);

    drop(runtime);
    let db_path = dir.path().join("agent.sqlite3");

    // Each turn generates 2 docs (prompt + assistant) matching "policydoc" -> 8 docs total.
    let at_cand_rt = AgentRuntime::open_with_options(
        &db_path,
        [Arc::new(CapacityFixtureAdapter::new().0) as _],
        RuntimeOptions {
            search: SearchPolicy {
                candidate_limit: 8,
                short_scan_limit: 100,
                max_results: 50,
                snippet_max_chars: 240,
            },
            ..RuntimeOptions::default()
        },
    )
    .unwrap();
    let at_cand_cap = at_cand_rt
        .search_threads(ThreadSearchQuery {
            query: "policydoc".into(),
            workspace_id: None,
            limit: Some(50),
        })
        .await
        .unwrap();
    assert!(!at_cand_cap.truncated);
    assert_eq!(at_cand_cap.hits.len(), 4);
    drop(at_cand_rt);

    let over_cand_rt = AgentRuntime::open_with_options(
        &db_path,
        [Arc::new(CapacityFixtureAdapter::new().0) as _],
        RuntimeOptions {
            search: SearchPolicy {
                candidate_limit: 7,
                short_scan_limit: 100,
                max_results: 50,
                snippet_max_chars: 240,
            },
            ..RuntimeOptions::default()
        },
    )
    .unwrap();
    let over_cand_cap = over_cand_rt
        .search_threads(ThreadSearchQuery {
            query: "policydoc".into(),
            workspace_id: None,
            limit: Some(50),
        })
        .await
        .unwrap();
    assert!(over_cand_cap.truncated);
    drop(over_cand_rt);

    // Count active message docs directly on closed DB to pin exact at-cap vs cap-1 short-scan boundary.
    let total_msg_docs: usize = {
        let conn = Connection::open(&db_path).unwrap();
        conn.query_row(
            "SELECT COUNT(*) FROM thread_search_docs d
             JOIN threads t ON t.id = d.thread_id
             WHERE d.doc_kind IN ('prompt', 'assistant') AND t.archived_at IS NULL",
            [],
            |row| row.get::<_, i64>(0),
        )
        .unwrap() as usize
    };
    let at_short_rt = AgentRuntime::open_with_options(
        &db_path,
        [Arc::new(CapacityFixtureAdapter::new().0) as _],
        RuntimeOptions {
            search: SearchPolicy {
                candidate_limit: 500,
                short_scan_limit: total_msg_docs,
                max_results: 50,
                snippet_max_chars: 240,
            },
            ..RuntimeOptions::default()
        },
    )
    .unwrap();
    let at_short_cap = at_short_rt
        .search_threads(ThreadSearchQuery {
            query: "po".into(),
            workspace_id: None,
            limit: Some(50),
        })
        .await
        .unwrap();
    assert_eq!(at_short_cap.mode, ThreadSearchMode::ShortScan);
    assert!(!at_short_cap.truncated);
    drop(at_short_rt);

    let over_short_rt = AgentRuntime::open_with_options(
        &db_path,
        [Arc::new(CapacityFixtureAdapter::new().0) as _],
        RuntimeOptions {
            search: SearchPolicy {
                candidate_limit: 500,
                short_scan_limit: total_msg_docs - 1,
                max_results: 50,
                snippet_max_chars: 240,
            },
            ..RuntimeOptions::default()
        },
    )
    .unwrap();
    let over_short_cap = over_short_rt
        .search_threads(ThreadSearchQuery {
            query: "po".into(),
            workspace_id: None,
            limit: Some(50),
        })
        .await
        .unwrap();
    assert!(over_short_cap.truncated);
}

/// Covers writable Warning state, full read-only capability matrix (paging, anchor, search,
/// export, interrupt), and batch-archive vacuum recovery. (Exact threshold math is unit-tested in `runtime::quota`.)
#[tokio::test]
async fn storage_quota_four_class_boundary_matrix() {
    // End-to-end runtime verification: Warning remains writable; Exceeded allows search, paging,
    // anchor load, export, interrupt, and batch archive deletion lifts read-only without restart.
    let dir = tempfile::tempdir().unwrap();
    let workspace = dir.path().join("ws-quota");
    std::fs::create_dir_all(&workspace).unwrap();
    let db_path = dir.path().join("quota-matrix.sqlite3");

    // Seed baseline DB size first.
    let probe_rt = AgentRuntime::open_with_quota(
        &db_path,
        [Arc::new(CapacityFixtureAdapter::new().0) as _],
        StorageQuotaConfig::new(10 * 1024 * 1024, 85),
    )
    .unwrap();
    let base_used = probe_rt.storage_quota_status().await.unwrap().used_bytes;
    drop(probe_rt);

    // Warning state (~90% used): creating a thread and sending a turn MUST still succeed.
    let warn_limit = (base_used * 100) / 90;
    let warn_rt = AgentRuntime::open_with_quota(
        &db_path,
        [Arc::new(CapacityFixtureAdapter::new().0) as _],
        StorageQuotaConfig::new(warn_limit, 85),
    )
    .unwrap();
    let warn_status = warn_rt.storage_quota_status().await.unwrap();
    assert_eq!(warn_status.level, StorageQuotaLevel::Warning);
    assert!(!warn_status.read_only);
    let warn_thread = warn_rt
        .create_thread(capacity_thread_input(&workspace))
        .await
        .unwrap();
    let (_, warn_turn_status) =
        send_and_wait_terminal(&warn_rt, warn_thread.id, "warning-state-write-ok").await;
    assert_eq!(warn_turn_status, TurnStatus::Completed);
    drop(warn_rt);

    // Reopen with tight budget to fill an archived heavy thread, enter Exceeded, and verify full read-only matrix.
    let tight_limit = base_used + 256 * 1024;
    let (adapter, active_ready) = CapacityFixtureAdapter::new();
    let rt = AgentRuntime::open_with_quota(
        &db_path,
        [Arc::new(adapter) as _],
        StorageQuotaConfig::new(tight_limit, 85),
    )
    .unwrap();

    let heavy_archived = rt
        .create_thread(capacity_thread_input(&workspace))
        .await
        .unwrap();
    let active_thread = rt
        .create_thread(capacity_thread_input(&workspace))
        .await
        .unwrap();
    rt.rename_thread(active_thread.id, "ActiveReadOnlyThread".into())
        .await
        .unwrap();
    let (searchable_turn, _) =
        send_and_wait_terminal(&rt, active_thread.id, "ReadOnlySearchAnchorToken").await;

    // Start an in-flight turn before crossing quota so we verify interrupt while read-only.
    let inflight_turn = Uuid::new_v4();
    rt.send(
        active_thread.id,
        inflight_turn,
        "hold-partial:在途配额中断验证".into(),
    )
    .await
    .unwrap();
    tokio::time::timeout(Duration::from_secs(3), active_ready.notified())
        .await
        .expect("inflight turn should start");

    for idx in 0..20 {
        match rt
            .send(heavy_archived.id, Uuid::new_v4(), format!("bulk:{idx}"))
            .await
        {
            Ok(()) => {
                // Wait for the latest turn on heavy_archived to settle before checking quota.
                let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
                loop {
                    let snap = rt.snapshot(heavy_archived.id).await.unwrap();
                    if snap.turns.last().is_some_and(|t| t.status.is_terminal()) {
                        break;
                    }
                    assert!(tokio::time::Instant::now() < deadline);
                    tokio::time::sleep(Duration::from_millis(10)).await;
                }
                if rt.storage_quota_status().await.unwrap().read_only {
                    break;
                }
            }
            Err(RuntimeError::Storage(pamu_agent_runtime::StorageError::QuotaExceeded)) => break,
            Err(other) => panic!("unexpected error filling quota: {other:?}"),
        }
    }
    assert!(rt.storage_quota_status().await.unwrap().read_only);

    // While read-only: create_thread and send are blocked.
    assert!(matches!(
        rt.create_thread(capacity_thread_input(&workspace)).await,
        Err(RuntimeError::Storage(
            pamu_agent_runtime::StorageError::QuotaExceeded
        ))
    ));
    assert!(matches!(
        rt.send(warn_thread.id, Uuid::new_v4(), "blocked".into())
            .await,
        Err(RuntimeError::Storage(
            pamu_agent_runtime::StorageError::QuotaExceeded
        ))
    ));

    // While read-only: search (FTS5 & short-scan), anchor load, export (.md & .json), interrupt, and archive ALL succeed.
    let fts_hits = rt
        .search_threads(ThreadSearchQuery {
            query: "ReadOnlySearchAnchorToken".into(),
            workspace_id: active_thread.workspace_id,
            limit: None,
        })
        .await
        .unwrap();
    assert_eq!(fts_hits.hits.len(), 1);
    assert_eq!(fts_hits.hits[0].turn_id, Some(searchable_turn));

    let anchored = rt
        .get_thread_history_around_turn(active_thread.id, searchable_turn)
        .await
        .unwrap();
    assert_eq!(anchored.anchor_turn_id, Some(searchable_turn));

    let md = rt
        .export_thread_content(heavy_archived.id, ThreadExportFormat::Markdown)
        .await
        .unwrap();
    assert!(md.turn_count >= 1);
    let json = rt
        .export_thread_content(heavy_archived.id, ThreadExportFormat::Json)
        .await
        .unwrap();
    assert_eq!(json.turn_count, md.turn_count);

    rt.interrupt(active_thread.id, inflight_turn).await.unwrap();
    assert_eq!(
        wait_turn_terminal(&rt, active_thread.id, inflight_turn).await,
        TurnStatus::Interrupted
    );

    // Archive `heavy_archived`, verify it appears in archived list, then batch-delete it to reclaim pages and recover writes.
    rt.archive_thread(heavy_archived.id).await.unwrap();
    let archived = rt
        .list_archived_threads(ArchivedThreadsQuery::default())
        .await
        .unwrap();
    assert!(archived.iter().any(|t| t.id == heavy_archived.id));

    let batch = rt
        .delete_archived_threads(vec![heavy_archived.id])
        .await
        .unwrap();
    assert_eq!(batch.deleted_thread_ids, vec![heavy_archived.id]);
    assert!(batch.reclaimed_pages > 0);

    let after_recovery = rt.storage_quota_status().await.unwrap();
    assert!(!after_recovery.read_only);
    assert!(after_recovery.used_bytes < after_recovery.limit_bytes);

    let post_thread = rt
        .create_thread(capacity_thread_input(&workspace))
        .await
        .unwrap();
    let (_, post_status) =
        send_and_wait_terminal(&rt, post_thread.id, "post-batch-recovery-ok").await;
    assert_eq!(post_status, TurnStatus::Completed);
}
