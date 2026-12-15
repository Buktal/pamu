//! Startup reconciliation for non-terminal native subagent items persisted in `turn_items`.

use std::collections::HashSet;

use pamu_provider_api::SubagentStatus;
use rusqlite::{Transaction, params};
use uuid::Uuid;

use crate::{model::TurnItem, support::now_epoch_millis};

/// Settles any non-terminal `subagent_summary` turn items left open across an unclean restart
/// into `interrupted` and advances affected thread sequence counters.
pub(crate) fn reconcile_interrupted_subagents(tx: &Transaction<'_>) -> Result<(), rusqlite::Error> {
    let now_ms = now_epoch_millis();
    let rows: Vec<(Uuid, Uuid, String, String)> = {
        let mut stmt = tx.prepare_cached(
            "SELECT thread_id, turn_id, item_id, payload_json
             FROM turn_items
             WHERE kind = 'subagent_summary' AND status IN ('pending', 'running', 'waiting', 'idle')",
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
             completed_at = COALESCE(completed_at, ?),
             payload_json = ?
         WHERE thread_id = ? AND turn_id = ? AND item_id = ?",
    )?;
    for (thread_id, turn_id, item_id, payload_json) in rows {
        let mut item: TurnItem = serde_json::from_str(&payload_json)
            .map_err(|_| rusqlite::types::FromSqlError::InvalidType)?;
        if let TurnItem::SubagentSummary {
            status,
            can_cancel,
            ended_at,
            ..
        } = &mut item
        {
            *status = SubagentStatus::Interrupted;
            *can_cancel = false;
            if ended_at.is_none() {
                *ended_at = Some(now_ms);
            }
        }
        let next_json = serde_json::to_string(&item)
            .map_err(|err| rusqlite::Error::ToSqlConversionFailure(Box::new(err)))?;
        update_item.execute(params![now_ms, next_json, thread_id, turn_id, item_id])?;
        affected_threads.insert(thread_id);
    }
    drop(update_item);

    let mut bump_seq = tx.prepare_cached("UPDATE threads SET seq = seq + 1 WHERE id = ?")?;
    for thread_id in affected_threads {
        bump_seq.execute([thread_id])?;
    }
    Ok(())
}
