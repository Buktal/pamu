//! SQLite persistence for `turn_checkpoints`:
//! CRUD operations, batch turn-summary hydration, FIFO pruning updates,
//! and thread/workspace hidden-ref collection for cleanup.

use std::collections::HashMap;

use rusqlite::{OptionalExtension, Row, params};
use uuid::Uuid;

use crate::{
    RuntimeError,
    checkpoints::{
        CheckpointFileSummary, CheckpointStatus, MAX_CHECKPOINT_FILES_SUMMARY,
        TurnCheckpointSummary,
    },
};

use super::Store;

/// Persisted row model for `turn_checkpoints` carrying full Git ref coordinates and change summary.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct StoredTurnCheckpoint {
    pub turn_id: Uuid,
    pub thread_id: Uuid,
    pub execution_root: String,
    pub repo_root: Option<String>,
    pub status: CheckpointStatus,
    pub before_ref: Option<String>,
    pub before_commit: Option<String>,
    pub before_head: Option<String>,
    pub after_ref: Option<String>,
    pub after_commit: Option<String>,
    pub after_head: Option<String>,
    pub files: Vec<CheckpointFileSummary>,
    pub total_files: u32,
    pub total_additions: u32,
    pub total_deletions: u32,
    pub error_code: Option<String>,
    pub error_message: Option<String>,
    pub restored_at: Option<i64>,
    pub created_at: i64,
    pub updated_at: i64,
}

impl StoredTurnCheckpoint {
    /// Projects this persisted row into the UI-facing `TurnCheckpointSummary` DTO.
    pub(crate) fn to_summary(&self) -> TurnCheckpointSummary {
        let mut files = self.files.clone();
        let files_truncated = self.total_files as usize > MAX_CHECKPOINT_FILES_SUMMARY
            || files.len() > MAX_CHECKPOINT_FILES_SUMMARY;
        if files.len() > MAX_CHECKPOINT_FILES_SUMMARY {
            files.truncate(MAX_CHECKPOINT_FILES_SUMMARY);
        }
        let head_changed = self.before_head != self.after_head
            && (self.before_head.is_some() || self.after_head.is_some())
            && matches!(
                self.status,
                CheckpointStatus::Ready
                    | CheckpointStatus::Restored
                    | CheckpointStatus::PartiallyRestored
                    | CheckpointStatus::Pruned
            );
        TurnCheckpointSummary {
            turn_id: self.turn_id,
            status: self.status,
            execution_root: self.execution_root.clone(),
            files,
            total_files: self.total_files,
            total_additions: self.total_additions,
            total_deletions: self.total_deletions,
            files_truncated,
            head_changed,
            error_code: self.error_code.clone(),
            error_message: self.error_message.clone(),
            restored_at: self.restored_at,
            updated_at: self.updated_at,
        }
    }
}

/// Paired repository root and hidden Git reference collected for batch ref deletion.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct StoredCheckpointRef {
    pub repo_root: String,
    pub ref_name: String,
}

/// Shared column list for `turn_checkpoints` queries.
const TURN_CHECKPOINT_COLUMNS: &str = "turn_id, thread_id, execution_root, repo_root, status, before_ref, before_commit, before_head, after_ref, after_commit, after_head, files_json, total_files, total_additions, total_deletions, error_code, error_message, restored_at, created_at, updated_at";

impl Store {
    /// Inserts or replaces one turn checkpoint record in `turn_checkpoints`.
    pub fn upsert_turn_checkpoint(
        &mut self,
        record: &StoredTurnCheckpoint,
    ) -> Result<(), RuntimeError> {
        let files_json = serde_json::to_string(&record.files)
            .map_err(|err| rusqlite::Error::ToSqlConversionFailure(Box::new(err)))?;
        let tx = self.write_tx()?;
        tx.prepare_cached(
            "INSERT INTO turn_checkpoints (
                 turn_id, thread_id, execution_root, repo_root, status,
                 before_ref, before_commit, before_head, after_ref, after_commit, after_head,
                 files_json, total_files, total_additions, total_deletions,
                 error_code, error_message, restored_at, created_at, updated_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(turn_id) DO UPDATE SET
                 execution_root = excluded.execution_root,
                 repo_root = excluded.repo_root,
                 status = excluded.status,
                 before_ref = excluded.before_ref,
                 before_commit = excluded.before_commit,
                 before_head = excluded.before_head,
                 after_ref = excluded.after_ref,
                 after_commit = excluded.after_commit,
                 after_head = excluded.after_head,
                 files_json = excluded.files_json,
                 total_files = excluded.total_files,
                 total_additions = excluded.total_additions,
                 total_deletions = excluded.total_deletions,
                 error_code = excluded.error_code,
                 error_message = excluded.error_message,
                 restored_at = excluded.restored_at,
                 updated_at = excluded.updated_at",
        )?
        .execute(params![
            record.turn_id,
            record.thread_id,
            &record.execution_root,
            record.repo_root.as_deref(),
            record.status.as_str(),
            record.before_ref.as_deref(),
            record.before_commit.as_deref(),
            record.before_head.as_deref(),
            record.after_ref.as_deref(),
            record.after_commit.as_deref(),
            record.after_head.as_deref(),
            files_json,
            i64::from(record.total_files),
            i64::from(record.total_additions),
            i64::from(record.total_deletions),
            record.error_code.as_deref(),
            record.error_message.as_deref(),
            record.restored_at,
            record.created_at,
            record.updated_at,
        ])?;
        tx.commit()?;
        self.record_write_tx();
        Ok(())
    }

