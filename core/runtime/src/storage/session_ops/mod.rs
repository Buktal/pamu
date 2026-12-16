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
    model::{ContextUsage, ProviderAccentColor, ProviderSettings, Thread},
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
    pub target_settings: &'a ProviderSettings,
    pub target_model_id: Option<&'a str>,
    pub target_reasoning_effort: Option<&'a str>,
    pub strategy: ContextHandoffStrategy,
    pub source_native_session: Option<&'a str>,
    pub seq: i64,
}

/// Checks global ownership of `(instance_id, native_session)` inside an open transaction.
pub(crate) fn find_owner_in_tx(
    tx: &Transaction<'_>,
    instance_id: &str,
    native_session: &str,
) -> Result<Option<NativeSessionOwnershipMatch>, rusqlite::Error> {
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
        }),
    )
}

impl Store {
    /// Checks whether `(instance_id, native_session)` is currently bound to any thread.
    pub(crate) fn find_native_session_owner(
        &self,
        instance_id: &str,
        native_session: &str,
    ) -> Result<Option<NativeSessionOwnershipMatch>, RuntimeError> {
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
            }),
        )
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
        self.record_write_tx();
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
        self.record_write_tx();
        Ok(())
    }
}
