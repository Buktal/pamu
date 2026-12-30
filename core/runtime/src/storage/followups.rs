//! SQLite persistence for Runtime-owned bounded per-thread follow-up queues
//! (`thread_queued_followups`), pause state (`threads.followup_pause_reason`), and
//! crash-atomic turn promotion (`insert_turn_and_delete_followup`).

use pamu_provider_api::{SkillReference, TurnAttachmentMeta, WorkspaceReference};
use rusqlite::{Connection, OptionalExtension, Row, Transaction, params};
use uuid::Uuid;

use crate::{
    RuntimeError,
    error::RuntimeCoreError,
    model::{
        FollowupQueuePauseReason, FollowupReorderDirection, MAX_QUEUED_FOLLOWUPS_PER_THREAD,
        QueuedFollowupItem, Turn,
    },
    storage::{
        Store,
        turns::{delete_unstarted_turn_in_tx, insert_turn_in_tx, serialize_persisted_skills},
    },
    support::normalize_and_strip_turn_skills,
};

/// Offset applied during position swaps/compaction so `UNIQUE (thread_id, position)` never collides.
const POSITION_TEMP_OFFSET: i64 = 1_000_000;

/// Stored follow-up queue items paired with optional queue pause reason.
type FollowupQueueTuple = (Vec<QueuedFollowupItem>, Option<FollowupQueuePauseReason>);

/// Encodes optional references, skills, and attachments JSON payloads for follow-up storage.
fn encode_followup_payloads(
    item: &QueuedFollowupItem,
) -> Result<(String, String, String), rusqlite::Error> {
    let references_json = serde_json::to_string(&item.references)
        .map_err(|err| rusqlite::Error::ToSqlConversionFailure(Box::new(err)))?;
    let skills_json = serialize_persisted_skills(&item.skills)?;
    let attachments_json = serde_json::to_string(&item.attachments)
        .map_err(|err| rusqlite::Error::ToSqlConversionFailure(Box::new(err)))?;
    Ok((references_json, skills_json, attachments_json))
}

/// Decodes one `thread_queued_followups` query row into `QueuedFollowupItem`.
fn read_followup_row(row: &Row<'_>) -> rusqlite::Result<QueuedFollowupItem> {
    let references_json: String = row.get(3)?;
    let skills_json: String = row.get(4)?;
    let attachments_json: String = row.get(5)?;
    let references: Vec<WorkspaceReference> = serde_json::from_str(&references_json)
        .map_err(|_| rusqlite::types::FromSqlError::InvalidType)?;
    let mut skills: Vec<SkillReference> = serde_json::from_str(&skills_json)
        .map_err(|_| rusqlite::types::FromSqlError::InvalidType)?;
    normalize_and_strip_turn_skills(&mut skills);
    let attachments: Vec<TurnAttachmentMeta> = serde_json::from_str(&attachments_json)
        .map_err(|_| rusqlite::types::FromSqlError::InvalidType)?;
    Ok(QueuedFollowupItem {
        id: row.get(0)?,
        prompt: row.get(1)?,
        rich_prompt_json: row.get(2)?,
        references,
        skills,
        attachments,
        created_at: row.get(6)?,
        updated_at: row.get(7)?,
    })
}

/// Reads ordered queued follow-ups for `thread_id` from a connection or active transaction.
pub(in crate::storage) fn load_followups_on_conn(
    conn: &Connection,
    thread_id: Uuid,
) -> Result<(Vec<QueuedFollowupItem>, Option<FollowupQueuePauseReason>), RuntimeError> {
    let pause_raw: Option<String> = conn
        .prepare_cached("SELECT followup_pause_reason FROM threads WHERE id = ?")?
        .query_row([thread_id], |row| row.get(0))
        .optional()?
        .flatten();
    let pause_reason = pause_raw
        .as_deref()
        .and_then(FollowupQueuePauseReason::parse);
    let mut stmt = conn.prepare_cached(
        "SELECT id, prompt, rich_prompt_json, references_json, skills_json, attachments_json, created_at, updated_at
         FROM thread_queued_followups
         WHERE thread_id = ?
         ORDER BY position ASC, id ASC",
    )?;
    let items = stmt
        .query_map([thread_id], read_followup_row)?
        .collect::<Result<Vec<_>, _>>()?;
    Ok((items, pause_reason))
}

