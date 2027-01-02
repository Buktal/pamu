//! SQLite persistence for per-thread Lexical composer drafts (`thread_drafts`), enforcing the
//! 256 KiB UTF-8 payload bound (reserving bounded 64 KiB metadata budget for `references` and
//! `skills` before truncating `prompt`, and clearing `rich_prompt_json` whenever truncated)
//! and bounded 64-thread LRU eviction ordered by `updated_at ASC`.

use pamu_provider_api::{SkillReference, WorkspaceReference};
use rusqlite::{OptionalExtension, Row, params};
use uuid::Uuid;

use crate::{
    RuntimeError, error::RuntimeCoreError, model::ThreadDraftRecord, storage::Store,
    support::normalize_and_strip_turn_skills,
};

/// Maximum UTF-8 byte footprint allowed for one persisted thread draft (`256 KiB`).
pub const MAX_THREAD_DRAFT_BYTES: usize = 256 * 1024;

/// Maximum UTF-8 byte budget reserved for structured references and skills before body truncation (`64 KiB`).
pub const MAX_THREAD_DRAFT_METADATA_BYTES: usize = 64 * 1024;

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
    skills: Vec<SkillReference>,
    skills_json: String,
    is_truncated: bool,
}

/// Fits the largest JSON-encoded prefix of `items` within `max_bytes`, counting `0` bytes for empty slices.
fn fit_bounded_json_prefix<T: serde::Serialize + Clone>(
    items: &[T],
    max_bytes: usize,
) -> Result<(Vec<T>, String, usize, bool), rusqlite::Error> {
    if items.is_empty() {
        return Ok((Vec::new(), "[]".to_string(), 0, false));
    }
    if max_bytes < 2 {
        return Ok((Vec::new(), "[]".to_string(), 0, true));
    }
    let encoded = serde_json::to_string(items)
        .map_err(|err| rusqlite::Error::ToSqlConversionFailure(Box::new(err)))?;
    if encoded.len() <= max_bytes {
        let len = encoded.len();
        return Ok((items.to_vec(), encoded, len, false));
    }

    let mut kept = Vec::new();
    let mut json = String::with_capacity(max_bytes.min(4096));
    json.push('[');
    for item in items {
        let piece = serde_json::to_string(item)
            .map_err(|err| rusqlite::Error::ToSqlConversionFailure(Box::new(err)))?;
        let sep = usize::from(!kept.is_empty());
        if json.len() + sep + piece.len() + 1 > max_bytes {
            break;
        }
        if sep == 1 {
            json.push(',');
        }
        json.push_str(&piece);
        kept.push(item.clone());
    }
    if kept.is_empty() {
        return Ok((Vec::new(), "[]".to_string(), 0, true));
    }
    json.push(']');
    let len = json.len();
    Ok((kept, json, len, true))
}

/// Enforces `MAX_THREAD_DRAFT_BYTES` by reserving bounded metadata budget for `references` and
/// `skills` first, truncating `prompt` into remaining bytes, and clearing `rich_prompt_json` on truncation.
fn sanitize_draft_payload<'a>(
    prompt: &'a str,
    rich_prompt_json: Option<&'a str>,
    references: &'a [WorkspaceReference],
    skills: &[SkillReference],
) -> Result<SanitizedDraftPayload<'a>, rusqlite::Error> {
    let reserved_metadata_cap = MAX_THREAD_DRAFT_METADATA_BYTES.min(MAX_THREAD_DRAFT_BYTES / 2);
    let metadata_budget = reserved_metadata_cap
        .max(MAX_THREAD_DRAFT_BYTES.saturating_sub(prompt.len()))
        .min(MAX_THREAD_DRAFT_BYTES);

    let (kept_refs, refs_json, refs_bytes, dropped_refs) =
        fit_bounded_json_prefix(references, metadata_budget)?;
    let mut normalized_skills = skills.to_vec();
    normalize_and_strip_turn_skills(&mut normalized_skills);
    let (kept_skills, skills_json, skills_bytes, dropped_skills) = fit_bounded_json_prefix(
        &normalized_skills,
        metadata_budget.saturating_sub(refs_bytes),
    )?;

    let prompt_budget = MAX_THREAD_DRAFT_BYTES.saturating_sub(refs_bytes + skills_bytes);
    let (bounded_prompt, text_truncated) = truncate_utf8_to_bytes(prompt, prompt_budget);
    let total_bytes = bounded_prompt.len() + refs_bytes + skills_bytes;

    let non_empty_rich = rich_prompt_json.filter(|rich| !rich.is_empty());
    let kept_rich = if text_truncated || dropped_refs || dropped_skills {
        None
    } else {
        non_empty_rich
            .filter(|rich| total_bytes.saturating_add(rich.len()) <= MAX_THREAD_DRAFT_BYTES)
    };
    let dropped_rich = non_empty_rich.is_some() && kept_rich.is_none();

    Ok(SanitizedDraftPayload {
        prompt: bounded_prompt,
        rich_prompt_json: kept_rich,
        references: kept_refs,
        references_json: refs_json,
        skills: kept_skills,
        skills_json,
        is_truncated: text_truncated || dropped_refs || dropped_skills || dropped_rich,
    })
}

impl Store {
    /// Loads the persisted thread draft for `thread_id`, if present.
    pub fn get_thread_draft(
        &self,
        thread_id: Uuid,
    ) -> Result<Option<ThreadDraftRecord>, RuntimeError> {
        let mut stmt = self.connection.prepare_cached(
            "SELECT thread_id, prompt, rich_prompt_json, references_json, skills_json, is_truncated, updated_at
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
        skills: &[SkillReference],
        updated_at: i64,
    ) -> Result<ThreadDraftRecord, RuntimeError> {
        let sanitized = sanitize_draft_payload(prompt, rich_prompt_json, references, skills)?;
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
                "INSERT INTO thread_drafts (thread_id, prompt, rich_prompt_json, references_json, skills_json, is_truncated, updated_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?)
                 ON CONFLICT(thread_id) DO UPDATE SET
                     prompt = excluded.prompt,
                     rich_prompt_json = excluded.rich_prompt_json,
                     references_json = excluded.references_json,
                     skills_json = excluded.skills_json,
                     is_truncated = excluded.is_truncated,
                     updated_at = excluded.updated_at",
            )?;
            upsert.execute(params![
                thread_id,
                sanitized.prompt,
                sanitized.rich_prompt_json,
                sanitized.references_json,
                sanitized.skills_json,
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
            skills: sanitized.skills,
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
    let skills_json: String = row.get(4)?;
    let mut skills: Vec<SkillReference> = serde_json::from_str(&skills_json)
        .map_err(|_| rusqlite::types::FromSqlError::InvalidType)?;
    normalize_and_strip_turn_skills(&mut skills);
    Ok(ThreadDraftRecord {
        thread_id: row.get(0)?,
        prompt: row.get(1)?,
        rich_prompt_json: row.get(2)?,
        references,
        skills,
        is_truncated: row.get::<_, i64>(5)? != 0,
        updated_at: row.get(6)?,
    })
}
