//! SQLite persistence primitives for native session ownership checks, bounded per-instance
//! session cursors, atomic provider switching, and thread-level context usage snapshots.

use pamu_provider_api::{ContextUsage, ProviderAccentColor, ProviderLaunchSpec};
use rusqlite::{OptionalExtension, Transaction, params};
use uuid::Uuid;

use crate::{
    RuntimeError,
    error::RuntimeCoreError,
    model::Thread,
    session_ops::{ContextHandoffStrategy, MAX_THREAD_SESSION_CURSORS, ThreadContextHandoffRecord},
    storage::{Store, advance_thread_seq_preserving_recency},
};

use super::handoffs::{self, NewContextHandoffInput};

/// Ownership match returned by querying `(instance_id, native_session_id)` across active threads
/// and parked `thread_session_cursors`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct NativeSessionOwnershipMatch {
    pub thread_id: Uuid,
    pub archived: bool,
}

/// Persisted parked native session cursor row enabling `A → B → A` delta resume.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct ThreadSessionCursorRecord {
    pub thread_id: Uuid,
    pub instance_id: String,
    pub provider_id: String,
    pub continuation_identity: Option<String>,
    pub native_session_id: String,
    pub last_seen_turn_ordinal: u32,
    pub updated_at: i64,
}

/// Parameters for upserting one parked cursor row and enforcing `MAX_THREAD_SESSION_CURSORS`.
pub(in crate::storage) struct UpsertThreadSessionCursorInput<'a> {
    pub thread_id: Uuid,
    pub active_instance_id: &'a str,
    pub instance_id: &'a str,
    pub provider_id: &'a str,
    pub continuation_identity: Option<&'a str>,
    pub native_session_id: &'a str,
    pub last_seen_turn_ordinal: u32,
    pub updated_at: i64,
}

/// Atomic provider switch persistence payload applied inside one SQLite transaction.
pub(crate) struct ApplyProviderSwitchInput<'a> {
    pub thread_id: Uuid,
    pub source_instance_id: &'a str,
    pub source_provider_id: &'a str,
    pub source_continuation_identity: Option<&'a str>,
    pub source_native_session_id: Option<&'a str>,
    pub target_instance_id: &'a str,
    pub target_display_name: &'a str,
    pub target_accent_color: Option<ProviderAccentColor>,
    pub target_settings: &'a ProviderLaunchSpec,
    pub target_continuation_identity: Option<&'a str>,
    pub target_model_id: Option<&'a str>,
    pub target_reasoning_effort: Option<&'a str>,
    pub strategy: ContextHandoffStrategy,
    pub resumed_target_native_session_id: Option<&'a str>,
    pub resumed_target_cursor_ordinal: u32,
    pub seq: i64,
}

/// Checks global ownership of `(instance_id, native_session_id)` across active `threads`
/// and parked `thread_session_cursors`.
fn find_owner_on_conn(
    conn: &rusqlite::Connection,
    instance_id: &str,
    native_session_id: &str,
) -> Result<Option<NativeSessionOwnershipMatch>, rusqlite::Error> {
    let trimmed = native_session_id.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    let from_threads: Option<(Uuid, Option<i64>)> = conn
        .prepare_cached(
            "SELECT id, archived_at
             FROM threads
             WHERE instance_id = ? AND native_session_id = ? AND native_session_id IS NOT NULL
             LIMIT 1",
        )?
        .query_row(params![instance_id, trimmed], |row| {
            Ok((row.get(0)?, row.get(1)?))
        })
        .optional()?;
    if let Some((thread_id, archived_at)) = from_threads {
        return Ok(Some(NativeSessionOwnershipMatch {
            thread_id,
            archived: archived_at.is_some(),
        }));
    }
    let from_cursors: Option<(Uuid, Option<i64>)> = conn
        .prepare_cached(
            "SELECT c.thread_id, t.archived_at
             FROM thread_session_cursors c
             JOIN threads t ON t.id = c.thread_id
             WHERE c.instance_id = ? AND c.native_session_id = ?
             LIMIT 1",
        )?
        .query_row(params![instance_id, trimmed], |row| {
            Ok((row.get(0)?, row.get(1)?))
        })
        .optional()?;
    Ok(
        from_cursors.map(|(thread_id, archived_at)| NativeSessionOwnershipMatch {
            thread_id,
            archived: archived_at.is_some(),
        }),
    )
}

