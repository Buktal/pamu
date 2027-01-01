//! Turn, turn-item, and execution-plan persistence: turn insertion, atomic checkpoint writes,
//! on-demand item detail lookup, full unpaginated export loading, and turn row decoding.

use std::collections::{HashMap, HashSet};

use pamu_provider_api::{
    ExecutionPlan, FailureDetail, PermissionMode, PlanStep, SkillReference, TurnAttachmentMeta,
    TurnStatus, WorkspaceReference,
};
use rusqlite::{Connection, OptionalExtension, Row, Transaction, params};
use uuid::Uuid;

use crate::{
    RuntimeError,
    model::{MAX_THREAD_TRACE_TURNS, Thread, ThreadTraceSnapshot, Turn, TurnItem, TurnItemDetail},
    session_ops::TurnKind,
    storage::{
        Store, advance_thread_seq,
        search::{
            DOC_KIND_ASSISTANT, DOC_KIND_PROMPT, extract_assistant_text_for_turn,
            upsert_title_index, upsert_turn_doc_index,
        },
        threads::derive_auto_title,
    },
    turn::{extract_item_detail, hydrate_turn_items, project_item_for_snapshot_in_place},
    usage::PricingResolver,
};

/// Shared SQL column list selecting all persisted `Turn` columns from `turns`.
pub(super) const TURN_COLUMNS: &str = "id, kind, ordinal, instance_id, provider_id, model_id, prompt, status, permission_mode, attachments_json, references_json, skills_json, started_at, completed_at, failure_json";

/// Deletes one `status = 'starting'` turn row inside `tx` and clears any unlocked auto-title on empty threads.
pub(in crate::storage) fn delete_unstarted_turn_in_tx(
    tx: &Transaction<'_>,
    thread_id: Uuid,
    turn_id: Uuid,
) -> Result<usize, RuntimeError> {
    let deleted = tx
        .prepare_cached("DELETE FROM turns WHERE thread_id = ? AND id = ? AND status = 'starting'")?
        .execute(params![thread_id, turn_id])?;
    if deleted > 0 {
        let cleared_title = tx
            .prepare_cached(
                "UPDATE threads
                 SET title = NULL
                 WHERE id = ?
                   AND is_title_locked = 0
                   AND NOT EXISTS (SELECT 1 FROM turns WHERE thread_id = ?)",
            )?
            .execute(params![thread_id, thread_id])?;
        if cleared_title > 0 {
            upsert_title_index(tx, thread_id, None)?;
        }
    }
    Ok(deleted)
}

/// Serializes turn skill references for SQLite persistence, stripping ephemeral `resolved_path`.
pub(in crate::storage) fn serialize_persisted_skills(
    skills: &[SkillReference],
) -> Result<String, rusqlite::Error> {
    if skills.is_empty() {
        return Ok("[]".to_string());
    }
    let sanitized: Vec<SkillReference> = skills
        .iter()
        .map(|skill| SkillReference {
            name: skill.name.clone(),
            path: skill.path.clone(),
            resolved_path: None,
            user_invocation_only: skill.user_invocation_only,
        })
        .collect();
    serde_json::to_string(&sanitized)
        .map_err(|err| rusqlite::Error::ToSqlConversionFailure(Box::new(err)))
}

/// Batched turn state persisted atomically on item boundaries, periodic flushes, and turn settlement.
pub(crate) struct TurnFlushBatch<'a> {
    pub turn_id: Uuid,
    pub status: TurnStatus,
    pub error: Option<&'a str>,
    pub failure: Option<&'a FailureDetail>,
    pub completed_at: Option<i64>,
    pub items: &'a [(i64, TurnItem)],
    pub plan: Option<&'a ExecutionPlan>,
}

/// Full unpaginated thread payload assembled from SQLite and optional live memory state.
pub(crate) struct FullThreadExportRecord {
    pub thread: Thread,
    pub plan: Option<ExecutionPlan>,
    pub turns: Vec<Turn>,
}

