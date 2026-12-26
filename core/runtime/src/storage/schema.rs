//! 1.0 single-baseline SQLite schema initialization (`user_version = 1`, 17 tables with
//! `STRICT` / `WITHOUT ROWID`, cascade triggers) and startup reconciliation of unfinished turns,
//! checkpoints, subagents, and scheduled task runs from prior process exits.

use std::collections::HashSet;

use pamu_provider_api::{
    FailureCategory, FailureDetail, SubagentStatus, ToolCallStatus, TurnStatus,
};
use rusqlite::{Connection, Transaction, params};
use uuid::Uuid;

use crate::{
    error::StorageError,
    model::{ReconciledTurn, TurnItem},
    session_ops::CompactionStatus,
    support::now_epoch_millis,
};

/// Controlled interruption reason recorded when an executing turn is reconciled on startup.
pub const INTERRUPTED_BY_RESTART_REASON: &str = "Pamu 重启前的轮次未结束";

/// Controlled interruption reason recorded when a `starting` turn (never accepted by provider) is reconciled on startup.
pub const INTERRUPTED_UNSTARTED_BY_RESTART_REASON: &str = "Pamu 重启前尚未送达 Provider";

/// Controlled interruption reason recorded when an executing turn is stopped during explicit exit.
pub const INTERRUPTED_BY_EXIT_REASON: &str = "Pamu 退出时已停止本轮";

/// Controlled interruption reason recorded when a `starting` turn is stopped during explicit exit.
pub const INTERRUPTED_UNSTARTED_BY_EXIT_REASON: &str = "Pamu 退出时该消息尚未送达 Provider";

/// Current 1.0 single-baseline SQLite schema version supported by this runtime build.
pub const CURRENT_SCHEMA_VERSION: i64 = 1;

/// Core 15 tables required before WAL switch on any admitted `user_version = 1` database or snapshot.
const CORE_V1_REQUIRED_TABLES: &[&str] = &[
    "workspaces",
    "threads",
    "turns",
    "turn_items",
    "thread_plans",
    "composer_drafts",
    "thread_search_docs",
    "thread_search_fts",
    "thread_context_handoffs",
    "thread_pull_requests",
    "turn_checkpoints",
    "workspace_extension_trust",
    "workspace_extension_overrides",
    "usage_records",
    "usage_daily_rollups",
];

/// Full 17 tables guaranteed after `initialize_schema` or `ensure_v1_additive_schema` completes.
const REQUIRED_BASELINE_TABLES: &[&str] = &[
    "workspaces",
    "threads",
    "turns",
    "turn_items",
    "thread_plans",
    "composer_drafts",
    "thread_search_docs",
    "thread_search_fts",
    "thread_context_handoffs",
    "thread_pull_requests",
    "turn_checkpoints",
    "workspace_extension_trust",
    "workspace_extension_overrides",
    "usage_records",
    "usage_daily_rollups",
    "scheduled_tasks",
    "scheduled_task_runs",
];

/// SQL `IN (...)` tuple matching every non-terminal `TurnStatus` reconciled on startup.
pub(super) const ACTIVE_TURN_STATUS_SQL_LIST: &str =
    "('queued', 'starting', 'running', 'stopping')";

/// Core workspaces, threads, turns, turn items, plans, drafts, and FTS5 search tables (tables 1–8).
const BASELINE_CORE_AND_SEARCH_SQL: &str = r"
CREATE TABLE workspaces (
    id BLOB PRIMARY KEY NOT NULL,
    path TEXT NOT NULL,
    identity_key TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    last_opened_at INTEGER NOT NULL,
    default_instance_id TEXT,
    default_model_id TEXT,
    default_permission_mode TEXT
) STRICT;

