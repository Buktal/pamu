//! Core thread table CRUD, active listing, sequence lookup, native session binding,
//! worktree identity normalization, and shared SQL thread row projection/decoding.

use std::path::Path;

use pamu_provider_api::{
    ContextUsage, PermissionMode, ProviderAccentColor, ProviderConfig, ProviderLaunchSpec,
};
use rusqlite::{OptionalExtension, Row, params};
use uuid::Uuid;

use crate::{
    RuntimeError,
    model::{MAX_MCP_CALLER_LABEL_CHARS, Thread, ThreadOrigin},
    storage::{Store, advance_thread_seq_preserving_recency, workspaces::upsert_workspace_in_tx},
    workspace::{CanonicalWorkspace, normalize_identity_key},
};

use super::lifecycle::MAX_THREAD_TITLE_CHARS;

/// Compact thread projection for workspace-scoped managed worktree listing.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct WorkspaceWorktreeThreadRow {
    pub id: Uuid,
    pub worktree_identity_key: String,
    pub title: Option<String>,
    pub archived_at: Option<i64>,
    pub updated_at: i64,
}

/// Shared SQL projection selecting all `Thread` columns from `threads t`.
pub(crate) const THREAD_SELECT: &str = "\
SELECT t.id, t.workspace_id, t.execution_root_path, t.worktree_path, t.worktree_branch,
       t.provider_id, t.executable_path, t.native_session_id,
       t.forked_from_thread_id, t.forked_from_turn_id, t.forked_from_turn_ordinal, t.side_chat_parent_thread_id,
       t.origin, t.mcp_caller_label, t.mcp_parent_thread_id,
       t.import_source_provider_id, t.is_import_history_truncated, t.imported_at,
       t.context_used_tokens, t.context_max_tokens, t.is_context_usage_pending,
       t.server_url, t.instance_id, t.instance_display_name, t.instance_accent_color, t.instance_config_json,
       t.permission_mode, t.model_id, t.reasoning_effort,
       t.title, t.is_title_locked, t.pinned_at, t.archived_at, t.created_at, t.updated_at
  FROM threads t";

/// Compact SQL projection for Archive Management list pages, skipping `instance_config_json` and unused columns.
pub(crate) const ARCHIVED_THREAD_SELECT: &str = "\
SELECT t.id, t.workspace_id, t.execution_root_path, t.worktree_path, t.worktree_branch,
       t.origin, t.mcp_caller_label, t.mcp_parent_thread_id,
       t.provider_id, t.server_url, t.instance_id,
       t.title, t.archived_at, t.created_at, t.updated_at
  FROM threads t";

/// Trims `raw` and drops whitespace-only values so `NULL` / non-empty `CHECK` constraints hold.
pub(in crate::storage) fn trim_non_empty(raw: Option<&str>) -> Option<&str> {
    raw.map(str::trim).filter(|s| !s.is_empty())
}

/// Collapses runs of whitespace in `raw` and truncates to at most `max_chars` Unicode scalar values.
pub(in crate::storage) fn collapse_and_truncate_title(raw: &str, max_chars: usize) -> String {
    let collapsed = raw.split_whitespace().collect::<Vec<_>>().join(" ");
    collapsed.chars().take(max_chars).collect()
}

/// Derives the normalized canonical worktree identity key persisted in `threads.worktree_identity_key`.
pub(crate) fn compute_worktree_identity_key(worktree_path: Option<&Path>) -> Option<String> {
    let raw = worktree_path?;
    let trimmed = trim_non_empty(Some(&raw.to_string_lossy()))?.to_string();
    let resolved =
        dunce::canonicalize(&trimmed).unwrap_or_else(|_| Path::new(&trimmed).to_path_buf());
    Some(normalize_identity_key(&resolved.to_string_lossy()))
}

/// Computes raw and canonicalized identity keys for indexed `worktree_identity_key` lookups.
fn worktree_lookup_keys(target: &Path) -> Option<(String, String)> {
    let raw_str = target.to_string_lossy();
    let trimmed = trim_non_empty(Some(&raw_str))?;
    let raw_key = normalize_identity_key(trimmed);
    let canonical_key = dunce::canonicalize(trimmed)
        .ok()
        .map(|canon| normalize_identity_key(&canon.to_string_lossy()))
        .unwrap_or_else(|| raw_key.clone());
    Some((raw_key, canonical_key))
}

