//! Core thread table CRUD, active listing, sequence lookup, native session binding,
//! and shared SQL thread row projection/decoding.

use std::path::Path;

use rusqlite::{OptionalExtension, Row, params};
use uuid::Uuid;

use crate::{
    RuntimeError,
    model::{
        ContextUsage, PermissionMode, ProviderAccentColor, ProviderDriverConfig, ProviderSettings,
        ResolvedRuntimeContext, Thread,
    },
    session_ops::SessionBindingOrigin,
    support::now_epoch_millis,
    workspace::{CanonicalWorkspace, normalize_identity_key},
};

use super::{
    Store, advance_thread_seq_preserving_recency, session_ops::UpsertSessionBindingInput,
    workspaces::upsert_workspace_in_tx,
};

/// Shared SQL expression computing a thread's display title with first-prompt fallback.
pub(super) const THREAD_TITLE_SQL: &str = "COALESCE(
    t.title,
    (SELECT substr(prompt, 1, 80) FROM turns WHERE thread_id = t.id ORDER BY rowid LIMIT 1)
)";

/// Shared SQL expression mirroring `idx_threads_worktree_path_norm` for indexed worktree reverse lookups.
const WORKTREE_PATH_NORM_SQL: &str = "CASE WHEN t.worktree_path IS NOT NULL
     THEN lower(rtrim(replace(trim(t.worktree_path), '\\', '/'), '/'))
END";

/// Shared SQL projection selecting all `Thread` columns from `threads t`.
pub(super) const THREAD_SELECT: &str = "SELECT t.id, t.workspace_id, t.workspace, t.worktree_path, t.worktree_branch,
     t.provider, t.executable_path, t.native_session, t.active_binding_id,
     (SELECT COUNT(*) FROM thread_session_bindings b WHERE b.thread_id = t.id) AS binding_count,
     t.forked_from_thread_id, t.forked_from_turn_id, t.forked_from_turn_ordinal,
     t.imported_from_native, t.import_source_provider, t.import_history_truncated, t.imported_at, t.context_usage_json, t.context_usage_pending,
     t.server_url, t.instance_id, t.instance_display_name, t.instance_accent_color, t.instance_config_snapshot,
     t.permission_mode, t.model_id, t.reasoning_effort,
     t.title_locked, t.pinned_at, t.archived_at, t.created_at, t.updated_at,
     COALESCE(
         t.title,
         (SELECT substr(prompt, 1, 80) FROM turns WHERE thread_id = t.id ORDER BY rowid LIMIT 1)
     ) AS title
  FROM threads t";

/// Computes the exact SQLite index lookup key matching `idx_threads_worktree_path_norm`.
fn normalize_worktree_sql_key(path: &Path) -> String {
    let raw = path.to_string_lossy();
    let unified = raw.trim().replace('\\', "/");
    let stripped = unified.trim_end_matches('/');
    stripped.to_lowercase()
}

/// Checks whether a stored `worktree_path` matches `target` using platform-aware canonical normalization.
fn matches_worktree_identity(stored: &Path, target: &Path) -> bool {
    let stored_key = normalize_identity_key(&stored.to_string_lossy().replace('\\', "/"));
    let target_key = normalize_identity_key(&target.to_string_lossy().replace('\\', "/"));
    if stored_key == target_key {
        return true;
    }
    if let (Ok(a), Ok(b)) = (dunce::canonicalize(stored), dunce::canonicalize(target)) {
        return normalize_identity_key(&a.to_string_lossy().replace('\\', "/"))
            == normalize_identity_key(&b.to_string_lossy().replace('\\', "/"));
    }
    false
}