/// Batch-loads `turn_items` for the requested `turn_ids` in 250-ID chunks ordered by `(turn_id, ordinal)`.
pub(super) fn load_items_for_turn_ids(
    conn: &Connection,
    turn_ids: &[Uuid],
    project_previews: bool,
) -> Result<HashMap<Uuid, Vec<TurnItem>>, RuntimeError> {
    let mut items_by_turn: HashMap<Uuid, Vec<TurnItem>> = HashMap::new();
    if turn_ids.is_empty() {
        return Ok(items_by_turn);
    }
    for chunk in turn_ids.chunks(250) {
        let placeholders = vec!["?"; chunk.len()].join(", ");
        let sql = format!(
            "SELECT turn_id, payload_json
             FROM turn_items
             WHERE turn_id IN ({placeholders})
             ORDER BY turn_id ASC, ordinal ASC"
        );
        let mut stmt = conn.prepare(&sql)?;
        let param_refs: Vec<&dyn rusqlite::ToSql> =
            chunk.iter().map(|id| id as &dyn rusqlite::ToSql).collect();
        let rows = stmt.query_map(param_refs.as_slice(), |row| {
            let turn_id: Uuid = row.get(0)?;
            let payload_json: String = row.get(1)?;
            let item: TurnItem = serde_json::from_str(&payload_json)
                .map_err(|_| rusqlite::types::FromSqlError::InvalidType)?;
            Ok((turn_id, item))
        })?;
        for row in rows {
            let (turn_id, mut item) = row?;
            if project_previews {
                project_item_for_snapshot_in_place(&mut item, false);
            }
            items_by_turn.entry(turn_id).or_default().push(item);
        }
    }
    Ok(items_by_turn)
}

impl Store {
    /// Loads the latest persisted thread-level execution plan, if any.
    pub fn thread_plan(&self, thread_id: Uuid) -> Result<Option<ExecutionPlan>, RuntimeError> {
        let mut stmt = self.connection.prepare_cached(
            "SELECT explanation, steps_json, updated_at FROM thread_plans WHERE thread_id = ?",
        )?;
        stmt.query_row([thread_id], |row| {
            let explanation: Option<String> = row.get(0)?;
            let steps_json: String = row.get(1)?;
            let updated_at: i64 = row.get(2)?;
            let steps: Vec<PlanStep> = serde_json::from_str(&steps_json)
                .map_err(|_| rusqlite::types::FromSqlError::InvalidType)?;
            Ok(ExecutionPlan {
                explanation,
                steps,
                updated_at,
            })
        })
        .optional()
        .map_err(Into::into)
    }

    /// Loads a bounded chronological slice of persisted turns and items (latest `limit` turns
    /// when specified, or all turns for export), fetching `turn_items` strictly for retained turns.
    fn load_turns_for_thread(
        &self,
        thread_id: Uuid,
        max_latest_turns: Option<usize>,
        project_previews: bool,
    ) -> Result<(Vec<Turn>, u64), RuntimeError> {
        let total_turn_count: u64 = self
            .connection
            .prepare_cached("SELECT COUNT(*) FROM turns WHERE thread_id = ?")?
            .query_row([thread_id], |row| row.get::<_, i64>(0))?
            .max(0) as u64;

        let mut raw_turns = match max_latest_turns {
            Some(limit) => {
                let mut turn_stmt = self.connection.prepare_cached(&format!(
                    "SELECT {TURN_COLUMNS}
                     FROM turns
                     WHERE thread_id = ?1
                     ORDER BY ordinal DESC
                     LIMIT ?2"
                ))?;
                let mut turns = turn_stmt
                    .query_map(params![thread_id, limit as i64], read_turn)?
                    .collect::<Result<Vec<_>, _>>()?;
                turns.reverse();
                turns
            }
            None => {
                let mut turn_stmt = self.connection.prepare_cached(&format!(
                    "SELECT {TURN_COLUMNS}
                     FROM turns
                     WHERE thread_id = ?1
                     ORDER BY ordinal ASC"
                ))?;
                turn_stmt
                    .query_map([thread_id], read_turn)?
                    .collect::<Result<Vec<_>, _>>()?
            }
        };

        let turn_ids: Vec<Uuid> = raw_turns.iter().map(|turn| turn.id).collect();
        let mut items_by_turn =
            load_items_for_turn_ids(&self.connection, &turn_ids, project_previews)?;
        let mut checkpoints_by_turn = self.load_turn_checkpoint_summaries(thread_id, &turn_ids)?;
        for turn in &mut raw_turns {
            let items = items_by_turn.remove(&turn.id).unwrap_or_default();
            hydrate_turn_items(turn, items);
            turn.checkpoint = checkpoints_by_turn.remove(&turn.id).map(Box::new);
        }
        Ok((raw_turns, total_turn_count))
    }

