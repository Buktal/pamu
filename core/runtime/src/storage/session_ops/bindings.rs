//! Persistence and capacity enforcement for `thread_session_bindings`:
//! global `(instance_id, native_session)` ownership uniqueness, active/historical dual lookup,
//! same-instance in-place reactivation, oldest-inactive FIFO eviction at `MAX_SESSION_BINDINGS_PER_THREAD`,
//! and thread-level `context_usage` updates.

use rusqlite::{OptionalExtension, Row, Transaction, params};
use uuid::Uuid;

use crate::{
    RuntimeError,
    error::{RuntimeCoreError, SessionOpsError},
    model::{ContextUsage, ProviderAccentColor, ProviderSettings, Thread},
    session_ops::{
        ContextHandoffStrategy, MAX_SESSION_BINDINGS_PER_THREAD, SessionBindingOrigin,
        ThreadSessionBinding,
    },
    storage::{Store, advance_thread_seq_preserving_recency},
};

/// Atomic provider switch persistence payload applied inside one SQLite transaction.
pub(crate) struct ApplyProviderSwitchInput<'a> {
    pub thread_id: Uuid,
    pub target_instance_id: &'a str,
    pub target_display_name: &'a str,
    pub target_accent_color: Option<ProviderAccentColor>,
    pub target_settings: &'a ProviderSettings,
    pub target_continuation_identity: Option<&'a str>,
    pub target_model_id: Option<&'a str>,
    pub target_reasoning_effort: Option<&'a str>,
    pub strategy: ContextHandoffStrategy,
    pub source_native_session: Option<&'a str>,
    pub seq: i64,
    pub now_ms: i64,
}

/// Input parameters for activating or inserting a native session binding on a thread.
#[derive(Clone, Debug)]
pub(crate) struct UpsertSessionBindingInput<'a> {
    pub thread_id: Uuid,
    pub instance_id: &'a str,
    pub provider: &'a str,
    pub continuation_identity: Option<&'a str>,
    pub native_session: &'a str,
    pub origin: SessionBindingOrigin,
    pub last_seen_turn_ordinal: u32,
    pub sync_thread_provider: bool,
}

/// Ownership match returned by dual lookup across `thread_session_bindings` and `threads`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct NativeSessionOwnershipMatch {
    pub thread_id: Uuid,
    pub archived: bool,
    pub binding_id: Option<Uuid>,
    pub is_active: bool,
}

/// Maps a `thread_session_bindings` SQLite row into `ThreadSessionBinding`.
fn read_binding(row: &Row<'_>) -> rusqlite::Result<ThreadSessionBinding> {
    let origin_raw: String = row.get("origin")?;
    let origin = SessionBindingOrigin::parse(&origin_raw)
        .ok_or(rusqlite::types::FromSqlError::InvalidType)?;
    Ok(ThreadSessionBinding {
        id: row.get("id")?,
        thread_id: row.get("thread_id")?,
        instance_id: row.get("instance_id")?,
        provider: row.get("provider")?,
        continuation_identity: row.get("continuation_identity")?,
        native_session: row.get("native_session")?,
        origin,
        is_active: row.get::<_, i64>("is_active")? != 0,
        last_seen_turn_ordinal: row.get::<_, i64>("last_seen_turn_ordinal")?.max(0) as u32,
        created_at: row.get("created_at")?,
        updated_at: row.get("updated_at")?,
    })
}