impl Store {
    /// Persists a newly created thread, optionally registering its local workspace in the same transaction.
    pub fn insert_thread_with_workspace(
        &mut self,
        canonical_workspace: Option<&CanonicalWorkspace>,
        thread: &mut Thread,
        now_ms: i64,
    ) -> Result<(), RuntimeError> {
        let tx = self.connection.transaction()?;
        if let Some(canonical) = canonical_workspace {
            let stored = upsert_workspace_in_tx(&tx, canonical, now_ms)?;
            thread.workspace_id = Some(stored.id);
        }
        let sanitized_snapshot = thread
            .provider
            .driver_config
            .as_ref()
            .map(|cfg| serde_json::to_string(&cfg.without_secret_refs()))
            .transpose()
            .map_err(|err| rusqlite::Error::ToSqlConversionFailure(Box::new(err)))?;
        let worktree_path_str = thread
            .worktree_path
            .as_deref()
            .map(|path| {
                path.to_str().ok_or(RuntimeError::Core(
                    crate::error::RuntimeCoreError::InvalidPath,
                ))
            })
            .transpose()?;
        let context_usage_json = thread
            .context_usage
            .as_ref()
            .map(serde_json::to_string)
            .transpose()
            .map_err(|err| rusqlite::Error::ToSqlConversionFailure(Box::new(err)))?;
        tx.execute(
            "INSERT INTO threads (
                 id, workspace_id, workspace, worktree_path, worktree_branch,
                 provider, executable_path, server_url, instance_id, instance_display_name,
                 instance_accent_color, instance_config_snapshot, title, title_locked,
                 native_session, active_binding_id, forked_from_thread_id, forked_from_turn_id,
                 forked_from_turn_ordinal, imported_from_native, import_source_provider, import_history_truncated, imported_at, context_usage_json,
                 context_usage_pending, permission_mode, model_id, reasoning_effort, created_at, updated_at
             )
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            params![
                thread.id,
                thread.workspace_id,
                thread
                    .workspace
                    .to_str()
                    .ok_or(RuntimeError::Core(crate::error::RuntimeCoreError::InvalidPath))?,
                worktree_path_str,
                thread.worktree_branch,
                thread.provider.provider,
                thread
                    .provider
                    .executable_path
                    .as_deref()
                    .map(|path| path
                        .to_str()
                        .ok_or(RuntimeError::Core(crate::error::RuntimeCoreError::InvalidPath)))
                    .transpose()?,
                thread.provider.server_url,
                thread.instance_id,
                thread.instance_display_name,
                thread.instance_accent_color.map(ProviderAccentColor::as_str),
                sanitized_snapshot,
                thread.title,
                thread.title_locked as i64,
                thread.native_session,
                thread.active_binding_id,
                thread.forked_from_thread_id,
                thread.forked_from_turn_id,
                thread.forked_from_turn_ordinal.map(i64::from),
                thread.imported_from_native as i64,
                thread.import_source_provider,
                thread.import_history_truncated as i64,
                thread.imported_at,
                context_usage_json,
                thread.context_usage_pending as i64,
                thread.permission_mode.as_str(),
                thread.model_id,
                thread.reasoning_effort,
                now_ms,
                thread.updated_at,
            ],
        )?;
        tx.commit()?;
        self.record_write_tx();
        Ok(())
    }

    /// Finds all threads (active and archived) whose persisted `worktree_path` matches `worktree_path`
    /// via the normalized `idx_threads_worktree_path_norm` index plus platform-aware identity filtering.
    pub fn find_threads_by_worktree_path(
        &self,
        worktree_path: &Path,
    ) -> Result<Vec<Thread>, RuntimeError> {
        let lookup_key = normalize_worktree_sql_key(worktree_path);
        if lookup_key.is_empty() {
            return Ok(Vec::new());
        }
        let sql = format!(
            "{THREAD_SELECT}
             WHERE {WORKTREE_PATH_NORM_SQL} = ?
             ORDER BY t.updated_at DESC, t.rowid DESC"
        );
        let mut stmt = self.connection.prepare(&sql)?;
        let candidates: Vec<Thread> = stmt
            .query_map([lookup_key], read_thread)?
            .collect::<Result<_, _>>()?;
        Ok(candidates
            .into_iter()
            .filter(|thread| {
                thread
                    .worktree_path
                    .as_deref()
                    .is_some_and(|stored| matches_worktree_identity(stored, worktree_path))
            })
            .collect())
    }

    /// Returns whether `workspace_id` owns at least one thread (active or archived) bound to `worktree_path`.
    pub fn has_thread_for_workspace_worktree(
        &self,
        workspace_id: Uuid,
        worktree_path: &Path,
    ) -> Result<bool, RuntimeError> {
        Ok(self
            .find_threads_by_worktree_path(worktree_path)?
            .into_iter()
            .any(|thread| thread.workspace_id == Some(workspace_id)))
    }

    /// Updates a thread's bound execution directory, worktree path, and worktree branch (e.g. on rebuild).
    pub fn update_thread_worktree(
        &mut self,
        thread_id: Uuid,
        execution_root: &Path,
        worktree_path: Option<&Path>,
        worktree_branch: Option<&str>,
        seq: i64,
    ) -> Result<Thread, RuntimeError> {
        let exec_str = execution_root.to_str().ok_or(RuntimeError::Core(
            crate::error::RuntimeCoreError::InvalidPath,
        ))?;
        let wt_str = worktree_path
            .map(|path| {
                path.to_str().ok_or(RuntimeError::Core(
                    crate::error::RuntimeCoreError::InvalidPath,
                ))
            })
            .transpose()?;
        let tx = self.connection.transaction()?;
        let updated = tx.execute(
            "UPDATE threads SET workspace = ?, worktree_path = ?, worktree_branch = ? WHERE id = ?",
            params![exec_str, wt_str, worktree_branch, thread_id],
        )?;
        if updated == 0 {
            return Err(RuntimeError::Core(
                crate::error::RuntimeCoreError::ThreadNotFound,
            ));
        }
        advance_thread_seq_preserving_recency(&tx, thread_id, seq)?;
        tx.commit()?;
        self.record_write_tx();
        self.thread(thread_id)
    }

    /// Refreshes cached `worktree_branch` across all threads bound to `worktree_path`.
    pub fn update_worktree_branch_for_path(
        &mut self,
        worktree_path: &Path,
        branch: Option<&str>,
    ) -> Result<usize, RuntimeError> {
        let matching_ids: Vec<Uuid> = self
            .find_threads_by_worktree_path(worktree_path)?
            .into_iter()
            .map(|thread| thread.id)
            .collect();
        if matching_ids.is_empty() {
            return Ok(0);
        }
        let tx = self.connection.transaction()?;
        let mut updated = 0usize;
        for id in matching_ids {
            updated += tx.execute(
                "UPDATE threads SET worktree_branch = ? WHERE id = ?",
                params![branch, id],
            )?;
        }
        tx.commit()?;
        self.record_write_tx();
        Ok(updated)
    }

    /// Lists all active (non-archived) threads ordered pinned-first (most recently pinned first), then by recency.
    pub fn list_threads(&self) -> Result<Vec<Thread>, RuntimeError> {
        let mut statement = self.connection.prepare(&format!(
            "{THREAD_SELECT}
             WHERE t.archived_at IS NULL
             ORDER BY (t.pinned_at IS NOT NULL) DESC, t.pinned_at DESC, t.updated_at DESC, t.rowid DESC"
        ))?;
        Ok(statement
            .query_map([], read_thread)?
            .collect::<Result<_, _>>()?)
    }

    /// Loads a single persisted thread by identifier.
    pub fn thread(&self, id: Uuid) -> Result<Thread, RuntimeError> {
        let sql = format!("{THREAD_SELECT} WHERE t.id = ?");
        self.connection
            .query_row(&sql, [id], read_thread)
            .optional()?
            .ok_or(RuntimeError::Core(
                crate::error::RuntimeCoreError::ThreadNotFound,
            ))
    }

    /// Reads the persisted monotonic sequence number for a thread.
    pub fn thread_seq(&self, id: Uuid) -> Result<i64, RuntimeError> {
        self.connection
            .query_row("SELECT seq FROM threads WHERE id = ?", [id], |row| {
                row.get(0)
            })
            .optional()?
            .ok_or(RuntimeError::Core(
                crate::error::RuntimeCoreError::ThreadNotFound,
            ))
    }

    /// Binds a provider's native session identifier to a thread, rejecting conflicting rebinds
    /// and syncing the active `thread_session_bindings` row atomically.
    #[allow(dead_code)]
    pub fn bind_session(
        &mut self,
        thread_id: Uuid,
        native_session: &str,
    ) -> Result<(), RuntimeError> {
        self.bind_session_with_identity(thread_id, native_session, None)?;
        Ok(())
    }

    /// Binds a provider's native session identifier with optional continuation identity, marking the
    /// binding origin `Switched` when the thread already carries prior historical bindings.
    pub(crate) fn bind_session_with_identity(
        &mut self,
        thread_id: Uuid,
        native_session: &str,
        continuation_identity: Option<&str>,
    ) -> Result<crate::session_ops::ThreadSessionBinding, RuntimeError> {
        let tx = self.connection.transaction()?;
        let row: Option<(Option<String>, String, String)> = tx
            .query_row(
                "SELECT native_session, COALESCE(instance_id, provider), provider FROM threads WHERE id = ?",
                [thread_id],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .optional()?;
        let Some((current_session, instance_id, provider)) = row else {
            return Err(RuntimeError::Core(
                crate::error::RuntimeCoreError::UnexpectedSession,
            ));
        };
        if let Some(existing) = current_session.as_deref()
            && existing != native_session
        {
            return Err(RuntimeError::Core(
                crate::error::RuntimeCoreError::UnexpectedSession,
            ));
        }
        let prior_bindings: i64 = tx.query_row(
            "SELECT COUNT(*) FROM thread_session_bindings WHERE thread_id = ?",
            [thread_id],
            |row| row.get(0),
        )?;
        let origin = if prior_bindings > 0 {
            SessionBindingOrigin::Switched
        } else {
            SessionBindingOrigin::Created
        };
        let last_ordinal: i64 = tx.query_row(
            "SELECT COALESCE(MAX(ordinal), 0) FROM turns WHERE thread_id = ?",
            [thread_id],
            |row| row.get(0),
        )?;
        let binding = super::session_ops::activate_binding_in_tx(
            &tx,
            &UpsertSessionBindingInput {
                thread_id,
                instance_id: &instance_id,
                provider: &provider,
                continuation_identity,
                native_session,
                origin,
                last_seen_turn_ordinal: last_ordinal.max(0) as u32,
                sync_thread_provider: false,
            },
            now_epoch_millis(),
        )?;
        tx.execute(
            "UPDATE turns SET binding_id = ? WHERE thread_id = ? AND binding_id IS NULL",
            params![binding.id, thread_id],
        )?;
        tx.commit()?;
        self.record_write_tx();
        Ok(binding)
    }
}

