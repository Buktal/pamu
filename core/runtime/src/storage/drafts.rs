//! SQLite persistence for per-thread Lexical composer drafts (`thread_drafts`), enforcing the
//! 256 KiB UTF-8 payload bound (degrading oversized rich documents to bounded plain text) and
//! bounded 64-thread LRU eviction ordered by `updated_at ASC`.

use pamu_provider_api::WorkspaceReference;
use rusqlite::{OptionalExtension, Row, params};
use uuid::Uuid;

use crate::{RuntimeError, error::RuntimeCoreError, model::ThreadDraftRecord, storage::Store};

/// Maximum UTF-8 byte footprint allowed for one persisted thread draft (`256 KiB`).
pub const MAX_THREAD_DRAFT_BYTES: usize = 256 * 1024;

/// Maximum number of per-thread drafts retained in `thread_drafts` before LRU eviction.
pub const MAX_THREAD_DRAFTS: usize = 64;

/// Truncates `raw` on a valid UTF-8 scalar boundary not exceeding `max_bytes`.
fn truncate_utf8_to_bytes(raw: &str, max_bytes: usize) -> (&str, bool) {
    if raw.len() <= max_bytes {
        return (raw, false);
    }
    (&raw[..raw.floor_char_boundary(max_bytes)], true)
}

/// Bounded draft payload ready for SQLite persistence and DTO echo.
struct SanitizedDraftPayload<'a> {
    prompt: &'a str,
    rich_prompt_json: Option<&'a str>,
    references: Vec<WorkspaceReference>,
    references_json: String,
    is_truncated: bool,
}

/// Enforces `MAX_THREAD_DRAFT_BYTES` across plain prompt, optional Lexical JSON, and serialized references.
fn sanitize_draft_payload<'a>(
    prompt: &'a str,
    rich_prompt_json: Option<&'a str>,
    references: &'a [WorkspaceReference],
) -> Result<SanitizedDraftPayload<'a>, rusqlite::Error> {
    let (bounded_prompt, text_truncated) = truncate_utf8_to_bytes(prompt, MAX_THREAD_DRAFT_BYTES);
    let mut total_bytes = bounded_prompt.len();

    let (kept_refs, refs_json, dropped_refs) = if references.is_empty() {
        (Vec::new(), "[]".to_string(), false)
    } else {
        let encoded_refs = serde_json::to_string(references)
            .map_err(|err| rusqlite::Error::ToSqlConversionFailure(Box::new(err)))?;
        if total_bytes.saturating_add(encoded_refs.len()) <= MAX_THREAD_DRAFT_BYTES {
            total_bytes += encoded_refs.len();
            (references.to_vec(), encoded_refs, false)
        } else {
            (Vec::new(), "[]".to_string(), true)
        }
    };
    let kept_rich = rich_prompt_json
        .filter(|rich| total_bytes.saturating_add(rich.len()) <= MAX_THREAD_DRAFT_BYTES);
    let dropped_rich = rich_prompt_json.is_some() && kept_rich.is_none();

    Ok(SanitizedDraftPayload {
        prompt: bounded_prompt,
        rich_prompt_json: kept_rich,
        references: kept_refs,
        references_json: refs_json,
        is_truncated: text_truncated || dropped_rich || dropped_refs,
    })
}

impl Store {
    /// Loads the persisted thread draft for `thread_id`, if present.
    pub fn get_thread_draft(
        &self,
        thread_id: Uuid,
    ) -> Result<Option<ThreadDraftRecord>, RuntimeError> {
        let mut stmt = self.connection.prepare_cached(
            "SELECT thread_id, prompt, rich_prompt_json, references_json, is_truncated, updated_at
             FROM thread_drafts
             WHERE thread_id = ?",
        )?;
        Ok(stmt.query_row([thread_id], read_thread_draft).optional()?)
    }

    /// Inserts or updates the thread draft for `thread_id`, enforcing 256 KiB bounding and 64-entry LRU eviction.
    pub fn upsert_thread_draft(
        &mut self,
        thread_id: Uuid,
        prompt: &str,
        rich_prompt_json: Option<&str>,
        references: &[WorkspaceReference],
        updated_at: i64,
    ) -> Result<ThreadDraftRecord, RuntimeError> {
        let sanitized = sanitize_draft_payload(prompt, rich_prompt_json, references)?;
        let tx = self.write_tx()?;
        let exists: Option<Uuid> = {
            let mut stmt = tx.prepare_cached("SELECT id FROM threads WHERE id = ?")?;
            stmt.query_row([thread_id], |row| row.get(0)).optional()?
        };
        if exists.is_none() {
            return Err(RuntimeError::Core(RuntimeCoreError::ThreadNotFound));
        }

        {
            let mut upsert = tx.prepare_cached(
                "INSERT INTO thread_drafts (thread_id, prompt, rich_prompt_json, references_json, is_truncated, updated_at)
                 VALUES (?, ?, ?, ?, ?, ?)
                 ON CONFLICT(thread_id) DO UPDATE SET
                     prompt = excluded.prompt,
                     rich_prompt_json = excluded.rich_prompt_json,
                     references_json = excluded.references_json,
                     is_truncated = excluded.is_truncated,
                     updated_at = excluded.updated_at",
            )?;
            upsert.execute(params![
                thread_id,
                sanitized.prompt,
                sanitized.rich_prompt_json,
                sanitized.references_json,
                i64::from(sanitized.is_truncated),
                updated_at,
            ])?;
        }

        evict_excess_thread_drafts(&tx)?;
        tx.commit()?;

        Ok(ThreadDraftRecord {
            thread_id,
            prompt: sanitized.prompt.to_string(),
            rich_prompt_json: sanitized.rich_prompt_json.map(str::to_string),
            references: sanitized.references,
            is_truncated: sanitized.is_truncated,
            updated_at,
        })
    }

    /// Deletes any persisted thread draft for `thread_id`, returning whether a row was removed.
    pub fn delete_thread_draft(&mut self, thread_id: Uuid) -> Result<bool, RuntimeError> {
        let tx = self.write_tx()?;
        let removed = {
            let mut stmt = tx.prepare_cached("DELETE FROM thread_drafts WHERE thread_id = ?")?;
            stmt.execute([thread_id])?
        };
        tx.commit()?;
        Ok(removed > 0)
    }
}

/// Evicts oldest drafts ordered by `updated_at ASC` whenever count exceeds `MAX_THREAD_DRAFTS`.
fn evict_excess_thread_drafts(tx: &rusqlite::Transaction<'_>) -> Result<(), rusqlite::Error> {
    let mut del = tx.prepare_cached(
        "DELETE FROM thread_drafts
         WHERE thread_id IN (
             SELECT thread_id
             FROM thread_drafts
             ORDER BY updated_at DESC, thread_id DESC
             LIMIT -1 OFFSET ?
         )",
    )?;
    del.execute([MAX_THREAD_DRAFTS as i64])?;
    Ok(())
}

/// Decodes one `thread_drafts` query row into `ThreadDraftRecord`.
fn read_thread_draft(row: &Row<'_>) -> rusqlite::Result<ThreadDraftRecord> {
    let references_json: String = row.get(3)?;
    let references: Vec<WorkspaceReference> = serde_json::from_str(&references_json)
        .map_err(|_| rusqlite::types::FromSqlError::InvalidType)?;
    Ok(ThreadDraftRecord {
        thread_id: row.get(0)?,
        prompt: row.get(1)?,
        rich_prompt_json: row.get(2)?,
        references,
        is_truncated: row.get::<_, i64>(4)? != 0,
        updated_at: row.get(5)?,
    })
}