    /// Loads one persisted turn checkpoint by `(thread_id, turn_id)`.
    pub fn turn_checkpoint(
        &self,
        thread_id: Uuid,
        turn_id: Uuid,
    ) -> Result<Option<StoredTurnCheckpoint>, RuntimeError> {
        let sql = format!(
            "SELECT {TURN_CHECKPOINT_COLUMNS} FROM turn_checkpoints WHERE thread_id = ? AND turn_id = ?"
        );
        let mut stmt = self.connection.prepare_cached(&sql)?;
        Ok(stmt
            .query_row(params![thread_id, turn_id], read_turn_checkpoint)
            .optional()?)
    }

    /// Lists all checkpoints belonging to `thread_id` ordered newest-first by `created_at`.
    pub fn list_thread_checkpoints(
        &self,
        thread_id: Uuid,
    ) -> Result<Vec<StoredTurnCheckpoint>, RuntimeError> {
        let sql = format!(
            "SELECT {TURN_CHECKPOINT_COLUMNS}
             FROM turn_checkpoints
             WHERE thread_id = ?
             ORDER BY created_at DESC, turn_id DESC"
        );
        let mut stmt = self.connection.prepare_cached(&sql)?;
        let rows = stmt
            .query_map([thread_id], read_turn_checkpoint)?
            .collect::<Result<Vec<_>, _>>()?;
        Ok(rows)
    }

    /// Batch-loads UI-facing `TurnCheckpointSummary` records for the requested `turn_ids`.
    pub(super) fn load_turn_checkpoint_summaries(
        &self,
        thread_id: Uuid,
        turn_ids: &[Uuid],
    ) -> Result<HashMap<Uuid, TurnCheckpointSummary>, RuntimeError> {
        let mut summaries = HashMap::new();
        if turn_ids.is_empty() {
            return Ok(summaries);
        }
        for chunk in turn_ids.chunks(250) {
            let placeholders = vec!["?"; chunk.len()].join(", ");
            let sql = format!(
                "SELECT {TURN_CHECKPOINT_COLUMNS}
                 FROM turn_checkpoints
                 WHERE thread_id = ? AND turn_id IN ({placeholders})"
            );
            let mut stmt = self.connection.prepare(&sql)?;
            let mut param_refs: Vec<&dyn rusqlite::ToSql> = Vec::with_capacity(chunk.len() + 1);
            param_refs.push(&thread_id);
            for turn_id in chunk {
                param_refs.push(turn_id);
            }
            let rows = stmt.query_map(param_refs.as_slice(), read_turn_checkpoint)?;
            for row in rows {
                let record = row?;
                summaries.insert(record.turn_id, record.to_summary());
            }
        }
        Ok(summaries)
    }

    /// Updates status and restoration timestamp across multiple turn checkpoints in one atomic write transaction.
    pub fn update_turn_checkpoints_status(
        &mut self,
        thread_id: Uuid,
        updates: &[(Uuid, CheckpointStatus)],
        restored_at: Option<i64>,
        updated_at: i64,
    ) -> Result<Vec<Uuid>, RuntimeError> {
        if updates.is_empty() {
            return Ok(Vec::new());
        }
        let tx = self.write_tx()?;
        let mut updated_turn_ids = Vec::with_capacity(updates.len());
        {
            let mut stmt = tx.prepare_cached(
                "UPDATE turn_checkpoints
                 SET status = ?, restored_at = COALESCE(?, restored_at), error_code = NULL, error_message = NULL, updated_at = ?
                 WHERE thread_id = ? AND turn_id = ?",
            )?;
            for &(turn_id, status) in updates {
                let changed = stmt.execute(params![
                    status.as_str(),
                    restored_at,
                    updated_at,
                    thread_id,
                    turn_id,
                ])?;
                if changed > 0 {
                    updated_turn_ids.push(turn_id);
                }
            }
        }
        tx.commit()?;
        self.record_write_tx();
        Ok(updated_turn_ids)
    }

