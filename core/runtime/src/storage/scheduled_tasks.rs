//! SQLite persistence for `scheduled_tasks` and `scheduled_task_runs` (`STRICT` tables),
//! enforcing transactional task limits, bounded run history pruning, and workspace/thread integrity.

use pamu_provider_api::{PermissionMode, WorkspaceReference};
use rusqlite::{OptionalExtension, Row, Transaction, params};
use uuid::Uuid;

use crate::{
    RuntimeError,
    error::RuntimeCoreError,
    scheduled_tasks::{
        ScheduledTask, ScheduledTaskDestinationMode, ScheduledTaskError,
        ScheduledTaskLifecycleStatus, ScheduledTaskPolicy, ScheduledTaskRun,
        ScheduledTaskRunStatus, ScheduledTaskRunTrigger, ScheduledTaskSkipReason,
        ScheduledTaskWorktreeConfig, TaskSchedule,
    },
    storage::Store,
};

const MILLIS_PER_DAY: i64 = 86_400_000;

/// Shared `SELECT` projection joining workspace display metadata onto `scheduled_tasks`.
const SCHEDULED_TASK_SELECT: &str = "\
SELECT s.id, s.workspace_id, w.name AS workspace_name, w.path AS workspace_path,
       s.title, s.prompt, s.rich_prompt_json, s.references_json,
       s.is_enabled, s.lifecycle_status, s.schedule_json, s.destination_mode,
       s.bound_thread_id, s.worktree_config_json, s.provider_id, s.instance_id,
       s.model_id, s.reasoning_effort, s.permission_mode, s.gate_command,
       s.next_run_at, s.last_run_at, s.last_run_status, s.last_run_error_message,
       s.scheduled_run_count, s.manual_run_count, s.created_at, s.updated_at
FROM scheduled_tasks s
JOIN workspaces w ON w.id = s.workspace_id";

/// Persisted scheduled-task row write payload assembled after validation outside SQLite.
pub(crate) struct InsertScheduledTaskRow {
    pub id: Uuid,
    pub workspace_id: Uuid,
    pub title: String,
    pub prompt: String,
    pub rich_prompt_json: Option<String>,
    pub references: Vec<WorkspaceReference>,
    pub enabled: bool,
    pub lifecycle_status: ScheduledTaskLifecycleStatus,
    pub schedule: TaskSchedule,
    pub destination_mode: ScheduledTaskDestinationMode,
    pub bound_thread_id: Option<Uuid>,
    pub worktree_config: ScheduledTaskWorktreeConfig,
    pub provider: String,
    pub instance_id: String,
    pub model_id: Option<String>,
    pub reasoning_effort: Option<String>,
    pub permission_mode: PermissionMode,
    pub gate_command: Option<String>,
    pub next_run_at: Option<i64>,
    pub now_ms: i64,
}

/// Persisted run record insert payload written when claiming or recording a skipped execution.
pub(crate) struct InsertScheduledTaskRunRow {
    pub id: Uuid,
    pub task_id: Uuid,
    pub trigger_kind: ScheduledTaskRunTrigger,
    pub scheduled_for_ms: Option<i64>,
    pub status: ScheduledTaskRunStatus,
    pub skip_reason: Option<ScheduledTaskSkipReason>,
    pub gate_exit_code: Option<i32>,
    pub gate_output: Option<String>,
    pub error_message: Option<String>,
    pub thread_id: Option<Uuid>,
    pub turn_id: Option<Uuid>,
    pub started_at: i64,
    pub completed_at: Option<i64>,
    /// Next scheduled slot to persist on the parent task, when advancing a scheduled run.
    pub next_run_at_update: Option<Option<i64>>,
    /// Optional lifecycle transition applied to the parent task (e.g. one-shot `Completed`).
    pub lifecycle_update: Option<(bool, ScheduledTaskLifecycleStatus)>,
}

/// Terminal update payload finalized once a run completes, fails, skips, or interrupts.
pub(crate) struct CompleteScheduledTaskRunRow {
    pub run_id: Uuid,
    pub task_id: Uuid,
    pub status: ScheduledTaskRunStatus,
    pub skip_reason: Option<ScheduledTaskSkipReason>,
    pub gate_exit_code: Option<i32>,
    pub gate_output: Option<String>,
    pub error_message: Option<String>,
    pub thread_id: Option<Uuid>,
    pub turn_id: Option<Uuid>,
    pub completed_at: i64,
    pub lifecycle_update: Option<(bool, ScheduledTaskLifecycleStatus)>,
}

