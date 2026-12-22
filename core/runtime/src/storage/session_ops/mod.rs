//! SQLite persistence primitives for native session operations:
//! single active `(instance_id, native_session)` ownership checks, cross-provider context
//! handoffs (`thread_context_handoffs`), provider switching, and thread-level context usage.

mod fork;
pub(in crate::storage) mod handoffs;
mod import;
mod schema;

use rusqlite::{OptionalExtension, Transaction, params};
use uuid::Uuid;

use crate::{
    RuntimeError,
    error::RuntimeCoreError,
    model::{ContextUsage, ProviderAccentColor, ProviderLaunchSpec, Thread},
    session_ops::{ContextHandoffStrategy, ThreadContextHandoffRecord},
    storage::{Store, advance_thread_seq_preserving_recency},
};

pub(crate) use self::fork::PersistForkedThreadInput;
pub(crate) use self::handoffs::NewContextHandoffInput;
pub(crate) use self::import::{PersistImportedThreadInput, PersistImportedThreadOutcome};
pub(crate) use self::schema::reconcile_interrupted_subagents;

/// Ownership match returned by querying `(instance_id, native_session)` across persisted threads.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct NativeSessionOwnershipMatch {
    pub thread_id: Uuid,
    pub archived: bool,
}

/// Atomic provider switch persistence payload applied inside one SQLite transaction.
pub(crate) struct ApplyProviderSwitchInput<'a> {
    pub thread_id: Uuid,
    pub target_instance_id: &'a str,
    pub target_display_name: &'a str,
    pub target_accent_color: Option<ProviderAccentColor>,
    pub target_settings: &'a ProviderLaunchSpec,
    pub target_model_id: Option<&'a str>,
    pub target_reasoning_effort: Option<&'a str>,
    pub strategy: ContextHandoffStrategy,
    pub source_native_session: Option<&'a str>,
    pub seq: i64,
}

/// Checks global ownership of `(instance_id, native_session)` via `idx_threads_active_native_session`.
fn find_owner_on_conn(
    conn: &rusqlite::Connection,
    instance_id: &str,
    native_session: &str,
) -> Result<Option<NativeSessionOwnershipMatch>, rusqlite::Error> {
    if native_session.is_empty() {
        return Ok(None);
    }
    let from_threads: Option<(Uuid, Option<i64>)> = conn
        .prepare_cached(
            "SELECT id, archived_at
             FROM threads
             WHERE instance_id = ? AND native_session = ? AND native_session != ''
             LIMIT 1",
        )?
        .query_row(params![instance_id, native_session], |row| {
            Ok((row.get(0)?, row.get(1)?))
        })
        .optional()?;
    Ok(
        from_threads.map(|(thread_id, archived_at)| NativeSessionOwnershipMatch {
            thread_id,
            archived: archived_at.is_some(),
        }),
    )
}

/// Checks global ownership of `(instance_id, native_session)` inside an open transaction.
pub(crate) fn find_owner_in_tx(
    tx: &Transaction<'_>,
    instance_id: &str,
    native_session: &str,
) -> Result<Option<NativeSessionOwnershipMatch>, rusqlite::Error> {
    find_owner_on_conn(tx, instance_id, native_session)
}

impl Store {
    /// Checks whether `(instance_id, native_session)` is currently bound to any thread.
    pub(crate) fn find_native_session_owner(
        &self,
        instance_id: &str,
        native_session: &str,
    ) -> Result<Option<NativeSessionOwnershipMatch>, RuntimeError> {
        Ok(find_owner_on_conn(
            &self.connection,
            instance_id,
            native_session,
        )?)
    }

    /// Atomically updates thread provider binding, supersedes pending handoffs, and records the new handoff.
    pub(crate) fn apply_provider_switch(
        &mut self,
        input: &ApplyProviderSwitchInput<'_>,
        handoff: &NewContextHandoffInput<'_>,
    ) -> Result<(Thread, ThreadContextHandoffRecord), RuntimeError> {
        let tx = self.write_tx()?;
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

        let next_native_session = match input.strategy {
            ContextHandoffStrategy::SameIdentityResume => input.source_native_session,
            ContextHandoffStrategy::FullSummary | ContextHandoffStrategy::FreshStart => None,
        };
        if let Some(session) = next_native_session
            && let Some(owner) = find_owner_in_tx(&tx, input.target_instance_id, session)?
            && owner.thread_id != input.thread_id
        {
            return Err(RuntimeError::SessionOps(
                crate::error::SessionOpsError::NativeSessionAlreadyBound {
                    thread_id: owner.thread_id,
                },
            ));
        }

        let updated = tx
            .prepare_cached(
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
                     context_used_tokens = NULL,
                     context_max_tokens = NULL,
                     context_usage_pending = 0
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
                next_native_session,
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
                "UPDATE threads SET context_used_tokens = ?, context_max_tokens = ?, context_usage_pending = ? WHERE id = ?",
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
