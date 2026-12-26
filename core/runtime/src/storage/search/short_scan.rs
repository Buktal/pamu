//! Bounded short-query (1-2 character) fallback scanning, flat cross-thread `assistant_text` loading,
//! and pre-joined candidate document evaluation for full-text thread search (ADR 0005).

use std::collections::{HashMap, HashSet};

use rusqlite::{Row, params};
use uuid::Uuid;

use crate::{RuntimeError, model::TurnItem, storage::Store};

use super::{
    index::{DOC_KIND_ASSISTANT, DOC_KIND_PROMPT, DOC_KIND_TITLE},
    matching::{
        CandidateDocRow, SearchPolicy, ThreadSearchHit, ThreadSearchMatchKind, ThreadSearchMode,
        ThreadSearchResponse, finalize_hits, match_and_build_snippet, read_candidate_doc_row,
        record_turn_hit,
    },
};

const TITLE_SCAN_SELECT: &str = "\
SELECT t.id AS thread_id, t.workspace_id,
       w.name AS workspace_name,
       t.execution_root_path AS workspace_path,
       t.title AS thread_title,
       t.updated_at AS thread_updated_at
FROM threads t
LEFT JOIN workspaces w ON w.id = t.workspace_id
WHERE t.side_chat_parent_thread_id IS NULL";

const DOC_SCAN_SELECT: &str = "\
SELECT d.id AS doc_id, d.thread_id, d.turn_id, d.doc_kind,
       t.workspace_id,
       w.name AS workspace_name,
       t.execution_root_path AS workspace_path,
       t.title AS thread_title,
       t.updated_at AS thread_updated_at,
       tu.prompt AS turn_prompt,
       tu.started_at AS turn_started_at
FROM thread_search_docs d
JOIN threads t ON t.id = d.thread_id
LEFT JOIN workspaces w ON w.id = t.workspace_id
LEFT JOIN turns tu ON tu.id = d.turn_id
WHERE d.doc_kind IN ('prompt', 'assistant')
  AND t.side_chat_parent_thread_id IS NULL";

/// Active thread title row inspected during short-query (1-2 char) scans.
struct ActiveTitleRow {
    thread_id: Uuid,
    workspace_id: Option<Uuid>,
    workspace_name: Option<String>,
    workspace_path: String,
    thread_title: Option<String>,
    thread_updated_at: i64,
}

/// Decodes one `ActiveTitleRow` from a short-scan title query.
fn read_active_title_row(row: &Row<'_>) -> rusqlite::Result<ActiveTitleRow> {
    Ok(ActiveTitleRow {
        thread_id: row.get("thread_id")?,
        workspace_id: row.get("workspace_id")?,
        workspace_name: row.get("workspace_name")?,
        workspace_path: row.get("workspace_path")?,
        thread_title: row.get("thread_title")?,
        thread_updated_at: row.get("thread_updated_at")?,
    })
}

/// Matches active thread title rows against short-query tokens and collects deduplicated title hits.
fn collect_short_title_hits(
    title_rows: Vec<ActiveTitleRow>,
    normalized: &str,
    tokens: &[&str],
    snippet_max_chars: usize,
) -> HashMap<Uuid, (i64, ThreadSearchHit)> {
    let mut title_hits = HashMap::new();
    for row in title_rows {
        let Some(title) = row.thread_title.as_deref() else {
            continue;
        };
        let Some(snippet) = match_and_build_snippet(title, normalized, tokens, snippet_max_chars)
        else {
            continue;
        };
        title_hits.insert(
            row.thread_id,
            (
                row.thread_updated_at,
                ThreadSearchHit {
                    thread_id: row.thread_id,
                    workspace_id: row.workspace_id,
                    workspace_name: row.workspace_name,
                    workspace_path: row.workspace_path,
                    thread_title: row.thread_title,
                    turn_id: None,
                    kind: ThreadSearchMatchKind::Title,
                    snippet,
                    matched_at: row.thread_updated_at,
                    thread_updated_at: row.thread_updated_at,
                },
            ),
        );
    }
    title_hits
}