/// Verifies `thread_id` exists and is not archived inside `tx`.
fn ensure_mutable_thread_in_tx(tx: &Transaction<'_>, thread_id: Uuid) -> Result<(), RuntimeError> {
    let archived_at: Option<Option<i64>> = tx
        .prepare_cached("SELECT archived_at FROM threads WHERE id = ?")?
        .query_row([thread_id], |row| row.get(0))
        .optional()?;
    match archived_at {
        None => Err(RuntimeError::Core(RuntimeCoreError::ThreadNotFound)),
        Some(Some(_)) => Err(RuntimeError::Core(RuntimeCoreError::ArchivedThreadReadOnly)),
        Some(None) => Ok(()),
    }
}

/// Re-compacts `position` values to `0..n` using a temporary offset to satisfy `UNIQUE (thread_id, position)`.
fn recompact_positions_in_tx(tx: &Transaction<'_>, thread_id: Uuid) -> Result<(), rusqlite::Error> {
    let ids: Vec<Uuid> = tx
        .prepare_cached(
            "SELECT id FROM thread_queued_followups WHERE thread_id = ? ORDER BY position ASC, id ASC",
        )?
        .query_map([thread_id], |row| row.get(0))?
        .collect::<Result<Vec<_>, _>>()?;
    if ids.is_empty() {
        return Ok(());
    }
    let mut shift = tx.prepare_cached(
        "UPDATE thread_queued_followups SET position = position + ?1 WHERE thread_id = ?2",
    )?;
    shift.execute(params![POSITION_TEMP_OFFSET, thread_id])?;
    drop(shift);
    let mut assign = tx.prepare_cached(
        "UPDATE thread_queued_followups SET position = ?1 WHERE thread_id = ?2 AND id = ?3",
    )?;
    for (idx, id) in ids.iter().enumerate() {
        assign.execute(params![idx as i64, thread_id, id])?;
    }
    Ok(())
}

/// Deletes one queued follow-up row, recompacts remaining positions, and clears pause state when empty.
fn delete_followup_in_tx(
    tx: &Transaction<'_>,
    thread_id: Uuid,
    item_id: Uuid,
) -> Result<QueuedFollowupItem, RuntimeError> {
    let existing = tx
        .prepare_cached(
            "SELECT id, prompt, rich_prompt_json, references_json, skills_json, attachments_json, created_at, updated_at
             FROM thread_queued_followups
             WHERE thread_id = ? AND id = ?",
        )?
        .query_row(params![thread_id, item_id], read_followup_row)
        .optional()?
        .ok_or(RuntimeError::Core(RuntimeCoreError::FollowupNotFound))?;
    tx.prepare_cached("DELETE FROM thread_queued_followups WHERE thread_id = ? AND id = ?")?
        .execute(params![thread_id, item_id])?;
    recompact_positions_in_tx(tx, thread_id)?;
    let remaining: i64 = tx
        .prepare_cached("SELECT COUNT(*) FROM thread_queued_followups WHERE thread_id = ?")?
        .query_row([thread_id], |row| row.get(0))?;
    if remaining == 0 {
        tx.prepare_cached("UPDATE threads SET followup_pause_reason = NULL WHERE id = ?")?
            .execute([thread_id])?;
    }
    Ok(existing)
}

impl Store {
    /// Reads a thread's ordered queued follow-ups and persisted pause reason.
    pub(crate) fn list_thread_followups(
        &self,
        thread_id: Uuid,
    ) -> Result<(Vec<QueuedFollowupItem>, Option<FollowupQueuePauseReason>), RuntimeError> {
        load_followups_on_conn(&self.connection, thread_id)
    }

    /// Reads ordered queued follow-ups, pause reason, and `threads.seq` from one read snapshot.
    pub(crate) fn list_thread_followups_with_seq(
        &self,
        thread_id: Uuid,
    ) -> Result<
        (
            Vec<QueuedFollowupItem>,
            Option<FollowupQueuePauseReason>,
            i64,
        ),
        RuntimeError,
    > {
        let tx = self.connection.unchecked_transaction()?;
        let seq: i64 = tx
            .prepare_cached("SELECT seq FROM threads WHERE id = ?")?
            .query_row([thread_id], |row| row.get(0))
            .optional()?
            .unwrap_or(0);
        let (items, pause_reason) = load_followups_on_conn(&tx, thread_id)?;
        tx.commit()?;
        Ok((items, pause_reason, seq))
    }

