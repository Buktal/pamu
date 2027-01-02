//! Unit tests for 1.0 SQLite single-baseline schema (`user_version = 1`), PRAGMA configuration,
//! `STRICT` / `WITHOUT ROWID`, composer draft bounds/LRU, startup reconciliation, worktree lookups,
//! checkpoints, pull requests, and FTS5 triggers.

#![expect(
    clippy::too_many_lines,
    reason = "test suites and Tauri IPC builder assemble long declarative fixtures or registrations"
)]

impl super::Store {
    /// Reads the current SQLite `PRAGMA auto_vacuum` mode value for storage tests.
    fn auto_vacuum_mode(&self) -> Result<i64, crate::RuntimeError> {
        Ok(self
            .connection
            .pragma_query_value(None, "auto_vacuum", |row| row.get(0))?)
    }

    /// Queries the FTS5 index for matching thread IDs (storage test helper verifying backfill and cleanup).
    fn search_fts_thread_ids(&self, query: &str) -> Result<Vec<uuid::Uuid>, crate::RuntimeError> {
        let escaped = format!("\"{}\"", query.replace('"', "\"\""));
        let mut stmt = self.connection.prepare(
            "SELECT DISTINCT d.thread_id
             FROM thread_search_fts f
             JOIN thread_search_docs d ON d.id = f.rowid
             WHERE thread_search_fts MATCH ?",
        )?;
        Ok(stmt
            .query_map([escaped], |row| row.get(0))?
            .collect::<Result<_, _>>()?)
    }
}

/// Rejects asynchronous reads and writes after the disk store has released its handles.
#[tokio::test]
async fn closed_storage_handles_refuse_async_access() {
    let root = tempfile::tempdir().unwrap();
    let (handle, _) = super::handle::StoreHandle::open(&root.path().join("agent.sqlite3")).unwrap();
    handle.release_handles().await.unwrap();
    let read = handle.read(|_| Ok(())).await.unwrap_err();
    let write = handle.write(|_| Ok(())).await.unwrap_err();
    assert_eq!(read.code(), crate::CommandFailureCode::ShuttingDown);
    assert_eq!(write.code(), crate::CommandFailureCode::ShuttingDown);
}

/// Verifies `StoreHandle::enqueue_write` accepts jobs up to its bounded queue cap and fails fast
/// non-blockingly once saturated, while `shrink_memory` succeeds across pooled WAL readers.
#[tokio::test]
async fn writer_queue_enforces_bound_non_blockingly_and_shrinks_memory() {
    let root = tempfile::tempdir().unwrap();
    let (handle, _) = super::handle::StoreHandle::open_with_queue_capacity(
        &root.path().join("bounded.sqlite3"),
        2,
    )
    .unwrap();
    let (entered_tx, entered_rx) = std::sync::mpsc::channel();
    let (release_tx, release_rx) = std::sync::mpsc::channel();

    // Pin the writer thread on job 0 so subsequent enqueues fill the bounded queue deterministically.
    let pinned = handle.enqueue_write(move |_| {
        let _ = entered_tx.send(());
        let _ = release_rx.recv();
        Ok(())
    });
    entered_rx.recv().unwrap();

    let queued_1 = handle.enqueue_write(|_| Ok(()));
    let queued_2 = handle.enqueue_write(|_| Ok(()));
    let overflow = handle.enqueue_write(|_| Ok(()));

    let err = overflow
        .await
        .expect_err("3rd queued job must fail fast at capacity 2");
    assert_eq!(err.code(), crate::CommandFailureCode::IoError);

    let _ = release_tx.send(());
    pinned.await.unwrap();
    queued_1.await.unwrap();
    queued_2.await.unwrap();

    handle.shrink_memory().await.unwrap();
    handle.release_handles().await.unwrap();
}

/// Preserves consistent snapshot export from a running in-memory store.
#[tokio::test]
async fn running_memory_stores_export_valid_snapshots() {
    let root = tempfile::tempdir().unwrap();
    let target = root.path().join("snapshot.sqlite3");
    let exported = target.clone();
    let (handle, _) = super::handle::StoreHandle::open(std::path::Path::new(":memory:")).unwrap();
    assert!(
        handle
            .read(move |store| store.export_snapshot(&exported))
            .await
            .unwrap()
            > 0
    );
    validate_restore_snapshot(&target).unwrap();
}

/// Rejects snapshot export paths whose `..` traversal crosses a symlink/junction into the active data dir.
#[test]
fn export_snapshot_rejects_nonexistent_dotdot_symlink_into_data_dir() {
    let root = tempfile::tempdir().unwrap();
    let data_dir = root.path().join("data");
    let outside = root.path().join("outside");
    std::fs::create_dir_all(&data_dir).unwrap();
    std::fs::create_dir_all(&outside).unwrap();

    let db_path = data_dir.join("agent.sqlite3");
    let (store, _) = Store::open(&db_path).unwrap();

    let link = outside.join("link_to_data");
    #[cfg(windows)]
    {
        if std::os::windows::fs::symlink_dir(&data_dir, &link).is_err() {
            pamu_platform::process::create_windows_junction(&link, &data_dir)
                .expect("create junction for snapshot target test");
        }
    }
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(&data_dir, &link)
            .expect("create symlink for snapshot target test");
    }

    let sneaky_target = outside
        .join("nonexistent")
        .join("..")
        .join("link_to_data")
        .join("agent.sqlite3");
    let err = store.export_snapshot(&sneaky_target).unwrap_err();
    assert!(
        matches!(
            err,
            crate::RuntimeError::Storage(crate::StorageError::UnsafeSnapshotTarget)
        ),
        "expected UnsafeSnapshotTarget for symlink traversal into data dir, got {err:?}"
    );
}

use std::{
    collections::HashMap,
    path::{Path, PathBuf},
};

use pamu_provider_api::{
    ExecutionPlan, InteractionRequest, PermissionMode, PlanStep, PlanStepStatus,
    ProviderLaunchSpec, ToolCallStatus, ToolKind, TurnStatus,
};
use rusqlite::{Connection, OptionalExtension, params};
use uuid::Uuid;

use crate::RuntimeError;

use super::{
    drafts::{MAX_THREAD_DRAFT_BYTES, MAX_THREAD_DRAFTS},
    schema::read_schema_version,
    search::matching::ThreadSearchHit,
    workspaces::MAX_WORKSPACES,
    *,
};

/// SQLite `PRAGMA auto_vacuum` numeric value representing `INCREMENTAL` mode.
const SQLITE_AUTO_VACUUM_INCREMENTAL: i64 = 2;
use crate::{
    model::{Thread, ThreadSnapshot, Turn, TurnItem, TurnItemDetail},
    turn::terminal::{
        MAX_SNAPSHOT_PREVIEW_BYTES, MAX_STRUCTURED_ITEM_BYTES, MAX_TOOL_OUTPUT_BYTES,
    },
    workspace::{CanonicalWorkspace, canonicalize_local_workspace},
};

/// Test helper opening a default-policy snapshot directly through `Store::snapshot_page`.
fn snapshot_default(
    store: &Store,
    id: Uuid,
    requests: Vec<InteractionRequest>,
) -> Result<ThreadSnapshot, RuntimeError> {
    store.snapshot_page(id, requests, None, HistoryPagePolicy::default())
}

/// Builds a dummy `Thread` bound to the given workspace path and provider identifier.
fn sample_thread(workspace: PathBuf, provider: &str) -> Thread {
    Thread {
        id: Uuid::new_v4(),
        workspace_id: None,
        workspace,
        worktree_path: None,
        worktree_branch: None,
        execution_root_available: true,
        provider: ProviderLaunchSpec::new(provider),
        instance_id: provider.into(),
        instance_display_name: None,
        instance_accent_color: None,
        instance_deleted: false,
        title: None,
        is_title_locked: false,
        native_session_id: None,
        forked_from_thread_id: None,
        forked_from_turn_id: None,
        forked_from_turn_ordinal: None,
        side_chat_parent_thread_id: None,
        origin: crate::model::ThreadOrigin::Desktop,
        mcp_caller_label: None,
        mcp_parent_thread_id: None,
        import_source_provider_id: None,
        is_import_history_truncated: false,
        imported_at: None,
        context_usage: None,
        is_context_usage_pending: false,
        permission_mode: PermissionMode::ReadOnly,
        model_id: None,
        reasoning_effort: None,
        pinned_at: None,
        archived_at: None,
        tags: Vec::new(),
        created_at: 1000,
        updated_at: 1000,
    }
}

/// Verifies fresh databases initialize all 19 baseline tables (`STRICT` / `WITHOUT ROWID`),
/// configure WAL/busy_timeout/synchronous/foreign_keys/trusted_schema PRAGMAs, and set `user_version = 2`.
#[test]
fn baseline_v1_initializes_18_tables_strict_without_rowid_and_pragmas() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("agent.sqlite3");
    let (store, reconciled) = Store::open(&path).unwrap();
    assert!(reconciled.is_empty());
    assert_eq!(CURRENT_SCHEMA_VERSION, 2);
    assert_eq!(
        read_schema_version(&store.connection).unwrap(),
        CURRENT_SCHEMA_VERSION
    );
    assert_eq!(
        store.auto_vacuum_mode().unwrap(),
        SQLITE_AUTO_VACUUM_INCREMENTAL
    );
    let journal_mode: String = store
        .connection
        .pragma_query_value(None, "journal_mode", |row| row.get(0))
        .unwrap();
    assert_eq!(journal_mode.to_ascii_lowercase(), "wal");
    let busy_timeout: i64 = store
        .connection
        .pragma_query_value(None, "busy_timeout", |row| row.get(0))
        .unwrap();
    assert_eq!(busy_timeout, 5000);
    let synchronous: i64 = store
        .connection
        .pragma_query_value(None, "synchronous", |row| row.get(0))
        .unwrap();
    assert_eq!(synchronous, 1);
    let foreign_keys: i64 = store
        .connection
        .pragma_query_value(None, "foreign_keys", |row| row.get(0))
        .unwrap();
    assert_eq!(foreign_keys, 1);
    let trusted_schema: i64 = store
        .connection
        .pragma_query_value(None, "trusted_schema", |row| row.get(0))
        .unwrap();
    assert_eq!(trusted_schema, 0);
    let cache_size: i64 = store
        .connection
        .pragma_query_value(None, "cache_size", |row| row.get(0))
        .unwrap();
    assert_eq!(cache_size, -16384);
    let mmap_size: i64 = store
        .connection
        .pragma_query_value(None, "mmap_size", |row| row.get(0))
        .unwrap();
    assert_eq!(mmap_size, 0);
    let journal_size_limit: i64 = store
        .connection
        .pragma_query_value(None, "journal_size_limit", |row| row.get(0))
        .unwrap();
    assert_eq!(journal_size_limit, 67_108_864);

    let mut stmt = store
        .connection
        .prepare(
            "SELECT name FROM sqlite_master
             WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE 'thread_search_fts_%'
             ORDER BY name ASC",
        )
        .unwrap();
    let mut table_names: Vec<String> = stmt
        .query_map([], |row| row.get(0))
        .unwrap()
        .collect::<Result<_, _>>()
        .unwrap();
    let mut expected = vec![
        "scheduled_task_runs",
        "scheduled_tasks",
        "thread_context_handoffs",
        "thread_drafts",
        "thread_plans",
        "thread_pull_requests",
        "thread_queued_followups",
        "thread_search_docs",
        "thread_search_fts",
        "thread_session_cursors",
        "thread_tags",
        "threads",
        "turn_checkpoints",
        "turn_items",
        "turns",
        "usage_daily_rollups",
        "usage_records",
        "workspace_extension_overrides",
        "workspaces",
    ];
    expected.sort_unstable();
    table_names.sort_unstable();
    assert_eq!(table_names, expected);

    // STRICT enforces column storage classes on baseline tables.
    let strict_err = store
        .connection
        .execute(
            "INSERT INTO workspaces (id, path, identity_key, name, last_opened_at, created_at, updated_at)
             VALUES (X'0102030405060708090a0b0c0d0e0f10', '/tmp/s', '/tmp/s', 's', 'not-an-integer', 1, 1)",
            [],
        )
        .expect_err("STRICT table must reject text inside INTEGER column");
    assert!(matches!(strict_err, rusqlite::Error::SqliteFailure(_, _)));
}

/// Verifies opening an existing `user_version = 1` SQLite database upgrades cleanly to
/// `user_version = 2` with `thread_tags` while preserving all existing workspaces and threads.
#[test]
fn migrates_v1_database_to_v2_preserving_data_and_adding_thread_tags() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("legacy-v1.sqlite3");
    let thread_id = {
        let (mut store, _) = Store::open(&path).unwrap();
        let mut thread = sample_thread(PathBuf::from("/tmp/v1-ws"), "codex");
        thread.title = Some("Persisted v1 thread".into());
        let id = thread.id;
        store
            .insert_thread_with_workspace(None, &mut thread, 1000)
            .unwrap();
        // Downgrade the database on disk to simulate an existing v1 database without `thread_tags`.
        store
            .connection
            .execute_batch("DROP TABLE thread_tags; PRAGMA user_version = 1;")
            .unwrap();
        id
    };

    let (mut upgraded, _) = Store::open(&path).unwrap();
    assert_eq!(
        read_schema_version(&upgraded.connection).unwrap(),
        CURRENT_SCHEMA_VERSION
    );
    let loaded = upgraded.thread(thread_id).unwrap();
    assert_eq!(loaded.title.as_deref(), Some("Persisted v1 thread"));
    assert!(loaded.tags.is_empty());

    let (updated_ids, skipped_ids) = upgraded
        .update_thread_tags_batch(&[thread_id], &["bugfix".into()], &[], 2000)
        .unwrap();
    assert_eq!(updated_ids, vec![thread_id]);
    assert!(skipped_ids.is_empty());
    assert_eq!(upgraded.thread(thread_id).unwrap().tags, vec!["bugfix"]);
}

/// Verifies thread tags trim whitespace, deduplicate case-insensitively, enforce the 32-char limit,
/// persist across reloads, and cascade-delete when the owning thread is deleted.
#[test]
fn thread_tags_deduplicate_case_insensitively_and_cascade_on_thread_delete() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("tags.sqlite3");
    let (mut store, _) = Store::open(&path).unwrap();
    let mut thread = sample_thread(PathBuf::from("/tmp/tags-ws"), "codex");
    let thread_id = thread.id;
    store
        .insert_thread_with_workspace(None, &mut thread, 1000)
        .unwrap();

    let overlong = "a".repeat(33);
    let (updated, skipped) = store
        .update_thread_tags_batch(
            &[thread_id, Uuid::new_v4()],
            &[
                "  #Bugfix  ".into(),
                "bugfix".into(),
                "release".into(),
                "   ".into(),
                overlong,
            ],
            &[],
            2000,
        )
        .unwrap();
    assert_eq!(updated, vec![thread_id]);
    assert_eq!(skipped.len(), 1);
    assert_eq!(
        store.thread(thread_id).unwrap().tags,
        vec!["Bugfix", "release"]
    );
    assert_eq!(
        store.list_threads().unwrap()[0].tags,
        vec!["Bugfix", "release"]
    );

    // Case-insensitive removal works regardless of input casing.
    store
        .update_thread_tags_batch(&[thread_id], &[], &["BUGFIX".into()], 2100)
        .unwrap();
    assert_eq!(store.thread(thread_id).unwrap().tags, vec!["release"]);

    // Deleting the thread cascades its `thread_tags` rows.
    store.delete_threads_batch(&[thread_id]).unwrap();
    let remaining_tags: i64 = store
        .connection
        .query_row(
            "SELECT COUNT(*) FROM thread_tags WHERE thread_id = ?1",
            [thread_id],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(remaining_tags, 0);
}

