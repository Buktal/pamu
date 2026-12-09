//! SQLite persistence for `turn_checkpoints` and `checkpoint_restore_txs`:
//! CRUD operations, batch turn-summary hydration, interrupted-restore queries,
//! FIFO pruning updates, and thread/workspace hidden-ref collection for cleanup.

use std::collections::HashMap;

use rusqlite::{OptionalExtension, Row, params};
use uuid::Uuid;

use crate::{
    RuntimeError,
    checkpoints::{
        CheckpointFileSummary, CheckpointRestoreScope, CheckpointRestoreTxStatus, CheckpointStatus,
        InterruptedCheckpointRestore, MAX_CHECKPOINT_FILES_SUMMARY, TurnCheckpointSummary,
    },
};

use super::Store;

/// Persisted row model for `turn_checkpoints` carrying full Git ref coordinates and change summary.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct StoredTurnCheckpoint {
    pub turn_id: Uuid,
    pub thread_id: Uuid,
    pub workspace_id: Option<Uuid>,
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
        TurnCheckpointSummary {
            turn_id: self.turn_id,
            status: self.status,
            execution_root: self.execution_root.clone(),
            files,
            total_files: self.total_files,
            total_additions: self.total_additions,
            total_deletions: self.total_deletions,
            files_truncated,
            error_code: self.error_code.clone(),
            error_message: self.error_message.clone(),
            restored_at: self.restored_at,
            updated_at: self.updated_at,
        }
    }
}

/// Persisted row model for `checkpoint_restore_txs` tracking transactional restore lifecycle.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct StoredCheckpointRestoreTx {
    pub id: Uuid,
    pub thread_id: Uuid,
    pub target_turn_id: Uuid,
    pub scope: CheckpointRestoreScope,
    pub execution_root: String,
    pub repo_root: String,
    pub pre_restore_ref: String,
    pub pre_restore_commit: String,
    pub selected_paths: Vec<String>,
    pub status: CheckpointRestoreTxStatus,
    pub error_code: Option<String>,
    pub error_message: Option<String>,
    pub started_at: i64,
    pub finished_at: Option<i64>,
}