    /// Marks pruned checkpoints as `pruned` while preserving their file statistics and clearing refs.
    pub fn mark_turn_checkpoints_pruned(
        &mut self,
        turn_ids: &[Uuid],
        updated_at: i64,
    ) -> Result<usize, RuntimeError> {
        if turn_ids.is_empty() {
            return Ok(0);
        }
        let tx = self.write_tx()?;
        let mut total = 0usize;
        {
            let mut stmt = tx.prepare_cached(
                "UPDATE turn_checkpoints
                 SET status = 'pruned', before_ref = NULL, after_ref = NULL, updated_at = ?
                 WHERE turn_id = ?",
            )?;
            for turn_id in turn_ids {
                total += stmt.execute(params![updated_at, turn_id])?;
            }
        }
        tx.commit()?;
        self.record_write_tx();
        Ok(total)
    }

    /// Collects all hidden Git refs (`before_ref`, `after_ref`) owned by `thread_id`.
    pub fn collect_thread_checkpoint_refs(
        &self,
        thread_id: Uuid,
    ) -> Result<Vec<StoredCheckpointRef>, RuntimeError> {
        let mut stmt = self.connection.prepare_cached(
            "SELECT repo_root, before_ref, after_ref
             FROM turn_checkpoints
             WHERE thread_id = ? AND repo_root IS NOT NULL",
        )?;
        collect_refs_from_rows(stmt.query_map([thread_id], read_ref_tuple)?)
    }

    /// Collects all hidden Git refs owned by any thread belonging to `workspace_id`.
    pub fn collect_workspace_checkpoint_refs(
        &self,
        workspace_id: Uuid,
    ) -> Result<Vec<StoredCheckpointRef>, RuntimeError> {
        let mut stmt = self.connection.prepare_cached(
            "SELECT tc.repo_root, tc.before_ref, tc.after_ref
             FROM turn_checkpoints tc
             JOIN threads t ON t.id = tc.thread_id
             WHERE t.workspace_id = ? AND tc.repo_root IS NOT NULL",
        )?;
        collect_refs_from_rows(stmt.query_map([workspace_id], read_ref_tuple)?)
    }
}

/// Decodes a `(repo_root, before_ref, after_ref)` tuple row.
fn read_ref_tuple(row: &Row<'_>) -> rusqlite::Result<(String, Option<String>, Option<String>)> {
    Ok((row.get(0)?, row.get(1)?, row.get(2)?))
}

/// Flattens `(repo_root, before_ref, after_ref)` rows into `StoredCheckpointRef` entries.
fn collect_refs_from_rows<I>(rows: I) -> Result<Vec<StoredCheckpointRef>, RuntimeError>
where
    I: Iterator<Item = rusqlite::Result<(String, Option<String>, Option<String>)>>,
{
    let mut refs = Vec::new();
    for row in rows {
        let (repo_root, before_ref, after_ref) = row?;
        if let Some(ref_name) = before_ref {
            refs.push(StoredCheckpointRef {
                repo_root: repo_root.clone(),
                ref_name,
            });
        }
        if let Some(ref_name) = after_ref {
            refs.push(StoredCheckpointRef {
                repo_root,
                ref_name,
            });
        }
    }
    Ok(refs)
}

/// Decodes one `turn_checkpoints` query row into `StoredTurnCheckpoint`.
fn read_turn_checkpoint(row: &Row<'_>) -> rusqlite::Result<StoredTurnCheckpoint> {
    let status_raw: String = row.get("status")?;
    let status =
        CheckpointStatus::parse(&status_raw).ok_or(rusqlite::types::FromSqlError::InvalidType)?;
    let files_json: String = row.get("files_json")?;
    let files: Vec<CheckpointFileSummary> = serde_json::from_str(&files_json)
        .map_err(|_| rusqlite::types::FromSqlError::InvalidType)?;
    Ok(StoredTurnCheckpoint {
        turn_id: row.get("turn_id")?,
        thread_id: row.get("thread_id")?,
        execution_root: row.get("execution_root")?,
        repo_root: row.get("repo_root")?,
        status,
        before_ref: row.get("before_ref")?,
        before_commit: row.get("before_commit")?,
        before_head: row.get("before_head")?,
        after_ref: row.get("after_ref")?,
        after_commit: row.get("after_commit")?,
        after_head: row.get("after_head")?,
        files,
        total_files: row.get::<_, i64>("total_files")?.max(0) as u32,
        total_additions: row.get::<_, i64>("total_additions")?.max(0) as u32,
        total_deletions: row.get::<_, i64>("total_deletions")?.max(0) as u32,
        error_code: row.get("error_code")?,
        error_message: row.get("error_message")?,
        restored_at: row.get("restored_at")?,
        created_at: row.get("created_at")?,
        updated_at: row.get("updated_at")?,
    })
}