    /// Loads a thread, its execution plan, and every persisted turn/item in chronological order
    /// inside a single WAL read snapshot without applying UI pagination or 4 KiB truncation.
    pub fn load_full_thread_for_export(
        &self,
        thread_id: Uuid,
    ) -> Result<FullThreadExportRecord, RuntimeError> {
        let _tx = self.read_tx()?;
        let thread = self.thread(thread_id)?;
        let plan = self.thread_plan(thread_id)?;
        let (turns, _) = self.load_turns_for_thread(thread_id, None, false)?;

        Ok(FullThreadExportRecord {
            thread,
            plan,
            turns,
        })
    }

    /// Loads a bounded chronological call-trace snapshot (latest `MAX_THREAD_TRACE_TURNS`
    /// preview-capped turns plus cumulative and per-turn usage) inside one WAL read transaction.
    pub fn load_thread_trace(
        &self,
        thread_id: Uuid,
        pricing: &dyn PricingResolver,
    ) -> Result<ThreadTraceSnapshot, RuntimeError> {
        let _tx = self.read_tx()?;
        let thread = self.thread(thread_id)?;
        let seq = self.thread_seq(thread_id)?;
        let (turns, total_turn_count) =
            self.load_turns_for_thread(thread_id, Some(MAX_THREAD_TRACE_TURNS), true)?;
        let omitted_older_turn_count = total_turn_count.saturating_sub(turns.len() as u64);
        let retained_ids: HashSet<Uuid> = turns.iter().map(|turn| turn.id).collect();
        let (usage_summary, turn_usage) =
            self.query_thread_trace_usage(thread_id, Some(&retained_ids), pricing)?;
        Ok(ThreadTraceSnapshot {
            thread,
            seq,
            turns,
            total_turn_count,
            omitted_older_turn_count,
            usage_summary,
            turn_usage,
        })
    }

    /// Reads an individual persisted turn by thread and turn identifiers.
    pub fn turn(&self, thread_id: Uuid, turn_id: Uuid) -> Result<Option<Turn>, RuntimeError> {
        let sql = format!("SELECT {TURN_COLUMNS} FROM turns WHERE thread_id = ? AND id = ?");
        let mut stmt = self.connection.prepare_cached(&sql)?;
        Ok(stmt
            .query_row(params![thread_id, turn_id], read_turn)
            .optional()?)
    }

    /// Reads the latest persisted `standard` turn row for `thread_id` without loading `turn_items`.
    pub fn latest_standard_turn(&self, thread_id: Uuid) -> Result<Option<Turn>, RuntimeError> {
        let sql = format!(
            "SELECT {TURN_COLUMNS} FROM turns WHERE thread_id = ? AND kind = 'standard' ORDER BY ordinal DESC LIMIT 1"
        );
        let mut stmt = self.connection.prepare_cached(&sql)?;
        Ok(stmt.query_row(params![thread_id], read_turn).optional()?)
    }