impl Store {
    /// Loads up to `limit` newest thread titles using branched SQL so SQLite matches partial/prefix indexes.
    fn load_active_title_rows(
        &self,
        workspace_id: Option<Uuid>,
        include_archived: bool,
        limit: usize,
    ) -> Result<(Vec<ActiveTitleRow>, bool), RuntimeError> {
        let fetch_limit = limit.saturating_add(1) as i64;
        let mut rows: Vec<ActiveTitleRow> = match (workspace_id, include_archived) {
            (Some(ws_id), false) => self
                .connection
                .prepare_cached(&format!(
                    "{TITLE_SCAN_SELECT} AND t.workspace_id = ?1 AND t.archived_at IS NULL ORDER BY t.updated_at DESC, t.id DESC LIMIT ?2"
                ))?
                .query_map(params![ws_id, fetch_limit], read_active_title_row)?
                .collect::<Result<_, _>>()?,
            (Some(ws_id), true) => self
                .connection
                .prepare_cached(&format!(
                    "{TITLE_SCAN_SELECT} AND t.workspace_id = ?1 ORDER BY t.updated_at DESC, t.id DESC LIMIT ?2"
                ))?
                .query_map(params![ws_id, fetch_limit], read_active_title_row)?
                .collect::<Result<_, _>>()?,
            (None, false) => self
                .connection
                .prepare_cached(&format!(
                    "{TITLE_SCAN_SELECT} AND t.archived_at IS NULL ORDER BY t.updated_at DESC, t.id DESC LIMIT ?1"
                ))?
                .query_map([fetch_limit], read_active_title_row)?
                .collect::<Result<_, _>>()?,
            (None, true) => self
                .connection
                .prepare_cached(&format!(
                    "{TITLE_SCAN_SELECT} ORDER BY t.updated_at DESC, t.id DESC LIMIT ?1"
                ))?
                .query_map([fetch_limit], read_active_title_row)?
                .collect::<Result<_, _>>()?,
        };

        let capped = rows.len() > limit;
        if capped {
            rows.truncate(limit);
        }
        Ok((rows, capped))
    }

    /// Loads one keyset-paginated batch of prompt and assistant docs strictly older than `before_doc_id`.
    fn load_short_scan_doc_batch(
        &self,
        workspace_id: Option<Uuid>,
        include_archived: bool,
        before_doc_id: Option<i64>,
        batch_limit: usize,
    ) -> Result<Vec<CandidateDocRow>, RuntimeError> {
        let fetch_limit = batch_limit as i64;
        let ws_clause = if workspace_id.is_some() {
            " AND t.workspace_id = ?2"
        } else {
            ""
        };
        let archived_clause = if include_archived {
            ""
        } else {
            " AND t.archived_at IS NULL"
        };
        let cursor_clause = if before_doc_id.is_some() {
            if workspace_id.is_some() {
                " AND d.id < ?3"
            } else {
                " AND d.id < ?2"
            }
        } else {
            ""
        };
        let sql = format!(
            "{DOC_SCAN_SELECT}{archived_clause}{ws_clause}{cursor_clause} ORDER BY d.id DESC LIMIT ?1"
        );
        let mut stmt = self.connection.prepare_cached(&sql)?;
        let rows: Vec<CandidateDocRow> = match (workspace_id, before_doc_id) {
            (Some(ws_id), Some(cursor)) => stmt
                .query_map(params![fetch_limit, ws_id, cursor], read_candidate_doc_row)?
                .collect::<Result<_, _>>()?,
            (Some(ws_id), None) => stmt
                .query_map(params![fetch_limit, ws_id], read_candidate_doc_row)?
                .collect::<Result<_, _>>()?,
            (None, Some(cursor)) => stmt
                .query_map(params![fetch_limit, cursor], read_candidate_doc_row)?
                .collect::<Result<_, _>>()?,
            (None, None) => stmt
                .query_map([fetch_limit], read_candidate_doc_row)?
                .collect::<Result<_, _>>()?,
        };
        Ok(rows)
    }

