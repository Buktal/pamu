//! Thread organization persistence (rename with title lock, pin/unpin, archive/restore,
//! and transactional hard delete with bounded `PRAGMA incremental_vacuum` page reclamation).

use pamu_provider_api::PermissionMode;
use rusqlite::{OptionalExtension, ToSql, Transaction, params, params_from_iter};
use uuid::Uuid;

use crate::{
    RuntimeError,
    model::{
        ArchivedThreadSort, ArchivedThreadsPage, ArchivedThreadsQuery, ArchivedWorkspaceCount,
        DEFAULT_ARCHIVED_THREADS_PAGE_SIZE, MAX_ARCHIVED_BATCH_IDS, MAX_ARCHIVED_THREADS_PAGE_SIZE,
        Thread,
    },
    storage::{Store, advance_thread_seq_preserving_recency, search::upsert_title_index},
};

use super::records::{
    ARCHIVED_THREAD_SELECT, collapse_and_truncate_title, read_archived_thread, trim_non_empty,
};

/// Maximum accepted Unicode scalar character count for a user-supplied thread title.
pub const MAX_THREAD_TITLE_CHARS: usize = 120;

/// Maximum characters copied from a thread's first prompt when auto-deriving an unlocked title.
pub const AUTO_THREAD_TITLE_MAX_CHARS: usize = 80;

/// Default bounded page count reclaimed per `PRAGMA incremental_vacuum` pass after thread deletion.
pub(in crate::storage) const DEFAULT_INCREMENTAL_VACUUM_PAGES: usize = 512;

/// Maximum number of incremental vacuum batches run immediately after one thread deletion.
const MAX_VACUUM_BATCHES_PER_DELETE: usize = 8;

/// Maximum number of incremental vacuum batches run immediately after a batch deletion.
pub(in crate::storage) const MAX_VACUUM_BATCHES_PER_BATCH_DELETE: usize = 64;

/// Removes one thread (cascading side chats, turns, items, search docs, and FTS5 entries via triggers).
fn delete_thread_rows_in_tx(
    tx: &Transaction<'_>,
    thread_id: Uuid,
    now_ms: i64,
) -> Result<(), rusqlite::Error> {
    reconcile_bound_scheduled_tasks_on_thread_inactive_tx(tx, thread_id, now_ms)?;
    tx.prepare_cached("DELETE FROM threads WHERE id = ?")?
        .execute([thread_id])?;
    Ok(())
}

/// Pauses `continue_thread` scheduled tasks and clears stale bindings when a bound thread is archived or deleted.
pub(in crate::storage) fn reconcile_bound_scheduled_tasks_on_thread_inactive_tx(
    tx: &Transaction<'_>,
    thread_id: Uuid,
    now_ms: i64,
) -> Result<(), rusqlite::Error> {
    tx.prepare_cached(
        "UPDATE scheduled_tasks
         SET is_enabled = 0,
             lifecycle_status = 'paused',
             next_run_at = NULL,
             bound_thread_id = NULL,
             updated_at = MAX(updated_at, ?1)
         WHERE bound_thread_id = ?2 AND destination_mode = 'continue_thread'",
    )?
    .execute(params![now_ms, thread_id])?;
    tx.prepare_cached(
        "UPDATE scheduled_tasks
         SET bound_thread_id = NULL
         WHERE bound_thread_id = ?1 AND destination_mode != 'continue_thread'",
    )?
    .execute([thread_id])?;
    Ok(())
}

/// Escapes SQL `LIKE` wildcards (`%`, `_`) and the escape character (`\`) for literal substring matching.
fn escape_sql_like_pattern(needle: &str) -> String {
    let mut escaped = String::with_capacity(needle.len() + 2);
    escaped.push('%');
    for ch in needle.chars() {
        match ch {
            '\\' | '%' | '_' => {
                escaped.push('\\');
                escaped.push(ch);
            }
            _ => escaped.push(ch),
        }
    }
    escaped.push('%');
    escaped
}