CREATE TABLE threads (
    id BLOB PRIMARY KEY NOT NULL,
    workspace_id BLOB REFERENCES workspaces(id),
    workspace TEXT NOT NULL,
    worktree_path TEXT,
    worktree_branch TEXT,
    provider TEXT NOT NULL,
    instance_id TEXT NOT NULL,
    executable_path TEXT,
    server_url TEXT,
    instance_display_name TEXT,
    instance_accent_color TEXT,
    instance_config_snapshot TEXT,
    native_session TEXT,
    seq INTEGER NOT NULL DEFAULT 0,
    permission_mode TEXT NOT NULL DEFAULT 'ask',
    model_id TEXT,
    reasoning_effort TEXT,
    context_used_tokens INTEGER,
    context_max_tokens INTEGER,
    context_usage_pending INTEGER NOT NULL DEFAULT 0,
    forked_from_thread_id BLOB,
    forked_from_turn_id BLOB,
    forked_from_turn_ordinal INTEGER,
    side_chat_parent_thread_id BLOB REFERENCES threads(id) ON DELETE CASCADE,
    import_source_provider TEXT,
    import_history_truncated INTEGER NOT NULL DEFAULT 0,
    imported_at INTEGER,
    title TEXT,
    title_locked INTEGER NOT NULL DEFAULT 0,
    pinned_at INTEGER,
    archived_at INTEGER,
    created_at INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL DEFAULT 0
) STRICT;

CREATE INDEX idx_threads_workspace_id ON threads(workspace_id);
CREATE INDEX idx_threads_active_order
    ON threads(archived_at, workspace_id, pinned_at DESC, updated_at DESC);
CREATE INDEX idx_threads_archived_order
    ON threads(archived_at DESC, workspace_id, updated_at DESC, created_at DESC);
