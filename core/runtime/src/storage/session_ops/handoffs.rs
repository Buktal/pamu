//! Persistence and audit retrieval for `thread_context_handoffs` storing verbatim carried
//! context snapshots and single-column delivery status for cross-provider switches.

use rusqlite::{OptionalExtension, Row, Transaction, params};
use uuid::Uuid;

use crate::{
    RuntimeError,
    error::SessionOpsError,
    session_ops::{ContextHandoffStatus, ContextHandoffStrategy, ThreadContextHandoffRecord},
    storage::Store,
};

/// Input parameters for creating one persisted cross-provider context handoff audit record.
#[derive(Clone, Debug)]
pub(crate) struct NewContextHandoffInput<'a> {
    pub id: Uuid,
    pub thread_id: Uuid,
    pub turn_id: Option<Uuid>,
    pub from_instance_id: &'a str,
    pub from_provider: &'a str,
    pub from_model_id: Option<&'a str>,
    pub to_instance_id: &'a str,
    pub to_provider: &'a str,
    pub to_model_id: Option<&'a str>,
    pub strategy: ContextHandoffStrategy,
    pub status: ContextHandoffStatus,
    pub carried_turn_count: u32,
    pub omitted_turn_count: u32,
    pub carried_text: &'a str,
    pub created_at: i64,
    pub completed_at: Option<i64>,
}

/// Shared column projection for `thread_context_handoffs`.
const HANDOFF_COLUMNS: &str =
    "id, thread_id, turn_id, from_instance_id, from_provider, from_model_id,
    to_instance_id, to_provider, to_model_id, strategy, status,
    carried_turn_count, omitted_turn_count, carried_text, created_at, completed_at";

/// Maps a `thread_context_handoffs` SQLite row into `ThreadContextHandoffRecord`.
fn read_handoff(row: &Row<'_>) -> rusqlite::Result<ThreadContextHandoffRecord> {
    let strategy_raw: String = row.get("strategy")?;
    let strategy = ContextHandoffStrategy::parse(&strategy_raw)
        .ok_or(rusqlite::types::FromSqlError::InvalidType)?;
    let status_raw: String = row.get("status")?;
    let status = ContextHandoffStatus::parse(&status_raw)
        .ok_or(rusqlite::types::FromSqlError::InvalidType)?;
    Ok(ThreadContextHandoffRecord {
        id: row.get("id")?,
        thread_id: row.get("thread_id")?,
        turn_id: row.get("turn_id")?,
        from_instance_id: row.get("from_instance_id")?,
        from_provider: row.get("from_provider")?,
        from_model_id: row.get("from_model_id")?,
        to_instance_id: row.get("to_instance_id")?,
        to_provider: row.get("to_provider")?,
        to_model_id: row.get("to_model_id")?,
        strategy,
        status,
        carried_turn_count: row.get::<_, i64>("carried_turn_count")?.max(0) as u32,
        omitted_turn_count: row.get::<_, i64>("omitted_turn_count")?.max(0) as u32,
        carried_text: row.get("carried_text")?,
        created_at: row.get("created_at")?,
        completed_at: row.get("completed_at")?,
    })
}

/// Marks superseded `pending` handoffs on `thread_id` as `failed` inside an active transaction.
pub(super) fn fail_pending_context_handoffs_in_tx(
    tx: &Transaction<'_>,
    thread_id: Uuid,
    completed_at: i64,
) -> Result<usize, RuntimeError> {
    let changed = tx.execute(
        "UPDATE thread_context_handoffs
         SET status = ?, completed_at = COALESCE(completed_at, ?)
         WHERE thread_id = ? AND status = ?",
        params![
            ContextHandoffStatus::Failed.as_str(),
            completed_at,
            thread_id,
            ContextHandoffStatus::Pending.as_str(),
        ],
    )?;
    Ok(changed)
}

/// Inserts a context handoff audit record inside an open write transaction and returns it.
pub(super) fn insert_context_handoff_in_tx(
    tx: &Transaction<'_>,
    input: &NewContextHandoffInput<'_>,
) -> Result<ThreadContextHandoffRecord, RuntimeError> {
    tx.execute(
        "INSERT INTO thread_context_handoffs (
             id, thread_id, turn_id, from_instance_id, from_provider, from_model_id,
             to_instance_id, to_provider, to_model_id, strategy, status,
             carried_turn_count, omitted_turn_count, carried_text, created_at, completed_at
         )
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        params![
            input.id,
            input.thread_id,
            input.turn_id,
            input.from_instance_id,
            input.from_provider,
            input.from_model_id,
            input.to_instance_id,
            input.to_provider,
            input.to_model_id,
            input.strategy.as_str(),
            input.status.as_str(),
            input.carried_turn_count as i64,
            input.omitted_turn_count as i64,
            input.carried_text,
            input.created_at,
            input.completed_at,
        ],
    )?;
    let sql = format!("SELECT {HANDOFF_COLUMNS} FROM thread_context_handoffs WHERE id = ?");
    Ok(tx.query_row(&sql, [input.id], read_handoff)?)
}