/// Normalizes an optional archive search keyword into an escaped lowercase SQL `LIKE` pattern.
fn archive_keyword_like_pattern(query: &ArchivedThreadsQuery) -> Option<String> {
    query
        .query
        .as_deref()
        .map(str::trim)
        .filter(|q| !q.is_empty())
        .map(|q| escape_sql_like_pattern(&q.to_lowercase()))
}

/// Workspace scope applied to archived thread SQL filter clauses.
#[derive(Clone, Copy)]
enum ArchivedWorkspaceScope<'a> {
    All,
    Workspace(Uuid),
    UnassignedRoot(&'a str),
}

/// Shared SQL filter clauses and bound values for archived thread list, count, and ID queries.
struct ArchivedFilterSql<'a> {
    join_clause: &'static str,
    where_clause: &'static str,
    scope: ArchivedWorkspaceScope<'a>,
    like_pattern: Option<&'a str>,
}

impl<'a> ArchivedFilterSql<'a> {
    /// Collects the ordered `ToSql` references matching the positional `?1`/`?2` placeholders.
    fn bound_params(&self) -> Vec<&dyn ToSql> {
        let mut out: Vec<&dyn ToSql> = Vec::with_capacity(4);
        match &self.scope {
            ArchivedWorkspaceScope::Workspace(ws_id) => out.push(ws_id),
            ArchivedWorkspaceScope::UnassignedRoot(root) => out.push(root),
            ArchivedWorkspaceScope::All => {}
        }
        if let Some(pat) = &self.like_pattern {
            out.push(pat);
        }
        out
    }
}

/// Builds the SQL `JOIN` and `WHERE` clauses shared by archive listing, counting, and ID queries.
fn build_archive_filter_sql<'a>(
    workspace_id: Option<Uuid>,
    unassigned_execution_root: Option<&'a str>,
    like_pattern: Option<&'a str>,
) -> ArchivedFilterSql<'a> {
    let scope = if let Some(ws_id) = workspace_id {
        ArchivedWorkspaceScope::Workspace(ws_id)
    } else if let Some(root) = unassigned_execution_root
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        ArchivedWorkspaceScope::UnassignedRoot(root)
    } else {
        ArchivedWorkspaceScope::All
    };
    let has_keyword = like_pattern.is_some();
    let join_clause = if has_keyword {
        "LEFT JOIN workspaces w ON w.id = t.workspace_id"
    } else {
        ""
    };
    let where_clause = match (scope, has_keyword) {
        (ArchivedWorkspaceScope::All, false) => {
            "WHERE t.archived_at IS NOT NULL AND t.side_chat_parent_thread_id IS NULL"
        }
        (ArchivedWorkspaceScope::UnassignedRoot(_), false) => {
            "WHERE t.archived_at IS NOT NULL AND t.side_chat_parent_thread_id IS NULL \
             AND t.workspace_id IS NULL AND t.execution_root_path = ?1"
        }
        (ArchivedWorkspaceScope::Workspace(_), false) => {
            "WHERE t.archived_at IS NOT NULL AND t.side_chat_parent_thread_id IS NULL AND t.workspace_id = ?1"
        }
        (ArchivedWorkspaceScope::All, true) => {
            "WHERE t.archived_at IS NOT NULL AND t.side_chat_parent_thread_id IS NULL \
             AND (LOWER(COALESCE(t.title, '')) LIKE ?1 ESCAPE '\\' \
                  OR LOWER(t.provider_id) LIKE ?1 ESCAPE '\\' \
                  OR LOWER(t.execution_root_path) LIKE ?1 ESCAPE '\\' \
                  OR LOWER(COALESCE(w.name, '')) LIKE ?1 ESCAPE '\\')"
        }
        (ArchivedWorkspaceScope::UnassignedRoot(_), true) => {
            "WHERE t.archived_at IS NOT NULL AND t.side_chat_parent_thread_id IS NULL \
             AND t.workspace_id IS NULL AND t.execution_root_path = ?1 \
             AND (LOWER(COALESCE(t.title, '')) LIKE ?2 ESCAPE '\\' \
                  OR LOWER(t.provider_id) LIKE ?2 ESCAPE '\\' \
                  OR LOWER(t.execution_root_path) LIKE ?2 ESCAPE '\\' \
                  OR LOWER(COALESCE(w.name, '')) LIKE ?2 ESCAPE '\\')"
        }
        (ArchivedWorkspaceScope::Workspace(_), true) => {
            "WHERE t.archived_at IS NOT NULL AND t.side_chat_parent_thread_id IS NULL \
             AND t.workspace_id = ?1 \
             AND (LOWER(COALESCE(t.title, '')) LIKE ?2 ESCAPE '\\' \
                  OR LOWER(t.provider_id) LIKE ?2 ESCAPE '\\' \
                  OR LOWER(t.execution_root_path) LIKE ?2 ESCAPE '\\' \
                  OR LOWER(COALESCE(w.name, '')) LIKE ?2 ESCAPE '\\')"
        }
    };
    ArchivedFilterSql {
        join_clause,
        where_clause,
        scope,
        like_pattern,
    }
}