    /// Scans thread titles and newest `<= short_scan_limit` message docs in 256-row keyset batches
    /// so candidate-limit exits never read `turn_items` for older untouched batches.
    pub(super) fn search_via_short_scan(
        &self,
        normalized: &str,
        tokens: &[&str],
        workspace_id: Option<Uuid>,
        include_archived: bool,
        limit: usize,
        policy: SearchPolicy,
    ) -> Result<ThreadSearchResponse, RuntimeError> {
        const SHORT_SCAN_BATCH_SIZE: usize = 256;
        let (title_rows, title_scan_capped) =
            self.load_active_title_rows(workspace_id, include_archived, policy.candidate_limit)?;
        let mut title_hits =
            collect_short_title_hits(title_rows, normalized, tokens, policy.snippet_max_chars);

        let mut turn_hits: HashMap<(Uuid, Uuid), (i64, ThreadSearchHit)> = HashMap::new();
        let mut candidate_capped = title_scan_capped;
        let mut short_scan_capped = false;
        let mut scanned_docs = 0usize;
        let mut before_doc_id: Option<i64> = None;

        while scanned_docs < policy.short_scan_limit {
            let at_candidate_cap = title_hits.len() + turn_hits.len() >= policy.candidate_limit;
            let remaining = policy.short_scan_limit - scanned_docs;
            let batch_budget = if at_candidate_cap {
                1
            } else {
                remaining.min(SHORT_SCAN_BATCH_SIZE)
            };
            let mut batch = self.load_short_scan_doc_batch(
                workspace_id,
                include_archived,
                before_doc_id,
                batch_budget.saturating_add(1),
            )?;
            let has_more_rows = batch.len() > batch_budget;
            if has_more_rows {
                batch.truncate(batch_budget);
            }
            if batch.is_empty() {
                break;
            }
            if at_candidate_cap {
                candidate_capped = true;
                break;
            }
            before_doc_id = batch.last().map(|row| row.doc_id);
            scanned_docs += batch.len();
            if has_more_rows && scanned_docs >= policy.short_scan_limit {
                short_scan_capped = true;
            }

            let assistant_bodies = self.batch_load_assistant_bodies(&batch)?;
            let mut hit_candidate_cap = false;
            for row in batch {
                if title_hits.len() + turn_hits.len() >= policy.candidate_limit {
                    candidate_capped = true;
                    hit_candidate_cap = true;
                    break;
                }
                evaluate_candidate_doc(
                    row,
                    &assistant_bodies,
                    normalized,
                    tokens,
                    policy.snippet_max_chars,
                    &mut title_hits,
                    &mut turn_hits,
                );
            }
            if hit_candidate_cap || !has_more_rows {
                break;
            }
        }

        let (hits, hit_capped) = finalize_hits(title_hits, turn_hits, limit);
        Ok(ThreadSearchResponse {
            query: normalized.to_string(),
            mode: ThreadSearchMode::ShortScan,
            hits,
            truncated: short_scan_capped || candidate_capped || hit_capped,
            degraded_short_query: true,
        })
    }