    /// Loads the full retained payload of one persisted reasoning or tool item for on-demand expansion.
    pub fn get_turn_item_detail(
        &self,
        thread_id: Uuid,
        turn_id: Uuid,
        item_id: &str,
    ) -> Result<Option<TurnItemDetail>, RuntimeError> {
        let mut stmt = self.connection.prepare_cached(
            "SELECT ti.payload_json
             FROM turn_items ti
             JOIN turns tu ON tu.id = ti.turn_id
             WHERE tu.thread_id = ?1 AND ti.turn_id = ?2 AND ti.id = ?3",
        )?;
        let payload_json: Option<String> = stmt
            .query_row(params![thread_id, turn_id, item_id], |row| row.get(0))
            .optional()?;
        let Some(json) = payload_json else {
            return Ok(None);
        };
        let item: TurnItem = serde_json::from_str(&json).map_err(|_| {
            rusqlite::Error::FromSqlConversionFailure(
                0,
                rusqlite::types::Type::Text,
                "invalid turn_item json".into(),
            )
        })?;
        Ok(extract_item_detail(&item))
    }

    /// Inserts a newly started or queued turn row, updates unlocked auto-title and FTS5 index, and advances `seq`.
    pub fn insert_turn(
        &mut self,
        thread_id: Uuid,
        turn: &Turn,
        seq: i64,
        now_ms: i64,
    ) -> Result<(), RuntimeError> {
        let tx = self.write_tx()?;
        insert_turn_in_tx(&tx, thread_id, turn, seq, now_ms)?;
        tx.commit()?;
        Ok(())
    }

    /// Removes an unstarted turn row (cascading search docs + FTS5 via trigger) and clears unlocked auto-titles on empty threads.
    pub fn delete_unstarted_turn(
        &mut self,
        thread_id: Uuid,
        turn_id: Uuid,
    ) -> Result<(), RuntimeError> {
        let tx = self.write_tx()?;
        delete_unstarted_turn_in_tx(&tx, thread_id, turn_id)?;
        tx.commit()?;
        Ok(())
    }

    /// Atomically persists a turn flush batch (status, failure, dirty items, optional plan, and seq).
    pub fn persist_turn_checkpoint(
        &mut self,
        thread_id: Uuid,
        checkpoint: &TurnFlushBatch<'_>,
        seq: i64,
        now_ms: i64,
    ) -> Result<(), RuntimeError> {
        let tx = self.write_tx()?;
        let failure_json = match checkpoint.failure {
            Some(detail) => Some(
                serde_json::to_string(detail)
                    .map_err(|err| rusqlite::Error::ToSqlConversionFailure(Box::new(err)))?,
            ),
            None if checkpoint.status == TurnStatus::Interrupted => checkpoint
                .error
                .filter(|reason| !reason.trim().is_empty())
                .map(crate::storage::schema::interrupted_failure_detail_json)
                .transpose()?,
            None => None,
        };
        tx.prepare_cached(
            "UPDATE turns
             SET status = ?, failure_json = ?, completed_at = ?
             WHERE thread_id = ? AND id = ?",
        )?
        .execute(params![
            checkpoint.status.as_str(),
            failure_json,
            checkpoint.completed_at,
            thread_id,
            checkpoint.turn_id,
        ])?;

        if !checkpoint.items.is_empty() {
            let mut stmt = tx.prepare_cached(
                "INSERT INTO turn_items (turn_id, id, ordinal, kind, status, payload_json, created_at, completed_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                 ON CONFLICT(turn_id, id) DO UPDATE SET
                     ordinal = excluded.ordinal,
                     kind = excluded.kind,
                     status = excluded.status,
                     payload_json = excluded.payload_json,
                     created_at = excluded.created_at,
                     completed_at = excluded.completed_at",
            )?;
            for (ordinal, item) in checkpoint.items {
                let payload_json = serde_json::to_string(item)
                    .map_err(|err| rusqlite::Error::ToSqlConversionFailure(Box::new(err)))?;
                stmt.execute(params![
                    checkpoint.turn_id,
                    item.id(),
                    ordinal,
                    item.kind_str(),
                    item.status_str(),
                    payload_json,
                    item.created_at(),
                    item.completed_at(),
                ])?;
            }
        }

        if let Some(plan) = checkpoint.plan {
            let steps_json = serde_json::to_string(&plan.steps)
                .map_err(|err| rusqlite::Error::ToSqlConversionFailure(Box::new(err)))?;
            tx.prepare_cached(
                "INSERT INTO thread_plans (thread_id, explanation, steps_json, updated_at)
                 VALUES (?, ?, ?, ?)
                 ON CONFLICT(thread_id) DO UPDATE SET
                     explanation = excluded.explanation,
                     steps_json = excluded.steps_json,
                     updated_at = excluded.updated_at",
            )?
            .execute(params![
                thread_id,
                plan.explanation,
                steps_json,
                plan.updated_at
            ])?;
        }

        let assistant_text_dirty = checkpoint
            .items
            .iter()
            .any(|(_, item)| matches!(item, TurnItem::AssistantText { .. }));
        if assistant_text_dirty {
            let assistant_text = extract_assistant_text_for_turn(&tx, checkpoint.turn_id)?;
            upsert_turn_doc_index(
                &tx,
                thread_id,
                checkpoint.turn_id,
                DOC_KIND_ASSISTANT,
                &assistant_text,
            )?;
        }
        advance_thread_seq(&tx, thread_id, seq, now_ms)?;
        tx.commit()?;
        Ok(())
    }

