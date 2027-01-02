//! Persistent custom thread tags (`thread_tags`) with trimming, 32-character cap,
//! per-thread case-insensitive deduplication, and single/batch update helpers.

use std::collections::{HashMap, HashSet};

use rusqlite::{OptionalExtension, params};
use uuid::Uuid;

use crate::{RuntimeError, model::Thread, storage::Store};

/// Maximum Unicode scalar length allowed for a single custom thread tag label.
pub const MAX_THREAD_TAG_CHARS: usize = 32;

/// Maximum distinct custom tags persisted simultaneously on a single thread.
pub const MAX_TAGS_PER_THREAD: usize = 16;

/// Trims whitespace, strips leading `#`, collapses internal spaces, and validates a tag label.
/// Returns `(lowercase_dedupe_key, normalized_display_label)` or `None` when empty or over 32 chars.
pub(crate) fn normalize_thread_tag(raw: &str) -> Option<(String, String)> {
    let trimmed = raw.trim().trim_start_matches('#').trim();
    if trimmed.is_empty() {
        return None;
    }
    let collapsed = trimmed.split_whitespace().collect::<Vec<_>>().join(" ");
    if collapsed.is_empty() || collapsed.chars().count() > MAX_THREAD_TAG_CHARS {
        return None;
    }
    let key = collapsed.to_lowercase();
    if key.chars().count() > MAX_THREAD_TAG_CHARS {
        return None;
    }
    Some((key, collapsed))
}

/// Deduplicates `raw_tags` case-insensitively in insertion order while respecting `MAX_TAGS_PER_THREAD`.
pub(crate) fn normalize_thread_tags(raw_tags: &[String]) -> Vec<(String, String)> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for raw in raw_tags {
        let Some((key, label)) = normalize_thread_tag(raw) else {
            continue;
        };
        if seen.insert(key.clone()) {
            out.push((key, label));
            if out.len() >= MAX_TAGS_PER_THREAD {
                break;
            }
        }
    }
    out
}

impl Store {
    /// Lists custom tag display labels for one thread ordered by creation time then key.
    pub fn list_thread_tags(&self, thread_id: Uuid) -> Result<Vec<String>, RuntimeError> {
        let mut stmt = self.connection.prepare_cached(
            "SELECT tag_label FROM thread_tags WHERE thread_id = ?1 ORDER BY created_at ASC, tag_key ASC",
        )?;
        let tags = stmt
            .query_map([thread_id], |row| row.get::<_, String>(0))?
            .collect::<Result<Vec<_>, _>>()?;
        Ok(tags)
    }

    /// Loads custom tag display labels for all threads in `thread_ids` in a single query.
    pub(crate) fn load_tags_for_threads(
        &self,
        thread_ids: &[Uuid],
    ) -> Result<HashMap<Uuid, Vec<String>>, RuntimeError> {
        let mut map: HashMap<Uuid, Vec<String>> = HashMap::new();
        if thread_ids.is_empty() {
            return Ok(map);
        }
        let mut stmt = self.connection.prepare_cached(
            "SELECT thread_id, tag_label FROM thread_tags ORDER BY created_at ASC, tag_key ASC",
        )?;
        let target_set: HashSet<Uuid> = thread_ids.iter().copied().collect();
        let mut rows = stmt.query([])?;
        while let Some(row) = rows.next()? {
            let tid: Uuid = row.get(0)?;
            if target_set.contains(&tid) {
                map.entry(tid).or_default().push(row.get(1)?);
            }
        }
        Ok(map)
    }

    /// Replaces all custom tags on `thread_id` with normalized, case-insensitively deduplicated `tags`.
    pub fn set_thread_tags(
        &mut self,
        thread_id: Uuid,
        tags: &[String],
        now_ms: i64,
    ) -> Result<Thread, RuntimeError> {
        let normalized = normalize_thread_tags(tags);
        let tx = self.write_tx()?;
        let exists: Option<Uuid> = tx
            .query_row(
                "SELECT id FROM threads WHERE id = ?1",
                [thread_id],
                |row| row.get(0),
            )
            .optional()?;
        if exists.is_none() {
            return Err(RuntimeError::Core(
                crate::error::RuntimeCoreError::ThreadNotFound,
            ));
        }
        tx.execute("DELETE FROM thread_tags WHERE thread_id = ?1", [thread_id])?;
        for (idx, (key, label)) in normalized.iter().enumerate() {
            tx.execute(
                "INSERT INTO thread_tags (thread_id, tag_key, tag_label, created_at)
                 VALUES (?1, ?2, ?3, ?4)",
                params![thread_id, key, label, now_ms.saturating_add(idx as i64)],
            )?;
        }
        tx.commit()?;
        self.thread(thread_id)
    }

    /// Applies `add_tags` and `remove_tags` across all existing `thread_ids` in one transaction.
    /// Missing thread IDs are returned in `skipped_ids` without aborting the batch.
    pub fn batch_update_thread_tags(
        &mut self,
        thread_ids: &[Uuid],
        add_tags: &[String],
        remove_tags: &[String],
        now_ms: i64,
    ) -> Result<(Vec<Uuid>, Vec<Uuid>), RuntimeError> {
        let to_add = normalize_thread_tags(add_tags);
        let to_remove: Vec<String> = normalize_thread_tags(remove_tags)
            .into_iter()
            .map(|(key, _)| key)
            .collect();

        let tx = self.write_tx()?;
        let mut updated_ids = Vec::new();
        let mut skipped_ids = Vec::new();
        let mut seen = HashSet::new();

        for &thread_id in thread_ids {
            if !seen.insert(thread_id) {
                continue;
            }
            let exists: Option<Uuid> = tx
                .query_row(
                    "SELECT id FROM threads WHERE id = ?1",
                    [thread_id],
                    |row| row.get(0),
                )
                .optional()?;
            if exists.is_none() {
                skipped_ids.push(thread_id);
                continue;
            }
            for key in &to_remove {
                tx.execute(
                    "DELETE FROM thread_tags WHERE thread_id = ?1 AND tag_key = ?2",
                    params![thread_id, key],
                )?;
            }
            if !to_add.is_empty() {
                let mut current_count: i64 = tx.query_row(
                    "SELECT COUNT(*) FROM thread_tags WHERE thread_id = ?1",
                    [thread_id],
                    |row| row.get(0),
                )?;
                for (idx, (key, label)) in to_add.iter().enumerate() {
                    let already_has: i64 = tx.query_row(
                        "SELECT COUNT(1) FROM thread_tags WHERE thread_id = ?1 AND tag_key = ?2",
                        params![thread_id, key],
                        |row| row.get(0),
                    )?;
                    if already_has > 0 {
                        continue;
                    }
                    if current_count as usize >= MAX_TAGS_PER_THREAD {
                        break;
                    }
                    tx.execute(
                        "INSERT INTO thread_tags (thread_id, tag_key, tag_label, created_at)
                         VALUES (?1, ?2, ?3, ?4)",
                        params![thread_id, key, label, now_ms.saturating_add(idx as i64)],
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
