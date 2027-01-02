//! Persistent custom thread tags (`thread_tags` table) with length/count bounds,
//! whitespace trimming, case-insensitive deduplication, and batch read/write queries.

use std::collections::{HashMap, HashSet};

use rusqlite::{OptionalExtension, params};
use uuid::Uuid;

use crate::{RuntimeError, model::Thread, storage::Store};

/// Maximum Unicode character length allowed for a single custom thread tag.
pub const MAX_THREAD_TAG_CHARS: usize = 32;

/// Maximum number of distinct custom tags stored on one thread.
pub const MAX_TAGS_PER_THREAD: usize = 16;

/// Trims leading `#` and surrounding whitespace, collapses internal whitespace, and validates a tag.
/// Returns `(tag_key_lowercase, display_tag)` when valid (`1..=MAX_THREAD_TAG_CHARS`).
pub(crate) fn normalize_thread_tag(raw: &str) -> Option<(String, String)> {
    let trimmed = raw.trim().trim_start_matches('#').trim();
    let collapsed = trimmed.split_whitespace().collect::<Vec<_>>().join(" ");
    if collapsed.is_empty() || collapsed.chars().count() > MAX_THREAD_TAG_CHARS {
        return None;
    }
    let key = collapsed.to_lowercase();
    Some((key, collapsed))
}

/// Deduplicates raw tag inputs case-insensitively while preserving first-seen order and casing.
fn normalize_tag_list(raw_tags: &[String]) -> Vec<(String, String)> {
    let mut seen = HashSet::new();
    let mut normalized = Vec::new();
    for raw in raw_tags {
        if let Some((key, display)) = normalize_thread_tag(raw)
            && seen.insert(key.clone())
        {
            normalized.push((key, display));
        }
    }
    normalized
}

impl Store {
    /// Loads ordered custom tags for a single thread.
    pub(crate) fn list_thread_tags(&self, thread_id: Uuid) -> Result<Vec<String>, RuntimeError> {
        let mut stmt = self.connection.prepare_cached(
            "SELECT tag FROM thread_tags
             WHERE thread_id = ?1
             ORDER BY created_at ASC, tag_key ASC",
        )?;
        let tags = stmt
            .query_map([thread_id], |row| row.get::<_, String>(0))?
            .collect::<Result<Vec<_>, _>>()?;
        Ok(tags)
    }

    /// Loads ordered custom tags for all persisted threads in a single query and attaches them.
    pub(crate) fn attach_tags_to_threads(
        &self,
        threads: &mut [Thread],
    ) -> Result<(), RuntimeError> {
        if threads.is_empty() {
            return Ok(());
        }
        let target_ids: HashSet<Uuid> = threads.iter().map(|t| t.id).collect();
        let mut stmt = self.connection.prepare_cached(
            "SELECT thread_id, tag FROM thread_tags
             ORDER BY created_at ASC, tag_key ASC",
        )?;
        let mut by_thread: HashMap<Uuid, Vec<String>> = HashMap::new();
        let rows = stmt.query_map([], |row| {
            Ok((row.get::<_, Uuid>(0)?, row.get::<_, String>(1)?))
        })?;
        for row in rows {
            let (thread_id, tag) = row?;
            if target_ids.contains(&thread_id) {
                by_thread.entry(thread_id).or_default().push(tag);
            }
        }
        for thread in threads {
            if let Some(tags) = by_thread.remove(&thread.id) {
                thread.tags = tags;
            }
        }
        Ok(())
    }

    /// Atomically adds and removes tags across a batch of existing threads in one SQLite transaction.
    /// Returns `(updated_thread_ids, skipped_thread_ids)` without failing when some IDs are missing.
    pub(crate) fn update_thread_tags_batch(
        &mut self,
        thread_ids: &[Uuid],
        add_tags: &[String],
        remove_tags: &[String],
        now_ms: i64,
    ) -> Result<(Vec<Uuid>, Vec<Uuid>), RuntimeError> {
        let to_add = normalize_tag_list(add_tags);
        let to_remove = normalize_tag_list(remove_tags);
        let tx = self.write_tx()?;
        let mut updated_ids = Vec::new();
        let mut skipped_ids = Vec::new();

        for &thread_id in thread_ids {
            let exists: Option<Uuid> = tx
                .query_row("SELECT id FROM threads WHERE id = ?1", [thread_id], |row| {
                    row.get(0)
                })
                .optional()?;
            if exists.is_none() {
                skipped_ids.push(thread_id);
                continue;
            }
            for (tag_key, _) in &to_remove {
                tx.execute(
                    "DELETE FROM thread_tags WHERE thread_id = ?1 AND tag_key = ?2",
                    params![thread_id, tag_key],
                )?;
            }
            if !to_add.is_empty() {
                let mut current_count: i64 = tx.query_row(
                    "SELECT COUNT(*) FROM thread_tags WHERE thread_id = ?1",
                    [thread_id],
                    |row| row.get(0),
                )?;
                for (tag_key, display) in &to_add {
                    let already_present: i64 = tx.query_row(
                        "SELECT COUNT(1) FROM thread_tags WHERE thread_id = ?1 AND tag_key = ?2",
                        params![thread_id, tag_key],
                        |row| row.get(0),
                    )?;
                    if already_present > 0 {
                        continue;
                    }
                    if current_count >= MAX_TAGS_PER_THREAD as i64 {
                        break;
                    }
                    tx.execute(
                        "INSERT INTO thread_tags (thread_id, tag_key, tag, created_at)
                         VALUES (?1, ?2, ?3, ?4)",
                        params![thread_id, tag_key, display, now_ms],
                    )?;
                    current_count += 1;
                }
            }
            updated_ids.push(thread_id);
        }

        tx.commit()?;
        Ok((updated_ids, skipped_ids))
    }
}
