//! Unit tests for SQLite session store migrations (v0/v2 -> v3), version safety, workspace caps,
//! turn item preview bounds, execution plan persistence, and on-demand detail retrieval.

use std::{collections::HashMap, path::PathBuf};

use rusqlite::OptionalExtension;

use super::{
    migrations::MIGRATIONS, threads::SQLITE_AUTO_VACUUM_INCREMENTAL, workspaces::MAX_WORKSPACES, *,
};
use crate::{
    model::{
        ExecutionPlan, InteractionRequest, PermissionMode, PlanStep, PlanStepStatus,
        ProviderSettings, Thread, ThreadSnapshot, ToolCallStatus, ToolKind, Turn, TurnItem,
        TurnItemDetail, TurnStatus,
    },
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
        provider: ProviderSettings::new(provider),
        instance_id: provider.into(),
        instance_display_name: None,
        instance_accent_color: None,
        instance_deleted: false,
        title: None,
        title_locked: false,
        native_session: None,
        active_binding_id: None,
        binding_count: 0,
        forked_from_thread_id: None,
        forked_from_turn_id: None,
        forked_from_turn_ordinal: None,
        imported_from_native: false,
        import_source_provider: None,
        import_history_truncated: false,
        imported_at: None,
        context_usage: None,
        context_usage_pending: false,
        permission_mode: PermissionMode::ReadOnly,
        model_id: None,
        reasoning_effort: None,
        pinned_at: None,
        archived_at: None,
        created_at: 1000,
        updated_at: 1000,
    }
}

/// Verifies legacy v0 databases upgrade through v1 -> v2 -> v3, backfill workspaces and pre-v3 turn items.
#[test]
fn migrates_legacy_v0_database_to_current_version() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("agent.sqlite3");
    let thread_id = Uuid::new_v4();
    let turn_id = Uuid::new_v4();
    {
        let conn = Connection::open(&path).unwrap();
        conn.execute_batch(
            "CREATE TABLE threads (
                 id BLOB PRIMARY KEY NOT NULL,
                 workspace TEXT NOT NULL,
                 provider TEXT NOT NULL,
                 executable_path TEXT,
                 native_session TEXT,
                 seq INTEGER NOT NULL DEFAULT 0
             );
             CREATE TABLE turns (
                 thread_id BLOB NOT NULL REFERENCES threads(id),
                 id BLOB NOT NULL,
                 prompt TEXT NOT NULL,
                 response TEXT NOT NULL DEFAULT '',
                 status TEXT NOT NULL,
                 error TEXT,
                 PRIMARY KEY (thread_id, id)
             );",
        )
        .unwrap();
        conn.execute(
            "INSERT INTO threads (id, workspace, provider, native_session, seq) VALUES (?, ?, ?, ?, ?)",
            params![thread_id, "/tmp/demo", "codex", "native-1", 3_i64],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO turns (thread_id, id, prompt, response, status) VALUES (?, ?, ?, ?, ?)",
            params![thread_id, turn_id, "hi", "hello", "completed"],
        )
        .unwrap();
    }

    let (store, reconciled) = Store::open(&path).unwrap();
    assert!(reconciled.is_empty());
    assert_eq!(
        read_schema_version(&store.connection).unwrap(),
        CURRENT_SCHEMA_VERSION
    );
    let workspaces = store.list_workspaces().unwrap();
    assert_eq!(workspaces.len(), 1);
    assert_eq!(workspaces[0].name, "demo");
    let snapshot = snapshot_default(&store, thread_id, Vec::new()).unwrap();
    assert_eq!(snapshot.thread.workspace_id, Some(workspaces[0].id));
    assert_eq!(snapshot.thread.native_session.as_deref(), Some("native-1"));
    assert_eq!(snapshot.thread.provider.server_url, None);
    assert_eq!(snapshot.turns.len(), 1);
    assert_eq!(snapshot.turns[0].response, "hello");
    assert_eq!(snapshot.turns[0].items.len(), 1);
    assert!(matches!(
        &snapshot.turns[0].items[0],
        TurnItem::AssistantText { text, .. } if text == "hello"
    ));
}

/// Verifies v2 databases migrate cleanly to v3, preserving pre-v3 plain-text turns as `assistant_text` items
/// and synthesizing structured `FailureDetail` for legacy failed turns.
#[test]
fn migrates_v2_database_to_v3_preserving_plain_text_and_legacy_failures() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("agent.sqlite3");
    let ws_id = Uuid::new_v4();
    let thread_id = Uuid::new_v4();
    let ok_turn = Uuid::new_v4();
    let fail_turn = Uuid::new_v4();
    let err_id = Uuid::new_v4();
    {
        let conn = Connection::open(&path).unwrap();
        conn.execute_batch(
            "CREATE TABLE workspaces (
                 id BLOB PRIMARY KEY NOT NULL,
                 path TEXT NOT NULL,
                 identity_key TEXT NOT NULL UNIQUE,
                 name TEXT NOT NULL,
                 last_opened_at INTEGER NOT NULL
             );
             CREATE TABLE threads (
                 id BLOB PRIMARY KEY NOT NULL,
                 workspace TEXT NOT NULL,
                 provider TEXT NOT NULL,
                 executable_path TEXT,
                 native_session TEXT,
                 seq INTEGER NOT NULL DEFAULT 0,
                 server_url TEXT,
                 workspace_id BLOB REFERENCES workspaces(id),
                 created_at INTEGER NOT NULL DEFAULT 0,
                 updated_at INTEGER NOT NULL DEFAULT 0
             );
             CREATE TABLE turns (
                 thread_id BLOB NOT NULL REFERENCES threads(id),
                 id BLOB NOT NULL,
                 prompt TEXT NOT NULL,
                 response TEXT NOT NULL DEFAULT '',
                 status TEXT NOT NULL,
                 error TEXT,
                 PRIMARY KEY (thread_id, id)
             );",
        )
        .unwrap();
        conn.pragma_update(None, "user_version", 2_i64).unwrap();
        conn.execute(
            "INSERT INTO workspaces (id, path, identity_key, name, last_opened_at) VALUES (?, ?, ?, ?, ?)",
            params![ws_id, "/tmp/v2", "/tmp/v2", "v2", 100_i64],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO threads (id, workspace, provider, seq, workspace_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
            params![thread_id, "/tmp/v2", "claude", 5_i64, ws_id, 100_i64, 200_i64],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO turns (thread_id, id, prompt, response, status) VALUES (?, ?, ?, ?, ?)",
            params![thread_id, ok_turn, "explain", "## Markdown ok", "completed"],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO turns (thread_id, id, prompt, response, status, error) VALUES (?, ?, ?, ?, ?, ?)",
            params![
                thread_id,
                fail_turn,
                "broken",
                "",
                "failed",
                format!("HTTP 429 rate limit exceeded\n错误编号：{err_id}"),
            ],
        )
        .unwrap();
    }

    let (store, reconciled) = Store::open(&path).unwrap();
    assert!(reconciled.is_empty());
    assert_eq!(
        read_schema_version(&store.connection).unwrap(),
        CURRENT_SCHEMA_VERSION
    );

    let snapshot = snapshot_default(&store, thread_id, Vec::new()).unwrap();
    assert_eq!(snapshot.plan, None);
    assert_eq!(snapshot.turns.len(), 2);
    assert_eq!(snapshot.turns[0].response, "## Markdown ok");
    assert_eq!(snapshot.turns[0].items.len(), 1);
    assert!(matches!(
        &snapshot.turns[0].items[0],
        TurnItem::AssistantText { text, .. } if text == "## Markdown ok"
    ));
    let failure = snapshot.turns[1].failure.as_ref().unwrap();
    assert_eq!(failure.error_id, err_id);
    assert_eq!(failure.category, crate::model::FailureCategory::RateLimit);
    assert!(failure.retryable);
}