/// Returns the deterministic `ORDER BY` clause aligned with `idx_threads_archived_updated` / `idx_threads_archived_created`.
fn archive_order_by_clause(sort: ArchivedThreadSort) -> &'static str {
    match sort {
        ArchivedThreadSort::UpdatedAt => {
            "ORDER BY t.updated_at DESC, t.archived_at DESC, t.id DESC"
        }
        ArchivedThreadSort::CreatedAt => {
            "ORDER BY t.created_at DESC, t.archived_at DESC, t.id DESC"
        }
    }
}

/// Normalizes line breaks, trims outer whitespace, and validates non-empty length <= 120 characters.
pub(crate) fn normalize_and_validate_title(raw: &str) -> Result<String, RuntimeError> {
    let single_line = raw.replace(['\r', '\n'], " ");
    let trimmed = single_line.trim();
    if trimmed.is_empty() {
        return Err(RuntimeError::Core(
            crate::error::RuntimeCoreError::EmptyThreadTitle,
        ));
    }
    if trimmed.chars().count() > MAX_THREAD_TITLE_CHARS {
        return Err(RuntimeError::Core(
            crate::error::RuntimeCoreError::ThreadTitleTooLong,
        ));
    }
    Ok(trimmed.to_string())
}

/// Extracts a clean single-line fallback title from a leading `pamu-quote` JSON fence payload.
fn extract_quote_title_fallback(json_block: &str) -> Option<String> {
    let items: Vec<serde_json::Value> = serde_json::from_str(json_block).ok()?;
    let first = items.first()?;
    let candidate = first
        .pointer("/pptxElement/comment")
        .and_then(serde_json::Value::as_str)
        .filter(|s| !s.trim().is_empty())
        .map(str::to_string)
        .or_else(|| {
            let tag = first
                .pointer("/webElement/tagName")
                .and_then(serde_json::Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())?;
            let selector = first
                .pointer("/webElement/selector")
                .and_then(serde_json::Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())?;
            Some(format!("<{tag}> {selector}"))
        })
        .or_else(|| {
            first
                .get("text")
                .and_then(serde_json::Value::as_str)
                .filter(|s| !s.trim().is_empty())
                .map(str::to_string)
        })?;
    let collapsed = candidate.split_whitespace().collect::<Vec<_>>().join(" ");
    (!collapsed.is_empty()).then_some(collapsed)
}

/// Derives an unlocked automatic title prefix (up to 80 Unicode scalar chars) from the first prompt,
/// extracting quote metadata instead of raw JSON when a turn contains only a `pamu-quote` block.
pub(in crate::storage) fn derive_auto_title(prompt: &str) -> String {
    let source = if let Some(fence_idx) = prompt.rfind("```pamu-quote") {
        let prefix = prompt[..fence_idx].trim();
        if !prefix.is_empty() {
            prefix.to_string()
        } else {
            let after_open = &prompt[fence_idx + "```pamu-quote".len()..];
            let body = after_open
                .strip_prefix("\r\n")
                .or_else(|| after_open.strip_prefix('\n'))
                .and_then(|rest| rest.trim_end().strip_suffix("```"))
                .map(str::trim)
                .and_then(extract_quote_title_fallback);
            body.unwrap_or_else(|| prompt.to_string())
        }
    } else {
        prompt.to_string()
    };
    collapse_and_truncate_title(&source, AUTO_THREAD_TITLE_MAX_CHARS)
}

