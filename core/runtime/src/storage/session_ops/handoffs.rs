//! Persistence and audit retrieval for `thread_context_handoffs`, atomic session-binding cursor
//! upserts, and clean `fresh_session` scheduled-run resets.

use pamu_provider_api::{PermissionMode, ProviderAccentColor, ProviderLaunchSpec};
use rusqlite::{OptionalExtension, Row, Transaction, params};
use uuid::Uuid;

use crate::{
    RuntimeError,
    error::SessionOpsError,
    model::Thread,
    session_ops::{ContextHandoffStatus, ContextHandoffStrategy, ThreadContextHandoffRecord},
    storage::{Store, advance_thread_seq_preserving_recency},
};

/// Input parameters for creating one persisted cross-provider context handoff audit record.
#[derive(Clone, Debug)]
pub(crate) struct NewContextHandoffInput<'a> {
    pub id: Uuid,
    pub thread_id: Uuid,
    pub turn_id: Option<Uuid>,
    pub from_instance_id: &'a str,
    pub from_provider_id: &'a str,
    pub from_model_id: Option<&'a str>,
    pub to_instance_id: &'a str,
    pub to_provider_id: &'a str,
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
    "id, thread_id, turn_id, from_provider_id, from_instance_id, from_model_id,
    to_provider_id, to_instance_id, to_model_id, strategy, status,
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
        from_provider_id: row.get("from_provider_id")?,
        from_instance_id: row.get("from_instance_id")?,
        from_model_id: row.get("from_model_id")?,
        to_provider_id: row.get("to_provider_id")?,
        to_instance_id: row.get("to_instance_id")?,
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
pub(in crate::storage) fn fail_pending_context_handoffs_in_tx(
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

/// Marks one handoff record `delivered` inside an open write transaction.
pub(in crate::storage) fn mark_handoff_delivered_in_tx(
    tx: &Transaction<'_>,
    thread_id: Uuid,
    handoff_id: Uuid,
    turn_id: Uuid,
    completed_at: i64,
) -> Result<usize, RuntimeError> {
    let updated = tx.execute(
        "UPDATE thread_context_handoffs
         SET status = ?,
             turn_id = COALESCE(?, turn_id),
             completed_at = COALESCE(?, completed_at)
         WHERE thread_id = ? AND id = ?",
        params![
            ContextHandoffStatus::Delivered.as_str(),
            turn_id,
            completed_at,
            thread_id,
            handoff_id,
        ],
    )?;
    Ok(updated)
}

/// Inserts a context handoff audit record inside an open write transaction and returns it.
pub(in crate::storage) fn insert_context_handoff_in_tx(
    tx: &Transaction<'_>,
    input: &NewContextHandoffInput<'_>,
) -> Result<ThreadContextHandoffRecord, RuntimeError> {
    tx.execute(
        "INSERT INTO thread_context_handoffs (
             id, thread_id, turn_id, from_provider_id, from_instance_id, from_model_id,
             to_provider_id, to_instance_id, to_model_id, strategy, status,
             carried_turn_count, omitted_turn_count, carried_text, created_at, completed_at
         )
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        params![
            input.id,
            input.thread_id,
            input.turn_id,
            input.from_provider_id,
            input.from_instance_id,
            input.from_model_id,
            input.to_provider_id,
            input.to_instance_id,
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

    /// Atomically binds `native_session_id` and upserts the active instance's session cursor
    /// watermark capped at the highest completed non-compaction turn inside one write transaction.
    pub(crate) fn bind_session_and_upsert_cursor(
        &mut self,
        thread_id: Uuid,
        native_session_id: &str,
        continuation_identity: Option<&str>,
        now_ms: i64,
    ) -> Result<(), RuntimeError> {
        let trimmed = native_session_id.trim();
        if trimmed.is_empty() {
            return Err(RuntimeError::Core(
                crate::error::RuntimeCoreError::UnexpectedSession,
            ));
        }
        let tx = self.write_tx()?;
        let row: Option<(Option<String>, String, String)> = tx
            .query_row(
                "SELECT native_session_id, instance_id, provider_id FROM threads WHERE id = ?",
                [thread_id],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .optional()?;
        let Some((current_session, instance_id, provider_id)) = row else {
            return Err(RuntimeError::Core(
                crate::error::RuntimeCoreError::UnexpectedSession,
            ));
        };
        if let Some(existing) = current_session.as_deref()
            && existing != trimmed
        {
            return Err(RuntimeError::Core(
                crate::error::RuntimeCoreError::UnexpectedSession,
            ));
        }
        if let Some(owner) = super::find_owner_in_tx(&tx, &instance_id, trimmed)?
            && owner.thread_id != thread_id
        {
            return Err(RuntimeError::SessionOps(
                SessionOpsError::NativeSessionAlreadyBound {
                    thread_id: owner.thread_id,
                },
            ));
        }
        tx.execute(
            "UPDATE threads SET native_session_id = ? WHERE id = ?",
            params![trimmed, thread_id],
        )?;
        let existing_identity =
            super::existing_continuation_identity_in_tx(&tx, thread_id, &instance_id)?;
        let resolved_identity = continuation_identity.or(existing_identity.as_deref());
        let existing_ord =
            super::existing_cursor_ordinal_in_tx(&tx, thread_id, &instance_id)?.unwrap_or(0);
        let has_undelivered_handoff = super::has_undelivered_carried_handoff_in_tx(&tx, thread_id)?;
        let cursor_ordinal = if has_undelivered_handoff {
            existing_ord
        } else {
            super::max_completed_non_compaction_ordinal_in_tx(&tx, thread_id)?.max(existing_ord)
        };
        super::upsert_thread_session_cursor_in_tx(
            &tx,
            &super::UpsertThreadSessionCursorInput {
                thread_id,
                active_instance_id: &instance_id,
                instance_id: &instance_id,
                provider_id: &provider_id,
                continuation_identity: resolved_identity,
                native_session_id: trimmed,
                last_seen_turn_ordinal: cursor_ordinal,
                updated_at: now_ms,
            },
        )?;
        tx.commit()?;
        Ok(())
    }

    /// Clears `native_session_id`, cursor pool entries, pending handoffs, and context-usage counters
    /// on an idle thread so a `fresh_session` scheduled run starts with a clean provider session.
    #[expect(
        clippy::too_many_arguments,
        reason = "fresh scheduled run reset updates binding, display metadata, and execution settings atomically"
    )]
    pub(crate) fn reset_thread_for_fresh_scheduled_run(
        &mut self,
        thread_id: Uuid,
        provider: &ProviderLaunchSpec,
        instance_id: &str,
        instance_display_name: Option<&str>,
        instance_accent_color: Option<ProviderAccentColor>,
        permission_mode: PermissionMode,
        model_id: Option<&str>,
        reasoning_effort: Option<&str>,
        seq: i64,
    ) -> Result<Thread, RuntimeError> {
        let tx = self.write_tx()?;
        let sanitized_snapshot = provider
            .provider_config
            .as_ref()
            .map(|cfg| serde_json::to_string(&cfg.without_secret_refs()))
            .transpose()
            .map_err(|err| rusqlite::Error::ToSqlConversionFailure(Box::new(err)))?;
        let exe_str = provider
            .executable_path
            .as_deref()
            .map(|p| {
                p.to_str().ok_or(RuntimeError::Core(
                    crate::error::RuntimeCoreError::InvalidPath,
                ))
            })
            .transpose()?;
        let updated = tx.execute(
            "UPDATE threads
             SET provider_id = ?2,
                 executable_path = ?3,
                 server_url = ?4,
                 instance_id = ?5,
                 instance_display_name = ?6,
                 instance_accent_color = ?7,
                 instance_config_json = ?8,
                 native_session_id = NULL,
                 context_used_tokens = NULL,
                 context_max_tokens = NULL,
                 is_context_usage_pending = 0,
                 permission_mode = ?9,
                 model_id = ?10,
                 reasoning_effort = ?11
             WHERE id = ?1",
            params![
                thread_id,
                provider.provider,
                exe_str,
                provider.server_url,
                instance_id,
                instance_display_name,
                instance_accent_color.map(ProviderAccentColor::as_str),
                sanitized_snapshot,
                permission_mode.as_str(),
                model_id.map(str::trim).filter(|s| !s.is_empty()),
                reasoning_effort.map(str::trim).filter(|s| !s.is_empty()),
            ],
        )?;
        if updated == 0 {
            return Err(RuntimeError::Core(
                crate::error::RuntimeCoreError::ThreadNotFound,
            ));
        }
        tx.execute(
            "DELETE FROM thread_session_cursors WHERE thread_id = ?",
            [thread_id],
        )?;
        fail_pending_context_handoffs_in_tx(&tx, thread_id, crate::support::now_epoch_millis())?;
        advance_thread_seq_preserving_recency(&tx, thread_id, seq)?;
        tx.commit()?;
        self.thread(thread_id)
    }
}
