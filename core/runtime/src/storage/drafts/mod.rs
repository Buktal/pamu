//! SQLite persistence for per-thread Lexical composer drafts (`composer_drafts`), enforcing the
//! 256 KiB UTF-8 payload bound (degrading oversized rich documents to bounded plain text) and
//! bounded 64-thread LRU eviction ordered by `updated_at ASC`.

use rusqlite::{OptionalExtension, Row, params};
use uuid::Uuid;

use crate::{RuntimeError, error::RuntimeCoreError};

use super::Store;

/// Maximum UTF-8 byte footprint allowed for one persisted composer draft (`256 KiB`).
pub const COMPOSER_DRAFT_MAX_BYTES: usize = 256 * 1024;

/// Maximum number of per-thread drafts retained in `composer_drafts` before LRU eviction.
pub const MAX_COMPOSER_DRAFTS: usize = 64;

/// Persisted composer draft row for one thread.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct StoredComposerDraft {
    pub thread_id: Uuid,
    pub text: String,
    pub rich_doc_json: Option<String>,
    pub references_json: Option<String>,
    pub truncated: bool,
    pub updated_at: i64,
}

/// Truncates `raw` on a valid UTF-8 scalar boundary not exceeding `max_bytes`.
fn truncate_utf8_to_bytes(raw: &str, max_bytes: usize) -> (&str, bool) {
    if raw.len() <= max_bytes {
        return (raw, false);
    }
    let mut end = max_bytes.min(raw.len());
    while end > 0 && !raw.is_char_boundary(end) {
        end -= 1;
    }
    (&raw[..end], true)
}

/// Enforces `COMPOSER_DRAFT_MAX_BYTES` across plain text, optional Lexical JSON, and references JSON.
fn sanitize_draft_payload<'a>(
    text: &'a str,
    rich_doc_json: Option<&'a str>,
    references_json: Option<&'a str>,
) -> (&'a str, Option<&'a str>, Option<&'a str>, bool) {
    let (bounded_text, text_truncated) = truncate_utf8_to_bytes(text, COMPOSER_DRAFT_MAX_BYTES);
    let mut total_bytes = bounded_text.len();

    let kept_refs = references_json.filter(|refs| {
        if total_bytes.saturating_add(refs.len()) <= COMPOSER_DRAFT_MAX_BYTES {
            total_bytes += refs.len();
            true
        } else {
            false
        }
    });
    let kept_rich = rich_doc_json
        .filter(|rich| total_bytes.saturating_add(rich.len()) <= COMPOSER_DRAFT_MAX_BYTES);

    let dropped_rich = rich_doc_json.is_some() && kept_rich.is_none();
    let dropped_refs = references_json.is_some() && kept_refs.is_none();
    (
        bounded_text,
        kept_rich,
        kept_refs,
        text_truncated || dropped_rich || dropped_refs,
    )
}

impl Store {
    /// Loads the persisted composer draft for `thread_id`, if present.
    pub fn get_composer_draft(
        &self,
        thread_id: Uuid,
    ) -> Result<Option<StoredComposerDraft>, RuntimeError> {
        let mut stmt = self.connection.prepare_cached(
            "SELECT thread_id, text, rich_doc_json, references_json, truncated, updated_at
             FROM composer_drafts
             WHERE thread_id = ?",
        )?;
        Ok(stmt
            .query_row([thread_id], read_composer_draft)
            .optional()?)
    }

    /// Inserts or updates the composer draft for `thread_id`, enforcing 256 KiB bounding and 64-entry LRU eviction.
    pub fn upsert_composer_draft(
        &mut self,
        thread_id: Uuid,
        text: &str,
        rich_doc_json: Option<&str>,
        references_json: Option<&str>,
        updated_at: i64,
    ) -> Result<StoredComposerDraft, RuntimeError> {
        let (bounded_text, kept_rich, kept_refs, truncated) =
            sanitize_draft_payload(text, rich_doc_json, references_json);
        let tx = self.connection.transaction()?;
        let exists: Option<Uuid> = {
            let mut stmt = tx.prepare_cached("SELECT id FROM threads WHERE id = ?")?;
            stmt.query_row([thread_id], |row| row.get(0)).optional()?
        };
        if exists.is_none() {
            return Err(RuntimeError::Core(RuntimeCoreError::ThreadNotFound));
        }

        {
            let mut upsert = tx.prepare_cached(
                "INSERT INTO composer_drafts (thread_id, text, rich_doc_json, references_json, truncated, updated_at)
                 VALUES (?, ?, ?, ?, ?, ?)
                 ON CONFLICT(thread_id) DO UPDATE SET
                     text = excluded.text,
                     rich_doc_json = excluded.rich_doc_json,
                     references_json = excluded.references_json,
                     truncated = excluded.truncated,
                     updated_at = excluded.updated_at",
            )?;
            upsert.execute(params![
                thread_id,
                bounded_text,
                kept_rich,
                kept_refs,
                i64::from(truncated),
                updated_at,
            ])?;
        }

        evict_excess_composer_drafts(&tx)?;
        tx.commit()?;
        self.record_write_tx();

        Ok(StoredComposerDraft {
            thread_id,
            text: bounded_text.to_string(),
            rich_doc_json: kept_rich.map(str::to_string),
            references_json: kept_refs.map(str::to_string),
            truncated,
            updated_at,
        })
    }

    /// Deletes any persisted composer draft for `thread_id`, returning whether a row was removed.
    pub fn delete_composer_draft(&mut self, thread_id: Uuid) -> Result<bool, RuntimeError> {
        let tx = self.connection.transaction()?;
        let removed = {
            let mut stmt = tx.prepare_cached("DELETE FROM composer_drafts WHERE thread_id = ?")?;
            stmt.execute([thread_id])?
        };
        tx.commit()?;
        self.record_write_tx();
        Ok(removed > 0)
    }
}

/// Evicts oldest drafts ordered by `updated_at ASC` whenever count exceeds `MAX_COMPOSER_DRAFTS`.
fn evict_excess_composer_drafts(tx: &rusqlite::Transaction<'_>) -> Result<(), rusqlite::Error> {
    let mut del = tx.prepare_cached(
        "DELETE FROM composer_drafts
         WHERE thread_id IN (
             SELECT thread_id
             FROM composer_drafts
             ORDER BY updated_at DESC, thread_id DESC
             LIMIT -1 OFFSET ?
         )",
    )?;
    del.execute([MAX_COMPOSER_DRAFTS as i64])?;
    Ok(())
}

/// Decodes one `composer_drafts` query row into `StoredComposerDraft`.
fn read_composer_draft(row: &Row<'_>) -> rusqlite::Result<StoredComposerDraft> {
    Ok(StoredComposerDraft {
        thread_id: row.get(0)?,
        text: row.get(1)?,
        rich_doc_json: row.get(2)?,
        references_json: row.get(3)?,
        truncated: row.get::<_, i64>(4)? != 0,
        updated_at: row.get(5)?,
    })
}