impl Store {
    /// Updates a thread's persisted execution settings (permission mode, optional model/reasoning effort) and advances `seq`.
    pub fn update_thread_execution_settings(
        &mut self,
        thread_id: Uuid,
        permission_mode: PermissionMode,
        model_id: Option<&str>,
        reasoning_effort: Option<&str>,
        seq: i64,
    ) -> Result<Thread, RuntimeError> {
        let tx = self.write_tx()?;
        let updated = tx.execute(
            "UPDATE threads SET permission_mode = ?, model_id = ?, reasoning_effort = ? WHERE id = ?",
            params![
                permission_mode.as_str(),
                trim_non_empty(model_id),
                trim_non_empty(reasoning_effort),
                thread_id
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

    /// Persists a validated manual title, locks it against auto-overwrite, updates FTS5, and advances `seq`.
    pub fn rename_thread(
        &mut self,
        thread_id: Uuid,
        title: &str,
        seq: i64,
    ) -> Result<Thread, RuntimeError> {
        let tx = self.write_tx()?;
        let updated = tx.execute(
            "UPDATE threads SET title = ?, is_title_locked = 1 WHERE id = ?",
            params![title, thread_id],
        )?;
        if updated == 0 {
            return Err(RuntimeError::Core(
                crate::error::RuntimeCoreError::ThreadNotFound,
            ));
        }
        upsert_title_index(&tx, thread_id, Some(title))?;
        advance_thread_seq_preserving_recency(&tx, thread_id, seq)?;
        tx.commit()?;
        self.thread(thread_id)
    }

    /// Sets or clears `pinned_at` on a non-archived thread and advances `seq`.
    pub fn set_thread_pinned(
        &mut self,
        thread_id: Uuid,
        pinned_at: Option<i64>,
        seq: i64,
    ) -> Result<Thread, RuntimeError> {
        let tx = self.write_tx()?;
        let archived_at: Option<Option<i64>> = tx
            .query_row(
                "SELECT archived_at FROM threads WHERE id = ?",
                [thread_id],
                |row| row.get(0),
            )
            .optional()?;
        let Some(archived_at) = archived_at else {
            return Err(RuntimeError::Core(
                crate::error::RuntimeCoreError::ThreadNotFound,
            ));
        };
        if pinned_at.is_some() && archived_at.is_some() {
            return Err(RuntimeError::Core(
                crate::error::RuntimeCoreError::ArchivedThreadCannotPin,
            ));
        }
        tx.execute(
            "UPDATE threads SET pinned_at = ? WHERE id = ?",
            params![pinned_at, thread_id],
        )?;
        advance_thread_seq_preserving_recency(&tx, thread_id, seq)?;
        tx.commit()?;
        self.thread(thread_id)
    }

    /// Archives a thread by recording `archived_at`, clearing `pinned_at`, and advancing `seq`.
    pub fn archive_thread(
        &mut self,
        thread_id: Uuid,
        archived_at: i64,
        seq: i64,
    ) -> Result<Thread, RuntimeError> {
        let tx = self.write_tx()?;
        let updated = tx.execute(
            "UPDATE threads SET archived_at = COALESCE(archived_at, ?), pinned_at = NULL WHERE id = ?",
            params![archived_at, thread_id],
        )?;
        if updated == 0 {
            return Err(RuntimeError::Core(
                crate::error::RuntimeCoreError::ThreadNotFound,
            ));
        }
        reconcile_bound_scheduled_tasks_on_thread_inactive_tx(&tx, thread_id, archived_at)?;
        advance_thread_seq_preserving_recency(&tx, thread_id, seq)?;
        tx.commit()?;
        self.thread(thread_id)
    }

    /// Restores an archived thread back to its workspace's active list, clearing `archived_at`
    /// and advancing `updated_at` to at least `restored_at` so auto-archive does not immediately reclaim it.
    pub fn restore_thread(
        &mut self,
        thread_id: Uuid,
        restored_at: i64,
        seq: i64,
    ) -> Result<Thread, RuntimeError> {
        let tx = self.write_tx()?;
        let updated = tx.execute(
            "UPDATE threads SET archived_at = NULL, updated_at = MAX(updated_at, ?) WHERE id = ?",
            params![restored_at, thread_id],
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

    /// Returns up to `limit` unarchived, unpinned thread IDs whose `updated_at` precedes `cutoff_epoch_ms`.
    pub fn list_auto_archive_candidate_ids(
        &self,
        cutoff_epoch_ms: i64,
        limit: usize,
    ) -> Result<Vec<Uuid>, RuntimeError> {
        if limit == 0 {
            return Ok(Vec::new());
        }
        let mut stmt = self.connection.prepare_cached(
            "SELECT id FROM threads
             WHERE archived_at IS NULL AND pinned_at IS NULL
               AND side_chat_parent_thread_id IS NULL
               AND updated_at < ?1
             ORDER BY updated_at ASC, id ASC
             LIMIT ?2",
        )?;
        let rows = stmt
            .query_map(params![cutoff_epoch_ms, limit as i64], |row| row.get(0))?
            .collect::<Result<Vec<Uuid>, _>>()?;
        Ok(rows)
    }

    /// Conditionally archives one thread only if it remains unarchived, unpinned, and older than `cutoff_epoch_ms`.
    /// Preserves `updated_at` so archived sorting continues to reflect last activity.
    pub fn archive_thread_if_inactive(
        &mut self,
        thread_id: Uuid,
        cutoff_epoch_ms: i64,
        archived_at: i64,
        seq: i64,
    ) -> Result<Option<Thread>, RuntimeError> {
        let tx = self.write_tx()?;
        let updated = tx.execute(
            "UPDATE threads SET archived_at = ?, pinned_at = NULL
             WHERE id = ? AND archived_at IS NULL AND pinned_at IS NULL AND updated_at < ?",
            params![archived_at, thread_id, cutoff_epoch_ms],
        )?;
        if updated == 0 {
            return Ok(None);
        }
        reconcile_bound_scheduled_tasks_on_thread_inactive_tx(&tx, thread_id, archived_at)?;
        advance_thread_seq_preserving_recency(&tx, thread_id, seq)?;
        tx.commit()?;
        Ok(Some(self.thread(thread_id)?))
    }

    /// Lists a bounded page of archived threads filtered by optional workspace and SQL keyword,
    /// returning page items alongside total and per-workspace counts.
    pub fn list_archived_threads(
        &self,
        query: &ArchivedThreadsQuery,
    ) -> Result<ArchivedThreadsPage, RuntimeError> {
        let like_pattern = archive_keyword_like_pattern(query);
        let filter = build_archive_filter_sql(
            query.workspace_id,
            query.unassigned_execution_root.as_deref(),
            like_pattern.as_deref(),
        );
        let workspace_counts = self.query_archived_workspace_counts(&filter)?;
        let total_count: u64 = workspace_counts.iter().map(|entry| entry.count).sum();
        let limit = query
            .limit
            .unwrap_or(DEFAULT_ARCHIVED_THREADS_PAGE_SIZE)
            .min(MAX_ARCHIVED_THREADS_PAGE_SIZE);
        let offset = query.offset.unwrap_or(0);
        if limit == 0 || total_count <= u64::from(offset) {
            return Ok(ArchivedThreadsPage {
                items: Vec::new(),
                total_count,
                has_more: total_count > u64::from(offset),
                workspace_counts,
            });
        }
        let order_by = archive_order_by_clause(query.sort);
        let items = self.query_archived_thread_page(
            &filter,
            order_by,
            i64::from(limit),
            i64::from(offset),
        )?;
        let has_more = u64::from(offset).saturating_add(items.len() as u64) < total_count;
        Ok(ArchivedThreadsPage {
            items,
            total_count,
            has_more,
            workspace_counts,
        })
    }

    /// Lists up to `MAX_ARCHIVED_BATCH_IDS` archived thread IDs matching `query` in deterministic
    /// sort order for batch/group actions.
    pub fn list_archived_thread_ids(
        &self,
        query: &ArchivedThreadsQuery,
    ) -> Result<Vec<Uuid>, RuntimeError> {
        let like_pattern = archive_keyword_like_pattern(query);
        let filter = build_archive_filter_sql(
            query.workspace_id,
            query.unassigned_execution_root.as_deref(),
            like_pattern.as_deref(),
        );
        let order_by = archive_order_by_clause(query.sort);
        let sql = format!(
            "SELECT t.id FROM threads t {} {} {order_by} LIMIT {MAX_ARCHIVED_BATCH_IDS}",
            filter.join_clause, filter.where_clause
        );
        let mut stmt = self.connection.prepare_cached(&sql)?;
        let rows = stmt
            .query_map(params_from_iter(filter.bound_params()), |row| row.get(0))?
            .collect::<Result<Vec<Uuid>, _>>()?;
        Ok(rows)
    }

    /// Aggregates per-workspace (and per-unassigned execution root) archived thread counts.
    fn query_archived_workspace_counts(
        &self,
        filter: &ArchivedFilterSql<'_>,
    ) -> Result<Vec<ArchivedWorkspaceCount>, RuntimeError> {
        let sql = format!(
            "SELECT t.workspace_id, \
                    CASE WHEN t.workspace_id IS NULL THEN t.execution_root_path ELSE NULL END AS unassigned_root, \
                    COUNT(*) \
             FROM threads t {} {} \
             GROUP BY t.workspace_id, unassigned_root",
            filter.join_clause, filter.where_clause
        );
        let mut stmt = self.connection.prepare_cached(&sql)?;
        let counts = stmt
            .query_map(params_from_iter(filter.bound_params()), |row| {
                let count: i64 = row.get(2)?;
                Ok(ArchivedWorkspaceCount {
                    workspace_id: row.get(0)?,
                    execution_root_path: row.get(1)?,
                    count: count.max(0) as u64,
                })
            })?
            .collect::<Result<_, _>>()?;
        Ok(counts)
    }

    /// Queries one bounded page of compact archived thread rows without decoding `instance_config_json`.
    fn query_archived_thread_page(
        &self,
        filter: &ArchivedFilterSql<'_>,
        order_by: &str,
        limit: i64,
        offset: i64,
    ) -> Result<Vec<Thread>, RuntimeError> {
        let mut bind = filter.bound_params();
        let limit_idx = bind.len() + 1;
        let offset_idx = bind.len() + 2;
        bind.push(&limit);
        bind.push(&offset);
        let sql = format!(
            "{ARCHIVED_THREAD_SELECT} {} {} {order_by} LIMIT ?{limit_idx} OFFSET ?{offset_idx}",
            filter.join_clause, filter.where_clause
        );
        let mut stmt = self.connection.prepare_cached(&sql)?;
        let mut rows: Vec<Thread> = stmt
            .query_map(params_from_iter(bind), read_archived_thread)?
            .collect::<Result<_, _>>()?;
        self.attach_tags_to_threads(&mut rows)?;
        Ok(rows)
    }

    /// Counts the number of locally persisted turns belonging to `thread_id`.
    pub fn count_turns(&self, thread_id: Uuid) -> Result<u64, RuntimeError> {
        let count: i64 = self.connection.query_row(
            "SELECT COUNT(*) FROM turns WHERE thread_id = ?",
            [thread_id],
            |row| row.get(0),
        )?;
        Ok(count.max(0) as u64)
    }

    /// Computes the next monotonic 1-based turn ordinal for `thread_id`.
    pub fn next_turn_ordinal(&self, thread_id: Uuid) -> Result<u32, RuntimeError> {
        let max_ord: i64 = self.connection.query_row(
            "SELECT COALESCE(MAX(ordinal), 0) FROM turns WHERE thread_id = ?",
            [thread_id],
            |row| row.get(0),
        )?;
        Ok((max_ord.max(0) as u32).saturating_add(1))
    }

    /// Counts completed non-compaction conversation turns belonging to `thread_id`.
    pub fn count_completed_conversation_turns(&self, thread_id: Uuid) -> Result<u64, RuntimeError> {
        let count: i64 = self.connection.query_row(
            "SELECT COUNT(*) FROM turns WHERE thread_id = ? AND status = 'completed' AND kind != 'compaction'",
            [thread_id],
            |row| row.get(0),
        )?;
        Ok(count.max(0) as u64)
    }

    /// Hard-deletes a thread, its turns, items, plans, and FTS5 entries in one transaction,
    /// then runs bounded `PRAGMA incremental_vacuum` batches to reclaim freed SQLite pages.
    pub fn delete_thread(&mut self, thread_id: Uuid) -> Result<u64, RuntimeError> {
        let tx = self.write_tx()?;
        let exists: Option<Uuid> = tx
            .query_row("SELECT id FROM threads WHERE id = ?", [thread_id], |row| {
                row.get(0)
            })
            .optional()?;
        if exists.is_none() {
            return Err(RuntimeError::Core(
                crate::error::RuntimeCoreError::ThreadNotFound,
            ));
        }
        // Delete FTS5 mapping rows and cascade all thread child rows in one write transaction.
        let now_ms = crate::support::now_epoch_millis();
        delete_thread_rows_in_tx(&tx, thread_id, now_ms)?;
        tx.commit()?;

        self.reclaim_freed_pages(
            DEFAULT_INCREMENTAL_VACUUM_PAGES,
            MAX_VACUUM_BATCHES_PER_DELETE,
        )
    }

    /// Hard-deletes a batch of threads in one SQLite transaction and runs bounded incremental vacuum.
    pub fn delete_threads_batch(&mut self, thread_ids: &[Uuid]) -> Result<u64, RuntimeError> {
        if thread_ids.is_empty() {
            return Ok(0);
        }
        let tx = self.write_tx()?;
        let now_ms = crate::support::now_epoch_millis();
        for &thread_id in thread_ids {
            delete_thread_rows_in_tx(&tx, thread_id, now_ms)?;
        }
        tx.commit()?;

        self.reclaim_freed_pages(
            DEFAULT_INCREMENTAL_VACUUM_PAGES,
            MAX_VACUUM_BATCHES_PER_BATCH_DELETE,
        )
    }

    /// Runs bounded `PRAGMA incremental_vacuum` batches and returns total pages returned to the OS.
    pub fn reclaim_freed_pages(
        &mut self,
        pages_per_batch: usize,
        max_batches: usize,
    ) -> Result<u64, RuntimeError> {
        if pages_per_batch == 0 || max_batches == 0 {
            return Ok(0);
        }
        let mut total_reclaimed = 0_u64;
        for _ in 0..max_batches {
            let freelist: i64 =
                self.connection
                    .pragma_query_value(None, "freelist_count", |row| row.get(0))?;
            if freelist <= 0 {
                break;
            }
            let pages_before: i64 =
                self.connection
                    .pragma_query_value(None, "page_count", |row| row.get(0))?;
            // Step PRAGMA incremental_vacuum through a prepared query so every page in the batch is drained.
            let mut stmt = self
                .connection
                .prepare(&format!("PRAGMA incremental_vacuum({pages_per_batch})"))?;
            let mut rows = stmt.query([])?;
            while rows.next()?.is_some() {}
            drop(rows);
            drop(stmt);
            let pages_after: i64 =
                self.connection
                    .pragma_query_value(None, "page_count", |row| row.get(0))?;
            let reclaimed = pages_before.saturating_sub(pages_after).max(0) as u64;
            total_reclaimed = total_reclaimed.saturating_add(reclaimed);
            if reclaimed == 0 {
                break;
            }
        }
        Ok(total_reclaimed)
    }
}
