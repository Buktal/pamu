//! Persistence and explicit capacity enforcement for `thread_subagents` and `thread_subagent_items`:
//! 128-subagent oldest-terminated FIFO detail pruning (preserving exact total thread subagent count),
//! 500-item per-subagent oldest-item eviction, and 64 KiB UTF-8-safe text/output capping.

use rusqlite::{OptionalExtension, Row, Transaction, params};
use uuid::Uuid;

use crate::{
    RuntimeError,
    error::SessionOpsError,
    model::{SubagentItemKind, SubagentStatus, ToolCallStatus, ToolKind},
    session_ops::{
        ListThreadSubagentsResult, MAX_ITEMS_PER_SUBAGENT, MAX_SUBAGENT_ITEM_TEXT_BYTES,
        MAX_SUBAGENTS_PER_THREAD, SubagentDetailItem, ThreadSubagentDetail, ThreadSubagentSummary,
    },
    storage::Store,
    turn::truncate_utf8_head_str,
};
use pamu_provider_api::SubagentItemDelta;

/// Input parameters for inserting or updating one provider-native subagent summary row.
#[derive(Clone, Debug)]
pub(crate) struct UpsertSubagentInput<'a> {
    pub thread_id: Uuid,
    pub parent_turn_id: Uuid,
    pub parent_tool_call_id: Option<&'a str>,
    pub native_subagent_id: &'a str,
    pub name: &'a str,
    pub role: Option<&'a str>,
    pub task_title: Option<&'a str>,
    pub prompt_preview: Option<&'a str>,
    pub status: SubagentStatus,
    pub can_cancel: bool,
    pub has_detailed_stream: bool,
    pub current_step_summary: Option<&'a str>,
    pub started_at: i64,
    pub ended_at: Option<i64>,
}

/// Input parameters for inserting or updating one trace item inside a native subagent detail stream.
#[derive(Clone, Debug)]
pub(crate) struct UpsertSubagentItemInput<'a> {
    pub thread_id: Uuid,
    pub subagent_id: Uuid,
    pub item_id: &'a str,
    pub kind: SubagentItemKind,
    pub title: Option<&'a str>,
    pub tool_name: Option<&'a str>,
    pub tool_kind: Option<ToolKind>,
    pub status: Option<ToolCallStatus>,
    pub text: Option<&'a str>,
    pub input_preview: Option<&'a str>,
    pub output: Option<&'a str>,
    pub output_truncated: bool,
    pub error: Option<&'a str>,
    pub created_at: i64,
    pub completed_at: Option<i64>,
}

/// Shared column list for `thread_subagents`.
const SUBAGENT_COLUMNS: &str =
    "id, thread_id, parent_turn_id, parent_tool_call_id, native_subagent_id,
    name, role, task_title, prompt_preview, status, can_cancel, has_detailed_stream,
    current_step_summary, details_pruned, item_count, items_truncated,
    started_at, ended_at, updated_at";

/// Shared column list for `thread_subagent_items`.
const SUBAGENT_ITEM_COLUMNS: &str = "item_id, ordinal, kind, title, tool_name, tool_kind, status,
    text, input_preview, output, output_truncated, error, created_at, completed_at";

/// Maps a `thread_subagents` SQLite row into `ThreadSubagentSummary`.
fn read_subagent(row: &Row<'_>) -> rusqlite::Result<ThreadSubagentSummary> {
    let status_raw: String = row.get("status")?;
    let status =
        SubagentStatus::parse(&status_raw).ok_or(rusqlite::types::FromSqlError::InvalidType)?;
    Ok(ThreadSubagentSummary {
        id: row.get("id")?,
        thread_id: row.get("thread_id")?,
        parent_turn_id: row.get("parent_turn_id")?,
        parent_tool_call_id: row.get("parent_tool_call_id")?,
        native_subagent_id: row.get("native_subagent_id")?,
        name: row.get("name")?,
        role: row.get("role")?,
        task_title: row.get("task_title")?,
        prompt_preview: row.get("prompt_preview")?,
        status,
        can_cancel: row.get::<_, i64>("can_cancel")? != 0,
        has_detailed_stream: row.get::<_, i64>("has_detailed_stream")? != 0,
        current_step_summary: row.get("current_step_summary")?,
        details_pruned: row.get::<_, i64>("details_pruned")? != 0,
        item_count: row.get::<_, i64>("item_count")?.max(0) as u32,
        items_truncated: row.get::<_, i64>("items_truncated")? != 0,
        started_at: row.get("started_at")?,
        ended_at: row.get("ended_at")?,
        updated_at: row.get("updated_at")?,
    })
}