/// Checks global ownership of `(instance_id, native_session)` inside an open transaction across
/// both `thread_session_bindings` (active and historical) and `threads`.
pub(crate) fn find_owner_in_tx(
    tx: &Transaction<'_>,
    instance_id: &str,
    native_session: &str,
) -> Result<Option<NativeSessionOwnershipMatch>, rusqlite::Error> {
    let from_bindings: Option<(Uuid, Uuid, i64, Option<i64>)> = tx
        .query_row(
            "SELECT b.id, b.thread_id, b.is_active, t.archived_at
             FROM thread_session_bindings b
             JOIN threads t ON t.id = b.thread_id
             WHERE b.instance_id = ? AND b.native_session = ?
             LIMIT 1",
            params![instance_id, native_session],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
        )
        .optional()?;
    if let Some((binding_id, thread_id, is_active, archived_at)) = from_bindings {
        return Ok(Some(NativeSessionOwnershipMatch {
            thread_id,
            archived: archived_at.is_some(),
            binding_id: Some(binding_id),
            is_active: is_active != 0,
        }));
    }

    let from_threads: Option<(Uuid, Option<i64>)> = tx
        .query_row(
            "SELECT id, archived_at
             FROM threads
             WHERE COALESCE(instance_id, provider) = ? AND native_session = ?
             LIMIT 1",
            params![instance_id, native_session],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()?;
    Ok(
        from_threads.map(|(thread_id, archived_at)| NativeSessionOwnershipMatch {
            thread_id,
            archived: archived_at.is_some(),
            binding_id: None,
            is_active: true,
        }),
    )
}

/// Evicts the oldest inactive bindings FIFO whenever a thread exceeds `MAX_SESSION_BINDINGS_PER_THREAD`.
fn enforce_binding_cap_in_tx(
    tx: &Transaction<'_>,
    thread_id: Uuid,
) -> Result<usize, rusqlite::Error> {
    let total: i64 = tx.query_row(
        "SELECT COUNT(*) FROM thread_session_bindings WHERE thread_id = ?",
        [thread_id],
        |row| row.get(0),
    )?;
    let excess = (total.max(0) as usize).saturating_sub(MAX_SESSION_BINDINGS_PER_THREAD);
    if excess == 0 {
        return Ok(0);
    }
    let mut stmt = tx.prepare(
        "SELECT id FROM thread_session_bindings
         WHERE thread_id = ? AND is_active = 0
         ORDER BY updated_at ASC, created_at ASC, rowid ASC
         LIMIT ?",
    )?;
    let victim_ids: Vec<Uuid> = stmt
        .query_map(params![thread_id, excess as i64], |row| row.get(0))?
        .collect::<Result<_, _>>()?;
    drop(stmt);

    let mut evicted = 0usize;
    for victim_id in victim_ids {
        evicted += tx.execute(
            "DELETE FROM thread_session_bindings WHERE id = ?",
            [victim_id],
        )?;
    }
    Ok(evicted)
}

/// Upserts the target binding row in `thread_session_bindings` as active and enforces the 64-binding cap.
fn upsert_active_binding_row(
    tx: &Transaction<'_>,
    input: &UpsertSessionBindingInput<'_>,
    now_ms: i64,
) -> Result<Uuid, RuntimeError> {
    let existing_id: Option<Uuid> = tx
        .query_row(
            "SELECT id FROM thread_session_bindings
             WHERE thread_id = ? AND instance_id = ? AND native_session = ?",
            params![input.thread_id, input.instance_id, input.native_session],
            |row| row.get(0),
        )
        .optional()?;
    // Clear any previously active binding first so the partial unique index stays satisfied.
    tx.execute(
        "UPDATE thread_session_bindings SET is_active = 0 WHERE thread_id = ? AND is_active = 1",
        [input.thread_id],
    )?;
    if let Some(binding_id) = existing_id {
        tx.execute(
            "UPDATE thread_session_bindings
             SET is_active = 1,
                 continuation_identity = COALESCE(?, continuation_identity),
                 last_seen_turn_ordinal = MAX(last_seen_turn_ordinal, ?),
                 updated_at = ?
             WHERE id = ?",
            params![
                input.continuation_identity,
                input.last_seen_turn_ordinal as i64,
                now_ms,
                binding_id,
            ],
        )?;
        return Ok(binding_id);
    }
    let binding_id = Uuid::new_v4();
    tx.execute(
        "INSERT INTO thread_session_bindings (
             id, thread_id, instance_id, provider, continuation_identity,
             native_session, origin, is_active, last_seen_turn_ordinal,
             created_at, updated_at
         )
         VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)",
        params![
            binding_id,
            input.thread_id,
            input.instance_id,
            input.provider,
            input.continuation_identity,
            input.native_session,
            input.origin.as_str(),
            input.last_seen_turn_ordinal as i64,
            now_ms,
            now_ms,
        ],
    )?;
    enforce_binding_cap_in_tx(tx, input.thread_id)?;
    Ok(binding_id)
}