/// Decodes a JSON column into `T`, mapping malformed data to SQLite conversion error.
fn decode_json<T: serde::de::DeserializeOwned>(
    column_idx: usize,
    raw: &str,
) -> rusqlite::Result<T> {
    serde_json::from_str(raw).map_err(|err| {
        rusqlite::Error::FromSqlConversionFailure(
            column_idx,
            rusqlite::types::Type::Text,
            Box::new(err),
        )
    })
}

/// Encodes a serializable field to JSON, mapping failure into `rusqlite::Error`.
fn encode_json<T: serde::Serialize>(value: &T) -> Result<String, rusqlite::Error> {
    serde_json::to_string(value)
        .map_err(|err| rusqlite::Error::ToSqlConversionFailure(Box::new(err)))
}

/// Maps a joined `scheduled_tasks` row into the public `ScheduledTask` contract DTO.
fn read_scheduled_task(row: &Row<'_>) -> rusqlite::Result<ScheduledTask> {
    let references_raw: String = row.get("references_json")?;
    let schedule_raw: String = row.get("schedule_json")?;
    let worktree_raw: String = row.get("worktree_config_json")?;
    let lifecycle_raw: String = row.get("lifecycle_status")?;
    let dest_raw: String = row.get("destination_mode")?;
    let perm_raw: String = row.get("permission_mode")?;
    let last_status_raw: Option<String> = row.get("last_run_status")?;

    let lifecycle_status = ScheduledTaskLifecycleStatus::parse(&lifecycle_raw)
        .ok_or(rusqlite::types::FromSqlError::InvalidType)?;
    let destination_mode = ScheduledTaskDestinationMode::parse(&dest_raw)
        .ok_or(rusqlite::types::FromSqlError::InvalidType)?;
    let permission_mode =
        PermissionMode::parse(&perm_raw).ok_or(rusqlite::types::FromSqlError::InvalidType)?;
    let last_run_status = last_status_raw
        .as_deref()
        .map(|raw| {
            ScheduledTaskRunStatus::parse(raw).ok_or(rusqlite::types::FromSqlError::InvalidType)
        })
        .transpose()?;

    Ok(ScheduledTask {
        id: row.get("id")?,
        workspace_id: row.get("workspace_id")?,
        workspace_name: row.get("workspace_name")?,
        workspace_path: row.get("workspace_path")?,
        title: row.get("title")?,
        prompt: row.get("prompt")?,
        rich_prompt_json: row.get("rich_prompt_json")?,
        references: decode_json(7, &references_raw)?,
        enabled: row.get::<_, i64>("is_enabled")? != 0,
        lifecycle_status,
        schedule: decode_json(10, &schedule_raw)?,
        destination_mode,
        bound_thread_id: row.get("bound_thread_id")?,
        worktree_config: decode_json(13, &worktree_raw)?,
        provider: row.get("provider_id")?,
        instance_id: row.get("instance_id")?,
        model_id: row.get("model_id")?,
        reasoning_effort: row.get("reasoning_effort")?,
        permission_mode,
        gate_command: row.get("gate_command")?,
        next_run_at: row.get("next_run_at")?,
        last_run_at: row.get("last_run_at")?,
        last_run_status,
        last_run_error_message: row.get("last_run_error_message")?,
        scheduled_run_count: row.get::<_, i64>("scheduled_run_count")?.max(0) as u64,
        manual_run_count: row.get::<_, i64>("manual_run_count")?.max(0) as u64,
        created_at: row.get("created_at")?,
        updated_at: row.get("updated_at")?,
    })
}

