//! Startup reconciliation settling unfinished turns, checkpoints, subagents,
//! and scheduled task runs left non-terminal by a prior unclean process exit.

use std::collections::HashSet;

use pamu_provider_api::{
    FailureCategory, FailureDetail, SubagentStatus, ToolCallStatus, TurnStatus,
};
use rusqlite::{Transaction, params};
use uuid::Uuid;

use crate::{
    model::{ReconciledTurn, SteerStatus, TurnItem},
    session_ops::CompactionStatus,
    support::now_epoch_millis,
};

/// Controlled interruption reason recorded when an executing turn is reconciled on startup.
pub const INTERRUPTED_BY_RESTART_REASON: &str = "Pamu 重启前的轮次未结束";

/// Controlled interruption reason recorded when a `starting` turn (never accepted by provider) is reconciled on startup.
pub const INTERRUPTED_UNSTARTED_BY_RESTART_REASON: &str = "Pamu 重启前尚未送达 Provider";

/// Controlled interruption reason recorded when an executing turn is stopped during explicit exit.
pub const INTERRUPTED_BY_EXIT_REASON: &str = "Pamu 退出时已停止本轮";

/// Controlled interruption reason recorded when a `starting` turn is stopped during explicit exit.
pub const INTERRUPTED_UNSTARTED_BY_EXIT_REASON: &str = "Pamu 退出时该消息尚未送达 Provider";

/// SQL `IN (...)` tuple matching every non-terminal `TurnStatus` reconciled on startup.
pub(in crate::storage) const ACTIVE_TURN_STATUS_SQL_LIST: &str =
    "('starting', 'running', 'stopping')";

/// Serializes an interruption summary inside `turns.failure_json` when no provider `FailureDetail` exists.
pub(in crate::storage) fn interrupted_failure_detail_json(
    summary: &str,
) -> Result<String, rusqlite::Error> {
    let detail = FailureDetail {
        category: FailureCategory::Unknown,
        code: Some("interrupted".to_string()),
        summary: summary.to_string(),
        error_id: Uuid::nil(),
        retryable: false,
        raw_detail: None,
        raw_detail_truncated: false,
        reset_at_ms: None,
        retry_after_ms: None,
    };
    serde_json::to_string(&detail)
        .map_err(|err| rusqlite::Error::ToSqlConversionFailure(Box::new(err)))
}

/// Reconciles all non-terminal turns, checkpoints, subagents, queued follow-ups, and scheduled task runs.
pub(super) fn reconcile_unfinished_state(
    tx: &Transaction<'_>,
) -> Result<Vec<ReconciledTurn>, rusqlite::Error> {
    let reconciled = reconcile_interrupted_turns(tx)?;
    reconcile_unfinished_checkpoints(tx)?;
    reconcile_interrupted_subagents(tx)?;
    reconcile_queued_followups_on_startup(tx)?;
    reconcile_interrupted_scheduled_task_runs(tx)?;
    Ok(reconciled)
}

/// Pauses threads carrying persisted follow-up queues after restart so leftover mutating prompts
/// never auto-dispatch without explicit user confirmation.
fn reconcile_queued_followups_on_startup(tx: &Transaction<'_>) -> Result<(), rusqlite::Error> {
    tx.execute(
        "UPDATE threads
         SET followup_pause_reason = 'restarted',
             seq = seq + 1
         WHERE id IN (SELECT DISTINCT thread_id FROM thread_queued_followups)
           AND followup_pause_reason IS NULL",
        [],
    )?;
    Ok(())
}

/// Settles any `scheduled_task_runs` left in `running` across an unclean restart into `interrupted`.
fn reconcile_interrupted_scheduled_task_runs(tx: &Transaction<'_>) -> Result<(), rusqlite::Error> {
    let now_ms = now_epoch_millis();
    tx.execute(
        "UPDATE scheduled_task_runs
         SET status = 'interrupted',
             error_message = COALESCE(error_message, ?1),
             completed_at = COALESCE(completed_at, ?2)
         WHERE status = 'running'",
        params![INTERRUPTED_BY_RESTART_REASON, now_ms],
    )?;
    tx.execute(
        "UPDATE scheduled_tasks
         SET last_run_status = 'interrupted',
             last_run_error_message = COALESCE(last_run_error_message, ?1),
             updated_at = MAX(updated_at, ?2)
         WHERE last_run_status = 'running'",
        params![INTERRUPTED_BY_RESTART_REASON, now_ms],
    )?;
    Ok(())
}

