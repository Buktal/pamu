//! Core thread table CRUD, active listing, sequence lookup, native session binding,
//! and shared SQL thread row projection/decoding.

use std::path::Path;

use pamu_provider_api::{
    ContextUsage, PermissionMode, ProviderAccentColor, ProviderConfig, ProviderLaunchSpec,
};
use rusqlite::{OptionalExtension, Row, params};
use uuid::Uuid;

use crate::{
    RuntimeError,
    error::SessionOpsError,
    model::Thread,
    storage::{
        Store, advance_thread_seq_preserving_recency, session_ops::find_owner_in_tx,
        workspaces::upsert_workspace_in_tx,
    },
    workspace::{CanonicalWorkspace, normalize_identity_key},
};

/// Single-source SQL expression computing a thread's display title with first-prompt fallback.
macro_rules! thread_title_sql {
    () => {
        "COALESCE(\n    t.title,\n    (SELECT CASE WHEN ltrim(prompt) LIKE '```pamu-quote%' THEN NULL ELSE substr(prompt, 1, 80) END FROM turns WHERE thread_id = t.id ORDER BY ordinal ASC, id ASC LIMIT 1)\n)"
    };
}

/// Shared SQL expression computing a thread's display title with first-prompt fallback.
pub(crate) const THREAD_TITLE_SQL: &str = thread_title_sql!();

/// Shared SQL projection selecting all `Thread` columns from `threads t`.
pub(crate) const THREAD_SELECT: &str = concat!(
    "SELECT t.id, t.workspace_id, t.workspace, t.worktree_path, t.worktree_branch,\n",
    "     t.provider, t.executable_path, t.native_session,\n",
    "     t.forked_from_thread_id, t.forked_from_turn_id, t.forked_from_turn_ordinal, t.side_chat_parent_thread_id,\n",
    "     t.import_source_provider, t.import_history_truncated, t.imported_at,\n",
    "     t.context_used_tokens, t.context_max_tokens, t.context_usage_pending,\n",
    "     t.server_url, t.instance_id, t.instance_display_name, t.instance_accent_color, t.instance_config_snapshot,\n",
    "     t.permission_mode, t.model_id, t.reasoning_effort,\n",
    "     t.title_locked, t.pinned_at, t.archived_at, t.created_at, t.updated_at,\n",
    "     ",
    thread_title_sql!(),
    " AS title\n  FROM threads t"
);

/// Pre-normalized raw and canonical identity keys for one target worktree path.
struct WorktreeLookupKeys {
    raw_key: String,
    canonical_key: Option<String>,
}

impl WorktreeLookupKeys {
    /// Builds raw and optional canonicalized identity keys for `target` once per lookup.
    fn from_path(target: &Path) -> Option<Self> {
        let raw_trimmed = target.to_string_lossy();
        let trimmed = raw_trimmed.trim();
        if trimmed.is_empty() {
            return None;
        }
        let raw_key = normalize_identity_key(&trimmed.replace('\\', "/"));
        let canonical_key = dunce::canonicalize(target)
            .ok()
            .map(|canon| normalize_identity_key(&canon.to_string_lossy().replace('\\', "/")));
        Some(Self {
            raw_key,
            canonical_key,
        })
    }

    /// Checks whether a stored `worktree_path` resolves to the same physical directory as this target.
    fn matches(&self, stored: &Path) -> bool {
        let stored_raw = normalize_identity_key(&stored.to_string_lossy().replace('\\', "/"));
        if stored_raw == self.raw_key {
            return true;
        }
        let Some(target_canon) = self.canonical_key.as_deref() else {
            return false;
        };
        if stored_raw == target_canon {
            return true;
        }
        dunce::canonicalize(stored).ok().is_some_and(|canon| {
            normalize_identity_key(&canon.to_string_lossy().replace('\\', "/")) == target_canon
        })
    }
}