/// Checks global ownership of `(instance_id, native_session_id)` inside an open transaction.
pub(crate) fn find_owner_in_tx(
    tx: &Transaction<'_>,
    instance_id: &str,
    native_session_id: &str,
) -> Result<Option<NativeSessionOwnershipMatch>, rusqlite::Error> {
    find_owner_on_conn(tx, instance_id, native_session_id)
}

/// Returns whether `thread_id` has a pending carried handoff whose target turn has not yet consumed it.
pub(in crate::storage) fn has_undelivered_carried_handoff_in_tx(
    tx: &Transaction<'_>,
    thread_id: Uuid,
) -> Result<bool, rusqlite::Error> {
    tx.prepare_cached(
        "SELECT EXISTS(
             SELECT 1 FROM thread_context_handoffs
             WHERE thread_id = ? AND status = 'pending' AND carried_turn_count > 0
         )",
    )?
    .query_row([thread_id], |row| row.get(0))
}

/// Upserts one parked session cursor row and evicts oldest non-active rows past `MAX_THREAD_SESSION_CURSORS`.
pub(in crate::storage) fn upsert_thread_session_cursor_in_tx(
    tx: &Transaction<'_>,
    input: &UpsertThreadSessionCursorInput<'_>,
) -> Result<(), rusqlite::Error> {
    let trimmed_session = input.native_session_id.trim();
    if trimmed_session.is_empty() {
        return Ok(());
    }
    let normalized_identity = input
        .continuation_identity
        .map(str::trim)
        .filter(|s| !s.is_empty());
    tx.prepare_cached(
        "INSERT INTO thread_session_cursors (
             thread_id, instance_id, provider_id, continuation_identity,
             native_session_id, last_seen_turn_ordinal, updated_at
         )
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
         ON CONFLICT(thread_id, instance_id) DO UPDATE SET
             provider_id = excluded.provider_id,
             continuation_identity = excluded.continuation_identity,
             native_session_id = excluded.native_session_id,
             last_seen_turn_ordinal = excluded.last_seen_turn_ordinal,
             updated_at = excluded.updated_at",
    )?
    .execute(params![
        input.thread_id,
        input.instance_id,
        input.provider_id,
        normalized_identity,
        trimmed_session,
        i64::from(input.last_seen_turn_ordinal),
        input.updated_at,
    ])?;

    let count: i64 = tx
        .prepare_cached("SELECT COUNT(*) FROM thread_session_cursors WHERE thread_id = ?")?
        .query_row([input.thread_id], |row| row.get(0))?;
    let excess = count.saturating_sub(MAX_THREAD_SESSION_CURSORS as i64);
    if excess > 0 {
        tx.prepare_cached(
            "DELETE FROM thread_session_cursors
             WHERE thread_id = ?1
               AND instance_id IN (
                   SELECT instance_id
                   FROM thread_session_cursors
                   WHERE thread_id = ?1
                   ORDER BY CASE WHEN instance_id = ?2 THEN 1 ELSE 0 END ASC,
                            updated_at ASC,
                            instance_id ASC
                   LIMIT ?3
               )",
        )?
        .execute(params![input.thread_id, input.active_instance_id, excess])?;
    }
    Ok(())
}

/// Returns the highest persisted non-compaction turn ordinal for `thread_id` (0 if none exist).
pub(in crate::storage) fn max_non_compaction_ordinal_in_tx(
    tx: &Transaction<'_>,
    thread_id: Uuid,
) -> Result<u32, rusqlite::Error> {
    let raw: i64 = tx
        .prepare_cached(
            "SELECT COALESCE(MAX(ordinal), 0)
             FROM turns
             WHERE thread_id = ? AND kind != 'compaction'",
        )?
        .query_row([thread_id], |row| row.get(0))?;
    Ok(raw.max(0) as u32)
}