/// Maps a `thread_subagent_items` SQLite row into `SubagentDetailItem`.
fn read_subagent_item(row: &Row<'_>) -> rusqlite::Result<SubagentDetailItem> {
    let kind_raw: String = row.get("kind")?;
    let kind =
        SubagentItemKind::parse(&kind_raw).ok_or(rusqlite::types::FromSqlError::InvalidType)?;
    let tool_kind = row
        .get::<_, Option<String>>("tool_kind")?
        .as_deref()
        .map(|raw| {
            serde_json::from_str::<ToolKind>(&format!("\"{raw}\""))
                .map_err(|_| rusqlite::types::FromSqlError::InvalidType)
        })
        .transpose()?;
    let status = row
        .get::<_, Option<String>>("status")?
        .as_deref()
        .map(|raw| {
            serde_json::from_str::<ToolCallStatus>(&format!("\"{raw}\""))
                .map_err(|_| rusqlite::types::FromSqlError::InvalidType)
        })
        .transpose()?;
    Ok(SubagentDetailItem {
        item_id: row.get("item_id")?,
        ordinal: row.get("ordinal")?,
        kind,
        title: row.get("title")?,
        tool_name: row.get("tool_name")?,
        tool_kind,
        status,
        text: row.get("text")?,
        input_preview: row.get("input_preview")?,
        output: row.get("output")?,
        output_truncated: row.get::<_, i64>("output_truncated")? != 0,
        error: row.get("error")?,
        created_at: row.get("created_at")?,
        completed_at: row.get("completed_at")?,
    })
}

/// Serializes an optional `ToolKind` to its stable snake_case database tag.
fn tool_kind_tag(kind: Option<ToolKind>) -> Option<String> {
    kind.and_then(|value| {
        serde_json::to_string(&value)
            .ok()
            .map(|raw| raw.trim_matches('"').to_string())
    })
}

/// Truncates an optional string safely to `MAX_SUBAGENT_ITEM_TEXT_BYTES` UTF-8 bytes.
fn cap_optional_text(value: Option<&str>) -> (Option<String>, bool) {
    match value {
        Some(text) => {
            let (capped, truncated) = truncate_utf8_head_str(text, MAX_SUBAGENT_ITEM_TEXT_BYTES);
            (Some(capped), truncated)
        }
        None => (None, false),
    }
}