    /// Advances a thread's persisted `seq` and recency timestamps without modifying turn rows.
    pub fn persist_seq_only(
        &mut self,
        thread_id: Uuid,
        seq: i64,
        now_ms: i64,
    ) -> Result<(), RuntimeError> {
        let tx = self.write_tx()?;
        advance_thread_seq(&tx, thread_id, seq, now_ms)?;
        tx.commit()?;
        Ok(())
    }

    /// Reads one `TurnItem::SubagentSummary` item from `turn_items`, if present.
    pub(crate) fn load_turn_item(
        &self,
        thread_id: Uuid,
        turn_id: Uuid,
        item_id: &str,
    ) -> Result<Option<TurnItem>, RuntimeError> {
        let payload_json: Option<String> = self
            .connection
            .prepare_cached(
                "SELECT ti.payload_json
                 FROM turn_items ti
                 JOIN turns tu ON tu.id = ti.turn_id
                 WHERE tu.thread_id = ?1 AND ti.turn_id = ?2 AND ti.id = ?3",
            )?
            .query_row(params![thread_id, turn_id, item_id], |row| row.get(0))
            .optional()?;
        payload_json
            .map(|json| {
                serde_json::from_str::<TurnItem>(&json).map_err(|_| {
                    RuntimeError::Storage(crate::error::StorageError::Database(
                        rusqlite::Error::FromSqlConversionFailure(
                            0,
                            rusqlite::types::Type::Text,
                            "invalid turn_item json".into(),
                        ),
                    ))
                })
            })
            .transpose()
    }