/// Activates an existing binding row or inserts a new active row inside an open transaction,
/// enforcing global `(instance_id, native_session)` uniqueness and the 64-binding cap.
pub(crate) fn activate_binding_in_tx(
    tx: &Transaction<'_>,
    input: &UpsertSessionBindingInput<'_>,
    now_ms: i64,
) -> Result<ThreadSessionBinding, RuntimeError> {
    let exists: Option<Uuid> = tx
        .query_row(
            "SELECT id FROM threads WHERE id = ?",
            [input.thread_id],
            |row| row.get(0),
        )
        .optional()?;
    if exists.is_none() {
        return Err(RuntimeError::Core(RuntimeCoreError::ThreadNotFound));
    }

    if let Some(owner) = find_owner_in_tx(tx, input.instance_id, input.native_session)?
        && owner.thread_id != input.thread_id
    {
        return Err(RuntimeError::SessionOps(
            SessionOpsError::NativeSessionAlreadyBound {
                thread_id: owner.thread_id,
            },
        ));
    }

    let active_id = upsert_active_binding_row(tx, input, now_ms)?;
    if input.sync_thread_provider {
        tx.execute(
            "UPDATE threads
             SET native_session = ?, active_binding_id = ?, instance_id = ?, provider = ?
             WHERE id = ?",
            params![
                input.native_session,
                active_id,
                input.instance_id,
                input.provider,
                input.thread_id,
            ],
        )?;
    } else {
        tx.execute(
            "UPDATE threads SET native_session = ?, active_binding_id = ? WHERE id = ?",
            params![input.native_session, active_id, input.thread_id],
        )?;
    }

    let binding = tx.query_row(
        "SELECT id, thread_id, instance_id, provider, continuation_identity, native_session,
                origin, is_active, last_seen_turn_ordinal, created_at, updated_at
         FROM thread_session_bindings
         WHERE id = ?",
        [active_id],
        read_binding,
    )?;
    Ok(binding)
}

/// Resolved active binding and thread column targets produced inside `apply_provider_switch`.
struct SwitchedBindingResolution {
    binding: Option<ThreadSessionBinding>,
    native_session: Option<String>,
    binding_id: Option<Uuid>,
}