/// Normalizes an optional persisted thread title (collapsing whitespace, clamping length, dropping empty).
pub(in crate::storage) fn normalize_stored_title(raw: Option<&str>) -> Option<String> {
    let collapsed = collapse_and_truncate_title(raw?, MAX_THREAD_TITLE_CHARS);
    if collapsed.is_empty() {
        return None;
    }
    Some(collapsed)
}

/// Normalized column payloads prepared prior to inserting a row into `threads`.
struct PreparedThreadInsertFields {
    workspace_str: String,
    worktree_path_str: Option<String>,
    worktree_identity_key: Option<String>,
    executable_path_str: Option<String>,
    sanitized_snapshot: Option<String>,
    normalized_title: Option<String>,
    native_session_id: Option<String>,
    normalized_mcp_caller_label: Option<String>,
    context_used_tokens: Option<i64>,
    context_max_tokens: Option<i64>,
}

/// Validates path UTF-8 encoding and normalizes optional fields before inserting `thread`.
fn prepare_thread_insert_fields(
    thread: &mut Thread,
) -> Result<PreparedThreadInsertFields, RuntimeError> {
    let invalid_path = || RuntimeError::Core(crate::error::RuntimeCoreError::InvalidPath);
    let workspace_str = thread
        .workspace
        .to_str()
        .ok_or_else(invalid_path)?
        .to_string();
    let worktree_path_str = thread
        .worktree_path
        .as_deref()
        .map(|path| path.to_str().ok_or_else(invalid_path))
        .transpose()?
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let worktree_identity_key =
        compute_worktree_identity_key(worktree_path_str.as_deref().map(Path::new));
    let executable_path_str = thread
        .provider
        .executable_path
        .as_deref()
        .map(|path| path.to_str().ok_or_else(invalid_path))
        .transpose()?
        .map(str::to_string);
    let sanitized_snapshot = thread
        .provider
        .provider_config
        .as_ref()
        .map(|cfg| serde_json::to_string(&cfg.without_secret_refs()))
        .transpose()
        .map_err(|err| rusqlite::Error::ToSqlConversionFailure(Box::new(err)))?;
    let normalized_title = normalize_stored_title(thread.title.as_deref());
    thread.title = normalized_title.clone();
    let normalized_mcp_caller_label = thread
        .mcp_caller_label
        .as_deref()
        .map(|raw| collapse_and_truncate_title(raw, MAX_MCP_CALLER_LABEL_CHARS))
        .filter(|s| !s.is_empty());
    thread.mcp_caller_label = normalized_mcp_caller_label.clone();
    let native_session_id = trim_non_empty(thread.native_session_id.as_deref()).map(str::to_string);
    let context_used_tokens = thread
        .context_usage
        .as_ref()
        .map(|usage| usage.used_tokens.min(i64::MAX as u64) as i64);
    let context_max_tokens = thread
        .context_usage
        .as_ref()
        .and_then(|usage| usage.max_tokens)
        .map(|max| max.min(i64::MAX as u64) as i64);
    Ok(PreparedThreadInsertFields {
        workspace_str,
        worktree_path_str,
        worktree_identity_key,
        executable_path_str,
        sanitized_snapshot,
        normalized_title,
        native_session_id,
        normalized_mcp_caller_label,
        context_used_tokens,
        context_max_tokens,
    })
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
        let fields = prepare_thread_insert_fields(thread)?;
        tx.prepare_cached(
            "INSERT INTO threads (
                 id, workspace_id, execution_root_path, worktree_path, worktree_identity_key, worktree_branch,
                 provider_id, executable_path, server_url, instance_id, instance_display_name,
                 instance_accent_color, instance_config_json, title, is_title_locked,
                 native_session_id, forked_from_thread_id, forked_from_turn_id,
                 forked_from_turn_ordinal, side_chat_parent_thread_id,
                 origin, mcp_caller_label, mcp_parent_thread_id,
                 import_source_provider_id, is_import_history_truncated, imported_at,
                 context_used_tokens, context_max_tokens, is_context_usage_pending,
                 permission_mode, model_id, reasoning_effort, created_at, updated_at
             )
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        )?
        .execute(params![
            thread.id,
            thread.workspace_id,
            fields.workspace_str,
            fields.worktree_path_str,
            fields.worktree_identity_key,
            trim_non_empty(thread.worktree_branch.as_deref()),
            thread.provider.provider,
            fields.executable_path_str,
            thread.provider.server_url,
            thread.instance_id,
            thread.instance_display_name,
            thread.instance_accent_color.map(ProviderAccentColor::as_str),
            fields.sanitized_snapshot,
            fields.normalized_title,
            i64::from(thread.is_title_locked),
            fields.native_session_id,
            thread.forked_from_thread_id,
            thread.forked_from_turn_id,
            thread.forked_from_turn_ordinal.map(i64::from),
            thread.side_chat_parent_thread_id,
            thread.origin.as_str(),
            fields.normalized_mcp_caller_label,
            thread.mcp_parent_thread_id,
            trim_non_empty(thread.import_source_provider_id.as_deref()),
            i64::from(thread.is_import_history_truncated),
            thread.imported_at,
            fields.context_used_tokens,
            fields.context_max_tokens,
            i64::from(thread.is_context_usage_pending),
            thread.permission_mode.as_str(),
            trim_non_empty(thread.model_id.as_deref()),
            trim_non_empty(thread.reasoning_effort.as_deref()),
            now_ms,
            thread.updated_at,
        ])?;
        crate::storage::search::upsert_title_index(
            &tx,
            thread.id,
            fields.normalized_title.as_deref(),
        )?;
        tx.commit()?;
        Ok(())
    }

    /// Lists compact thread metadata for all active and archived threads bound to any worktree
    /// in `workspace_id`, ordered by `updated_at DESC, id DESC` via `idx_threads_workspace_updated`.
    pub fn list_worktree_threads_for_workspace(
        &self,
        workspace_id: Uuid,
    ) -> Result<Vec<WorkspaceWorktreeThreadRow>, RuntimeError> {
        let mut stmt = self.connection.prepare_cached(
            "SELECT id, worktree_identity_key, title, archived_at, updated_at
               FROM threads
              WHERE workspace_id = ?1 AND worktree_identity_key IS NOT NULL
              ORDER BY updated_at DESC, id DESC",
        )?;
        Ok(stmt
            .query_map(params![workspace_id], |row| {
                Ok(WorkspaceWorktreeThreadRow {
                    id: row.get(0)?,
                    worktree_identity_key: row.get(1)?,
                    title: row.get(2)?,
                    archived_at: row.get(3)?,
                    updated_at: row.get(4)?,
                })
            })?
            .collect::<Result<_, _>>()?)
    }

    /// Finds all threads (active and archived) whose indexed `worktree_identity_key` matches `worktree_path`.
    pub fn find_threads_by_worktree_path(
        &self,
        worktree_path: &Path,
    ) -> Result<Vec<Thread>, RuntimeError> {
        let Some((raw_key, canonical_key)) = worktree_lookup_keys(worktree_path) else {
            return Ok(Vec::new());
        };
        let sql = format!(
            "{THREAD_SELECT}
             WHERE t.worktree_identity_key IS NOT NULL AND t.worktree_identity_key IN (?1, ?2)
             ORDER BY t.updated_at DESC, t.id DESC"
        );
        let mut stmt = self.connection.prepare_cached(&sql)?;
        Ok(stmt
            .query_map(params![raw_key, canonical_key], read_thread)?
            .collect::<Result<_, _>>()?)
    }

    /// Returns whether `workspace_id` owns at least one thread (active or archived) bound to `worktree_path`.
    pub fn has_thread_for_workspace_worktree(
        &self,
        workspace_id: Uuid,
        worktree_path: &Path,
    ) -> Result<bool, RuntimeError> {
        let Some((raw_key, canonical_key)) = worktree_lookup_keys(worktree_path) else {
            return Ok(false);
        };
        let found: bool = self
            .connection
            .prepare_cached(
                "SELECT EXISTS(
                     SELECT 1 FROM threads
                     WHERE workspace_id = ?1 AND worktree_identity_key IS NOT NULL AND worktree_identity_key IN (?2, ?3)
                 )",
            )?
            .query_row(params![workspace_id, raw_key, canonical_key], |row| {
                row.get(0)
            })?;
        Ok(found)
    }

    /// Updates a thread's bound execution directory, worktree path, identity key, and branch.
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
            .transpose()?
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let wt_key = compute_worktree_identity_key(wt_str.map(Path::new));
        let branch = worktree_branch.map(str::trim).filter(|s| !s.is_empty());
        let tx = self.write_tx()?;
        let updated = tx.execute(
            "UPDATE threads
             SET execution_root_path = ?1, worktree_path = ?2, worktree_identity_key = ?3, worktree_branch = ?4
             WHERE id = ?5",
            params![exec_str, wt_str, wt_key, branch, thread_id],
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
        let Some((raw_key, canonical_key)) = worktree_lookup_keys(worktree_path) else {
            return Ok(0);
        };
        let branch = branch.map(str::trim).filter(|s| !s.is_empty());
        let tx = self.write_tx()?;
        let updated = tx.execute(
            "UPDATE threads SET worktree_branch = ?1 WHERE worktree_identity_key IN (?2, ?3)",
            params![branch, raw_key, canonical_key],
        )?;
        tx.commit()?;
        Ok(updated)
    }

    /// Lists all active primary (non-archived, non-side-chat) threads ordered pinned-first, then by recency.
    pub fn list_threads(&self) -> Result<Vec<Thread>, RuntimeError> {
        let mut statement = self.connection.prepare_cached(&format!(
            "{THREAD_SELECT}
             WHERE t.archived_at IS NULL AND t.side_chat_parent_thread_id IS NULL
             ORDER BY t.pinned_at DESC, t.updated_at DESC, t.id DESC"
        ))?;
        let mut threads: Vec<Thread> = statement
            .query_map([], read_thread)?
            .collect::<Result<_, _>>()?;
        let ids: Vec<Uuid> = threads.iter().map(|t| t.id).collect();
        let mut tags_by_thread = self.load_tags_for_threads(&ids)?;
        for thread in &mut threads {
            if let Some(tags) = tags_by_thread.remove(&thread.id) {
                thread.tags = tags;
            }
        }
        Ok(threads)
    }

    /// Lists all active read-only side-chat threads anchored to `parent_thread_id`, newest first.
    pub fn list_side_chats(&self, parent_thread_id: Uuid) -> Result<Vec<Thread>, RuntimeError> {
        let mut statement = self.connection.prepare_cached(&format!(
            "{THREAD_SELECT}
             WHERE t.side_chat_parent_thread_id = ? AND t.archived_at IS NULL
             ORDER BY t.updated_at DESC, t.id DESC"
        ))?;
        let mut threads: Vec<Thread> = statement
            .query_map([parent_thread_id], read_thread)?
            .collect::<Result<_, _>>()?;
        let ids: Vec<Uuid> = threads.iter().map(|t| t.id).collect();
        let mut tags_by_thread = self.load_tags_for_threads(&ids)?;
        for thread in &mut threads {
            if let Some(tags) = tags_by_thread.remove(&thread.id) {
                thread.tags = tags;
            }
        }
        Ok(threads)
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

    /// Lists all child thread IDs delegated by `parent_thread_id` via bidirectional MCP.
    pub fn list_mcp_child_thread_ids(
        &self,
        parent_thread_id: Uuid,
    ) -> Result<Vec<Uuid>, RuntimeError> {
        let mut stmt = self
            .connection
            .prepare_cached("SELECT id FROM threads WHERE mcp_parent_thread_id = ?")?;
        let rows = stmt.query_map([parent_thread_id], |row| row.get::<_, Uuid>(0))?;
        rows.collect::<Result<Vec<_>, _>>()
            .map_err(RuntimeError::from)
    }

    /// Loads a single persisted thread by identifier.
    pub fn thread(&self, id: Uuid) -> Result<Thread, RuntimeError> {
        let sql = format!("{THREAD_SELECT} WHERE t.id = ?");
        let mut stmt = self.connection.prepare_cached(&sql)?;
        let mut thread =
            stmt.query_row([id], read_thread)
                .optional()?
                .ok_or(RuntimeError::Core(
                    crate::error::RuntimeCoreError::ThreadNotFound,
                ))?;
        thread.tags = self.list_thread_tags(id)?;
        Ok(thread)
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
}

/// Maps a compact archived-thread row into `Thread` without decoding `instance_config_json`.
pub(crate) fn read_archived_thread(row: &Row<'_>) -> rusqlite::Result<Thread> {
    let origin_raw: String = row.get("origin")?;
    let origin =
        ThreadOrigin::parse(&origin_raw).ok_or(rusqlite::types::FromSqlError::InvalidType)?;
    let provider_id: String = row.get("provider_id")?;
    let instance_id = row
        .get::<_, Option<String>>("instance_id")?
        .filter(|id| !id.trim().is_empty())
        .unwrap_or_else(|| provider_id.clone());
    Ok(Thread {
        id: row.get("id")?,
        workspace_id: row.get("workspace_id")?,
        workspace: row.get::<_, String>("execution_root_path")?.into(),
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
            executable_path: None,
            server_url: row.get("server_url")?,
            provider_config: None,
        },
        instance_id,
        instance_display_name: None,
        instance_accent_color: None,
        instance_deleted: false,
        title: row.get("title")?,
        is_title_locked: false,
        native_session_id: None,
        forked_from_thread_id: None,
        forked_from_turn_id: None,
        forked_from_turn_ordinal: None,
        side_chat_parent_thread_id: None,
        origin,
        mcp_caller_label: row
            .get::<_, Option<String>>("mcp_caller_label")?
            .filter(|value| !value.trim().is_empty()),
        mcp_parent_thread_id: row.get("mcp_parent_thread_id")?,
        import_source_provider_id: None,
        is_import_history_truncated: false,
        imported_at: None,
        context_usage: None,
        is_context_usage_pending: false,
        permission_mode: PermissionMode::ReadOnly,
        model_id: None,
        reasoning_effort: None,
        pinned_at: None,
        archived_at: row.get("archived_at")?,
        tags: Vec::new(),
        created_at: row.get("created_at")?,
        updated_at: row.get("updated_at")?,
    })
}

