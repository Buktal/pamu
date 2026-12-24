//! Full-text search DTOs, normalization/snippet utilities, ranking, and FTS5 trigram query
//! execution over `thread_search_docs` and `thread_search_fts` (ADR 0005).

use std::collections::HashMap;

use rusqlite::{Row, params};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::{
    RuntimeError,
    storage::{Store, THREAD_TITLE_SQL},
};

use super::short_scan::evaluate_candidate_doc;

/// Request payload for full-text search across active threads (with optional archived inclusion).
#[derive(Clone, Debug, Default, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct ThreadSearchQuery {
    pub query: String,
    pub workspace_id: Option<Uuid>,
    pub limit: Option<usize>,
    #[serde(default)]
    pub include_archived: bool,
}

/// Identifies which indexed source matched a thread search hit.
#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "snake_case")]
pub enum ThreadSearchMatchKind {
    Title,
    User,
    Assistant,
}

/// Reports which execution strategy served a thread search query.
#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "snake_case")]
pub enum ThreadSearchMode {
    Empty,
    FtsTrigram,
    ShortScan,
}

/// One title or message hit returned by workspace/global thread full-text search.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct ThreadSearchHit {
    pub thread_id: Uuid,
    pub workspace_id: Option<Uuid>,
    pub workspace_name: Option<String>,
    pub workspace_path: String,
    pub thread_title: Option<String>,
    pub turn_id: Option<Uuid>,
    pub kind: ThreadSearchMatchKind,
    pub snippet: String,
    pub matched_at: i64,
    pub thread_updated_at: i64,
}

/// Bounded response returned by `AgentRuntime::search_threads`.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct ThreadSearchResponse {
    pub query: String,
    pub mode: ThreadSearchMode,
    pub hits: Vec<ThreadSearchHit>,
    pub truncated: bool,
    pub degraded_short_query: bool,
}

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
pub(super) struct CandidateDocRow {
    pub(super) doc_id: i64,
    pub(super) thread_id: Uuid,
    pub(super) turn_id: Option<Uuid>,
    pub(super) doc_kind: String,
    pub(super) workspace_id: Option<Uuid>,
    pub(super) workspace_name: Option<String>,
    pub(super) workspace_path: String,
    pub(super) thread_title: Option<String>,
    pub(super) thread_updated_at: i64,
    pub(super) turn_prompt: Option<String>,
    pub(super) turn_started_at: Option<i64>,
}

/// Trims outer whitespace, strips NUL characters, and caps to `SEARCH_MAX_QUERY_CHARS` scalar chars.
pub(in crate::storage) fn normalize_search_query(raw: &str) -> String {
    raw.trim()
        .chars()
        .filter(|&ch| ch != '\0')
        .take(SEARCH_MAX_QUERY_CHARS)
        .collect()
}

/// Quotes one literal phrase safely for FTS5 `MATCH` so operators and punctuation never fail parsing.
pub(in crate::storage) fn quote_fts5_literal(raw: &str) -> String {
    format!("\"{}\"", raw.replace('"', "\"\""))
}

/// Builds an FTS5 trigram `MATCH` expression from a normalized query with length >= 3 chars.
pub(in crate::storage) fn build_fts5_match_expr(trimmed: &str) -> String {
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
pub(in crate::storage) fn collapse_whitespace(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// Finds the earliest case-insensitive character offset of `needle` inside `haystack`.
pub(in crate::storage) fn find_case_insensitive_offset(
    haystack: &[char],
    needle: &str,
) -> Option<usize> {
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
pub(in crate::storage) fn match_and_build_snippet(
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
pub(super) fn read_candidate_doc_row(row: &Row<'_>) -> rusqlite::Result<CandidateDocRow> {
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
pub(in crate::storage) fn record_turn_hit(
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

/// Sorts title hits ahead of turn hits (newest first within each group) and enforces `limit`.
pub(in crate::storage) fn finalize_hits(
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
}