    /// Reads one queued follow-up row by `(thread_id, item_id)`.
    pub(crate) fn get_thread_followup(
        &self,
        thread_id: Uuid,
        item_id: Uuid,
    ) -> Result<Option<QueuedFollowupItem>, RuntimeError> {
        let mut stmt = self.connection.prepare_cached(
            "SELECT id, prompt, rich_prompt_json, references_json, skills_json, attachments_json, created_at, updated_at
             FROM thread_queued_followups
             WHERE thread_id = ? AND id = ?",
        )?;
        Ok(stmt
            .query_row(params![thread_id, item_id], read_followup_row)
            .optional()?)
    }

    /// Appends one follow-up row to `thread_id`, enforcing `MAX_QUEUED_FOLLOWUPS_PER_THREAD`.
    pub(crate) fn enqueue_thread_followup(
        &mut self,
        thread_id: Uuid,
        item: &QueuedFollowupItem,
    ) -> Result<(Vec<QueuedFollowupItem>, Option<FollowupQueuePauseReason>), RuntimeError> {
        let (references_json, skills_json, attachments_json) = encode_followup_payloads(item)?;
        let tx = self.write_tx()?;
        ensure_mutable_thread_in_tx(&tx, thread_id)?;
        let count: i64 = tx
            .prepare_cached("SELECT COUNT(*) FROM thread_queued_followups WHERE thread_id = ?")?
            .query_row([thread_id], |row| row.get(0))?;
        if count >= MAX_QUEUED_FOLLOWUPS_PER_THREAD as i64 {
            return Err(RuntimeError::Core(RuntimeCoreError::FollowupQueueFull));
        }
        let next_pos: i64 = tx
            .prepare_cached(
                "SELECT COALESCE(MAX(position) + 1, 0) FROM thread_queued_followups WHERE thread_id = ?",
            )?
            .query_row([thread_id], |row| row.get(0))?;
        tx.prepare_cached(
            "INSERT INTO thread_queued_followups (
                 id, thread_id, position, prompt, rich_prompt_json, references_json,
                 skills_json, attachments_json, created_at, updated_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        )?
        .execute(params![
            item.id,
            thread_id,
            next_pos,
            item.prompt,
            item.rich_prompt_json,
            references_json,
            skills_json,
            attachments_json,
            item.created_at,
            item.updated_at,
        ])?;
        let state = load_followups_on_conn(&tx, thread_id)?;
        tx.commit()?;
        Ok(state)
    }

    /// Replaces one queued follow-up row's content in place without altering queue order.
    pub(crate) fn update_thread_followup(
        &mut self,
        thread_id: Uuid,
        item_id: Uuid,
        updated: &QueuedFollowupItem,
    ) -> Result<(Vec<QueuedFollowupItem>, Option<FollowupQueuePauseReason>), RuntimeError> {
        let (references_json, skills_json, attachments_json) = encode_followup_payloads(updated)?;
        let tx = self.write_tx()?;
        ensure_mutable_thread_in_tx(&tx, thread_id)?;
        let changed = tx
            .prepare_cached(
                "UPDATE thread_queued_followups
                 SET prompt = ?1, rich_prompt_json = ?2, references_json = ?3,
                     skills_json = ?4, attachments_json = ?5, updated_at = ?6
                 WHERE thread_id = ?7 AND id = ?8",
            )?
            .execute(params![
                updated.prompt,
                updated.rich_prompt_json,
                references_json,
                skills_json,
                attachments_json,
                updated.updated_at,
                thread_id,
                item_id,
            ])?;
        if changed == 0 {
            return Err(RuntimeError::Core(RuntimeCoreError::FollowupNotFound));
        }
        let state = load_followups_on_conn(&tx, thread_id)?;
        tx.commit()?;
        Ok(state)
    }

