//! Pure 3NF SQLite persistence for `turn_checkpoints` (1:1 keyed on `turn_id` with zero redundant `thread_id`):
//! CRUD operations, batch turn-summary hydration, FIFO pruning updates, and hidden-ref collection.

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
    pub file_count: u32,
    pub addition_count: u32,
    pub deletion_count: u32,
    pub error_code: Option<String>,
    pub error_message: Option<String>,
    pub concurrent_sibling_turn: bool,
    pub restored_at: Option<i64>,
    pub created_at: i64,
    pub updated_at: i64,
}

impl StoredTurnCheckpoint {
    /// Projects this persisted row into the UI-facing `TurnCheckpointSummary` DTO.
    pub(crate) fn to_summary(&self) -> TurnCheckpointSummary {
        let mut files = self.files.clone();
        let files_truncated = self.file_count as usize > MAX_CHECKPOINT_FILES_SUMMARY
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
            file_count: self.file_count,
            addition_count: self.addition_count,
            deletion_count: self.deletion_count,
            files_truncated,
            head_changed,
            error_code: self.error_code.clone(),
            error_message: self.error_message.clone(),
            concurrent_sibling_turn: self.concurrent_sibling_turn,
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

/// Shared joined column projection for `turn_checkpoints tc JOIN turns tu ON tu.id = tc.turn_id`.
const TURN_CHECKPOINT_COLUMNS: &str = "tc.turn_id, tu.thread_id, tc.execution_root_path, tc.repo_root_path, tc.status, tc.before_ref, tc.before_commit, tc.before_head, tc.after_ref, tc.after_commit, tc.after_head, tc.files_json, tc.file_count, tc.addition_count, tc.deletion_count, tc.error_code, tc.error_message, tc.concurrent_sibling_turn, tc.restored_at, tc.created_at, tc.updated_at";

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
                 turn_id, execution_root_path, repo_root_path, status,
                 before_ref, before_commit, before_head, after_ref, after_commit, after_head,
                 files_json, file_count, addition_count, deletion_count,
                 error_code, error_message, concurrent_sibling_turn, restored_at, created_at, updated_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(turn_id) DO UPDATE SET
                 execution_root_path = excluded.execution_root_path,
                 repo_root_path = excluded.repo_root_path,
                 status = excluded.status,
                 before_ref = excluded.before_ref,
                 before_commit = excluded.before_commit,
                 before_head = excluded.before_head,
                 after_ref = excluded.after_ref,
                 after_commit = excluded.after_commit,
                 after_head = excluded.after_head,
                 files_json = excluded.files_json,
                 file_count = excluded.file_count,
                 addition_count = excluded.addition_count,
                 deletion_count = excluded.deletion_count,
                 error_code = excluded.error_code,
                 error_message = excluded.error_message,
                 concurrent_sibling_turn = excluded.concurrent_sibling_turn,
                 restored_at = excluded.restored_at,
                 updated_at = excluded.updated_at",
        )?
        .execute(params![
            record.turn_id,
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
            i64::from(record.file_count),
            i64::from(record.addition_count),
            i64::from(record.deletion_count),
            record.error_code.as_deref(),
            record.error_message.as_deref(),
            i64::from(record.concurrent_sibling_turn),
            record.restored_at,
            record.created_at,
            record.updated_at,
        ])?;
        tx.commit()?;
        Ok(())
    }

    /// Loads one persisted turn checkpoint belonging to `(thread_id, turn_id)`.
    pub fn turn_checkpoint(
        &self,
        thread_id: Uuid,
        turn_id: Uuid,
    ) -> Result<Option<StoredTurnCheckpoint>, RuntimeError> {
        let sql = format!(
            "SELECT {TURN_CHECKPOINT_COLUMNS}
             FROM turn_checkpoints tc
             JOIN turns tu ON tu.id = tc.turn_id
             WHERE tu.thread_id = ?1 AND tc.turn_id = ?2"
        );
        let mut stmt = self.connection.prepare_cached(&sql)?;
        Ok(stmt
            .query_row(params![thread_id, turn_id], read_turn_checkpoint)
            .optional()?)
    }

    /// Lists all checkpoints belonging to `thread_id` ordered newest-first by turn ordinal.
    pub fn list_thread_checkpoints(
        &self,
        thread_id: Uuid,
    ) -> Result<Vec<StoredTurnCheckpoint>, RuntimeError> {
        let sql = format!(
            "SELECT {TURN_CHECKPOINT_COLUMNS}
             FROM turns tu
             JOIN turn_checkpoints tc ON tc.turn_id = tu.id
             WHERE tu.thread_id = ?1
             ORDER BY tu.ordinal DESC"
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
                 FROM turn_checkpoints tc
                 JOIN turns tu ON tu.id = tc.turn_id
                 WHERE tu.thread_id = ? AND tc.turn_id IN ({placeholders})"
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
                 SET status = ?1,
                     restored_at = COALESCE(?2, restored_at),
                     error_code = NULL,
                     error_message = NULL,
                     updated_at = ?3
                 WHERE turn_id = ?4
                   AND EXISTS (SELECT 1 FROM turns WHERE id = ?4 AND thread_id = ?5)",
            )?;
            for &(turn_id, status) in updates {
                let changed = stmt.execute(params![
                    status.as_str(),
                    restored_at,
                    updated_at,
                    turn_id,
                    thread_id,
                ])?;
                if changed > 0 {
                    updated_turn_ids.push(turn_id);
                }
            }
        }
        tx.commit()?;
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
                 SET status = 'pruned', before_ref = NULL, after_ref = NULL, updated_at = ?1
                 WHERE turn_id = ?2",
            )?;
            for turn_id in turn_ids {
                total += stmt.execute(params![updated_at, turn_id])?;
            }
        }
        tx.commit()?;
        Ok(total)
    }

    /// Collects all hidden Git refs (`before_ref`, `after_ref`) owned by `thread_id`.
    pub fn collect_thread_checkpoint_refs(
        &self,
        thread_id: Uuid,
    ) -> Result<Vec<StoredCheckpointRef>, RuntimeError> {
        let mut stmt = self.connection.prepare_cached(
            "SELECT tc.repo_root_path, tc.before_ref, tc.after_ref
             FROM turns tu
             JOIN turn_checkpoints tc ON tc.turn_id = tu.id
             WHERE tu.thread_id = ?1 AND tc.repo_root_path IS NOT NULL",
        )?;
        collect_refs_from_rows(stmt.query_map([thread_id], read_ref_tuple)?)
    }
}