/// Returns the highest completed non-compaction turn ordinal for `thread_id` (0 if none exist).
pub(in crate::storage) fn max_completed_non_compaction_ordinal_in_tx(
    tx: &Transaction<'_>,
    thread_id: Uuid,
) -> Result<u32, rusqlite::Error> {
    let raw: i64 = tx
        .prepare_cached(
            "SELECT COALESCE(MAX(ordinal), 0)
             FROM turns
             WHERE thread_id = ? AND kind != 'compaction' AND status = 'completed'",
        )?
        .query_row([thread_id], |row| row.get(0))?;
    Ok(raw.max(0) as u32)
}

/// Reads any persisted `continuation_identity` for `(thread_id, instance_id)`, if present.
pub(in crate::storage) fn existing_continuation_identity_in_tx(
    tx: &Transaction<'_>,
    thread_id: Uuid,
    instance_id: &str,
) -> Result<Option<String>, rusqlite::Error> {
    Ok(tx
        .prepare_cached(
            "SELECT continuation_identity FROM thread_session_cursors
             WHERE thread_id = ? AND instance_id = ?",
        )?
        .query_row(params![thread_id, instance_id], |row| row.get(0))
        .optional()?
        .flatten())
}

/// Reads the existing parked `last_seen_turn_ordinal` for `(thread_id, instance_id)`, if present.
pub(in crate::storage) fn existing_cursor_ordinal_in_tx(
    tx: &Transaction<'_>,
    thread_id: Uuid,
    instance_id: &str,
) -> Result<Option<u32>, rusqlite::Error> {
    tx.prepare_cached(
        "SELECT last_seen_turn_ordinal
         FROM thread_session_cursors
         WHERE thread_id = ? AND instance_id = ?",
    )?
    .query_row(params![thread_id, instance_id], |row| {
        Ok(row.get::<_, i64>(0)?.max(0) as u32)
    })
    .optional()
}

/// Parks the outgoing active instance's native session cursor without advancing past undelivered turns.
fn park_source_cursor_in_tx(
    tx: &Transaction<'_>,
    input: &ApplyProviderSwitchInput<'_>,
    has_undelivered_handoff: bool,
    current_max_ordinal: u32,
    now_ms: i64,
) -> Result<(), rusqlite::Error> {
    if input.source_instance_id == input.target_instance_id {
        return Ok(());
    }
    let Some(source_session) = input
        .source_native_session_id
        .map(str::trim)
        .filter(|s| !s.is_empty())
    else {
        return Ok(());
    };
    let existing_ord =
        existing_cursor_ordinal_in_tx(tx, input.thread_id, input.source_instance_id)?;
    let last_seen = if has_undelivered_handoff {
        existing_ord.unwrap_or(0)
    } else {
        current_max_ordinal.max(existing_ord.unwrap_or(0))
    };
    upsert_thread_session_cursor_in_tx(
        tx,
        &UpsertThreadSessionCursorInput {
            thread_id: input.thread_id,
            active_instance_id: input.target_instance_id,
            instance_id: input.source_instance_id,
            provider_id: input.source_provider_id,
            continuation_identity: input.source_continuation_identity,
            native_session_id: source_session,
            last_seen_turn_ordinal: last_seen,
            updated_at: now_ms,
        },
    )
}