/// Verifies snapshots project completed tool/reasoning items to `<= 4 KiB` previews while
/// `get_turn_item_detail` returns the full retained 64 KiB / 32 KiB payload and plans persist cleanly.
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
        binding_id: None,
        model_id: None,
        prompt: "run checks".into(),
        response: String::new(),
        status: TurnStatus::Running,
        permission_mode: PermissionMode::ReadOnly,
        attachments: Vec::new(),
        references: Vec::new(),
        queue: None,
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
                output: Some(full_output.clone()),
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
            &TurnCheckpoint {
                turn_id,
                response: "All green",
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
            output_truncated,
            has_more_detail,
            ..
        } => {
            assert!(input.as_deref().unwrap().len() <= MAX_SNAPSHOT_PREVIEW_BYTES);
            let out_preview = output.as_deref().unwrap();
            assert!(out_preview.len() <= MAX_SNAPSHOT_PREVIEW_BYTES);
            assert!(out_preview.starts_with("\x1b[32m"));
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
            output: Some(full_output),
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

/// Verifies a second store open against the same database path fails with DatabaseInUse.
#[test]
fn rejects_concurrent_database_open() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("agent.sqlite3");
    let (_first, _) = Store::open(&path).unwrap();
    let error = match Store::open(&path) {
        Ok(_) => panic!("expected second open to fail with lock conflict"),
        Err(error) => error,
    };
    assert_eq!(
        error.code(),
        crate::host_contracts::CommandFailureCode::DatabaseInUse
    );
    assert!(matches!(
        error,
        RuntimeError::Storage(crate::error::StorageError::OpenFailed(ref failure))
            if failure.kind == StorageFailureKind::DatabaseLocked
    ));
}

