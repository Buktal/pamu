//! Full-text search query engine over `thread_search_docs` and `thread_search_fts` (ADR 0005).
//! Enforces active-only scope (`archived_at IS NULL`), FTS5 trigram queries for >= 3 Unicode chars,
//! bounded newest-doc substring scans for 1-2 char queries, <= 240-char UTF-8 snippets, and hard caps.

use std::collections::{HashMap, HashSet};

use rusqlite::{Row, params};
use uuid::Uuid;

use crate::{RuntimeError, model::TurnItem};

use super::{
    Store, THREAD_TITLE_SQL,
    search_index::{DOC_KIND_ASSISTANT, DOC_KIND_PROMPT, DOC_KIND_TITLE},
    search_types::{
        ThreadSearchHit, ThreadSearchMatchKind, ThreadSearchMode, ThreadSearchQuery,
        ThreadSearchResponse,
    },
};

/// Maximum accepted Unicode scalar character length for a search query.
pub const SEARCH_MAX_QUERY_CHARS: usize = 200;

/// Minimum trimmed Unicode scalar character length required to query the FTS5 trigram index.
pub const SEARCH_FTS_MIN_CHARS: usize = 3;

/// Maximum number of candidate matches inspected before truncating results.
pub const SEARCH_CANDIDATE_LIMIT: usize = 10_000;

/// Maximum number of newest `thread_search_docs` rows scanned for 1-2 character short queries.
pub const SEARCH_SHORT_SCAN_LIMIT: usize = 20_000;

/// Maximum number of search hits returned in a single response.
pub const SEARCH_MAX_RESULTS: usize = 50;

/// Maximum Unicode scalar character length of each returned match snippet.
pub const SEARCH_SNIPPET_MAX_CHARS: usize = 240;

/// Configurable search bounds; production callers use `Default` and tests may supply smaller bounds via `RuntimeOptions`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct SearchPolicy {
    pub candidate_limit: usize,
    pub short_scan_limit: usize,
    pub max_results: usize,
    pub snippet_max_chars: usize,
}

impl Default for SearchPolicy {
    /// Returns ADR 0005 production bounds (10k candidates, 20k short-scan, 50 hits, 240-char snippets).
    fn default() -> Self {
        Self {
            candidate_limit: SEARCH_CANDIDATE_LIMIT,
            short_scan_limit: SEARCH_SHORT_SCAN_LIMIT,
            max_results: SEARCH_MAX_RESULTS,
            snippet_max_chars: SEARCH_SNIPPET_MAX_CHARS,
        }
    }
}

/// Raw joined row read from `thread_search_docs`, `threads`, `workspaces`, and `turns`.
struct CandidateDocRow {
    doc_id: i64,
    thread_id: Uuid,
    turn_id: Option<Uuid>,
    doc_kind: String,
    workspace_id: Option<Uuid>,
    workspace_name: Option<String>,
    workspace_path: String,
    thread_title: Option<String>,
    thread_updated_at: i64,
    turn_prompt: Option<String>,
    turn_started_at: Option<i64>,
}

/// Active thread title row inspected during short-query (1-2 char) scans.
struct ActiveTitleRow {
    rowid: i64,
    thread_id: Uuid,
    workspace_id: Option<Uuid>,
    workspace_name: Option<String>,
    workspace_path: String,
    thread_title: Option<String>,
    thread_updated_at: i64,
}

/// Trims outer whitespace, strips NUL characters, and caps to `SEARCH_MAX_QUERY_CHARS` scalar chars.
pub(super) fn normalize_search_query(raw: &str) -> String {
    raw.trim()
        .chars()
        .filter(|&ch| ch != '\0')
        .take(SEARCH_MAX_QUERY_CHARS)
        .collect()
}

/// Quotes one literal phrase safely for FTS5 `MATCH` so operators and punctuation never fail parsing.
pub(super) fn quote_fts5_literal(raw: &str) -> String {
    format!("\"{}\"", raw.replace('"', "\"\""))
}

/// Builds an FTS5 trigram `MATCH` expression from a normalized query with length >= 3 chars.
pub(super) fn build_fts5_match_expr(trimmed: &str) -> String {
    let long_tokens: Vec<String> = trimmed
        .split_whitespace()
        .filter(|token| token.chars().count() >= SEARCH_FTS_MIN_CHARS)
        .map(quote_fts5_literal)
        .collect();
    if long_tokens.is_empty() {
        quote_fts5_literal(trimmed)
    } else {
        long_tokens.join(" ")
    }
}