CREATE INDEX idx_threads_instance_id ON threads(instance_id);
CREATE INDEX idx_threads_worktree_path_norm
    ON threads(
        CASE WHEN worktree_path IS NOT NULL
             THEN lower(rtrim(replace(trim(worktree_path), '\', '/'), '/'))
        END
    );
CREATE INDEX idx_threads_forked_from
    ON threads(forked_from_thread_id) WHERE forked_from_thread_id IS NOT NULL;
CREATE INDEX idx_threads_side_chat_parent
    ON threads(side_chat_parent_thread_id, updated_at DESC)
    WHERE side_chat_parent_thread_id IS NOT NULL;
CREATE UNIQUE INDEX idx_threads_active_native_session
    ON threads(instance_id, native_session)
    WHERE native_session IS NOT NULL AND native_session != '';

CREATE TABLE turns (
    thread_id BLOB NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
    id BLOB NOT NULL,
    kind TEXT NOT NULL DEFAULT 'standard',
    ordinal INTEGER NOT NULL DEFAULT 0,
    instance_id TEXT,
    provider TEXT,
    model_id TEXT,
    prompt TEXT NOT NULL,
    status TEXT NOT NULL,
    permission_mode TEXT NOT NULL DEFAULT 'ask',
    attachments_json TEXT,
    references_json TEXT,
    failure_json TEXT,
    started_at INTEGER NOT NULL DEFAULT 0,
    completed_at INTEGER,
    PRIMARY KEY (thread_id, id)
) STRICT;

CREATE INDEX idx_turns_thread_ordinal ON turns(thread_id, ordinal DESC);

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
) STRICT;

CREATE INDEX idx_turn_items_turn_ordinal ON turn_items(thread_id, turn_id, ordinal);

CREATE TABLE thread_plans (
    thread_id BLOB PRIMARY KEY NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
    explanation TEXT,
    steps_json TEXT NOT NULL,
    updated_at INTEGER NOT NULL
) STRICT;

CREATE TABLE composer_drafts (
    thread_id BLOB PRIMARY KEY NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
    text TEXT NOT NULL DEFAULT '',
    rich_doc_json TEXT,
    references_json TEXT,
    truncated INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL
) STRICT;

CREATE INDEX idx_composer_drafts_updated_at ON composer_drafts(updated_at ASC);

CREATE TABLE thread_search_docs (
    doc_id INTEGER PRIMARY KEY AUTOINCREMENT,
    thread_id BLOB NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
    turn_id BLOB,
    doc_kind TEXT NOT NULL CHECK (doc_kind IN ('title', 'prompt', 'assistant'))
) STRICT;

CREATE INDEX idx_thread_search_docs_thread ON thread_search_docs(thread_id);
CREATE UNIQUE INDEX idx_thread_search_docs_title
    ON thread_search_docs(thread_id) WHERE doc_kind = 'title';
CREATE UNIQUE INDEX idx_thread_search_docs_turn
    ON thread_search_docs(thread_id, turn_id, doc_kind) WHERE turn_id IS NOT NULL;

CREATE VIRTUAL TABLE thread_search_fts USING fts5(
    body,
    content='',
    contentless_delete=1,
    tokenize='trigram'
);

CREATE TRIGGER trg_thread_search_docs_ad
AFTER DELETE ON thread_search_docs
BEGIN
    DELETE FROM thread_search_fts WHERE rowid = old.doc_id;
END;
";

/// Checkpoints, pull requests, handoffs, workspace extension policies, and usage telemetry (tables 9–15).
const BASELINE_SUBSYSTEM_TABLES_SQL: &str = r"
CREATE TABLE turn_checkpoints (
    turn_id BLOB PRIMARY KEY NOT NULL,
    thread_id BLOB NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
    execution_root TEXT NOT NULL,
    repo_root TEXT,
    status TEXT NOT NULL,
    before_ref TEXT,
    before_commit TEXT,
    before_head TEXT,
    after_ref TEXT,
    after_commit TEXT,
    after_head TEXT,
    files_json TEXT NOT NULL DEFAULT '[]',
    total_files INTEGER NOT NULL DEFAULT 0,
    total_additions INTEGER NOT NULL DEFAULT 0,
    total_deletions INTEGER NOT NULL DEFAULT 0,
    error_code TEXT,
    error_message TEXT,
    restored_at INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    FOREIGN KEY (thread_id, turn_id) REFERENCES turns(thread_id, id) ON DELETE CASCADE
) STRICT;

CREATE INDEX idx_turn_checkpoints_thread_created ON turn_checkpoints(thread_id, created_at DESC);
CREATE INDEX idx_turn_checkpoints_repo_root ON turn_checkpoints(repo_root);

CREATE TABLE thread_pull_requests (
    thread_id BLOB NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
    host TEXT NOT NULL,
    repository_key TEXT NOT NULL,
    pr_number INTEGER NOT NULL,
    url TEXT NOT NULL,
    title TEXT NOT NULL,
    state TEXT NOT NULL,
    head_branch TEXT NOT NULL,
    base_branch TEXT NOT NULL,
    review_decision TEXT NOT NULL,
    checks_state TEXT NOT NULL,
    mergeability TEXT NOT NULL,
    source TEXT NOT NULL,
    linked_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (thread_id, host, repository_key, pr_number)
) WITHOUT ROWID, STRICT;

CREATE INDEX idx_thread_pull_requests_lookup
    ON thread_pull_requests(host, repository_key, pr_number, updated_at DESC);
CREATE INDEX idx_thread_pull_requests_thread
    ON thread_pull_requests(thread_id, updated_at DESC);

CREATE TABLE thread_context_handoffs (
    id BLOB PRIMARY KEY NOT NULL,
    thread_id BLOB NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
    turn_id BLOB,
    from_instance_id TEXT NOT NULL,
    from_provider TEXT NOT NULL,
    from_model_id TEXT,
    to_instance_id TEXT NOT NULL,
    to_provider TEXT NOT NULL,
    to_model_id TEXT,
    strategy TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    carried_turn_count INTEGER NOT NULL DEFAULT 0,
    omitted_turn_count INTEGER NOT NULL DEFAULT 0,
    carried_text TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL,
    completed_at INTEGER
) STRICT;

CREATE INDEX idx_thread_context_handoffs_thread_created
    ON thread_context_handoffs(thread_id, created_at DESC);

CREATE TABLE workspace_extension_trust (
    workspace_id BLOB NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    extension_kind TEXT NOT NULL,
    item_key TEXT NOT NULL,
    declaration_digest TEXT NOT NULL,
    granted_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (workspace_id, extension_kind, item_key)
) WITHOUT ROWID, STRICT;

CREATE INDEX idx_workspace_extension_trust_workspace
    ON workspace_extension_trust(workspace_id, updated_at DESC);

CREATE TABLE workspace_extension_overrides (
    workspace_id BLOB NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    extension_kind TEXT NOT NULL,
    item_key TEXT NOT NULL,
    enabled INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (workspace_id, extension_kind, item_key)
) WITHOUT ROWID, STRICT;

CREATE INDEX idx_workspace_extension_overrides_workspace
    ON workspace_extension_overrides(workspace_id, updated_at DESC);

CREATE TABLE usage_records (
    turn_id BLOB PRIMARY KEY NOT NULL,
    thread_id BLOB REFERENCES threads(id) ON DELETE SET NULL,
    workspace_id BLOB REFERENCES workspaces(id) ON DELETE SET NULL,
    thread_title_snapshot TEXT,
    instance_id TEXT,
    provider TEXT NOT NULL,
    native_session TEXT,
    model_id TEXT,
    started_at INTEGER NOT NULL,
    completed_at INTEGER NOT NULL,
    duration_ms INTEGER,
    input_tokens INTEGER NOT NULL DEFAULT 0,
    output_tokens INTEGER NOT NULL DEFAULT 0,
    cache_read_tokens INTEGER NOT NULL DEFAULT 0,
    cache_write_tokens INTEGER NOT NULL DEFAULT 0,
    reasoning_tokens INTEGER NOT NULL DEFAULT 0,
    reported_cost_nanodollars INTEGER
) STRICT;

CREATE INDEX idx_usage_records_completed_at ON usage_records(completed_at DESC);
CREATE INDEX idx_usage_records_workspace_completed ON usage_records(workspace_id, completed_at DESC);
CREATE INDEX idx_usage_records_thread ON usage_records(thread_id, completed_at DESC);
CREATE INDEX idx_usage_records_instance_completed ON usage_records(instance_id, completed_at DESC);

CREATE TABLE usage_daily_rollups (
    date_local TEXT NOT NULL,
    workspace_id TEXT NOT NULL DEFAULT '',
    provider TEXT NOT NULL,
    instance_id TEXT NOT NULL DEFAULT '',
    model_id TEXT NOT NULL DEFAULT '',
    turn_count INTEGER NOT NULL DEFAULT 0,
    input_tokens INTEGER NOT NULL DEFAULT 0,
    output_tokens INTEGER NOT NULL DEFAULT 0,
    cache_read_tokens INTEGER NOT NULL DEFAULT 0,
    cache_write_tokens INTEGER NOT NULL DEFAULT 0,
    reasoning_tokens INTEGER NOT NULL DEFAULT 0,
    known_cost_nanodollars INTEGER NOT NULL DEFAULT 0,
    estimated_cost_nanodollars INTEGER NOT NULL DEFAULT 0,
    cache_savings_nanodollars INTEGER NOT NULL DEFAULT 0,
    known_cost_turns INTEGER NOT NULL DEFAULT 0,
    estimated_cost_turns INTEGER NOT NULL DEFAULT 0,
    unknown_cost_turns INTEGER NOT NULL DEFAULT 0,
    duration_ms_sum INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (date_local, workspace_id, provider, instance_id, model_id)
) WITHOUT ROWID, STRICT;

CREATE INDEX idx_usage_daily_rollups_date ON usage_daily_rollups(date_local DESC, workspace_id);
CREATE INDEX idx_usage_daily_rollups_workspace_date ON usage_daily_rollups(workspace_id, date_local DESC);
";

/// Idempotent single-source DDL for local scheduled task tables (tables 16–17).
const SCHEDULED_TASKS_DDL_SQL: &str = r"
CREATE TABLE IF NOT EXISTS scheduled_tasks (
    id BLOB PRIMARY KEY NOT NULL,
    workspace_id BLOB NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    title TEXT NOT NULL,
    prompt TEXT NOT NULL,
    rich_prompt_json TEXT,
    references_json TEXT NOT NULL DEFAULT '[]',
    enabled INTEGER NOT NULL DEFAULT 1,
    lifecycle_status TEXT NOT NULL DEFAULT 'active',
    schedule_json TEXT NOT NULL,
    destination_mode TEXT NOT NULL DEFAULT 'fresh_session',
    bound_thread_id BLOB REFERENCES threads(id) ON DELETE SET NULL,
    worktree_config_json TEXT NOT NULL,
    provider TEXT NOT NULL,
    instance_id TEXT NOT NULL,
    model_id TEXT,
    reasoning_effort TEXT,
    permission_mode TEXT NOT NULL DEFAULT 'read_only',
    gate_command TEXT,
    next_run_at INTEGER,
    last_run_at INTEGER,
    last_run_status TEXT,
    last_run_error TEXT,
    scheduled_run_count INTEGER NOT NULL DEFAULT 0,
    manual_run_count INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
) STRICT;

CREATE INDEX IF NOT EXISTS idx_scheduled_tasks_due
    ON scheduled_tasks(enabled, next_run_at)
    WHERE enabled = 1 AND next_run_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_scheduled_tasks_workspace
    ON scheduled_tasks(workspace_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_scheduled_tasks_bound_thread
    ON scheduled_tasks(bound_thread_id)
    WHERE bound_thread_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS scheduled_task_runs (
    id BLOB PRIMARY KEY NOT NULL,
    task_id BLOB NOT NULL REFERENCES scheduled_tasks(id) ON DELETE CASCADE,
    trigger_kind TEXT NOT NULL,
    scheduled_for_ms INTEGER,
    status TEXT NOT NULL,
    skip_reason TEXT,
    gate_exit_code INTEGER,
    gate_output TEXT,
    error_message TEXT,
    thread_id BLOB REFERENCES threads(id) ON DELETE SET NULL,
    turn_id BLOB,
    started_at INTEGER NOT NULL,
    completed_at INTEGER
) STRICT;

CREATE INDEX IF NOT EXISTS idx_scheduled_task_runs_task
    ON scheduled_task_runs(task_id, started_at DESC);
";

/// Reads SQLite's `PRAGMA user_version` without starting a write transaction.
pub(super) fn read_schema_version(connection: &Connection) -> Result<i64, rusqlite::Error> {
    connection.pragma_query_value(None, "user_version", |row| row.get(0))
}

/// Serializes an interruption summary inside `turns.failure_json` when no provider `FailureDetail` exists.
pub(super) fn interrupted_failure_detail_json(summary: &str) -> Result<String, rusqlite::Error> {
    let detail = FailureDetail {
        category: FailureCategory::Unknown,
        code: Some("interrupted".to_string()),
        summary: summary.to_string(),
        error_id: Uuid::nil(),
        retryable: false,
        raw_detail: None,
        raw_detail_truncated: false,
        reset_at_ms: None,
        retry_after_ms: None,
    };
    serde_json::to_string(&detail)
        .map_err(|err| rusqlite::Error::ToSqlConversionFailure(Box::new(err)))
}

/// Creates the current baseline inside an admitted fresh-database transaction.
fn initialize_schema(tx: &Transaction<'_>) -> Result<(), rusqlite::Error> {
    tx.execute_batch(BASELINE_CORE_AND_SEARCH_SQL)?;
    tx.execute_batch(BASELINE_SUBSYSTEM_TABLES_SQL)?;
    tx.execute_batch(SCHEDULED_TASKS_DDL_SQL)?;
    tx.pragma_update(None, "user_version", CURRENT_SCHEMA_VERSION)?;
    Ok(())
}

/// Verifies core 15 v1 tables read-only before switching WAL or opening a candidate snapshot.
pub(super) fn verify_required_tables(connection: &Connection) -> Result<(), StorageError> {
    for table in CORE_V1_REQUIRED_TABLES {
        let exists: i64 = connection.query_row(
            "SELECT COUNT(1) FROM sqlite_schema WHERE type = 'table' AND name = ?1",
            [table],
            |row| row.get(0),
        )?;
        if exists == 0 {
            return Err(StorageError::InvalidBackup(
                super::BackupValidationErrorKind::MissingBaselineTables,
            ));
        }
    }
    Ok(())
}

/// Idempotently completes additive v1 columns, indexes, and scheduled-task tables without losing history.
fn ensure_v1_additive_schema(tx: &Transaction<'_>) -> Result<(), rusqlite::Error> {
    tx.execute_batch(SCHEDULED_TASKS_DDL_SQL)?;
    let has_side_chat_col: bool = {
        let mut stmt = tx.prepare("PRAGMA table_info(threads)")?;
        let names = stmt
            .query_map([], |row| row.get::<_, String>(1))?
            .collect::<Result<Vec<_>, _>>()?;
        names
            .iter()
            .any(|name| name == "side_chat_parent_thread_id")
    };
    if !has_side_chat_col {
        tx.execute_batch(
            "ALTER TABLE threads ADD COLUMN side_chat_parent_thread_id BLOB REFERENCES threads(id) ON DELETE CASCADE;
             CREATE INDEX IF NOT EXISTS idx_threads_side_chat_parent
                 ON threads(side_chat_parent_thread_id, updated_at DESC)
                 WHERE side_chat_parent_thread_id IS NOT NULL;",
        )?;
    }
    for table in REQUIRED_BASELINE_TABLES {
        let exists: i64 = tx.query_row(
            "SELECT COUNT(1) FROM sqlite_schema WHERE type = 'table' AND name = ?1",
            [table],
            |row| row.get(0),
        )?;
        if exists == 0 {
            return Err(rusqlite::Error::InvalidParameterName(format!(
                "missing baseline table {table}"
            )));
        }
    }
    Ok(())
}

/// Initializes a fresh schema when requested, completes additive v1 schema, and reconciles unfinished state.
pub(super) fn initialize_and_reconcile(
    tx: &Transaction<'_>,
    initialize: bool,
) -> Result<Vec<ReconciledTurn>, rusqlite::Error> {
    if initialize {
        initialize_schema(tx)?;
    } else {
        ensure_v1_additive_schema(tx)?;
    }
    let reconciled = reconcile_interrupted_turns(tx)?;
    reconcile_unfinished_checkpoints(tx)?;
    reconcile_interrupted_subagents(tx)?;
    reconcile_interrupted_scheduled_task_runs(tx)?;
    Ok(reconciled)
}

/// Settles any `scheduled_task_runs` left in `running` across an unclean restart into `interrupted`.
fn reconcile_interrupted_scheduled_task_runs(tx: &Transaction<'_>) -> Result<(), rusqlite::Error> {
    let now_ms = now_epoch_millis();
    tx.execute(
        "UPDATE scheduled_task_runs
         SET status = 'interrupted',
             error_message = COALESCE(error_message, ?1),
             completed_at = COALESCE(completed_at, ?2)
         WHERE status = 'running'",
        params![INTERRUPTED_BY_RESTART_REASON, now_ms],
    )?;
    tx.execute(
        "UPDATE scheduled_tasks
         SET last_run_status = 'interrupted',
             last_run_error = COALESCE(last_run_error, ?1),
             updated_at = MAX(updated_at, ?2)
         WHERE last_run_status = 'running'",
        params![INTERRUPTED_BY_RESTART_REASON, now_ms],
    )?;
    Ok(())
}

/// Settles any non-terminal `subagent_summary` turn items left open across an unclean restart
/// into `interrupted` and advances affected thread sequence counters.
pub(super) fn reconcile_interrupted_subagents(tx: &Transaction<'_>) -> Result<(), rusqlite::Error> {
    let now_ms = now_epoch_millis();
    let rows: Vec<(Uuid, Uuid, String, String)> = {
        let mut stmt = tx.prepare_cached(
            "SELECT thread_id, turn_id, item_id, payload_json
             FROM turn_items
             WHERE kind = 'subagent_summary' AND status IN ('pending', 'running', 'waiting', 'idle')",
        )?;
        stmt.query_map([], |row| {
            Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?))
        })?
        .collect::<Result<Vec<_>, _>>()?
    };
    if rows.is_empty() {
        return Ok(());
    }

    let mut affected_threads = HashSet::new();
    let mut update_item = tx.prepare_cached(
        "UPDATE turn_items
         SET status = 'interrupted',
             completed_at = COALESCE(completed_at, ?),
             payload_json = ?
         WHERE thread_id = ? AND turn_id = ? AND item_id = ?",
    )?;
    for (thread_id, turn_id, item_id, payload_json) in rows {
        let mut item: TurnItem = serde_json::from_str(&payload_json)
            .map_err(|_| rusqlite::types::FromSqlError::InvalidType)?;
        if let TurnItem::SubagentSummary {
            status,
            can_cancel,
            ended_at,
            trace_items,
            ..
        } = &mut item
        {
            *status = SubagentStatus::Interrupted;
            *can_cancel = false;
            if ended_at.is_none() {
                *ended_at = Some(now_ms);
            }
            crate::turn::subagent::settle_open_subagent_trace_items(trace_items, *status);
        }
        let next_json = serde_json::to_string(&item)
            .map_err(|err| rusqlite::Error::ToSqlConversionFailure(Box::new(err)))?;
        update_item.execute(params![now_ms, next_json, thread_id, turn_id, item_id])?;
        affected_threads.insert(thread_id);
    }
    drop(update_item);

    let mut bump_seq = tx.prepare_cached("UPDATE threads SET seq = seq + 1 WHERE id = ?")?;
    for thread_id in affected_threads {
        bump_seq.execute([thread_id])?;
    }
    Ok(())
}

/// Settles unfinished checkpoint captures (`capturing -> error`) left behind by a prior unclean process exit.
pub(super) fn reconcile_unfinished_checkpoints(
    tx: &Transaction<'_>,
) -> Result<(), rusqlite::Error> {
    let now_ms = now_epoch_millis();
    tx.execute(
        "UPDATE threads
         SET seq = seq + 1
         WHERE id IN (
             SELECT DISTINCT thread_id FROM turn_checkpoints WHERE status = 'capturing'
         )",
        [],
    )?;
    tx.execute(
        "UPDATE turn_checkpoints
         SET status = 'error',
             error_code = COALESCE(error_code, 'checkpoint_capture_interrupted'),
             error_message = COALESCE(error_message, 'Checkpoint capture did not complete before Pamu restarted.'),
             updated_at = ?
         WHERE status = 'capturing'",
        params![now_ms],
    )?;
    Ok(())
}

/// Marks unfinished turns and any in-flight tool/reasoning items from a prior process as interrupted,
/// advances affected thread sequences, and returns every reconciled turn for desktop confirmation.
pub(super) fn reconcile_interrupted_turns(
    tx: &Transaction<'_>,
) -> Result<Vec<ReconciledTurn>, rusqlite::Error> {
    let select_turns_sql = format!(
        "SELECT turns.thread_id, turns.id, turns.status, threads.native_session
         FROM turns
         JOIN threads ON threads.id = turns.thread_id
         WHERE turns.status IN {ACTIVE_TURN_STATUS_SQL_LIST}
         ORDER BY turns.ordinal ASC, turns.started_at ASC, turns.id ASC"
    );
    let mut statement = tx.prepare_cached(&select_turns_sql)?;
    let reconciled = statement
        .query_map([], |row| {
            let status_raw: String = row.get(2)?;
            let previous_status =
                TurnStatus::parse(&status_raw).ok_or(rusqlite::types::FromSqlError::InvalidType)?;
            let native_session: Option<String> = row.get(3)?;
            Ok(ReconciledTurn {
                thread_id: row.get(0)?,
                turn_id: row.get(1)?,
                previous_status,
                has_native_session: native_session
                    .as_deref()
                    .is_some_and(|session| !session.trim().is_empty()),
            })
        })?
        .collect::<Result<Vec<_>, _>>()?;
    drop(statement);

    if reconciled.is_empty() {
        return Ok(reconciled);
    }

    let now_ms = now_epoch_millis();
    settle_open_turn_items(tx, now_ms)?;

    let unstarted_json = interrupted_failure_detail_json(INTERRUPTED_UNSTARTED_BY_RESTART_REASON)?;
    let running_json = interrupted_failure_detail_json(INTERRUPTED_BY_RESTART_REASON)?;
    let bump_seq_sql = format!(
        "UPDATE threads SET seq = seq + 1 WHERE id IN (
             SELECT DISTINCT thread_id FROM turns WHERE status IN {ACTIVE_TURN_STATUS_SQL_LIST}
         )"
    );
    tx.execute(&bump_seq_sql, [])?;
    let settle_turns_sql = format!(
        "UPDATE turns
         SET status = 'interrupted',
             failure_json = COALESCE(
                 failure_json,
                 CASE WHEN status IN ('queued', 'starting') THEN ? ELSE ? END
             ),
             completed_at = COALESCE(completed_at, ?)
         WHERE status IN {ACTIVE_TURN_STATUS_SQL_LIST}"
    );
    tx.execute(
        &settle_turns_sql,
        params![unstarted_json, running_json, now_ms],
    )?;
    Ok(reconciled)
}