impl Store {
    /// Persists a newly created thread, optionally registering its local workspace in the same transaction.
    pub fn insert_thread_with_workspace(
        &mut self,
        canonical_workspace: Option<&CanonicalWorkspace>,
        thread: &mut Thread,
        now_ms: i64,
    ) -> Result<(), RuntimeError> {
        let tx = self.write_tx()?;
        if let Some(canonical) = canonical_workspace {
            let stored = upsert_workspace_in_tx(&tx, canonical, now_ms)?;
            thread.workspace_id = Some(stored.id);
        }
        let sanitized_snapshot = thread
            .provider
            .provider_config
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
        let context_used_tokens = thread
            .context_usage
            .as_ref()
            .map(|usage| usage.used_tokens.min(i64::MAX as u64) as i64);
        let context_max_tokens = thread
            .context_usage
            .as_ref()
            .and_then(|usage| usage.max_tokens)
            .map(|max| max.min(i64::MAX as u64) as i64);
        tx.prepare_cached(
            "INSERT INTO threads (
                 id, workspace_id, workspace, worktree_path, worktree_branch,
                 provider, executable_path, server_url, instance_id, instance_display_name,
                 instance_accent_color, instance_config_snapshot, title, title_locked,
                 native_session, forked_from_thread_id, forked_from_turn_id,
                 forked_from_turn_ordinal, side_chat_parent_thread_id, import_source_provider, import_history_truncated, imported_at,
                 context_used_tokens, context_max_tokens, context_usage_pending,
                 permission_mode, model_id, reasoning_effort, created_at, updated_at
             )
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        )?
        .execute(params![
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
            thread.forked_from_thread_id,
            thread.forked_from_turn_id,
            thread.forked_from_turn_ordinal.map(i64::from),
            thread.side_chat_parent_thread_id,
            thread.import_source_provider,
            thread.import_history_truncated as i64,
            thread.imported_at,
            context_used_tokens,
            context_max_tokens,
            thread.context_usage_pending as i64,
            thread.permission_mode.as_str(),
            thread.model_id,
            thread.reasoning_effort,
            now_ms,
            thread.updated_at,
        ])?;
        tx.commit()?;
        Ok(())
    }

    /// Finds all threads (active and archived) whose persisted `worktree_path` matches `worktree_path`
    /// using canonical identity resolution across symlinks, `/private/var`, and short-path aliases.
    pub fn find_threads_by_worktree_path(
        &self,
        worktree_path: &Path,
    ) -> Result<Vec<Thread>, RuntimeError> {
        let Some(keys) = WorktreeLookupKeys::from_path(worktree_path) else {
            return Ok(Vec::new());
        };
        let sql = format!(
            "{THREAD_SELECT}
             WHERE t.worktree_path IS NOT NULL AND trim(t.worktree_path) != ''
             ORDER BY t.updated_at DESC, t.rowid DESC"
        );
        let mut stmt = self.connection.prepare_cached(&sql)?;
        let candidates: Vec<Thread> = stmt.query_map([], read_thread)?.collect::<Result<_, _>>()?;
        Ok(candidates
            .into_iter()
            .filter(|thread| {
                thread
                    .worktree_path
                    .as_deref()
                    .is_some_and(|stored| keys.matches(stored))
            })
            .collect())
    }

    /// Returns whether `workspace_id` owns at least one thread (active or archived) bound to `worktree_path`.
    pub fn has_thread_for_workspace_worktree(
        &self,
        workspace_id: Uuid,
        worktree_path: &Path,
    ) -> Result<bool, RuntimeError> {
        let Some(keys) = WorktreeLookupKeys::from_path(worktree_path) else {
            return Ok(false);
        };
        let mut stmt = self.connection.prepare_cached(
            "SELECT worktree_path
             FROM threads
             WHERE workspace_id = ? AND worktree_path IS NOT NULL AND trim(worktree_path) != ''",
        )?;
        let paths = stmt
            .query_map([workspace_id], |row| row.get::<_, String>(0))?
            .collect::<Result<Vec<_>, _>>()?;
        Ok(paths
            .into_iter()
            .any(|stored| keys.matches(Path::new(&stored))))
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
        let tx = self.write_tx()?;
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
        let tx = self.write_tx()?;
        let mut updated = 0usize;
        for id in matching_ids {
            updated += tx.execute(
                "UPDATE threads SET worktree_branch = ? WHERE id = ?",
                params![branch, id],
            )?;
        }
        tx.commit()?;
        Ok(updated)
    }

    /// Lists all active primary (non-archived, non-side-chat) threads ordered pinned-first, then by recency.
    pub fn list_threads(&self) -> Result<Vec<Thread>, RuntimeError> {
        let mut statement = self.connection.prepare_cached(&format!(
            "{THREAD_SELECT}
             WHERE t.archived_at IS NULL AND t.side_chat_parent_thread_id IS NULL
             ORDER BY (t.pinned_at IS NOT NULL) DESC, t.pinned_at DESC, t.updated_at DESC, t.id DESC"
        ))?;
        Ok(statement
            .query_map([], read_thread)?
            .collect::<Result<_, _>>()?)
    }

    /// Lists all active read-only side-chat threads anchored to `parent_thread_id`, newest first.
    pub fn list_side_chats(&self, parent_thread_id: Uuid) -> Result<Vec<Thread>, RuntimeError> {
        let mut statement = self.connection.prepare_cached(&format!(
            "{THREAD_SELECT}
             WHERE t.side_chat_parent_thread_id = ? AND t.archived_at IS NULL
             ORDER BY t.updated_at DESC, t.id DESC"
        ))?;
        Ok(statement
            .query_map([parent_thread_id], read_thread)?
            .collect::<Result<_, _>>()?)
    }

    /// Returns all persisted side-chat thread IDs owned by `parent_thread_id` for cascade cleanup.
    pub fn list_side_chat_thread_ids(
        &self,
        parent_thread_id: Uuid,
    ) -> Result<Vec<Uuid>, RuntimeError> {
        let mut statement = self
            .connection
            .prepare_cached("SELECT id FROM threads WHERE side_chat_parent_thread_id = ?")?;
        Ok(statement
            .query_map([parent_thread_id], |row| row.get(0))?
            .collect::<Result<_, _>>()?)
    }

    /// Loads a single persisted thread by identifier.
    pub fn thread(&self, id: Uuid) -> Result<Thread, RuntimeError> {
        let sql = format!("{THREAD_SELECT} WHERE t.id = ?");
        let mut stmt = self.connection.prepare_cached(&sql)?;
        stmt.query_row([id], read_thread)
            .optional()?
            .ok_or(RuntimeError::Core(
                crate::error::RuntimeCoreError::ThreadNotFound,
            ))
    }

    /// Reads the persisted monotonic sequence number for a thread.
    pub fn thread_seq(&self, id: Uuid) -> Result<i64, RuntimeError> {
        let mut stmt = self
            .connection
            .prepare_cached("SELECT seq FROM threads WHERE id = ?")?;
        stmt.query_row([id], |row| row.get(0))
            .optional()?
            .ok_or(RuntimeError::Core(
                crate::error::RuntimeCoreError::ThreadNotFound,
            ))
    }

    /// Binds a provider's native session identifier to a thread, rejecting conflicting rebinds
    /// or sessions already claimed by another thread.
    pub(crate) fn bind_session(
        &mut self,
        thread_id: Uuid,
        native_session: &str,
    ) -> Result<(), RuntimeError> {
        if native_session.trim().is_empty() {
            return Err(RuntimeError::Core(
                crate::error::RuntimeCoreError::UnexpectedSession,
            ));
        }
        let tx = self.write_tx()?;
        let row: Option<(Option<String>, String)> = tx
            .query_row(
                "SELECT native_session, instance_id FROM threads WHERE id = ?",
                [thread_id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()?;
        let Some((current_session, instance_id)) = row else {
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
        if let Some(owner) = find_owner_in_tx(&tx, &instance_id, native_session)?
            && owner.thread_id != thread_id
        {
            return Err(RuntimeError::SessionOps(
                SessionOpsError::NativeSessionAlreadyBound {
                    thread_id: owner.thread_id,
                },
            ));
        }
        tx.execute(
            "UPDATE threads SET native_session = ? WHERE id = ?",
            params![native_session, thread_id],
        )?;
        tx.commit()?;
        Ok(())
    }

    /// Clears `native_session` and context-usage counters on an idle thread so a `fresh_session`
    /// scheduled run starts with a clean provider session while keeping the same thread container.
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
             SET provider = ?2,
                 executable_path = ?3,
                 server_url = ?4,
                 instance_id = ?5,
                 instance_display_name = ?6,
                 instance_accent_color = ?7,
                 instance_config_snapshot = ?8,
                 native_session = NULL,
                 context_used_tokens = NULL,
                 context_max_tokens = NULL,
                 context_usage_pending = 0,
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
                model_id,
                reasoning_effort,
            ],
        )?;
        if updated == 0 {
            return Err(RuntimeError::Core(
                crate::error::RuntimeCoreError::ThreadNotFound,
            ));
        }
        advance_thread_seq_preserving_recency(&tx, thread_id, seq)?;
        tx.commit()?;
        self.thread(thread_id)
    }
}