impl StoredCheckpointRestoreTx {
    /// Projects an interrupted restore transaction into the UI-facing `InterruptedCheckpointRestore` DTO.
    pub(crate) fn to_interrupted_summary(
        &self,
        pre_restore_ref_available: bool,
    ) -> InterruptedCheckpointRestore {
        InterruptedCheckpointRestore {
            tx_id: self.id,
            thread_id: self.thread_id,
            target_turn_id: self.target_turn_id,
            scope: self.scope,
            execution_root: self.execution_root.clone(),
            selected_paths: self.selected_paths.clone(),
            pre_restore_ref_available,
            error_code: self.error_code.clone(),
            error_message: self.error_message.clone(),
            started_at: self.started_at,
            finished_at: self.finished_at,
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
const TURN_CHECKPOINT_COLUMNS: &str = "turn_id, thread_id, workspace_id, execution_root, repo_root, status, before_ref, before_commit, before_head, after_ref, after_commit, after_head, files_json, total_files, total_additions, total_deletions, error_code, error_message, restored_at, created_at, updated_at";

/// Shared column list for `checkpoint_restore_txs` queries.
const RESTORE_TX_COLUMNS: &str = "id, thread_id, target_turn_id, scope, execution_root, repo_root, pre_restore_ref, pre_restore_commit, selected_paths_json, status, error_code, error_message, started_at, finished_at";

impl Store {
    /// Inserts or replaces one turn checkpoint record in `turn_checkpoints`.
    pub fn upsert_turn_checkpoint(
        &mut self,
        record: &StoredTurnCheckpoint,
    ) -> Result<(), RuntimeError> {
        let files_json = serde_json::to_string(&record.files)
            .map_err(|err| rusqlite::Error::ToSqlConversionFailure(Box::new(err)))?;
        let tx = self.connection.transaction()?;
        tx.execute(
            "INSERT INTO turn_checkpoints (
                 turn_id, thread_id, workspace_id, execution_root, repo_root, status,
                 before_ref, before_commit, before_head, after_ref, after_commit, after_head,
                 files_json, total_files, total_additions, total_deletions,
                 error_code, error_message, restored_at, created_at, updated_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(turn_id) DO UPDATE SET
                 workspace_id = excluded.workspace_id,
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
            params![
                record.turn_id,
                record.thread_id,
                record.workspace_id,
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
            ],
        )?;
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
        Ok(self
            .connection
            .query_row(&sql, params![thread_id, turn_id], read_turn_checkpoint)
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
             ORDER BY created_at DESC, rowid DESC"
        );
        let mut stmt = self.connection.prepare(&sql)?;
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

    /// Updates status, restoration timestamp, and optional error fields on one turn checkpoint.
    #[allow(clippy::too_many_arguments)]
    pub fn update_turn_checkpoint_status(
        &mut self,
        thread_id: Uuid,
        turn_id: Uuid,
        status: CheckpointStatus,
        restored_at: Option<i64>,
        error_code: Option<&str>,
        error_message: Option<&str>,
        updated_at: i64,
    ) -> Result<bool, RuntimeError> {
        let tx = self.connection.transaction()?;
        let changed = tx.execute(
            "UPDATE turn_checkpoints
             SET status = ?, restored_at = COALESCE(?, restored_at), error_code = ?, error_message = ?, updated_at = ?
             WHERE thread_id = ? AND turn_id = ?",
            params![
                status.as_str(),
                restored_at,
                error_code,
                error_message,
                updated_at,
                thread_id,
                turn_id,
            ],
        )?;
        tx.commit()?;
        self.record_write_tx();
        Ok(changed > 0)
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
        let tx = self.connection.transaction()?;
        let mut total = 0usize;
        {
            let mut stmt = tx.prepare(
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

    /// Collects all hidden Git refs (`before_ref`, `after_ref`, `pre_restore_ref`) owned by `thread_id`.
    pub fn collect_thread_checkpoint_refs(
        &self,
        thread_id: Uuid,
    ) -> Result<Vec<StoredCheckpointRef>, RuntimeError> {
        let mut refs = Vec::new();
        let mut cp_stmt = self.connection.prepare(
            "SELECT repo_root, before_ref, after_ref
             FROM turn_checkpoints
             WHERE thread_id = ? AND repo_root IS NOT NULL",
        )?;
        let cp_rows = cp_stmt.query_map([thread_id], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, Option<String>>(1)?,
                row.get::<_, Option<String>>(2)?,
            ))
        })?;
        for row in cp_rows {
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

        let mut tx_stmt = self.connection.prepare(
            "SELECT repo_root, pre_restore_ref
             FROM checkpoint_restore_txs
             WHERE thread_id = ? AND pre_restore_ref != ''",
        )?;
        let tx_rows = tx_stmt.query_map([thread_id], |row| {
            Ok(StoredCheckpointRef {
                repo_root: row.get(0)?,
                ref_name: row.get(1)?,
            })
        })?;
        for row in tx_rows {
            refs.push(row?);
        }
        Ok(refs)
    }

    /// Collects all hidden Git refs owned by any thread belonging to `workspace_id`.
    pub fn collect_workspace_checkpoint_refs(
        &self,
        workspace_id: Uuid,
    ) -> Result<Vec<StoredCheckpointRef>, RuntimeError> {
        let mut refs = Vec::new();
        let mut cp_stmt = self.connection.prepare(
            "SELECT tc.repo_root, tc.before_ref, tc.after_ref
             FROM turn_checkpoints tc
             JOIN threads t ON t.id = tc.thread_id
             WHERE t.workspace_id = ? AND tc.repo_root IS NOT NULL",
        )?;
        let cp_rows = cp_stmt.query_map([workspace_id], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, Option<String>>(1)?,
                row.get::<_, Option<String>>(2)?,
            ))
        })?;
        for row in cp_rows {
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

        let mut tx_stmt = self.connection.prepare(
            "SELECT tx.repo_root, tx.pre_restore_ref
             FROM checkpoint_restore_txs tx
             JOIN threads t ON t.id = tx.thread_id
             WHERE t.workspace_id = ? AND tx.pre_restore_ref != ''",
        )?;
        let tx_rows = tx_stmt.query_map([workspace_id], |row| {
            Ok(StoredCheckpointRef {
                repo_root: row.get(0)?,
                ref_name: row.get(1)?,
            })
        })?;
        for row in tx_rows {
            refs.push(row?);
        }
        Ok(refs)
    }

    /// Inserts a newly started checkpoint restore transaction row (`applying`).
    pub fn insert_checkpoint_restore_tx(
        &mut self,
        record: &StoredCheckpointRestoreTx,
    ) -> Result<(), RuntimeError> {
        let selected_paths_json = serde_json::to_string(&record.selected_paths)
            .map_err(|err| rusqlite::Error::ToSqlConversionFailure(Box::new(err)))?;
        let tx = self.connection.transaction()?;
        tx.execute(
            "INSERT INTO checkpoint_restore_txs (
                 id, thread_id, target_turn_id, scope, execution_root, repo_root,
                 pre_restore_ref, pre_restore_commit, selected_paths_json, status,
                 error_code, error_message, started_at, finished_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            params![
                record.id,
                record.thread_id,
                record.target_turn_id,
                record.scope.as_str(),
                &record.execution_root,
                &record.repo_root,
                &record.pre_restore_ref,
                &record.pre_restore_commit,
                selected_paths_json,
                record.status.as_str(),
                record.error_code.as_deref(),
                record.error_message.as_deref(),
                record.started_at,
                record.finished_at,
            ],
        )?;
        tx.commit()?;
        self.record_write_tx();
        Ok(())
    }

    /// Loads one persisted checkpoint restore transaction by its UUID.
    pub fn checkpoint_restore_tx(
        &self,
        tx_id: Uuid,
    ) -> Result<Option<StoredCheckpointRestoreTx>, RuntimeError> {
        let sql = format!("SELECT {RESTORE_TX_COLUMNS} FROM checkpoint_restore_txs WHERE id = ?");
        Ok(self
            .connection
            .query_row(&sql, [tx_id], read_restore_tx)
            .optional()?)
    }

    /// Loads the latest `interrupted` restore transaction for `thread_id`, if any.
    pub fn latest_interrupted_restore_for_thread(
        &self,
        thread_id: Uuid,
    ) -> Result<Option<StoredCheckpointRestoreTx>, RuntimeError> {
        let sql = format!(
            "SELECT {RESTORE_TX_COLUMNS}
             FROM checkpoint_restore_txs
             WHERE thread_id = ? AND status = 'interrupted'
             ORDER BY started_at DESC, rowid DESC
             LIMIT 1"
        );
        Ok(self
            .connection
            .query_row(&sql, [thread_id], read_restore_tx)
            .optional()?)
    }

    /// Transitions one restore transaction to a terminal or reconciled status.
    pub fn update_checkpoint_restore_tx_status(
        &mut self,
        tx_id: Uuid,
        status: CheckpointRestoreTxStatus,
        error_code: Option<&str>,
        error_message: Option<&str>,
        finished_at: Option<i64>,
    ) -> Result<bool, RuntimeError> {
        let tx = self.connection.transaction()?;
        let changed = tx.execute(
            "UPDATE checkpoint_restore_txs
             SET status = ?, error_code = ?, error_message = ?, finished_at = COALESCE(?, finished_at)
             WHERE id = ?",
            params![
                status.as_str(),
                error_code,
                error_message,
                finished_at,
                tx_id,
            ],
        )?;
        tx.commit()?;
        self.record_write_tx();
        Ok(changed > 0)
    }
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
        workspace_id: row.get("workspace_id")?,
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

/// Decodes one `checkpoint_restore_txs` query row into `StoredCheckpointRestoreTx`.
fn read_restore_tx(row: &Row<'_>) -> rusqlite::Result<StoredCheckpointRestoreTx> {
    let scope_raw: String = row.get("scope")?;
    let scope = CheckpointRestoreScope::parse(&scope_raw)
        .ok_or(rusqlite::types::FromSqlError::InvalidType)?;
    let status_raw: String = row.get("status")?;
    let status = CheckpointRestoreTxStatus::parse(&status_raw)
        .ok_or(rusqlite::types::FromSqlError::InvalidType)?;
    let selected_paths_json: String = row.get("selected_paths_json")?;
    let selected_paths: Vec<String> = serde_json::from_str(&selected_paths_json)
        .map_err(|_| rusqlite::types::FromSqlError::InvalidType)?;
    Ok(StoredCheckpointRestoreTx {
        id: row.get("id")?,
        thread_id: row.get("thread_id")?,
        target_turn_id: row.get("target_turn_id")?,
        scope,
        execution_root: row.get("execution_root")?,
        repo_root: row.get("repo_root")?,
        pre_restore_ref: row.get("pre_restore_ref")?,
        pre_restore_commit: row.get("pre_restore_commit")?,
        selected_paths,
        status,
        error_code: row.get("error_code")?,
        error_message: row.get("error_message")?,
        started_at: row.get("started_at")?,
        finished_at: row.get("finished_at")?,
    })
}