/// Verifies `PRAGMA table_info` / SQLite `STRICT` + `WITHOUT ROWID` definitions and `thread_drafts`
/// 256 KiB UTF-8 truncation + 64-entry LRU eviction + workspace default presets round-trip.
#[test]
fn thread_drafts_bounds_lru_and_workspace_defaults_roundtrip() {
    let dir = tempfile::tempdir().unwrap();
    let (mut store, _) = Store::open(&dir.path().join("drafts.sqlite3")).unwrap();
    let ws = CanonicalWorkspace {
        path: PathBuf::from("/tmp/drafts-ws"),
        path_str: "/tmp/drafts-ws".into(),
        identity_key: "/tmp/drafts-ws".into(),
        name: "drafts-ws".into(),
    };
    let stored_ws = store.upsert_workspace(&ws, 100).unwrap();
    assert_eq!(stored_ws.default_instance_id, None);

    let updated_ws = store
        .update_workspace_defaults(
            stored_ws.id,
            Some("codex"),
            Some("gpt-5.4"),
            Some(PermissionMode::AutoEdit),
        )
        .unwrap();
    assert_eq!(updated_ws.default_instance_id.as_deref(), Some("codex"));
    assert_eq!(updated_ws.default_model_id.as_deref(), Some("gpt-5.4"));
    assert_eq!(
        updated_ws.default_permission_mode,
        Some(PermissionMode::AutoEdit)
    );
    // Re-opening workspace preserves configured defaults.
    let refreshed_ws = store.upsert_workspace(&ws, 200).unwrap();
    assert_eq!(refreshed_ws.default_instance_id.as_deref(), Some("codex"));
    assert_eq!(
        refreshed_ws.default_permission_mode,
        Some(PermissionMode::AutoEdit)
    );

    let mut thread_ids = Vec::with_capacity(MAX_THREAD_DRAFTS + 1);
    for idx in 0..=MAX_THREAD_DRAFTS {
        let mut thread = sample_thread(ws.path.clone(), "codex");
        store
            .insert_thread_with_workspace(Some(&ws), &mut thread, 300 + idx as i64)
            .unwrap();
        store
            .upsert_thread_draft(
                thread.id,
                &format!("draft-{idx}"),
                Some(r#"{"root":{}}"#),
                &[],
                &[],
                1000 + idx as i64,
            )
            .unwrap();
        thread_ids.push(thread.id);
    }

    // Oldest entry (`idx == 0`) was evicted while remaining 64 entries persist.
    assert_eq!(store.get_thread_draft(thread_ids[0]).unwrap(), None);
    assert!(store.get_thread_draft(thread_ids[1]).unwrap().is_some());
    assert!(
        store
            .get_thread_draft(thread_ids[MAX_THREAD_DRAFTS])
            .unwrap()
            .is_some()
    );

    // Oversized UTF-8 payload triggers safe char-boundary truncation and drops rich_prompt_json.
    let huge_text = "中".repeat(MAX_THREAD_DRAFT_BYTES / 3 + 50);
    assert!(huge_text.len() > MAX_THREAD_DRAFT_BYTES);
    let saved_huge = store
        .upsert_thread_draft(
            thread_ids[1],
            &huge_text,
            Some(r#"{"root":{"children":[]}}"#),
            &[],
            &[],
            9999,
        )
        .unwrap();
    assert!(saved_huge.is_truncated);
    assert!(saved_huge.prompt.len() <= MAX_THREAD_DRAFT_BYTES);
    assert_eq!(saved_huge.rich_prompt_json, None);
    let reloaded = store.get_thread_draft(thread_ids[1]).unwrap().unwrap();
    assert!(reloaded.is_truncated);
    assert_eq!(reloaded.prompt, saved_huge.prompt);
    assert!(store.delete_thread_draft(thread_ids[1]).unwrap());
    assert_eq!(store.get_thread_draft(thread_ids[1]).unwrap(), None);
}

/// Verifies `delete_thread` cascades cleanly to turns/items/drafts and `trg_thread_search_docs_ad`
/// removes indexed FTS5 postings without stale hits.
#[test]
fn delete_thread_cascades_and_fts_trigger_cleans_postings() {
    let dir = tempfile::tempdir().unwrap();
    let (mut store, _) = Store::open(&dir.path().join("fts-trigger.sqlite3")).unwrap();
    let ws = CanonicalWorkspace {
        path: PathBuf::from("/tmp/fts-ws"),
        path_str: "/tmp/fts-ws".into(),
        identity_key: "/tmp/fts-ws".into(),
        name: "fts-ws".into(),
    };
    let mut thread = sample_thread(ws.path.clone(), "claude");
    thread.title = Some("UniqueCascadeTitle98765".into());
    store
        .insert_thread_with_workspace(Some(&ws), &mut thread, 100)
        .unwrap();
    let turn_id = Uuid::new_v4();
    let turn = Turn {
        id: turn_id,
        kind: crate::session_ops::TurnKind::Standard,
        ordinal: 1,
        instance_id: Some("claude".into()),
        provider: Some("claude".into()),
        model_id: None,
        prompt: "SearchablePromptToken4321".into(),
        response: String::new(),
        status: TurnStatus::Running,
        permission_mode: PermissionMode::ReadOnly,
        attachments: Vec::new(),
        references: Vec::new(),
        skills: Vec::new(),
        error: None,
        items: Vec::new(),
        failure: None,
        checkpoint: None,
        started_at: 110,
        completed_at: None,
    };
    store.insert_turn(thread.id, &turn, 1, 110).unwrap();
    let items = vec![(
        0_i64,
        TurnItem::AssistantText {
            id: "txt-1".into(),
            text: "HydratedAssistantProse7777".into(),
            created_at: 120,
        },
    )];
    store
        .persist_turn_checkpoint(
            thread.id,
            &TurnFlushBatch {
                turn_id,
                status: TurnStatus::Completed,
                error: None,
                failure: None,
                completed_at: Some(125),
                items: &items,
                plan: None,
            },
            2,
            125,
        )
        .unwrap();
    store
        .upsert_thread_draft(thread.id, "unsent", None, &[], &[], 130)
        .unwrap();

    let snap = snapshot_default(&store, thread.id, Vec::new()).unwrap();
    assert_eq!(snap.turns[0].response, "HydratedAssistantProse7777");
    assert_eq!(
        store
            .search_fts_thread_ids("SearchablePromptToken4321")
            .unwrap(),
        vec![thread.id]
    );
    assert_eq!(
        store
            .search_fts_thread_ids("HydratedAssistantProse7777")
            .unwrap(),
        vec![thread.id]
    );

    store.delete_thread(thread.id).unwrap();
    assert!(
        store
            .search_fts_thread_ids("SearchablePromptToken4321")
            .unwrap()
            .is_empty()
    );
    assert!(
        store
            .search_fts_thread_ids("HydratedAssistantProse7777")
            .unwrap()
            .is_empty()
    );
    assert_eq!(store.get_thread_draft(thread.id).unwrap(), None);
}

/// Verifies snapshots project completed tool/reasoning items to `<= 4 KiB` previews while
/// `get_turn_item_detail` returns the full retained 64 KiB / 2 MiB payload and plans persist cleanly.
#[test]
fn projects_lightweight_snapshot_previews_and_loads_full_item_details_and_plan() {
    let dir = tempfile::tempdir().unwrap();
    let (mut store, _) = Store::open(&dir.path().join("agent.sqlite3")).unwrap();
    let ws = CanonicalWorkspace {
        path: PathBuf::from("/virtual/detail"),
        path_str: "/virtual/detail".into(),
        identity_key: "/virtual/detail".into(),
        name: "detail".into(),
    };
    let mut thread = sample_thread(ws.path.clone(), "codex");
    store
        .insert_thread_with_workspace(Some(&ws), &mut thread, 100)
        .unwrap();

    let turn_id = Uuid::new_v4();
    let turn = Turn {
        id: turn_id,
        kind: crate::session_ops::TurnKind::Standard,
        ordinal: 1,
        instance_id: Some("codex".into()),
        provider: Some("codex".into()),
        model_id: None,
        prompt: "run checks".into(),
        response: String::new(),
        status: TurnStatus::Running,
        permission_mode: PermissionMode::ReadOnly,
        attachments: Vec::new(),
        references: Vec::new(),
        skills: Vec::new(),
        error: None,
        items: Vec::new(),
        failure: None,
        checkpoint: None,
        started_at: 100,
        completed_at: None,
    };
    store.insert_turn(thread.id, &turn, 1, 100).unwrap();

    let full_reasoning = "r".repeat(MAX_STRUCTURED_ITEM_BYTES);
    let full_output = format!("\x1b[32m{}", "o".repeat(MAX_TOOL_OUTPUT_BYTES - 5));
    let full_input = "i".repeat(MAX_SNAPSHOT_PREVIEW_BYTES + 512);
    let (normalized_output, full_output_spans, _) =
        crate::turn::terminal::normalize_terminal_output(&full_output);
    let items = vec![
        (
            0_i64,
            TurnItem::Reasoning {
                id: "reason-1".into(),
                text: full_reasoning.clone(),
                truncated: true,
                has_more_detail: false,
                created_at: 101,
                completed_at: Some(102),
            },
        ),
        (
            1_i64,
            TurnItem::ToolCall {
                id: "tool-1".into(),
                call_id: "call-1".into(),
                tool_kind: ToolKind::Command,
                tool_name: "Bash".into(),
                title: "cargo test".into(),
                status: ToolCallStatus::Completed,
                command: Some("cargo test".into()),
                input: Some(full_input.clone()),
                input_truncated: false,
                output: Some(normalized_output.clone()),
                output_spans: full_output_spans.clone(),
                output_truncated: true,
                result: None,
                result_truncated: false,
                exit_code: Some(0),
                error: None,
                has_more_detail: false,
                started_at: 102,
                completed_at: Some(150),
            },
        ),
    ];
    let plan = ExecutionPlan {
        explanation: Some("Running verification".into()),
        steps: vec![
            PlanStep {
                id: "s1".into(),
                content: "Run cargo test".into(),
                status: PlanStepStatus::Completed,
            },
            PlanStep {
                id: "s2".into(),
                content: "Check lint".into(),
                status: PlanStepStatus::InProgress,
            },
        ],
        updated_at: 155,
    };

    store
        .persist_turn_checkpoint(
            thread.id,
            &TurnFlushBatch {
                turn_id,
                status: TurnStatus::Completed,
                error: None,
                failure: None,
                completed_at: Some(160),
                items: &items,
                plan: Some(&plan),
            },
            2,
            160,
        )
        .unwrap();

    let snapshot = snapshot_default(&store, thread.id, Vec::new()).unwrap();
    assert_eq!(snapshot.plan.as_ref(), Some(&plan));
    assert_eq!(snapshot.turns[0].items.len(), 2);

    match &snapshot.turns[0].items[0] {
        TurnItem::Reasoning {
            text,
            truncated,
            has_more_detail,
            ..
        } => {
            assert!(text.len() <= MAX_SNAPSHOT_PREVIEW_BYTES);
            assert!(*truncated);
            assert!(*has_more_detail);
        }
        other => panic!("expected reasoning item, got {other:?}"),
    }

    match &snapshot.turns[0].items[1] {
        TurnItem::ToolCall {
            input,
            output,
            output_spans,
            output_truncated,
            has_more_detail,
            ..
        } => {
            assert!(input.as_deref().unwrap().len() <= MAX_SNAPSHOT_PREVIEW_BYTES);
            let out_preview = output.as_deref().unwrap();
            assert!(out_preview.len() <= MAX_SNAPSHOT_PREVIEW_BYTES);
            assert!(!out_preview.contains('\x1b'));
            assert_eq!(
                output_spans.first().and_then(|s| s.fg.as_deref()),
                Some("var(--terminal-ansi-green)")
            );
            assert!(*output_truncated);
            assert!(*has_more_detail);
        }
        other => panic!("expected tool_call item, got {other:?}"),
    }

    let detail_reason = store
        .get_turn_item_detail(thread.id, turn_id, "reason-1")
        .unwrap()
        .unwrap();
    assert_eq!(
        detail_reason,
        TurnItemDetail::Reasoning {
            item_id: "reason-1".into(),
            text: full_reasoning,
            truncated: true,
        }
    );

    let detail_tool = store
        .get_turn_item_detail(thread.id, turn_id, "tool-1")
        .unwrap()
        .unwrap();
    assert_eq!(
        detail_tool,
        TurnItemDetail::ToolCall {
            item_id: "tool-1".into(),
            input: Some(full_input),
            input_truncated: false,
            output: Some(normalized_output),
            output_spans: full_output_spans,
            output_truncated: true,
            result: None,
            result_truncated: false,
            error: None,
        }
    );
}

/// Verifies databases from newer Pamu versions are rejected without modifying their contents.
#[test]
fn rejects_newer_database_version_without_modifying_file() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("agent.sqlite3");
    let future_version = CURRENT_SCHEMA_VERSION + 1;
    {
        let conn = Connection::open(&path).unwrap();
        conn.execute_batch("CREATE TABLE future_state (key TEXT PRIMARY KEY);")
            .unwrap();
        conn.pragma_update(None, "user_version", future_version)
            .unwrap();
    }

    let error = match Store::open(&path) {
        Ok(_) => panic!("expected newer database version to be rejected"),
        Err(error) => error,
    };
    assert_eq!(
        error.code(),
        crate::host_contracts::CommandFailureCode::UnsupportedDataVersion
    );
    assert!(matches!(
        error,
        RuntimeError::Storage(crate::error::StorageError::OpenFailed(ref failure))
            if failure.kind == StorageFailureKind::HigherSchemaVersion
                && failure.found_version == Some(future_version)
    ));

    let conn = Connection::open(&path).unwrap();
    assert_eq!(read_schema_version(&conn).unwrap(), future_version);
    let threads_table: Option<String> = conn
        .query_row(
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'threads'",
            [],
            |row| row.get(0),
        )
        .optional()
        .unwrap();
    assert_eq!(threads_table, None);
}

/// Verifies registering the same physical directory via different paths deduplicates and bumps recency.
#[test]
fn deduplicates_workspace_and_orders_by_recency() {
    let dir = tempfile::tempdir().unwrap();
    let repo_a = dir.path().join("Alpha");
    let repo_b = dir.path().join("Beta");
    std::fs::create_dir_all(repo_a.join("sub")).unwrap();
    std::fs::create_dir_all(&repo_b).unwrap();

    let (mut store, _) = Store::open(&dir.path().join("agent.sqlite3")).unwrap();
    let first = store
        .upsert_workspace(&canonicalize_local_workspace(&repo_a).unwrap(), 100)
        .unwrap();
    let second = store
        .upsert_workspace(&canonicalize_local_workspace(&repo_b).unwrap(), 200)
        .unwrap();
    let reopened = store
        .upsert_workspace(
            &canonicalize_local_workspace(&repo_a.join("sub").join("..")).unwrap(),
            300,
        )
        .unwrap();

    assert_eq!(first.id, reopened.id);
    let listed = store.list_workspaces().unwrap();
    assert_eq!(listed.len(), 2);
    assert_eq!(listed[0].id, first.id);
    assert_eq!(listed[1].id, second.id);
}

/// Verifies workspace order stays fixed across thread updates/re-opens and persists explicit reordering.
#[test]
fn preserves_fixed_workspace_order_across_thread_updates_and_reorders_atomically() {
    let dir = tempfile::tempdir().unwrap();
    let repo_a = dir.path().join("Alpha");
    let repo_b = dir.path().join("Beta");
    let repo_c = dir.path().join("Gamma");
    std::fs::create_dir_all(&repo_a).unwrap();
    std::fs::create_dir_all(&repo_b).unwrap();
    std::fs::create_dir_all(&repo_c).unwrap();

    let (mut store, _) = Store::open(&dir.path().join("agent.sqlite3")).unwrap();
    let can_a = canonicalize_local_workspace(&repo_a).unwrap();
    let can_b = canonicalize_local_workspace(&repo_b).unwrap();
    let can_c = canonicalize_local_workspace(&repo_c).unwrap();

    let ws_a = store.upsert_workspace(&can_a, 100).unwrap();
    let ws_b = store.upsert_workspace(&can_b, 200).unwrap();
    let ws_c = store.upsert_workspace(&can_c, 300).unwrap();

    // Initial order follows explicit addition order (0, 1, 2), not reverse recency.
    let initial: Vec<Uuid> = store
        .list_workspaces()
        .unwrap()
        .into_iter()
        .map(|ws| ws.id)
        .collect();
    assert_eq!(initial, vec![ws_a.id, ws_b.id, ws_c.id]);

    // Re-opening Beta and creating/updating a thread in Gamma must NOT move them to the top.
    store.upsert_workspace(&can_b, 400).unwrap();
    let mut thread_c = sample_thread(can_c.path.clone(), "codex");
    store
        .insert_thread_with_workspace(Some(&can_c), &mut thread_c, 500)
        .unwrap();
    let turn = Turn {
        id: Uuid::new_v4(),
        kind: crate::session_ops::TurnKind::Standard,
        ordinal: 1,
        instance_id: Some("codex".into()),
        provider: Some("codex".into()),
        model_id: None,
        prompt: "Update gamma".into(),
        response: String::new(),
        status: TurnStatus::Running,
        permission_mode: PermissionMode::ReadOnly,
        attachments: Vec::new(),
        references: Vec::new(),
        skills: Vec::new(),
        error: None,
        items: Vec::new(),
        failure: None,
        checkpoint: None,
        started_at: 600,
        completed_at: None,
    };
    store.insert_turn(thread_c.id, &turn, 1, 600).unwrap();

    let after_activity: Vec<Uuid> = store
        .list_workspaces()
        .unwrap()
        .into_iter()
        .map(|ws| ws.id)
        .collect();
    assert_eq!(after_activity, vec![ws_a.id, ws_b.id, ws_c.id]);

    // Explicit reorder persists, ignores duplicates/unknown IDs, and keeps omitted workspaces at the tail.
    let unknown_id = Uuid::new_v4();
    let reordered = store
        .reorder_workspaces(&[ws_c.id, unknown_id, ws_c.id, ws_a.id])
        .unwrap();
    let reordered_ids: Vec<Uuid> = reordered.iter().map(|ws| ws.id).collect();
    assert_eq!(reordered_ids, vec![ws_c.id, ws_a.id, ws_b.id]);
    assert_eq!(
        reordered.iter().map(|ws| ws.sort_order).collect::<Vec<_>>(),
        vec![0, 1, 2]
    );

    // Subsequent thread activity in Beta still keeps the user-configured [C, A, B] order.
    let mut thread_b = sample_thread(can_b.path.clone(), "claude");
    store
        .insert_thread_with_workspace(Some(&can_b), &mut thread_b, 700)
        .unwrap();
    let after_reorder_activity: Vec<Uuid> = store
        .list_workspaces()
        .unwrap()
        .into_iter()
        .map(|ws| ws.id)
        .collect();
    assert_eq!(after_reorder_activity, vec![ws_c.id, ws_a.id, ws_b.id]);

    // Removing the middle workspace preserves relative order and compacts sort_order to 0..n.
    store.remove_workspace(ws_a.id).unwrap();
    let after_remove = store.list_workspaces().unwrap();
    assert_eq!(
        after_remove.iter().map(|ws| ws.id).collect::<Vec<_>>(),
        vec![ws_c.id, ws_b.id]
    );
    assert_eq!(
        after_remove
            .iter()
            .map(|ws| ws.sort_order)
            .collect::<Vec<_>>(),
        vec![0, 1]
    );
}

/// Verifies relocating a workspace updates bound threads and merges cleanly when targeting an existing workspace.
#[test]
fn relocates_and_merges_workspaces_without_losing_threads() {
    let dir = tempfile::tempdir().unwrap();
    let old_dir = dir.path().join("OldRepo");
    let moved_dir = dir.path().join("MovedRepo");
    let existing_dir = dir.path().join("ExistingRepo");
    std::fs::create_dir_all(&old_dir).unwrap();
    std::fs::create_dir_all(&moved_dir).unwrap();
    std::fs::create_dir_all(&existing_dir).unwrap();

    let (mut store, _) = Store::open(&dir.path().join("agent.sqlite3")).unwrap();
    let old_canonical = canonicalize_local_workspace(&old_dir).unwrap();
    let mut thread_a = sample_thread(old_canonical.path.clone(), "codex");
    store
        .insert_thread_with_workspace(Some(&old_canonical), &mut thread_a, 100)
        .unwrap();
    store
        .bind_session_and_upsert_cursor(thread_a.id, "native-session-a", None, 100)
        .unwrap();
    let ws_a_id = thread_a.workspace_id.unwrap();

    let moved_canonical = canonicalize_local_workspace(&moved_dir).unwrap();
    let relocated = store
        .relocate_workspace(ws_a_id, &moved_canonical, 200)
        .unwrap();
    assert_eq!(relocated.id, ws_a_id);
    assert_eq!(relocated.path, moved_canonical.path);
    let loaded = store.thread(thread_a.id).unwrap();
    assert_eq!(loaded.workspace, moved_canonical.path);
    assert_eq!(
        loaded.native_session_id.as_deref(),
        Some("native-session-a")
    );

    let existing_canonical = canonicalize_local_workspace(&existing_dir).unwrap();
    let ws_existing = store.upsert_workspace(&existing_canonical, 250).unwrap();
    let merged = store
        .relocate_workspace(ws_a_id, &existing_canonical, 300)
        .unwrap();
    assert_eq!(merged.id, ws_existing.id);
    assert_eq!(store.list_workspaces().unwrap().len(), 1);
    let reloaded = store.thread(thread_a.id).unwrap();
    assert_eq!(reloaded.workspace_id, Some(ws_existing.id));
    assert_eq!(reloaded.workspace, existing_canonical.path);
}

/// Verifies `MAX_WORKSPACES` allows the exact cap, evicts empty oldest on overflow, and rejects when all have threads.
#[test]
fn enforces_max_workspaces_at_exact_cap_and_overflow() {
    let dir = tempfile::tempdir().unwrap();
    let (mut store, _) = Store::open(&dir.path().join("agent.sqlite3")).unwrap();

    let mut first_empty_id = None;
    for index in 0..MAX_WORKSPACES {
        let ws_path = PathBuf::from(format!("/virtual/ws-{index}"));
        let canonical = CanonicalWorkspace {
            path: ws_path.clone(),
            path_str: ws_path.to_string_lossy().into_owned(),
            identity_key: format!("/virtual/ws-{index}"),
            name: format!("ws-{index}"),
        };
        if index == 0 {
            let stored = store.upsert_workspace(&canonical, index as i64).unwrap();
            first_empty_id = Some(stored.id);
        } else {
            let mut thread = sample_thread(ws_path, "codex");
            store
                .insert_thread_with_workspace(Some(&canonical), &mut thread, index as i64)
                .unwrap();
        }
    }
    assert_eq!(store.list_workspaces().unwrap().len(), MAX_WORKSPACES);

    // Overflow #1: evicts the oldest workspace with zero threads (ws-0).
    let extra_one = CanonicalWorkspace {
        path: PathBuf::from("/virtual/ws-overflow-1"),
        path_str: "/virtual/ws-overflow-1".into(),
        identity_key: "/virtual/ws-overflow-1".into(),
        name: "ws-overflow-1".into(),
    };
    let mut extra_thread = sample_thread(extra_one.path.clone(), "claude");
    store
        .insert_thread_with_workspace(Some(&extra_one), &mut extra_thread, 999)
        .unwrap();
    let after_eviction = store.list_workspaces().unwrap();
    assert_eq!(after_eviction.len(), MAX_WORKSPACES);
    assert!(
        after_eviction
            .iter()
            .all(|ws| Some(ws.id) != first_empty_id)
    );

    // Overflow #2: all MAX_WORKSPACES now have threads, so another new workspace is rejected cleanly.
    let extra_two = CanonicalWorkspace {
        path: PathBuf::from("/virtual/ws-overflow-2"),
        path_str: "/virtual/ws-overflow-2".into(),
        identity_key: "/virtual/ws-overflow-2".into(),
        name: "ws-overflow-2".into(),
    };
    let error = store.upsert_workspace(&extra_two, 1000).unwrap_err();
    assert!(matches!(
        error,
        RuntimeError::Core(crate::error::RuntimeCoreError::WorkspaceLimitReached)
    ));
}

/// Verifies workspace remove preview counts and atomic cascade deletion preserving usage records and rollups.
#[test]
fn previews_and_cascade_removes_non_empty_workspace_preserving_usage() {
    let dir = tempfile::tempdir().unwrap();
    let ws_dir = dir.path().join("Removable");
    std::fs::create_dir_all(&ws_dir).unwrap();
    let canonical = canonicalize_local_workspace(&ws_dir).unwrap();

    let (mut store, _) = Store::open(&dir.path().join("agent.sqlite3")).unwrap();
    let empty_ws = store.upsert_workspace(&canonical, 100).unwrap();
    let empty_preview = store.preview_workspace_remove(empty_ws.id).unwrap();
    assert_eq!(empty_preview.active_thread_count, 0);
    assert_eq!(empty_preview.archived_thread_count, 0);
    assert_eq!(empty_preview.scheduled_task_count, 0);
    store.remove_workspace(empty_ws.id).unwrap();
    assert!(store.list_workspaces().unwrap().is_empty());

    let mut active = sample_thread(canonical.path.clone(), "codex");
    store
        .insert_thread_with_workspace(Some(&canonical), &mut active, 200)
        .unwrap();
    let ws_id = active.workspace_id.unwrap();

    let mut archived = sample_thread(canonical.path.clone(), "codex");
    store
        .insert_thread_with_workspace(Some(&canonical), &mut archived, 210)
        .unwrap();
    store.archive_thread(archived.id, 250, 1).unwrap();

    let mut side_chat = sample_thread(canonical.path.clone(), "codex");
    side_chat.side_chat_parent_thread_id = Some(active.id);
    store
        .insert_thread_with_workspace(Some(&canonical), &mut side_chat, 220)
        .unwrap();

    store
        .insert_scheduled_task(
            &crate::storage::InsertScheduledTaskRow {
                id: Uuid::new_v4(),
                workspace_id: ws_id,
                title: "Daily check".into(),
                prompt: "check".into(),
                rich_prompt_json: None,
                references: Vec::new(),
                enabled: false,
                lifecycle_status: crate::scheduled_tasks::ScheduledTaskLifecycleStatus::Paused,
                schedule: crate::scheduled_tasks::TaskSchedule::Interval {
                    every_ms: 60_000,
                    anchor_ms: 1_000,
                },
                destination_mode:
                    crate::scheduled_tasks::ScheduledTaskDestinationMode::FreshSession,
                bound_thread_id: Some(active.id),
                worktree_config: crate::scheduled_tasks::ScheduledTaskWorktreeConfig::WorkspaceRoot,
                provider: "codex".into(),
                instance_id: "codex-default".into(),
                model_id: None,
                reasoning_effort: None,
                permission_mode: pamu_provider_api::PermissionMode::ReadOnly,
                gate_command: None,
                next_run_at: None,
                now_ms: 300,
            },
            crate::scheduled_tasks::ScheduledTaskPolicy::default(),
        )
        .unwrap();

    let turn_id = Uuid::new_v4();
    store
        .connection
        .execute(
            "INSERT INTO usage_records (turn_id, thread_id, workspace_id, provider_id, started_at, completed_at)
             VALUES (?1, ?2, ?3, 'codex', 100, 200)",
            rusqlite::params![turn_id, active.id, ws_id],
        )
        .unwrap();
    store
        .connection
        .execute(
            "INSERT INTO usage_daily_rollups (local_date, workspace_id, provider_id, turn_count)
             VALUES ('2026-12-29', ?1, 'codex', 1)",
            [ws_id],
        )
        .unwrap();

    let preview = store.preview_workspace_remove(ws_id).unwrap();
    assert_eq!(preview.active_thread_count, 1);
    assert_eq!(preview.archived_thread_count, 1);
    assert_eq!(preview.scheduled_task_count, 1);

    let removed = store.remove_workspace(ws_id).unwrap();
    assert_eq!(removed.deleted_thread_ids.len(), 3);
    assert!(store.list_workspaces().unwrap().is_empty());
    assert!(store.list_threads().unwrap().is_empty());
    assert!(store.list_scheduled_tasks(None).unwrap().is_empty());
    assert!(
        ws_dir.is_dir(),
        "workspace disk directory must remain intact"
    );

    let (kept_thread_id, kept_ws_id): (Option<Uuid>, Option<Uuid>) = store
        .connection
        .query_row(
            "SELECT thread_id, workspace_id FROM usage_records WHERE turn_id = ?1",
            [turn_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .unwrap();
    assert_eq!(kept_thread_id, None);
    assert_eq!(kept_ws_id, None);

    let rollup_count: i64 = store
        .connection
        .query_row(
            "SELECT COUNT(*) FROM usage_daily_rollups WHERE workspace_id = ?1",
            [ws_id],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(rollup_count, 1);
}

/// Verifies unfinished `queued` and `running` turns are reconciled to `Interrupted` on restart
/// and preserve their interruption reason via `failure_json` without keeping `failure` populated.
#[test]
fn reconciles_unfinished_turns_and_preserves_interrupted_reason_on_startup() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("agent.sqlite3");
    let ws = CanonicalWorkspace {
        path: PathBuf::from("/tmp/reconcile-ws"),
        path_str: "/tmp/reconcile-ws".into(),
        identity_key: "/tmp/reconcile-ws".into(),
        name: "reconcile-ws".into(),
    };
    let thread_id;
    let completed_turn = Uuid::new_v4();
    let starting_turn = Uuid::new_v4();
    {
        let (mut store, _) = Store::open(&path).unwrap();
        let mut thread = sample_thread(ws.path.clone(), "claude");
        store
            .insert_thread_with_workspace(Some(&ws), &mut thread, 100)
            .unwrap();
        thread_id = thread.id;
        for (idx, (id, status, started_at, completed_at)) in [
            (completed_turn, TurnStatus::Completed, 110, Some(150)),
            (starting_turn, TurnStatus::Starting, 180, None),
        ]
        .into_iter()
        .enumerate()
        {
            let turn = Turn {
                id,
                kind: crate::session_ops::TurnKind::Standard,
                ordinal: (idx as u32) + 1,
                instance_id: Some("claude".into()),
                provider: Some("claude".into()),
                model_id: None,
                prompt: format!("turn-{idx}"),
                response: String::new(),
                status,
                permission_mode: PermissionMode::ReadOnly,
                attachments: Vec::new(),
                references: Vec::new(),
                skills: Vec::new(),
                error: None,
                items: Vec::new(),
                failure: None,
                checkpoint: None,
                started_at,
                completed_at,
            };
            store.insert_turn(thread_id, &turn, 1, started_at).unwrap();
        }
    }

    let (store, reconciled) = Store::open(&path).unwrap();
    assert_eq!(reconciled.len(), 1);
    assert_eq!(reconciled[0].thread_id, thread_id);
    assert_eq!(reconciled[0].turn_id, starting_turn);
    assert_eq!(reconciled[0].previous_status, TurnStatus::Starting);

    let snapshot = snapshot_default(&store, thread_id, Vec::new()).unwrap();
    assert_eq!(snapshot.turns.len(), 2);
    assert_eq!(snapshot.turns[1].status, TurnStatus::Interrupted);
    assert_eq!(
        snapshot.turns[1].error.as_deref(),
        Some(INTERRUPTED_UNSTARTED_BY_RESTART_REASON)
    );
    assert_eq!(snapshot.turns[1].failure, None);
}

/// Verifies `ACTIVE_TURN_STATUS_SQL_LIST` matches every non-terminal `TurnStatus` variant 1:1.
#[test]
fn active_turn_status_sql_list_matches_all_non_terminal_variants() {
    let all_variants = [
        TurnStatus::Starting,
        TurnStatus::Running,
        TurnStatus::Stopping,
        TurnStatus::Completed,
        TurnStatus::Interrupted,
        TurnStatus::Failed,
    ];

    // Exhaustive match guarantees adding a new `TurnStatus` variant requires auditing this test.
    for status in all_variants {
        let expected_non_terminal = match status {
            TurnStatus::Starting | TurnStatus::Running | TurnStatus::Stopping => true,
            TurnStatus::Completed | TurnStatus::Interrupted | TurnStatus::Failed => false,
        };
        assert_eq!(!status.is_terminal(), expected_non_terminal);
    }

    let expected_list = format!(
        "({})",
        all_variants
            .into_iter()
            .filter(|status| !status.is_terminal())
            .map(|status| format!("'{}'", status.as_str()))
            .collect::<Vec<_>>()
            .join(", ")
    );
    assert_eq!(
        super::schema::reconcile::ACTIVE_TURN_STATUS_SQL_LIST,
        expected_list
    );
}

/// Builds a minimal `ThreadSearchHit` for testing hit deduplication and sorting order.
fn sample_search_hit(
    thread_id: Uuid,
    turn_id: Option<Uuid>,
    kind: ThreadSearchMatchKind,
    matched_at: i64,
    thread_updated_at: i64,
    snippet: &str,
) -> ThreadSearchHit {
    ThreadSearchHit {
        thread_id,
        workspace_id: None,
        workspace_name: None,
        workspace_path: "/tmp/ws".into(),
        thread_title: Some("Title".into()),
        turn_id,
        kind,
        snippet: snippet.into(),
        matched_at,
        thread_updated_at,
    }
}

/// Verifies search query trimming, empty inputs, and strict `SEARCH_MAX_QUERY_CHARS` Unicode truncation.
#[test]
fn search_query_normalizes_and_caps_on_char_boundaries() {
    use super::search::matching::normalize_search_query;

    assert_eq!(normalize_search_query(""), "");
    assert_eq!(normalize_search_query("   \t\n  "), "");
    assert_eq!(normalize_search_query("  hello world  "), "hello world");

    let exact = "中".repeat(SEARCH_MAX_QUERY_CHARS);
    assert_eq!(
        normalize_search_query(&exact).chars().count(),
        SEARCH_MAX_QUERY_CHARS
    );

    let over = format!("  {}  ", "测".repeat(SEARCH_MAX_QUERY_CHARS + 35));
    let normalized = normalize_search_query(&over);
    assert_eq!(normalized.chars().count(), SEARCH_MAX_QUERY_CHARS);
    assert!(normalized.chars().all(|ch| ch == '测'));
}

/// Verifies FTS5 literal quoting escapes embedded quotes/operators and handles mixed/CJK token lengths.
#[test]
fn search_query_quotes_and_builds_safe_fts5_match_expressions() {
    use super::search::matching::{build_fts5_match_expr, quote_fts5_literal};

    assert_eq!(quote_fts5_literal("plain"), "\"plain\"");
    assert_eq!(
        quote_fts5_literal(r#"foo "bar" OR NOT * (baz)"#),
        r#""foo ""bar"" OR NOT * (baz)""#
    );

    // Multi-word >= 3 char tokens become space-separated quoted FTS5 literals.
    assert_eq!(
        build_fts5_match_expr("rust sqlite \"fts5\""),
        r#""rust" "sqlite" """fts5""""#
    );
    // Mixed short and >= 3 char tokens keep only >= 3 char trigram tokens for FTS5.
    assert_eq!(build_fts5_match_expr("a to sqlite"), "\"sqlite\"");
    // All-short multi-word fallback quotes the entire normalized string.
    assert_eq!(build_fts5_match_expr("ab cd"), "\"ab cd\"");
    // CJK tokens count Unicode scalar characters (3 CJK chars qualify for trigram FTS5).
    assert_eq!(
        build_fts5_match_expr("数据库 索引器"),
        "\"数据库\" \"索引器\""
    );
}

/// Verifies whitespace collapsing and Unicode case-insensitive offset mapping (including multi-char case folding).
#[test]
fn search_query_finds_case_insensitive_offsets_for_ascii_cjk_and_unicode_folding() {
    use super::search::matching::{collapse_whitespace, find_case_insensitive_offset};

    assert_eq!(collapse_whitespace("  a\t\nb   c \r\n "), "a b c");
    assert_eq!(collapse_whitespace(" \t\r\n "), "");

    let ascii: Vec<char> = "Hello Rust World".chars().collect();
    assert_eq!(find_case_insensitive_offset(&ascii, "rust"), Some(6));
    assert_eq!(find_case_insensitive_offset(&ascii, "RUST"), Some(6));
    assert_eq!(find_case_insensitive_offset(&ascii, ""), None);
    assert_eq!(find_case_insensitive_offset(&ascii, "missing"), None);
    assert_eq!(
        find_case_insensitive_offset(&ascii, "Hello Rust World Extended"),
        None
    );

    // Turkish dotted capital 'İ' (U+0130) lowercases to two chars ('i' + U+0307); offset must map back to original index.
    let turkish: Vec<char> = "AİBxyz".chars().collect();
    assert_eq!(find_case_insensitive_offset(&turkish, "xyz"), Some(3));

    let cjk: Vec<char> = "前缀关键词后缀".chars().collect();
    assert_eq!(find_case_insensitive_offset(&cjk, "关键词"), Some(2));
}

/// Verifies snippet matching, multi-token non-adjacent fallback, word-boundary nudging, and CJK UTF-8 bounds.
#[test]
fn search_query_builds_bounded_snippets_for_exact_multitoken_and_cjk_matches() {
    use super::search::matching::match_and_build_snippet;

    // Edge cases: zero budget, empty text, empty query, non-matching text.
    assert_eq!(
        match_and_build_snippet("hello", "hello", &["hello"], 0),
        None
    );
    assert_eq!(match_and_build_snippet("   \n\t ", "a", &["a"], 40), None);
    assert_eq!(match_and_build_snippet("hello", "", &[], 40), None);
    assert_eq!(
        match_and_build_snippet("alpha beta", "gamma", &["gamma"], 40),
        None
    );

    // Short text within budget returns collapsed text with no ellipses.
    assert_eq!(
        match_and_build_snippet("  Alpha\n\tBeta  ", "beta", &["beta"], 40),
        Some("Alpha Beta".into())
    );

    // Multi-token non-adjacent match succeeds iff every token matches case-insensitively.
    assert_eq!(
        match_and_build_snippet("One two three four", "one four", &["one", "four"], 40),
        Some("One two three four".into())
    );
    assert_eq!(
        match_and_build_snippet("One two three", "one four", &["one", "four"], 40),
        None
    );

    // Long ASCII text nudges start to a word boundary and caps strictly at `max_chars` including ellipses.
    let long_ascii = format!("{} needle_term {}", "word ".repeat(30), "tail ".repeat(30));
    let snippet =
        match_and_build_snippet(&long_ascii, "needle_term", &["needle_term"], 48).unwrap();
    assert!(
        snippet.starts_with('…'),
        "expected leading ellipsis: {snippet}"
    );
    assert!(
        snippet.ends_with('…'),
        "expected trailing ellipsis: {snippet}"
    );
    assert!(snippet.contains("needle_term"), "missing match: {snippet}");
    assert!(snippet.chars().count() <= 48);

    // Long CJK text truncates safely on Unicode char boundaries at start, middle, and end.
    let cjk_prefix = "甲".repeat(80);
    let cjk_suffix = "乙".repeat(80);
    let long_cjk = format!("{cjk_prefix}核心检索词{cjk_suffix}");
    let mid_snip = match_and_build_snippet(&long_cjk, "核心检索词", &["核心检索词"], 32).unwrap();
    assert!(mid_snip.starts_with('…'));
    assert!(mid_snip.ends_with('…'));
    assert!(mid_snip.contains("核心检索词"));
    assert_eq!(mid_snip.chars().count(), 32);

    let start_cjk = format!("核心检索词{}", "丙".repeat(80));
    let start_snip =
        match_and_build_snippet(&start_cjk, "核心检索词", &["核心检索词"], 20).unwrap();
    assert!(!start_snip.starts_with('…'));
    assert!(start_snip.ends_with('…'));
    assert!(start_snip.starts_with("核心检索词"));
    assert_eq!(start_snip.chars().count(), 20);

    let end_cjk = format!("{}核心检索词", "丁".repeat(80));
    let end_snip = match_and_build_snippet(&end_cjk, "核心检索词", &["核心检索词"], 20).unwrap();
    assert!(end_snip.starts_with('…'));
    assert!(end_snip.contains("核心检索词"));
    assert!(end_snip.chars().count() <= 20);

    // Tiny budgets (1 and 2 chars) never panic and respect the char cap.
    let tiny1 = match_and_build_snippet(&long_cjk, "核心检索词", &["核心检索词"], 1).unwrap();
    assert!(tiny1.chars().count() <= 1);
    let tiny2 = match_and_build_snippet(&long_cjk, "核心检索词", &["核心检索词"], 2).unwrap();
    assert!(tiny2.chars().count() <= 2);
}

/// Verifies turn-hit deduplication prefers user prompts over assistant prose and sorts titles ahead of turns.
#[test]
fn search_query_deduplicates_turn_hits_and_orders_titles_before_turns() {
    use super::search::matching::{finalize_hits, record_turn_hit};

    let t1 = Uuid::new_v4();
    let t2 = Uuid::new_v4();
    let turn_a = Uuid::new_v4();
    let turn_b = Uuid::new_v4();

    let mut turn_hits = HashMap::new();
    record_turn_hit(
        &mut turn_hits,
        10,
        sample_search_hit(
            t1,
            Some(turn_a),
            ThreadSearchMatchKind::Assistant,
            100,
            100,
            "asst-old",
        ),
    );
    // Higher doc_id of same kind replaces older assistant hit.
    record_turn_hit(
        &mut turn_hits,
        12,
        sample_search_hit(
            t1,
            Some(turn_a),
            ThreadSearchMatchKind::Assistant,
            100,
            100,
            "asst-new",
        ),
    );
    assert_eq!(turn_hits[&(t1, turn_a)].1.snippet, "asst-new");

    // User hit overrides assistant hit for the same turn, and subsequent assistant hit cannot displace it.
    record_turn_hit(
        &mut turn_hits,
        11,
        sample_search_hit(
            t1,
            Some(turn_a),
            ThreadSearchMatchKind::User,
            100,
            100,
            "user-prompt",
        ),
    );
    record_turn_hit(
        &mut turn_hits,
        99,
        sample_search_hit(
            t1,
            Some(turn_a),
            ThreadSearchMatchKind::Assistant,
            100,
            100,
            "asst-late",
        ),
    );
    assert_eq!(turn_hits[&(t1, turn_a)].1.kind, ThreadSearchMatchKind::User);
    assert_eq!(turn_hits[&(t1, turn_a)].1.snippet, "user-prompt");

    record_turn_hit(
        &mut turn_hits,
        20,
        sample_search_hit(
            t2,
            Some(turn_b),
            ThreadSearchMatchKind::User,
            200,
            200,
            "newer-turn",
        ),
    );

    let mut title_hits = HashMap::new();
    title_hits.insert(
        t1,
        (
            1,
            sample_search_hit(
                t1,
                None,
                ThreadSearchMatchKind::Title,
                50,
                50,
                "older-title",
            ),
        ),
    );
    title_hits.insert(
        t2,
        (
            2,
            sample_search_hit(
                t2,
                None,
                ThreadSearchMatchKind::Title,
                300,
                300,
                "newer-title",
            ),
        ),
    );

    let (hits, truncated) = finalize_hits(title_hits, turn_hits, 3);
    assert!(truncated);
    assert_eq!(hits.len(), 3);
    assert_eq!(hits[0].snippet, "newer-title");
    assert_eq!(hits[1].snippet, "older-title");
    assert_eq!(hits[2].snippet, "newer-turn");
}

/// Verifies the normalized worktree path expression index resolves associated threads (active and archived)
/// across path separator and trailing-slash variations.
#[test]
fn normalized_worktree_index_resolves_active_and_archived_threads() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("agent.sqlite3");
    let (mut store, _) = Store::open(&path).unwrap();
    let ws_canonical = CanonicalWorkspace {
        path: PathBuf::from("/tmp/v6-repo"),
        path_str: "/tmp/v6-repo".into(),
        identity_key: "/tmp/v6-repo".into(),
        name: "v6-repo".into(),
    };
    let mut legacy_thread = sample_thread(ws_canonical.path.clone(), "codex");
    store
        .insert_thread_with_workspace(Some(&ws_canonical), &mut legacy_thread, 100)
        .unwrap();
    let ws_id = legacy_thread.workspace_id.unwrap();
    assert_eq!(legacy_thread.worktree_path, None);
    assert_eq!(legacy_thread.worktree_branch, None);

    // Insert active + archived worktree threads under the same workspace and verify indexed reverse lookup.
    let wt_dir = dir
        .path()
        .join("worktrees")
        .join("a1b2c3d4")
        .join("v6-repo");
    std::fs::create_dir_all(&wt_dir).unwrap();
    let wt_canonical = dunce::canonicalize(&wt_dir).unwrap();

    let mut active_wt = sample_thread(wt_canonical.clone(), "codex");
    active_wt.worktree_path = Some(wt_canonical.clone());
    active_wt.worktree_branch = Some("pamu/a1b2c3d4".into());
    store
        .insert_thread_with_workspace(Some(&ws_canonical), &mut active_wt, 200)
        .unwrap();

    let mut archived_wt = sample_thread(wt_canonical.clone(), "claude");
    archived_wt.worktree_path = Some(wt_canonical.clone());
    archived_wt.worktree_branch = Some("pamu/a1b2c3d4".into());
    store
        .insert_thread_with_workspace(Some(&ws_canonical), &mut archived_wt, 250)
        .unwrap();
    store.archive_thread(archived_wt.id, 300, 1).unwrap();

    // Reverse lookup with trailing slash and alternate separators hits both active & archived threads.
    let alt_query = format!("{}/", wt_canonical.to_string_lossy().replace('\\', "/"));
    let found = store
        .find_threads_by_worktree_path(std::path::Path::new(&alt_query))
        .unwrap();
    let found_ids: Vec<Uuid> = found.iter().map(|t| t.id).collect();
    assert_eq!(found_ids.len(), 2);
    assert!(found_ids.contains(&active_wt.id));
    assert!(found_ids.contains(&archived_wt.id));
    assert!(
        store
            .has_thread_for_workspace_worktree(ws_id, std::path::Path::new(&alt_query))
            .unwrap()
    );
    assert!(
        !store
            .has_thread_for_workspace_worktree(Uuid::new_v4(), std::path::Path::new(&alt_query))
            .unwrap()
    );

    // Verify SQLite query planner uses the normalized worktree identity partial index.
    let plan: Vec<String> = store
        .connection
        .prepare(
            "EXPLAIN QUERY PLAN
             SELECT id FROM threads
             WHERE worktree_identity_key IS NOT NULL
               AND worktree_identity_key IN (?1, ?2)",
        )
        .unwrap()
        .query_map(["/tmp/example", "/tmp/example"], |row| {
            row.get::<_, String>(3)
        })
        .unwrap()
        .collect::<Result<_, _>>()
        .unwrap();
    assert!(
        plan.iter()
            .any(|detail| detail.contains("idx_threads_worktree_identity")),
        "expected query plan to use idx_threads_worktree_identity, got: {plan:?}"
    );
}

/// Verifies `relocate_workspace` updates only main-directory threads (`worktree_path IS NULL`)
/// and never overwrites `workspace` or `worktree_path` on worktree-bound threads (both in-place and on merge).
#[test]
fn relocate_workspace_updates_only_main_threads_preserving_worktree_threads() {
    let dir = tempfile::tempdir().unwrap();
    let old_dir = dir.path().join("OldRepo");
    let moved_dir = dir.path().join("MovedRepo");
    let merge_target_dir = dir.path().join("MergeTargetRepo");
    let wt_dir = dir
        .path()
        .join("worktrees")
        .join("11223344")
        .join("OldRepo");
    std::fs::create_dir_all(&old_dir).unwrap();
    std::fs::create_dir_all(&moved_dir).unwrap();
    std::fs::create_dir_all(&merge_target_dir).unwrap();
    std::fs::create_dir_all(&wt_dir).unwrap();

    let (mut store, _) = Store::open(&dir.path().join("agent.sqlite3")).unwrap();
    let old_canonical = canonicalize_local_workspace(&old_dir).unwrap();
    let wt_canonical = dunce::canonicalize(&wt_dir).unwrap();

    let mut main_thread = sample_thread(old_canonical.path.clone(), "codex");
    store
        .insert_thread_with_workspace(Some(&old_canonical), &mut main_thread, 100)
        .unwrap();
    let ws_id = main_thread.workspace_id.unwrap();

    let mut wt_thread = sample_thread(wt_canonical.clone(), "codex");
    wt_thread.worktree_path = Some(wt_canonical.clone());
    wt_thread.worktree_branch = Some("pamu/11223344".into());
    store
        .insert_thread_with_workspace(Some(&old_canonical), &mut wt_thread, 110)
        .unwrap();
    assert_eq!(wt_thread.workspace_id, Some(ws_id));

    // In-place relocation updates main_thread.workspace only; wt_thread stays bound to wt_canonical.
    let moved_canonical = canonicalize_local_workspace(&moved_dir).unwrap();
    store
        .relocate_workspace(ws_id, &moved_canonical, 200)
        .unwrap();
    assert_eq!(
        store.thread(main_thread.id).unwrap().workspace,
        moved_canonical.path
    );
    let wt_after_move = store.thread(wt_thread.id).unwrap();
    assert_eq!(wt_after_move.workspace_id, Some(ws_id));
    assert_eq!(wt_after_move.workspace, wt_canonical);
    assert_eq!(
        wt_after_move.worktree_path.as_deref(),
        Some(wt_canonical.as_path())
    );
    assert_eq!(
        wt_after_move.worktree_branch.as_deref(),
        Some("pamu/11223344")
    );

    // Relocating onto an existing workspace merges workspace_id for both threads while keeping wt_thread paths intact.
    let merge_canonical = canonicalize_local_workspace(&merge_target_dir).unwrap();
    let existing_ws = store.upsert_workspace(&merge_canonical, 250).unwrap();
    let merged = store
        .relocate_workspace(ws_id, &merge_canonical, 300)
        .unwrap();
    assert_eq!(merged.id, existing_ws.id);

    let main_after_merge = store.thread(main_thread.id).unwrap();
    assert_eq!(main_after_merge.workspace_id, Some(existing_ws.id));
    assert_eq!(main_after_merge.workspace, merge_canonical.path);

    let wt_after_merge = store.thread(wt_thread.id).unwrap();
    assert_eq!(wt_after_merge.workspace_id, Some(existing_ws.id));
    assert_eq!(wt_after_merge.workspace, wt_canonical);
    assert_eq!(
        wt_after_merge.worktree_path.as_deref(),
        Some(wt_canonical.as_path())
    );
}

/// Verifies `turn_checkpoints` CRUD operations, snapshot hydration, ref collection,
/// cascade deletion on thread delete, and restart reconciliation (`capturing -> error`).
#[test]
fn checkpoint_tables_support_crud_cascade_delete_and_restart_reconciliation() {
    use crate::checkpoints::{
        CheckpointFileChangeKind, CheckpointFileSummary, CheckpointStatus, after_ref_name,
        before_ref_name,
    };

    let dir = tempfile::tempdir().unwrap();
    let db_path = dir.path().join("agent.sqlite3");
    let ws = CanonicalWorkspace {
        path: PathBuf::from("/virtual/checkpoints"),
        path_str: "/virtual/checkpoints".into(),
        identity_key: "/virtual/checkpoints".into(),
        name: "checkpoints".into(),
    };

    let thread_id;
    let turn_ready_id = Uuid::new_v4();
    let turn_capturing_id = Uuid::new_v4();
    let ws_id;

    {
        let (mut store, _) = Store::open(&db_path).unwrap();
        assert_eq!(
            read_schema_version(&store.connection).unwrap(),
            CURRENT_SCHEMA_VERSION
        );
        let mut thread = sample_thread(ws.path.clone(), "codex");
        store
            .insert_thread_with_workspace(Some(&ws), &mut thread, 100)
            .unwrap();
        thread_id = thread.id;
        ws_id = thread.workspace_id.unwrap();

        for (idx, (turn_id, prompt, started_at)) in [
            (turn_ready_id, "edit app.ts", 200),
            (turn_capturing_id, "in flight capture", 300),
        ]
        .into_iter()
        .enumerate()
        {
            let turn = Turn {
                id: turn_id,
                kind: crate::session_ops::TurnKind::Standard,
                ordinal: (idx as u32) + 1,
                instance_id: Some("codex".into()),
                provider: Some("codex".into()),
                model_id: None,
                prompt: prompt.into(),
                response: "done".into(),
                status: TurnStatus::Completed,
                permission_mode: PermissionMode::AutoEdit,
                attachments: Vec::new(),
                references: Vec::new(),
                skills: Vec::new(),
                error: None,
                items: Vec::new(),
                failure: None,
                checkpoint: None,
                started_at,
                completed_at: Some(started_at + 10),
            };
            store.insert_turn(thread_id, &turn, 1, started_at).unwrap();
        }

        let ready_cp = StoredTurnCheckpoint {
            turn_id: turn_ready_id,
            thread_id,
            execution_root: "/virtual/checkpoints".into(),
            repo_root: Some("/virtual/checkpoints".into()),
            status: CheckpointStatus::Ready,
            before_ref: Some(before_ref_name(thread_id, turn_ready_id)),
            before_commit: Some("1111111111111111111111111111111111111111".into()),
            before_head: Some("aaaa111111111111111111111111111111111111".into()),
            after_ref: Some(after_ref_name(thread_id, turn_ready_id)),
            after_commit: Some("2222222222222222222222222222222222222222".into()),
            after_head: Some("aaaa111111111111111111111111111111111111".into()),
            files: vec![CheckpointFileSummary {
                path: "src/app.ts".into(),
                old_path: None,
                kind: CheckpointFileChangeKind::Modified,
                additions: 12,
                deletions: 3,
                is_binary: false,
                before_blob: Some("bbbb1111".into()),
                after_blob: Some("cccc2222".into()),
            }],
            file_count: 1,
            addition_count: 12,
            deletion_count: 3,
            error_code: None,
            error_message: None,
            concurrent_sibling_turn: false,
            restored_at: None,
            created_at: 210,
            updated_at: 215,
        };
        store.upsert_turn_checkpoint(&ready_cp).unwrap();

        let capturing_cp = StoredTurnCheckpoint {
            turn_id: turn_capturing_id,
            thread_id,
            execution_root: "/virtual/checkpoints".into(),
            repo_root: Some("/virtual/checkpoints".into()),
            status: CheckpointStatus::Capturing,
            before_ref: Some(before_ref_name(thread_id, turn_capturing_id)),
            before_commit: Some("3333333333333333333333333333333333333333".into()),
            before_head: Some("aaaa111111111111111111111111111111111111".into()),
            after_ref: None,
            after_commit: None,
            after_head: None,
            files: Vec::new(),
            file_count: 0,
            addition_count: 0,
            deletion_count: 0,
            error_code: None,
            error_message: None,
            concurrent_sibling_turn: false,
            restored_at: None,
            created_at: 310,
            updated_at: 310,
        };
        store.upsert_turn_checkpoint(&capturing_cp).unwrap();

        // Thread and workspace cascade ref collection returns all before/after refs.
        let thread_refs = store.collect_thread_checkpoint_refs(thread_id).unwrap();
        assert_eq!(thread_refs.len(), 3);
        let cascade_ids = store.list_workspace_cascade_thread_ids(ws_id).unwrap();
        assert_eq!(cascade_ids, vec![thread_id]);
        let tx = store.write_tx().unwrap();
        let ws_refs =
            crate::storage::checkpoints::collect_threads_checkpoint_refs_tx(&tx, &cascade_ids)
                .unwrap();
        assert_eq!(ws_refs.len(), 3);
        tx.rollback().unwrap();
    }

    // Reopen Store to simulate crash restart reconciliation.
    let (mut reopened, _) = Store::open(&db_path).unwrap();
    let reconciled_cp = reopened
        .turn_checkpoint(thread_id, turn_capturing_id)
        .unwrap()
        .expect("capturing checkpoint row must exist");
    assert_eq!(reconciled_cp.status, CheckpointStatus::Error);
    assert!(reconciled_cp.error_code.is_some());

    // Snapshot hydrates Turn.checkpoint summary cleanly.
    let snapshot = snapshot_default(&reopened, thread_id, Vec::new()).unwrap();
    let ready_turn = snapshot
        .turns
        .iter()
        .find(|t| t.id == turn_ready_id)
        .expect("ready turn in snapshot");
    let cp_summary = ready_turn
        .checkpoint
        .as_ref()
        .expect("hydrated checkpoint summary");
    assert_eq!(cp_summary.status, CheckpointStatus::Ready);
    assert_eq!(cp_summary.file_count, 1);
    assert_eq!(cp_summary.addition_count, 12);
    assert_eq!(cp_summary.deletion_count, 3);

    // Status transitions and pruning persist cleanly.
    assert_eq!(
        reopened
            .update_turn_checkpoints_status(
                thread_id,
                &[(turn_ready_id, CheckpointStatus::Restored)],
                Some(500),
                500,
            )
            .unwrap(),
        vec![turn_ready_id]
    );
    assert_eq!(
        reopened
            .turn_checkpoint(thread_id, turn_ready_id)
            .unwrap()
            .unwrap()
            .status,
        CheckpointStatus::Restored
    );
    assert_eq!(
        reopened
            .mark_turn_checkpoints_pruned(&[turn_ready_id], 510)
            .unwrap(),
        1
    );
    let pruned = reopened
        .turn_checkpoint(thread_id, turn_ready_id)
        .unwrap()
        .unwrap();
    assert_eq!(pruned.status, CheckpointStatus::Pruned);
    assert!(pruned.before_ref.is_none());
    assert!(pruned.after_ref.is_none());

    // Deleting the thread cascades cleanly to `turn_checkpoints`.
    reopened.delete_thread(thread_id).unwrap();
    assert!(
        reopened
            .list_thread_checkpoints(thread_id)
            .unwrap()
            .is_empty()
    );
}

/// Verifies `thread_pull_requests` persists uncapped thread links (`WITHOUT ROWID, STRICT`),
/// preserves `created` provenance and `draft` state directly, and filters deleted threads on lookup.
#[test]
fn thread_pull_requests_persists_uncapped_links_and_linked_thread_reverse_lookup() {
    use crate::pull_requests::{
        PullRequestChecksState, PullRequestLinkSource, PullRequestMergeability,
        PullRequestReviewDecision, PullRequestState, ThreadPullRequestLink,
    };

    let dir = tempfile::tempdir().unwrap();
    let ws_a_dir = dir.path().join("ws-a");
    let ws_b_dir = dir.path().join("ws-b");
    std::fs::create_dir_all(&ws_a_dir).unwrap();
    std::fs::create_dir_all(&ws_b_dir).unwrap();

    let db_path = dir.path().join("agent.sqlite3");
    let (mut store, _) = Store::open(&db_path).unwrap();
    assert_eq!(
        read_schema_version(&store.connection).unwrap(),
        CURRENT_SCHEMA_VERSION
    );

    let ws_a = canonicalize_local_workspace(&ws_a_dir).unwrap();
    let ws_b = canonicalize_local_workspace(&ws_b_dir).unwrap();

    let mut thread_a = sample_thread(ws_a.path.clone(), "codex");
    thread_a.worktree_path = Some(ws_a_dir.join("wt-alpha"));
    thread_a.worktree_branch = Some("feat/alpha".into());
    store
        .insert_thread_with_workspace(Some(&ws_a), &mut thread_a, 100)
        .unwrap();
    store
        .rename_thread(thread_a.id, "Thread Alpha", 105)
        .unwrap();
    let ws_a_id = thread_a.workspace_id.unwrap();

    let mut thread_b = sample_thread(ws_a.path.clone(), "codex");
    thread_b.title = Some("Thread Beta".into());
    store
        .insert_thread_with_workspace(Some(&ws_a), &mut thread_b, 101)
        .unwrap();

    let mut thread_other_ws = sample_thread(ws_b.path.clone(), "codex");
    thread_other_ws.title = Some("Other Workspace".into());
    store
        .insert_thread_with_workspace(Some(&ws_b), &mut thread_other_ws, 102)
        .unwrap();

    let make_link = |thread_id: Uuid,
                     pr_number: u64,
                     state: PullRequestState,
                     source: PullRequestLinkSource,
                     ts: i64| ThreadPullRequestLink {
        thread_id,
        host: "GitHub.com".into(),
        repository_key: "Buktal/Pamu".into(),
        pr_number,
        url: format!("https://github.com/Buktal/pamu/pull/{pr_number}"),
        title: format!("PR #{pr_number}"),
        state,
        head_branch: format!("feat/pr-{pr_number}"),
        base_branch: "main".into(),
        review_decision: PullRequestReviewDecision::None,
        checks_state: PullRequestChecksState::Passing,
        mergeability: PullRequestMergeability::Mergeable,
        source,
        linked_at: ts,
        updated_at: ts,
    };

    // 1. Insert 20 open/draft PRs for `thread_a` without 16-item cap rejection or eviction.
    for number in 1..=20_u64 {
        let state = if number == 1 {
            PullRequestState::Draft
        } else {
            PullRequestState::Open
        };
        let source = if number == 1 {
            PullRequestLinkSource::Created
        } else {
            PullRequestLinkSource::Discovered
        };
        let saved = store
            .upsert_thread_pull_request(&make_link(
                thread_a.id,
                number,
                state,
                source,
                1000 + number as i64,
            ))
            .unwrap();
        assert_eq!(saved.host, "github.com");
        assert_eq!(saved.repository_key, "buktal/pamu");
    }
    let listed = store.list_thread_pull_requests(thread_a.id).unwrap();
    assert_eq!(listed.len(), 20);
    assert_eq!(
        listed.iter().find(|l| l.pr_number == 1).unwrap().state,
        PullRequestState::Draft
    );

    // 2. Updating an existing link preserves `created` provenance + original `linked_at`.
    let updated_pr1 = store
        .upsert_thread_pull_request(&make_link(
            thread_a.id,
            1,
            PullRequestState::Open,
            PullRequestLinkSource::Discovered,
            5000,
        ))
        .unwrap();
    assert_eq!(updated_pr1.source, PullRequestLinkSource::Created);
    assert_eq!(updated_pr1.linked_at, 1001);
    assert_eq!(updated_pr1.updated_at, 5000);

    // 3. Link PR #17 to `thread_b` and `thread_other_ws` and verify reverse lookup + workspace filtering + deletion exclusion.
    store
        .upsert_thread_pull_request(&make_link(
            thread_b.id,
            17,
            PullRequestState::Open,
            PullRequestLinkSource::Discovered,
            8000,
        ))
        .unwrap();
    store
        .upsert_thread_pull_request(&make_link(
            thread_other_ws.id,
            17,
            PullRequestState::Open,
            PullRequestLinkSource::Linked,
            9000,
        ))
        .unwrap();

    let all_linked = store
        .list_pull_request_linked_threads(None, "GITHUB.COM", "Buktal/pamu", 17)
        .unwrap();
    assert_eq!(all_linked.len(), 3);
    assert_eq!(all_linked[0].thread_id, thread_other_ws.id);
    assert_eq!(all_linked[1].thread_id, thread_b.id);
    assert_eq!(all_linked[2].thread_id, thread_a.id);
    assert_eq!(all_linked[2].thread_title.as_deref(), Some("Thread Alpha"));
    assert_eq!(all_linked[2].worktree_branch.as_deref(), Some("feat/alpha"));

    let ws_a_linked = store
        .list_pull_request_linked_threads(Some(ws_a_id), "github.com", "buktal/pamu", 17)
        .unwrap();
    assert_eq!(ws_a_linked.len(), 2);

    // Deleting `thread_b` cascades and excludes it from reverse lookup immediately.
    store.delete_thread(thread_b.id).unwrap();
    let remaining = store
        .list_pull_request_linked_threads(Some(ws_a_id), "github.com", "buktal/pamu", 17)
        .unwrap();
    assert_eq!(remaining.len(), 1);
    assert_eq!(remaining[0].thread_id, thread_a.id);
}

/// Verifies single-active `(instance_id, native_session)` ownership uniqueness on `threads`,
/// owner lookup, conflict rejection across threads, and ownership reclamation on thread deletion.
#[test]
fn threads_enforce_single_native_session_uniqueness_and_reclaim_on_delete() {
    use crate::session_ops::SessionOpsError;

    let dir = tempfile::tempdir().unwrap();
    let ws_dir = dir.path().join("ws");
    std::fs::create_dir_all(&ws_dir).unwrap();
    let ws = canonicalize_local_workspace(&ws_dir).unwrap();
    let (mut store, _) = Store::open(&dir.path().join("agent.sqlite3")).unwrap();

    let mut thread_a = sample_thread(ws.path.clone(), "claude");
    let mut thread_b = sample_thread(ws.path.clone(), "claude");
    store
        .insert_thread_with_workspace(Some(&ws), &mut thread_a, 100)
        .unwrap();
    store
        .insert_thread_with_workspace(Some(&ws), &mut thread_b, 101)
        .unwrap();

    store
        .bind_session_and_upsert_cursor(thread_a.id, "sess-shared", None, 100)
        .unwrap();
    let owner = store
        .find_native_session_owner("claude", "sess-shared")
        .unwrap()
        .expect("active thread owner");
    assert_eq!(owner.thread_id, thread_a.id);

    let conflict = store
        .bind_session_and_upsert_cursor(thread_b.id, "sess-shared", None, 101)
        .unwrap_err();
    assert!(matches!(
        conflict,
        RuntimeError::SessionOps(SessionOpsError::NativeSessionAlreadyBound { thread_id })
            if thread_id == thread_a.id
    ));

    store.delete_thread(thread_a.id).unwrap();
    assert_eq!(
        store
            .find_native_session_owner("claude", "sess-shared")
            .unwrap(),
        None
    );

    store
        .bind_session_and_upsert_cursor(thread_b.id, "sess-shared", None, 102)
        .unwrap();
    assert_eq!(
        store
            .thread(thread_b.id)
            .unwrap()
            .native_session_id
            .as_deref(),
        Some("sess-shared")
    );
}

/// Verifies `thread_context_handoffs` stores verbatim `carried_text`, updates status cleanly,
/// and cascades when the owning thread is deleted.
#[test]
fn context_handoffs_persist_verbatim_text_and_status() {
    use crate::{
        session_ops::{ContextHandoffStatus, ContextHandoffStrategy},
        storage::session_ops::NewContextHandoffInput,
    };

    let dir = tempfile::tempdir().unwrap();
    let ws_dir = dir.path().join("ws");
    std::fs::create_dir_all(&ws_dir).unwrap();
    let ws = canonicalize_local_workspace(&ws_dir).unwrap();
    let (mut store, _) = Store::open(&dir.path().join("agent.sqlite3")).unwrap();

    let mut thread = sample_thread(ws.path.clone(), "claude");
    store
        .insert_thread_with_workspace(Some(&ws), &mut thread, 100)
        .unwrap();

    let handoff_id = Uuid::new_v4();
    let verbatim = "## Carried Context\n- Decision 1: keep SQLite linear\n- Literal `code`\n";
    let handoff_input = NewContextHandoffInput {
        id: handoff_id,
        thread_id: thread.id,
        turn_id: None,
        from_instance_id: "claude",
        from_provider_id: "claude",
        from_model_id: Some("claude-sonnet"),
        to_instance_id: "codex",
        to_provider_id: "codex",
        to_model_id: Some("gpt-5"),
        strategy: ContextHandoffStrategy::FullSummary,
        status: ContextHandoffStatus::Pending,
        carried_turn_count: 6,
        omitted_turn_count: 8,
        carried_text: verbatim,
        created_at: 500,
        completed_at: None,
    };
    let inserted = {
        let tx = store.write_tx().unwrap();
        let record =
            super::session_ops::handoffs::insert_context_handoff_in_tx(&tx, &handoff_input)
                .unwrap();
        tx.commit().unwrap();
        record
    };
    assert_eq!(inserted.id, handoff_id);

    let turn_id = Uuid::new_v4();
    let handoff_turn = Turn {
        id: turn_id,
        kind: crate::session_ops::TurnKind::Standard,
        ordinal: 1,
        instance_id: Some("codex".into()),
        provider: Some("codex".into()),
        model_id: Some("gpt-5".into()),
        prompt: "handoff delivery".into(),
        response: String::new(),
        status: TurnStatus::Starting,
        permission_mode: PermissionMode::ReadOnly,
        attachments: Vec::new(),
        references: Vec::new(),
        skills: Vec::new(),
        error: None,
        items: Vec::new(),
        failure: None,
        checkpoint: None,
        started_at: 600,
        completed_at: None,
    };
    store.insert_turn(thread.id, &handoff_turn, 1, 600).unwrap();
    store
        .confirm_handoff_and_advance_cursor(thread.id, turn_id, handoff_id, 900)
        .unwrap();

    let loaded = store
        .get_thread_context_handoff(thread.id, handoff_id)
        .unwrap();
    assert_eq!(loaded.carried_text, verbatim);
    assert_eq!(loaded.status, ContextHandoffStatus::Delivered);
    assert_eq!(loaded.completed_at, Some(900));
    assert_eq!(loaded.turn_id, Some(turn_id));
    assert_eq!(
        store.list_thread_context_handoffs(thread.id).unwrap().len(),
        1
    );

    store.delete_thread(thread.id).unwrap();
    assert!(matches!(
        store.list_thread_context_handoffs(thread.id),
        Err(RuntimeError::Core(
            crate::error::RuntimeCoreError::ThreadNotFound
        ))
    ));
    let remaining_rows: i64 = store
        .connection
        .query_row(
            "SELECT COUNT(*) FROM thread_context_handoffs WHERE thread_id = ?",
            [thread.id],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(remaining_rows, 0);
}

/// Verifies non-terminal `TurnItem::SubagentSummary` timeline cards in `turn_items` reconcile to
/// `interrupted` across an unclean restart while preserving already completed cards.
#[test]
fn subagent_summary_turn_items_reconcile_to_interrupted_on_reopen() {
    use pamu_provider_api::SubagentStatus;

    let dir = tempfile::tempdir().unwrap();
    let ws_dir = dir.path().join("ws");
    std::fs::create_dir_all(&ws_dir).unwrap();
    let ws = canonicalize_local_workspace(&ws_dir).unwrap();
    let db_path = dir.path().join("agent.sqlite3");

    let (thread_id, running_id, done_id) = {
        let (mut store, _) = Store::open(&db_path).unwrap();
        let mut thread = sample_thread(ws.path.clone(), "claude");
        store
            .insert_thread_with_workspace(Some(&ws), &mut thread, 100)
            .unwrap();
        let turn_id = Uuid::new_v4();
        let turn = Turn {
            id: turn_id,
            kind: crate::session_ops::TurnKind::Standard,
            ordinal: 1,
            instance_id: Some("claude".into()),
            provider: Some("claude".into()),
            model_id: None,
            prompt: "delegate work".into(),
            response: String::new(),
            status: TurnStatus::Running,
            permission_mode: PermissionMode::ReadOnly,
            attachments: Vec::new(),
            references: Vec::new(),
            skills: Vec::new(),
            error: None,
            items: Vec::new(),
            failure: None,
            checkpoint: None,
            started_at: 100,
            completed_at: None,
        };
        store.insert_turn(thread.id, &turn, 1, 100).unwrap();

        let done_uuid = Uuid::new_v4();
        let run_uuid = Uuid::new_v4();
        let items = vec![
            (
                0_i64,
                TurnItem::SubagentSummary {
                    id: format!("subagent-{done_uuid}"),
                    subagent_id: done_uuid,
                    native_subagent_id: "sub-done".into(),
                    name: "Done Worker".into(),
                    role: Some("explore".into()),
                    task_title: Some("Inspect".into()),
                    prompt_preview: None,
                    status: SubagentStatus::Completed,
                    can_cancel: false,
                    has_detailed_stream: false,
                    summary: Some("Done".into()),
                    error: None,
                    trace_items: Vec::new(),
                    trace_omitted_count: 0,
                    started_at: 110,
                    ended_at: Some(150),
                },
            ),
            (
                1_i64,
                TurnItem::SubagentSummary {
                    id: format!("subagent-{run_uuid}"),
                    subagent_id: run_uuid,
                    native_subagent_id: "sub-run".into(),
                    name: "Live Worker".into(),
                    role: Some("implement".into()),
                    task_title: Some("Run checks".into()),
                    prompt_preview: Some("Inspect tests".into()),
                    status: SubagentStatus::Running,
                    can_cancel: true,
                    has_detailed_stream: true,
                    summary: Some("Scanning".into()),
                    error: None,
                    trace_items: Vec::new(),
                    trace_omitted_count: 0,
                    started_at: 160,
                    ended_at: None,
                },
            ),
        ];
        store
            .persist_turn_checkpoint(
                thread.id,
                &TurnFlushBatch {
                    turn_id,
                    status: TurnStatus::Running,
                    error: None,
                    failure: None,
                    completed_at: None,
                    items: &items,
                    plan: None,
                },
                2,
                160,
            )
            .unwrap();

        (thread.id, run_uuid, done_uuid)
    };

    let (reopened, _) = Store::open(&db_path).unwrap();
    let snap = snapshot_default(&reopened, thread_id, Vec::new()).unwrap();
    assert_eq!(snap.turns.len(), 1);
    match &snap.turns[0].items[0] {
        TurnItem::SubagentSummary {
            subagent_id,
            status,
            ended_at,
            ..
        } => {
            assert_eq!(*subagent_id, done_id);
            assert_eq!(*status, SubagentStatus::Completed);
            assert_eq!(*ended_at, Some(150));
        }
        other => panic!("expected SubagentSummary, got {other:?}"),
    }
    match &snap.turns[0].items[1] {
        TurnItem::SubagentSummary {
            subagent_id,
            status,
            can_cancel,
            ended_at,
            ..
        } => {
            assert_eq!(*subagent_id, running_id);
            assert_eq!(*status, SubagentStatus::Interrupted);
            assert!(!*can_cancel);
            assert!(ended_at.is_some());
        }
        other => panic!("expected SubagentSummary, got {other:?}"),
    }
}

/// Verifies round-trip persistence for all four session-operation `TurnItem` variants, `Turn::kind`/`ordinal`,
/// and `Thread::context_usage`.
#[test]
fn session_ops_turn_items_and_context_usage_roundtrip() {
    use pamu_provider_api::{CompactionTrigger, ContextUsage, SubagentStatus};

    use crate::session_ops::{CompactionStatus, ContextHandoffStrategy, TurnKind};

    let dir = tempfile::tempdir().unwrap();
    let ws_dir = dir.path().join("ws");
    std::fs::create_dir_all(&ws_dir).unwrap();
    let ws = canonicalize_local_workspace(&ws_dir).unwrap();
    let (mut store, _) = Store::open(&dir.path().join("agent.sqlite3")).unwrap();

    let mut thread = sample_thread(ws.path.clone(), "claude");
    store
        .insert_thread_with_workspace(Some(&ws), &mut thread, 100)
        .unwrap();

    let usage = ContextUsage {
        used_tokens: 42_000,
        max_tokens: Some(200_000),
    };
    store
        .update_thread_context_usage(thread.id, Some(&usage), false, 1)
        .unwrap();
    let loaded = store.thread(thread.id).unwrap();
    assert_eq!(loaded.context_usage, Some(usage));
    assert!(!loaded.is_context_usage_pending);
    store
        .update_thread_context_usage(thread.id, Some(&usage), true, 2)
        .unwrap();
    let pending_loaded = store.thread(thread.id).unwrap();
    assert_eq!(pending_loaded.context_usage, Some(usage));
    assert!(pending_loaded.is_context_usage_pending);

    let turn_id = Uuid::new_v4();
    let handoff_id = Uuid::new_v4();
    let source_thread_id = Uuid::new_v4();
    let subagent_id = Uuid::new_v4();
    let turn = Turn {
        id: turn_id,
        kind: TurnKind::Compaction,
        ordinal: 1,
        instance_id: Some("claude".into()),
        provider: Some("claude".into()),
        model_id: None,
        prompt: String::new(),
        response: String::new(),
        status: TurnStatus::Completed,
        permission_mode: PermissionMode::ReadOnly,
        attachments: Vec::new(),
        references: Vec::new(),
        skills: Vec::new(),
        error: None,
        items: Vec::new(),
        failure: None,
        checkpoint: None,
        started_at: 300,
        completed_at: Some(350),
    };
    store.insert_turn(thread.id, &turn, 2, 300).unwrap();

    let items = vec![
        (
            0_i64,
            TurnItem::Compaction {
                id: "cmp-1".into(),
                trigger: CompactionTrigger::Manual,
                status: CompactionStatus::Completed,
                summary: Some("Condensed 40 turns".into()),
                tokens_before: Some(120_000),
                tokens_after: Some(18_000),
                custom_instructions: Some("Keep architectural decisions".into()),
                error: None,
                created_at: 300,
                completed_at: Some(350),
            },
        ),
        (
            1_i64,
            TurnItem::Handoff {
                id: "ho-1".into(),
                handoff_id,
                from_instance_id: "claude".into(),
                from_provider_id: "claude".into(),
                to_instance_id: "codex".into(),
                to_provider_id: "codex".into(),
                strategy: ContextHandoffStrategy::FullSummary,
                carried_turn_count: 8,
                omitted_turn_count: 4,
                created_at: 360,
            },
        ),
        (
            2_i64,
            TurnItem::ForkNotice {
                id: "fk-1".into(),
                source_thread_id,
                source_thread_title: Some("Original Thread".into()),
                source_turn_id: Some(turn_id),
                source_turn_ordinal: Some(1),
                created_at: 370,
            },
        ),
        (
            3_i64,
            TurnItem::SubagentSummary {
                id: "sa-1".into(),
                subagent_id,
                native_subagent_id: "agent-42".into(),
                name: "Explore".into(),
                role: Some("explore".into()),
                task_title: Some("Map contracts".into()),
                prompt_preview: Some("Inspect bindings".into()),
                status: SubagentStatus::Completed,
                can_cancel: false,
                has_detailed_stream: false,
                summary: Some("Finished".into()),
                error: None,
                trace_items: Vec::new(),
                trace_omitted_count: 0,
                started_at: 380,
                ended_at: Some(390),
            },
        ),
    ];
    store
        .persist_turn_checkpoint(
            thread.id,
            &TurnFlushBatch {
                turn_id,
                status: TurnStatus::Completed,
                error: None,
                failure: None,
                completed_at: Some(390),
                items: &items,
                plan: None,
            },
            3,
            390,
        )
        .unwrap();

    let snap = snapshot_default(&store, thread.id, Vec::new()).unwrap();
    assert_eq!(snap.turns.len(), 1);
    assert_eq!(snap.turns[0].kind, TurnKind::Compaction);
    assert_eq!(snap.turns[0].ordinal, 1);
    assert_eq!(snap.turns[0].items.len(), 4);
    assert!(matches!(
        snap.turns[0].items[0],
        TurnItem::Compaction { .. }
    ));
    assert!(matches!(snap.turns[0].items[1], TurnItem::Handoff { .. }));
    assert!(matches!(
        snap.turns[0].items[2],
        TurnItem::ForkNotice { .. }
    ));
    assert!(matches!(
        snap.turns[0].items[3],
        TurnItem::SubagentSummary { .. }
    ));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn store_handle_concurrent_read_succeeds_during_active_writer_and_release_frees_handles() {
    let dir = tempfile::tempdir().unwrap();
    let db_path = dir.path().join("concurrent.sqlite3");
    let ws_a = dir.path().join("ws-a");
    let ws_b = dir.path().join("ws-b");
    std::fs::create_dir_all(&ws_a).unwrap();
    std::fs::create_dir_all(&ws_b).unwrap();
    let canonical_a = canonicalize_local_workspace(&ws_a).unwrap();
    let canonical_b = canonicalize_local_workspace(&ws_b).unwrap();

    let (handle, _) = StoreHandle::open(&db_path).unwrap();
    handle
        .write(move |store| {
            store.upsert_workspace(&canonical_a, 100)?;
            Ok(())
        })
        .await
        .unwrap();

    // Hold the exclusive FIFO writer lane & active WAL write transaction across a spawned write.
    let (entered_tx, entered_rx) = std::sync::mpsc::channel();
    let (release_tx, release_rx) = std::sync::mpsc::channel();
    let writer_handle = handle.clone();
    let writer_task = tokio::spawn(async move {
        writer_handle
            .write(move |store| {
                let tx = store.connection.transaction().unwrap();
                tx.execute(
                    "INSERT INTO workspaces (id, path, identity_key, name, last_opened_at, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, 200, 200, 200)",
                    params![
                        Uuid::new_v4(),
                        canonical_b.path_str,
                        canonical_b.identity_key,
                        "ws-b"
                    ],
                )
                .unwrap();
                entered_tx.send(()).unwrap();
                release_rx.recv().unwrap();
                tx.commit().unwrap();
                Ok(())
            })
            .await
            .unwrap();
    });

    entered_rx.recv().unwrap();

    // Concurrent pooled reads complete immediately without blocking on the active writer mutex.
    let (res_a, res_b) = tokio::time::timeout(std::time::Duration::from_secs(2), async {
        tokio::join!(
            handle.read(|store| store.list_workspaces()),
            handle.read(|store| store.list_workspaces()),
        )
    })
    .await
    .expect("pooled WAL reads must not block behind active writer");
    assert_eq!(res_a.unwrap().len(), 1);
    assert_eq!(res_b.unwrap().len(), 1);

    // Pooled read-only connection enforces query_only = ON.
    let ro_err = handle
        .read(|store| {
            store
                .connection
                .execute("DELETE FROM workspaces", [])
                .map_err(RuntimeError::from)
        })
        .await
        .unwrap_err();
    assert!(
        matches!(
            ro_err,
            RuntimeError::Storage(crate::error::StorageError::Database(_))
        ),
        "expected query_only SQLite error, got {ro_err:?}"
    );

    release_tx.send(()).unwrap();
    writer_task.await.unwrap();

    let after_commit = handle.read(|store| store.list_workspaces()).await.unwrap();
    assert_eq!(after_commit.len(), 2);

    // Releasing handles drops both the read pool and writer file handles while `handle` remains alive.
    handle.release_handles().await.unwrap();
    std::fs::remove_file(&db_path).expect("database file must be removable after release_handles");
    drop(handle);
}

#[test]
fn relocate_workspace_merge_preserves_usage_record_workspace_attribution() {
    let dir = tempfile::tempdir().unwrap();
    let ws_a_dir = dir.path().join("ws-a");
    let ws_b_dir = dir.path().join("ws-b");
    std::fs::create_dir_all(&ws_a_dir).unwrap();
    std::fs::create_dir_all(&ws_b_dir).unwrap();
    let canonical_a = canonicalize_local_workspace(&ws_a_dir).unwrap();
    let canonical_b = canonicalize_local_workspace(&ws_b_dir).unwrap();

    let (mut store, _) = Store::open(Path::new(":memory:")).unwrap();
    let ws_a = store.upsert_workspace(&canonical_a, 100).unwrap();
    let ws_b = store.upsert_workspace(&canonical_b, 200).unwrap();
    let turn_id = Uuid::new_v4();
    store
        .connection
        .execute(
            "INSERT INTO usage_records (turn_id, workspace_id, provider_id, started_at, completed_at)
             VALUES (?1, ?2, 'claude', 100, 200)",
            params![turn_id, ws_a.id],
        )
        .unwrap();

    let surviving = store
        .relocate_workspace(ws_a.id, &canonical_b, 300)
        .unwrap();
    assert_eq!(surviving.id, ws_b.id);

    let migrated_ws: Option<Uuid> = store
        .connection
        .query_row(
            "SELECT workspace_id FROM usage_records WHERE turn_id = ?1",
            [turn_id],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(
        migrated_ws,
        Some(ws_b.id),
        "merged workspace usage_records must re-attribute to the surviving workspace"
    );
}

#[test]
fn verify_required_tables_preserves_sqlite_busy_instead_of_invalid_backup() {
    let dir = tempfile::tempdir().unwrap();
    let db_path = dir.path().join("locked.sqlite3");
    let (store, _) = Store::open(&db_path).unwrap();
    drop(store);

    let locker = rusqlite::Connection::open(&db_path).unwrap();
    locker
        .execute_batch("PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE;")
        .unwrap();

    let probe = rusqlite::Connection::open(&db_path).unwrap();
    probe.execute_batch("PRAGMA busy_timeout = 0;").unwrap();
    let err = schema::verify_required_tables(&probe).unwrap_err();
    assert!(
        matches!(err, crate::error::StorageError::Database(ref sql_err) if crate::error::StorageError::is_locked_or_permission_sqlite(sql_err)),
        "locked database during table verification must stay a SQLite lock error, got {err:?}"
    );
}

/// Verifies `snapshot_page` never overlays a stale `Starting` `live_turn` over a persisted turn
/// whose `db_seq > live_turn_mem_seq` or whose SQLite status is already terminal.
#[test]
fn snapshot_page_skips_stale_live_turn_when_db_advanced_or_terminal() {
    let dir = tempfile::tempdir().unwrap();
    let (mut store, _) = Store::open(&dir.path().join("agent.sqlite3")).unwrap();
    let ws = CanonicalWorkspace {
        path: PathBuf::from("/virtual/snap-race"),
        path_str: "/virtual/snap-race".into(),
        identity_key: "/virtual/snap-race".into(),
        name: "snap-race".into(),
    };
    let mut thread = sample_thread(ws.path.clone(), "codex");
    store
        .insert_thread_with_workspace(Some(&ws), &mut thread, 100)
        .unwrap();

    let turn_id = Uuid::new_v4();
    let initial = Turn {
        id: turn_id,
        kind: crate::session_ops::TurnKind::Standard,
        ordinal: 1,
        instance_id: Some("codex".into()),
        provider: Some("codex".into()),
        model_id: None,
        prompt: "check snapshot".into(),
        response: String::new(),
        status: TurnStatus::Starting,
        permission_mode: PermissionMode::ReadOnly,
        attachments: Vec::new(),
        references: Vec::new(),
        skills: Vec::new(),
        error: None,
        items: Vec::new(),
        failure: None,
        checkpoint: None,
        started_at: 100,
        completed_at: None,
    };
    store.insert_turn(thread.id, &initial, 1, 100).unwrap();

    let items = vec![(
        0_i64,
        TurnItem::AssistantText {
            id: "msg-final".into(),
            text: "persisted final reply".into(),
            created_at: 150,
        },
    )];
    store
        .persist_turn_checkpoint(
            thread.id,
            &TurnFlushBatch {
                turn_id,
                status: TurnStatus::Completed,
                error: None,
                failure: None,
                completed_at: Some(160),
                items: &items,
                plan: None,
            },
            2,
            160,
        )
        .unwrap();

    // Case 1: stale in-memory live turn from seq 1 while DB is at seq 2.
    let stale_snap = store
        .snapshot_page(
            thread.id,
            Vec::new(),
            Some(LiveTurnOverlay {
                turn: &initial,
                mem_seq: Some(1),
            }),
            HistoryPagePolicy::default(),
        )
        .unwrap();
    assert_eq!(stale_snap.turns.len(), 1);
    assert_eq!(stale_snap.turns[0].status, TurnStatus::Completed);
    assert_eq!(stale_snap.turns[0].response, "persisted final reply");

    // Case 2: even at matching seq 2, a stale non-terminal `live_turn` must not overwrite terminal DB state.
    let terminal_snap = store
        .snapshot_page(
            thread.id,
            Vec::new(),
            Some(LiveTurnOverlay {
                turn: &initial,
                mem_seq: Some(2),
            }),
            HistoryPagePolicy::default(),
        )
        .unwrap();
    assert_eq!(terminal_snap.turns.len(), 1);
    assert_eq!(terminal_snap.turns[0].status, TurnStatus::Completed);
    assert_eq!(terminal_snap.turns[0].response, "persisted final reply");
}

/// Verifies `batch_load_assistant_bodies` isolates `(thread_id, turn_id)` lookups across threads
/// for both FTS5 trigram queries and 1-2 character short scans.
#[test]
fn search_assistant_bodies_isolated_by_thread_id() {
    let dir = tempfile::tempdir().unwrap();
    let (mut store, _) = Store::open(&dir.path().join("agent.sqlite3")).unwrap();
    let ws = CanonicalWorkspace {
        path: PathBuf::from("/virtual/search-iso"),
        path_str: "/virtual/search-iso".into(),
        identity_key: "/virtual/search-iso".into(),
        name: "search-iso".into(),
    };
    let mut thread_a = sample_thread(ws.path.clone(), "codex");
    let mut thread_b = sample_thread(ws.path.clone(), "codex");
    store
        .insert_thread_with_workspace(Some(&ws), &mut thread_a, 100)
        .unwrap();
    store
        .insert_thread_with_workspace(Some(&ws), &mut thread_b, 200)
        .unwrap();

    for (thread, body) in [
        (&thread_a, "QxSeekMarker exclusive-alpha-payload"),
        (&thread_b, "QxSeekMarker exclusive-beta-payload"),
    ] {
        let turn_id = Uuid::new_v4();
        let turn = Turn {
            id: turn_id,
            kind: crate::session_ops::TurnKind::Standard,
            ordinal: 1,
            instance_id: Some("codex".into()),
            provider: Some("codex".into()),
            model_id: None,
            prompt: "ask".into(),
            response: String::new(),
            status: TurnStatus::Starting,
            permission_mode: PermissionMode::ReadOnly,
            attachments: Vec::new(),
            references: Vec::new(),
            skills: Vec::new(),
            error: None,
            items: Vec::new(),
            failure: None,
            checkpoint: None,
            started_at: 100,
            completed_at: None,
        };
        store.insert_turn(thread.id, &turn, 1, 100).unwrap();
        let items = vec![(
            0_i64,
            TurnItem::AssistantText {
                id: format!("asst-{turn_id}"),
                text: body.into(),
                created_at: 110,
            },
        )];
        store
            .persist_turn_checkpoint(
                thread.id,
                &TurnFlushBatch {
                    turn_id,
                    status: TurnStatus::Completed,
                    error: None,
                    failure: None,
                    completed_at: Some(120),
                    items: &items,
                    plan: None,
                },
                2,
                120,
            )
            .unwrap();
    }

    for query in ["SeekMarker", "Qx"] {
        let res = store
            .search_threads_with_policy(
                &ThreadSearchQuery {
                    query: query.into(),
                    workspace_id: None,
                    limit: None,
                    include_archived: false,
                },
                SearchPolicy::default(),
            )
            .unwrap();
        assert_eq!(res.hits.len(), 2, "expected 2 hits for `{query}`");
        let hit_a = res
            .hits
            .iter()
            .find(|h| h.thread_id == thread_a.id)
            .expect("hit for thread_a");
        let hit_b = res
            .hits
            .iter()
            .find(|h| h.thread_id == thread_b.id)
            .expect("hit for thread_b");
        assert!(hit_a.snippet.contains("exclusive-alpha-payload"));
        assert!(!hit_a.snippet.contains("exclusive-beta-payload"));
        assert!(hit_b.snippet.contains("exclusive-beta-payload"));
        assert!(!hit_b.snippet.contains("exclusive-alpha-payload"));
    }
}

/// Verifies storage boundary guards: partial unique index plan for native session lookup,
/// NUL stripping in search normalization, non-empty `bind_session`, non-blank trust revoke key,
/// and zero-parameter `reclaim_freed_pages`.
#[test]
fn enforces_storage_index_plan_and_input_boundaries() {
    let dir = tempfile::tempdir().unwrap();
    let (mut store, _) = Store::open(&dir.path().join("agent.sqlite3")).unwrap();
    let ws = CanonicalWorkspace {
        path: PathBuf::from("/virtual/bounds"),
        path_str: "/virtual/bounds".into(),
        identity_key: "/virtual/bounds".into(),
        name: "bounds".into(),
    };
    let mut thread = sample_thread(ws.path.clone(), "codex");
    store
        .insert_thread_with_workspace(Some(&ws), &mut thread, 100)
        .unwrap();

    // Partial unique index must be selected for native session ownership lookups.
    let plan: String = store
        .connection
        .query_row(
            "EXPLAIN QUERY PLAN
             SELECT id, archived_at FROM threads
             WHERE instance_id = ? AND native_session_id = ? AND native_session_id IS NOT NULL LIMIT 1",
            rusqlite::params!["codex", "sess-1"],
            |row| row.get::<_, String>(3),
        )
        .unwrap();
    assert!(
        plan.contains("uq_threads_native_session"),
        "expected partial unique index in query plan, got: {plan}"
    );
    assert!(
        store
            .find_native_session_owner("codex", "")
            .unwrap()
            .is_none()
    );

    // Blank native_session_id must be rejected on bind.
    assert!(
        store
            .bind_session_and_upsert_cursor(thread.id, "   ", None, 100)
            .is_err()
    );

    // Zero batch/page vacuum args return Ok(0) immediately without error.
    assert_eq!(store.reclaim_freed_pages(0, 4).unwrap(), 0);
    assert_eq!(store.reclaim_freed_pages(512, 0).unwrap(), 0);

    // NUL bytes in search queries are stripped before FTS5 execution.
    assert_eq!(
        search::matching::normalize_search_query("abc\0def"),
        "abcdef"
    );
    let _ = store
        .search_threads_with_policy(
            &ThreadSearchQuery {
                query: "abc\0def".into(),
                workspace_id: None,
                limit: None,
                include_archived: false,
            },
            SearchPolicy::default(),
        )
        .unwrap();
}

/// Verifies disk-backed `StoreHandle` enforces ADR 0003 memory caps on both writer and WAL read pool
/// and supports idle `PRAGMA shrink_memory`.
#[tokio::test]
async fn store_handle_enforces_memory_pragmas_on_writer_and_read_pool() {
    let dir = tempfile::tempdir().unwrap();
    let db_path = dir.path().join("pragmas.sqlite3");
    let (handle, _) = StoreHandle::open(&db_path).unwrap();

    let (w_cache, w_mmap, w_journal): (i64, i64, i64) = handle
        .write(|s| {
            let cache: i64 = s
                .connection
                .pragma_query_value(None, "cache_size", |r| r.get(0))?;
            let mmap: i64 = s
                .connection
                .pragma_query_value(None, "mmap_size", |r| r.get(0))?;
            let journal: i64 =
                s.connection
                    .pragma_query_value(None, "journal_size_limit", |r| r.get(0))?;
            Ok((cache, mmap, journal))
        })
        .await
        .unwrap();
    assert_eq!(w_cache, -16384);
    assert_eq!(w_mmap, 0);
    assert_eq!(w_journal, 67_108_864);

    let (r_cache, r_mmap): (i64, i64) = handle
        .read(|s| {
            let cache: i64 = s
                .connection
                .pragma_query_value(None, "cache_size", |r| r.get(0))?;
            let mmap: i64 = s
                .connection
                .pragma_query_value(None, "mmap_size", |r| r.get(0))?;
            Ok((cache, mmap))
        })
        .await
        .unwrap();
    assert_eq!(r_cache, -16384);
    assert_eq!(r_mmap, 0);

    handle.shrink_memory().await.unwrap();
    handle.release_handles().await.unwrap();
}

/// Verifies `persist_turn_checkpoint` skips FTS5 `DOC_KIND_ASSISTANT` delete/rewrite when the
/// checkpoint carries only tool-call or status updates, and re-indexes once `AssistantText` changes.
#[test]
fn persist_turn_checkpoint_skips_fts5_rewrite_without_assistant_text_delta() {
    let dir = tempfile::tempdir().unwrap();
    let (mut store, _) = Store::open(&dir.path().join("fts-dirty.sqlite3")).unwrap();
    let ws = CanonicalWorkspace {
        path: PathBuf::from("/virtual/fts-dirty"),
        path_str: "/virtual/fts-dirty".into(),
        identity_key: "/virtual/fts-dirty".into(),
        name: "fts-dirty".into(),
    };
    let mut thread = sample_thread(ws.path.clone(), "codex");
    store
        .insert_thread_with_workspace(Some(&ws), &mut thread, 100)
        .unwrap();

    let turn_id = Uuid::new_v4();
    let turn = Turn {
        id: turn_id,
        kind: crate::session_ops::TurnKind::Standard,
        ordinal: 1,
        instance_id: Some("codex".into()),
        provider: Some("codex".into()),
        model_id: None,
        prompt: "run diagnostics".into(),
        response: String::new(),
        status: TurnStatus::Starting,
        permission_mode: PermissionMode::ReadOnly,
        attachments: Vec::new(),
        references: Vec::new(),
        skills: Vec::new(),
        error: None,
        items: Vec::new(),
        failure: None,
        checkpoint: None,
        started_at: 100,
        completed_at: None,
    };
    store.insert_turn(thread.id, &turn, 1, 100).unwrap();

    // Seed initial assistant text so its `DOC_KIND_ASSISTANT` FTS5 row exists.
    let initial_asst = vec![(
        0_i64,
        TurnItem::AssistantText {
            id: format!("asst-{turn_id}"),
            text: "initial assistant prose".into(),
            created_at: 110,
        },
    )];
    store
        .persist_turn_checkpoint(
            thread.id,
            &TurnFlushBatch {
                turn_id,
                status: TurnStatus::Running,
                error: None,
                failure: None,
                completed_at: None,
                items: &initial_asst,
                plan: None,
            },
            2,
            110,
        )
        .unwrap();

    // Replace the assistant FTS5 row with a sentinel token; any unintended FTS5 delete/rewrite would erase it.
    let doc_id: i64 = store
        .connection
        .query_row(
            "SELECT id FROM thread_search_docs
             WHERE thread_id = ? AND turn_id = ? AND doc_kind = 'assistant'",
            rusqlite::params![thread.id, turn_id],
            |row| row.get(0),
        )
        .unwrap();
    store
        .connection
        .execute(
            "DELETE FROM thread_search_fts WHERE rowid = ?",
            rusqlite::params![doc_id],
        )
        .unwrap();
    store
        .connection
        .execute(
            "INSERT INTO thread_search_fts(rowid, body) VALUES (?, ?)",
            rusqlite::params![doc_id, "sentinel_fts_marker"],
        )
        .unwrap();

    // Tool-call-only checkpoint must leave the FTS5 assistant row untouched.
    let tool_only = vec![(
        1_i64,
        TurnItem::ToolCall {
            id: "tool-1".into(),
            call_id: "call-1".into(),
            tool_kind: pamu_provider_api::ToolKind::Command,
            tool_name: "shell".into(),
            title: "Run tests".into(),
            status: pamu_provider_api::ToolCallStatus::Running,
            command: Some("cargo test".into()),
            input: Some("cargo test".into()),
            input_truncated: false,
            output: Some("ok".into()),
            output_spans: Vec::new(),
            output_truncated: false,
            result: None,
            result_truncated: false,
            error: None,
            exit_code: None,
            has_more_detail: false,
            started_at: 120,
            completed_at: None,
        },
    )];
    store
        .persist_turn_checkpoint(
            thread.id,
            &TurnFlushBatch {
                turn_id,
                status: TurnStatus::Running,
                error: None,
                failure: None,
                completed_at: None,
                items: &tool_only,
                plan: None,
            },
            3,
            120,
        )
        .unwrap();

    // Status-only checkpoint (no items) must also leave the FTS5 assistant row untouched.
    store
        .persist_turn_checkpoint(
            thread.id,
            &TurnFlushBatch {
                turn_id,
                status: TurnStatus::Running,
                error: None,
                failure: None,
                completed_at: None,
                items: &[],
                plan: None,
            },
            4,
            130,
        )
        .unwrap();

    let sentinel_hits: i64 = store
        .connection
        .query_row(
            "SELECT COUNT(*) FROM thread_search_fts WHERE thread_search_fts MATCH 'sentinel_fts_marker'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(
        sentinel_hits, 1,
        "tool-only and status-only checkpoints must not delete or rewrite assistant FTS5 rows"
    );

    // Updating AssistantText must rewrite the FTS5 row with the fresh text.
    let updated_asst = vec![(
        0_i64,
        TurnItem::AssistantText {
            id: format!("asst-{turn_id}"),
            text: "final_reindexed_answer".into(),
            created_at: 110,
        },
    )];
    store
        .persist_turn_checkpoint(
            thread.id,
            &TurnFlushBatch {
                turn_id,
                status: TurnStatus::Completed,
                error: None,
                failure: None,
                completed_at: Some(140),
                items: &updated_asst,
                plan: None,
            },
            5,
            140,
        )
        .unwrap();

    let sentinel_after: i64 = store
        .connection
        .query_row(
            "SELECT COUNT(*) FROM thread_search_fts WHERE thread_search_fts MATCH 'sentinel_fts_marker'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(sentinel_after, 0);
    let updated_hits: i64 = store
        .connection
        .query_row(
            "SELECT COUNT(*) FROM thread_search_fts WHERE thread_search_fts MATCH 'final_reindexed_answer'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(updated_hits, 1);
}

/// Verifies `search_via_short_scan` paginates in 256-row keyset batches and exits as soon as
/// `candidate_limit` is met without loading `turn_items` from older untouched batches.
#[test]
fn short_scan_batches_256_rows_and_exits_early_without_reading_older_turn_items() {
    let dir = tempfile::tempdir().unwrap();
    let (mut store, _) = Store::open(&dir.path().join("short-scan-batch.sqlite3")).unwrap();
    let ws = CanonicalWorkspace {
        path: PathBuf::from("/virtual/short-batch"),
        path_str: "/virtual/short-batch".into(),
        identity_key: "/virtual/short-batch".into(),
        name: "short-batch".into(),
    };
    let mut thread_old = sample_thread(ws.path.clone(), "codex");
    let mut thread_new = sample_thread(ws.path.clone(), "codex");
    store
        .insert_thread_with_workspace(Some(&ws), &mut thread_old, 100)
        .unwrap();
    store
        .insert_thread_with_workspace(Some(&ws), &mut thread_new, 200)
        .unwrap();

    let insert_matching_turns = |store: &mut Store, thread_id: Uuid, count: usize, base_ts: i64| {
        for idx in 0..count {
            let turn_id = Uuid::new_v4();
            let ts = base_ts + idx as i64;
            let turn = Turn {
                id: turn_id,
                kind: crate::session_ops::TurnKind::Standard,
                ordinal: (idx + 1) as u32,
                instance_id: Some("codex".into()),
                provider: Some("codex".into()),
                model_id: None,
                prompt: format!("prompt {idx}"),
                response: String::new(),
                status: TurnStatus::Starting,
                permission_mode: PermissionMode::ReadOnly,
                attachments: Vec::new(),
                references: Vec::new(),
                skills: Vec::new(),
                error: None,
                items: Vec::new(),
                failure: None,
                checkpoint: None,
                started_at: ts,
                completed_at: None,
            };
            store.insert_turn(thread_id, &turn, ts, ts).unwrap();
            let items = vec![(
                0_i64,
                TurnItem::AssistantText {
                    id: format!("asst-{turn_id}"),
                    text: format!("match zx token payload {idx}"),
                    created_at: ts,
                },
            )];
            store
                .persist_turn_checkpoint(
                    thread_id,
                    &TurnFlushBatch {
                        turn_id,
                        status: TurnStatus::Completed,
                        error: None,
                        failure: None,
                        completed_at: Some(ts),
                        items: &items,
                        plan: None,
                    },
                    ts + 1,
                    ts,
                )
                .unwrap();
        }
    };

    // 200 older turns (400 docs) on thread_old, followed by 150 newest turns (300 docs) on thread_new
    // so the newest 256-doc batch consists exclusively of thread_new rows.
    insert_matching_turns(&mut store, thread_old.id, 200, 1_000);
    insert_matching_turns(&mut store, thread_new.id, 150, 10_000);

    // Shadow main.turn_items with a TEMP VIEW that returns a BLOB for thread_old rows so any
    // query reading thread_old's assistant bodies fails with InvalidColumnType(Blob).
    let old_id_hex = thread_old.id.simple().to_string();
    store
        .connection
        .execute_batch(&format!(
            "CREATE TEMP VIEW turn_items AS
             SELECT turn_id, id, ordinal, kind, status,
                    CASE WHEN turn_id IN (SELECT id FROM main.turns WHERE thread_id = X'{old_id_hex}')
                         THEN X'DEADBEEF' ELSE payload_json END AS payload_json,
                    created_at, completed_at
             FROM main.turn_items;"
        ))
        .unwrap();

    // Candidate limit 50 is satisfied inside batch #1 (newest 256 docs on thread_new), so
    // thread_old's turn_items are never queried.
    let res = store
        .search_threads_with_policy(
            &ThreadSearchQuery {
                query: "zx".into(),
                workspace_id: None,
                limit: Some(50),
                include_archived: false,
            },
            SearchPolicy {
                candidate_limit: 50,
                short_scan_limit: 1_000,
                snippet_max_chars: 120,
                ..SearchPolicy::default()
            },
        )
        .unwrap();
    assert_eq!(res.mode, ThreadSearchMode::ShortScan);
    assert!(res.truncated);
    assert_eq!(res.hits.len(), 50);
    assert!(res.hits.iter().all(|hit| hit.thread_id == thread_new.id));

    // Confirm the TEMP VIEW trap is genuinely active when scanning past batch #1 into thread_old.
    let overflow_err = store
        .search_threads_with_policy(
            &ThreadSearchQuery {
                query: "zx".into(),
                workspace_id: None,
                limit: Some(200),
                include_archived: false,
            },
            SearchPolicy {
                candidate_limit: 200,
                short_scan_limit: 1_000,
                snippet_max_chars: 120,
                ..SearchPolicy::default()
            },
        )
        .unwrap_err();
    assert!(
        overflow_err
            .to_string()
            .contains("Invalid column type Blob")
            || format!("{overflow_err:?}").contains("Blob"),
        "expected Blob trap error when scanning into older batch, got: {overflow_err:?}"
    );
}

/// Verifies merging two workspaces in `relocate_workspace` preserves `auto_run_worktree_setup`
/// and extension overrides from both workspaces, resolving key conflicts by newest `updated_at`.
#[test]
fn relocate_workspace_merge_preserves_overrides_and_auto_run_setup() {
    use crate::extensions::WorkspaceExtensionKind;

    let dir = tempfile::tempdir().unwrap();
    let (mut store, _) = Store::open(&dir.path().join("relocate-merge.sqlite3")).unwrap();
    let src_ws = CanonicalWorkspace {
        path: PathBuf::from("/virtual/src-ws"),
        path_str: "/virtual/src-ws".into(),
        identity_key: "/virtual/src-ws".into(),
        name: "src-ws".into(),
    };
    let dst_ws = CanonicalWorkspace {
        path: PathBuf::from("/virtual/dst-ws"),
        path_str: "/virtual/dst-ws".into(),
        identity_key: "/virtual/dst-ws".into(),
        name: "dst-ws".into(),
    };
    let src_id = store.upsert_workspace(&src_ws, 100).unwrap().id;
    let dst_id = store.upsert_workspace(&dst_ws, 100).unwrap().id;
    assert!(!store.workspace(src_id).unwrap().auto_run_worktree_setup);
    assert!(
        store
            .update_workspace_auto_run_worktree_setup(src_id, true)
            .unwrap()
            .auto_run_worktree_setup
    );

    // Overrides: non-overlapping + both conflict directions.
    store
        .set_workspace_extension_override(
            src_id,
            WorkspaceExtensionKind::Skill,
            "skill-only-src",
            false,
            400,
        )
        .unwrap();
    store
        .set_workspace_extension_override(
            src_id,
            WorkspaceExtensionKind::Skill,
            "skill-src-wins",
            false,
            700,
        )
        .unwrap();
    store
        .set_workspace_extension_override(
            dst_id,
            WorkspaceExtensionKind::Skill,
            "skill-src-wins",
            true,
            300,
        )
        .unwrap();
    store
        .set_workspace_extension_override(
            src_id,
            WorkspaceExtensionKind::Skill,
            "skill-dst-wins",
            false,
            250,
        )
        .unwrap();
    store
        .set_workspace_extension_override(
            dst_id,
            WorkspaceExtensionKind::Skill,
            "skill-dst-wins",
            true,
            800,
        )
        .unwrap();

    let relocated = store.relocate_workspace(src_id, &dst_ws, 900).unwrap();
    assert_eq!(relocated.id, dst_id);
    assert!(relocated.auto_run_worktree_setup);

    let overrides = store.list_workspace_extension_overrides(dst_id).unwrap();
    let override_enabled = |key: &str| {
        overrides
            .iter()
            .find(|r| r.extension_key == key)
            .map(|r| r.is_enabled)
    };
    assert_eq!(override_enabled("skill-only-src"), Some(false));
    assert_eq!(override_enabled("skill-src-wins"), Some(false));
    assert_eq!(override_enabled("skill-dst-wins"), Some(true));
}

/// Verifies `find_threads_by_worktree_path` and `has_thread_for_workspace_worktree` match a
/// real symlink/junction alias to a stored worktree directory via `dunce::canonicalize`.
#[test]
fn worktree_lookup_matches_symlink_or_junction_alias_via_canonicalize() {
    let dir = tempfile::tempdir().unwrap();
    let (mut store, _) = Store::open(&dir.path().join("wt-alias.sqlite3")).unwrap();
    let ws_dir = dir.path().join("repo");
    let real_wt = dir.path().join("wt-real");
    let alias_wt = dir.path().join("wt-alias");
    std::fs::create_dir_all(&ws_dir).unwrap();
    std::fs::create_dir_all(&real_wt).unwrap();
    #[cfg(windows)]
    {
        if std::os::windows::fs::symlink_dir(&real_wt, &alias_wt).is_err() {
            pamu_platform::process::create_windows_junction(&alias_wt, &real_wt)
                .expect("create junction for worktree alias test");
        }
    }
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(&real_wt, &alias_wt)
            .expect("create symlink for worktree alias test");
    }

    let ws = crate::workspace::canonicalize_local_workspace(&ws_dir).unwrap();
    let real_wt_canon = dunce::canonicalize(&real_wt).unwrap();
    let mut thread = sample_thread(ws.path.clone(), "codex");
    thread.worktree_path = Some(real_wt_canon.clone());
    store
        .insert_thread_with_workspace(Some(&ws), &mut thread, 100)
        .unwrap();
    let workspace_id = thread.workspace_id.unwrap();

    let found: Vec<Uuid> = store
        .find_threads_by_worktree_path(&alias_wt)
        .unwrap()
        .into_iter()
        .map(|t| t.id)
        .collect();
    assert_eq!(found, vec![thread.id]);
    assert!(
        store
            .has_thread_for_workspace_worktree(workspace_id, &alias_wt)
            .unwrap()
    );
}

/// Verifies `list_workspace_extension_overrides` maps malformed enum/column decode to
/// `InvalidConfig` while propagating SQLite query failures as `RuntimeError::Storage`.
#[test]
fn list_workspace_extension_overrides_distinguishes_corrupt_rows_from_sqlite_errors() {
    use crate::ExtensionsError;

    let dir = tempfile::tempdir().unwrap();
    let (mut store, _) = Store::open(&dir.path().join("override-errors.sqlite3")).unwrap();
    let ws = CanonicalWorkspace {
        path: PathBuf::from("/virtual/override-err"),
        path_str: "/virtual/override-err".into(),
        identity_key: "/virtual/override-err".into(),
        name: "override-err".into(),
    };
    let ws_id = store.upsert_workspace(&ws, 100).unwrap().id;

    store
        .connection
        .execute_batch("PRAGMA ignore_check_constraints = ON;")
        .unwrap();
    store
        .connection
        .execute(
            "INSERT INTO workspace_extension_overrides
             (workspace_id, extension_kind, extension_key, is_enabled, updated_at)
             VALUES (?, 'bogus_kind', 'srv', 1, 100)",
            rusqlite::params![ws_id],
        )
        .unwrap();
    store
        .connection
        .execute_batch("PRAGMA ignore_check_constraints = OFF;")
        .unwrap();
    let corrupt_err = store
        .list_workspace_extension_overrides(ws_id)
        .expect_err("bogus kind must fail as InvalidConfig");
    assert!(matches!(
        corrupt_err,
        crate::RuntimeError::Extensions(ExtensionsError::InvalidConfig(_))
    ));

    store
        .connection
        .execute_batch("DROP TABLE workspace_extension_overrides;")
        .unwrap();
    let storage_err = store
        .list_workspace_extension_overrides(ws_id)
        .expect_err("missing table must fail as RuntimeError::Storage");
    assert!(matches!(storage_err, crate::RuntimeError::Storage(_)));
}

/// Verifies `prepare_database_restore` rejects a small (`<= 1 GiB`) live database whose
/// `PRAGMA user_version` exceeds `CURRENT_SCHEMA_VERSION` before host shutdown/commit.
#[test]
fn prepare_database_restore_rejects_small_live_db_with_higher_schema_version_pre_shutdown() {
    use crate::StorageError;

    let dir = tempfile::tempdir().unwrap();
    let live_db = dir.path().join("live.sqlite3");
    let snap_db = dir.path().join("snapshot.sqlite3");

    {
        let (store, _) = Store::open(&snap_db).unwrap();
        drop(store);
    }
    {
        let (store, _) = Store::open(&live_db).unwrap();
        store
            .connection
            .pragma_update(None, "user_version", CURRENT_SCHEMA_VERSION + 5)
            .unwrap();
    }

    let err = match prepare_database_restore(&live_db, &snap_db) {
        Ok(_) => panic!("small live DB with higher user_version must reject during prepare"),
        Err(err) => err,
    };
    assert!(
        matches!(err, StorageError::UnsupportedDatabaseVersion),
        "expected UnsupportedDatabaseVersion, got: {err:?}"
    );
}

/// Verifies `list_auto_archive_candidate_ids` enforces its upper bound and excludes pinned,
/// archived, and recent rows, and that `archive_thread_if_inactive` re-checks all predicates.
#[test]
fn auto_archive_candidate_query_and_conditional_archive_enforce_bounds_and_guards() {
    use crate::host_contracts::AUTO_ARCHIVE_MAX_BATCH_THREADS;

    let dir = tempfile::tempdir().unwrap();
    let (mut store, _) = Store::open(&dir.path().join("auto-archive.sqlite3")).unwrap();
    let ws = CanonicalWorkspace {
        path: PathBuf::from("/virtual/auto-archive"),
        path_str: "/virtual/auto-archive".into(),
        identity_key: "/virtual/auto-archive".into(),
        name: "auto-archive".into(),
    };
    let ws_id = store.upsert_workspace(&ws, 100).unwrap().id;
    let cutoff = 10_000_i64;

    // Insert more aged candidates than AUTO_ARCHIVE_MAX_BATCH_THREADS to verify hard limit.
    let mut created_ids = Vec::new();
    for idx in 0..(AUTO_ARCHIVE_MAX_BATCH_THREADS + 3) {
        let id = Uuid::new_v4();
        let mut thread = Thread {
            id,
            workspace_id: Some(ws_id),
            workspace: ws.path.clone(),
            worktree_path: None,
            worktree_branch: None,
            execution_root_available: true,
            provider: ProviderLaunchSpec::new("codex"),
            instance_id: "codex".into(),
            instance_display_name: None,
            instance_accent_color: None,
            instance_deleted: false,
            title: Some(format!("t-{idx}")),
            is_title_locked: false,
            native_session_id: None,
            forked_from_thread_id: None,
            forked_from_turn_id: None,
            forked_from_turn_ordinal: None,
            side_chat_parent_thread_id: None,
            origin: crate::model::ThreadOrigin::Desktop,
            mcp_caller_label: None,
            mcp_parent_thread_id: None,
            import_source_provider_id: None,
            is_import_history_truncated: false,
            imported_at: None,
            context_usage: None,
            is_context_usage_pending: false,
            permission_mode: PermissionMode::ReadOnly,
            model_id: None,
            reasoning_effort: None,
            pinned_at: None,
            archived_at: None,
            tags: Vec::new(),
            created_at: idx as i64,
            updated_at: idx as i64,
        };
        store
            .insert_thread_with_workspace(None, &mut thread, idx as i64)
            .unwrap();
        created_ids.push(id);
    }

    let pinned_id = created_ids[0];
    let recent_id = created_ids[1];
    store.set_thread_pinned(pinned_id, Some(500), 1).unwrap();
    store
        .connection
        .execute(
            "UPDATE threads SET updated_at = ?1 WHERE id = ?2",
            rusqlite::params![cutoff, recent_id],
        )
        .unwrap();

    let candidates = store
        .list_auto_archive_candidate_ids(cutoff, AUTO_ARCHIVE_MAX_BATCH_THREADS)
        .unwrap();
    assert_eq!(candidates.len(), AUTO_ARCHIVE_MAX_BATCH_THREADS);
    assert!(!candidates.contains(&pinned_id));
    assert!(!candidates.contains(&recent_id));

    assert!(
        store
            .archive_thread_if_inactive(pinned_id, cutoff, cutoff + 1, 2)
            .unwrap()
            .is_none()
    );
    assert!(
        store
            .archive_thread_if_inactive(recent_id, cutoff, cutoff + 1, 2)
            .unwrap()
            .is_none()
    );
    let target_id = candidates[0];
    let archived = store
        .archive_thread_if_inactive(target_id, cutoff, cutoff + 10, 2)
        .unwrap()
        .expect("old unpinned candidate should archive");
    assert_eq!(archived.archived_at, Some(cutoff + 10));
    assert!(archived.updated_at < cutoff);
    assert!(
        store
            .archive_thread_if_inactive(target_id, cutoff, cutoff + 20, 3)
            .unwrap()
            .is_none()
    );

    // Verify archived threads reject late turn inserts at the SQLite boundary.
    let late_turn = Turn {
        id: Uuid::new_v4(),
        kind: crate::session_ops::TurnKind::Standard,
        ordinal: 1,
        instance_id: Some("codex".into()),
        provider: Some("codex".into()),
        model_id: None,
        prompt: "late turn".into(),
        response: String::new(),
        status: TurnStatus::Starting,
        permission_mode: PermissionMode::ReadOnly,
        attachments: Vec::new(),
        references: Vec::new(),
        skills: Vec::new(),
        error: None,
        items: Vec::new(),
        failure: None,
        checkpoint: None,
        started_at: cutoff + 30,
        completed_at: None,
    };
    let err = store
        .insert_turn(target_id, &late_turn, 4, cutoff + 30)
        .unwrap_err();
    assert!(matches!(
        err,
        RuntimeError::Core(crate::error::RuntimeCoreError::ArchivedThreadReadOnly)
    ));
    let turn_count: i64 = store
        .connection
        .query_row(
            "SELECT COUNT(*) FROM turns WHERE thread_id = ?1",
            [target_id],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(turn_count, 0);
}

/// Verifies databases missing any baseline table fail closed on both `validate_restore_snapshot`
/// and `Store::open` without recreating or mutating tables.
#[test]
fn missing_baseline_table_fails_closed_on_open_and_snapshot_validation() {
    use crate::{StorageError, storage::backup::BackupValidationErrorKind};

    let dir = tempfile::tempdir().unwrap();
    let db_path = dir.path().join("incomplete.sqlite3");
    let (store, _) = Store::open(&db_path).unwrap();
    store
        .connection
        .execute_batch("DROP TABLE thread_drafts;")
        .unwrap();
    drop(store);

    let snap_err = crate::storage::validate_restore_snapshot(&db_path)
        .expect_err("snapshot missing baseline table must fail closed");
    assert!(matches!(
        snap_err,
        StorageError::InvalidBackup(BackupValidationErrorKind::MissingBaselineTables)
    ));

    let open_err = match Store::open(&db_path) {
        Ok(_) => panic!("open missing baseline table must fail closed"),
        Err(err) => err,
    };
    assert!(matches!(
        &open_err,
        RuntimeError::Storage(StorageError::OpenFailed(failure))
            if failure.kind == crate::storage::StorageFailureKind::CorruptDatabase
    ));

    let verify_conn = rusqlite::Connection::open(&db_path).unwrap();
    let table_exists: bool = verify_conn
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'thread_drafts')",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert!(
        !table_exists,
        "Store::open must not recreate missing baseline tables"
    );
}

/// Verifies snapshot validation rejects broken foreign keys via `PRAGMA foreign_key_check`.
#[test]
fn validate_restore_snapshot_rejects_broken_foreign_keys() {
    use crate::{StorageError, storage::backup::BackupValidationErrorKind};

    let dir = tempfile::tempdir().unwrap();
    let snap_path = dir.path().join("broken-fk.sqlite3");
    let (store, _) = Store::open(&snap_path).unwrap();
    store
        .connection
        .execute_batch("PRAGMA foreign_keys = OFF;")
        .unwrap();
    store
        .connection
        .execute(
            "INSERT INTO thread_drafts (thread_id, prompt, references_json, is_truncated, updated_at)
             VALUES (?1, 'orphan', '[]', 0, 100)",
            [Uuid::new_v4()],
        )
        .unwrap();
    store
        .connection
        .execute_batch("PRAGMA foreign_keys = ON;")
        .unwrap();
    drop(store);

    let err = crate::storage::validate_restore_snapshot(&snap_path)
        .expect_err("snapshot with broken FK must fail validation");
    assert!(matches!(
        err,
        StorageError::InvalidBackup(BackupValidationErrorKind::IntegrityCheckFailed)
    ));
}

/// Verifies startup/hot-path queries use partial indexes and turn/thread deletes cascade FTS5 rows via trigger.
#[test]
fn query_plans_use_partial_indexes_and_deletes_cascade_fts_via_trigger() {
    let dir = tempfile::tempdir().unwrap();
    let (mut store, _) = Store::open(&dir.path().join("plans-fts.sqlite3")).unwrap();

    let explain = |sql: &str| -> String {
        store
            .connection
            .prepare(&format!("EXPLAIN QUERY PLAN {sql}"))
            .unwrap()
            .query_map([], |row| row.get::<_, String>(3))
            .unwrap()
            .collect::<Result<Vec<_>, _>>()
            .unwrap()
            .join(" | ")
    };

    assert!(
        explain(
            "SELECT id, thread_id FROM turns WHERE status IN ('starting', 'running', 'stopping')"
        )
        .contains("idx_turns_active_status")
    );
    assert!(
        explain(
            "SELECT turn_id, id FROM turn_items WHERE kind = 'subagent_summary' AND status IN ('pending', 'running', 'waiting', 'idle')"
        )
        .contains("idx_turn_items_open_subagents")
    );
    assert!(
        explain("SELECT turn_id FROM turn_checkpoints WHERE status = 'capturing'")
            .contains("idx_turn_checkpoints_capturing")
    );
    assert!(
        explain("SELECT id FROM scheduled_task_runs WHERE status = 'running'")
            .contains("idx_scheduled_task_runs_running")
    );
    assert!(
        explain("SELECT id FROM scheduled_tasks WHERE last_run_status = 'running'")
            .contains("idx_scheduled_tasks_running")
    );
    assert!(
        explain(
            "SELECT id FROM threads WHERE archived_at IS NULL AND side_chat_parent_thread_id IS NULL ORDER BY pinned_at DESC, updated_at DESC, id DESC"
        )
        .contains("idx_threads_active_list")
    );

    let mut parent = sample_thread(PathBuf::from("/repo/plan"), "claude");
    let parent_id = parent.id;
    store
        .insert_thread_with_workspace(None, &mut parent, 1_000)
        .unwrap();
    let turn_id = Uuid::new_v4();
    let turn = Turn {
        id: turn_id,
        kind: crate::session_ops::TurnKind::Standard,
        ordinal: 1,
        instance_id: Some("claude".into()),
        provider: Some("claude".into()),
        model_id: None,
        prompt: "cascade_turn_fts_needle_xyz".into(),
        response: String::new(),
        status: TurnStatus::Starting,
        permission_mode: PermissionMode::ReadOnly,
        attachments: Vec::new(),
        references: Vec::new(),
        skills: Vec::new(),
        error: None,
        items: Vec::new(),
        failure: None,
        checkpoint: None,
        started_at: 1_000,
        completed_at: None,
    };
    store.insert_turn(parent_id, &turn, 1, 1_000).unwrap();
    assert_eq!(
        store
            .search_fts_thread_ids("cascade_turn_fts_needle_xyz")
            .unwrap(),
        vec![parent_id]
    );
    store.delete_unstarted_turn(parent_id, turn_id).unwrap();
    let remaining_docs: i64 = store
        .connection
        .query_row(
            "SELECT COUNT(*) FROM thread_search_docs WHERE turn_id = ?1",
            [turn_id],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(remaining_docs, 0);
    assert!(
        store
            .search_fts_thread_ids("cascade_turn_fts_needle_xyz")
            .unwrap()
            .is_empty()
    );

    let title_turn = Turn {
        id: Uuid::new_v4(),
        ..turn
    };
    store.insert_turn(parent_id, &title_turn, 1, 1_100).unwrap();
    assert_eq!(
        store
            .search_fts_thread_ids("cascade_turn_fts_needle_xyz")
            .unwrap(),
        vec![parent_id]
    );
    store.delete_thread(parent_id).unwrap();
    assert!(
        store
            .search_fts_thread_ids("cascade_turn_fts_needle_xyz")
            .unwrap()
            .is_empty()
    );
}

/// Verifies side-chat threads stay excluded from primary lists, archive lists, auto-archive scans,
/// and global search, while deleting the parent cascades child rows and FTS5 entries cleanly.
#[test]
fn isolates_side_chat_threads_from_primary_lists_archive_search_and_cascades_delete() {
    let (mut store, _) = Store::open(std::path::Path::new(":memory:")).unwrap();

    let mut parent = sample_thread(PathBuf::from("/repo/main"), "claude");
    let parent_id = parent.id;
    parent.title = Some("Parent roadmap".into());
    store
        .insert_thread_with_workspace(None, &mut parent, 1_000)
        .unwrap();
    store.rename_thread(parent_id, "Parent roadmap", 1).unwrap();

    let mut side = sample_thread(PathBuf::from("/repo/main"), "claude");
    let side_id = side.id;
    side.title = Some("UniqueSideChatNeedle".into());
    side.side_chat_parent_thread_id = Some(parent_id);
    store
        .insert_thread_with_workspace(None, &mut side, 1_500)
        .unwrap();
    store
        .rename_thread(side_id, "UniqueSideChatNeedle", 1)
        .unwrap();

    assert_eq!(
        store
            .list_threads()
            .unwrap()
            .into_iter()
            .map(|t| t.id)
            .collect::<Vec<_>>(),
        vec![parent_id]
    );
    assert_eq!(
        store
            .list_side_chats(parent_id)
            .unwrap()
            .into_iter()
            .map(|t| t.id)
            .collect::<Vec<_>>(),
        vec![side_id]
    );
    assert_eq!(
        store.list_auto_archive_candidate_ids(999_999, 10).unwrap(),
        vec![parent_id]
    );

    let search = store
        .search_threads_with_policy(
            &ThreadSearchQuery {
                query: "UniqueSideChatNeedle".into(),
                workspace_id: None,
                limit: Some(10),
                include_archived: true,
            },
            SearchPolicy::default(),
        )
        .unwrap();
    assert!(search.hits.is_empty());

    store.archive_thread(side_id, 2_000, 2).unwrap();
    let archived_page = store
        .list_archived_threads(&crate::model::ArchivedThreadsQuery::default())
        .unwrap();
    assert!(archived_page.items.is_empty());
    assert_eq!(archived_page.total_count, 0);
    assert!(!archived_page.has_more);

    store.delete_thread(parent_id).unwrap();
    assert!(matches!(
        store.thread(side_id),
        Err(RuntimeError::Core(
            crate::error::RuntimeCoreError::ThreadNotFound
        ))
    ));
    let docs_left: i64 = store
        .connection
        .query_row(
            "SELECT COUNT(*) FROM thread_search_docs WHERE thread_id = ?1",
            [side_id],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(docs_left, 0);
}

/// Verifies `derive_auto_title` extracts clean quote metadata instead of raw `pamu-quote` JSON.
#[test]
fn derive_auto_title_handles_quote_only_and_prefixed_prompts() {
    use super::threads::lifecycle::derive_auto_title;

    assert_eq!(
        derive_auto_title("Check this function\n\n```pamu-quote\n[{\"text\":\"raw\"}]\n```"),
        "Check this function"
    );
    assert_eq!(
        derive_auto_title("```pamu-quote\n[{\"text\":\"quoted   snippet\\nhere\"}]\n```"),
        "quoted snippet here"
    );
    assert_eq!(
        derive_auto_title(
            "```pamu-quote\n[{\"text\":\"slide\",\"pptxElement\":{\"comment\":\"Fix alignment\"}}]\n```"
        ),
        "Fix alignment"
    );
    assert_eq!(
        derive_auto_title(
            "```pamu-quote\n[{\"text\":\"btn\",\"webElement\":{\"tagName\":\"button\",\"selector\":\"#submit\"}}]\n```"
        ),
        "<button> #submit"
    );
}

/// Verifies `update_thread_worktree` updates execution root and branch metadata without wiping
/// parked `thread_session_cursors` rows owned by the thread.
#[test]
fn update_thread_worktree_preserves_parked_session_cursors() {
    let dir = tempfile::tempdir().unwrap();
    let ws_dir = dir.path().join("ws");
    let wt_dir = dir.path().join("wt");
    std::fs::create_dir_all(&ws_dir).unwrap();
    std::fs::create_dir_all(&wt_dir).unwrap();

    let (mut store, _) = Store::open(&dir.path().join("worktree-cursors.sqlite3")).unwrap();
    let ws = canonicalize_local_workspace(&ws_dir).unwrap();
    let mut thread = sample_thread(ws.path.clone(), "claude");
    thread.instance_id = "claude-a".into();
    store
        .insert_thread_with_workspace(Some(&ws), &mut thread, 100)
        .unwrap();
    store
        .bind_session_and_upsert_cursor(thread.id, "claude-session-1", Some("claude:claude-a"), 100)
        .unwrap();

    store
        .connection
        .execute(
            "INSERT INTO thread_session_cursors (
                 thread_id, instance_id, provider_id, continuation_identity,
                 native_session_id, last_seen_turn_ordinal, updated_at
             ) VALUES (?1, 'codex-b', 'codex', 'codex:codex-b', 'codex-session-2', 3, 200)",
            [thread.id],
        )
        .unwrap();

    let updated = store
        .update_thread_worktree(thread.id, &wt_dir, Some(&wt_dir), Some("feat/rebound"), 2)
        .unwrap();
    assert_eq!(updated.worktree_branch.as_deref(), Some("feat/rebound"));

    let cursor_count: i64 = store
        .connection
        .query_row(
            "SELECT COUNT(*) FROM thread_session_cursors WHERE thread_id = ?1",
            [thread.id],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(cursor_count, 2);
}

/// Verifies legacy 18-table databases/snapshots containing `workspace_extension_trusts`
/// and missing `workspaces.auto_run_worktree_setup` are rejected fail-closed.
#[test]
fn rejects_legacy_18_table_db_and_snapshot() {
    let dir = tempfile::tempdir().unwrap();
    let legacy_path = dir.path().join("legacy.sqlite3");
    {
        let (store, _) = Store::open(&legacy_path).unwrap();
        store
            .connection
            .execute_batch(
                "CREATE TABLE workspace_extension_trusts (
                    workspace_id BLOB NOT NULL,
                    extension_kind TEXT NOT NULL,
                    extension_key TEXT NOT NULL,
                    declaration_digest TEXT NOT NULL,
                    granted_at INTEGER NOT NULL,
                    updated_at INTEGER NOT NULL,
                    PRIMARY KEY (workspace_id, extension_kind, extension_key)
                ) WITHOUT ROWID, STRICT;",
            )
            .unwrap();
    }
    let err = Store::open(&legacy_path)
        .err()
        .expect("legacy 18-table DB must be rejected");
    assert!(matches!(
        err,
        RuntimeError::Storage(crate::error::StorageError::InvalidBackup(
            crate::storage::backup::BackupValidationErrorKind::MissingBaselineTables
        )) | RuntimeError::Storage(crate::error::StorageError::OpenFailed(_))
    ));

    let missing_col_path = dir.path().join("missing-col.sqlite3");
    {
        let (store, _) = Store::open(&missing_col_path).unwrap();
        store
            .connection
            .execute_batch("ALTER TABLE workspaces DROP COLUMN auto_run_worktree_setup;")
            .unwrap();
    }
    let col_err = Store::open(&missing_col_path)
        .err()
        .expect("DB missing auto_run_worktree_setup must be rejected");
    assert!(matches!(
        col_err,
        RuntimeError::Storage(crate::error::StorageError::InvalidBackup(
            crate::storage::backup::BackupValidationErrorKind::MissingBaselineTables
        )) | RuntimeError::Storage(crate::error::StorageError::OpenFailed(_))
    ));
}

/// Verifies `thread_drafts.skills` strips `resolved_path`, caps at `MAX_TURN_SKILLS`, and survives
/// `rich_prompt_json` overflow past `MAX_THREAD_DRAFT_BYTES`.
#[test]
fn thread_draft_skills_round_trip_strip_paths_and_survive_rich_overflow() {
    use pamu_provider_api::{MAX_TURN_SKILLS, SkillReference};

    let dir = tempfile::tempdir().unwrap();
    let (mut store, _) = Store::open(&dir.path().join("draft-skills.sqlite3")).unwrap();
    let ws = CanonicalWorkspace {
        path: PathBuf::from("/tmp/draft-skills-ws"),
        path_str: "/tmp/draft-skills-ws".into(),
        identity_key: "/tmp/draft-skills-ws".into(),
        name: "draft-skills-ws".into(),
    };
    let mut thread = sample_thread(ws.path.clone(), "claude");
    store
        .insert_thread_with_workspace(Some(&ws), &mut thread, 100)
        .unwrap();

    let skills: Vec<SkillReference> = (0..(MAX_TURN_SKILLS + 4))
        .map(|idx| SkillReference {
            name: format!("skill-{idx}"),
            path: Some(format!(".agents/skills/skill-{idx}/SKILL.md")),
            resolved_path: Some(format!("/host/abs/skill-{idx}/SKILL.md")),
            user_invocation_only: idx % 2 == 0,
        })
        .collect();
    let oversized_rich = format!(r#"{{"pad":"{}"}}"#, "x".repeat(MAX_THREAD_DRAFT_BYTES));
    let saved = store
        .upsert_thread_draft(
            thread.id,
            "use skills",
            Some(&oversized_rich),
            &[],
            &skills,
            200,
        )
        .unwrap();
    assert!(saved.is_truncated);
    assert_eq!(saved.rich_prompt_json, None);
    assert_eq!(saved.skills.len(), MAX_TURN_SKILLS);
    assert!(saved.skills.iter().all(|s| s.resolved_path.is_none()));

    let reloaded = store.get_thread_draft(thread.id).unwrap().unwrap();
    assert_eq!(reloaded.skills, saved.skills);
    assert_eq!(reloaded.rich_prompt_json, None);
}

/// Verifies oversized (>256 KiB) drafts reserve bounded metadata budget for workspace references
/// and skills before truncating body text, clearing `rich_prompt_json` whenever body is truncated.
#[test]
fn thread_draft_reserves_bounded_metadata_budget_before_body_truncation() {
    use pamu_provider_api::{SkillReference, WorkspaceReference, WorkspaceReferenceKind};

    let dir = tempfile::tempdir().unwrap();
    let (mut store, _) = Store::open(&dir.path().join("draft-meta-reserve.sqlite3")).unwrap();
    let ws = CanonicalWorkspace {
        path: PathBuf::from("/tmp/draft-meta-ws"),
        path_str: "/tmp/draft-meta-ws".into(),
        identity_key: "/tmp/draft-meta-ws".into(),
        name: "draft-meta-ws".into(),
    };
    let mut thread = sample_thread(ws.path.clone(), "claude");
    store
        .insert_thread_with_workspace(Some(&ws), &mut thread, 100)
        .unwrap();

    let refs = vec![WorkspaceReference {
        relative_path: "src/main.rs".into(),
        label: "main.rs".into(),
        kind: WorkspaceReferenceKind::File,
    }];
    let skills = vec![SkillReference {
        name: "tdd".into(),
        path: Some(".agents/skills/tdd/SKILL.md".into()),
        resolved_path: Some("/abs/tdd/SKILL.md".into()),
        user_invocation_only: false,
    }];
    let huge_body = "中".repeat(MAX_THREAD_DRAFT_BYTES / 3 + 200);
    let saved = store
        .upsert_thread_draft(
            thread.id,
            &huge_body,
            Some(r#"{"root":{"children":[]}}"#),
            &refs,
            &skills,
            200,
        )
        .unwrap();

    let expected_skills = vec![SkillReference {
        name: "tdd".into(),
        path: Some(".agents/skills/tdd/SKILL.md".into()),
        resolved_path: None,
        user_invocation_only: false,
    }];
    let refs_bytes = serde_json::to_string(&refs).unwrap().len();
    let skills_bytes = serde_json::to_string(&expected_skills).unwrap().len();
    assert!(saved.is_truncated);
    assert_eq!(saved.rich_prompt_json, None);
    assert_eq!(saved.references, refs);
    assert_eq!(saved.skills, expected_skills);
    assert!(saved.prompt.len() + refs_bytes + skills_bytes <= MAX_THREAD_DRAFT_BYTES);
    assert!(saved.prompt.len() > MAX_THREAD_DRAFT_BYTES - refs_bytes - skills_bytes - 4);

    let reloaded = store.get_thread_draft(thread.id).unwrap().unwrap();
    assert_eq!(reloaded, saved);

    // Pathological >64 KiB references alongside an oversized body must remain bounded at <=64 KiB
    // so body retains >=192 KiB and total payload stays <=256 KiB.
    let huge_refs: Vec<WorkspaceReference> = (0..400)
        .map(|idx| WorkspaceReference {
            relative_path: format!("dir/{}file-{idx}.rs", "segment/".repeat(25)),
            label: format!("file-{idx}.rs"),
            kind: WorkspaceReferenceKind::File,
        })
        .collect();
    let bounded = store
        .upsert_thread_draft(
            thread.id,
            &huge_body,
            Some(r#"{"root":{}}"#),
            &huge_refs,
            &skills,
            300,
        )
        .unwrap();
    let kept_refs_bytes = if bounded.references.is_empty() {
        0
    } else {
        serde_json::to_string(&bounded.references).unwrap().len()
    };
    let kept_skills_bytes = if bounded.skills.is_empty() {
        0
    } else {
        serde_json::to_string(&bounded.skills).unwrap().len()
    };
    assert!(bounded.is_truncated);
    assert_eq!(bounded.rich_prompt_json, None);
    assert!(!bounded.references.is_empty());
    assert!(kept_refs_bytes + kept_skills_bytes <= 64 * 1024);
    assert!(bounded.prompt.len() >= 192 * 1024 - 4);
    assert!(bounded.prompt.len() + kept_refs_bytes + kept_skills_bytes <= MAX_THREAD_DRAFT_BYTES);
}

/// Verifies `thread_queued_followups` 64-item bound, reorder, cold-restart pause reconciliation,
/// atomic `insert_turn_and_delete_followup`, and cascade deletion.
#[test]
fn thread_queued_followups_enforce_cap_reorder_restart_pause_and_cascade() {
    use crate::error::RuntimeCoreError;
    use crate::model::{
        FollowupQueuePauseReason, FollowupReorderDirection, MAX_QUEUED_FOLLOWUPS_PER_THREAD,
        QueuedFollowupItem,
    };

    let dir = tempfile::tempdir().unwrap();
    let db_path = dir.path().join("followups.sqlite3");
    let (mut store, _) = Store::open(&db_path).unwrap();
    let ws = CanonicalWorkspace {
        path: PathBuf::from("/tmp/followups-ws"),
        path_str: "/tmp/followups-ws".into(),
        identity_key: "/tmp/followups-ws".into(),
        name: "followups-ws".into(),
    };
    let mut thread = sample_thread(ws.path.clone(), "claude");
    store
        .insert_thread_with_workspace(Some(&ws), &mut thread, 100)
        .unwrap();

    let mk_item = |prompt: &str| QueuedFollowupItem {
        id: Uuid::new_v4(),
        prompt: prompt.to_string(),
        rich_prompt_json: None,
        references: Vec::new(),
        skills: Vec::new(),
        attachments: Vec::new(),
        created_at: 100,
        updated_at: 100,
    };
    let mut inserted_ids = Vec::new();
    for idx in 0..MAX_QUEUED_FOLLOWUPS_PER_THREAD {
        let item = mk_item(&format!("queued-{idx}"));
        inserted_ids.push(item.id);
        store.enqueue_thread_followup(thread.id, &item).unwrap();
    }
    let overflow = store.enqueue_thread_followup(thread.id, &mk_item("overflow"));
    assert!(matches!(
        overflow,
        Err(RuntimeError::Core(RuntimeCoreError::FollowupQueueFull))
    ));

    let (reordered, _) = store
        .reorder_thread_followup(thread.id, inserted_ids[1], FollowupReorderDirection::Up)
        .unwrap();
    assert_eq!(reordered[0].id, inserted_ids[1]);
    assert_eq!(reordered[1].id, inserted_ids[0]);
    drop(store);

    // Cold reopen must pause non-empty queues as `Restarted`.
    let (mut reopened, _) = Store::open(&db_path).unwrap();
    let (items, pause) = reopened.list_thread_followups(thread.id).unwrap();
    assert_eq!(items.len(), MAX_QUEUED_FOLLOWUPS_PER_THREAD);
    assert_eq!(pause, Some(FollowupQueuePauseReason::Restarted));

    // Atomic promote deletes the targeted item and inserts the turn in one transaction.
    let head = items[0].clone();
    let turn = Turn {
        id: Uuid::new_v4(),
        kind: crate::session_ops::TurnKind::Standard,
        ordinal: 1,
        instance_id: Some("claude".into()),
        provider: Some("claude".into()),
        model_id: None,
        prompt: head.prompt.clone(),
        response: String::new(),
        status: TurnStatus::Starting,
        permission_mode: PermissionMode::Ask,
        attachments: Vec::new(),
        references: Vec::new(),
        skills: Vec::new(),
        error: None,
        items: Vec::new(),
        failure: None,
        checkpoint: None,
        started_at: 200,
        completed_at: None,
    };
    let (remaining, pause_after_one) = reopened
        .insert_turn_and_delete_followup(thread.id, &turn, head.id, 200)
        .unwrap();
    assert_eq!(remaining.len(), MAX_QUEUED_FOLLOWUPS_PER_THREAD - 1);
    assert_eq!(pause_after_one, Some(FollowupQueuePauseReason::Restarted));

    // Deleting the thread cascades cleanly.
    reopened.delete_thread(thread.id).unwrap();
    let count: i64 = reopened
        .connection
        .query_row(
            "SELECT COUNT(*) FROM thread_queued_followups WHERE thread_id = ?",
            [thread.id],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(count, 0);
}

/// Verifies `StoreHandle::advance_thread_seq_coalesced` preserves the highest monotonic watermark.
#[tokio::test]
async fn advance_thread_seq_coalesced_persists_highest_watermark() {
    let dir = tempfile::tempdir().unwrap();
    let db_path = dir.path().join("coalesced-seq.sqlite3");
    let (handle, _) = StoreHandle::open(&db_path).unwrap();
    let ws = CanonicalWorkspace {
        path: PathBuf::from("/tmp/seq-ws"),
        path_str: "/tmp/seq-ws".into(),
        identity_key: "/tmp/seq-ws".into(),
        name: "seq-ws".into(),
    };
    let mut thread = sample_thread(ws.path.clone(), "claude");
    let thread_id = thread.id;
    handle
        .write(move |store| store.insert_thread_with_workspace(Some(&ws), &mut thread, 100))
        .await
        .unwrap();

    for seq in 1..=25_i64 {
        handle
            .advance_thread_seq_coalesced(thread_id, seq)
            .await
            .unwrap();
    }
    let stored_seq = handle
        .read(move |store| store.thread_seq(thread_id))
        .await
        .unwrap();
    assert_eq!(stored_seq, 25);
    handle.release_handles().await.unwrap();
}

/// Verifies `verify_required_tables` rejects backups missing `turn_checkpoints.concurrent_sibling_turn`.
#[test]
fn verify_required_tables_rejects_missing_concurrent_sibling_turn() {
    let dir = tempfile::tempdir().unwrap();
    let db_path = dir.path().join("missing-col.sqlite3");
    let (store, _) = Store::open(&db_path).unwrap();
    store
        .connection
        .execute_batch("ALTER TABLE turn_checkpoints DROP COLUMN concurrent_sibling_turn;")
        .unwrap();
    let err = crate::storage::schema::verify_required_tables(&store.connection)
        .expect_err("schema missing concurrent_sibling_turn must be rejected");
    assert!(matches!(err, crate::StorageError::InvalidBackup(_)));
}

/// Verifies `rollback_unstarted_followup_turn` deletes the unstarted turn and restores the follow-up at FIFO head.
#[test]
fn rollback_unstarted_followup_turn_restores_fifo_head() {
    let (mut store, _) = Store::open(std::path::Path::new(":memory:")).unwrap();
    let mut thread = sample_thread(PathBuf::from("/tmp/fifo-ws"), "claude");
    let thread_id = thread.id;
    store
        .insert_thread_with_workspace(None, &mut thread, 1_000)
        .unwrap();

    let first = crate::model::QueuedFollowupItem {
        id: Uuid::new_v4(),
        prompt: "first".into(),
        rich_prompt_json: None,
        references: Vec::new(),
        skills: Vec::new(),
        attachments: Vec::new(),
        created_at: 1_001,
        updated_at: 1_001,
    };
    let second = crate::model::QueuedFollowupItem {
        id: Uuid::new_v4(),
        prompt: "second".into(),
        rich_prompt_json: None,
        references: Vec::new(),
        skills: Vec::new(),
        attachments: Vec::new(),
        created_at: 1_002,
        updated_at: 1_002,
    };
    store.enqueue_thread_followup(thread_id, &first).unwrap();
    store.enqueue_thread_followup(thread_id, &second).unwrap();

    let turn_id = Uuid::new_v4();
    let turn = Turn {
        id: turn_id,
        kind: crate::session_ops::TurnKind::Standard,
        ordinal: 1,
        instance_id: Some(thread.instance_id.clone()),
        provider: Some(thread.provider.provider.clone()),
        model_id: None,
        prompt: "first".into(),
        response: String::new(),
        status: TurnStatus::Starting,
        permission_mode: thread.permission_mode,
        attachments: Vec::new(),
        references: Vec::new(),
        skills: Vec::new(),
        items: Vec::new(),
        error: None,
        failure: None,
        checkpoint: None,
        started_at: 1_010,
        completed_at: None,
    };
    store
        .insert_turn_and_delete_followup(thread_id, &turn, first.id, 1_010)
        .unwrap();
    let (restored, _) = store
        .rollback_unstarted_followup_turn(thread_id, turn_id, &first, true)
        .unwrap()
        .expect("unstarted turn rollback must restore follow-up");
    let prompts: Vec<&str> = restored.iter().map(|i| i.prompt.as_str()).collect();
    assert_eq!(prompts, vec!["first", "second"]);
    assert!(store.turn(thread_id, turn_id).unwrap().is_none());
}

/// Verifies cancelling `advance_thread_seq_coalesced` during writer backpressure does not strand the key.
#[tokio::test]
async fn advance_thread_seq_coalesced_survives_cancellation() {
    let dir = tempfile::tempdir().unwrap();
    let db_path = dir.path().join("cancel-seq.sqlite3");
    let (handle, _) = StoreHandle::open_with_queue_capacity(&db_path, 1).unwrap();
    let ws = CanonicalWorkspace {
        path: PathBuf::from("/tmp/cancel-seq-ws"),
        path_str: "/tmp/cancel-seq-ws".into(),
        identity_key: "/tmp/cancel-seq-ws".into(),
        name: "cancel-seq-ws".into(),
    };
    let mut thread = sample_thread(ws.path.clone(), "claude");
    let thread_id = thread.id;
    handle
        .write(move |store| store.insert_thread_with_workspace(Some(&ws), &mut thread, 100))
        .await
        .unwrap();

    let (entered_tx, entered_rx) = tokio::sync::oneshot::channel();
    let (release_tx, release_rx) = std::sync::mpsc::channel::<()>();
    let _blocker = handle.enqueue_write(move |_| {
        let _ = entered_tx.send(());
        let _ = release_rx.recv();
        Ok(())
    });
    entered_rx.await.unwrap();
    let _filler = handle.enqueue_write(|_| Ok(()));

    let cancelled = tokio::time::timeout(
        std::time::Duration::from_millis(50),
        handle.advance_thread_seq_coalesced(thread_id, 5),
    )
    .await;
    assert!(
        cancelled.is_err(),
        "seq advance must wait for full queue permit"
    );

    let _ = release_tx.send(());
    handle
        .advance_thread_seq_coalesced(thread_id, 9)
        .await
        .unwrap();
    let stored_seq = handle
        .read(move |store| store.thread_seq(thread_id))
        .await
        .unwrap();
    assert_eq!(stored_seq, 9);
    handle.release_handles().await.unwrap();
}

/// Verifies `list_worktree_threads_for_workspace` returns only worktree-bound threads for the
/// requested workspace, ordered by `updated_at DESC, id DESC`, projecting only lightweight fields.
#[test]
fn list_worktree_threads_for_workspace_projects_and_orders_scoped_rows() {
    let dir = tempfile::tempdir().unwrap();
    let (mut store, _) = Store::open(&dir.path().join("wt-batch.sqlite3")).unwrap();

    let ws1_dir = dir.path().join("repo-1");
    let ws2_dir = dir.path().join("repo-2");
    let wt_a_dir = dir.path().join("wt-a");
    let wt_b_dir = dir.path().join("wt-b");
    std::fs::create_dir_all(&ws1_dir).unwrap();
    std::fs::create_dir_all(&ws2_dir).unwrap();
    std::fs::create_dir_all(&wt_a_dir).unwrap();
    std::fs::create_dir_all(&wt_b_dir).unwrap();

    let ws1 = canonicalize_local_workspace(&ws1_dir).unwrap();
    let ws2 = canonicalize_local_workspace(&ws2_dir).unwrap();
    let stored_ws1 = store.upsert_workspace(&ws1, 100).unwrap();
    let _stored_ws2 = store.upsert_workspace(&ws2, 100).unwrap();

    let mut main_thread = sample_thread(ws1.path.clone(), "claude");
    main_thread.title = Some("Main workspace thread".into());
    store
        .insert_thread_with_workspace(Some(&ws1), &mut main_thread, 500)
        .unwrap();

    let mut wt_a_older = sample_thread(ws1.path.clone(), "claude");
    wt_a_older.worktree_path = Some(wt_a_dir.clone());
    wt_a_older.worktree_branch = Some("pamu/aaaa1111".into());
    wt_a_older.title = Some("Older WT thread".into());
    wt_a_older.updated_at = 200;
    store
        .insert_thread_with_workspace(Some(&ws1), &mut wt_a_older, 200)
        .unwrap();
    store.archive_thread(wt_a_older.id, 250, 1).unwrap();

    let mut wt_a_newer = sample_thread(ws1.path.clone(), "claude");
    wt_a_newer.worktree_path = Some(wt_a_dir.clone());
    wt_a_newer.worktree_branch = Some("pamu/aaaa1111".into());
    wt_a_newer.title = Some("Newer WT thread".into());
    wt_a_newer.updated_at = 400;
    store
        .insert_thread_with_workspace(Some(&ws1), &mut wt_a_newer, 400)
        .unwrap();

    let mut wt_b_other_ws = sample_thread(ws2.path.clone(), "claude");
    wt_b_other_ws.worktree_path = Some(wt_b_dir.clone());
    wt_b_other_ws.worktree_branch = Some("pamu/bbbb2222".into());
    wt_b_other_ws.title = Some("Other workspace WT thread".into());
    wt_b_other_ws.updated_at = 900;
    store
        .insert_thread_with_workspace(Some(&ws2), &mut wt_b_other_ws, 900)
        .unwrap();

    let rows = store
        .list_worktree_threads_for_workspace(stored_ws1.id)
        .unwrap();
    assert_eq!(rows.len(), 2);
    assert_eq!(rows[0].id, wt_a_newer.id);
    assert_eq!(rows[0].title.as_deref(), Some("Newer WT thread"));
    assert_eq!(rows[0].archived_at, None);
    assert_eq!(rows[0].updated_at, 400);
    assert_eq!(rows[1].id, wt_a_older.id);
    assert_eq!(rows[1].title.as_deref(), Some("Older WT thread"));
    assert_eq!(rows[1].archived_at, Some(250));
    assert_eq!(rows[1].updated_at, 200);
    assert_eq!(rows[0].worktree_identity_key, rows[1].worktree_identity_key);

    let plan_lines: Vec<String> = store
        .connection
        .prepare(
            "EXPLAIN QUERY PLAN
             SELECT id, worktree_identity_key, title, archived_at, updated_at
               FROM threads
              WHERE workspace_id = ?1
                AND worktree_identity_key IS NOT NULL
              ORDER BY updated_at DESC, id DESC",
        )
        .unwrap()
        .query_map(rusqlite::params![stored_ws1.id], |row| {
            row.get::<_, String>(3)
        })
        .unwrap()
        .collect::<Result<_, _>>()
        .unwrap();
    let plan = plan_lines.join("\n");
    assert!(
        plan.contains("idx_threads_workspace_updated"),
        "expected query plan to use idx_threads_workspace_updated, got:\n{plan}"
    );
    assert!(
        !plan.contains("SCAN"),
        "expected no full table scan in query plan, got:\n{plan}"
    );
    assert!(
        !plan.contains("TEMP B-TREE"),
        "expected index order to avoid temp B-tree sort, got:\n{plan}"
    );
}

/// Seeds `turn_count` completed turns with heavy tool outputs and large assistant text into `store`.
fn seed_heavy_tool_thread(store: &mut Store, turn_count: usize) -> (Uuid, Vec<Uuid>) {
    let ws = CanonicalWorkspace {
        path: PathBuf::from("/virtual/heavy-history-bench"),
        path_str: "/virtual/heavy-history-bench".into(),
        identity_key: "/virtual/heavy-history-bench".into(),
        name: "heavy-history-bench".into(),
    };
    let mut thread = sample_thread(ws.path.clone(), "claude");
    store
        .insert_thread_with_workspace(Some(&ws), &mut thread, 100)
        .unwrap();

    let tool_input = format!(
        "{{\"path\":\"src/main.rs\",\"patch\":\"{}\"}}",
        "I".repeat(8 * 1024)
    );
    let tool_output = "O".repeat(32 * 1024);
    let tool_result = "R".repeat(16 * 1024);
    let assistant_body = "A".repeat(100 * 1024);
    let mut turn_ids = Vec::with_capacity(turn_count);
    let tx = store.connection.transaction().unwrap();
    {
        let mut insert_turn = tx
            .prepare(
                "INSERT INTO turns (id, thread_id, ordinal, provider_id, instance_id, prompt, status, started_at, completed_at)
                 VALUES (?, ?, ?, 'claude', 'claude', ?, 'completed', ?, ?)",
            )
            .unwrap();
        let mut insert_item = tx
            .prepare(
                "INSERT INTO turn_items (turn_id, id, ordinal, kind, status, payload_json, created_at, completed_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
            )
            .unwrap();
        for index in 0..turn_count {
            let turn_id = Uuid::new_v4();
            let ordinal = (index + 1) as i64;
            let started_at = 1_700_000_000_000_i64 + ordinal * 1000;
            let completed_at = started_at + 500;
            let prompt = format!("Investigate build failure and run tests for step {index}");
            insert_turn
                .execute(params![
                    turn_id,
                    thread.id,
                    ordinal,
                    prompt,
                    started_at,
                    completed_at
                ])
                .unwrap();

            for tool_idx in 0..2 {
                let item = TurnItem::ToolCall {
                    id: format!("tool-{index}-{tool_idx}"),
                    call_id: format!("call-{index}-{tool_idx}"),
                    tool_kind: pamu_provider_api::ToolKind::Command,
                    tool_name: "Bash".into(),
                    title: format!("cargo test --step {index}-{tool_idx}"),
                    status: pamu_provider_api::ToolCallStatus::Completed,
                    command: Some(format!("cargo test --step {index}-{tool_idx}")),
                    input: Some(tool_input.clone()),
                    input_truncated: false,
                    output: Some(tool_output.clone()),
                    output_spans: vec![crate::model::AnsiSpan {
                        text: tool_output.clone(),
                        fg: Some("var(--terminal-ansi-green)".into()),
                        ..crate::model::AnsiSpan::default()
                    }],
                    output_truncated: false,
                    result: Some(tool_result.clone()),
                    result_truncated: false,
                    exit_code: Some(0),
                    error: None,
                    has_more_detail: false,
                    started_at: started_at + 50 + tool_idx * 100,
                    completed_at: Some(started_at + 120 + tool_idx * 100),
                };
                let payload_json = serde_json::to_string(&item).unwrap();
                insert_item
                    .execute(params![
                        turn_id,
                        item.id(),
                        tool_idx,
                        item.kind_str(),
                        item.status_str(),
                        payload_json,
                        item.created_at(),
                        item.completed_at()
                    ])
                    .unwrap();
            }

            let assistant = TurnItem::AssistantText {
                id: format!("assistant-{index}"),
                text: assistant_body.clone(),
                created_at: started_at + 300,
            };
            let assistant_json = serde_json::to_string(&assistant).unwrap();
            insert_item
                .execute(params![
                    turn_id,
                    assistant.id(),
                    2_i64,
                    assistant.kind_str(),
                    assistant.status_str(),
                    assistant_json,
                    assistant.created_at(),
                    assistant.completed_at()
                ])
                .unwrap();

            turn_ids.push(turn_id);
        }
        tx.execute(
            "UPDATE threads SET seq = ? WHERE id = ?",
            params![(turn_count * 2) as i64, thread.id],
        )
        .unwrap();
    }
    tx.commit().unwrap();
    (thread.id, turn_ids)
}

/// Verifies the zero-allocation structural JSON byte estimator matches `serde_json::to_vec`
/// across all `TurnItem` variants, nested DTOs, optional fields, negative numbers, and JSON escapes.
#[test]
fn encoded_turn_bytes_matches_serde_json_across_all_variants_and_escapes() {
    let tricky_text =
        "quote:\" slash:\\ nl:\n cr:\r tab:\t bs:\x08 ff:\x0c nul:\x00 ctrl:\x1f utf8:你好🚀";
    let turn = Turn {
        id: Uuid::new_v4(),
        kind: crate::session_ops::TurnKind::Imported,
        ordinal: 42,
        instance_id: Some("claude-main".into()),
        provider: Some("claude".into()),
        model_id: Some("claude-sonnet-4".into()),
        prompt: tricky_text.into(),
        response: tricky_text.into(),
        status: TurnStatus::Failed,
        permission_mode: PermissionMode::AutoEdit,
        attachments: vec![pamu_provider_api::TurnAttachmentMeta {
            id: "att-1".into(),
            file_name: "notes\"1.txt".into(),
            mime_type: "text/plain".into(),
            size_bytes: 98_765,
            source: pamu_provider_api::TurnAttachmentSource::OversizedText,
            delivery: pamu_provider_api::TurnAttachmentDelivery::InlinePdf,
            claimed_path: Some("/tmp/a\\b".into()),
            thumbnail_data_url: None,
        }],
        references: vec![pamu_provider_api::WorkspaceReference {
            relative_path: "src/lib.rs".into(),
            label: "lib.rs".into(),
            kind: pamu_provider_api::WorkspaceReferenceKind::Directory,
        }],
        skills: vec![
            pamu_provider_api::SkillReference {
                name: "review".into(),
                path: Some("skills/review.md".into()),
                resolved_path: Some("/abs/skills/review.md".into()),
                user_invocation_only: true,
            },
            pamu_provider_api::SkillReference {
                name: "plain".into(),
                path: None,
                resolved_path: None,
                user_invocation_only: false,
            },
        ],
        error: Some(tricky_text.into()),
        items: vec![
            TurnItem::AssistantText {
                id: "item-text".into(),
                text: tricky_text.into(),
                created_at: 1_700_000_001,
            },
            TurnItem::Reasoning {
                id: "item-reason".into(),
                text: tricky_text.into(),
                truncated: true,
                has_more_detail: true,
                created_at: 1_700_000_002,
                completed_at: Some(1_700_000_003),
            },
            TurnItem::ToolCall {
                id: "item-tool".into(),
                call_id: "call-1".into(),
                tool_kind: pamu_provider_api::ToolKind::FileChange,
                tool_name: "Edit".into(),
                title: tricky_text.into(),
                status: pamu_provider_api::ToolCallStatus::Failed,
                command: Some("cargo test".into()),
                input: Some(tricky_text.into()),
                input_truncated: true,
                output: Some(tricky_text.into()),
                output_spans: vec![
                    crate::model::AnsiSpan {
                        text: tricky_text.into(),
                        fg: Some("#ff00aa".into()),
                        bg: None,
                        bold: true,
                        dim: false,
                        italic: true,
                        underline: false,
                        strikethrough: true,
                    },
                    crate::model::AnsiSpan {
                        text: "plain".into(),
                        fg: None,
                        bg: Some("#112233".into()),
                        ..crate::model::AnsiSpan::default()
                    },
                ],
                output_truncated: false,
                result: Some(tricky_text.into()),
                result_truncated: true,
                exit_code: Some(-127),
                error: Some(tricky_text.into()),
                has_more_detail: true,
                started_at: 1_700_000_004,
                completed_at: None,
            },
            TurnItem::PlanUpdate {
                id: "item-plan".into(),
                explanation: Some(tricky_text.into()),
                steps: vec![pamu_provider_api::PlanStep {
                    id: "step-1".into(),
                    content: tricky_text.into(),
                    status: pamu_provider_api::PlanStepStatus::InProgress,
                }],
                created_at: 1_700_000_005,
            },
            TurnItem::Failure {
                id: "item-fail".into(),
                detail: pamu_provider_api::FailureDetail {
                    category: pamu_provider_api::FailureCategory::RateLimit,
                    code: Some("429".into()),
                    summary: tricky_text.into(),
                    error_id: Uuid::new_v4(),
                    retryable: true,
                    raw_detail: Some(tricky_text.into()),
                    raw_detail_truncated: false,
                    reset_at_ms: Some(i64::MIN),
                    retry_after_ms: Some(0),
                },
                created_at: 1_700_000_006,
            },
            TurnItem::Compaction {
                id: "item-compact".into(),
                trigger: pamu_provider_api::CompactionTrigger::SlashCommand,
                status: crate::session_ops::CompactionStatus::Completed,
                summary: Some(tricky_text.into()),
                tokens_before: Some(120_000),
                tokens_after: Some(18_000),
                custom_instructions: None,
                error: None,
                created_at: 1_700_000_007,
                completed_at: Some(1_700_000_008),
            },
            TurnItem::Handoff {
                id: "item-handoff".into(),
                handoff_id: Uuid::new_v4(),
                from_instance_id: "inst-a".into(),
                from_provider_id: "claude".into(),
                to_instance_id: "inst-b".into(),
                to_provider_id: "codex".into(),
                strategy: crate::session_ops::ContextHandoffStrategy::SameIdentityResume,
                carried_turn_count: 12,
                omitted_turn_count: 3,
                created_at: 1_700_000_009,
            },
            TurnItem::ForkNotice {
                id: "item-fork".into(),
                source_thread_id: Uuid::new_v4(),
                source_thread_title: Some(tricky_text.into()),
                source_turn_id: Some(Uuid::new_v4()),
                source_turn_ordinal: Some(7),
                created_at: 1_700_000_010,
            },
            TurnItem::SubagentSummary {
                id: "item-sub".into(),
                subagent_id: Uuid::new_v4(),
                native_subagent_id: "native-1".into(),
                name: "explorer".into(),
                role: Some("research".into()),
                task_title: Some(tricky_text.into()),
                prompt_preview: None,
                status: pamu_provider_api::SubagentStatus::Completed,
                can_cancel: false,
                has_detailed_stream: true,
                summary: Some(tricky_text.into()),
                error: None,
                trace_items: vec![crate::model::SubagentTraceEntry {
                    item_id: "trace-1".into(),
                    kind: pamu_provider_api::SubagentItemKind::ToolCall,
                    title: Some(tricky_text.into()),
                    tool_name: Some("Read".into()),
                    tool_kind: Some(pamu_provider_api::ToolKind::FileRead),
                    status: Some(pamu_provider_api::ToolCallStatus::Completed),
                    text: Some(tricky_text.into()),
                    input_preview: None,
                    output: Some(tricky_text.into()),
                    error: None,
                    truncated: true,
                    completed: true,
                }],
                trace_omitted_count: 4,
                started_at: 1_700_000_011,
                ended_at: Some(1_700_000_012),
            },
        ],
        failure: Some(pamu_provider_api::FailureDetail {
            category: pamu_provider_api::FailureCategory::Process,
            code: None,
            summary: "failed".into(),
            error_id: Uuid::new_v4(),
            retryable: false,
            raw_detail: None,
            raw_detail_truncated: false,
            reset_at_ms: None,
            retry_after_ms: None,
        }),
        checkpoint: Some(Box::new(crate::checkpoints::TurnCheckpointSummary {
            turn_id: Uuid::new_v4(),
            status: crate::checkpoints::CheckpointStatus::PartiallyRestored,
            execution_root: "/repo/worktree".into(),
            files: vec![crate::checkpoints::CheckpointFileSummary {
                path: "src/main.rs".into(),
                old_path: Some("src/old.rs".into()),
                kind: crate::checkpoints::CheckpointFileChangeKind::Renamed,
                additions: 15,
                deletions: 3,
                is_binary: false,
                before_blob: Some("abc".into()),
                after_blob: None,
            }],
            file_count: 1,
            addition_count: 15,
            deletion_count: 3,
            files_truncated: false,
            head_changed: true,
            concurrent_sibling_turn: false,
            error_code: None,
            error_message: None,
            restored_at: Some(1_700_000_020),
            updated_at: 1_700_000_021,
        })),
        started_at: 0,
        completed_at: Some(-42),
    };

    let estimated = super::turns::history::encoded_turn_bytes(&turn);
    let actual = serde_json::to_vec(&turn).unwrap().len();
    assert_eq!(estimated, actual);
}

/// Regression test verifying `snapshot_page`, `history_page`, and `history_around_turn`
/// hydrate at most one batch beyond the selected turns on a 400-turn heavy-payload thread.
#[test]
fn history_pagination_hydrates_at_most_one_batch_beyond_selected_turns() {
    let dir = tempfile::tempdir().unwrap();
    let (mut store, _) = Store::open(&dir.path().join("batch-hydration.sqlite3")).unwrap();
    let (thread_id, turn_ids) = seed_heavy_tool_thread(&mut store, 400);
    let policy = HistoryPagePolicy::default();
    let batch_size = super::turns::history::HISTORY_HYDRATION_BATCH_SIZE;

    // 1. Latest snapshot respects the 2 MiB budget and stops before hydrating old turns.
    let snap = store
        .snapshot_page(thread_id, Vec::new(), None, policy)
        .unwrap();
    assert!(snap.turns.len() < 20);
    assert!(snap.has_more_history);
    let snap_actual_bytes: usize = snap
        .turns
        .iter()
        .map(|turn| serde_json::to_vec(turn).unwrap().len())
        .sum();
    assert!(snap_actual_bytes <= policy.max_encoded_bytes);

    // 2. Older history page respects the 2 MiB budget and exposes both edges.
    let older_cursor = snap.older_cursor.as_deref().unwrap();
    let older_page = store
        .history_page(
            thread_id,
            older_cursor,
            crate::model::HistoryPageDirection::Older,
            800,
            None,
            policy,
        )
        .unwrap();
    assert!(!older_page.turns.is_empty());
    assert!(older_page.has_more_history);
    let older_actual_bytes: usize = older_page
        .turns
        .iter()
        .map(|turn| serde_json::to_vec(turn).unwrap().len())
        .sum();
    assert!(older_actual_bytes <= policy.max_encoded_bytes);

    // 3. Newer history page respects the 2 MiB budget.
    let newer_cursor = older_page.newer_cursor.as_deref().unwrap();
    let newer_page = store
        .history_page(
            thread_id,
            newer_cursor,
            crate::model::HistoryPageDirection::Newer,
            800,
            None,
            policy,
        )
        .unwrap();
    assert!(!newer_page.turns.is_empty());
    let newer_actual_bytes: usize = newer_page
        .turns
        .iter()
        .map(|turn| serde_json::to_vec(turn).unwrap().len())
        .sum();
    assert!(newer_actual_bytes <= policy.max_encoded_bytes);

    // 4. Anchor window includes the target turn and respects the 2 MiB budget.
    let anchor_page = store
        .history_around_turn(thread_id, turn_ids[200], 800, None, policy)
        .unwrap();
    assert!(
        anchor_page
            .turns
            .iter()
            .any(|turn| turn.id == turn_ids[200])
    );
    assert!(anchor_page.has_more_history);
    assert!(anchor_page.has_newer_history);
    let anchor_actual_bytes: usize = anchor_page
        .turns
        .iter()
        .map(|turn| serde_json::to_vec(turn).unwrap().len())
        .sum();
    assert!(anchor_actual_bytes <= policy.max_encoded_bytes);

    // 5. Oversized anchor target (> 2 MiB) stops after hydrating ONLY the target turn without touching neighbors.
    let oversized_turn_id = turn_ids[150];
    let huge_item = TurnItem::AssistantText {
        id: "huge-anchor".into(),
        text: "Z".repeat(1_250 * 1024),
        created_at: 1_700_000_000_999,
    };
    store
        .connection
        .execute(
            "UPDATE turn_items SET payload_json = ? WHERE turn_id = ? AND ordinal = 2",
            params![
                serde_json::to_string(&huge_item).unwrap(),
                oversized_turn_id
            ],
        )
        .unwrap();
    store
        .connection
        .execute(
            "UPDATE turn_items SET payload_json = '{}' WHERE turn_id IN (?1, ?2)",
            params![turn_ids[149], turn_ids[151]],
        )
        .unwrap();
    let huge_anchor = store
        .history_around_turn(thread_id, oversized_turn_id, 800, None, policy)
        .unwrap();
    assert_eq!(huge_anchor.turns.len(), 1);
    assert_eq!(huge_anchor.turns[0].id, oversized_turn_id);
    assert!(huge_anchor.has_more_history);
    assert!(huge_anchor.has_newer_history);

    // 6. Replacing payload_json with invalid TurnItem JSON well outside one batch proves lazy batching.
    let max_corrupt_ordinal = (400 - snap.turns.len() - batch_size - 1) as i64;
    store
        .connection
        .execute(
            "UPDATE turn_items SET payload_json = '{}'
             WHERE turn_id IN (SELECT id FROM turns WHERE thread_id = ?1 AND ordinal <= ?2)",
            params![thread_id, max_corrupt_ordinal],
        )
        .unwrap();
    let snap_after_corrupt = store
        .snapshot_page(thread_id, Vec::new(), None, policy)
        .unwrap();
    assert_eq!(snap_after_corrupt.turns.len(), snap.turns.len());
}

/// Benchmarks `snapshot_page`, `history_page`, and `history_around_turn` on a fixed 400-turn heavy-tool-output fixture.
#[test]
#[ignore = "manual performance benchmark invoked with --ignored --nocapture"]
fn benchmark_history_pagination_400_turns() {
    let dir = tempfile::tempdir().unwrap();
    let (mut store, _) = Store::open(&dir.path().join("bench-400.sqlite3")).unwrap();
    let (thread_id, turn_ids) = seed_heavy_tool_thread(&mut store, 400);
    let policy = HistoryPagePolicy::default();
    let iterations = 5;

    let snap_start = std::time::Instant::now();
    let mut snap_selected = 0;
    let mut older_cursor = String::new();
    for _ in 0..iterations {
        let snap = store
            .snapshot_page(thread_id, Vec::new(), None, policy)
            .unwrap();
        snap_selected = snap.turns.len();
        older_cursor = snap.older_cursor.unwrap();
    }
    let snap_ms = snap_start.elapsed().as_secs_f64() * 1000.0 / (iterations as f64);

    let page_start = std::time::Instant::now();
    let mut page_selected = 0;
    for _ in 0..iterations {
        let page = store
            .history_page(
                thread_id,
                &older_cursor,
                crate::model::HistoryPageDirection::Older,
                800,
                None,
                policy,
            )
            .unwrap();
        page_selected = page.turns.len();
    }
    let page_ms = page_start.elapsed().as_secs_f64() * 1000.0 / (iterations as f64);

    let anchor_start = std::time::Instant::now();
    let mut anchor_selected = 0;
    for _ in 0..iterations {
        let anchor = store
            .history_around_turn(thread_id, turn_ids[200], 800, None, policy)
            .unwrap();
        anchor_selected = anchor.turns.len();
    }
    let anchor_ms = anchor_start.elapsed().as_secs_f64() * 1000.0 / (iterations as f64);

    println!(
        "BENCHMARK(400 turns): snapshot_page={snap_ms:.2}ms (selected={snap_selected}), history_page={page_ms:.2}ms (selected={page_selected}), history_around_turn={anchor_ms:.2}ms (selected={anchor_selected})"
    );
}

/// Verifies `list_scheduled_tasks` keeps a stable creation-recency order across enable/disable toggles.
#[test]
fn list_scheduled_tasks_keeps_stable_order_across_enable_toggles() {
    let dir = tempfile::tempdir().unwrap();
    let db_path = dir.path().join("agent.sqlite3");
    let (mut store, _) = Store::open(&db_path).unwrap();

    let ws_dir = dir.path().join("ws-schedules");
    std::fs::create_dir_all(&ws_dir).unwrap();
    let canonical = CanonicalWorkspace {
        path: ws_dir.clone(),
        path_str: ws_dir.to_string_lossy().into_owned(),
        identity_key: ws_dir.to_string_lossy().into_owned(),
        name: "ws-schedules".into(),
    };
    let mut seed_thread = sample_thread(canonical.path.clone(), "codex");
    store
        .insert_thread_with_workspace(Some(&canonical), &mut seed_thread, 100)
        .unwrap();
    let ws_id = seed_thread.workspace_id.unwrap();

    let policy = crate::scheduled_tasks::ScheduledTaskPolicy::default();
    let first_id = Uuid::new_v4();
    let second_id = Uuid::new_v4();
    let third_id = Uuid::new_v4();

    for (id, title, enabled, next_run_at, created_at) in [
        (first_id, "First", true, Some(50_000), 1_000),
        (second_id, "Second", true, Some(60_000), 2_000),
        (third_id, "Third", false, None, 3_000),
    ] {
        store
            .insert_scheduled_task(
                &crate::storage::InsertScheduledTaskRow {
                    id,
                    workspace_id: ws_id,
                    title: title.into(),
                    prompt: "check".into(),
                    rich_prompt_json: None,
                    references: Vec::new(),
                    enabled,
                    lifecycle_status: if enabled {
                        crate::scheduled_tasks::ScheduledTaskLifecycleStatus::Active
                    } else {
                        crate::scheduled_tasks::ScheduledTaskLifecycleStatus::Paused
                    },
                    schedule: crate::scheduled_tasks::TaskSchedule::Interval {
                        every_ms: 60_000,
                        anchor_ms: 1_000,
                    },
                    destination_mode:
                        crate::scheduled_tasks::ScheduledTaskDestinationMode::FreshSession,
                    bound_thread_id: None,
                    worktree_config:
                        crate::scheduled_tasks::ScheduledTaskWorktreeConfig::WorkspaceRoot,
                    provider: "codex".into(),
                    instance_id: "codex-default".into(),
                    model_id: None,
                    reasoning_effort: None,
                    permission_mode: pamu_provider_api::PermissionMode::ReadOnly,
                    gate_command: None,
                    next_run_at,
                    now_ms: created_at,
                },
                policy,
            )
            .unwrap();
    }

    let expected_order = vec![third_id, second_id, first_id];
    let initial_ids: Vec<Uuid> = store
        .list_scheduled_tasks(None)
        .unwrap()
        .into_iter()
        .map(|t| t.id)
        .collect();
    assert_eq!(initial_ids, expected_order);

    // Enabling the newest task with an earlier next_run_at must not reorder the list.
    store
        .set_scheduled_task_enabled(
            third_id,
            true,
            crate::scheduled_tasks::ScheduledTaskLifecycleStatus::Active,
            Some(10_000),
            9_000,
        )
        .unwrap();
    let after_enable_all: Vec<Uuid> = store
        .list_scheduled_tasks(None)
        .unwrap()
        .into_iter()
        .map(|t| t.id)
        .collect();
    assert_eq!(after_enable_all, expected_order);

    // Pausing the middle task must keep the exact same order for both unfiltered and workspace-scoped lists.
    store
        .set_scheduled_task_enabled(
            second_id,
            false,
            crate::scheduled_tasks::ScheduledTaskLifecycleStatus::Paused,
            None,
            10_000,
        )
        .unwrap();
    let after_pause_all: Vec<Uuid> = store
        .list_scheduled_tasks(None)
        .unwrap()
        .into_iter()
        .map(|t| t.id)
        .collect();
    let after_pause_ws: Vec<Uuid> = store
        .list_scheduled_tasks(Some(ws_id))
        .unwrap()
        .into_iter()
        .map(|t| t.id)
        .collect();
    assert_eq!(after_pause_all, expected_order);
    assert_eq!(after_pause_ws, expected_order);
}

/// Verifies due scheduled-task queries exclude `'running'` and in-memory excluded IDs while
/// keeping never-run (`last_run_status IS NULL`) and previously settled tasks eligible.
#[test]
fn due_scheduled_task_queries_exclude_running_and_keep_never_run_tasks() {
    let dir = tempfile::tempdir().unwrap();
    let db_path = dir.path().join("agent.sqlite3");
    let (mut store, _) = Store::open(&db_path).unwrap();

    let ws_dir = dir.path().join("ws-due");
    std::fs::create_dir_all(&ws_dir).unwrap();
    let canonical = CanonicalWorkspace {
        path: ws_dir.clone(),
        path_str: ws_dir.to_string_lossy().into_owned(),
        identity_key: ws_dir.to_string_lossy().into_owned(),
        name: "ws-due".into(),
    };
    let mut seed_thread = sample_thread(canonical.path.clone(), "codex");
    store
        .insert_thread_with_workspace(Some(&canonical), &mut seed_thread, 100)
        .unwrap();
    let ws_id = seed_thread.workspace_id.unwrap();

    let policy = crate::scheduled_tasks::ScheduledTaskPolicy::default();
    let running_id = Uuid::new_v4();
    let never_run_id = Uuid::new_v4();
    let settled_id = Uuid::new_v4();

    for (id, title, next_run_at) in [
        (running_id, "Running", Some(10_000)),
        (never_run_id, "Never run", Some(20_000)),
        (settled_id, "Settled", Some(30_000)),
    ] {
        store
            .insert_scheduled_task(
                &crate::storage::InsertScheduledTaskRow {
                    id,
                    workspace_id: ws_id,
                    title: title.into(),
                    prompt: "check".into(),
                    rich_prompt_json: None,
                    references: Vec::new(),
                    enabled: true,
                    lifecycle_status: crate::scheduled_tasks::ScheduledTaskLifecycleStatus::Active,
                    schedule: crate::scheduled_tasks::TaskSchedule::Interval {
                        every_ms: 60_000,
                        anchor_ms: 1_000,
                    },
                    destination_mode:
                        crate::scheduled_tasks::ScheduledTaskDestinationMode::FreshSession,
                    bound_thread_id: None,
                    worktree_config:
                        crate::scheduled_tasks::ScheduledTaskWorktreeConfig::WorkspaceRoot,
                    provider: "codex".into(),
                    instance_id: "codex-default".into(),
                    model_id: None,
                    reasoning_effort: None,
                    permission_mode: pamu_provider_api::PermissionMode::ReadOnly,
                    gate_command: None,
                    next_run_at,
                    now_ms: 1_000,
                },
                policy,
            )
            .unwrap();
    }

    // Mark `running_id` as running and `settled_id` as succeeded; leave `never_run_id` with NULL status.
    store
        .insert_scheduled_task_run_and_prune(
            &crate::storage::InsertScheduledTaskRunRow {
                id: Uuid::new_v4(),
                task_id: running_id,
                trigger_kind: crate::scheduled_tasks::ScheduledTaskRunTrigger::Manual,
                scheduled_for_ms: None,
                status: crate::scheduled_tasks::ScheduledTaskRunStatus::Running,
                skip_reason: None,
                gate_exit_code: None,
                gate_output: None,
                error_message: None,
                thread_id: None,
                turn_id: None,
                started_at: 5_000,
                completed_at: None,
                next_run_at_update: None,
                lifecycle_update: None,
            },
            policy,
        )
        .unwrap();
    store
        .insert_scheduled_task_run_and_prune(
            &crate::storage::InsertScheduledTaskRunRow {
                id: Uuid::new_v4(),
                task_id: settled_id,
                trigger_kind: crate::scheduled_tasks::ScheduledTaskRunTrigger::Manual,
                scheduled_for_ms: None,
                status: crate::scheduled_tasks::ScheduledTaskRunStatus::Succeeded,
                skip_reason: None,
                gate_exit_code: None,
                gate_output: None,
                error_message: None,
                thread_id: None,
                turn_id: None,
                started_at: 5_000,
                completed_at: Some(6_000),
                next_run_at_update: None,
                lifecycle_update: None,
            },
            policy,
        )
        .unwrap();

    // Never-run task (last_run_status IS NULL) is returned as earliest due; running task is excluded.
    assert_eq!(
        store.earliest_scheduled_task_due_at_excluding(&[]).unwrap(),
        Some(20_000)
    );
    // In-memory exclusion skips never_run_id and falls through to settled_id.
    assert_eq!(
        store
            .earliest_scheduled_task_due_at_excluding(&[never_run_id])
            .unwrap(),
        Some(30_000)
    );
    assert_eq!(
        store
            .earliest_scheduled_task_due_at_excluding(&[never_run_id, settled_id])
            .unwrap(),
        None
    );

    let due_ids: Vec<Uuid> = store
        .list_due_scheduled_tasks(50_000)
        .unwrap()
        .into_iter()
        .map(|task| task.id)
        .collect();
    assert_eq!(due_ids, vec![never_run_id, settled_id]);
}

/// Verifies paginated archive listing across 2,000 rows uses partial archive indexes,
/// returns bounded slices with accurate workspace counts, and skips `instance_config_json` decoding.
#[test]
fn list_archived_threads_paginates_2000_rows_uses_indexes_and_skips_config_json() {
    use crate::model::{ArchivedThreadSort, ArchivedThreadsQuery};
    use std::collections::HashMap;

    let dir = tempfile::tempdir().unwrap();
    let (mut store, _) = Store::open(&dir.path().join("archive-bench.sqlite3")).unwrap();
    let ws_a = Uuid::new_v4();
    let ws_b = Uuid::new_v4();
    {
        let tx = store.connection.transaction().unwrap();
        tx.execute(
            "INSERT INTO workspaces (id, path, identity_key, name, last_opened_at, created_at, updated_at)
             VALUES (?1, '/repos/alpha', '/repos/alpha', 'Alpha', 1000, 1000, 1000),
                    (?2, '/repos/beta', '/repos/beta', 'Beta', 1000, 1000, 1000)",
            params![ws_a, ws_b],
        )
        .unwrap();
        let mut insert = tx
            .prepare(
                "INSERT INTO threads (
                     id, workspace_id, execution_root_path, provider_id, instance_id,
                     instance_config_json, title, permission_mode, archived_at, created_at, updated_at
                 ) VALUES (?1, ?2, ?3, 'codex', 'codex', '{\"not_valid_provider_config\":true}', ?4, 'read_only', ?5, ?6, ?7)",
            )
            .unwrap();
        for i in 0..2_000_i64 {
            let ws_id = if i < 1_200 { ws_a } else { ws_b };
            let root = if i < 1_200 {
                "/repos/alpha"
            } else {
                "/repos/beta"
            };
            let title = format!("Archived thread #{i}");
            let created_at = 10_000 + i;
            let updated_at = 20_000 + i;
            let archived_at = 30_000 + i;
            insert
                .execute(params![
                    Uuid::new_v4(),
                    ws_id,
                    root,
                    title,
                    archived_at,
                    created_at,
                    updated_at
                ])
                .unwrap();
        }
        drop(insert);
        tx.commit().unwrap();
    }

    // Verify SQLite uses the partial archive indexes for both sort orders.
    let updated_plan: String = store
        .connection
        .query_row(
            "EXPLAIN QUERY PLAN
             SELECT t.id FROM threads t
              WHERE t.archived_at IS NOT NULL AND t.side_chat_parent_thread_id IS NULL
              ORDER BY t.updated_at DESC, t.archived_at DESC, t.id DESC
              LIMIT 50 OFFSET 0",
            [],
            |row| row.get(3),
        )
        .unwrap();
    assert!(
        updated_plan.contains("idx_threads_archived_updated"),
        "expected idx_threads_archived_updated in plan, got: {updated_plan}"
    );
    let created_plan: String = store
        .connection
        .query_row(
            "EXPLAIN QUERY PLAN
             SELECT t.id FROM threads t
              WHERE t.archived_at IS NOT NULL AND t.side_chat_parent_thread_id IS NULL
              ORDER BY t.created_at DESC, t.archived_at DESC, t.id DESC
              LIMIT 50 OFFSET 0",
            [],
            |row| row.get(3),
        )
        .unwrap();
    assert!(
        created_plan.contains("idx_threads_archived_created"),
        "expected idx_threads_archived_created in plan, got: {created_plan}"
    );

    // Page 1 reads at most 50 rows, skips instance_config_json (provider_config is None), and reports full totals.
    let page1 = store
        .list_archived_threads(&ArchivedThreadsQuery {
            sort: ArchivedThreadSort::UpdatedAt,
            limit: Some(50),
            offset: Some(0),
            ..Default::default()
        })
        .unwrap();
    assert_eq!(page1.items.len(), 50);
    assert_eq!(page1.total_count, 2_000);
    assert!(page1.has_more);
    assert!(
        page1
            .items
            .iter()
            .all(|t| t.provider.provider_config.is_none()),
        "archive list reads must skip ProviderConfig JSON decoding"
    );
    assert_eq!(
        page1.items[0].title.as_deref(),
        Some("Archived thread #1999")
    );
    assert_eq!(
        page1.items[49].title.as_deref(),
        Some("Archived thread #1950")
    );
    let ws_count_map: HashMap<Option<Uuid>, u64> = page1
        .workspace_counts
        .iter()
        .map(|entry| (entry.workspace_id, entry.count))
        .collect();
    assert_eq!(ws_count_map.get(&Some(ws_a)), Some(&1_200));
    assert_eq!(ws_count_map.get(&Some(ws_b)), Some(&800));

    // Final page sets has_more = false.
    let last_page = store
        .list_archived_threads(&ArchivedThreadsQuery {
            sort: ArchivedThreadSort::UpdatedAt,
            limit: Some(50),
            offset: Some(1_950),
            ..Default::default()
        })
        .unwrap();
    assert_eq!(last_page.items.len(), 50);
    assert_eq!(last_page.total_count, 2_000);
    assert!(!last_page.has_more);
    assert_eq!(
        last_page.items[49].title.as_deref(),
        Some("Archived thread #0")
    );

    // limit = 0 acts as a lightweight summary query reading 0 thread rows.
    let summary_only = store
        .list_archived_threads(&ArchivedThreadsQuery {
            sort: ArchivedThreadSort::CreatedAt,
            limit: Some(0),
            offset: Some(0),
            ..Default::default()
        })
        .unwrap();
    assert!(summary_only.items.is_empty());
    assert_eq!(summary_only.total_count, 2_000);
    assert!(summary_only.has_more);
    assert_eq!(summary_only.workspace_counts.len(), 2);
}

/// Verifies SQL LIKE keyword matching escapes `%`, `_`, and `\` literally across
/// title, provider_id, execution_root_path, and joined workspaces.name.
#[test]
fn list_archived_threads_sql_keyword_escaping_matches_literals_across_fields() {
    use crate::model::{ArchivedThreadSort, ArchivedThreadsQuery};

    let dir = tempfile::tempdir().unwrap();
    let (store, _) = Store::open(&dir.path().join("archive-escape.sqlite3")).unwrap();
    let ws_special = Uuid::new_v4();
    let ws_plain = Uuid::new_v4();
    let t_percent = Uuid::new_v4();
    let t_underscore = Uuid::new_v4();
    let t_backslash = Uuid::new_v4();
    let t_ws_name = Uuid::new_v4();
    let t_plain = Uuid::new_v4();

    store
        .connection
        .execute(
            "INSERT INTO workspaces (id, path, identity_key, name, last_opened_at, created_at, updated_at)
             VALUES (?1, '/repos/special', '/repos/special', 'Org_100%_Name', 1000, 1000, 1000),
                    (?2, '/repos/plain', '/repos/plain', 'PlainWorkspace', 1000, 1000, 1000)",
            params![ws_special, ws_plain],
        )
        .unwrap();
    let rows = [
        (
            t_percent,
            ws_plain,
            "/repos/plain",
            "codex",
            "Discount 50% off",
            100_i64,
        ),
        (
            t_underscore,
            ws_plain,
            "/repos/plain",
            "claude_code",
            "Normal title",
            200,
        ),
        (
            t_backslash,
            ws_plain,
            r"C:\Projects\Acme\App",
            "codex",
            "Windows path thread",
            300,
        ),
        (
            t_ws_name,
            ws_special,
            "/repos/special",
            "codex",
            "Unrelated title",
            400,
        ),
        (
            t_plain,
            ws_plain,
            "/repos/plain",
            "codex",
            "Discount 500 off",
            500,
        ),
    ];
    for (id, ws_id, root, provider, title, ts) in rows {
        store
            .connection
            .execute(
                "INSERT INTO threads (
                     id, workspace_id, execution_root_path, provider_id, instance_id,
                     title, permission_mode, archived_at, created_at, updated_at
                 ) VALUES (?1, ?2, ?3, ?4, ?4, ?5, 'read_only', ?6, ?6, ?6)",
                params![id, ws_id, root, provider, title, ts],
            )
            .unwrap();
    }

    // Literal '%' must match "50%" and "Org_100%_Name", NOT "500".
    let percent_hits = store
        .list_archived_threads(&ArchivedThreadsQuery {
            query: Some("50%".into()),
            ..Default::default()
        })
        .unwrap();
    let percent_ids: Vec<Uuid> = percent_hits.items.iter().map(|t| t.id).collect();
    assert_eq!(percent_ids, vec![t_percent]);

    // Literal '_' must match "claude_code" provider, NOT arbitrary single characters.
    let underscore_hits = store
        .list_archived_threads(&ArchivedThreadsQuery {
            query: Some("claude_code".into()),
            ..Default::default()
        })
        .unwrap();
    let underscore_ids: Vec<Uuid> = underscore_hits.items.iter().map(|t| t.id).collect();
    assert_eq!(underscore_ids, vec![t_underscore]);

    // Literal '\' must match Windows execution_root_path.
    let backslash_hits = store
        .list_archived_threads(&ArchivedThreadsQuery {
            query: Some(r"\acme\".into()),
            ..Default::default()
        })
        .unwrap();
    let backslash_ids: Vec<Uuid> = backslash_hits.items.iter().map(|t| t.id).collect();
    assert_eq!(backslash_ids, vec![t_backslash]);

    // Joined workspaces.name matches case-insensitively with escaped '_' and '%'.
    let ws_name_hits = store
        .list_archived_thread_ids(&ArchivedThreadsQuery {
            query: Some("org_100%_name".into()),
            sort: ArchivedThreadSort::UpdatedAt,
            ..Default::default()
        })
        .unwrap();
    assert_eq!(ws_name_hits, vec![t_ws_name]);
}

/// Verifies `unassigned_execution_root` filters strictly `workspace_id IS NULL` archived threads
/// by exact execution root path and `list_archived_thread_ids` enforces `MAX_ARCHIVED_BATCH_IDS`.
#[test]
fn list_archived_thread_ids_filters_unassigned_and_enforces_batch_cap() {
    use crate::model::{ArchivedThreadsQuery, MAX_ARCHIVED_BATCH_IDS};

    let dir = tempfile::tempdir().unwrap();
    let (mut store, _) = Store::open(&dir.path().join("archive-cap.sqlite3")).unwrap();
    let ws_id = Uuid::new_v4();
    let unassigned_match = Uuid::new_v4();
    let unassigned_other = Uuid::new_v4();
    {
        let tx = store.connection.transaction().unwrap();
        tx.execute(
            "INSERT INTO workspaces (id, path, identity_key, name, last_opened_at, created_at, updated_at)
             VALUES (?1, '/repos/bound', '/repos/bound', 'Bound', 1000, 1000, 1000)",
            params![ws_id],
        )
        .unwrap();
        let mut insert = tx
            .prepare(
                "INSERT INTO threads (
                     id, workspace_id, execution_root_path, provider_id, instance_id,
                     title, permission_mode, archived_at, created_at, updated_at
                 ) VALUES (?1, ?2, ?3, 'codex', 'codex', ?4, 'read_only', ?5, ?5, ?5)",
            )
            .unwrap();
        insert
            .execute(params![
                unassigned_match,
                Option::<Uuid>::None,
                "/scratch/a",
                "Scratch alpha",
                20_000_i64
            ])
            .unwrap();
        insert
            .execute(params![
                unassigned_other,
                Option::<Uuid>::None,
                "/scratch/b",
                "Scratch beta",
                19_999_i64
            ])
            .unwrap();
        // Exceed MAX_ARCHIVED_BATCH_IDS in total archived threads to verify the hard LIMIT.
        for i in 0..(MAX_ARCHIVED_BATCH_IDS + 5) {
            let ts = 1_000 + i as i64;
            insert
                .execute(params![
                    Uuid::new_v4(),
                    Some(ws_id),
                    "/repos/bound",
                    format!("Bound #{i}"),
                    ts
                ])
                .unwrap();
        }
        drop(insert);
        tx.commit().unwrap();
    }

    // Counts partition `workspace_id IS NULL` rows strictly by `execution_root_path`.
    let summary = store
        .list_archived_threads(&ArchivedThreadsQuery {
            limit: Some(0),
            ..Default::default()
        })
        .unwrap();
    let scratch_a_count = summary
        .workspace_counts
        .iter()
        .find(|c| {
            c.workspace_id.is_none() && c.execution_root_path.as_deref() == Some("/scratch/a")
        })
        .map(|c| c.count);
    let scratch_b_count = summary
        .workspace_counts
        .iter()
        .find(|c| {
            c.workspace_id.is_none() && c.execution_root_path.as_deref() == Some("/scratch/b")
        })
        .map(|c| c.count);
    assert_eq!(scratch_a_count, Some(1));
    assert_eq!(scratch_b_count, Some(1));

    let unassigned_root_a = store
        .list_archived_thread_ids(&ArchivedThreadsQuery {
            unassigned_execution_root: Some("/scratch/a".into()),
            ..Default::default()
        })
        .unwrap();
    assert_eq!(unassigned_root_a, vec![unassigned_match]);

    let unassigned_root_b = store
        .list_archived_thread_ids(&ArchivedThreadsQuery {
            unassigned_execution_root: Some("/scratch/b".into()),
            ..Default::default()
        })
        .unwrap();
    assert_eq!(unassigned_root_b, vec![unassigned_other]);

    let unassigned_filtered = store
        .list_archived_thread_ids(&ArchivedThreadsQuery {
            unassigned_execution_root: Some("/scratch/a".into()),
            query: Some("alpha".into()),
            ..Default::default()
        })
        .unwrap();
    assert_eq!(unassigned_filtered, vec![unassigned_match]);

    let capped = store
        .list_archived_thread_ids(&ArchivedThreadsQuery::default())
        .unwrap();
    assert_eq!(capped.len(), MAX_ARCHIVED_BATCH_IDS);
}

/// Verifies archive queries and batch ID resolution normalize Windows path case, separators,
/// and trailing slashes on `unassigned_execution_root` and include path-matched orphan threads
/// (`workspace_id IS NULL`) when filtering by a registered workspace.
#[test]
fn list_archived_threads_and_ids_normalize_windows_roots_and_include_path_matched_orphans() {
    use crate::model::ArchivedThreadsQuery;

    let dir = tempfile::tempdir().unwrap();
    let (mut store, _) = Store::open(&dir.path().join("archive-norm.sqlite3")).unwrap();
    let ws_id = Uuid::new_v4();
    let t_bound = Uuid::new_v4();
    let t_orphan_ws_slash = Uuid::new_v4();
    let t_orphan_ws_upper = Uuid::new_v4();
    let t_unassigned_win = Uuid::new_v4();
    let t_unassigned_slash = Uuid::new_v4();
    let t_unassigned_mixed = Uuid::new_v4();
    let t_unassigned_other = Uuid::new_v4();
    {
        let tx = store.connection.transaction().unwrap();
        tx.execute(
            "INSERT INTO workspaces (id, path, identity_key, name, last_opened_at, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, 1000, 1000, 1000)",
            params![ws_id, r"C:\Repos\Alpha", "c:/repos/alpha", "Custom Alpha Name"],
        )
        .unwrap();
        let mut insert = tx
            .prepare(
                "INSERT INTO threads (
                     id, workspace_id, execution_root_path, provider_id, instance_id,
                     title, permission_mode, archived_at, created_at, updated_at
                 ) VALUES (?1, ?2, ?3, 'codex', 'codex', ?4, 'read_only', ?5, ?5, ?5)",
            )
            .unwrap();
        insert
            .execute(params![
                t_bound,
                Some(ws_id),
                r"C:\Repos\Alpha",
                "Bound Alpha",
                9000_i64
            ])
            .unwrap();
        insert
            .execute(params![
                t_orphan_ws_slash,
                Option::<Uuid>::None,
                "c:/repos/alpha/",
                "Orphan Alpha Slash",
                8000_i64
            ])
            .unwrap();
        insert
            .execute(params![
                t_orphan_ws_upper,
                Option::<Uuid>::None,
                r"C:\REPOS\ALPHA\",
                "Orphan Alpha Upper",
                7000_i64
            ])
            .unwrap();
        insert
            .execute(params![
                t_unassigned_win,
                Option::<Uuid>::None,
                r"C:\Repos\LegacyApp",
                "Legacy Win",
                6000_i64
            ])
            .unwrap();
        insert
            .execute(params![
                t_unassigned_slash,
                Option::<Uuid>::None,
                "c:/repos/legacyapp/",
                "Legacy Slash",
                5000_i64
            ])
            .unwrap();
        insert
            .execute(params![
                t_unassigned_mixed,
                Option::<Uuid>::None,
                r"C:/Repos/LegacyApp\",
                "Legacy Mixed",
                4000_i64
            ])
            .unwrap();
        insert
            .execute(params![
                t_unassigned_other,
                Option::<Uuid>::None,
                r"C:\Repos\OtherApp",
                "Other Orphan",
                3000_i64
            ])
            .unwrap();
        drop(insert);
        tx.commit().unwrap();
    }

    // Registered workspace filter hits bound + all Windows-variant orphan threads for that path.
    let ws_query = ArchivedThreadsQuery {
        workspace_id: Some(ws_id),
        ..Default::default()
    };
    let ws_page = store.list_archived_threads(&ws_query).unwrap();
    let ws_page_ids: Vec<Uuid> = ws_page.items.iter().map(|t| t.id).collect();
    assert_eq!(ws_page.total_count, 3);
    assert_eq!(
        ws_page_ids,
        vec![t_bound, t_orphan_ws_slash, t_orphan_ws_upper]
    );
    assert_eq!(
        store.list_archived_thread_ids(&ws_query).unwrap(),
        vec![t_bound, t_orphan_ws_slash, t_orphan_ws_upper]
    );

    // Workspace-scoped keyword search on the registered workspace name also hits its orphan threads.
    let ws_name_query = ArchivedThreadsQuery {
        workspace_id: Some(ws_id),
        query: Some("Custom Alpha Name".into()),
        ..Default::default()
    };
    assert_eq!(
        store.list_archived_thread_ids(&ws_name_query).unwrap(),
        vec![t_bound, t_orphan_ws_slash, t_orphan_ws_upper]
    );

    // Unassigned root filter matches Windows case, slash, and trailing-separator variants together.
    let unassigned_query = ArchivedThreadsQuery {
        unassigned_execution_root: Some(r"c:\REPOS\legacyapp\".into()),
        ..Default::default()
    };
    let unassigned_page = store.list_archived_threads(&unassigned_query).unwrap();
    let unassigned_page_ids: Vec<Uuid> = unassigned_page.items.iter().map(|t| t.id).collect();
    assert_eq!(unassigned_page.total_count, 3);
    assert_eq!(
        unassigned_page_ids,
        vec![t_unassigned_win, t_unassigned_slash, t_unassigned_mixed]
    );
    assert_eq!(
        store.list_archived_thread_ids(&unassigned_query).unwrap(),
        vec![t_unassigned_win, t_unassigned_slash, t_unassigned_mixed]
    );

    // WSL2 UNC casing and Windows verbatim prefixes collapse to the same archive root key.
    let wsl_ws_id = Uuid::new_v4();
    let t_wsl_bound = Uuid::new_v4();
    let t_wsl_verbatim = Uuid::new_v4();
    let t_wsl_case = Uuid::new_v4();
    let t_verbatim_drive = Uuid::new_v4();
    {
        let tx = store.connection.transaction().unwrap();
        tx.execute(
            "INSERT INTO workspaces (id, path, identity_key, name, last_opened_at, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, 1000, 1000, 1000)",
            params![
                wsl_ws_id,
                r"\\wsl.localhost\Ubuntu\home\dev\Repo",
                "//wsl.localhost/ubuntu/home/dev/repo",
                "WSL Repo"
            ],
        )
        .unwrap();
        let mut insert = tx
            .prepare(
                "INSERT INTO threads (
                     id, workspace_id, execution_root_path, provider_id, instance_id,
                     title, permission_mode, archived_at, created_at, updated_at
                 ) VALUES (?1, ?2, ?3, 'codex', 'codex', ?4, 'read_only', ?5, ?5, ?5)",
            )
            .unwrap();
        insert
            .execute(params![
                t_wsl_bound,
                Some(wsl_ws_id),
                r"\\wsl.localhost\Ubuntu\home\dev\Repo",
                "WSL Bound",
                9500_i64
            ])
            .unwrap();
        insert
            .execute(params![
                t_wsl_verbatim,
                None::<Uuid>,
                r"\\?\UNC\wsl.localhost\Ubuntu\home\dev\Repo\",
                "WSL Verbatim Orphan",
                9400_i64
            ])
            .unwrap();
        insert
            .execute(params![
                t_wsl_case,
                None::<Uuid>,
                r"\\wsl.localhost\ubuntu\home\dev\repo",
                "WSL Case Orphan",
                9300_i64
            ])
            .unwrap();
        insert
            .execute(params![
                t_verbatim_drive,
                None::<Uuid>,
                r"\\?\C:\Repos\Alpha",
                "Verbatim Drive Orphan",
                8950_i64
            ])
            .unwrap();
        drop(insert);
        tx.commit().unwrap();
    }

    let wsl_query = ArchivedThreadsQuery {
        workspace_id: Some(wsl_ws_id),
        ..Default::default()
    };
    assert_eq!(
        store.list_archived_thread_ids(&wsl_query).unwrap(),
        vec![t_wsl_bound, t_wsl_verbatim, t_wsl_case]
    );
    assert_eq!(
        store.list_archived_thread_ids(&ws_query).unwrap(),
        vec![
            t_bound,
            t_verbatim_drive,
            t_orphan_ws_slash,
            t_orphan_ws_upper
        ]
    );
}

/// Verifies `threads` baseline v1 exposes `origin`, `mcp_caller_label`, and `mcp_parent_thread_id`
/// with `ON DELETE SET NULL` (strictly NOT `CASCADE`), enforces column `CHECK` constraints, and
/// rejects candidate snapshots missing any of the 3 new columns.
#[test]
fn threads_mcp_columns_round_trip_and_parent_delete_sets_null_without_cascade() {
    use crate::model::ThreadOrigin;

    let dir = tempfile::tempdir().unwrap();
    let db_path = dir.path().join("agent.sqlite3");
    let ws_dir = dir.path().join("ws");
    std::fs::create_dir_all(&ws_dir).unwrap();
    let canonical = crate::workspace::canonicalize_local_workspace(&ws_dir).unwrap();

    let (mut store, _) = Store::open(&db_path).unwrap();

    let mut parent = sample_thread(ws_dir.clone(), "claude");
    parent.origin = ThreadOrigin::McpExternal;
    parent.mcp_caller_label = Some("Cursor".to_string());
    store
        .insert_thread_with_workspace(Some(&canonical), &mut parent, 1_000)
        .unwrap();

    let loaded_parent = store.thread(parent.id).unwrap();
    assert_eq!(loaded_parent.origin, ThreadOrigin::McpExternal);
    assert_eq!(loaded_parent.mcp_caller_label.as_deref(), Some("Cursor"));
    assert_eq!(loaded_parent.mcp_parent_thread_id, None);

    let mut child = sample_thread(ws_dir.clone(), "codex");
    child.origin = ThreadOrigin::McpInternal;
    child.mcp_caller_label = Some("pamu-internal".to_string());
    child.mcp_parent_thread_id = Some(parent.id);
    store
        .insert_thread_with_workspace(Some(&canonical), &mut child, 2_000)
        .unwrap();

    let loaded_child = store.thread(child.id).unwrap();
    assert_eq!(loaded_child.origin, ThreadOrigin::McpInternal);
    assert_eq!(
        loaded_child.mcp_caller_label.as_deref(),
        Some("pamu-internal")
    );
    assert_eq!(loaded_child.mcp_parent_thread_id, Some(parent.id));

    // Reject invalid origin and self-parenting at the SQLite CHECK boundary.
    assert!(
        store
            .connection
            .execute(
                "UPDATE threads SET origin = 'invalid_origin' WHERE id = ?1",
                [child.id],
            )
            .is_err()
    );
    assert!(
        store
            .connection
            .execute(
                "UPDATE threads SET mcp_parent_thread_id = id WHERE id = ?1",
                [child.id],
            )
            .is_err()
    );

    // Deleting the parent thread must preserve the child thread with `mcp_parent_thread_id = NULL`.
    store.delete_thread(parent.id).unwrap();
    assert!(store.thread(parent.id).is_err());
    let surviving_child = store.thread(child.id).unwrap();
    assert_eq!(surviving_child.id, child.id);
    assert_eq!(surviving_child.origin, ThreadOrigin::McpInternal);
    assert_eq!(surviving_child.mcp_parent_thread_id, None);

    // Candidate snapshot missing `mcp_parent_thread_id` must fail baseline table verification.
    let legacy_conn = rusqlite::Connection::open_in_memory().unwrap();
    legacy_conn
        .execute_batch("PRAGMA user_version = 1;")
        .unwrap();
    for table in [
        "workspaces",
        "workspace_extension_overrides",
        "threads",
        "thread_session_cursors",
        "turns",
        "turn_items",
        "turn_checkpoints",
        "thread_plans",
        "thread_drafts",
        "thread_queued_followups",
        "thread_pull_requests",
        "thread_context_handoffs",
        "thread_search_docs",
        "thread_search_fts",
        "scheduled_tasks",
        "scheduled_task_runs",
        "usage_records",
        "usage_daily_rollups",
    ] {
        legacy_conn
            .execute(&format!("CREATE TABLE {table} (id INTEGER)"), [])
            .unwrap();
    }
    assert!(super::schema::verify_required_tables(&legacy_conn).is_err());
}