/// Maps a `scheduled_task_runs` row joined with optional `usage_records` metrics into `ScheduledTaskRun`.
fn read_scheduled_task_run(row: &Row<'_>) -> rusqlite::Result<ScheduledTaskRun> {
    let trigger_raw: String = row.get("trigger_kind")?;
    let status_raw: String = row.get("status")?;
    let skip_raw: Option<String> = row.get("skip_reason")?;
    let trigger_kind = ScheduledTaskRunTrigger::parse(&trigger_raw)
        .ok_or(rusqlite::types::FromSqlError::InvalidType)?;
    let status = ScheduledTaskRunStatus::parse(&status_raw)
        .ok_or(rusqlite::types::FromSqlError::InvalidType)?;
    let skip_reason = skip_raw
        .as_deref()
        .map(|raw| {
            ScheduledTaskSkipReason::parse(raw).ok_or(rusqlite::types::FromSqlError::InvalidType)
        })
        .transpose()?;
    let total_tokens: Option<i64> = row.get("total_tokens")?;
    let duration_ms: Option<i64> = row.get("duration_ms")?;

    Ok(ScheduledTaskRun {
        id: row.get("id")?,
        task_id: row.get("task_id")?,
        trigger_kind,
        scheduled_at: row.get("scheduled_at")?,
        status,
        skip_reason,
        gate_exit_code: row.get("gate_exit_code")?,
        gate_output: row.get("gate_output")?,
        error_message: row.get("error_message")?,
        thread_id: row.get("thread_id")?,
        turn_id: row.get("turn_id")?,
        total_tokens: total_tokens.map(|v| v.max(0) as u64),
        duration_ms: duration_ms.map(|v| v.max(0) as u64),
        started_at: row.get("started_at")?,
        completed_at: row.get("completed_at")?,
    })
}

/// Removes excess and expired run history rows for `task_id` inside the caller's write transaction.
fn prune_task_runs_tx(
    tx: &Transaction<'_>,
    task_id: Uuid,
    policy: ScheduledTaskPolicy,
    now_ms: i64,
) -> Result<(), rusqlite::Error> {
    let retention_ms = policy.retention_days.max(1).saturating_mul(MILLIS_PER_DAY);
    let cutoff_ms = now_ms.saturating_sub(retention_ms);
    tx.prepare_cached("DELETE FROM scheduled_task_runs WHERE task_id = ?1 AND started_at < ?2")?
        .execute(params![task_id, cutoff_ms])?;
    tx.prepare_cached(
        "DELETE FROM scheduled_task_runs
         WHERE id IN (
             SELECT id FROM scheduled_task_runs
             WHERE task_id = ?1
             ORDER BY started_at DESC, rowid DESC
             LIMIT -1 OFFSET ?2
         )",
    )?
    .execute(params![task_id, policy.max_runs_per_task as i64])?;
    Ok(())
}

impl Store {
    /// Lists scheduled tasks in stable creation-recency order so toggling or editing never reorders rows.
    pub(crate) fn list_scheduled_tasks(
        &self,
        workspace_id: Option<Uuid>,
    ) -> Result<Vec<ScheduledTask>, RuntimeError> {
        let rows = if let Some(ws_id) = workspace_id {
            let sql = format!(
                "{SCHEDULED_TASK_SELECT}
                 WHERE s.workspace_id = ?1
                 ORDER BY s.created_at DESC, s.id DESC"
            );
            let mut stmt = self.connection.prepare_cached(&sql)?;
            stmt.query_map([ws_id], read_scheduled_task)?
                .collect::<Result<Vec<_>, _>>()?
        } else {
            let sql = format!(
                "{SCHEDULED_TASK_SELECT}
                 ORDER BY s.created_at DESC, s.id DESC"
            );
            let mut stmt = self.connection.prepare_cached(&sql)?;
            stmt.query_map([], read_scheduled_task)?
                .collect::<Result<Vec<_>, _>>()?
        };
        Ok(rows)
    }

    /// Loads one scheduled task by ID, returning `ScheduledTaskError::NotFound` when absent.
    pub(crate) fn get_scheduled_task(&self, task_id: Uuid) -> Result<ScheduledTask, RuntimeError> {
        let sql = format!("{SCHEDULED_TASK_SELECT} WHERE s.id = ?1");
        let mut stmt = self.connection.prepare_cached(&sql)?;
        stmt.query_row([task_id], read_scheduled_task)
            .optional()?
            .ok_or_else(|| RuntimeError::ScheduledTask(ScheduledTaskError::NotFound))
    }