/// Maps a `threads` query row into the public `Thread` model.
pub(super) fn read_thread(row: &Row<'_>) -> rusqlite::Result<Thread> {
    let permission_raw: String = row.get("permission_mode")?;
    let permission_mode =
        PermissionMode::parse(&permission_raw).ok_or(rusqlite::types::FromSqlError::InvalidType)?;
    let provider_id: String = row.get("provider")?;
    let instance_id = row
        .get::<_, Option<String>>("instance_id")?
        .filter(|id| !id.trim().is_empty())
        .unwrap_or_else(|| provider_id.clone());
    let instance_accent_color = row
        .get::<_, Option<String>>("instance_accent_color")?
        .as_deref()
        .and_then(ProviderAccentColor::parse);
    let driver_config = row
        .get::<_, Option<String>>("instance_config_snapshot")?
        .and_then(|json| serde_json::from_str::<ProviderDriverConfig>(&json).ok());
    let context_usage = row
        .get::<_, Option<String>>("context_usage_json")?
        .and_then(|json| serde_json::from_str::<ContextUsage>(&json).ok());
    Ok(Thread {
        id: row.get("id")?,
        workspace_id: row.get("workspace_id")?,
        workspace: row.get::<_, String>("workspace")?.into(),
        worktree_path: row
            .get::<_, Option<String>>("worktree_path")?
            .filter(|value| !value.trim().is_empty())
            .map(Into::into),
        worktree_branch: row
            .get::<_, Option<String>>("worktree_branch")?
            .filter(|value| !value.trim().is_empty()),
        execution_root_available: true,
        provider: ProviderSettings {
            provider: provider_id,
            instance_id: Some(instance_id.clone()),
            executable_path: row
                .get::<_, Option<String>>("executable_path")?
                .map(Into::into),
            server_url: row.get("server_url")?,
            driver_config,
            runtime: ResolvedRuntimeContext::default(),
        },
        instance_id,
        instance_display_name: row.get("instance_display_name")?,
        instance_accent_color,
        instance_deleted: false,
        title: row.get("title")?,
        title_locked: row.get::<_, i64>("title_locked")? != 0,
        native_session: row.get("native_session")?,
        active_binding_id: row.get("active_binding_id")?,
        binding_count: row.get::<_, i64>("binding_count")?.max(0) as u32,
        forked_from_thread_id: row.get("forked_from_thread_id")?,
        forked_from_turn_id: row.get("forked_from_turn_id")?,
        forked_from_turn_ordinal: row
            .get::<_, Option<i64>>("forked_from_turn_ordinal")?
            .map(|value| value.max(0) as u32),
        imported_from_native: row.get::<_, i64>("imported_from_native")? != 0,
        import_source_provider: row.get("import_source_provider")?,
        import_history_truncated: row.get::<_, i64>("import_history_truncated")? != 0,
        imported_at: row.get("imported_at")?,
        context_usage,
        context_usage_pending: row.get::<_, i64>("context_usage_pending")? != 0,
        permission_mode,
        model_id: row.get("model_id")?,
        reasoning_effort: row.get("reasoning_effort")?,
        pinned_at: row.get("pinned_at")?,
        archived_at: row.get("archived_at")?,
        created_at: row.get("created_at")?,
        updated_at: row.get("updated_at")?,
    })
}