    /// Removes one queued follow-up row, recompacts positions, and clears pause state if emptied.
    pub(crate) fn remove_thread_followup(
        &mut self,
        thread_id: Uuid,
        item_id: Uuid,
    ) -> Result<
        (
            QueuedFollowupItem,
            Vec<QueuedFollowupItem>,
            Option<FollowupQueuePauseReason>,
        ),
        RuntimeError,
    > {
        let tx = self.write_tx()?;
        ensure_mutable_thread_in_tx(&tx, thread_id)?;
        let removed = delete_followup_in_tx(&tx, thread_id, item_id)?;
        let (items, pause_reason) = load_followups_on_conn(&tx, thread_id)?;
        tx.commit()?;
        Ok((removed, items, pause_reason))
    }

    /// Swaps one queued follow-up row with its immediate neighbor in `direction`.
    pub(crate) fn reorder_thread_followup(
        &mut self,
        thread_id: Uuid,
        item_id: Uuid,
        direction: FollowupReorderDirection,
    ) -> Result<(Vec<QueuedFollowupItem>, Option<FollowupQueuePauseReason>), RuntimeError> {
        let tx = self.write_tx()?;
        ensure_mutable_thread_in_tx(&tx, thread_id)?;
        let ordered: Vec<(Uuid, i64)> = tx
            .prepare_cached(
                "SELECT id, position FROM thread_queued_followups WHERE thread_id = ? ORDER BY position ASC, id ASC",
            )?
            .query_map([thread_id], |row| Ok((row.get(0)?, row.get(1)?)))?
            .collect::<Result<Vec<_>, _>>()?;
        let Some(index) = ordered.iter().position(|(id, _)| *id == item_id) else {
            return Err(RuntimeError::Core(RuntimeCoreError::FollowupNotFound));
        };
        let target_index = match direction {
            FollowupReorderDirection::Up if index > 0 => Some(index - 1),
            FollowupReorderDirection::Down if index + 1 < ordered.len() => Some(index + 1),
            _ => None,
        };
        if let Some(other_idx) = target_index {
            let (curr_id, curr_pos) = ordered[index];
            let (other_id, other_pos) = ordered[other_idx];
            let mut update = tx.prepare_cached(
                "UPDATE thread_queued_followups SET position = ?1 WHERE thread_id = ?2 AND id = ?3",
            )?;
            update.execute(params![POSITION_TEMP_OFFSET + curr_pos, thread_id, curr_id])?;
            update.execute(params![curr_pos, thread_id, other_id])?;
            update.execute(params![other_pos, thread_id, curr_id])?;
        }
        let state = load_followups_on_conn(&tx, thread_id)?;
        tx.commit()?;
        Ok(state)
    }

    /// Sets or clears `threads.followup_pause_reason` (returning `None` when pausing an empty queue).
    pub(crate) fn set_followup_pause_reason(
        &mut self,
        thread_id: Uuid,
        reason: Option<FollowupQueuePauseReason>,
        only_if_non_empty: bool,
    ) -> Result<(Vec<QueuedFollowupItem>, Option<FollowupQueuePauseReason>), RuntimeError> {
        let tx = self.write_tx()?;
        ensure_mutable_thread_in_tx(&tx, thread_id)?;
        let count: i64 = tx
            .prepare_cached("SELECT COUNT(*) FROM thread_queued_followups WHERE thread_id = ?")?
            .query_row([thread_id], |row| row.get(0))?;
        let effective = if only_if_non_empty && count == 0 {
            None
        } else {
            reason
        };
        if !(only_if_non_empty && count == 0) {
            tx.prepare_cached("UPDATE threads SET followup_pause_reason = ?1 WHERE id = ?2")?
                .execute(params![
                    effective.map(FollowupQueuePauseReason::as_str),
                    thread_id
                ])?;
        }
        let state = load_followups_on_conn(&tx, thread_id)?;
        tx.commit()?;
        Ok(state)
    }