/// Settles any non-terminal `subagent_summary` turn items left open across an unclean restart
/// into `interrupted` via `idx_turn_items_open_subagents` and advances affected thread sequences.
fn reconcile_interrupted_subagents(tx: &Transaction<'_>) -> Result<(), rusqlite::Error> {
    let now_ms = now_epoch_millis();
    let rows: Vec<(Uuid, Uuid, String, String)> = {
        let mut stmt = tx.prepare_cached(
            "SELECT tu.thread_id, ti.turn_id, ti.id, ti.payload_json
             FROM turn_items ti
             JOIN turns tu ON tu.id = ti.turn_id
             WHERE ti.kind = 'subagent_summary'
               AND ti.status IN ('pending', 'running', 'waiting', 'idle')",
        )?;
        stmt.query_map([], |row| {
            Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?))
        })?
        .collect::<Result<Vec<_>, _>>()?
    };
    if rows.is_empty() {
        return Ok(());
    }

    let mut affected_threads = HashSet::new();
    let mut update_item = tx.prepare_cached(
        "UPDATE turn_items
         SET status = 'interrupted',
             completed_at = COALESCE(completed_at, ?1),
             payload_json = ?2
         WHERE turn_id = ?3 AND id = ?4",
    )?;
    for (thread_id, turn_id, item_id, payload_json) in rows {
        let mut item: TurnItem = serde_json::from_str(&payload_json)
            .map_err(|_| rusqlite::types::FromSqlError::InvalidType)?;
        if let TurnItem::SubagentSummary {
            status,
            can_cancel,
            ended_at,
            trace_items,
            ..
        } = &mut item
        {
            *status = SubagentStatus::Interrupted;
            *can_cancel = false;
            if ended_at.is_none() {
                *ended_at = Some(now_ms);
            }
            crate::turn::subagent::settle_open_subagent_trace_items(trace_items, *status);
        }
        let next_json = serde_json::to_string(&item)
            .map_err(|err| rusqlite::Error::ToSqlConversionFailure(Box::new(err)))?;
        update_item.execute(params![now_ms, next_json, turn_id, item_id])?;
        affected_threads.insert(thread_id);
    }
    drop(update_item);

    let mut bump_seq = tx.prepare_cached("UPDATE threads SET seq = seq + 1 WHERE id = ?")?;
    for thread_id in affected_threads {
        bump_seq.execute([thread_id])?;
    }
    Ok(())
}

/// Settles unfinished checkpoint captures (`capturing -> error`) via `idx_turn_checkpoints_capturing`.
fn reconcile_unfinished_checkpoints(tx: &Transaction<'_>) -> Result<(), rusqlite::Error> {
    let now_ms = now_epoch_millis();
    tx.execute(
        "UPDATE threads
         SET seq = seq + 1
         WHERE id IN (
             SELECT DISTINCT tu.thread_id
             FROM turn_checkpoints tc
             JOIN turns tu ON tu.id = tc.turn_id
             WHERE tc.status = 'capturing'
         )",
        [],
    )?;
    tx.execute(
        "UPDATE turn_checkpoints
         SET status = 'error',
             error_code = COALESCE(error_code, 'checkpoint_capture_interrupted'),
             error_message = COALESCE(error_message, 'Checkpoint capture did not complete before Pamu restarted.'),
             updated_at = ?1
         WHERE status = 'capturing'",
        params![now_ms],
    )?;
    Ok(())
}