/// Reconciles the target instance's parked cursor row for the chosen switch strategy.
fn reconcile_target_cursor_in_tx(
    tx: &Transaction<'_>,
    input: &ApplyProviderSwitchInput<'_>,
    next_native_session_id: Option<&str>,
    has_undelivered_handoff: bool,
    current_max_ordinal: u32,
    now_ms: i64,
) -> Result<(), rusqlite::Error> {
    match input.strategy {
        ContextHandoffStrategy::SameIdentityResume => {
            if let Some(session) = next_native_session_id.filter(|s| !s.is_empty()) {
                let existing_ord =
                    existing_cursor_ordinal_in_tx(tx, input.thread_id, input.target_instance_id)?;
                let next_ord = if has_undelivered_handoff {
                    existing_ord.unwrap_or(0)
                } else {
                    current_max_ordinal.max(existing_ord.unwrap_or(0))
                };
                upsert_thread_session_cursor_in_tx(
                    tx,
                    &UpsertThreadSessionCursorInput {
                        thread_id: input.thread_id,
                        active_instance_id: input.target_instance_id,
                        instance_id: input.target_instance_id,
                        provider_id: &input.target_settings.provider,
                        continuation_identity: input.target_continuation_identity,
                        native_session_id: session,
                        last_seen_turn_ordinal: next_ord,
                        updated_at: now_ms,
                    },
                )?;
            }
        }
        ContextHandoffStrategy::DeltaResume => {
            if let Some(session) = next_native_session_id.filter(|s| !s.is_empty()) {
                let existing_ord =
                    existing_cursor_ordinal_in_tx(tx, input.thread_id, input.target_instance_id)?
                        .unwrap_or(0);
                // Drop stale rows left by an earlier instance that shared this native session.
                tx.prepare_cached(
                    "DELETE FROM thread_session_cursors
                     WHERE thread_id = ? AND provider_id = ? AND native_session_id = ?
                       AND instance_id != ?",
                )?
                .execute(params![
                    input.thread_id,
                    &input.target_settings.provider,
                    session,
                    input.target_instance_id
                ])?;
                upsert_thread_session_cursor_in_tx(
                    tx,
                    &UpsertThreadSessionCursorInput {
                        thread_id: input.thread_id,
                        active_instance_id: input.target_instance_id,
                        instance_id: input.target_instance_id,
                        provider_id: &input.target_settings.provider,
                        continuation_identity: input.target_continuation_identity,
                        native_session_id: session,
                        last_seen_turn_ordinal: existing_ord
                            .max(input.resumed_target_cursor_ordinal),
                        updated_at: now_ms,
                    },
                )?;
            }
        }
        ContextHandoffStrategy::FullSummary | ContextHandoffStrategy::FreshStart => {
            tx.prepare_cached(
                "DELETE FROM thread_session_cursors WHERE thread_id = ? AND instance_id = ?",
            )?
            .execute(params![input.thread_id, input.target_instance_id])?;
        }
    }
    Ok(())
}

impl Store {
    /// Checks whether `(instance_id, native_session_id)` is owned by any active thread or parked cursor.
    pub(crate) fn find_native_session_owner(
        &self,
        instance_id: &str,
        native_session_id: &str,
    ) -> Result<Option<NativeSessionOwnershipMatch>, RuntimeError> {
        Ok(find_owner_on_conn(
            &self.connection,
            instance_id,
            native_session_id,
        )?)
    }

    /// Lists all parked native session cursors belonging to `thread_id`, newest first.
    pub(crate) fn list_thread_session_cursors(
        &self,
        thread_id: Uuid,
    ) -> Result<Vec<ThreadSessionCursorRecord>, RuntimeError> {
        let mut stmt = self.connection.prepare_cached(
            "SELECT thread_id, instance_id, provider_id, continuation_identity,
                    native_session_id, last_seen_turn_ordinal, updated_at
             FROM thread_session_cursors
             WHERE thread_id = ?
             ORDER BY updated_at DESC, instance_id ASC",
        )?;
        let rows = stmt
            .query_map([thread_id], |row| {
                Ok(ThreadSessionCursorRecord {
                    thread_id: row.get(0)?,
                    instance_id: row.get(1)?,
                    provider_id: row.get(2)?,
                    continuation_identity: row.get(3)?,
                    native_session_id: row.get(4)?,
                    last_seen_turn_ordinal: row.get::<_, i64>(5)?.max(0) as u32,
                    updated_at: row.get(6)?,
                })
            })?
            .collect::<Result<Vec<_>, _>>()?;
        Ok(rows)
    }

