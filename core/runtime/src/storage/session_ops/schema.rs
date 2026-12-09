//! SQLite v7 schema DDL and startup subagent reconciliation for native session operations
//! (`thread_session_bindings`, `thread_context_handoffs`, `thread_subagents`, and `thread_subagent_items`).

use rusqlite::{Transaction, params};

use crate::support::now_epoch_millis;

/// Column additions on `threads` and `turns` introduced in schema v7.
const V7_ALTER_TABLES_SQL: &str = "
    ALTER TABLE threads ADD COLUMN active_binding_id BLOB;
    ALTER TABLE threads ADD COLUMN forked_from_thread_id BLOB;
    ALTER TABLE threads ADD COLUMN forked_from_turn_id BLOB;
    ALTER TABLE threads ADD COLUMN forked_from_turn_ordinal INTEGER;
    ALTER TABLE threads ADD COLUMN imported_from_native INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE threads ADD COLUMN import_source_provider TEXT;
    ALTER TABLE threads ADD COLUMN import_history_truncated INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE threads ADD COLUMN imported_at INTEGER;
    ALTER TABLE threads ADD COLUMN context_usage_json TEXT;
    ALTER TABLE threads ADD COLUMN context_usage_pending INTEGER NOT NULL DEFAULT 0;
    CREATE INDEX idx_threads_forked_from
        ON threads(forked_from_thread_id) WHERE forked_from_thread_id IS NOT NULL;
    ALTER TABLE turns ADD COLUMN kind TEXT NOT NULL DEFAULT 'standard';
    ALTER TABLE turns ADD COLUMN instance_id TEXT;
    ALTER TABLE turns ADD COLUMN provider TEXT;
    ALTER TABLE turns ADD COLUMN binding_id BLOB;
    ALTER TABLE turns ADD COLUMN ordinal INTEGER NOT NULL DEFAULT 0;
";

/// Multi-binding and context handoff tables introduced in schema v7.
const V7_BINDINGS_AND_HANDOFFS_SQL: &str = "
    CREATE TABLE thread_session_bindings (
        id BLOB PRIMARY KEY NOT NULL,
        thread_id BLOB NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
        instance_id TEXT NOT NULL,
        provider TEXT NOT NULL,
        continuation_identity TEXT,
        native_session TEXT NOT NULL,
        origin TEXT NOT NULL DEFAULT 'created',
        is_active INTEGER NOT NULL DEFAULT 1,
        last_seen_turn_ordinal INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        UNIQUE(instance_id, native_session)
    );
    CREATE UNIQUE INDEX idx_thread_session_bindings_active
        ON thread_session_bindings(thread_id) WHERE is_active = 1;
    CREATE INDEX idx_thread_session_bindings_thread_updated
        ON thread_session_bindings(thread_id, is_active DESC, updated_at DESC);
    CREATE INDEX idx_thread_session_bindings_thread_instance
        ON thread_session_bindings(thread_id, instance_id, updated_at DESC);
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
        delivery_mode TEXT NOT NULL,
        delivery_status TEXT NOT NULL DEFAULT 'pending',
        carried_turn_count INTEGER NOT NULL DEFAULT 0,
        omitted_turn_count INTEGER NOT NULL DEFAULT 0,
        carried_text TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL,
        completed_at INTEGER
    );
    CREATE INDEX idx_thread_context_handoffs_thread_created
        ON thread_context_handoffs(thread_id, created_at DESC);
";

/// Read-only native subagent summary and trace item tables introduced in schema v7.
const V7_SUBAGENTS_SQL: &str = "
    CREATE TABLE thread_subagents (
        id BLOB PRIMARY KEY NOT NULL,
        thread_id BLOB NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
        parent_turn_id BLOB NOT NULL,
        parent_tool_call_id TEXT,
        native_subagent_id TEXT NOT NULL,
        name TEXT NOT NULL,
        role TEXT,
        task_title TEXT,
        prompt_preview TEXT,
        status TEXT NOT NULL,
        can_cancel INTEGER NOT NULL DEFAULT 0,
        has_detailed_stream INTEGER NOT NULL DEFAULT 0,
        current_step_summary TEXT,
        details_pruned INTEGER NOT NULL DEFAULT 0,
        item_count INTEGER NOT NULL DEFAULT 0,
        items_truncated INTEGER NOT NULL DEFAULT 0,
        started_at INTEGER NOT NULL,
        ended_at INTEGER,
        updated_at INTEGER NOT NULL,
        UNIQUE(thread_id, native_subagent_id)
    );
    CREATE INDEX idx_thread_subagents_thread_started
        ON thread_subagents(thread_id, started_at DESC, updated_at DESC);
    CREATE INDEX idx_thread_subagents_thread_status
        ON thread_subagents(thread_id, status, ended_at ASC);
    CREATE TABLE thread_subagent_items (
        subagent_id BLOB NOT NULL REFERENCES thread_subagents(id) ON DELETE CASCADE,
        thread_id BLOB NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
        item_id TEXT NOT NULL,
        ordinal INTEGER NOT NULL,
        kind TEXT NOT NULL,
        title TEXT,
        tool_name TEXT,
        tool_kind TEXT,
        status TEXT,
        text TEXT,
        input_preview TEXT,
        output TEXT,
        output_truncated INTEGER NOT NULL DEFAULT 0,
        error TEXT,
        created_at INTEGER NOT NULL,
        completed_at INTEGER,
        PRIMARY KEY (subagent_id, item_id)
    );
    CREATE INDEX idx_thread_subagent_items_ordinal
        ON thread_subagent_items(subagent_id, ordinal ASC);
";

/// Applies the SQLite v7 schema DDL (single-version layout without legacy pre-v7 row backfills).
pub(crate) fn migrate_to_v7(tx: &Transaction<'_>) -> Result<(), rusqlite::Error> {
    tx.execute_batch(V7_ALTER_TABLES_SQL)?;
    tx.execute_batch(V7_BINDINGS_AND_HANDOFFS_SQL)?;
    tx.execute_batch(V7_SUBAGENTS_SQL)?;
    Ok(())
}

/// Settles any non-terminal native subagents (`pending`/`running`/`waiting`/`idle`) left open
/// across an unclean restart into `interrupted`, advancing affected thread sequence counters.
pub(crate) fn reconcile_interrupted_subagents(tx: &Transaction<'_>) -> Result<(), rusqlite::Error> {
    let now_ms = now_epoch_millis();
    tx.execute(
        "UPDATE threads
         SET seq = seq + 1
         WHERE id IN (
             SELECT DISTINCT thread_id FROM thread_subagents
             WHERE status IN ('pending', 'running', 'waiting', 'idle')
         )",
        [],
    )?;
    tx.execute(
        "UPDATE thread_subagents
         SET status = 'interrupted',
             can_cancel = 0,
             ended_at = COALESCE(ended_at, ?),
             updated_at = ?
         WHERE status IN ('pending', 'running', 'waiting', 'idle')",
        params![now_ms, now_ms],
    )?;
    Ok(())
}
