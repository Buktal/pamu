//! SQLite persistence for `thread_pull_requests` (15 columns, `WITHOUT ROWID, STRICT`):
//! idempotent upsert preserving `created` provenance, per-thread listing, and PR-to-linked-threads reverse lookup.

use rusqlite::{OptionalExtension, Row, params};
use uuid::Uuid;

use crate::{
    PullRequestError, RuntimeError,
    pull_requests::{
        PullRequestChecksState, PullRequestLinkSource, PullRequestLinkedThread,
        PullRequestMergeability, PullRequestReviewDecision, PullRequestState,
        ThreadPullRequestLink,
    },
};

use super::Store;

/// Shared `SELECT` column list for `thread_pull_requests` rows.
const THREAD_PR_SELECT: &str = "SELECT thread_id, host, repository_key, pr_number,
        url, title, state, head_branch, base_branch,
        review_decision, checks_state, mergeability, source, linked_at, updated_at
     FROM thread_pull_requests";

impl Store {
    /// Upserts one thread-to-pull-request association, preserving `created` provenance on refresh.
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

        let tx = self.write_tx()?;
        let existing: Option<(String, i64)> = tx
            .prepare_cached(
                "SELECT source, linked_at FROM thread_pull_requests
                 WHERE thread_id = ? AND host = ? AND repository_key = ? AND pr_number = ?",
            )?
            .query_row(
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

        Ok(ThreadPullRequestLink {
            thread_id: record.thread_id,
            host: normalized_host,
            repository_key: normalized_repo,
            pr_number: record.pr_number,
            url: record.url.clone(),
            title: record.title.clone(),
            state: record.state,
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
        let mut stmt = self.connection.prepare_cached(&sql)?;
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
            self.connection.prepare_cached(
                "SELECT tpr.thread_id, t.workspace_id, t.title AS title, t.archived_at,
                        t.worktree_path, t.worktree_branch, tpr.source, tpr.linked_at, tpr.updated_at
                 FROM thread_pull_requests tpr
                 INNER JOIN threads t ON t.id = tpr.thread_id
                 WHERE tpr.host = ? AND tpr.repository_key = ? AND tpr.pr_number = ?
                   AND t.workspace_id = ?
                 ORDER BY tpr.updated_at DESC, t.updated_at DESC",
            )?
        } else {
            self.connection.prepare_cached(
                "SELECT tpr.thread_id, t.workspace_id, t.title AS title, t.archived_at,
                        t.worktree_path, t.worktree_branch, tpr.source, tpr.linked_at, tpr.updated_at
                 FROM thread_pull_requests tpr
                 INNER JOIN threads t ON t.id = tpr.thread_id
                 WHERE tpr.host = ? AND tpr.repository_key = ? AND tpr.pr_number = ?
                 ORDER BY tpr.updated_at DESC, t.updated_at DESC",
            )?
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

/// Updates an existing `thread_pull_requests` row, preserving explicit `created`/`linked` provenance on discovery refresh.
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
    } else if prev_source == PullRequestLinkSource::Linked.as_str()
        && record.source == PullRequestLinkSource::Discovered
    {
        PullRequestLinkSource::Linked
    } else {
        record.source
    };
    tx.prepare_cached(
        "UPDATE thread_pull_requests
         SET url = ?, title = ?, state = ?, head_branch = ?, base_branch = ?,
             review_decision = ?, checks_state = ?, mergeability = ?, source = ?, updated_at = ?
         WHERE thread_id = ? AND host = ? AND repository_key = ? AND pr_number = ?",
    )?
    .execute(params![
        &record.url,
        &record.title,
        record.state.as_db_str(),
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
    ])?;
    Ok(kept_source)
}

/// Inserts a new `thread_pull_requests` row.
fn insert_new_thread_pull_request(
    tx: &rusqlite::Transaction<'_>,
    record: &ThreadPullRequestLink,
    normalized_host: &str,
    normalized_repo: &str,
    pr_number_i64: i64,
) -> Result<(), RuntimeError> {
    tx.prepare_cached(
        "INSERT INTO thread_pull_requests (
             thread_id, host, repository_key, pr_number,
             url, title, state, head_branch, base_branch,
             review_decision, checks_state, mergeability, source, linked_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )?
    .execute(params![
        record.thread_id,
        normalized_host,
        normalized_repo,
        pr_number_i64,
        &record.url,
        &record.title,
        record.state.as_db_str(),
        &record.head_branch,
        &record.base_branch,
        record.review_decision.as_str(),
        record.checks_state.as_str(),
        record.mergeability.as_str(),
        record.source.as_str(),
        record.linked_at,
        record.updated_at,
    ])?;
    Ok(())
}

/// Normalizes a host or repository key into canonical trimmed lowercase for primary-key lookups.
fn normalize_lookup_key(raw: &str) -> String {
    raw.trim().to_ascii_lowercase()
}

/// Decodes one `thread_pull_requests` SQLite row into `ThreadPullRequestLink`.
fn read_thread_pull_request_row(row: &Row<'_>) -> Result<ThreadPullRequestLink, rusqlite::Error> {
    let pr_number_i64: i64 = row.get(3)?;
    let state_raw: String = row.get(6)?;
    let state =
        PullRequestState::from_db(&state_raw).ok_or(rusqlite::types::FromSqlError::InvalidType)?;
    let review_raw: String = row.get(9)?;
    let review_decision = PullRequestReviewDecision::parse(&review_raw)
        .ok_or(rusqlite::types::FromSqlError::InvalidType)?;
    let checks_raw: String = row.get(10)?;
    let checks_state = PullRequestChecksState::parse(&checks_raw)
        .ok_or(rusqlite::types::FromSqlError::InvalidType)?;
    let mergeability_raw: String = row.get(11)?;
    let mergeability = PullRequestMergeability::parse(&mergeability_raw)
        .ok_or(rusqlite::types::FromSqlError::InvalidType)?;
    let source_raw: String = row.get(12)?;
    let source = PullRequestLinkSource::parse(&source_raw)
        .ok_or(rusqlite::types::FromSqlError::InvalidType)?;

    Ok(ThreadPullRequestLink {
        thread_id: row.get(0)?,
        host: row.get(1)?,
        repository_key: row.get(2)?,
        pr_number: pr_number_i64.max(0) as u64,
        url: row.get(4)?,
        title: row.get(5)?,
        state,
        head_branch: row.get(7)?,
        base_branch: row.get(8)?,
        review_decision,
        checks_state,
        mergeability,
        source,
        linked_at: row.get(13)?,
        updated_at: row.get(14)?,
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
