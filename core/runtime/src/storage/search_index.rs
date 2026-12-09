//! Manages the contentless SQLite FTS5 `trigram` search index for thread titles, user prompts,
//! and assistant responses (ADR 0005). Excludes raw tool outputs, reasoning, plans, and failures.

use rusqlite::{Connection, OptionalExtension, Transaction, params};
use uuid::Uuid;

use crate::model::TurnItem;

/// Document kind tag persisted in `thread_search_docs` for thread titles.
pub(crate) const DOC_KIND_TITLE: &str = "title";

/// Document kind tag persisted in `thread_search_docs` for user turn prompts.
pub(crate) const DOC_KIND_PROMPT: &str = "prompt";

/// Document kind tag persisted in `thread_search_docs` for assistant response prose.
pub(crate) const DOC_KIND_ASSISTANT: &str = "assistant";

/// Synchronizes one mapping row in `thread_search_docs` and its contentless FTS5 posting.
fn upsert_doc_fts_entry(
    tx: &Transaction<'_>,
    existing_doc_id: Option<i64>,
    thread_id: Uuid,
    turn_id: Option<Uuid>,
    doc_kind: &str,
    trimmed_body: Option<&str>,
) -> Result<(), rusqlite::Error> {
    match (existing_doc_id, trimmed_body) {
        (Some(doc_id), Some(body)) => {
            tx.prepare_cached("DELETE FROM thread_search_fts WHERE rowid = ?")?
                .execute([doc_id])?;
            tx.prepare_cached("INSERT INTO thread_search_fts(rowid, body) VALUES (?, ?)")?
                .execute(params![doc_id, body])?;
        }
        (Some(doc_id), None) => {
            // `trg_thread_search_docs_ad` automatically cleans `thread_search_fts` for this rowid.
            tx.prepare_cached("DELETE FROM thread_search_docs WHERE doc_id = ?")?
                .execute([doc_id])?;
        }
        (None, Some(body)) => {
            tx.prepare_cached(
                "INSERT INTO thread_search_docs (thread_id, turn_id, doc_kind) VALUES (?, ?, ?)",
            )?
            .execute(params![thread_id, turn_id, doc_kind])?;
            let doc_id = tx.last_insert_rowid();
            tx.prepare_cached("INSERT INTO thread_search_fts(rowid, body) VALUES (?, ?)")?
                .execute(params![doc_id, body])?;
        }
        (None, None) => {}
    }
    Ok(())
}

/// Upserts or clears the indexed title document for `thread_id` inside an active transaction.
pub(crate) fn upsert_title_index(
    tx: &Transaction<'_>,
    thread_id: Uuid,
    title: Option<&str>,
) -> Result<(), rusqlite::Error> {
    let existing: Option<i64> = tx
        .prepare_cached(
            "SELECT doc_id FROM thread_search_docs WHERE thread_id = ? AND doc_kind = ?",
        )?
        .query_row(params![thread_id, DOC_KIND_TITLE], |row| row.get(0))
        .optional()?;
    let trimmed = title.map(str::trim).filter(|text| !text.is_empty());
    upsert_doc_fts_entry(tx, existing, thread_id, None, DOC_KIND_TITLE, trimmed)
}

/// Upserts or clears one turn-scoped indexed document (`prompt` or `assistant`) inside a transaction.
pub(crate) fn upsert_turn_doc_index(
    tx: &Transaction<'_>,
    thread_id: Uuid,
    turn_id: Uuid,
    doc_kind: &str,
    text: &str,
) -> Result<(), rusqlite::Error> {
    let existing: Option<i64> = tx
        .prepare_cached(
            "SELECT doc_id FROM thread_search_docs WHERE thread_id = ? AND turn_id = ? AND doc_kind = ?",
        )?
        .query_row(params![thread_id, turn_id, doc_kind], |row| row.get(0))
        .optional()?;
    let trimmed = Some(text.trim()).filter(|value| !value.is_empty());
    upsert_doc_fts_entry(tx, existing, thread_id, Some(turn_id), doc_kind, trimmed)
}

/// Extracts concatenated assistant prose for a turn from `assistant_text` items in `turn_items`.
pub(crate) fn extract_assistant_text_for_turn(
    conn: &Connection,
    thread_id: Uuid,
    turn_id: Uuid,
    fallback_response: &str,
) -> Result<String, rusqlite::Error> {
    let mut stmt = conn.prepare_cached(
        "SELECT payload_json FROM turn_items
         WHERE thread_id = ? AND turn_id = ? AND kind = 'assistant_text'
         ORDER BY ordinal ASC",
    )?;
    let payloads: Vec<String> = stmt
        .query_map(params![thread_id, turn_id], |row| row.get(0))?
        .collect::<Result<_, _>>()?;
    drop(stmt);

    let mut parts = Vec::new();
    for payload_json in payloads {
        if let Ok(TurnItem::AssistantText { text, .. }) =
            serde_json::from_str::<TurnItem>(&payload_json)
            && !text.trim().is_empty()
        {
            parts.push(text);
        }
    }
    if parts.is_empty() {
        Ok(fallback_response.to_string())
    } else {
        Ok(parts.join("\n"))
    }
}