/// Collects all hidden Git refs (`before_ref`, `after_ref`) owned by `thread_ids` within an open transaction.
pub(in crate::storage) fn collect_threads_checkpoint_refs_tx(
    tx: &rusqlite::Transaction<'_>,
    thread_ids: &[Uuid],
) -> Result<Vec<StoredCheckpointRef>, RuntimeError> {
    let mut refs = Vec::new();
    let mut stmt = tx.prepare_cached(
        "SELECT tc.repo_root_path, tc.before_ref, tc.after_ref
         FROM turns tu
         JOIN turn_checkpoints tc ON tc.turn_id = tu.id
         WHERE tu.thread_id = ?1 AND tc.repo_root_path IS NOT NULL",
    )?;
    for &thread_id in thread_ids {
        refs.extend(collect_refs_from_rows(
            stmt.query_map([thread_id], read_ref_tuple)?,
        )?);
    }
    Ok(refs)
}

/// Decodes a `(repo_root_path, before_ref, after_ref)` tuple row.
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

/// Decodes one joined `turn_checkpoints` query row into `StoredTurnCheckpoint`.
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
        execution_root: row.get("execution_root_path")?,
        repo_root: row.get("repo_root_path")?,
        status,
        before_ref: row.get("before_ref")?,
        before_commit: row.get("before_commit")?,
        before_head: row.get("before_head")?,
        after_ref: row.get("after_ref")?,
        after_commit: row.get("after_commit")?,
        after_head: row.get("after_head")?,
        files,
        file_count: row.get::<_, i64>("file_count")?.max(0) as u32,
        addition_count: row.get::<_, i64>("addition_count")?.max(0) as u32,
        deletion_count: row.get::<_, i64>("deletion_count")?.max(0) as u32,
        error_code: row.get("error_code")?,
        error_message: row.get("error_message")?,
        concurrent_sibling_turn: row.get::<_, i64>("concurrent_sibling_turn")? != 0,
        restored_at: row.get("restored_at")?,
        created_at: row.get("created_at")?,
        updated_at: row.get("updated_at")?,
    })
}