/// Settles any running tool calls or open reasoning items belonging to active turns being reconciled.
fn settle_open_turn_items(tx: &Transaction<'_>, now_ms: i64) -> Result<(), rusqlite::Error> {
    let select_items_sql = format!(
        "SELECT ti.thread_id, ti.turn_id, ti.item_id, ti.payload_json
         FROM turn_items ti
         JOIN turns t ON t.thread_id = ti.thread_id AND t.id = ti.turn_id
         WHERE t.status IN {ACTIVE_TURN_STATUS_SQL_LIST}
           AND ((ti.kind = 'tool_call' AND ti.status = 'running')
                OR (ti.kind = 'compaction' AND ti.status IN ('queued', 'running'))
                OR (ti.kind = 'reasoning' AND ti.completed_at IS NULL))"
    );
    let mut item_stmt = tx.prepare_cached(&select_items_sql)?;
    let open_items: Vec<(Uuid, Uuid, String, String)> = item_stmt
        .query_map([], |row| {
            Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?))
        })?
        .collect::<Result<_, _>>()?;
    drop(item_stmt);

    if open_items.is_empty() {
        return Ok(());
    }

    let mut update_item = tx.prepare_cached(
        "UPDATE turn_items SET status = ?, payload_json = ?, completed_at = ?
         WHERE thread_id = ? AND turn_id = ? AND item_id = ?",
    )?;
    for (thread_id, turn_id, item_id, payload_json) in open_items {
        let Ok(mut item) = serde_json::from_str::<TurnItem>(&payload_json) else {
            continue;
        };
        match &mut item {
            TurnItem::ToolCall {
                status,
                completed_at,
                ..
            } => {
                *status = ToolCallStatus::Interrupted;
                *completed_at = Some(now_ms);
            }
            TurnItem::Reasoning { completed_at, .. } => {
                *completed_at = Some(now_ms);
            }
            TurnItem::Compaction {
                status,
                completed_at,
                ..
            } => {
                *status = CompactionStatus::Cancelled;
                *completed_at = Some(now_ms);
            }
            _ => {}
        }
        let updated_json = serde_json::to_string(&item)
            .map_err(|err| rusqlite::Error::ToSqlConversionFailure(Box::new(err)))?;
        update_item.execute(params![
            item.status_str(),
            updated_json,
            item.completed_at(),
            thread_id,
            turn_id,
            item_id,
        ])?;
    }
    Ok(())
}