    /// Inserts or updates a single `turn_items` row outside a full live-turn checkpoint (e.g., idle subagent updates).
    pub(crate) fn upsert_turn_item(
        &mut self,
        thread_id: Uuid,
        turn_id: Uuid,
        item: &TurnItem,
        seq: i64,
        now_ms: i64,
    ) -> Result<(), RuntimeError> {
        let tx = self.write_tx()?;
        let belongs_to_thread: bool = tx
            .prepare_cached("SELECT EXISTS(SELECT 1 FROM turns WHERE id = ?1 AND thread_id = ?2)")?
            .query_row(params![turn_id, thread_id], |row| row.get(0))?;
        if !belongs_to_thread {
            return Err(RuntimeError::Core(
                crate::error::RuntimeCoreError::TurnNotFound,
            ));
        }
        let existing_ordinal: Option<i64> = tx
            .prepare_cached("SELECT ordinal FROM turn_items WHERE turn_id = ?1 AND id = ?2")?
            .query_row(params![turn_id, item.id()], |row| row.get(0))
            .optional()?;
        let ordinal = match existing_ordinal {
            Some(ord) => ord,
            None => {
                let max_ord: Option<i64> = tx
                    .prepare_cached("SELECT MAX(ordinal) FROM turn_items WHERE turn_id = ?1")?
                    .query_row([turn_id], |row| row.get(0))?;
                max_ord.map_or(0, |v| v + 1)
            }
        };
        let payload_json = serde_json::to_string(item)
            .map_err(|err| rusqlite::Error::ToSqlConversionFailure(Box::new(err)))?;
        tx.prepare_cached(
            "INSERT INTO turn_items (turn_id, id, ordinal, kind, status, payload_json, created_at, completed_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(turn_id, id) DO UPDATE SET
                 ordinal = excluded.ordinal,
                 kind = excluded.kind,
                 status = excluded.status,
                 payload_json = excluded.payload_json,
                 created_at = excluded.created_at,
                 completed_at = excluded.completed_at",
        )?
        .execute(params![
            turn_id,
            item.id(),
            ordinal,
            item.kind_str(),
            item.status_str(),
            payload_json,
            item.created_at(),
            item.completed_at(),
        ])?;
        advance_thread_seq(&tx, thread_id, seq, now_ms)?;
        tx.commit()?;
        Ok(())
    }
}

/// Maps a `turns` query row into the public `Turn` model (without hydrating `items`).
pub(super) fn read_turn(row: &Row<'_>) -> rusqlite::Result<Turn> {
    let status = row.get::<_, String>("status")?;
    let kind_raw = row.get::<_, String>("kind")?;
    let kind = TurnKind::parse(&kind_raw).ok_or(rusqlite::types::FromSqlError::InvalidType)?;
    let permission_raw = row.get::<_, String>("permission_mode")?;
    let permission_mode =
        PermissionMode::parse(&permission_raw).ok_or(rusqlite::types::FromSqlError::InvalidType)?;
    let attachments_json: String = row.get("attachments_json")?;
    let attachments: Vec<TurnAttachmentMeta> = serde_json::from_str(&attachments_json)
        .map_err(|_| rusqlite::types::FromSqlError::InvalidType)?;
    let references_json: String = row.get("references_json")?;
    let references: Vec<WorkspaceReference> = serde_json::from_str(&references_json)
        .map_err(|_| rusqlite::types::FromSqlError::InvalidType)?;
    let skills_json: String = row.get("skills_json")?;
    let skills: Vec<SkillReference> = serde_json::from_str(&skills_json)
        .map_err(|_| rusqlite::types::FromSqlError::InvalidType)?;
    let failure_json: Option<String> = row.get("failure_json")?;
    let failure = failure_json
        .map(|json| {
            serde_json::from_str::<FailureDetail>(&json)
                .map_err(|_| rusqlite::types::FromSqlError::InvalidType)
        })
        .transpose()?;
    let parsed_status =
        TurnStatus::parse(&status).ok_or(rusqlite::types::FromSqlError::InvalidType)?;
    let (error, failure) = match parsed_status {
        TurnStatus::Failed => (
            failure.as_ref().map(|detail| {
                crate::diagnostics::numbered_message(&detail.summary, detail.error_id)
            }),
            failure,
        ),
        TurnStatus::Interrupted => (failure.map(|detail| detail.summary), None),
        _ => (None, failure),
    };
    Ok(Turn {
        id: row.get("id")?,
        kind,
        ordinal: row.get::<_, i64>("ordinal")?.max(0) as u32,
        instance_id: row.get("instance_id")?,
        provider: row.get("provider_id")?,
        model_id: row.get("model_id")?,
        prompt: row.get("prompt")?,
        response: String::new(),
        status: parsed_status,
        permission_mode,
        attachments,
        references,
        skills,
        error,
        items: Vec::new(),
        failure,
        checkpoint: None,
        started_at: row.get("started_at")?,
        completed_at: row.get("completed_at")?,
    })
}