    /// Inserts a new scheduled task while atomically enforcing `policy.max_tasks` inside `BEGIN IMMEDIATE`.
    pub(crate) fn insert_scheduled_task(
        &mut self,
        row: &InsertScheduledTaskRow,
        policy: ScheduledTaskPolicy,
    ) -> Result<ScheduledTask, RuntimeError> {
        let tx = self.write_tx()?;
        let ws_exists: Option<Uuid> = tx
            .query_row(
                "SELECT id FROM workspaces WHERE id = ?1",
                [row.workspace_id],
                |r| r.get(0),
            )
            .optional()?;
        if ws_exists.is_none() {
            return Err(RuntimeError::Core(RuntimeCoreError::WorkspaceNotFound));
        }
        let current_count: i64 =
            tx.query_row("SELECT COUNT(*) FROM scheduled_tasks", [], |r| r.get(0))?;
        if current_count as usize >= policy.max_tasks {
            return Err(RuntimeError::ScheduledTask(
                ScheduledTaskError::LimitReached,
            ));
        }
        let references_json = encode_json(&row.references)?;
        let schedule_json = encode_json(&row.schedule)?;
        let worktree_json = encode_json(&row.worktree_config)?;
        tx.prepare_cached(
            "INSERT INTO scheduled_tasks (
                 id, workspace_id, title, prompt, rich_prompt_json, references_json,
                 is_enabled, lifecycle_status, schedule_kind, schedule_json, destination_mode,
                 bound_thread_id, worktree_mode, worktree_config_json, provider_id, instance_id,
                 model_id, reasoning_effort, permission_mode, gate_command, next_run_at,
                 created_at, updated_at
             ) VALUES (
                 ?1, ?2, ?3, ?4, ?5, ?6,
                 ?7, ?8, ?9, ?10, ?11,
                 ?12, ?13, ?14, ?15, ?16,
                 ?17, ?18, ?19, ?20, ?21,
                 ?22, ?22
             )",
        )?
        .execute(params![
            row.id,
            row.workspace_id,
            row.title,
            row.prompt,
            row.rich_prompt_json,
            references_json,
            i64::from(row.enabled),
            row.lifecycle_status.as_str(),
            row.schedule.kind_str(),
            schedule_json,
            row.destination_mode.as_str(),
            row.bound_thread_id,
            row.worktree_config.mode_str(),
            worktree_json,
            row.provider,
            row.instance_id,
            row.model_id,
            row.reasoning_effort,
            row.permission_mode.as_str(),
            row.gate_command,
            row.next_run_at,
            row.now_ms,
        ])?;
        tx.commit()?;
        self.get_scheduled_task(row.id)
    }

    /// Updates an existing scheduled task definition, preserving run counters and compatible thread bindings.
    pub(crate) fn update_scheduled_task(
        &mut self,
        row: &InsertScheduledTaskRow,
    ) -> Result<ScheduledTask, RuntimeError> {
        let tx = self.write_tx()?;
        let ws_exists: Option<Uuid> = tx
            .query_row(
                "SELECT id FROM workspaces WHERE id = ?1",
                [row.workspace_id],
                |r| r.get(0),
            )
            .optional()?;
        if ws_exists.is_none() {
            return Err(RuntimeError::Core(RuntimeCoreError::WorkspaceNotFound));
        }
        let references_json = encode_json(&row.references)?;
        let schedule_json = encode_json(&row.schedule)?;
        let worktree_json = encode_json(&row.worktree_config)?;
        let updated = tx
            .prepare_cached(
                "UPDATE scheduled_tasks
                 SET workspace_id = ?2, title = ?3, prompt = ?4, rich_prompt_json = ?5,
                     references_json = ?6, is_enabled = ?7, lifecycle_status = ?8,
                     schedule_kind = ?9, schedule_json = ?10, destination_mode = ?11,
                     bound_thread_id = ?12, worktree_mode = ?13, worktree_config_json = ?14,
                     provider_id = ?15, instance_id = ?16, model_id = ?17,
                     reasoning_effort = ?18, permission_mode = ?19, gate_command = ?20,
                     next_run_at = ?21, updated_at = ?22
                 WHERE id = ?1",
            )?
            .execute(params![
                row.id,
                row.workspace_id,
                row.title,
                row.prompt,
                row.rich_prompt_json,
                references_json,
                i64::from(row.enabled),
                row.lifecycle_status.as_str(),
                row.schedule.kind_str(),
                schedule_json,
                row.destination_mode.as_str(),
                row.bound_thread_id,
                row.worktree_config.mode_str(),
                worktree_json,
                row.provider,
                row.instance_id,
                row.model_id,
                row.reasoning_effort,
                row.permission_mode.as_str(),
                row.gate_command,
                row.next_run_at,
                row.now_ms,
            ])?;
        if updated == 0 {
            return Err(RuntimeError::ScheduledTask(ScheduledTaskError::NotFound));
        }
        tx.commit()?;
        self.get_scheduled_task(row.id)
    }

    /// Toggles `enabled`, lifecycle state, and next scheduled trigger timestamp for one task.
    pub(crate) fn set_scheduled_task_enabled(
        &mut self,
        task_id: Uuid,
        enabled: bool,
        lifecycle_status: ScheduledTaskLifecycleStatus,
        next_run_at: Option<i64>,
        now_ms: i64,
    ) -> Result<ScheduledTask, RuntimeError> {
        let tx = self.write_tx()?;
        let updated = tx.execute(
            "UPDATE scheduled_tasks
             SET is_enabled = ?2, lifecycle_status = ?3, next_run_at = ?4, updated_at = ?5
             WHERE id = ?1",
            params![
                task_id,
                i64::from(enabled),
                lifecycle_status.as_str(),
                next_run_at,
                now_ms
            ],
        )?;
        if updated == 0 {
            return Err(RuntimeError::ScheduledTask(ScheduledTaskError::NotFound));
        }
        tx.commit()?;
        self.get_scheduled_task(task_id)
    }

    /// Updates a task's bound conversation thread identifier without altering schedule metadata.
    pub(crate) fn set_scheduled_task_bound_thread(
        &mut self,
        task_id: Uuid,
        bound_thread_id: Option<Uuid>,
    ) -> Result<(), RuntimeError> {
        let tx = self.write_tx()?;
        tx.execute(
            "UPDATE scheduled_tasks SET bound_thread_id = ?2 WHERE id = ?1",
            params![task_id, bound_thread_id],
        )?;
        tx.commit()?;
        Ok(())
    }

    /// Hard-deletes one scheduled task and cascades its `scheduled_task_runs` rows.
    pub(crate) fn delete_scheduled_task(&mut self, task_id: Uuid) -> Result<bool, RuntimeError> {
        let tx = self.write_tx()?;
        let deleted = tx.execute("DELETE FROM scheduled_tasks WHERE id = ?1", [task_id])?;
        tx.commit()?;
        Ok(deleted > 0)
    }

    /// Returns whether a scheduled task row with `task_id` still exists in SQLite.
    pub(crate) fn scheduled_task_exists(&self, task_id: Uuid) -> Result<bool, RuntimeError> {
        let found: Option<Uuid> = self
            .connection
            .prepare_cached("SELECT id FROM scheduled_tasks WHERE id = ?1")?
            .query_row([task_id], |r| r.get(0))
            .optional()?;
        Ok(found.is_some())
    }

    /// Returns the earliest pending `next_run_at` among enabled non-running tasks, excluding `excluded_ids`.
    /// Uses `IS NOT 'running'` so never-run tasks (`last_run_status IS NULL`) remain eligible.
    pub(crate) fn earliest_scheduled_task_due_at_excluding(
        &self,
        excluded_ids: &[Uuid],
    ) -> Result<Option<i64>, RuntimeError> {
        if excluded_ids.is_empty() {
            let due: Option<i64> = self.connection.query_row(
                "SELECT MIN(next_run_at) FROM scheduled_tasks
                 WHERE is_enabled = 1 AND next_run_at IS NOT NULL
                   AND last_run_status IS NOT 'running'",
                [],
                |row| row.get(0),
            )?;
            return Ok(due);
        }
        let mut stmt = self.connection.prepare_cached(
            "SELECT id, next_run_at FROM scheduled_tasks
             WHERE is_enabled = 1 AND next_run_at IS NOT NULL
               AND last_run_status IS NOT 'running'
             ORDER BY next_run_at ASC, id ASC",
        )?;
        let mut rows = stmt.query([])?;
        while let Some(row) = rows.next()? {
            let id: Uuid = row.get(0)?;
            if !excluded_ids.contains(&id) {
                return Ok(Some(row.get(1)?));
            }
        }
        Ok(None)
    }

    /// Lists all enabled non-running scheduled tasks whose `next_run_at` is at or before `now_ms`.
    /// Uses `IS NOT 'running'` so never-run tasks (`last_run_status IS NULL`) remain eligible.
    pub(crate) fn list_due_scheduled_tasks(
        &self,
        now_ms: i64,
    ) -> Result<Vec<ScheduledTask>, RuntimeError> {
        let sql = format!(
            "{SCHEDULED_TASK_SELECT}
             WHERE s.is_enabled = 1 AND s.next_run_at IS NOT NULL AND s.next_run_at <= ?1
               AND s.last_run_status IS NOT 'running'
             ORDER BY s.next_run_at ASC, s.id ASC"
        );
        let mut stmt = self.connection.prepare_cached(&sql)?;
        let rows = stmt
            .query_map([now_ms], read_scheduled_task)?
            .collect::<Result<Vec<_>, _>>()?;
        Ok(rows)
    }

    /// Updates `next_run_at` for enabled tasks tracking the host local timezone after a timezone change.
    pub(crate) fn update_scheduled_task_next_run(
        &mut self,
        updates: &[(Uuid, Option<i64>)],
    ) -> Result<(), RuntimeError> {
        if updates.is_empty() {
            return Ok(());
        }
        let tx = self.write_tx()?;
        let mut stmt = tx.prepare_cached(
            "UPDATE scheduled_tasks SET next_run_at = ?2 WHERE id = ?1 AND is_enabled = 1",
        )?;
        for &(task_id, next_run_at) in updates {
            stmt.execute(params![task_id, next_run_at])?;
        }
        drop(stmt);
        tx.commit()?;
        Ok(())
    }

    /// Inserts a run record, prunes excess/expired runs, and updates parent summary counters atomically.
    pub(crate) fn insert_scheduled_task_run_and_prune(
        &mut self,
        row: &InsertScheduledTaskRunRow,
        policy: ScheduledTaskPolicy,
    ) -> Result<(), RuntimeError> {
        let tx = self.write_tx()?;
        let exists: Option<Uuid> = tx
            .query_row(
                "SELECT id FROM scheduled_tasks WHERE id = ?1",
                [row.task_id],
                |r| r.get(0),
            )
            .optional()?;
        if exists.is_none() {
            return Err(RuntimeError::ScheduledTask(ScheduledTaskError::NotFound));
        }
        tx.prepare_cached(
            "INSERT INTO scheduled_task_runs (
                 id, task_id, trigger_kind, scheduled_at, status, skip_reason,
                 gate_exit_code, gate_output, error_message, thread_id, turn_id,
                 started_at, completed_at
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)",
        )?
        .execute(params![
            row.id,
            row.task_id,
            row.trigger_kind.as_str(),
            row.scheduled_for_ms,
            row.status.as_str(),
            row.skip_reason.map(ScheduledTaskSkipReason::as_str),
            row.gate_exit_code,
            row.gate_output,
            row.error_message,
            row.thread_id,
            row.turn_id,
            row.started_at,
            row.completed_at,
        ])?;
        let (sched_inc, manual_inc) = match row.trigger_kind {
            ScheduledTaskRunTrigger::Scheduled => (1_i64, 0_i64),
            ScheduledTaskRunTrigger::Manual => (0_i64, 1_i64),
        };
        if let Some(next_slot) = row.next_run_at_update {
            tx.execute(
                "UPDATE scheduled_tasks SET next_run_at = ?2 WHERE id = ?1",
                params![row.task_id, next_slot],
            )?;
        }
        if let Some((enabled, lifecycle)) = row.lifecycle_update {
            tx.execute(
                "UPDATE scheduled_tasks
                 SET is_enabled = ?2,
                     lifecycle_status = ?3,
                     next_run_at = CASE WHEN ?2 = 0 THEN NULL ELSE next_run_at END
                 WHERE id = ?1 AND schedule_kind = 'once'",
                params![row.task_id, i64::from(enabled), lifecycle.as_str()],
            )?;
        }
        tx.execute(
            "UPDATE scheduled_tasks
             SET last_run_at = ?2,
                 last_run_status = ?3,
                 last_run_error_message = ?4,
                 scheduled_run_count = scheduled_run_count + ?5,
                 manual_run_count = manual_run_count + ?6,
                 updated_at = MAX(updated_at, ?2)
             WHERE id = ?1",
            params![
                row.task_id,
                row.started_at,
                row.status.as_str(),
                row.error_message,
                sched_inc,
                manual_inc,
            ],
        )?;
        prune_task_runs_tx(&tx, row.task_id, policy, row.started_at)?;
        tx.commit()?;
        Ok(())
    }

    /// Finalizes a running `scheduled_task_runs` row and updates its parent task's latest outcome.
    pub(crate) fn complete_scheduled_task_run(
        &mut self,
        row: &CompleteScheduledTaskRunRow,
    ) -> Result<(), RuntimeError> {
        let tx = self.write_tx()?;
        tx.prepare_cached(
            "UPDATE scheduled_task_runs
             SET status = ?2,
                 skip_reason = ?3,
                 gate_exit_code = ?4,
                 gate_output = ?5,
                 error_message = ?6,
                 thread_id = COALESCE(?7, thread_id),
                 turn_id = COALESCE(?8, turn_id),
                 completed_at = ?9
             WHERE id = ?1",
        )?
        .execute(params![
            row.run_id,
            row.status.as_str(),
            row.skip_reason.map(ScheduledTaskSkipReason::as_str),
            row.gate_exit_code,
            row.gate_output,
            row.error_message,
            row.thread_id,
            row.turn_id,
            row.completed_at,
        ])?;
        if let Some((enabled, lifecycle)) = row.lifecycle_update {
            tx.execute(
                "UPDATE scheduled_tasks
                 SET is_enabled = ?2,
                     lifecycle_status = ?3,
                     next_run_at = CASE WHEN ?2 = 0 THEN NULL ELSE next_run_at END
                 WHERE id = ?1 AND schedule_kind = 'once'",
                params![row.task_id, i64::from(enabled), lifecycle.as_str()],
            )?;
        }
        tx.execute(
            "UPDATE scheduled_tasks
             SET last_run_status = ?2,
                 last_run_error_message = ?3,
                 updated_at = MAX(updated_at, ?4)
             WHERE id = ?1",
            params![
                row.task_id,
                row.status.as_str(),
                row.error_message,
                row.completed_at
            ],
        )?;
        tx.commit()?;
        Ok(())
    }

    /// Lists run history rows for `task_id` newest first, enriched with usage tokens and duration.
    pub(crate) fn list_scheduled_task_runs(
        &self,
        task_id: Uuid,
    ) -> Result<Vec<ScheduledTaskRun>, RuntimeError> {
        let mut stmt = self.connection.prepare_cached(
            "SELECT r.id, r.task_id, r.trigger_kind, r.scheduled_at, r.status,
                    r.skip_reason, r.gate_exit_code, r.gate_output, r.error_message,
                    r.thread_id, r.turn_id, r.started_at, r.completed_at,
                    CASE WHEN u.turn_id IS NOT NULL THEN
                        u.input_tokens + u.output_tokens + u.cache_read_tokens + u.cache_write_tokens + u.reasoning_tokens
                    END AS total_tokens,
                    COALESCE(
                        u.duration_ms,
                        CASE WHEN r.completed_at IS NOT NULL THEN MAX(0, r.completed_at - r.started_at) END
                    ) AS duration_ms
             FROM scheduled_task_runs r
             LEFT JOIN usage_records u ON u.turn_id = r.turn_id
             WHERE r.task_id = ?1
             ORDER BY r.started_at DESC, r.rowid DESC",
        )?;
        let rows = stmt
            .query_map([task_id], read_scheduled_task_run)?
            .collect::<Result<Vec<_>, _>>()?;
        Ok(rows)
    }
}