    /// Batch-loads concatenated `assistant_text` prose across all candidate `turn_id`s in 250-ID chunks.
    pub(super) fn batch_load_assistant_bodies(
        &self,
        candidates: &[CandidateDocRow],
    ) -> Result<HashMap<Uuid, String>, RuntimeError> {
        const CHUNK_SIZE: usize = 250;
        let mut seen: HashSet<Uuid> = HashSet::new();
        let mut turn_ids: Vec<Uuid> = Vec::new();
        for row in candidates {
            if row.doc_kind == DOC_KIND_ASSISTANT
                && let Some(turn_id) = row.turn_id
                && seen.insert(turn_id)
            {
                turn_ids.push(turn_id);
            }
        }
        if turn_ids.is_empty() {
            return Ok(HashMap::new());
        }

        let mut parts_by_turn: HashMap<Uuid, Vec<String>> = HashMap::new();
        for chunk in turn_ids.chunks(CHUNK_SIZE) {
            let placeholders = vec!["?"; chunk.len()].join(", ");
            let sql = format!(
                "SELECT turn_id, payload_json FROM turn_items
                 WHERE turn_id IN ({placeholders}) AND kind = 'assistant_text'
                 ORDER BY turn_id ASC, ordinal ASC"
            );
            let mut stmt = self.connection.prepare(&sql)?;
            let param_refs: Vec<&dyn rusqlite::ToSql> =
                chunk.iter().map(|id| id as &dyn rusqlite::ToSql).collect();
            let rows = stmt.query_map(param_refs.as_slice(), |row| {
                Ok((row.get::<_, Uuid>(0)?, row.get::<_, String>(1)?))
            })?;
            for item in rows {
                let (turn_id, payload_json) = item?;
                if let Ok(TurnItem::AssistantText { text, .. }) =
                    serde_json::from_str::<TurnItem>(&payload_json)
                    && !text.trim().is_empty()
                {
                    parts_by_turn.entry(turn_id).or_default().push(text);
                }
            }
        }
        Ok(parts_by_turn
            .into_iter()
            .map(|(k, parts)| (k, parts.join("\n")))
            .collect())
    }
}

/// Evaluates one pre-joined candidate document against query tokens without issuing extra SQL queries.
pub(super) fn evaluate_candidate_doc(
    row: CandidateDocRow,
    assistant_bodies: &HashMap<Uuid, String>,
    normalized: &str,
    tokens: &[&str],
    snippet_max_chars: usize,
    title_hits: &mut HashMap<Uuid, (i64, ThreadSearchHit)>,
    turn_hits: &mut HashMap<(Uuid, Uuid), (i64, ThreadSearchHit)>,
) {
    match row.doc_kind.as_str() {
        DOC_KIND_TITLE => {
            let Some(title) = row.thread_title.as_deref() else {
                return;
            };
            let Some(snippet) =
                match_and_build_snippet(title, normalized, tokens, snippet_max_chars)
            else {
                return;
            };
            title_hits.entry(row.thread_id).or_insert((
                row.doc_id,
                ThreadSearchHit {
                    thread_id: row.thread_id,
                    workspace_id: row.workspace_id,
                    workspace_name: row.workspace_name,
                    workspace_path: row.workspace_path,
                    thread_title: row.thread_title,
                    turn_id: None,
                    kind: ThreadSearchMatchKind::Title,
                    snippet,
                    matched_at: row.thread_updated_at,
                    thread_updated_at: row.thread_updated_at,
                },
            ));
        }
        DOC_KIND_PROMPT | DOC_KIND_ASSISTANT => {
            let (Some(turn_id), Some(started_at)) = (row.turn_id, row.turn_started_at) else {
                return;
            };
            let body: &str = if row.doc_kind == DOC_KIND_PROMPT {
                match row.turn_prompt.as_deref() {
                    Some(prompt) => prompt,
                    None => return,
                }
            } else {
                match assistant_bodies.get(&turn_id) {
                    Some(text) => text.as_str(),
                    None => return,
                }
            };
            let Some(snippet) =
                match_and_build_snippet(body, normalized, tokens, snippet_max_chars)
            else {
                return;
            };
            let kind = if row.doc_kind == DOC_KIND_PROMPT {
                ThreadSearchMatchKind::User
            } else {
                ThreadSearchMatchKind::Assistant
            };
            record_turn_hit(
                turn_hits,
                row.doc_id,
                ThreadSearchHit {
                    thread_id: row.thread_id,
                    workspace_id: row.workspace_id,
                    workspace_name: row.workspace_name,
                    workspace_path: row.workspace_path,
                    thread_title: row.thread_title,
                    turn_id: Some(turn_id),
                    kind,
                    snippet,
                    matched_at: started_at,
                    thread_updated_at: row.thread_updated_at,
                },
            );
        }
        _ => {}
    }
}