/// Collapses runs of whitespace into single spaces and trims outer whitespace for snippet generation.
pub(super) fn collapse_whitespace(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// Finds the earliest case-insensitive character offset of `needle` inside `haystack`.
pub(super) fn find_case_insensitive_offset(haystack: &[char], needle: &str) -> Option<usize> {
    let needle_lower: Vec<char> = needle.chars().flat_map(char::to_lowercase).collect();
    if needle_lower.is_empty() {
        return None;
    }
    let mut lower_chars = Vec::with_capacity(haystack.len());
    let mut orig_indices = Vec::with_capacity(haystack.len());
    for (index, ch) in haystack.iter().enumerate() {
        for lower in ch.to_lowercase() {
            lower_chars.push(lower);
            orig_indices.push(index);
        }
    }
    if needle_lower.len() > lower_chars.len() {
        return None;
    }
    lower_chars
        .windows(needle_lower.len())
        .position(|window| window == needle_lower.as_slice())
        .map(|pos| orig_indices[pos])
}

/// Verifies `text` matches `trimmed` (or all whitespace tokens) and builds a <= `max_chars` UTF-8 snippet.
pub(super) fn match_and_build_snippet(
    text: &str,
    trimmed: &str,
    tokens: &[&str],
    max_chars: usize,
) -> Option<String> {
    if max_chars == 0 {
        return None;
    }
    let collapsed = collapse_whitespace(text);
    if collapsed.is_empty() {
        return None;
    }
    let chars: Vec<char> = collapsed.chars().collect();
    let match_offset = match find_case_insensitive_offset(&chars, trimmed) {
        Some(offset) => offset,
        None if tokens.len() > 1 => {
            let mut earliest: Option<usize> = None;
            for token in tokens {
                let offset = find_case_insensitive_offset(&chars, token)?;
                earliest = Some(earliest.map_or(offset, |prev| prev.min(offset)));
            }
            earliest?
        }
        None => return None,
    };

    if chars.len() <= max_chars {
        return Some(collapsed);
    }

    let lead = (max_chars / 4).min(40);
    let mut start = match_offset.saturating_sub(lead);
    if start > 0 {
        // Nudge start to a nearby word boundary when one sits cleanly before the matched term.
        let lookahead_end = (start + 12).min(match_offset);
        if let Some(rel_space) = chars[start..lookahead_end].iter().position(|ch| *ch == ' ')
            && start + rel_space < match_offset
        {
            start += rel_space + 1;
        }
    }

    let has_prefix = start > 0;
    let available_after_prefix = max_chars.saturating_sub(usize::from(has_prefix));
    // Only emit a trailing ellipsis when at least one character remains in `max_chars` after the prefix.
    let has_suffix =
        available_after_prefix > 0 && start.saturating_add(available_after_prefix) < chars.len();
    let body_len = available_after_prefix.saturating_sub(usize::from(has_suffix));
    let end = (start + body_len).min(chars.len());

    let mut snippet = String::new();
    if has_prefix {
        snippet.push('…');
    }
    snippet.extend(chars[start..end].iter());
    if has_suffix {
        snippet.push('…');
    }
    Some(snippet)
}

/// Maps a joined `thread_search_docs` SQL row into `CandidateDocRow`.
fn read_candidate_doc_row(row: &Row<'_>) -> rusqlite::Result<CandidateDocRow> {
    Ok(CandidateDocRow {
        doc_id: row.get("doc_id")?,
        thread_id: row.get("thread_id")?,
        turn_id: row.get("turn_id")?,
        doc_kind: row.get("doc_kind")?,
        workspace_id: row.get("workspace_id")?,
        workspace_name: row.get("workspace_name")?,
        workspace_path: row.get("workspace_path")?,
        thread_title: row.get("thread_title")?,
        thread_updated_at: row.get("thread_updated_at")?,
        turn_prompt: row.get("turn_prompt")?,
        turn_started_at: row.get("turn_started_at")?,
    })
}

/// Inserts a turn hit into `turn_hits`, preferring user prompts over assistant prose for the same turn.
pub(super) fn record_turn_hit(
    turn_hits: &mut HashMap<(Uuid, Uuid), (i64, ThreadSearchHit)>,
    doc_id: i64,
    hit: ThreadSearchHit,
) {
    let Some(turn_id) = hit.turn_id else {
        return;
    };
    let key = (hit.thread_id, turn_id);
    match turn_hits.get(&key) {
        Some((_, existing)) if existing.kind == ThreadSearchMatchKind::User => {}
        Some((existing_doc_id, existing))
            if existing.kind == hit.kind && *existing_doc_id >= doc_id => {}
        _ => {
            turn_hits.insert(key, (doc_id, hit));
        }
    }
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
                row.rowid,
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

/// Sorts title hits ahead of turn hits (newest first within each group) and enforces `limit`.
pub(super) fn finalize_hits(
    title_hits: HashMap<Uuid, (i64, ThreadSearchHit)>,
    turn_hits: HashMap<(Uuid, Uuid), (i64, ThreadSearchHit)>,
    limit: usize,
) -> (Vec<ThreadSearchHit>, bool) {
    let mut titles: Vec<(i64, ThreadSearchHit)> = title_hits.into_values().collect();
    titles.sort_by(|(a_doc, a), (b_doc, b)| {
        b.thread_updated_at
            .cmp(&a.thread_updated_at)
            .then_with(|| b_doc.cmp(a_doc))
    });

    let mut turns: Vec<(i64, ThreadSearchHit)> = turn_hits.into_values().collect();
    turns.sort_by(|(a_doc, a), (b_doc, b)| {
        b.matched_at
            .cmp(&a.matched_at)
            .then_with(|| b_doc.cmp(a_doc))
    });

    let total_hits = titles.len() + turns.len();
    let truncated_by_limit = total_hits > limit;
    let hits = titles
        .into_iter()
        .chain(turns)
        .take(limit)
        .map(|(_, hit)| hit)
        .collect();
    (hits, truncated_by_limit)
}

impl Store {
    /// Executes a bounded full-text search with caller-provided policy limits.
    pub(crate) fn search_threads_with_policy(
        &self,
        query: &ThreadSearchQuery,
        policy: SearchPolicy,
    ) -> Result<ThreadSearchResponse, RuntimeError> {
        let normalized = normalize_search_query(&query.query);
        let char_len = normalized.chars().count();
        if char_len == 0 {
            return Ok(ThreadSearchResponse {
                query: normalized,
                mode: ThreadSearchMode::Empty,
                hits: Vec::new(),
                truncated: false,
                degraded_short_query: false,
            });
        }

        let effective_limit = query
            .limit
            .unwrap_or(policy.max_results)
            .clamp(1, policy.max_results.max(1));
        let tokens: Vec<&str> = normalized.split_whitespace().collect();
        // Use FTS5 trigram whenever at least one token has >= 3 chars (e.g. `"fix a bug"`),
        // then verify all remaining short tokens in Rust; only pure 1-2 char queries fall back to bounded short-scan.
        let has_fts_token = tokens
            .iter()
            .any(|token| token.chars().count() >= SEARCH_FTS_MIN_CHARS);

        if has_fts_token {
            self.search_via_fts_trigram(
                &normalized,
                &tokens,
                query.workspace_id,
                query.include_archived,
                effective_limit,
                policy,
            )
        } else {
            self.search_via_short_scan(
                &normalized,
                &tokens,
                query.workspace_id,
                query.include_archived,
                effective_limit,
                policy,
            )
        }
    }

    /// Queries the contentless FTS5 trigram index for >= 3-char searches with candidate and hit caps.
    fn search_via_fts_trigram(
        &self,
        normalized: &str,
        tokens: &[&str],
        workspace_id: Option<Uuid>,
        include_archived: bool,
        limit: usize,
        policy: SearchPolicy,
    ) -> Result<ThreadSearchResponse, RuntimeError> {
        let match_expr = build_fts5_match_expr(normalized);
        let fetch_limit = policy.candidate_limit.saturating_add(1) as i64;
        let sql = format!(
            "SELECT d.doc_id, d.thread_id, d.turn_id, d.doc_kind,
                    t.workspace_id,
                    w.name AS workspace_name,
                    t.workspace AS workspace_path,
                    {THREAD_TITLE_SQL} AS thread_title,
                    t.updated_at AS thread_updated_at,
                    tu.prompt AS turn_prompt,
                    tu.started_at AS turn_started_at
             FROM thread_search_fts f
             JOIN thread_search_docs d ON d.doc_id = f.rowid
             JOIN threads t ON t.id = d.thread_id
             LEFT JOIN workspaces w ON w.id = t.workspace_id
             LEFT JOIN turns tu ON tu.thread_id = d.thread_id AND tu.id = d.turn_id
             WHERE thread_search_fts MATCH ?1
               AND (?4 = 1 OR t.archived_at IS NULL)
               AND (?2 IS NULL OR t.workspace_id = ?2)
             ORDER BY f.rowid DESC
             LIMIT ?3"
        );
        let mut stmt = self.connection.prepare_cached(&sql)?;
        let mut candidates: Vec<CandidateDocRow> = stmt
            .query_map(
                params![
                    match_expr,
                    workspace_id,
                    fetch_limit,
                    i64::from(include_archived)
                ],
                read_candidate_doc_row,
            )?
            .collect::<Result<_, _>>()?;
        drop(stmt);

        let candidate_capped = candidates.len() > policy.candidate_limit;
        if candidate_capped {
            candidates.truncate(policy.candidate_limit);
        }

        let assistant_bodies = self.batch_load_assistant_bodies(&candidates)?;
        let mut title_hits: HashMap<Uuid, (i64, ThreadSearchHit)> = HashMap::new();
        let mut turn_hits: HashMap<(Uuid, Uuid), (i64, ThreadSearchHit)> = HashMap::new();

        for row in candidates {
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

        let (hits, hit_capped) = finalize_hits(title_hits, turn_hits, limit);
        Ok(ThreadSearchResponse {
            query: normalized.to_string(),
            mode: ThreadSearchMode::FtsTrigram,
            hits,
            truncated: candidate_capped || hit_capped,
            degraded_short_query: false,
        })
    }

    /// Loads up to `limit` newest thread titles for short-query scanning and reports truncation.
    fn load_active_title_rows(
        &self,
        workspace_id: Option<Uuid>,
        include_archived: bool,
        limit: usize,
    ) -> Result<(Vec<ActiveTitleRow>, bool), RuntimeError> {
        let fetch_limit = limit.saturating_add(1) as i64;
        let sql = format!(
            "SELECT t.rowid, t.id AS thread_id, t.workspace_id,
                    w.name AS workspace_name,
                    t.workspace AS workspace_path,
                    {THREAD_TITLE_SQL} AS thread_title,
                    t.updated_at AS thread_updated_at
             FROM threads t
             LEFT JOIN workspaces w ON w.id = t.workspace_id
             WHERE (?3 = 1 OR t.archived_at IS NULL)
               AND (?1 IS NULL OR t.workspace_id = ?1)
             ORDER BY t.updated_at DESC, t.rowid DESC
             LIMIT ?2"
        );
        let mut stmt = self.connection.prepare_cached(&sql)?;
        let mut rows: Vec<ActiveTitleRow> = stmt
            .query_map(
                params![workspace_id, fetch_limit, i64::from(include_archived)],
                |row| {
                    Ok(ActiveTitleRow {
                        rowid: row.get("rowid")?,
                        thread_id: row.get("thread_id")?,
                        workspace_id: row.get("workspace_id")?,
                        workspace_name: row.get("workspace_name")?,
                        workspace_path: row.get("workspace_path")?,
                        thread_title: row.get("thread_title")?,
                        thread_updated_at: row.get("thread_updated_at")?,
                    })
                },
            )?
            .collect::<Result<_, _>>()?;
        drop(stmt);

        let capped = rows.len() > limit;
        if capped {
            rows.truncate(limit);
        }
        Ok((rows, capped))
    }

    /// Loads one keyset-paginated batch of prompt and assistant documents strictly older than `before_doc_id`.
    fn load_short_scan_doc_batch(
        &self,
        workspace_id: Option<Uuid>,
        include_archived: bool,
        before_doc_id: Option<i64>,
        batch_limit: usize,
    ) -> Result<Vec<CandidateDocRow>, RuntimeError> {
        let fetch_limit = batch_limit as i64;
        let sql = format!(
            "SELECT d.doc_id, d.thread_id, d.turn_id, d.doc_kind,
                    t.workspace_id,
                    w.name AS workspace_name,
                    t.workspace AS workspace_path,
                    {THREAD_TITLE_SQL} AS thread_title,
                    t.updated_at AS thread_updated_at,
                    tu.prompt AS turn_prompt,
                    tu.started_at AS turn_started_at
             FROM thread_search_docs d
             JOIN threads t ON t.id = d.thread_id
             LEFT JOIN workspaces w ON w.id = t.workspace_id
             LEFT JOIN turns tu ON tu.thread_id = d.thread_id AND tu.id = d.turn_id
             WHERE d.doc_kind IN ('prompt', 'assistant')
               AND (?3 = 1 OR t.archived_at IS NULL)
               AND (?1 IS NULL OR t.workspace_id = ?1)
               AND (?4 IS NULL OR d.doc_id < ?4)
             ORDER BY d.doc_id DESC
             LIMIT ?2"
        );
        let mut stmt = self.connection.prepare_cached(&sql)?;
        let rows: Vec<CandidateDocRow> = stmt
            .query_map(
                params![
                    workspace_id,
                    fetch_limit,
                    i64::from(include_archived),
                    before_doc_id
                ],
                read_candidate_doc_row,
            )?
            .collect::<Result<_, _>>()?;
        Ok(rows)
    }

    /// Scans thread titles and newest `<= short_scan_limit` message docs in 256-row keyset batches
    /// so candidate-limit exits never read `turn_items` for older untouched batches.
    fn search_via_short_scan(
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

    /// Batch-loads concatenated `assistant_text` prose grouped by `thread_id` in 200-ID chunks so
    /// SQLite seeks the `(thread_id, turn_id, item_id)` clustered primary key cleanly.
    fn batch_load_assistant_bodies(
        &self,
        candidates: &[CandidateDocRow],
    ) -> Result<HashMap<(Uuid, Uuid), String>, RuntimeError> {
        const CHUNK_SIZE: usize = 200;
        let mut seen: HashSet<(Uuid, Uuid)> = HashSet::new();
        let mut turn_ids_by_thread: HashMap<Uuid, Vec<Uuid>> = HashMap::new();
        for row in candidates {
            if row.doc_kind == DOC_KIND_ASSISTANT
                && let Some(turn_id) = row.turn_id
                && seen.insert((row.thread_id, turn_id))
            {
                turn_ids_by_thread
                    .entry(row.thread_id)
                    .or_default()
                    .push(turn_id);
            }
        }
        if turn_ids_by_thread.is_empty() {
            return Ok(HashMap::new());
        }

        let mut parts_by_turn: HashMap<(Uuid, Uuid), Vec<String>> = HashMap::new();
        for (thread_id, turn_ids) in turn_ids_by_thread {
            for chunk in turn_ids.chunks(CHUNK_SIZE) {
                let placeholders = vec!["?"; chunk.len()].join(", ");
                let sql = format!(
                    "SELECT turn_id, payload_json FROM turn_items
                     WHERE thread_id = ? AND kind = 'assistant_text' AND turn_id IN ({placeholders})
                     ORDER BY ordinal ASC"
                );
                let mut stmt = self.connection.prepare(&sql)?;
                let mut param_refs: Vec<&dyn rusqlite::ToSql> = Vec::with_capacity(chunk.len() + 1);
                param_refs.push(&thread_id);
                for turn_id in chunk {
                    param_refs.push(turn_id);
                }
                let rows = stmt.query_map(param_refs.as_slice(), |row| {
                    Ok((row.get::<_, Uuid>(0)?, row.get::<_, String>(1)?))
                })?;
                for item in rows {
                    let (turn_id, payload_json) = item?;
                    if let Ok(TurnItem::AssistantText { text, .. }) =
                        serde_json::from_str::<TurnItem>(&payload_json)
                        && !text.trim().is_empty()
                    {
                        parts_by_turn
                            .entry((thread_id, turn_id))
                            .or_default()
                            .push(text);
                    }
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
fn evaluate_candidate_doc(
    row: CandidateDocRow,
    assistant_bodies: &HashMap<(Uuid, Uuid), String>,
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
                match assistant_bodies.get(&(row.thread_id, turn_id)) {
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