/// Prunes details of the earliest terminated subagents FIFO when unpruned rows exceed
/// `MAX_SUBAGENTS_PER_THREAD`, preserving summary rows so total thread subagent count stays accurate.
fn prune_subagent_details_in_tx(
    tx: &Transaction<'_>,
    thread_id: Uuid,
    now_ms: i64,
) -> Result<usize, rusqlite::Error> {
    let unpruned: i64 = tx.query_row(
        "SELECT COUNT(*) FROM thread_subagents WHERE thread_id = ? AND details_pruned = 0",
        [thread_id],
        |row| row.get(0),
    )?;
    let excess = (unpruned.max(0) as usize).saturating_sub(MAX_SUBAGENTS_PER_THREAD);
    if excess == 0 {
        return Ok(0);
    }
    let mut stmt = tx.prepare(
        "SELECT id FROM thread_subagents
         WHERE thread_id = ?
           AND details_pruned = 0
           AND status IN ('completed', 'failed', 'cancelled', 'interrupted')
         ORDER BY COALESCE(ended_at, updated_at) ASC, started_at ASC, rowid ASC
         LIMIT ?",
    )?;
    let victim_ids: Vec<Uuid> = stmt
        .query_map(params![thread_id, excess as i64], |row| row.get(0))?
        .collect::<Result<_, _>>()?;
    drop(stmt);

    let mut pruned = 0usize;
    for victim_id in victim_ids {
        tx.execute(
            "DELETE FROM thread_subagent_items WHERE subagent_id = ?",
            [victim_id],
        )?;
        pruned += tx.execute(
            "UPDATE thread_subagents
             SET details_pruned = 1,
                 prompt_preview = NULL,
                 current_step_summary = NULL,
                 has_detailed_stream = 0,
                 item_count = 0,
                 items_truncated = 0,
                 updated_at = ?
             WHERE id = ?",
            params![now_ms, victim_id],
        )?;
    }
    Ok(pruned)
}

/// Evicts oldest trace items when a subagent exceeds `MAX_ITEMS_PER_SUBAGENT`, marking `items_truncated`.
fn enforce_subagent_item_cap_in_tx(
    tx: &Transaction<'_>,
    subagent_id: Uuid,
    now_ms: i64,
) -> Result<(), rusqlite::Error> {
    let count: i64 = tx.query_row(
        "SELECT COUNT(*) FROM thread_subagent_items WHERE subagent_id = ?",
        [subagent_id],
        |row| row.get(0),
    )?;
    let excess = (count.max(0) as usize).saturating_sub(MAX_ITEMS_PER_SUBAGENT);
    let mut truncated_any = false;
    if excess > 0 {
        let mut stmt = tx.prepare(
            "SELECT item_id FROM thread_subagent_items
             WHERE subagent_id = ?
             ORDER BY ordinal ASC, rowid ASC
             LIMIT ?",
        )?;
        let victim_ids: Vec<String> = stmt
            .query_map(params![subagent_id, excess as i64], |row| row.get(0))?
            .collect::<Result<_, _>>()?;
        drop(stmt);
        for victim_id in victim_ids {
            tx.execute(
                "DELETE FROM thread_subagent_items WHERE subagent_id = ? AND item_id = ?",
                params![subagent_id, victim_id],
            )?;
        }
        truncated_any = true;
    }
    let retained: i64 = tx.query_row(
        "SELECT COUNT(*) FROM thread_subagent_items WHERE subagent_id = ?",
        [subagent_id],
        |row| row.get(0),
    )?;
    tx.execute(
        "UPDATE thread_subagents
         SET item_count = ?,
             items_truncated = CASE WHEN ? THEN 1 ELSE items_truncated END,
             has_detailed_stream = 1,
             updated_at = ?
         WHERE id = ?",
        params![retained, truncated_any as i64, now_ms, subagent_id],
    )?;
    Ok(())
}