/// Maps a `threads` query row into the public `Thread` model.
pub(crate) fn read_thread(row: &Row<'_>) -> rusqlite::Result<Thread> {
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
    let provider_config = row
        .get::<_, Option<String>>("instance_config_snapshot")?
        .and_then(|json| serde_json::from_str::<ProviderConfig>(&json).ok());
    let imported_at: Option<i64> = row.get("imported_at")?;
    let context_used_tokens: Option<i64> = row.get("context_used_tokens")?;
    let context_max_tokens: Option<i64> = row.get("context_max_tokens")?;
    let context_usage = context_used_tokens.map(|used| ContextUsage {
        used_tokens: used.max(0) as u64,
        max_tokens: context_max_tokens.map(|max| max.max(0) as u64),
    });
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
        provider: ProviderLaunchSpec {
            provider: provider_id,
            instance_id: Some(instance_id.clone()),
            executable_path: row
                .get::<_, Option<String>>("executable_path")?
                .map(Into::into),
            server_url: row.get("server_url")?,
            provider_config,
        },
        instance_id,
        instance_display_name: row.get("instance_display_name")?,
        instance_accent_color,
        instance_deleted: false,
        title: row.get("title")?,
        title_locked: row.get::<_, i64>("title_locked")? != 0,
        native_session: row.get("native_session")?,
        forked_from_thread_id: row.get("forked_from_thread_id")?,
        forked_from_turn_id: row.get("forked_from_turn_id")?,
        forked_from_turn_ordinal: row
            .get::<_, Option<i64>>("forked_from_turn_ordinal")?
            .map(|value| value.max(0) as u32),
        side_chat_parent_thread_id: row.get("side_chat_parent_thread_id")?,
        import_source_provider: row.get("import_source_provider")?,
        import_history_truncated: row.get::<_, i64>("import_history_truncated")? != 0,
        imported_at,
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