/// Updates active/historical `thread_session_bindings` inside an open transaction for `input.strategy`.
fn resolve_switched_binding_in_tx(
    tx: &Transaction<'_>,
    input: &ApplyProviderSwitchInput<'_>,
    max_ordinal: i64,
) -> Result<SwitchedBindingResolution, RuntimeError> {
    let empty = SwitchedBindingResolution {
        binding: None,
        native_session: None,
        binding_id: None,
    };
    match input.strategy {
        ContextHandoffStrategy::SameIdentityResume => {
            let Some(native) = input.source_native_session else {
                tx.execute(
                    "UPDATE thread_session_bindings SET is_active = 0 WHERE thread_id = ? AND is_active = 1",
                    [input.thread_id],
                )?;
                return Ok(empty);
            };
            let binding = activate_binding_in_tx(
                tx,
                &UpsertSessionBindingInput {
                    thread_id: input.thread_id,
                    instance_id: input.target_instance_id,
                    provider: &input.target_settings.provider,
                    continuation_identity: input.target_continuation_identity,
                    native_session: native,
                    origin: SessionBindingOrigin::Switched,
                    last_seen_turn_ordinal: max_ordinal.max(0) as u32,
                    sync_thread_provider: false,
                },
                input.now_ms,
            )?;
            let native_session = Some(binding.native_session.clone());
            let binding_id = Some(binding.id);
            Ok(SwitchedBindingResolution {
                binding: Some(binding),
                native_session,
                binding_id,
            })
        }
        ContextHandoffStrategy::DeltaSinceLastSeen => {
            let existing: Option<(Uuid, String)> = tx
                .query_row(
                    "SELECT id, native_session
                     FROM thread_session_bindings
                     WHERE thread_id = ? AND instance_id = ?
                     ORDER BY is_active DESC, updated_at DESC, rowid DESC
                     LIMIT 1",
                    params![input.thread_id, input.target_instance_id],
                    |row| Ok((row.get(0)?, row.get(1)?)),
                )
                .optional()?;
            tx.execute(
                "UPDATE thread_session_bindings SET is_active = 0 WHERE thread_id = ? AND is_active = 1",
                [input.thread_id],
            )?;
            let Some((binding_id, native_session)) = existing else {
                return Ok(empty);
            };
            tx.execute(
                "UPDATE thread_session_bindings SET is_active = 1, updated_at = ? WHERE id = ?",
                params![input.now_ms, binding_id],
            )?;
            let binding = tx.query_row(
                "SELECT id, thread_id, instance_id, provider, continuation_identity, native_session,
                        origin, is_active, last_seen_turn_ordinal, created_at, updated_at
                 FROM thread_session_bindings
                 WHERE id = ?",
                [binding_id],
                read_binding,
            )?;
            Ok(SwitchedBindingResolution {
                binding: Some(binding),
                native_session: Some(native_session),
                binding_id: Some(binding_id),
            })
        }
        ContextHandoffStrategy::FullSummary | ContextHandoffStrategy::FreshStart => {
            tx.execute(
                "UPDATE thread_session_bindings SET is_active = 0 WHERE thread_id = ? AND is_active = 1",
                [input.thread_id],
            )?;
            Ok(empty)
        }
    }
}

impl Store {
    /// Activates or inserts one native session binding on `thread_id`, enforcing global
    /// `(instance_id, native_session)` uniqueness and oldest-inactive FIFO eviction at 64 bindings.
    #[cfg(test)]
    pub(crate) fn activate_session_binding(
        &mut self,
        input: &UpsertSessionBindingInput<'_>,
        now_ms: i64,
    ) -> Result<ThreadSessionBinding, RuntimeError> {
        let tx = self.connection.transaction()?;
        let binding = activate_binding_in_tx(&tx, input, now_ms)?;
        tx.commit()?;
        self.record_write_tx();
        Ok(binding)
    }