/// Maps a `threads` query row into the public `Thread` model.
pub(crate) fn read_thread(row: &Row<'_>) -> rusqlite::Result<Thread> {
    let permission_raw: String = row.get("permission_mode")?;
    let permission_mode =
        PermissionMode::parse(&permission_raw).ok_or(rusqlite::types::FromSqlError::InvalidType)?;
    let origin_raw: String = row.get("origin")?;
    let origin =
        ThreadOrigin::parse(&origin_raw).ok_or(rusqlite::types::FromSqlError::InvalidType)?;
    let provider_id: String = row.get("provider_id")?;
    let instance_id = row
        .get::<_, Option<String>>("instance_id")?
        .filter(|id| !id.trim().is_empty())
        .unwrap_or_else(|| provider_id.clone());
    let instance_accent_color = row
        .get::<_, Option<String>>("instance_accent_color")?
        .as_deref()
        .and_then(ProviderAccentColor::parse);
    let provider_config = row
        .get::<_, Option<String>>("instance_config_json")?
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
        workspace: row.get::<_, String>("execution_root_path")?.into(),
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
        is_title_locked: row.get::<_, i64>("is_title_locked")? != 0,
        native_session_id: row.get("native_session_id")?,
        forked_from_thread_id: row.get("forked_from_thread_id")?,
        forked_from_turn_id: row.get("forked_from_turn_id")?,
        forked_from_turn_ordinal: row
            .get::<_, Option<i64>>("forked_from_turn_ordinal")?
            .map(|value| value.max(0) as u32),
        side_chat_parent_thread_id: row.get("side_chat_parent_thread_id")?,
        origin,
        mcp_caller_label: row.get("mcp_caller_label")?,
        mcp_parent_thread_id: row.get("mcp_parent_thread_id")?,
        import_source_provider_id: row.get("import_source_provider_id")?,
        is_import_history_truncated: row.get::<_, i64>("is_import_history_truncated")? != 0,
        imported_at,
        context_usage,
        is_context_usage_pending: row.get::<_, i64>("is_context_usage_pending")? != 0,
        permission_mode,
        model_id: row.get("model_id")?,
        reasoning_effort: row.get("reasoning_effort")?,
        pinned_at: row.get("pinned_at")?,
        archived_at: row.get("archived_at")?,
        tags: Vec::new(),
        created_at: row.get("created_at")?,
        updated_at: row.get("updated_at")?,
    })
}