/// Verifies the registered migration table covers versions 1..=CURRENT_SCHEMA_VERSION without gaps.
#[test]
fn migration_table_is_strictly_contiguous() {
    let versions: Vec<i64> = MIGRATIONS
        .iter()
        .map(|migration| migration.target_version)
        .collect();
    let expected: Vec<i64> = (1..=CURRENT_SCHEMA_VERSION).collect();
    assert_eq!(versions, expected);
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
    store.bind_session(thread_a.id, "native-session-a").unwrap();
    let ws_a_id = thread_a.workspace_id.unwrap();

    let moved_canonical = canonicalize_local_workspace(&moved_dir).unwrap();
    let relocated = store
        .relocate_workspace(ws_a_id, &moved_canonical, 200)
        .unwrap();
    assert_eq!(relocated.id, ws_a_id);
    assert_eq!(relocated.path, moved_canonical.path);
    let loaded = store.thread(thread_a.id).unwrap();
    assert_eq!(loaded.workspace, moved_canonical.path);
    assert_eq!(loaded.native_session.as_deref(), Some("native-session-a"));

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

/// Verifies removing a workspace succeeds when empty and fails while threads remain bound.
#[test]
fn removes_only_empty_workspaces() {
    let dir = tempfile::tempdir().unwrap();
    let ws_dir = dir.path().join("Removable");
    std::fs::create_dir_all(&ws_dir).unwrap();
    let canonical = canonicalize_local_workspace(&ws_dir).unwrap();

    let (mut store, _) = Store::open(&dir.path().join("agent.sqlite3")).unwrap();
    let empty_ws = store.upsert_workspace(&canonical, 100).unwrap();
    store.remove_workspace(empty_ws.id).unwrap();
    assert!(store.list_workspaces().unwrap().is_empty());

    let mut thread = sample_thread(canonical.path.clone(), "codex");
    store
        .insert_thread_with_workspace(Some(&canonical), &mut thread, 200)
        .unwrap();
    let error = store
        .remove_workspace(thread.workspace_id.unwrap())
        .unwrap_err();
    assert!(matches!(
        error,
        RuntimeError::Core(crate::error::RuntimeCoreError::WorkspaceHasThreads)
    ));
}

/// Verifies v3 databases migrate losslessly to v4, enable `auto_vacuum = INCREMENTAL`,
/// backfill FTS5 for titles/prompts/assistant text (excluding tool outputs), and stay untouched on v5+.
#[test]
fn migrates_v3_database_to_v4_enables_incremental_vacuum_and_backfills_fts5() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("agent.sqlite3");
    let ws_id = Uuid::new_v4();
    let thread_id = Uuid::new_v4();
    let turn_id = Uuid::new_v4();
    {
        let conn = Connection::open(&path).unwrap();
        // Force legacy NONE auto_vacuum to prove v4 upgrade runs one-time VACUUM to activate INCREMENTAL.
        conn.execute_batch(
            "PRAGMA auto_vacuum = NONE;
             CREATE TABLE workspaces (
                 id BLOB PRIMARY KEY NOT NULL,
                 path TEXT NOT NULL,
                 identity_key TEXT NOT NULL UNIQUE,
                 name TEXT NOT NULL,
                 last_opened_at INTEGER NOT NULL
             );
             CREATE TABLE threads (
                 id BLOB PRIMARY KEY NOT NULL,
                 workspace TEXT NOT NULL,
                 provider TEXT NOT NULL,
                 executable_path TEXT,
                 native_session TEXT,
                 seq INTEGER NOT NULL DEFAULT 0,
                 server_url TEXT,
                 workspace_id BLOB REFERENCES workspaces(id),
                 created_at INTEGER NOT NULL DEFAULT 0,
                 updated_at INTEGER NOT NULL DEFAULT 0
             );
             CREATE TABLE turns (
                 thread_id BLOB NOT NULL REFERENCES threads(id),
                 id BLOB NOT NULL,
                 prompt TEXT NOT NULL,
                 response TEXT NOT NULL DEFAULT '',
                 status TEXT NOT NULL,
                 error TEXT,
                 started_at INTEGER NOT NULL DEFAULT 0,
                 completed_at INTEGER,
                 failure_json TEXT,
                 PRIMARY KEY (thread_id, id)
             );
             CREATE TABLE turn_items (
                 thread_id BLOB NOT NULL,
                 turn_id BLOB NOT NULL,
                 item_id TEXT NOT NULL,
                 ordinal INTEGER NOT NULL,
                 kind TEXT NOT NULL,
                 status TEXT,
                 payload_json TEXT NOT NULL,
                 created_at INTEGER NOT NULL DEFAULT 0,
                 completed_at INTEGER,
                 PRIMARY KEY (thread_id, turn_id, item_id),
                 FOREIGN KEY (thread_id, turn_id) REFERENCES turns(thread_id, id) ON DELETE CASCADE
             );
             CREATE TABLE thread_plans (
                 thread_id BLOB PRIMARY KEY NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
                 explanation TEXT,
                 steps_json TEXT NOT NULL,
                 updated_at INTEGER NOT NULL
             );",
        )
        .unwrap();
        conn.pragma_update(None, "user_version", 3_i64).unwrap();
        conn.execute(
            "INSERT INTO workspaces (id, path, identity_key, name, last_opened_at) VALUES (?, ?, ?, ?, ?)",
            params![ws_id, "/tmp/v3", "/tmp/v3", "v3", 100_i64],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO threads (id, workspace, provider, native_session, seq, workspace_id, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
            params![thread_id, "/tmp/v3", "codex", "native-v3", 2_i64, ws_id, 100_i64, 250_i64],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO turns (thread_id, id, prompt, response, status, started_at, completed_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)",
            params![
                thread_id,
                turn_id,
                "排查登录鉴权超时",
                "已定位令牌刷新异常",
                "completed",
                120_i64,
                250_i64
            ],
        )
        .unwrap();
        let tool_item = TurnItem::ToolCall {
            id: "tool-1".into(),
            call_id: "call-1".into(),
            tool_kind: ToolKind::Command,
            tool_name: "Bash".into(),
            title: "run diagnostics".into(),
            status: ToolCallStatus::Completed,
            command: Some("echo SECRET_TOOL_NOISE_XYZ".into()),
            input: None,
            input_truncated: false,
            output: Some("RAW_TOOL_NOISE_99999".into()),
            output_truncated: false,
            result: None,
            result_truncated: false,
            exit_code: Some(0),
            error: None,
            has_more_detail: false,
            started_at: 130,
            completed_at: 140.into(),
        };
        conn.execute(
            "INSERT INTO turn_items (thread_id, turn_id, item_id, ordinal, kind, status, payload_json, created_at, completed_at)
             VALUES (?, ?, ?, 0, 'tool_call', 'completed', ?, 130, 140)",
            params![
                thread_id,
                turn_id,
                "tool-1",
                serde_json::to_string(&tool_item).unwrap()
            ],
        )
        .unwrap();
    }

    let (store, reconciled) = Store::open(&path).unwrap();
    assert!(reconciled.is_empty());
    assert_eq!(
        read_schema_version(&store.connection).unwrap(),
        CURRENT_SCHEMA_VERSION
    );
    assert_eq!(
        store.auto_vacuum_mode().unwrap(),
        SQLITE_AUTO_VACUUM_INCREMENTAL
    );

    let thread = store.thread(thread_id).unwrap();
    assert_eq!(thread.title.as_deref(), Some("排查登录鉴权超时"));
    assert!(!thread.title_locked);
    assert_eq!(thread.pinned_at, None);
    assert_eq!(thread.archived_at, None);
    assert_eq!(thread.created_at, 100);
    assert_eq!(thread.updated_at, 250);

    // Backfilled FTS5 matches title/prompt/assistant prose, and excludes raw tool output noise.
    assert_eq!(
        store.search_fts_thread_ids("鉴权超时").unwrap(),
        vec![thread_id]
    );
    assert_eq!(
        store.search_fts_thread_ids("令牌刷新").unwrap(),
        vec![thread_id]
    );
    assert!(
        store
            .search_fts_thread_ids("RAW_TOOL_NOISE_99999")
            .unwrap()
            .is_empty()
    );
}

/// Verifies freshly created v5 databases start with `auto_vacuum = INCREMENTAL` immediately.
#[test]
fn fresh_v5_database_enables_incremental_auto_vacuum() {
    let dir = tempfile::tempdir().unwrap();
    let (store, _) = Store::open(&dir.path().join("fresh.sqlite3")).unwrap();
    assert_eq!(
        read_schema_version(&store.connection).unwrap(),
        CURRENT_SCHEMA_VERSION
    );
    assert_eq!(
        store.auto_vacuum_mode().unwrap(),
        SQLITE_AUTO_VACUUM_INCREMENTAL
    );
}

/// Verifies v4 databases migrate losslessly to v5 with safe `read_only` defaults,
/// preserve `auto_vacuum = INCREMENTAL`, and reconcile `'queued'` turns on startup restart.
#[test]
fn migrates_v4_database_to_v5_and_reconciles_queued_turns_on_startup() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("agent.sqlite3");
    let ws_id = Uuid::new_v4();
    let thread_id = Uuid::new_v4();
    let completed_turn = Uuid::new_v4();
    let queued_turn = Uuid::new_v4();
    {
        let conn = Connection::open(&path).unwrap();
        conn.execute_batch(
            "PRAGMA auto_vacuum = INCREMENTAL;
             CREATE TABLE workspaces (
                 id BLOB PRIMARY KEY NOT NULL,
                 path TEXT NOT NULL,
                 identity_key TEXT NOT NULL UNIQUE,
                 name TEXT NOT NULL,
                 last_opened_at INTEGER NOT NULL
             );
             CREATE TABLE threads (
                 id BLOB PRIMARY KEY NOT NULL,
                 workspace TEXT NOT NULL,
                 provider TEXT NOT NULL,
                 executable_path TEXT,
                 native_session TEXT,
                 seq INTEGER NOT NULL DEFAULT 0,
                 server_url TEXT,
                 workspace_id BLOB REFERENCES workspaces(id),
                 created_at INTEGER NOT NULL DEFAULT 0,
                 updated_at INTEGER NOT NULL DEFAULT 0,
                 title TEXT,
                 title_locked INTEGER NOT NULL DEFAULT 0,
                 pinned_at INTEGER,
                 archived_at INTEGER
             );
             CREATE TABLE turns (
                 thread_id BLOB NOT NULL REFERENCES threads(id),
                 id BLOB NOT NULL,
                 prompt TEXT NOT NULL,
                 response TEXT NOT NULL DEFAULT '',
                 status TEXT NOT NULL,
                 error TEXT,
                 started_at INTEGER NOT NULL DEFAULT 0,
                 completed_at INTEGER,
                 failure_json TEXT,
                 PRIMARY KEY (thread_id, id)
             );
             CREATE TABLE turn_items (
                 thread_id BLOB NOT NULL,
                 turn_id BLOB NOT NULL,
                 item_id TEXT NOT NULL,
                 ordinal INTEGER NOT NULL,
                 kind TEXT NOT NULL,
                 status TEXT,
                 payload_json TEXT NOT NULL,
                 created_at INTEGER NOT NULL DEFAULT 0,
                 completed_at INTEGER,
                 PRIMARY KEY (thread_id, turn_id, item_id),
                 FOREIGN KEY (thread_id, turn_id) REFERENCES turns(thread_id, id) ON DELETE CASCADE
             );
             CREATE TABLE thread_plans (
                 thread_id BLOB PRIMARY KEY NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
                 explanation TEXT,
                 steps_json TEXT NOT NULL,
                 updated_at INTEGER NOT NULL
             );",
        )
        .unwrap();
        conn.pragma_update(None, "user_version", 4_i64).unwrap();
        conn.execute(
            "INSERT INTO workspaces (id, path, identity_key, name, last_opened_at) VALUES (?, ?, ?, ?, ?)",
            params![ws_id, "/tmp/v4", "/tmp/v4", "v4", 100_i64],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO threads (id, workspace, provider, seq, workspace_id, created_at, updated_at, title)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
            params![thread_id, "/tmp/v4", "claude", 4_i64, ws_id, 100_i64, 200_i64, "Legacy v4"],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO turns (thread_id, id, prompt, response, status, started_at, completed_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)",
            params![
                thread_id,
                completed_turn,
                "hello",
                "world",
                "completed",
                110_i64,
                150_i64
            ],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO turns (thread_id, id, prompt, response, status, started_at)
             VALUES (?, ?, ?, ?, ?, ?)",
            params![
                thread_id,
                queued_turn,
                "pending edit",
                "",
                "queued",
                180_i64
            ],
        )
        .unwrap();
    }

    let (store, reconciled) = Store::open(&path).unwrap();
    assert_eq!(
        read_schema_version(&store.connection).unwrap(),
        CURRENT_SCHEMA_VERSION
    );
    assert_eq!(
        store.auto_vacuum_mode().unwrap(),
        SQLITE_AUTO_VACUUM_INCREMENTAL
    );

    assert_eq!(reconciled.len(), 1);
    assert_eq!(reconciled[0].thread_id, thread_id);
    assert_eq!(reconciled[0].turn_id, queued_turn);
    assert_eq!(reconciled[0].previous_status, TurnStatus::Queued);

    let snapshot = snapshot_default(&store, thread_id, Vec::new()).unwrap();
    assert_eq!(snapshot.thread.permission_mode, PermissionMode::ReadOnly);
    assert_eq!(snapshot.thread.model_id, None);
    assert_eq!(snapshot.thread.reasoning_effort, None);
    assert_eq!(snapshot.turns.len(), 2);
    assert_eq!(snapshot.turns[0].permission_mode, PermissionMode::ReadOnly);
    assert!(snapshot.turns[0].attachments.is_empty());
    assert!(snapshot.turns[0].references.is_empty());
    assert_eq!(snapshot.turns[1].status, TurnStatus::Interrupted);
    assert_eq!(
        snapshot.turns[1].error.as_deref(),
        Some(INTERRUPTED_UNSTARTED_BY_RESTART_REASON)
    );
    assert_eq!(snapshot.turns[1].queue, None);
}

