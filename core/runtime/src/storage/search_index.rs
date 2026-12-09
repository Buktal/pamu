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

/// Creates the `thread_search_docs` mapping table and contentless FTS5 `trigram` virtual table.
pub(crate) fn create_search_index_schema(tx: &Transaction<'_>) -> Result<(), rusqlite::Error> {
    tx.execute_batch(
        "CREATE TABLE thread_search_docs (
             doc_id INTEGER PRIMARY KEY AUTOINCREMENT,
             thread_id BLOB NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
             turn_id BLOB,
             doc_kind TEXT NOT NULL CHECK (doc_kind IN ('title', 'prompt', 'assistant'))
         );
         CREATE INDEX idx_thread_search_docs_thread ON thread_search_docs(thread_id);
         CREATE UNIQUE INDEX idx_thread_search_docs_title
             ON thread_search_docs(thread_id) WHERE doc_kind = 'title';
         CREATE UNIQUE INDEX idx_thread_search_docs_turn
             ON thread_search_docs(thread_id, turn_id, doc_kind) WHERE turn_id IS NOT NULL;
         CREATE VIRTUAL TABLE thread_search_fts USING fts5(
             body,
             content='',
             contentless_delete=1,
             tokenize='trigram'
         );",
    )
}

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
            tx.execute("DELETE FROM thread_search_fts WHERE rowid = ?", [doc_id])?;
            tx.execute(
                "INSERT INTO thread_search_fts(rowid, body) VALUES (?, ?)",
                params![doc_id, body],
            )?;
        }
        (Some(doc_id), None) => {
            tx.execute("DELETE FROM thread_search_fts WHERE rowid = ?", [doc_id])?;
            tx.execute("DELETE FROM thread_search_docs WHERE doc_id = ?", [doc_id])?;
        }
        (None, Some(body)) => {
            tx.execute(
                "INSERT INTO thread_search_docs (thread_id, turn_id, doc_kind) VALUES (?, ?, ?)",
                params![thread_id, turn_id, doc_kind],
            )?;
            let doc_id = tx.last_insert_rowid();
            tx.execute(
                "INSERT INTO thread_search_fts(rowid, body) VALUES (?, ?)",
                params![doc_id, body],
            )?;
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
        .query_row(
            "SELECT doc_id FROM thread_search_docs WHERE thread_id = ? AND doc_kind = ?",
            params![thread_id, DOC_KIND_TITLE],
            |row| row.get(0),
        )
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
        .query_row(
            "SELECT doc_id FROM thread_search_docs WHERE thread_id = ? AND turn_id = ? AND doc_kind = ?",
            params![thread_id, turn_id, doc_kind],
            |row| row.get(0),
        )
        .optional()?;
    let trimmed = Some(text.trim()).filter(|value| !value.is_empty());
    upsert_doc_fts_entry(tx, existing, thread_id, Some(turn_id), doc_kind, trimmed)
}

/// Deletes all FTS5 postings and document mappings belonging to `thread_id` before removing the thread.
pub(crate) fn delete_thread_index(
    tx: &Transaction<'_>,
    thread_id: Uuid,
) -> Result<(), rusqlite::Error> {
    let mut stmt = tx.prepare("SELECT doc_id FROM thread_search_docs WHERE thread_id = ?")?;
    let doc_ids: Vec<i64> = stmt
        .query_map([thread_id], |row| row.get(0))?
        .collect::<Result<_, _>>()?;
    drop(stmt);

    if !doc_ids.is_empty() {
        let mut del_fts = tx.prepare("DELETE FROM thread_search_fts WHERE rowid = ?")?;
        for doc_id in doc_ids {
            del_fts.execute([doc_id])?;
        }
        tx.execute(
            "DELETE FROM thread_search_docs WHERE thread_id = ?",
            [thread_id],
        )?;
    }
    Ok(())
}

/// Extracts concatenated assistant prose for a turn, preferring `assistant_text` items over legacy `response`.
pub(crate) fn extract_assistant_text_for_turn(
    conn: &Connection,
    thread_id: Uuid,
    turn_id: Uuid,
    fallback_response: &str,
) -> Result<String, rusqlite::Error> {
    let mut stmt = conn.prepare(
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

/// Backfills the FTS5 index once during v4 migration for all existing threads and turns.
pub(crate) fn backfill_v4_index(tx: &Transaction<'_>) -> Result<(), rusqlite::Error> {
    let mut title_stmt = tx.prepare("SELECT id, title FROM threads WHERE title IS NOT NULL")?;
    let titles: Vec<(Uuid, String)> = title_stmt
        .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?
        .collect::<Result<_, _>>()?;
    drop(title_stmt);
    for (thread_id, title) in titles {
        upsert_title_index(tx, thread_id, Some(&title))?;
    }

    let mut turn_stmt =
        tx.prepare("SELECT thread_id, id, prompt, response FROM turns ORDER BY rowid ASC")?;
    let turns: Vec<(Uuid, Uuid, String, String)> = turn_stmt
        .query_map([], |row| {
            Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?))
        })?
        .collect::<Result<_, _>>()?;
    drop(turn_stmt);

    for (thread_id, turn_id, prompt, response) in turns {
        upsert_turn_doc_index(tx, thread_id, turn_id, DOC_KIND_PROMPT, &prompt)?;
        let assistant = extract_assistant_text_for_turn(tx, thread_id, turn_id, &response)?;
        upsert_turn_doc_index(tx, thread_id, turn_id, DOC_KIND_ASSISTANT, &assistant)?;
    }
    Ok(())
}