    /// Reactivates an existing binding for `(thread_id, instance_id)` in place without adding a new row,
    /// returning `None` when the thread has never been bound to `instance_id`.
    #[cfg(test)]
    pub(crate) fn reactivate_instance_binding(
        &mut self,
        thread_id: Uuid,
        instance_id: &str,
        now_ms: i64,
    ) -> Result<Option<ThreadSessionBinding>, RuntimeError> {
        let tx = self.connection.transaction()?;
        let existing: Option<(Uuid, String, String)> = tx
            .query_row(
                "SELECT id, provider, native_session
                 FROM thread_session_bindings
                 WHERE thread_id = ? AND instance_id = ?
                 ORDER BY is_active DESC, updated_at DESC, rowid DESC
                 LIMIT 1",
                params![thread_id, instance_id],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .optional()?;
        let Some((binding_id, provider, native_session)) = existing else {
            return Ok(None);
        };
        tx.execute(
            "UPDATE thread_session_bindings SET is_active = 0 WHERE thread_id = ? AND is_active = 1",
            [thread_id],
        )?;
        tx.execute(
            "UPDATE thread_session_bindings SET is_active = 1, updated_at = ? WHERE id = ?",
            params![now_ms, binding_id],
        )?;
        tx.execute(
            "UPDATE threads
             SET native_session = ?, active_binding_id = ?, instance_id = ?, provider = ?
             WHERE id = ?",
            params![native_session, binding_id, instance_id, provider, thread_id],
        )?;
        let binding = tx.query_row(
            "SELECT id, thread_id, instance_id, provider, continuation_identity, native_session,
                    origin, is_active, last_seen_turn_ordinal, created_at, updated_at
             FROM thread_session_bindings
             WHERE id = ?",
            [binding_id],
            read_binding,
        )?;
        tx.commit()?;
        self.record_write_tx();
        Ok(Some(binding))
    }

    /// Lists all active and historical native session bindings for `thread_id`, active binding first.
    pub(crate) fn list_thread_session_bindings(
        &self,
        thread_id: Uuid,
    ) -> Result<Vec<ThreadSessionBinding>, RuntimeError> {
        let _ = self.thread(thread_id)?;
        let mut stmt = self.connection.prepare(
            "SELECT id, thread_id, instance_id, provider, continuation_identity, native_session,
                    origin, is_active, last_seen_turn_ordinal, created_at, updated_at
             FROM thread_session_bindings
             WHERE thread_id = ?
             ORDER BY is_active DESC, updated_at DESC, created_at DESC, rowid DESC",
        )?;
        Ok(stmt
            .query_map([thread_id], read_binding)?
            .collect::<Result<_, _>>()?)
    }

    /// Looks up the most recent session binding on `thread_id` for `instance_id`, if any.
    pub(crate) fn find_thread_binding_for_instance(
        &self,
        thread_id: Uuid,
        instance_id: &str,
    ) -> Result<Option<ThreadSessionBinding>, RuntimeError> {
        Ok(self
            .connection
            .query_row(
                "SELECT id, thread_id, instance_id, provider, continuation_identity, native_session,
                        origin, is_active, last_seen_turn_ordinal, created_at, updated_at
                 FROM thread_session_bindings
                 WHERE thread_id = ? AND instance_id = ?
                 ORDER BY is_active DESC, updated_at DESC, rowid DESC
                 LIMIT 1",
                params![thread_id, instance_id],
                read_binding,
            )
            .optional()?)
    }

    /// Looks up a specific session binding belonging to `thread_id` by its binding identifier.
    pub(crate) fn find_thread_binding_by_id(
        &self,
        thread_id: Uuid,
        binding_id: Uuid,
    ) -> Result<Option<ThreadSessionBinding>, RuntimeError> {
        Ok(self
            .connection
            .query_row(
                "SELECT id, thread_id, instance_id, provider, continuation_identity, native_session,
                        origin, is_active, last_seen_turn_ordinal, created_at, updated_at
                 FROM thread_session_bindings
                 WHERE thread_id = ? AND id = ?",
                params![thread_id, binding_id],
                read_binding,
            )
            .optional()?)
    }

    /// Performs a dual lookup across both `thread_session_bindings` (active and historical) and `threads`
    /// to determine whether `(instance_id, native_session)` is already owned by any non-deleted thread.
    pub(crate) fn find_native_session_owner(
        &self,
        instance_id: &str,
        native_session: &str,
    ) -> Result<Option<NativeSessionOwnershipMatch>, RuntimeError> {
        let from_bindings: Option<(Uuid, Uuid, i64, Option<i64>)> = self
            .connection
            .query_row(
                "SELECT b.id, b.thread_id, b.is_active, t.archived_at
                 FROM thread_session_bindings b
                 JOIN threads t ON t.id = b.thread_id
                 WHERE b.instance_id = ? AND b.native_session = ?
                 LIMIT 1",
                params![instance_id, native_session],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
            )
            .optional()?;
        if let Some((binding_id, thread_id, is_active, archived_at)) = from_bindings {
            return Ok(Some(NativeSessionOwnershipMatch {
                thread_id,
                archived: archived_at.is_some(),
                binding_id: Some(binding_id),
                is_active: is_active != 0,
            }));
        }

        let from_threads: Option<(Uuid, Option<i64>)> = self
            .connection
            .query_row(
                "SELECT id, archived_at
                 FROM threads
                 WHERE COALESCE(instance_id, provider) = ? AND native_session = ?
                 LIMIT 1",
                params![instance_id, native_session],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()?;
        Ok(
            from_threads.map(|(thread_id, archived_at)| NativeSessionOwnershipMatch {
                thread_id,
                archived: archived_at.is_some(),
                binding_id: None,
                is_active: true,
            }),
        )
    }

    /// Atomically updates a thread's provider instance, model/effort, active session binding,
    /// clears stale context usage, and preserves recency while advancing `seq`.
    pub(crate) fn apply_provider_switch(
        &mut self,
        input: &ApplyProviderSwitchInput<'_>,
    ) -> Result<(Thread, Option<ThreadSessionBinding>), RuntimeError> {
        let tx = self.connection.transaction()?;
        let max_ordinal: i64 = tx.query_row(
            "SELECT COALESCE(MAX(ordinal), 0) FROM turns WHERE thread_id = ?",
            [input.thread_id],
            |row| row.get(0),
        )?;
        // Snapshot the departing binding's high-water turn ordinal before deactivation so a later
        // ping-pong return can compute exact delta turns.
        tx.execute(
            "UPDATE thread_session_bindings
             SET last_seen_turn_ordinal = MAX(last_seen_turn_ordinal, ?),
                 updated_at = ?
             WHERE thread_id = ? AND is_active = 1",
            params![max_ordinal, input.now_ms, input.thread_id],
        )?;

        let sanitized_snapshot = input
            .target_settings
            .driver_config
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

        let SwitchedBindingResolution {
            binding: active_binding,
            native_session: next_native_session,
            binding_id: next_binding_id,
        } = resolve_switched_binding_in_tx(&tx, input, max_ordinal)?;

        let updated = tx.execute(
            "UPDATE threads
             SET provider = ?,
                 executable_path = ?,
                 server_url = ?,
                 instance_id = ?,
                 instance_display_name = ?,
                 instance_accent_color = ?,
                 instance_config_snapshot = ?,
                 model_id = ?,
                 reasoning_effort = ?,
                 native_session = ?,
                 active_binding_id = ?,
                 context_usage_json = NULL,
                 context_usage_pending = 0
             WHERE id = ?",
            params![
                input.target_settings.provider,
                exec_path,
                input.target_settings.server_url,
                input.target_instance_id,
                input.target_display_name,
                input.target_accent_color.map(ProviderAccentColor::as_str),
                sanitized_snapshot,
                input.target_model_id,
                input.target_reasoning_effort,
                next_native_session,
                next_binding_id,
                input.thread_id,
            ],
        )?;
        if updated == 0 {
            return Err(RuntimeError::Core(RuntimeCoreError::ThreadNotFound));
        }
        advance_thread_seq_preserving_recency(&tx, input.thread_id, input.seq)?;
        tx.commit()?;
        self.record_write_tx();
        let thread = self.thread(input.thread_id)?;
        Ok((thread, active_binding))
    }

    /// Persists the latest context usage snapshot and pending flag on `thread_id` and advances `seq` without moving recency.
    pub(crate) fn update_thread_context_usage(
        &mut self,
        thread_id: Uuid,
        usage: Option<&ContextUsage>,
        pending: bool,
        seq: i64,
    ) -> Result<(), RuntimeError> {
        let usage_json = usage
            .map(serde_json::to_string)
            .transpose()
            .map_err(|err| rusqlite::Error::ToSqlConversionFailure(Box::new(err)))?;
        let tx = self.connection.transaction()?;
        let updated = tx.execute(
            "UPDATE threads SET context_usage_json = ?, context_usage_pending = ? WHERE id = ?",
            params![usage_json, pending as i64, thread_id],
        )?;
        if updated == 0 {
            return Err(RuntimeError::Core(RuntimeCoreError::ThreadNotFound));
        }
        advance_thread_seq_preserving_recency(&tx, thread_id, seq)?;
        tx.commit()?;
        self.record_write_tx();
        Ok(())
    }
}
