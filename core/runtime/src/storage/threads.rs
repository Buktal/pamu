//! Thread organization persistence (rename with title lock, pin/unpin, archive/restore,
//! and transactional hard delete with bounded `PRAGMA incremental_vacuum` page reclamation).

use rusqlite::{OptionalExtension, Transaction, params};
use uuid::Uuid;

use crate::{
    RuntimeError,
    model::{ArchivedThreadSort, ArchivedThreadsQuery, PermissionMode, Thread},
};

use super::{
    Store, THREAD_SELECT, advance_thread_seq_preserving_recency, read_thread,
    search_index::upsert_title_index,
};

/// Maximum accepted Unicode scalar character count for a user-supplied thread title.
pub const MAX_THREAD_TITLE_CHARS: usize = 120;

/// Maximum characters copied from a thread's first prompt when auto-deriving an unlocked title.
pub const AUTO_THREAD_TITLE_MAX_CHARS: usize = 80;

/// Default bounded page count reclaimed per `PRAGMA incremental_vacuum` pass after thread deletion.
pub(super) const DEFAULT_INCREMENTAL_VACUUM_PAGES: usize = 512;

/// Maximum number of incremental vacuum batches run immediately after one thread deletion.
const MAX_VACUUM_BATCHES_PER_DELETE: usize = 8;

/// Maximum number of incremental vacuum batches run immediately after a batch deletion.
const MAX_VACUUM_BATCHES_PER_BATCH_DELETE: usize = 64;

/// Removes one thread's FTS5 index entries (trigger `trg_thread_search_docs_ad`) and cascades its child rows.
fn delete_thread_rows_in_tx(tx: &Transaction<'_>, thread_id: Uuid) -> Result<(), rusqlite::Error> {
    tx.prepare_cached("DELETE FROM thread_search_docs WHERE thread_id = ?")?
        .execute([thread_id])?;
    tx.prepare_cached("DELETE FROM threads WHERE id = ?")?
        .execute([thread_id])?;
    Ok(())
}

