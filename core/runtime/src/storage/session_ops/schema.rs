//! SQLite v7 schema DDL and startup subagent reconciliation for native session operations
//! (single active `(instance_id, native_session)` index and `thread_context_handoffs`).

use std::collections::HashSet;

use pamu_provider_api::SubagentStatus;
use rusqlite::{Transaction, params};
use uuid::Uuid;

use crate::{model::TurnItem, support::now_epoch_millis};

/// Column additions on `threads` and `turns` introduced for native session operations.
const V7_ALTER_TABLES_SQL: &str = "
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
    CREATE UNIQUE INDEX idx_threads_active_native_session
        ON threads(instance_id, native_session)
        WHERE instance_id IS NOT NULL AND native_session IS NOT NULL AND native_session != '';
    ALTER TABLE turns ADD COLUMN kind TEXT NOT NULL DEFAULT 'standard';
    ALTER TABLE turns ADD COLUMN instance_id TEXT;
    ALTER TABLE turns ADD COLUMN provider TEXT;
    ALTER TABLE turns ADD COLUMN ordinal INTEGER NOT NULL DEFAULT 0;
";

/// Cross-provider context handoff audit table.
const V7_HANDOFFS_SQL: &str = "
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
    );
    CREATE INDEX idx_thread_context_handoffs_thread_created
        ON thread_context_handoffs(thread_id, created_at DESC);
";

/// Applies the native session operations DDL additions and handoff audit table.
pub(crate) fn migrate_to_v7(tx: &Transaction<'_>) -> Result<(), rusqlite::Error> {
    tx.execute_batch(V7_ALTER_TABLES_SQL)?;
    tx.execute_batch(V7_HANDOFFS_SQL)?;
    Ok(())
}

/// Settles any non-terminal `subagent_summary` turn items left open across an unclean restart
/// into `interrupted` and advances affected thread sequence counters.
pub(crate) fn reconcile_interrupted_subagents(tx: &Transaction<'_>) -> Result<(), rusqlite::Error> {
    let now_ms = now_epoch_millis();
    let rows: Vec<(Uuid, Uuid, String, String)> = {
        let mut stmt = tx.prepare(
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
    let mut update_item = tx.prepare(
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
            status, ended_at, ..
        } = &mut item
        {
            *status = SubagentStatus::Interrupted;
            if ended_at.is_none() {
                *ended_at = Some(now_ms);
            }
        }
        let next_json = serde_json::to_string(&item)
            .map_err(|err| rusqlite::Error::ToSqlConversionFailure(Box::new(err)))?;
        update_item.execute(params![now_ms, next_json, thread_id, turn_id, item_id])?;
        affected_threads.insert(thread_id);
    }
    drop(update_item);

    let mut bump_seq = tx.prepare("UPDATE threads SET seq = seq + 1 WHERE id = ?")?;
    for thread_id in affected_threads {
        bump_seq.execute([thread_id])?;
    }
    Ok(())
}
