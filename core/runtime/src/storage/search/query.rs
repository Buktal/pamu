//! FTS5 trigram query execution over `thread_search_docs` and `thread_search_fts` (ADR 0005).

use std::collections::HashMap;

use rusqlite::params;
use uuid::Uuid;

use crate::{
    RuntimeError,
    storage::{Store, THREAD_TITLE_SQL},
};

use super::{
    matching::{
        CandidateDocRow, SEARCH_FTS_MIN_CHARS, SearchPolicy, ThreadSearchHit, ThreadSearchMode,
        ThreadSearchQuery, ThreadSearchResponse, build_fts5_match_expr, finalize_hits,
        normalize_search_query, read_candidate_doc_row,
    },
    short_scan::evaluate_candidate_doc,
};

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
               AND t.side_chat_parent_thread_id IS NULL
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