    /// Advances the active instance's cursor watermark inside an open transaction unless an
    /// undelivered carried handoff still guards the watermark.
    fn advance_cursor_in_tx(
        tx: &Transaction<'_>,
        thread_id: Uuid,
        turn_id: Uuid,
        updated_at: i64,
    ) -> Result<(), RuntimeError> {
        if has_undelivered_carried_handoff_in_tx(tx, thread_id)? {
            return Ok(());
        }
        let active: Option<(String, String, Option<String>)> = tx
            .prepare_cached(
                "SELECT instance_id, provider_id, native_session_id FROM threads WHERE id = ?",
            )?
            .query_row([thread_id], |row| {
                Ok((row.get(0)?, row.get(1)?, row.get(2)?))
            })
            .optional()?;
        let Some((instance_id, provider_id, Some(native_session_id))) = active else {
            return Ok(());
        };
        if native_session_id.is_empty() {
            return Ok(());
        }
        let turn_ordinal: Option<i64> = tx
            .prepare_cached(
                "SELECT ordinal FROM turns WHERE thread_id = ? AND id = ? AND kind != 'compaction'",
            )?
            .query_row(params![thread_id, turn_id], |row| row.get(0))
            .optional()?;
        let Some(turn_ord) = turn_ordinal.map(|v| v.max(0) as u32) else {
            return Ok(());
        };
        let existing_identity = existing_continuation_identity_in_tx(tx, thread_id, &instance_id)?;
        let existing_ord = existing_cursor_ordinal_in_tx(tx, thread_id, &instance_id)?.unwrap_or(0);
        upsert_thread_session_cursor_in_tx(
            tx,
            &UpsertThreadSessionCursorInput {
                thread_id,
                active_instance_id: &instance_id,
                instance_id: &instance_id,
                provider_id: &provider_id,
                continuation_identity: existing_identity.as_deref(),
                native_session_id: &native_session_id,
                last_seen_turn_ordinal: existing_ord.max(turn_ord),
                updated_at,
            },
        )?;
        Ok(())
    }

    /// Advances the active instance's cursor watermark after a turn completes or confirms delivery.
    pub(crate) fn advance_thread_session_cursor_ordinal(
        &mut self,
        thread_id: Uuid,
        turn_id: Uuid,
        updated_at: i64,
    ) -> Result<(), RuntimeError> {
        let tx = self.write_tx()?;
        Self::advance_cursor_in_tx(&tx, thread_id, turn_id, updated_at)?;
        tx.commit()?;
        Ok(())
    }

    /// Atomically marks `handoff_id` delivered and advances the active session cursor watermark.
    pub(crate) fn confirm_handoff_and_advance_cursor(
        &mut self,
        thread_id: Uuid,
        turn_id: Uuid,
        handoff_id: Uuid,
        completed_at: i64,
    ) -> Result<(), RuntimeError> {
        let tx = self.write_tx()?;
        let updated = handoffs::mark_handoff_delivered_in_tx(
            &tx,
            thread_id,
            handoff_id,
            turn_id,
            completed_at,
        )?;
        if updated == 0 {
            log::warn!(
                target: "pamu::runtime",
                "Skipped confirming missing handoff {} for thread {}",
                handoff_id,
                thread_id
            );
        }
        Self::advance_cursor_in_tx(&tx, thread_id, turn_id, completed_at)?;
        tx.commit()?;
        Ok(())
    }