/// Checks whether an archived thread matches a lowercase keyword across title, provider, workspace path, or workspace name.
fn thread_matches_archive_query(
    thread: &Thread,
    needle: &str,
    workspace_names: &std::collections::HashMap<Uuid, String>,
) -> bool {
    if thread
        .title
        .as_deref()
        .is_some_and(|title| title.to_lowercase().contains(needle))
    {
        return true;
    }
    if thread.provider.provider.to_lowercase().contains(needle) {
        return true;
    }
    if thread
        .workspace
        .to_string_lossy()
        .to_lowercase()
        .contains(needle)
    {
        return true;
    }
    thread
        .workspace_id
        .and_then(|id| workspace_names.get(&id))
        .is_some_and(|name| name.contains(needle))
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

/// Derives an unlocked automatic title prefix (up to 80 Unicode scalar chars) from the first prompt.
pub(super) fn derive_auto_title(prompt: &str) -> String {
    prompt.chars().take(AUTO_THREAD_TITLE_MAX_CHARS).collect()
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
            params![permission_mode.as_str(), model_id, reasoning_effort, thread_id],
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

    /// Persists a validated manual title, locks it against auto-overwrite, updates FTS5, and advances `seq`.
    pub fn rename_thread(
        &mut self,
        thread_id: Uuid,
        title: &str,
        seq: i64,
    ) -> Result<Thread, RuntimeError> {
        let tx = self.write_tx()?;
        let updated = tx.execute(
            "UPDATE threads SET title = ?, title_locked = 1 WHERE id = ?",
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
        self.record_write_tx();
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
        self.record_write_tx();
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
        advance_thread_seq_preserving_recency(&tx, thread_id, seq)?;
        tx.commit()?;
        self.record_write_tx();
        self.thread(thread_id)
    }

    /// Restores an archived thread back to its workspace's active list by clearing `archived_at`.
    pub fn restore_thread(&mut self, thread_id: Uuid, seq: i64) -> Result<Thread, RuntimeError> {
        let tx = self.write_tx()?;
        let updated = tx.execute(
            "UPDATE threads SET archived_at = NULL WHERE id = ?",
            [thread_id],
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

    /// Lists archived threads filtered by optional workspace and keyword, ordered by updated or created time.
    pub fn list_archived_threads(
        &self,
        query: &ArchivedThreadsQuery,
    ) -> Result<Vec<Thread>, RuntimeError> {
        let order_by = match query.sort {
            ArchivedThreadSort::UpdatedAt => {
                "ORDER BY t.updated_at DESC, t.archived_at DESC, t.rowid DESC"
            }
            ArchivedThreadSort::CreatedAt => {
                "ORDER BY t.created_at DESC, t.archived_at DESC, t.rowid DESC"
            }
        };
        let rows: Vec<Thread> = if let Some(workspace_id) = query.workspace_id {
            let sql = format!(
                "{THREAD_SELECT} WHERE t.archived_at IS NOT NULL AND t.workspace_id = ? {order_by}"
            );
            let mut stmt = self.connection.prepare_cached(&sql)?;
            stmt.query_map([workspace_id], read_thread)?
                .collect::<Result<_, _>>()?
        } else {
            let sql = format!("{THREAD_SELECT} WHERE t.archived_at IS NOT NULL {order_by}");
            let mut stmt = self.connection.prepare_cached(&sql)?;
            stmt.query_map([], read_thread)?.collect::<Result<_, _>>()?
        };

        let Some(needle) = query
            .query
            .as_deref()
            .map(str::trim)
            .filter(|q| !q.is_empty())
            .map(str::to_lowercase)
        else {
            return Ok(rows);
        };

        // Load workspace names once so keyword search also matches registered workspace display names.
        let workspace_names: std::collections::HashMap<Uuid, String> = self
            .list_workspaces()?
            .into_iter()
            .map(|ws| (ws.id, ws.name.to_lowercase()))
            .collect();

        Ok(rows
            .into_iter()
            .filter(|thread| thread_matches_archive_query(thread, &needle, &workspace_names))
            .collect())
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
        delete_thread_rows_in_tx(&tx, thread_id)?;
        tx.commit()?;
        self.record_write_tx();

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
        for &thread_id in thread_ids {
            delete_thread_rows_in_tx(&tx, thread_id)?;
        }
        tx.commit()?;
        self.record_write_tx();

        self.reclaim_freed_pages(
            DEFAULT_INCREMENTAL_VACUUM_PAGES,
            MAX_VACUUM_BATCHES_PER_BATCH_DELETE,
        )
    }

    /// Runs bounded `PRAGMA incremental_vacuum` batches and returns total pages returned to the OS.
    pub fn reclaim_freed_pages(
        &self,
        pages_per_batch: usize,
        max_batches: usize,
    ) -> Result<u64, RuntimeError> {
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

    /// Reads the current SQLite `PRAGMA auto_vacuum` mode value for storage tests.
    #[cfg(test)]
    pub(super) fn auto_vacuum_mode(&self) -> Result<i64, RuntimeError> {
        Ok(self
            .connection
            .pragma_query_value(None, "auto_vacuum", |row| row.get(0))?)
    }

    /// Queries the FTS5 index for matching thread IDs (storage test helper verifying backfill and cleanup).
    #[cfg(test)]
    pub(super) fn search_fts_thread_ids(&self, query: &str) -> Result<Vec<Uuid>, RuntimeError> {
        let escaped = format!("\"{}\"", query.replace('"', "\"\""));
        let mut stmt = self.connection.prepare(
            "SELECT DISTINCT d.thread_id
             FROM thread_search_fts f
             JOIN thread_search_docs d ON d.doc_id = f.rowid
             WHERE thread_search_fts MATCH ?",
        )?;
        Ok(stmt
            .query_map([escaped], |row| row.get(0))?
            .collect::<Result<_, _>>()?)
    }
}