/// Inserts a turn row, updates unlocked auto-title and FTS5 index, and advances `seq` inside `tx`.
pub(in crate::storage) fn insert_turn_in_tx(
    tx: &Transaction<'_>,
    thread_id: Uuid,
    turn: &Turn,
    seq: i64,
    now_ms: i64,
) -> Result<(), RuntimeError> {
    let attachments_json = serde_json::to_string(&turn.attachments)
        .map_err(|err| rusqlite::Error::ToSqlConversionFailure(Box::new(err)))?;
    let references_json = serde_json::to_string(&turn.references)
        .map_err(|err| rusqlite::Error::ToSqlConversionFailure(Box::new(err)))?;
    let skills_json = serialize_persisted_skills(&turn.skills)?;
    let ordinal: i64 = if turn.ordinal > 0 {
        i64::from(turn.ordinal)
    } else {
        let max_ordinal: i64 = tx
            .prepare_cached("SELECT COALESCE(MAX(ordinal), 0) FROM turns WHERE thread_id = ?")?
            .query_row([thread_id], |row| row.get(0))?;
        max_ordinal + 1
    };
    let thread_meta: Option<(String, String, Option<i64>)> = tx
        .prepare_cached("SELECT instance_id, provider_id, archived_at FROM threads WHERE id = ?")?
        .query_row([thread_id], |row| {
            Ok((row.get(0)?, row.get(1)?, row.get(2)?))
        })
        .optional()?;
    let Some((fallback_instance, fallback_provider, archived_at)) = thread_meta else {
        return Err(RuntimeError::Core(
            crate::error::RuntimeCoreError::ThreadNotFound,
        ));
    };
    if archived_at.is_some() {
        return Err(RuntimeError::Core(
            crate::error::RuntimeCoreError::ArchivedThreadReadOnly,
        ));
    }
    let instance_id = turn
        .instance_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(&fallback_instance);
    let provider_id = turn
        .provider
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(&fallback_provider);
    tx.prepare_cached(
        "INSERT INTO turns (
             id, thread_id, ordinal, kind, provider_id, instance_id, model_id,
             permission_mode, prompt, attachments_json, references_json, skills_json, status, started_at
         )
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )?
    .execute(params![
        turn.id,
        thread_id,
        ordinal,
        turn.kind.as_str(),
        provider_id,
        instance_id,
        turn.model_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty()),
        turn.permission_mode.as_str(),
        turn.prompt,
        attachments_json,
        references_json,
        skills_json,
        turn.status.as_str(),
        turn.started_at,
    ])?;
    let auto_title = if turn.prompt.trim().is_empty() {
        turn.attachments
            .first()
            .map(|attachment| derive_auto_title(&attachment.file_name))
            .unwrap_or_default()
    } else {
        derive_auto_title(&turn.prompt)
    };
    if !auto_title.is_empty() {
        let auto_titled = tx
            .prepare_cached(
                "UPDATE threads SET title = ? WHERE id = ? AND is_title_locked = 0 AND title IS NULL",
            )?
            .execute(params![&auto_title, thread_id])?;
        if auto_titled > 0 {
            upsert_title_index(tx, thread_id, Some(&auto_title))?;
        }
    }
    upsert_turn_doc_index(tx, thread_id, turn.id, DOC_KIND_PROMPT, &turn.prompt)?;
    advance_thread_seq(tx, thread_id, seq, now_ms)?;
    Ok(())
}