    /// Atomically parks the outgoing cursor, updates thread binding, and records the new handoff row.
    pub(crate) fn apply_provider_switch(
        &mut self,
        input: &ApplyProviderSwitchInput<'_>,
        handoff: &NewContextHandoffInput<'_>,
    ) -> Result<(Thread, ThreadContextHandoffRecord), RuntimeError> {
        let tx = self.write_tx()?;
        let sanitized_snapshot = input
            .target_settings
            .provider_config
            .as_ref()
            .map(|cfg| serde_json::to_string(&cfg.without_secret_refs()))
            .transpose()
            .map_err(|err| rusqlite::Error::ToSqlConversionFailure(Box::new(err)))?;
        let exec_path = input
            .target_settings
            .executable_path
            .as_deref()
            .map(|path| {
                path.to_str()
                    .ok_or(RuntimeError::Core(RuntimeCoreError::InvalidPath))
            })
            .transpose()?;

        let next_native_session_id = match input.strategy {
            ContextHandoffStrategy::SameIdentityResume => input
                .source_native_session_id
                .map(str::trim)
                .filter(|s| !s.is_empty()),
            ContextHandoffStrategy::DeltaResume => input
                .resumed_target_native_session_id
                .map(str::trim)
                .filter(|s| !s.is_empty()),
            ContextHandoffStrategy::FullSummary | ContextHandoffStrategy::FreshStart => None,
        };
        if let Some(session) = next_native_session_id
            && let Some(owner) = find_owner_in_tx(&tx, input.target_instance_id, session)?
            && owner.thread_id != input.thread_id
        {
            return Err(RuntimeError::SessionOps(
                crate::error::SessionOpsError::NativeSessionAlreadyBound {
                    thread_id: owner.thread_id,
                },
            ));
        }

        let has_undelivered_handoff = has_undelivered_carried_handoff_in_tx(&tx, input.thread_id)?;
        let current_max_ordinal = max_non_compaction_ordinal_in_tx(&tx, input.thread_id)?;

        park_source_cursor_in_tx(
            &tx,
            input,
            has_undelivered_handoff,
            current_max_ordinal,
            handoff.created_at,
        )?;
        reconcile_target_cursor_in_tx(
            &tx,
            input,
            next_native_session_id,
            has_undelivered_handoff,
            current_max_ordinal,
            handoff.created_at,
        )?;

        let updated = tx
            .prepare_cached(
                "UPDATE threads
                 SET provider_id = ?,
                     executable_path = ?,
                     server_url = ?,
                     instance_id = ?,
                     instance_display_name = ?,
                     instance_accent_color = ?,
                     instance_config_json = ?,
                     model_id = ?,
                     reasoning_effort = ?,
                     native_session_id = ?,
                     context_used_tokens = NULL,
                     context_max_tokens = NULL,
                     is_context_usage_pending = 0
                 WHERE id = ?",
            )?
            .execute(params![
                input.target_settings.provider,
                exec_path,
                input.target_settings.server_url,
                input.target_instance_id,
                input.target_display_name,
                input.target_accent_color.map(ProviderAccentColor::as_str),
                sanitized_snapshot,
                input.target_model_id,
                input.target_reasoning_effort,
                next_native_session_id,
                input.thread_id,
            ])?;
        if updated == 0 {
            return Err(RuntimeError::Core(RuntimeCoreError::ThreadNotFound));
        }
        advance_thread_seq_preserving_recency(&tx, input.thread_id, input.seq)?;
        handoffs::fail_pending_context_handoffs_in_tx(&tx, input.thread_id, handoff.created_at)?;
        let handoff_record = handoffs::insert_context_handoff_in_tx(&tx, handoff)?;
        tx.commit()?;
        let thread = self.thread(input.thread_id)?;
        Ok((thread, handoff_record))
    }

    /// Persists the latest context usage snapshot and pending flag on `thread_id` and advances `seq` without moving recency.
    pub(crate) fn update_thread_context_usage(
        &mut self,
        thread_id: Uuid,
        usage: Option<&ContextUsage>,
        pending: bool,
        seq: i64,
    ) -> Result<(), RuntimeError> {
        let used_tokens = usage.map(|u| u.used_tokens.min(i64::MAX as u64) as i64);
        let max_tokens = usage
            .and_then(|u| u.max_tokens)
            .map(|m| m.min(i64::MAX as u64) as i64);
        let tx = self.write_tx()?;
        let updated = tx
            .prepare_cached(
                "UPDATE threads SET context_used_tokens = ?, context_max_tokens = ?, is_context_usage_pending = ? WHERE id = ?",
            )?
            .execute(params![used_tokens, max_tokens, pending as i64, thread_id])?;
        if updated == 0 {
            return Err(RuntimeError::Core(RuntimeCoreError::ThreadNotFound));
        }
        advance_thread_seq_preserving_recency(&tx, thread_id, seq)?;
        tx.commit()?;
        Ok(())
    }
}