/// Verifies `ACTIVE_TURN_STATUS_SQL_LIST` matches every non-terminal `TurnStatus` variant 1:1.
#[test]
fn active_turn_status_sql_list_matches_all_non_terminal_variants() {
    let all_variants = [
        TurnStatus::Queued,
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
            TurnStatus::Queued
            | TurnStatus::Starting
            | TurnStatus::Running
            | TurnStatus::Stopping => true,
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
        super::migrations::ACTIVE_TURN_STATUS_SQL_LIST,
        expected_list
    );
}

/// Verifies the ordered migration table covers every version contiguously up to `CURRENT_SCHEMA_VERSION`.
#[test]
fn migration_table_is_contiguous_through_current_schema_version() {
    let versions: Vec<i64> = MIGRATIONS.iter().map(|m| m.target_version).collect();
    let expected: Vec<i64> = (1..=CURRENT_SCHEMA_VERSION).collect();
    assert_eq!(versions, expected);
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
    use super::search_query::normalize_search_query;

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
    use super::search_query::{build_fts5_match_expr, quote_fts5_literal};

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
    use super::search_query::{collapse_whitespace, find_case_insensitive_offset};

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
    use super::search_query::match_and_build_snippet;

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
    use super::search_query::{finalize_hits, record_turn_hit};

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

/// Verifies a v5 SQLite database migrates cleanly to v6 with null `worktree_path`/`worktree_branch`
/// on existing threads, creates the normalized worktree path expression index, and resolves associated
/// threads across path separator and trailing-slash variations (including archived threads).
#[test]
fn migrates_v5_database_to_v6_with_null_worktree_columns_and_normalized_index() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("agent.sqlite3");
    let ws_id = Uuid::new_v4();
    let legacy_thread_id = Uuid::new_v4();
    {
        let conn = Connection::open(&path).unwrap();
        conn.execute_batch("PRAGMA auto_vacuum = INCREMENTAL;")
            .unwrap();
        // Run migrations 1..=5 to build a v5 database prior to v6 columns.
        let tx = conn.unchecked_transaction().unwrap();
        for migration in MIGRATIONS.iter().take(5) {
            (migration.apply)(&tx).unwrap();
            tx.pragma_update(None, "user_version", migration.target_version)
                .unwrap();
        }
        tx.execute(
            "INSERT INTO workspaces (id, path, identity_key, name, last_opened_at) VALUES (?, ?, ?, ?, ?)",
            params![ws_id, "/tmp/v6-repo", "/tmp/v6-repo", "v6-repo", 100_i64],
        )
        .unwrap();
        tx.execute(
            "INSERT INTO threads (id, workspace_id, workspace, provider, permission_mode, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)",
            params![
                legacy_thread_id,
                ws_id,
                "/tmp/v6-repo",
                "codex",
                "read_only",
                100_i64,
                100_i64
            ],
        )
        .unwrap();
        tx.commit().unwrap();
    }

    let (mut store, reconciled) = Store::open(&path).unwrap();
    assert!(reconciled.is_empty());
    assert_eq!(
        read_schema_version(&store.connection).unwrap(),
        CURRENT_SCHEMA_VERSION
    );

    // Existing v6 thread retains null worktree metadata.
    let legacy = store.thread(legacy_thread_id).unwrap();
    assert_eq!(legacy.worktree_path, None);
    assert_eq!(legacy.worktree_branch, None);

    // Insert active + archived worktree threads under the same workspace and verify indexed reverse lookup.
    let wt_dir = dir
        .path()
        .join("worktrees")
        .join("a1b2c3d4")
        .join("v6-repo");
    std::fs::create_dir_all(&wt_dir).unwrap();
    let wt_canonical = dunce::canonicalize(&wt_dir).unwrap();
    let ws_canonical = CanonicalWorkspace {
        path: PathBuf::from("/tmp/v6-repo"),
        path_str: "/tmp/v6-repo".into(),
        identity_key: "/tmp/v6-repo".into(),
        name: "v6-repo".into(),
    };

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

    // Verify SQLite query planner uses the normalized worktree path index.
    let plan: Vec<String> = store
        .connection
        .prepare(
            "EXPLAIN QUERY PLAN
             SELECT id FROM threads
             WHERE CASE WHEN worktree_path IS NOT NULL
                        THEN lower(rtrim(replace(trim(worktree_path), '\\', '/'), '/'))
                   END = ?",
        )
        .unwrap()
        .query_map(["/tmp/example"], |row| row.get::<_, String>(3))
        .unwrap()
        .collect::<Result<_, _>>()
        .unwrap();
    assert!(
        plan.iter()
            .any(|detail| detail.contains("idx_threads_worktree_path_norm")),
        "expected query plan to use idx_threads_worktree_path_norm, got: {plan:?}"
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

/// Verifies `turn_checkpoints` and `checkpoint_restore_txs` schema creation under `CURRENT_SCHEMA_VERSION = 6`,
/// snapshot hydration, ref collection, cascade deletion on thread delete, and restart reconciliation
/// (`capturing -> error`, `applying -> interrupted`).
#[test]
fn checkpoint_tables_support_crud_cascade_delete_and_restart_reconciliation() {
    use crate::checkpoints::{
        CheckpointFileChangeKind, CheckpointFileSummary, CheckpointRestoreScope,
        CheckpointRestoreTxStatus, CheckpointStatus, after_ref_name, before_ref_name,
        pre_restore_ref_name,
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
    let tx_applying_id = Uuid::new_v4();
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
                binding_id: None,
                model_id: None,
                prompt: prompt.into(),
                response: "done".into(),
                status: TurnStatus::Completed,
                permission_mode: PermissionMode::AutoEdit,
                attachments: Vec::new(),
                references: Vec::new(),
                queue: None,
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
            workspace_id: Some(ws_id),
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
            total_files: 1,
            total_additions: 12,
            total_deletions: 3,
            error_code: None,
            error_message: None,
            restored_at: None,
            created_at: 210,
            updated_at: 215,
        };
        store.upsert_turn_checkpoint(&ready_cp).unwrap();

        let capturing_cp = StoredTurnCheckpoint {
            turn_id: turn_capturing_id,
            thread_id,
            workspace_id: Some(ws_id),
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
            total_files: 0,
            total_additions: 0,
            total_deletions: 0,
            error_code: None,
            error_message: None,
            restored_at: None,
            created_at: 310,
            updated_at: 310,
        };
        store.upsert_turn_checkpoint(&capturing_cp).unwrap();

        let applying_tx = StoredCheckpointRestoreTx {
            id: tx_applying_id,
            thread_id,
            target_turn_id: turn_ready_id,
            scope: CheckpointRestoreScope::Turn,
            execution_root: "/virtual/checkpoints".into(),
            repo_root: "/virtual/checkpoints".into(),
            pre_restore_ref: pre_restore_ref_name(thread_id, tx_applying_id),
            pre_restore_commit: "4444444444444444444444444444444444444444".into(),
            selected_paths: vec!["src/app.ts".into()],
            status: CheckpointRestoreTxStatus::Applying,
            error_code: None,
            error_message: None,
            started_at: 400,
            finished_at: None,
        };
        store.insert_checkpoint_restore_tx(&applying_tx).unwrap();

        // Thread and workspace ref collection returns all before, after, and pre-restore refs.
        let thread_refs = store.collect_thread_checkpoint_refs(thread_id).unwrap();
        assert_eq!(thread_refs.len(), 4);
        let ws_refs = store.collect_workspace_checkpoint_refs(ws_id).unwrap();
        assert_eq!(ws_refs.len(), 4);
    }

    // Reopen Store to simulate crash restart reconciliation.
    let (mut reopened, _) = Store::open(&db_path).unwrap();
    let reconciled_cp = reopened
        .turn_checkpoint(thread_id, turn_capturing_id)
        .unwrap()
        .expect("capturing checkpoint row must exist");
    assert_eq!(reconciled_cp.status, CheckpointStatus::Error);
    assert!(reconciled_cp.error_code.is_some());

    let reconciled_tx = reopened
        .checkpoint_restore_tx(tx_applying_id)
        .unwrap()
        .expect("applying tx must exist");
    assert_eq!(reconciled_tx.status, CheckpointRestoreTxStatus::Interrupted);
    assert!(reconciled_tx.finished_at.is_some());

    // Snapshot hydrates both Turn.checkpoint and ThreadSnapshot.interrupted_restore.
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
    assert_eq!(cp_summary.total_files, 1);
    assert_eq!(cp_summary.total_additions, 12);
    assert_eq!(cp_summary.total_deletions, 3);

    let interrupted = snapshot
        .interrupted_restore
        .as_ref()
        .expect("hydrated interrupted restore");
    assert_eq!(interrupted.tx_id, tx_applying_id);
    assert_eq!(interrupted.selected_paths, vec!["src/app.ts".to_string()]);

    // Status transitions, pruning, and restore tx dismissal persist cleanly.
    assert!(
        reopened
            .update_turn_checkpoint_status(
                thread_id,
                turn_ready_id,
                CheckpointStatus::Restored,
                Some(500),
                None,
                None,
                500,
            )
            .unwrap()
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

    assert!(
        reopened
            .update_checkpoint_restore_tx_status(
                tx_applying_id,
                CheckpointRestoreTxStatus::Dismissed,
                None,
                None,
                Some(520),
            )
            .unwrap()
    );
    assert!(
        reopened
            .latest_interrupted_restore_for_thread(thread_id)
            .unwrap()
            .is_none()
    );

    // Deleting the thread cascades cleanly to both `turn_checkpoints` and `checkpoint_restore_txs`.
    reopened.delete_thread(thread_id).unwrap();
    assert!(
        reopened
            .list_thread_checkpoints(thread_id)
            .unwrap()
            .is_empty()
    );
    assert!(
        reopened
            .checkpoint_restore_tx(tx_applying_id)
            .unwrap()
            .is_none()
    );
}

/// Verifies `thread_pull_requests` lives inside v6 schema, preserves `created` provenance on upsert,
/// enforces the 16/17 cap (evicting oldest `closed`/`merged`, rejecting when all 16 are `open`),
/// and reverse-looks up non-deleted linked threads cleanly.
#[test]
fn thread_pull_requests_enforces_cap_eviction_and_linked_thread_reverse_lookup() {
    use crate::{
        CommandFailureCode, PullRequestError,
        pull_requests::{
            MAX_PULL_REQUESTS_PER_THREAD, PullRequestChecksState, PullRequestLinkSource,
            PullRequestMergeability, PullRequestReviewDecision, PullRequestState,
            ThreadPullRequestLink,
        },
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
    let ws_b_id = thread_other_ws.workspace_id.unwrap();

    let make_link = |thread_id: Uuid,
                     workspace_id: Option<Uuid>,
                     pr_number: u64,
                     state: PullRequestState,
                     source: PullRequestLinkSource,
                     ts: i64| ThreadPullRequestLink {
        thread_id,
        workspace_id,
        host: "GitHub.com".into(),
        repository_key: "Buktal/Pamu".into(),
        pr_number,
        url: format!("https://github.com/Buktal/pamu/pull/{pr_number}"),
        title: format!("PR #{pr_number}"),
        state,
        is_draft: state == PullRequestState::Draft,
        head_branch: format!("feat/pr-{pr_number}"),
        base_branch: "main".into(),
        review_decision: PullRequestReviewDecision::None,
        checks_state: PullRequestChecksState::Passing,
        mergeability: PullRequestMergeability::Mergeable,
        source,
        linked_at: ts,
        updated_at: ts,
    };

    // 1. Insert exactly 16 open/draft PRs for `thread_a` (boundary sample: at ceiling).
    for number in 1..=(MAX_PULL_REQUESTS_PER_THREAD as u64) {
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
                Some(ws_a_id),
                number,
                state,
                source,
                1000 + number as i64,
            ))
            .unwrap();
        assert_eq!(saved.host, "github.com");
        assert_eq!(saved.repository_key, "buktal/pamu");
    }
    assert_eq!(
        store.list_thread_pull_requests(thread_a.id).unwrap().len(),
        MAX_PULL_REQUESTS_PER_THREAD
    );

    // 2. Updating an existing link succeeds even at ceiling and preserves `created` provenance + original `linked_at`.
    let updated_pr1 = store
        .upsert_thread_pull_request(&make_link(
            thread_a.id,
            Some(ws_a_id),
            1,
            PullRequestState::Open,
            PullRequestLinkSource::Discovered,
            5000,
        ))
        .unwrap();
    assert_eq!(updated_pr1.source, PullRequestLinkSource::Created);
    assert_eq!(updated_pr1.linked_at, 1001);
    assert_eq!(updated_pr1.updated_at, 5000);

    // 3. Attempting to link a 17th PR while all 16 are open fails with `ThreadPullRequestLimitReached`.
    let overflow_err = store
        .upsert_thread_pull_request(&make_link(
            thread_a.id,
            Some(ws_a_id),
            17,
            PullRequestState::Open,
            PullRequestLinkSource::Linked,
            6000,
        ))
        .expect_err("17th open PR must be rejected when all 16 links are open");
    assert!(matches!(
        overflow_err,
        RuntimeError::PullRequest(PullRequestError::ThreadPullRequestLimitReached)
    ));
    assert_eq!(
        overflow_err.code(),
        CommandFailureCode::ThreadPullRequestLimitReached
    );

    // 4. Mark PR #3 as merged (updated_at = 2000) and PR #2 as closed (updated_at = 1500).
    // Inserting PR #17 must evict the oldest closed/merged record (PR #2) while keeping PR #3 and all open PRs.
    store
        .upsert_thread_pull_request(&make_link(
            thread_a.id,
            Some(ws_a_id),
            3,
            PullRequestState::Merged,
            PullRequestLinkSource::Discovered,
            2000,
        ))
        .unwrap();
    store
        .upsert_thread_pull_request(&make_link(
            thread_a.id,
            Some(ws_a_id),
            2,
            PullRequestState::Closed,
            PullRequestLinkSource::Discovered,
            1500,
        ))
        .unwrap();
    store
        .upsert_thread_pull_request(&make_link(
            thread_a.id,
            Some(ws_a_id),
            17,
            PullRequestState::Open,
            PullRequestLinkSource::Created,
            7000,
        ))
        .unwrap();

    let after_eviction = store.list_thread_pull_requests(thread_a.id).unwrap();
    assert_eq!(after_eviction.len(), MAX_PULL_REQUESTS_PER_THREAD);
    assert!(after_eviction.iter().all(|item| item.pr_number != 2));
    assert!(after_eviction.iter().any(|item| item.pr_number == 3));
    assert_eq!(after_eviction[0].pr_number, 17);

    // 5. Link PR #17 to `thread_b` and `thread_other_ws` and verify reverse lookup + workspace filtering + deletion exclusion.
    store
        .upsert_thread_pull_request(&make_link(
            thread_b.id,
            Some(ws_a_id),
            17,
            PullRequestState::Open,
            PullRequestLinkSource::Discovered,
            8000,
        ))
        .unwrap();
    store
        .upsert_thread_pull_request(&make_link(
            thread_other_ws.id,
            Some(ws_b_id),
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

/// Verifies v7 `thread_session_bindings` enforce global `(instance_id, native_session)` uniqueness,
/// support dual active+historical lookup, allow re-import after thread deletion, evict the oldest
/// inactive binding beyond 64, and reactivate same-instance bindings in place without row growth.
#[test]
fn session_bindings_enforce_uniqueness_cap_eviction_and_reactivation() {
    use crate::{
        MAX_SESSION_BINDINGS_PER_THREAD,
        session_ops::{SessionBindingOrigin, SessionOpsError},
        storage::session_ops::UpsertSessionBindingInput,
    };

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

    // Activate initial binding on thread_a, then switch to a second instance so the first becomes historical.
    let first_binding = store
        .activate_session_binding(
            &UpsertSessionBindingInput {
                thread_id: thread_a.id,
                instance_id: "claude",
                provider: "claude",
                continuation_identity: None,
                native_session: "sess-shared",
                origin: SessionBindingOrigin::Imported,
                last_seen_turn_ordinal: 0,
                sync_thread_provider: true,
            },
            200,
        )
        .unwrap();
    assert!(first_binding.is_active);
    let second_binding = store
        .activate_session_binding(
            &UpsertSessionBindingInput {
                thread_id: thread_a.id,
                instance_id: "codex",
                provider: "codex",
                continuation_identity: None,
                native_session: "codex-sess-1",
                origin: SessionBindingOrigin::Switched,
                last_seen_turn_ordinal: 2,
                sync_thread_provider: true,
            },
            300,
        )
        .unwrap();
    assert!(second_binding.is_active);

    // Dual lookup finds both active and historical bindings, and blocks thread_b from claiming sess-shared.
    let owner_claude = store
        .find_native_session_owner("claude", "sess-shared")
        .unwrap()
        .expect("historical binding owner");
    assert_eq!(owner_claude.thread_id, thread_a.id);
    assert!(!owner_claude.is_active);
    let owner_codex = store
        .find_native_session_owner("codex", "codex-sess-1")
        .unwrap()
        .expect("active binding owner");
    assert_eq!(owner_codex.thread_id, thread_a.id);
    assert!(owner_codex.is_active);
    let conflict = store
        .activate_session_binding(
            &UpsertSessionBindingInput {
                thread_id: thread_b.id,
                instance_id: "claude",
                provider: "claude",
                continuation_identity: None,
                native_session: "sess-shared",
                origin: SessionBindingOrigin::Imported,
                last_seen_turn_ordinal: 0,
                sync_thread_provider: true,
            },
            350,
        )
        .unwrap_err();
    assert!(matches!(
        conflict,
        RuntimeError::SessionOps(SessionOpsError::NativeSessionAlreadyBound { thread_id })
            if thread_id == thread_a.id
    ));

    // Same-instance reactivation updates the existing claude binding in place without increasing binding_count.
    let reactivated = store
        .reactivate_instance_binding(thread_a.id, "claude", 400)
        .unwrap()
        .expect("reactivated claude binding");
    assert_eq!(reactivated.id, first_binding.id);
    assert!(reactivated.is_active);
    assert_eq!(
        store
            .list_thread_session_bindings(thread_a.id)
            .unwrap()
            .len(),
        2
    );
    assert_eq!(
        store.thread(thread_a.id).unwrap().active_binding_id,
        Some(first_binding.id)
    );

    // Fill thread_b to MAX_SESSION_BINDINGS_PER_THREAD (64), then insert #65 and verify oldest inactive is evicted.
    for idx in 1..=MAX_SESSION_BINDINGS_PER_THREAD {
        let inst = format!("inst-{idx}");
        let sess = format!("native-{idx}");
        store
            .activate_session_binding(
                &UpsertSessionBindingInput {
                    thread_id: thread_b.id,
                    instance_id: &inst,
                    provider: "codex",
                    continuation_identity: None,
                    native_session: &sess,
                    origin: SessionBindingOrigin::Switched,
                    last_seen_turn_ordinal: idx as u32,
                    sync_thread_provider: true,
                },
                1000 + idx as i64,
            )
            .unwrap();
    }
    assert_eq!(
        store
            .list_thread_session_bindings(thread_b.id)
            .unwrap()
            .len(),
        MAX_SESSION_BINDINGS_PER_THREAD
    );
    let binding_65 = store
        .activate_session_binding(
            &UpsertSessionBindingInput {
                thread_id: thread_b.id,
                instance_id: "inst-65",
                provider: "codex",
                continuation_identity: None,
                native_session: "native-65",
                origin: SessionBindingOrigin::Switched,
                last_seen_turn_ordinal: 65,
                sync_thread_provider: true,
            },
            2000,
        )
        .unwrap();
    let after_evict = store.list_thread_session_bindings(thread_b.id).unwrap();
    assert_eq!(after_evict.len(), MAX_SESSION_BINDINGS_PER_THREAD);
    assert!(after_evict.iter().all(|b| b.native_session != "native-1"));
    assert!(
        after_evict
            .iter()
            .any(|b| b.id == binding_65.id && b.is_active)
    );

    // Deleting thread_a cascades its bindings so `sess-shared` can immediately be bound to thread_b.
    store.delete_thread(thread_a.id).unwrap();
    assert_eq!(
        store
            .find_native_session_owner("claude", "sess-shared")
            .unwrap(),
        None
    );
    let reclaimed = store
        .activate_session_binding(
            &UpsertSessionBindingInput {
                thread_id: thread_b.id,
                instance_id: "claude",
                provider: "claude",
                continuation_identity: None,
                native_session: "sess-shared",
                origin: SessionBindingOrigin::Imported,
                last_seen_turn_ordinal: 66,
                sync_thread_provider: true,
            },
            2500,
        )
        .unwrap();
    assert_eq!(reclaimed.native_session, "sess-shared");
}

/// Verifies `thread_context_handoffs` stores verbatim `carried_text`, updates delivery state cleanly,
/// and cascades when the owning thread is deleted.
#[test]
fn context_handoffs_persist_verbatim_text_and_delivery_status() {
    use crate::{
        session_ops::{
            ContextHandoffDeliveryMode, ContextHandoffDeliveryStatus, ContextHandoffStrategy,
        },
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
    let inserted = store
        .insert_context_handoff(&NewContextHandoffInput {
            id: handoff_id,
            thread_id: thread.id,
            turn_id: None,
            from_instance_id: "claude",
            from_provider: "claude",
            from_model_id: Some("claude-sonnet"),
            to_instance_id: "codex",
            to_provider: "codex",
            to_model_id: Some("gpt-5"),
            strategy: ContextHandoffStrategy::FullSummary,
            delivery_mode: ContextHandoffDeliveryMode::InlinePrepend,
            delivery_status: ContextHandoffDeliveryStatus::Pending,
            carried_turn_count: 6,
            omitted_turn_count: 8,
            carried_text: verbatim,
            created_at: 500,
            completed_at: None,
        })
        .unwrap();
    assert_eq!(inserted.id, handoff_id);

    let turn_id = Uuid::new_v4();
    let updated = store
        .update_context_handoff_delivery(
            thread.id,
            handoff_id,
            ContextHandoffDeliveryStatus::Inline,
            None,
            Some(turn_id),
            Some(900),
        )
        .unwrap();
    assert_eq!(
        updated.delivery_status,
        ContextHandoffDeliveryStatus::Inline
    );

    let loaded = store
        .get_thread_context_handoff(thread.id, handoff_id)
        .unwrap();
    assert_eq!(loaded.carried_text, verbatim);
    assert_eq!(loaded.delivery_status, ContextHandoffDeliveryStatus::Inline);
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

/// Verifies `thread_subagents` and `thread_subagent_items` enforce 128-cap oldest-terminated FIFO
/// detail pruning (preserving exact `total_count`), 500-item eviction + 64 KiB UTF-8-safe truncation,
/// and startup reconciliation of non-terminal subagents to `interrupted`.
#[test]
fn thread_subagents_enforce_pruning_item_caps_and_startup_reconciliation() {
    use pamu_provider_api::{SubagentItemKind, SubagentStatus, ToolCallStatus, ToolKind};

    use crate::{
        MAX_ITEMS_PER_SUBAGENT, MAX_SUBAGENT_ITEM_TEXT_BYTES, MAX_SUBAGENTS_PER_THREAD,
        storage::session_ops::{UpsertSubagentInput, UpsertSubagentItemInput},
    };

    let dir = tempfile::tempdir().unwrap();
    let ws_dir = dir.path().join("ws");
    std::fs::create_dir_all(&ws_dir).unwrap();
    let ws = canonicalize_local_workspace(&ws_dir).unwrap();
    let db_path = dir.path().join("agent.sqlite3");

    let (thread_id, running_subagent_id, first_subagent_id) = {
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
            binding_id: None,
            model_id: None,
            prompt: "delegate work".into(),
            response: String::new(),
            status: TurnStatus::Running,
            permission_mode: PermissionMode::ReadOnly,
            attachments: Vec::new(),
            references: Vec::new(),
            queue: None,
            error: None,
            items: Vec::new(),
            failure: None,
            checkpoint: None,
            started_at: 100,
            completed_at: None,
        };
        store.insert_turn(thread.id, &turn, 1, 100).unwrap();

        // Insert 128 completed subagents + 1 running subagent (total 129 -> oldest completed #1 pruned).
        let mut first_id = Uuid::nil();
        for idx in 1..=MAX_SUBAGENTS_PER_THREAD {
            let summary = store
                .upsert_thread_subagent(
                    &UpsertSubagentInput {
                        thread_id: thread.id,
                        parent_turn_id: turn_id,
                        parent_tool_call_id: None,
                        native_subagent_id: &format!("sub-{idx}"),
                        name: &format!("Worker {idx}"),
                        role: Some("explore"),
                        task_title: Some("Inspect files"),
                        prompt_preview: None,
                        status: SubagentStatus::Completed,
                        can_cancel: false,
                        has_detailed_stream: true,
                        current_step_summary: Some("done"),
                        started_at: 1000 + idx as i64,
                        ended_at: Some(2000 + idx as i64),
                    },
                    2000 + idx as i64,
                )
                .unwrap();
            if idx == 1 {
                first_id = summary.id;
                store
                    .upsert_subagent_item(
                        &UpsertSubagentItemInput {
                            subagent_id: summary.id,
                            thread_id: thread.id,
                            item_id: "initial-item",
                            kind: SubagentItemKind::AssistantText,
                            title: Some("Note"),
                            tool_name: None,
                            tool_kind: None,
                            status: None,
                            text: Some("hello"),
                            input_preview: None,
                            output: None,
                            output_truncated: false,
                            error: None,
                            created_at: 1500,
                            completed_at: Some(1600),
                        },
                        1600,
                    )
                    .unwrap();
            }
        }

        // Insert #129 (running): triggers pruning of earliest terminated subagent (#1) while total_count becomes 129.
        let running = store
            .upsert_thread_subagent(
                &UpsertSubagentInput {
                    thread_id: thread.id,
                    parent_turn_id: turn_id,
                    parent_tool_call_id: Some("call-99"),
                    native_subagent_id: "sub-running",
                    name: "Active Worker",
                    role: Some("implement"),
                    task_title: Some("Run tests"),
                    prompt_preview: None,
                    status: SubagentStatus::Running,
                    can_cancel: true,
                    has_detailed_stream: true,
                    current_step_summary: Some("running"),
                    started_at: 5000,
                    ended_at: None,
                },
                5000,
            )
            .unwrap();

        let listed = store.list_thread_subagents(thread.id).unwrap();
        assert_eq!(listed.total_count as usize, MAX_SUBAGENTS_PER_THREAD + 1);
        let first_detail = store
            .get_thread_subagent_detail(thread.id, first_id)
            .unwrap();
        assert!(first_detail.subagent.details_pruned);
        assert!(first_detail.items.is_empty());

        // Exercise 501 items + >64 KiB output truncation on the running subagent.
        let oversized_output = "中".repeat(MAX_SUBAGENT_ITEM_TEXT_BYTES);
        for item_idx in 1..=(MAX_ITEMS_PER_SUBAGENT + 1) {
            let output =
                (item_idx == MAX_ITEMS_PER_SUBAGENT + 1).then_some(oversized_output.as_str());
            store
                .upsert_subagent_item(
                    &UpsertSubagentItemInput {
                        subagent_id: running.id,
                        thread_id: thread.id,
                        item_id: &format!("item-{item_idx}"),
                        kind: SubagentItemKind::ToolCall,
                        title: Some("shell"),
                        tool_name: Some("bash"),
                        tool_kind: Some(ToolKind::Command),
                        status: Some(ToolCallStatus::Completed),
                        text: None,
                        input_preview: None,
                        output,
                        output_truncated: false,
                        error: None,
                        created_at: 5000 + item_idx as i64,
                        completed_at: Some(5001 + item_idx as i64),
                    },
                    5001 + item_idx as i64,
                )
                .unwrap();
        }
        let running_detail = store
            .get_thread_subagent_detail(thread.id, running.id)
            .unwrap();
        assert_eq!(running_detail.items.len(), MAX_ITEMS_PER_SUBAGENT);
        assert!(running_detail.subagent.items_truncated);
        assert!(
            running_detail
                .items
                .iter()
                .all(|item| item.item_id != "item-1")
        );
        let last_item = running_detail.items.last().expect("last item");
        assert!(last_item.output_truncated);
        assert!(last_item.output.as_deref().unwrap().len() <= MAX_SUBAGENT_ITEM_TEXT_BYTES);

        (thread.id, running.id, first_id)
    };

    // Reopening the database reconciles non-terminal subagents (`running`) to `interrupted`.
    let (reopened, _) = Store::open(&db_path).unwrap();
    let reconciled = reopened
        .get_thread_subagent_detail(thread_id, running_subagent_id)
        .unwrap();
    assert_eq!(reconciled.subagent.status, SubagentStatus::Interrupted);
    assert!(!reconciled.subagent.can_cancel);
    assert!(reconciled.subagent.ended_at.is_some());
    assert!(
        reopened
            .get_thread_subagent_detail(thread_id, first_subagent_id)
            .unwrap()
            .subagent
            .details_pruned
    );
}

/// Verifies round-trip persistence for all four session-operation `TurnItem` variants, `Turn::kind`/`ordinal`,
/// `Thread::context_usage`, and `ThreadSnapshot` subagent summary hydration.
#[test]
fn session_ops_turn_items_and_context_usage_roundtrip() {
    use pamu_provider_api::{CompactionTrigger, ContextUsage, SubagentStatus};

    use crate::session_ops::{
        CompactionStatus, ContextHandoffDeliveryMode, ContextHandoffStrategy, TurnKind,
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

    let usage = ContextUsage {
        used_tokens: 42_000,
        max_tokens: Some(200_000),
    };
    store
        .update_thread_context_usage(thread.id, Some(&usage), false, 1)
        .unwrap();
    let loaded = store.thread(thread.id).unwrap();
    assert_eq!(loaded.context_usage, Some(usage));
    assert!(!loaded.context_usage_pending);
    store
        .update_thread_context_usage(thread.id, Some(&usage), true, 2)
        .unwrap();
    let pending_loaded = store.thread(thread.id).unwrap();
    assert_eq!(pending_loaded.context_usage, Some(usage));
    assert!(pending_loaded.context_usage_pending);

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
        binding_id: None,
        model_id: None,
        prompt: String::new(),
        response: String::new(),
        status: TurnStatus::Completed,
        permission_mode: PermissionMode::ReadOnly,
        attachments: Vec::new(),
        references: Vec::new(),
        queue: None,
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
                from_provider: "claude".into(),
                to_instance_id: "codex".into(),
                to_provider: "codex".into(),
                strategy: ContextHandoffStrategy::FullSummary,
                delivery_mode: ContextHandoffDeliveryMode::InlinePrepend,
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
                status: SubagentStatus::Completed,
                summary: Some("Finished".into()),
                started_at: 380,
                ended_at: Some(390),
            },
        ),
    ];
    store
        .persist_turn_checkpoint(
            thread.id,
            &TurnCheckpoint {
                turn_id,
                response: "",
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
