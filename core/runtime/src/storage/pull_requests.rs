//! SQLite persistence for `thread_pull_requests`: bounded per-thread PR association upsert
//! (enforcing `MAX_PULL_REQUESTS_PER_THREAD = 16` with oldest closed/merged eviction),
//! per-thread listing, and PR-to-linked-threads reverse lookup excluding deleted threads.

use rusqlite::{OptionalExtension, Row, params};
use uuid::Uuid;

use crate::{
    PullRequestError, RuntimeError,
    pull_requests::{
        MAX_PULL_REQUESTS_PER_THREAD, PullRequestChecksState, PullRequestLinkSource,
        PullRequestLinkedThread, PullRequestMergeability, PullRequestReviewDecision,
        PullRequestState, ThreadPullRequestLink,
    },
};

use super::{Store, THREAD_TITLE_SQL};

/// Shared `SELECT` column list for `thread_pull_requests` rows.
const THREAD_PR_SELECT: &str = "SELECT thread_id, workspace_id, host, repository_key, pr_number,
        url, title, state, is_draft, head_branch, base_branch,
        review_decision, checks_state, mergeability, source, linked_at, updated_at
     FROM thread_pull_requests";

impl Store {
    /// Upserts one thread-to-pull-request association while enforcing the per-thread cap of 16 links.
    /// When a thread already holds 16 links, evicts the oldest `closed` or `merged` record; if all 16
    /// links remain `open`, rejects the insertion with `PullRequestError::ThreadPullRequestLimitReached`.
    pub(crate) fn upsert_thread_pull_request(
        &mut self,
        record: &ThreadPullRequestLink,
    ) -> Result<ThreadPullRequestLink, RuntimeError> {
        let normalized_host = normalize_lookup_key(&record.host);
        let normalized_repo = normalize_lookup_key(&record.repository_key);
        let pr_number_i64 = i64::try_from(record.pr_number).map_err(|_| {
            RuntimeError::PullRequest(PullRequestError::CommandFailed(
                "Pull request number exceeds SQLite integer range".into(),
            ))
        })?;

        let tx = self.connection.transaction()?;
        let existing: Option<(String, i64)> = tx
            .query_row(
                "SELECT source, linked_at FROM thread_pull_requests
                 WHERE thread_id = ? AND host = ? AND repository_key = ? AND pr_number = ?",
                params![
                    record.thread_id,
                    &normalized_host,
                    &normalized_repo,
                    pr_number_i64
                ],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()?;

        let (effective_source, effective_linked_at) = match existing {
            Some((prev_source, prev_linked_at)) => {
                let kept_source = update_existing_thread_pull_request(
                    &tx,
                    record,
                    &normalized_host,
                    &normalized_repo,
                    pr_number_i64,
                    &prev_source,
                )?;
                (kept_source, prev_linked_at)
            }
            None => {
                insert_new_thread_pull_request(
                    &tx,
                    record,
                    &normalized_host,
                    &normalized_repo,
                    pr_number_i64,
                )?;
                (record.source, record.linked_at)
            }
        };

        tx.commit()?;
        self.record_write_tx();

        Ok(ThreadPullRequestLink {
            thread_id: record.thread_id,
            workspace_id: record.workspace_id,
            host: normalized_host,
            repository_key: normalized_repo,
            pr_number: record.pr_number,
            url: record.url.clone(),
            title: record.title.clone(),
            state: record.state,
            is_draft: record.is_draft || record.state == PullRequestState::Draft,
            head_branch: record.head_branch.clone(),
            base_branch: record.base_branch.clone(),
            review_decision: record.review_decision,
            checks_state: record.checks_state,
            mergeability: record.mergeability,
            source: effective_source,
            linked_at: effective_linked_at,
            updated_at: record.updated_at,
        })
    }

    /// Lists all pull requests linked to `thread_id`, ordered most recently updated first.
    pub(crate) fn list_thread_pull_requests(
        &self,
        thread_id: Uuid,
    ) -> Result<Vec<ThreadPullRequestLink>, RuntimeError> {
        let sql = format!(
            "{THREAD_PR_SELECT} WHERE thread_id = ? ORDER BY updated_at DESC, linked_at DESC"
        );
        let mut stmt = self.connection.prepare(&sql)?;
        let rows = stmt
            .query_map(params![thread_id], read_thread_pull_request_row)?
            .collect::<Result<Vec<_>, _>>()?;
        Ok(rows)
    }

    /// Reverse-looks up all non-deleted local threads linked to `(host, repository_key, pr_number)`,
    /// optionally scoped to `workspace_id`, ordered most recently updated first.
    pub(crate) fn list_pull_request_linked_threads(
        &self,
        workspace_id: Option<Uuid>,
        host: &str,
        repository_key: &str,
        pr_number: u64,
    ) -> Result<Vec<PullRequestLinkedThread>, RuntimeError> {
        let normalized_host = normalize_lookup_key(host);
        let normalized_repo = normalize_lookup_key(repository_key);
        let Ok(pr_number_i64) = i64::try_from(pr_number) else {
            return Ok(Vec::new());
        };

        let mut stmt = if workspace_id.is_some() {
            let sql = format!(
                "SELECT tpr.thread_id, t.workspace_id, {THREAD_TITLE_SQL} AS title, t.archived_at,
                        t.worktree_path, t.worktree_branch, tpr.source, tpr.linked_at, tpr.updated_at
                 FROM thread_pull_requests tpr
                 INNER JOIN threads t ON t.id = tpr.thread_id
                 WHERE tpr.host = ? AND tpr.repository_key = ? AND tpr.pr_number = ?
                   AND t.workspace_id = ?
                 ORDER BY tpr.updated_at DESC, t.updated_at DESC"
            );
            self.connection.prepare(&sql)?
        } else {
            let sql = format!(
                "SELECT tpr.thread_id, t.workspace_id, {THREAD_TITLE_SQL} AS title, t.archived_at,
                        t.worktree_path, t.worktree_branch, tpr.source, tpr.linked_at, tpr.updated_at
                 FROM thread_pull_requests tpr
                 INNER JOIN threads t ON t.id = tpr.thread_id
                 WHERE tpr.host = ? AND tpr.repository_key = ? AND tpr.pr_number = ?
                 ORDER BY tpr.updated_at DESC, t.updated_at DESC"
            );
            self.connection.prepare(&sql)?
        };

        let rows = if let Some(ws_id) = workspace_id {
            stmt.query_map(
                params![&normalized_host, &normalized_repo, pr_number_i64, ws_id],
                read_linked_thread_row,
            )?
            .collect::<Result<Vec<_>, _>>()?
        } else {
            stmt.query_map(
                params![&normalized_host, &normalized_repo, pr_number_i64],
                read_linked_thread_row,
            )?
            .collect::<Result<Vec<_>, _>>()?
        };
        Ok(rows)
    }
}

/// Updates an existing `thread_pull_requests` row, preserving `created` provenance on refresh.
fn update_existing_thread_pull_request(
    tx: &rusqlite::Transaction<'_>,
    record: &ThreadPullRequestLink,
    normalized_host: &str,
    normalized_repo: &str,
    pr_number_i64: i64,
    prev_source: &str,
) -> Result<PullRequestLinkSource, RuntimeError> {
    let kept_source = if prev_source == PullRequestLinkSource::Created.as_str() {
        PullRequestLinkSource::Created
    } else {
        record.source
    };
    tx.execute(
        "UPDATE thread_pull_requests
         SET workspace_id = ?, url = ?, title = ?, state = ?, is_draft = ?,
             head_branch = ?, base_branch = ?, review_decision = ?, checks_state = ?,
             mergeability = ?, source = ?, updated_at = ?
         WHERE thread_id = ? AND host = ? AND repository_key = ? AND pr_number = ?",
        params![
            record.workspace_id,
            &record.url,
            &record.title,
            record.state.as_db_str(),
            i64::from(record.is_draft || record.state == PullRequestState::Draft),
            &record.head_branch,
            &record.base_branch,
            record.review_decision.as_str(),
            record.checks_state.as_str(),
            record.mergeability.as_str(),
            kept_source.as_str(),
            record.updated_at,
            record.thread_id,
            normalized_host,
            normalized_repo,
            pr_number_i64,
        ],
    )?;
    Ok(kept_source)
}

/// Inserts a new `thread_pull_requests` row after enforcing `MAX_PULL_REQUESTS_PER_THREAD = 16`.
fn insert_new_thread_pull_request(
    tx: &rusqlite::Transaction<'_>,
    record: &ThreadPullRequestLink,
    normalized_host: &str,
    normalized_repo: &str,
    pr_number_i64: i64,
) -> Result<(), RuntimeError> {
    enforce_per_thread_pr_cap(tx, record.thread_id)?;
    tx.execute(
        "INSERT INTO thread_pull_requests (
             thread_id, workspace_id, host, repository_key, pr_number,
             url, title, state, is_draft, head_branch, base_branch,
             review_decision, checks_state, mergeability, source, linked_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        params![
            record.thread_id,
            record.workspace_id,
            normalized_host,
            normalized_repo,
            pr_number_i64,
            &record.url,
            &record.title,
            record.state.as_db_str(),
            i64::from(record.is_draft || record.state == PullRequestState::Draft),
            &record.head_branch,
            &record.base_branch,
            record.review_decision.as_str(),
            record.checks_state.as_str(),
            record.mergeability.as_str(),
            record.source.as_str(),
            record.linked_at,
            record.updated_at,
        ],
    )?;
    Ok(())
}

/// Enforces `MAX_PULL_REQUESTS_PER_THREAD = 16` before inserting a new PR link for `thread_id`.
/// Evicts the oldest `closed` or `merged` entry when at capacity, or returns `ThreadPullRequestLimitReached`.
fn enforce_per_thread_pr_cap(
    tx: &rusqlite::Transaction<'_>,
    thread_id: Uuid,
) -> Result<(), RuntimeError> {
    let count: i64 = tx.query_row(
        "SELECT COUNT(*) FROM thread_pull_requests WHERE thread_id = ?",
        params![thread_id],
        |row| row.get(0),
    )?;
    if (count as usize) < MAX_PULL_REQUESTS_PER_THREAD {
        return Ok(());
    }

    let victim: Option<(String, String, i64)> = tx
        .query_row(
            "SELECT host, repository_key, pr_number
             FROM thread_pull_requests
             WHERE thread_id = ? AND state IN ('closed', 'merged')
             ORDER BY updated_at ASC, linked_at ASC
             LIMIT 1",
            params![thread_id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .optional()?;

    let Some((victim_host, victim_repo, victim_number)) = victim else {
        return Err(RuntimeError::PullRequest(
            PullRequestError::ThreadPullRequestLimitReached,
        ));
    };

    tx.execute(
        "DELETE FROM thread_pull_requests
         WHERE thread_id = ? AND host = ? AND repository_key = ? AND pr_number = ?",
        params![thread_id, victim_host, victim_repo, victim_number],
    )?;
    Ok(())
}

/// Normalizes a host or repository key into canonical trimmed lowercase for primary-key lookups.
fn normalize_lookup_key(raw: &str) -> String {
    raw.trim().to_ascii_lowercase()
}

/// Decodes one `thread_pull_requests` SQLite row into `ThreadPullRequestLink`.
fn read_thread_pull_request_row(row: &Row<'_>) -> Result<ThreadPullRequestLink, rusqlite::Error> {
    let pr_number_i64: i64 = row.get(4)?;
    let state_raw: String = row.get(7)?;
    let is_draft: bool = row.get::<_, i64>(8)? != 0;
    let state = PullRequestState::from_db(&state_raw, is_draft)
        .ok_or(rusqlite::types::FromSqlError::InvalidType)?;
    let review_raw: String = row.get(11)?;
    let review_decision = PullRequestReviewDecision::parse(&review_raw)
        .ok_or(rusqlite::types::FromSqlError::InvalidType)?;
    let checks_raw: String = row.get(12)?;
    let checks_state = PullRequestChecksState::parse(&checks_raw)
        .ok_or(rusqlite::types::FromSqlError::InvalidType)?;
    let mergeability_raw: String = row.get(13)?;
    let mergeability = PullRequestMergeability::parse(&mergeability_raw)
        .ok_or(rusqlite::types::FromSqlError::InvalidType)?;
    let source_raw: String = row.get(14)?;
    let source = PullRequestLinkSource::parse(&source_raw)
        .ok_or(rusqlite::types::FromSqlError::InvalidType)?;

    Ok(ThreadPullRequestLink {
        thread_id: row.get(0)?,
        workspace_id: row.get(1)?,
        host: row.get(2)?,
        repository_key: row.get(3)?,
        pr_number: pr_number_i64.max(0) as u64,
        url: row.get(5)?,
        title: row.get(6)?,
        state,
        is_draft,
        head_branch: row.get(9)?,
        base_branch: row.get(10)?,
        review_decision,
        checks_state,
        mergeability,
        source,
        linked_at: row.get(15)?,
        updated_at: row.get(16)?,
    })
}

/// Decodes one joined `thread_pull_requests ⋈ threads` row into `PullRequestLinkedThread`.
fn read_linked_thread_row(row: &Row<'_>) -> Result<PullRequestLinkedThread, rusqlite::Error> {
    let archived_at: Option<i64> = row.get(3)?;
    let source_raw: String = row.get(6)?;
    let source = PullRequestLinkSource::parse(&source_raw)
        .ok_or(rusqlite::types::FromSqlError::InvalidType)?;

    Ok(PullRequestLinkedThread {
        thread_id: row.get(0)?,
        workspace_id: row.get(1)?,
        thread_title: row.get(2)?,
        archived: archived_at.is_some(),
        worktree_path: row.get(4)?,
        worktree_branch: row.get(5)?,
        source,
        linked_at: row.get(7)?,
        updated_at: row.get(8)?,
    })
}