    /// Atomically rolls back an unstarted promoted turn and restores `item` at the FIFO head (`position = 0`).
    pub(crate) fn rollback_unstarted_followup_turn(
        &mut self,
        thread_id: Uuid,
        turn_id: Uuid,
        item: &QueuedFollowupItem,
        restore_followup: bool,
    ) -> Result<Option<FollowupQueueTuple>, RuntimeError> {
        let (references_json, skills_json, attachments_json) = encode_followup_payloads(item)?;
        let tx = self.write_tx()?;
        let deleted = delete_unstarted_turn_in_tx(&tx, thread_id, turn_id)?;
        let restored = if deleted > 0
            && restore_followup
            && ensure_mutable_thread_in_tx(&tx, thread_id).is_ok()
        {
            let already_present: i64 = tx
                .prepare_cached(
                    "SELECT COUNT(*) FROM thread_queued_followups WHERE thread_id = ? AND id = ?",
                )?
                .query_row(params![thread_id, item.id], |row| row.get(0))?;
            if already_present == 0 {
                tx.prepare_cached(
                    "UPDATE thread_queued_followups SET position = position + ?1 WHERE thread_id = ?2",
                )?
                .execute(params![POSITION_TEMP_OFFSET, thread_id])?;
                tx.prepare_cached(
                    "INSERT INTO thread_queued_followups (
                         id, thread_id, position, prompt, rich_prompt_json, references_json,
                         skills_json, attachments_json, created_at, updated_at
                     ) VALUES (?, ?, 0, ?, ?, ?, ?, ?, ?, ?)",
                )?
                .execute(params![
                    item.id,
                    thread_id,
                    item.prompt,
                    item.rich_prompt_json,
                    references_json,
                    skills_json,
                    attachments_json,
                    item.created_at,
                    item.updated_at,
                ])?;
                let mut other_stmt = tx.prepare_cached(
                    "SELECT id FROM thread_queued_followups
                     WHERE thread_id = ?1 AND id != ?2
                     ORDER BY position ASC, created_at ASC, id ASC",
                )?;
                let other_ids: Vec<Uuid> = other_stmt
                    .query_map(params![thread_id, item.id], |row| row.get(0))?
                    .collect::<Result<_, _>>()?;
                drop(other_stmt);
                let mut renum = tx.prepare_cached(
                    "UPDATE thread_queued_followups SET position = ?1 WHERE thread_id = ?2 AND id = ?3",
                )?;
                for (offset, other_id) in other_ids.into_iter().enumerate() {
                    renum.execute(params![(offset + 1) as i64, thread_id, other_id])?;
                }
            }
            Some(load_followups_on_conn(&tx, thread_id)?)
        } else {
            None
        };
        tx.commit()?;
        Ok(restored)
    }

    /// Loads per-thread `(thread_id, count, paused)` summaries for non-empty follow-up queues.
    pub(crate) fn load_followup_queue_summaries(
        &self,
    ) -> Result<Vec<(Uuid, usize, bool)>, RuntimeError> {
        let mut stmt = self.connection.prepare_cached(
            "SELECT q.thread_id, COUNT(*), t.followup_pause_reason, t.archived_at
             FROM thread_queued_followups q
             INNER JOIN threads t ON t.id = q.thread_id
             GROUP BY q.thread_id",
        )?;
        let rows = stmt
            .query_map([], |row| {
                let thread_id: Uuid = row.get(0)?;
                let count: i64 = row.get(1)?;
                let pause_raw: Option<String> = row.get(2)?;
                let archived_at: Option<i64> = row.get(3)?;
                let paused = archived_at.is_some()
                    || pause_raw
                        .as_deref()
                        .and_then(FollowupQueuePauseReason::parse)
                        .is_some();
                Ok((thread_id, count.max(0) as usize, paused))
            })?
            .collect::<Result<Vec<_>, _>>()?;
        Ok(rows)
    }

    /// Atomically inserts a promoted turn and removes its originating queued follow-up row.
    pub(crate) fn insert_turn_and_delete_followup(
        &mut self,
        thread_id: Uuid,
        turn: &Turn,
        followup_id: Uuid,
        now_ms: i64,
    ) -> Result<(Vec<QueuedFollowupItem>, Option<FollowupQueuePauseReason>), RuntimeError> {
        let tx = self.write_tx()?;
        let _ = delete_followup_in_tx(&tx, thread_id, followup_id)?;
        insert_turn_in_tx(&tx, thread_id, turn, 0, now_ms)?;
        let state = load_followups_on_conn(&tx, thread_id)?;
        tx.commit()?;
        Ok(state)
    }
}