impl Store {
    /// Persists a newly created context handoff audit record in a standalone test transaction.
    #[cfg(test)]
    pub(crate) fn insert_context_handoff(
        &mut self,
        input: &NewContextHandoffInput<'_>,
    ) -> Result<ThreadContextHandoffRecord, RuntimeError> {
        let _ = self.thread(input.thread_id)?;
        let tx = self.write_tx()?;
        let record = insert_context_handoff_in_tx(&tx, input)?;
        tx.commit()?;
        self.record_write_tx();
        Ok(record)
    }

    /// Updates a context handoff record's status and optional turn/completion metadata.
    pub(crate) fn update_context_handoff_status(
        &mut self,
        thread_id: Uuid,
        handoff_id: Uuid,
        status: ContextHandoffStatus,
        turn_id: Option<Uuid>,
        completed_at: Option<i64>,
    ) -> Result<ThreadContextHandoffRecord, RuntimeError> {
        let tx = self.write_tx()?;
        let updated = tx.execute(
            "UPDATE thread_context_handoffs
             SET status = ?,
                 turn_id = COALESCE(?, turn_id),
                 completed_at = COALESCE(?, completed_at)
             WHERE thread_id = ? AND id = ?",
            params![
                status.as_str(),
                turn_id,
                completed_at,
                thread_id,
                handoff_id,
            ],
        )?;
        if updated == 0 {
            return Err(RuntimeError::SessionOps(
                SessionOpsError::ContextHandoffNotFound,
            ));
        }
        let sql = format!("SELECT {HANDOFF_COLUMNS} FROM thread_context_handoffs WHERE id = ?");
        let record = tx.query_row(&sql, [handoff_id], read_handoff)?;
        tx.commit()?;
        self.record_write_tx();
        Ok(record)
    }

    /// Lists all context handoff records belonging to `thread_id` newest-first.
    pub(crate) fn list_thread_context_handoffs(
        &self,
        thread_id: Uuid,
    ) -> Result<Vec<ThreadContextHandoffRecord>, RuntimeError> {
        let _ = self.thread(thread_id)?;
        let sql = format!(
            "SELECT {HANDOFF_COLUMNS}
             FROM thread_context_handoffs
             WHERE thread_id = ?
             ORDER BY created_at DESC, rowid DESC"
        );
        let mut stmt = self.connection.prepare_cached(&sql)?;
        Ok(stmt
            .query_map([thread_id], read_handoff)?
            .collect::<Result<_, _>>()?)
    }

    /// Loads one persisted context handoff audit record including its verbatim `carried_text`.
    pub(crate) fn get_thread_context_handoff(
        &self,
        thread_id: Uuid,
        handoff_id: Uuid,
    ) -> Result<ThreadContextHandoffRecord, RuntimeError> {
        let _ = self.thread(thread_id)?;
        let sql = format!(
            "SELECT {HANDOFF_COLUMNS}
             FROM thread_context_handoffs
             WHERE thread_id = ? AND id = ?"
        );
        self.connection
            .query_row(&sql, params![thread_id, handoff_id], read_handoff)
            .optional()?
            .ok_or(RuntimeError::SessionOps(
                SessionOpsError::ContextHandoffNotFound,
            ))
    }

    /// Loads the newest still-pending cross-provider handoff for `thread_id`, surviving restarts.
    pub(crate) fn load_latest_pending_context_handoff(
        &self,
        thread_id: Uuid,
    ) -> Result<Option<ThreadContextHandoffRecord>, RuntimeError> {
        let sql = format!(
            "SELECT {HANDOFF_COLUMNS}
             FROM thread_context_handoffs
             WHERE thread_id = ? AND status = 'pending'
             ORDER BY created_at DESC, rowid DESC
             LIMIT 1"
        );
        self.connection
            .query_row(&sql, [thread_id], read_handoff)
            .optional()
            .map_err(Into::into)
    }
}