/// Marks unfinished turns and any in-flight tool/reasoning items from a prior process as interrupted,
/// advances affected thread sequences, and returns every reconciled turn for desktop confirmation.
fn reconcile_interrupted_turns(
    tx: &Transaction<'_>,
) -> Result<Vec<ReconciledTurn>, rusqlite::Error> {
    let select_turns_sql = format!(
        "SELECT turns.thread_id, turns.id, turns.status, threads.native_session_id
         FROM turns
         JOIN threads ON threads.id = turns.thread_id
         WHERE turns.status IN {ACTIVE_TURN_STATUS_SQL_LIST}
         ORDER BY turns.ordinal ASC, turns.started_at ASC, turns.id ASC"
    );
    let mut statement = tx.prepare_cached(&select_turns_sql)?;
    let reconciled = statement
        .query_map([], |row| {
            let status_raw: String = row.get(2)?;
            let previous_status =
                TurnStatus::parse(&status_raw).ok_or(rusqlite::types::FromSqlError::InvalidType)?;
            let native_session_id: Option<String> = row.get(3)?;
            Ok(ReconciledTurn {
                thread_id: row.get(0)?,
                turn_id: row.get(1)?,
                previous_status,
                has_native_session: native_session_id
                    .as_deref()
                    .is_some_and(|session| !session.trim().is_empty()),
            })
        })?
        .collect::<Result<Vec<_>, _>>()?;
    drop(statement);

    if reconciled.is_empty() {
        return Ok(reconciled);
    }

    let now_ms = now_epoch_millis();
    settle_open_turn_items(tx, now_ms)?;

    let unstarted_json = interrupted_failure_detail_json(INTERRUPTED_UNSTARTED_BY_RESTART_REASON)?;
    let running_json = interrupted_failure_detail_json(INTERRUPTED_BY_RESTART_REASON)?;
    let bump_seq_sql = format!(
        "UPDATE threads SET seq = seq + 1 WHERE id IN (
             SELECT DISTINCT thread_id FROM turns WHERE status IN {ACTIVE_TURN_STATUS_SQL_LIST}
         )"
    );
    tx.execute(&bump_seq_sql, [])?;
    let settle_turns_sql = format!(
        "UPDATE turns
         SET status = 'interrupted',
             failure_json = COALESCE(
                 failure_json,
                 CASE WHEN status = 'starting' THEN ?1 ELSE ?2 END
             ),
             completed_at = COALESCE(completed_at, ?3)
         WHERE status IN {ACTIVE_TURN_STATUS_SQL_LIST}"
    );
    tx.execute(
        &settle_turns_sql,
        params![unstarted_json, running_json, now_ms],
    )?;
    Ok(reconciled)
}

/// Settles any running tool calls, queued/running compactions, or open reasoning items on active turns.
fn settle_open_turn_items(tx: &Transaction<'_>, now_ms: i64) -> Result<(), rusqlite::Error> {
    let select_items_sql = format!(
        "SELECT ti.turn_id, ti.id, ti.payload_json
         FROM turn_items ti
         JOIN turns t ON t.id = ti.turn_id
         WHERE t.status IN {ACTIVE_TURN_STATUS_SQL_LIST}
           AND ((ti.kind = 'tool_call' AND ti.status = 'running')
                OR (ti.kind = 'compaction' AND ti.status IN ('queued', 'running'))
                OR (ti.kind = 'reasoning' AND ti.completed_at IS NULL)
                OR (ti.kind = 'user_steer' AND ti.status = 'pending'))"
    );
    let mut item_stmt = tx.prepare_cached(&select_items_sql)?;
    let open_items: Vec<(Uuid, String, String)> = item_stmt
        .query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))?
        .collect::<Result<_, _>>()?;
    drop(item_stmt);

    if open_items.is_empty() {
        return Ok(());
    }

    let mut update_item = tx.prepare_cached(
        "UPDATE turn_items SET status = ?1, payload_json = ?2, completed_at = ?3
         WHERE turn_id = ?4 AND id = ?5",
    )?;
    for (turn_id, item_id, payload_json) in open_items {
        let mut item: TurnItem = serde_json::from_str(&payload_json)
            .map_err(|_| rusqlite::types::FromSqlError::InvalidType)?;
        match &mut item {
            TurnItem::ToolCall {
                status,
                completed_at,
                ..
            } => {
                *status = ToolCallStatus::Interrupted;
                *completed_at = Some(now_ms);
            }
            TurnItem::Reasoning { completed_at, .. } => {
                *completed_at = Some(now_ms);
            }
            TurnItem::Compaction {
                status,
                completed_at,
                ..
            } => {
                *status = CompactionStatus::Cancelled;
                *completed_at = Some(now_ms);
            }
            TurnItem::UserSteer {
                status,
                reason,
                settled_at,
                ..
            } if *status == SteerStatus::Pending => {
                *status = SteerStatus::Rejected;
                *reason = Some("Turn interrupted before guidance was applied".into());
                *settled_at = Some(now_ms);
            }
            _ => {}
        }
        let updated_json = serde_json::to_string(&item)
            .map_err(|err| rusqlite::Error::ToSqlConversionFailure(Box::new(err)))?;
        update_item.execute(params![
            item.status_str(),
            updated_json,
            item.completed_at(),
            turn_id,
            item_id,
        ])?;
    }
    Ok(())
}
