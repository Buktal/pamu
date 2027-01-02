//! Persistence and normalization helpers for custom per-thread tags (`thread_tags`).
//! Enforces 32-character trimmed tag bounds, case-insensitive deduplication per thread,
//! and bounded per-thread tag cardinality inside a single SQLite write transaction.

use std::collections::{HashMap, HashSet};

use rusqlite::params;
use uuid::Uuid;

use crate::{
    RuntimeError,
    error::RuntimeCoreError,
    model::{MAX_TAGS_PER_THREAD, MAX_THREAD_TAG_CHARS, Thread},
    storage::Store,
};

/// Normalizes a raw user-supplied tag into `(display_tag, lowercase_tag_key)`.
/// Trims leading/trailing whitespace, collapses internal line breaks/whitespace, and enforces
/// the 1..=32 character limit.
pub(crate) fn normalize_and_validate_tag(raw: &str) -> Result<(String, String), RuntimeError> {
    let collapsed = raw.split_whitespace().collect::<Vec<_>>().join(" ");
    if collapsed.is_empty() || collapsed.chars().count() > MAX_THREAD_TAG_CHARS {
        return Err(RuntimeError::Core(RuntimeCoreError::InvalidThreadTag));
    }
    let key = collapsed.to_lowercase();
    if key.chars().count() > MAX_THREAD_TAG_CHARS {
        return Err(RuntimeError::Core(RuntimeCoreError::InvalidThreadTag));
    }
    Ok((collapsed, key))
}

/// Deduplicates a list of raw tags case-insensitively while validating each non-empty entry.
pub(crate) fn normalize_tag_list(
    raw_tags: &[String],
) -> Result<Vec<(String, String)>, RuntimeError> {
    let mut seen = HashSet::new();
    let mut normalized = Vec::with_capacity(raw_tags.len());
    for raw in raw_tags {
        let (display, key) = normalize_and_validate_tag(raw)?;
        if seen.insert(key.clone()) {
            normalized.push((display, key));
        }
    }
    Ok(normalized)
}

/// Deduplicates a list of raw tag names into normalized lowercase keys for deletion.
pub(crate) fn normalize_remove_tag_keys(raw_tags: &[String]) -> Vec<String> {
    let mut seen = HashSet::new();
    let mut keys = Vec::with_capacity(raw_tags.len());
    for raw in raw_tags {
        let collapsed = raw.split_whitespace().collect::<Vec<_>>().join(" ");
        if collapsed.is_empty() {
            continue;
        }
        let key = collapsed.to_lowercase();
        if seen.insert(key.clone()) {
            keys.push(key);
        }
    }
    keys
}

impl Store {
    /// Loads ordered display tags for a single thread.
    pub(crate) fn load_tags_for_thread(
        &self,
        thread_id: Uuid,
    ) -> Result<Vec<String>, RuntimeError> {
        let mut stmt = self.connection.prepare_cached(
            "SELECT tag
               FROM thread_tags
              WHERE thread_id = ?1
              ORDER BY created_at ASC, tag_key ASC",
        )?;
        let rows = stmt
            .query_map([thread_id], |row| row.get::<_, String>(0))?
            .collect::<Result<Vec<_>, _>>()?;
        Ok(rows)
    }

    /// Populates `tags` on a slice of `Thread` records in a single SQLite query.
    pub(crate) fn attach_tags_to_threads(
        &self,
        threads: &mut [Thread],
    ) -> Result<(), RuntimeError> {
        if threads.is_empty() {
            return Ok(());
        }
        if threads.len() == 1 {
            let thread = &mut threads[0];
            thread.tags = self.load_tags_for_thread(thread.id)?;
            return Ok(());
        }
        let wanted: HashSet<Uuid> = threads.iter().map(|t| t.id).collect();
        let mut stmt = self.connection.prepare_cached(
            "SELECT thread_id, tag
               FROM thread_tags
              ORDER BY created_at ASC, tag_key ASC",
        )?;
        let mut by_thread: HashMap<Uuid, Vec<String>> = HashMap::new();
        let rows = stmt.query_map([], |row| {
            Ok((row.get::<_, Uuid>(0)?, row.get::<_, String>(1)?))
        })?;
        for row in rows {
            let (thread_id, tag) = row?;
            if wanted.contains(&thread_id) {
                by_thread.entry(thread_id).or_default().push(tag);
            }
        }
        for thread in threads {
            thread.tags = by_thread.remove(&thread.id).unwrap_or_default();
        }
        Ok(())
    }

    /// Applies bulk tag removals and case-insensitively deduplicated additions across `thread_ids`
    /// inside one SQLite write transaction, returning the updated `Thread` records.
    pub fn update_threads_tags(
        &mut self,
        thread_ids: &[Uuid],
        add_tags: &[(String, String)],
        remove_tag_keys: &[String],
        now_ms: i64,
    ) -> Result<Vec<Thread>, RuntimeError> {
        if thread_ids.is_empty() {
            return Ok(Vec::new());
        }
        let tx = self.write_tx()?;
        let mut updated_ids = Vec::with_capacity(thread_ids.len());
        for &thread_id in thread_ids {
            let exists: bool = tx
                .prepare_cached("SELECT EXISTS(SELECT 1 FROM threads WHERE id = ?1)")?
                .query_row([thread_id], |row| row.get(0))?;
            if !exists {
                continue;
            }
            for tag_key in remove_tag_keys {
                tx.prepare_cached("DELETE FROM thread_tags WHERE thread_id = ?1 AND tag_key = ?2")?
                    .execute(params![thread_id, tag_key])?;
            }
            if !add_tags.is_empty() {
                let mut current_count: usize = tx
                    .prepare_cached("SELECT COUNT(*) FROM thread_tags WHERE thread_id = ?1")?
                    .query_row([thread_id], |row| row.get::<_, i64>(0))?
                    .max(0) as usize;
                for (display_tag, tag_key) in add_tags {
                    if current_count >= MAX_TAGS_PER_THREAD {
                        break;
                    }
                    let inserted = tx
                        .prepare_cached(
                            "INSERT OR IGNORE INTO thread_tags (thread_id, tag, tag_key, created_at)
                             VALUES (?1, ?2, ?3, ?4)",
                        )?
                        .execute(params![thread_id, display_tag, tag_key, now_ms])?;
                    if inserted > 0 {
                        current_count += 1;
                    }
                }
            }
            updated_ids.push(thread_id);
        }
        tx.commit()?;

        let mut threads = Vec::with_capacity(updated_ids.len());
        for thread_id in updated_ids {
            if let Ok(thread) = self.thread(thread_id) {
                threads.push(thread);
            }
        }
        Ok(threads)
    }
}
