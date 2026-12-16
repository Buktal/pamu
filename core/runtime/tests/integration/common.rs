//! Shared test helpers for black-box `pamu-agent-runtime` integration tests under `core/runtime/tests/`.
//! Helpers exercise public runtime behavior and inspect owned fixture files, with one explicit
//! cold-database turn seeder for pagination/export setup before opening a runtime.

#![allow(dead_code)]

use std::{
    path::{Path, PathBuf},
    time::Duration,
};

use pamu_agent_runtime::{
    AgentRuntime, CHECKPOINT_BASELINE_TIMEOUT_MS, CHECKPOINT_GIT_OP_TIMEOUT_MS, ThreadSubscription,
    model::{CreateThread, ProviderSettings, ThreadChange, Turn, TurnItem, TurnStatus},
};
use rusqlite::{Connection, params};
use tokio::time::timeout;
use uuid::Uuid;

/// Allows the public baseline-capture budget and dispatch margin before provider entry.
pub const WRITE_TURN_START_TIMEOUT: Duration =
    Duration::from_millis(CHECKPOINT_BASELINE_TIMEOUT_MS + 1_000);

/// Allows post-turn capture and the next baseline before a queued writer enters its provider.
pub const WRITE_TURN_PROMOTION_TIMEOUT: Duration =
    Duration::from_millis(CHECKPOINT_GIT_OP_TIMEOUT_MS + CHECKPOINT_BASELINE_TIMEOUT_MS + 1_000);

/// Lists published snapshot fixture files in descending modification order.
pub fn database_snapshots(data_dir: &Path) -> Vec<PathBuf> {
    let mut snapshots: Vec<_> = std::fs::read_dir(data_dir.join("backups"))
        .unwrap()
        .map(|entry| entry.unwrap().path())
        .filter(|path| {
            path.extension()
                .is_some_and(|extension| extension == "sqlite3")
        })
        .collect();
    snapshots.sort_by(|left, right| {
        std::fs::metadata(right)
            .unwrap()
            .modified()
            .unwrap()
            .cmp(&std::fs::metadata(left).unwrap().modified().unwrap())
            .then_with(|| right.cmp(left))
    });
    snapshots
}

/// Creates a test thread bound to `workspace` and `provider` through `AgentRuntime::create_thread`.
pub async fn new_thread(runtime: &AgentRuntime, workspace: &Path, provider: &str) -> Uuid {
    runtime
        .create_thread(CreateThread {
            workspace: workspace.to_path_buf(),
            worktree_path: None,
            worktree_branch: None,
            worktree_strategy: None,
            provider: ProviderSettings::new(provider),
            instance_id: None,
            permission_mode: None,
            model_id: None,
            reasoning_effort: None,
        })
        .await
        .unwrap()
        .id
}

/// Waits until `subscription` yields a contiguous event matching `wanted` within `limit`.
pub async fn next_change(
    subscription: &mut ThreadSubscription,
    limit: Duration,
    wanted: impl Fn(&ThreadChange) -> bool,
) -> ThreadChange {
    timeout(limit, async {
        loop {
            let event = subscription.events.recv().await.unwrap();
            assert_eq!(event.seq, subscription.snapshot.seq + 1);
            subscription.snapshot.seq = event.seq;
            if wanted(&event.change) {
                return event.change;
            }
        }
    })
    .await
    .expect("Timed out waiting for runtime event")
}

/// Polls until `turn_id` reaches a terminal status in the latest thread snapshot.
pub async fn wait_turn_terminal(
    runtime: &AgentRuntime,
    thread_id: Uuid,
    turn_id: Uuid,
) -> TurnStatus {
    // Allow sufficient headroom for heavy post-turn checkpoint snapshots (e.g. 500+ files under parallel CI contention).
    let deadline = tokio::time::Instant::now() + Duration::from_secs(30);
    loop {
        let snap = runtime.snapshot(thread_id).await.unwrap();
        if let Some(turn) = snap.turns.iter().find(|turn| turn.id == turn_id)
            && turn.status.is_terminal()
        {
            return turn.status;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "timed out waiting for turn {turn_id} to reach terminal status"
        );
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
}

/// Returns the serialized UTF-8 JSON byte footprint of one turn for pagination boundary assertions.
pub fn encoded_turn_bytes(turn: &Turn) -> usize {
    serde_json::to_vec(turn)
        .map(|bytes| bytes.len())
        .unwrap_or(0)
}

/// Seeds `count` completed historical turns directly into a closed SQLite database file in one
/// transaction so 200–450 turn boundary tests run quickly without piercing `AgentRuntime` internals.
/// Callers must drop any open `AgentRuntime` holding `db_path` before invoking this helper.
pub fn seed_completed_turns_in_db(
    db_path: &Path,
    thread_id: Uuid,
    count: usize,
    payload_factory: impl Fn(usize) -> (String, String),
) -> Vec<Uuid> {
    let mut conn = Connection::open(db_path).unwrap();
    let mut seq: i64 = conn
        .query_row("SELECT seq FROM threads WHERE id = ?", [thread_id], |row| {
            row.get(0)
        })
        .unwrap();
    let base_ordinal: i64 = conn
        .query_row(
            "SELECT COALESCE(MAX(ordinal), 0) FROM turns WHERE thread_id = ?",
            [thread_id],
            |row| row.get(0),
        )
        .unwrap();
    let mut turn_ids = Vec::with_capacity(count);
    let tx = conn.transaction().unwrap();
    {
        let mut insert_turn = tx
            .prepare(
                "INSERT INTO turns (thread_id, id, ordinal, prompt, status, started_at, completed_at)
                 VALUES (?, ?, ?, ?, 'completed', ?, ?)",
            )
            .unwrap();
        let mut insert_item = tx
            .prepare(
                "INSERT INTO turn_items (thread_id, turn_id, item_id, ordinal, kind, status, payload_json, created_at, completed_at)
                 VALUES (?, ?, ?, 0, 'assistant_text', NULL, ?, ?, NULL)",
            )
            .unwrap();
        for index in 0..count {
            let turn_id = Uuid::new_v4();
            let ordinal = base_ordinal + 1 + (index as i64);
            let (prompt, response) = payload_factory(index);
            let started_at = 1_700_000_000_000_i64 + (index as i64) * 1000;
            let completed_at = started_at + 500;
            seq += 2;
            insert_turn
                .execute(params![
                    thread_id,
                    turn_id,
                    ordinal,
                    &prompt,
                    started_at,
                    completed_at
                ])
                .unwrap();
            let item_id = format!("text-{turn_id}-0");
            let item = TurnItem::AssistantText {
                id: item_id.clone(),
                text: response,
                created_at: started_at + 100,
            };
            let payload_json = serde_json::to_string(&item).unwrap();
            insert_item
                .execute(params![
                    thread_id,
                    turn_id,
                    item_id,
                    payload_json,
                    started_at + 100
                ])
                .unwrap();
            turn_ids.push(turn_id);
        }
        tx.execute(
            "UPDATE threads SET seq = MAX(seq, ?) WHERE id = ?",
            params![seq, thread_id],
        )
        .unwrap();
    }
    tx.commit().unwrap();
    turn_ids
}