impl Store {
    /// Upserts one native subagent summary row by `(thread_id, native_subagent_id)` and enforces
    /// oldest-terminated FIFO detail pruning above `MAX_SUBAGENTS_PER_THREAD`.
    pub(crate) fn upsert_thread_subagent(
        &mut self,
        input: &UpsertSubagentInput<'_>,
        now_ms: i64,
    ) -> Result<ThreadSubagentSummary, RuntimeError> {
        let _ = self.thread(input.thread_id)?;
        let tx = self.connection.transaction()?;
        let existing_id: Option<Uuid> = tx
            .query_row(
                "SELECT id FROM thread_subagents WHERE thread_id = ? AND native_subagent_id = ?",
                params![input.thread_id, input.native_subagent_id],
                |row| row.get(0),
            )
            .optional()?;
        let id = if let Some(existing) = existing_id {
            let is_terminal = input.status.is_terminal() as i64;
            tx.execute(
                "UPDATE thread_subagents
                 SET parent_tool_call_id = COALESCE(?, parent_tool_call_id),
                     name = ?,
                     role = COALESCE(?, role),
                     task_title = COALESCE(?, task_title),
                     prompt_preview = COALESCE(?, prompt_preview),
                     status = ?,
                     can_cancel = ?,
                     has_detailed_stream = CASE WHEN ? THEN 1 ELSE has_detailed_stream END,
                     current_step_summary = COALESCE(?, current_step_summary),
                     ended_at = CASE WHEN ? != 0 THEN COALESCE(?, ended_at) ELSE NULL END,
                     updated_at = ?
                 WHERE id = ?",
                params![
                    input.parent_tool_call_id,
                    input.name,
                    input.role,
                    input.task_title,
                    input.prompt_preview,
                    input.status.as_str(),
                    input.can_cancel as i64,
                    input.has_detailed_stream as i64,
                    input.current_step_summary,
                    is_terminal,
                    input.ended_at,
                    now_ms,
                    existing,
                ],
            )?;
            existing
        } else {
            let new_id = Uuid::new_v4();
            tx.execute(
                "INSERT INTO thread_subagents (
                     id, thread_id, parent_turn_id, parent_tool_call_id, native_subagent_id,
                     name, role, task_title, prompt_preview, status, can_cancel,
                     has_detailed_stream, current_step_summary, details_pruned,
                     item_count, items_truncated, started_at, ended_at, updated_at
                 )
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, 0, ?, ?, ?)",
                params![
                    new_id,
                    input.thread_id,
                    input.parent_turn_id,
                    input.parent_tool_call_id,
                    input.native_subagent_id,
                    input.name,
                    input.role,
                    input.task_title,
                    input.prompt_preview,
                    input.status.as_str(),
                    input.can_cancel as i64,
                    input.has_detailed_stream as i64,
                    input.current_step_summary,
                    input.started_at,
                    input.ended_at,
                    now_ms,
                ],
            )?;
            new_id
        };

        prune_subagent_details_in_tx(&tx, input.thread_id, now_ms)?;
        let sql = format!("SELECT {SUBAGENT_COLUMNS} FROM thread_subagents WHERE id = ?");
        let summary = tx.query_row(&sql, [id], read_subagent)?;
        tx.commit()?;
        self.record_write_tx();
        Ok(summary)
    }

    /// Upserts one trace item inside a native subagent, capping text/output at 64 KiB and
    /// evicting oldest items above `MAX_ITEMS_PER_SUBAGENT`.
    pub(crate) fn upsert_subagent_item(
        &mut self,
        input: &UpsertSubagentItemInput<'_>,
        now_ms: i64,
    ) -> Result<SubagentDetailItem, RuntimeError> {
        let tx = self.connection.transaction()?;
        let exists: Option<Uuid> = tx
            .query_row(
                "SELECT id FROM thread_subagents WHERE thread_id = ? AND id = ?",
                params![input.thread_id, input.subagent_id],
                |row| row.get(0),
            )
            .optional()?;
        if exists.is_none() {
            return Err(RuntimeError::SessionOps(SessionOpsError::SubagentNotFound));
        }

        let existing_ordinal: Option<i64> = tx
            .query_row(
                "SELECT ordinal FROM thread_subagent_items WHERE subagent_id = ? AND item_id = ?",
                params![input.subagent_id, input.item_id],
                |row| row.get(0),
            )
            .optional()?;
        let ordinal = match existing_ordinal {
            Some(existing) => existing,
            None => {
                let max_ordinal: i64 = tx.query_row(
                    "SELECT COALESCE(MAX(ordinal), 0) FROM thread_subagent_items WHERE subagent_id = ?",
                    [input.subagent_id],
                    |row| row.get(0),
                )?;
                max_ordinal + 1
            }
        };

        let (text, _) = cap_optional_text(input.text);
        let (input_preview, _) = cap_optional_text(input.input_preview);
        let (output, output_capped) = cap_optional_text(input.output);
        let (error, _) = cap_optional_text(input.error);
        let output_truncated = input.output_truncated || output_capped;
        let tool_kind_str = tool_kind_tag(input.tool_kind);
        let status_str = input.status.map(ToolCallStatus::as_str);

        tx.execute(
            "INSERT INTO thread_subagent_items (
                 subagent_id, thread_id, item_id, ordinal, kind, title, tool_name, tool_kind,
                 status, text, input_preview, output, output_truncated, error, created_at, completed_at
             )
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(subagent_id, item_id) DO UPDATE SET
                 kind = excluded.kind,
                 title = COALESCE(excluded.title, title),
                 tool_name = COALESCE(excluded.tool_name, tool_name),
                 tool_kind = COALESCE(excluded.tool_kind, tool_kind),
                 status = COALESCE(excluded.status, status),
                 text = COALESCE(excluded.text, text),
                 input_preview = COALESCE(excluded.input_preview, input_preview),
                 output = COALESCE(excluded.output, output),
                 output_truncated = CASE WHEN excluded.output_truncated != 0 THEN 1 ELSE output_truncated END,
                 error = COALESCE(excluded.error, error),
                 completed_at = COALESCE(excluded.completed_at, completed_at)",
            params![
                input.subagent_id,
                input.thread_id,
                input.item_id,
                ordinal,
                input.kind.as_str(),
                input.title,
                input.tool_name,
                tool_kind_str,
                status_str,
                text,
                input_preview,
                output,
                output_truncated as i64,
                error,
                input.created_at,
                input.completed_at,
            ],
        )?;

        enforce_subagent_item_cap_in_tx(&tx, input.subagent_id, now_ms)?;
        let sql = format!(
            "SELECT {SUBAGENT_ITEM_COLUMNS}
             FROM thread_subagent_items
             WHERE subagent_id = ? AND item_id = ?"
        );
        let item = tx.query_row(
            &sql,
            params![input.subagent_id, input.item_id],
            read_subagent_item,
        )?;
        tx.commit()?;
        self.record_write_tx();
        Ok(item)
    }

    /// Lists all native subagent summaries for `thread_id` (active first, then newest started)
    /// alongside the accurate total count including detail-pruned historical rows.
    pub(crate) fn list_thread_subagents(
        &self,
        thread_id: Uuid,
    ) -> Result<ListThreadSubagentsResult, RuntimeError> {
        let _ = self.thread(thread_id)?;
        let total: i64 = self.connection.query_row(
            "SELECT COUNT(*) FROM thread_subagents WHERE thread_id = ?",
            [thread_id],
            |row| row.get(0),
        )?;
        let sql = format!(
            "SELECT {SUBAGENT_COLUMNS}
             FROM thread_subagents
             WHERE thread_id = ?
             ORDER BY
                 CASE WHEN status IN ('pending', 'running', 'waiting', 'idle') THEN 0 ELSE 1 END ASC,
                 started_at DESC,
                 updated_at DESC,
                 rowid DESC"
        );
        let mut stmt = self.connection.prepare(&sql)?;
        let subagents = stmt
            .query_map([thread_id], read_subagent)?
            .collect::<Result<Vec<_>, _>>()?;
        Ok(ListThreadSubagentsResult {
            thread_id,
            total_count: total.max(0) as u32,
            subagents,
        })
    }

    /// Loads one native subagent summary plus all retained read-only trace items ordered by `ordinal`.
    pub(crate) fn get_thread_subagent_detail(
        &self,
        thread_id: Uuid,
        subagent_id: Uuid,
    ) -> Result<ThreadSubagentDetail, RuntimeError> {
        let _ = self.thread(thread_id)?;
        let summary_sql = format!(
            "SELECT {SUBAGENT_COLUMNS}
             FROM thread_subagents
             WHERE thread_id = ? AND id = ?"
        );
        let subagent = self
            .connection
            .query_row(&summary_sql, params![thread_id, subagent_id], read_subagent)
            .optional()?
            .ok_or(RuntimeError::SessionOps(SessionOpsError::SubagentNotFound))?;
        let items_sql = format!(
            "SELECT {SUBAGENT_ITEM_COLUMNS}
             FROM thread_subagent_items
             WHERE subagent_id = ?
             ORDER BY ordinal ASC, rowid ASC"
        );
        let mut stmt = self.connection.prepare(&items_sql)?;
        let items = stmt
            .query_map([subagent_id], read_subagent_item)?
            .collect::<Result<Vec<_>, _>>()?;
        Ok(ThreadSubagentDetail { subagent, items })
    }

    /// Looks up one subagent summary on `thread_id` by its provider-native identifier.
    pub(crate) fn find_subagent_by_native_id(
        &self,
        thread_id: Uuid,
        native_subagent_id: &str,
    ) -> Result<Option<ThreadSubagentSummary>, RuntimeError> {
        let sql = format!(
            "SELECT {SUBAGENT_COLUMNS}
             FROM thread_subagents
             WHERE thread_id = ? AND native_subagent_id = ?"
        );
        Ok(self
            .connection
            .query_row(&sql, params![thread_id, native_subagent_id], read_subagent)
            .optional()?)
    }

    /// Looks up one subagent summary on `thread_id` by its local UUID.
    pub(crate) fn find_subagent_by_id(
        &self,
        thread_id: Uuid,
        subagent_id: Uuid,
    ) -> Result<Option<ThreadSubagentSummary>, RuntimeError> {
        let sql = format!(
            "SELECT {SUBAGENT_COLUMNS}
             FROM thread_subagents
             WHERE thread_id = ? AND id = ?"
        );
        Ok(self
            .connection
            .query_row(&sql, params![thread_id, subagent_id], read_subagent)
            .optional()?)
    }

    /// Counts currently active (`pending` / `running` / `waiting`) subagents on `thread_id`.
    pub(crate) fn count_active_subagents(&self, thread_id: Uuid) -> Result<u32, RuntimeError> {
        let count: i64 = self.connection.query_row(
            "SELECT COUNT(*)
             FROM thread_subagents
             WHERE thread_id = ? AND status IN ('pending', 'running', 'waiting')",
            [thread_id],
            |row| row.get(0),
        )?;
        Ok(count.max(0) as u32)
    }

    /// Returns the total subagent count persisted for `thread_id` including detail-pruned rows.
    pub(crate) fn count_thread_subagents(&self, thread_id: Uuid) -> Result<u32, RuntimeError> {
        let count: i64 = self.connection.query_row(
            "SELECT COUNT(*) FROM thread_subagents WHERE thread_id = ?",
            [thread_id],
            |row| row.get(0),
        )?;
        Ok(count.max(0) as u32)
    }

    /// Appends one incremental `SubagentItemDelta` onto `(subagent_id, delta.item_id)`, capping
    /// accumulated text/output at 64 KiB and evicting oldest items above `MAX_ITEMS_PER_SUBAGENT`.
    pub(crate) fn append_subagent_item_delta(
        &mut self,
        thread_id: Uuid,
        subagent_id: Uuid,
        delta: &SubagentItemDelta,
        now_ms: i64,
    ) -> Result<SubagentDetailItem, RuntimeError> {
        let existing: Option<(Option<String>, Option<String>, i64)> = self
            .connection
            .query_row(
                "SELECT text, output, output_truncated
                 FROM thread_subagent_items
                 WHERE subagent_id = ? AND item_id = ?",
                params![subagent_id, &delta.item_id],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .optional()?;
        let (prev_text, prev_output, prev_output_truncated) = existing.unwrap_or((None, None, 0));

        let merged_text = match (prev_text, delta.text_delta.as_deref()) {
            (Some(mut base), Some(add)) if !add.is_empty() => {
                base.push_str(add);
                Some(base)
            }
            (None, Some(add)) if !add.is_empty() => Some(add.to_string()),
            (existing, _) => existing,
        };
        let merged_output = match (prev_output, delta.output_delta.as_deref()) {
            (Some(mut base), Some(add)) if !add.is_empty() => {
                base.push_str(add);
                Some(base)
            }
            (None, Some(add)) if !add.is_empty() => Some(add.to_string()),
            (existing, _) => existing,
        };

        self.upsert_subagent_item(
            &UpsertSubagentItemInput {
                thread_id,
                subagent_id,
                item_id: &delta.item_id,
                kind: delta.kind,
                title: delta.title.as_deref(),
                tool_name: delta.tool_name.as_deref(),
                tool_kind: delta.tool_kind,
                status: delta.status,
                text: merged_text.as_deref(),
                input_preview: delta.input_preview.as_deref(),
                output: merged_output.as_deref(),
                output_truncated: prev_output_truncated != 0,
                error: delta.error.as_deref(),
                created_at: now_ms,
                completed_at: delta.completed.then_some(now_ms),
            },
            now_ms,
        )
    }

    /// Atomically settles all non-terminal subagents on `thread_id` (optionally scoped to one
    /// `parent_turn_id`) into `target_status`, runs FIFO pruning, and returns settled summaries.
    pub(crate) fn settle_non_terminal_subagents(
        &mut self,
        thread_id: Uuid,
        parent_turn_id: Option<Uuid>,
        target_status: SubagentStatus,
        include_idle: bool,
        now_ms: i64,
    ) -> Result<(Vec<ThreadSubagentSummary>, u32), RuntimeError> {
        let status_filter = if include_idle {
            "('pending', 'running', 'waiting', 'idle')"
        } else {
            "('pending', 'running', 'waiting')"
        };
        let tx = self.connection.transaction()?;
        let affected_ids: Vec<Uuid> = if let Some(turn_id) = parent_turn_id {
            let sql = format!(
                "SELECT id FROM thread_subagents
                 WHERE thread_id = ? AND parent_turn_id = ?
                   AND status IN {status_filter}"
            );
            let mut stmt = tx.prepare(&sql)?;
            stmt.query_map(params![thread_id, turn_id], |row| row.get(0))?
                .collect::<Result<Vec<_>, _>>()?
        } else {
            let sql = format!(
                "SELECT id FROM thread_subagents
                 WHERE thread_id = ?
                   AND status IN {status_filter}"
            );
            let mut stmt = tx.prepare(&sql)?;
            stmt.query_map([thread_id], |row| row.get(0))?
                .collect::<Result<Vec<_>, _>>()?
        };

        if affected_ids.is_empty() {
            let total: i64 = tx.query_row(
                "SELECT COUNT(*) FROM thread_subagents WHERE thread_id = ?",
                [thread_id],
                |row| row.get(0),
            )?;
            return Ok((Vec::new(), total.max(0) as u32));
        }

        for id in &affected_ids {
            tx.execute(
                "UPDATE thread_subagents
                 SET status = ?,
                     can_cancel = 0,
                     ended_at = COALESCE(ended_at, ?),
                     updated_at = ?
                 WHERE id = ?",
                params![target_status.as_str(), now_ms, now_ms, id],
            )?;
        }

        prune_subagent_details_in_tx(&tx, thread_id, now_ms)?;
        let sql = format!("SELECT {SUBAGENT_COLUMNS} FROM thread_subagents WHERE id = ?");
        let mut settled = Vec::with_capacity(affected_ids.len());
        for id in affected_ids {
            settled.push(tx.query_row(&sql, [id], read_subagent)?);
        }
        let total: i64 = tx.query_row(
            "SELECT COUNT(*) FROM thread_subagents WHERE thread_id = ?",
            [thread_id],
            |row| row.get(0),
        )?;
        tx.commit()?;
        self.record_write_tx();
        Ok((settled, total.max(0) as u32))
    }
}
