//! Atomic SQLite persistence for imported external native sessions: enforces transactional
//! deduplication against `threads`, optional local workspace upsert, bounded read-only history
//! truncation (recent turns + cumulative UTF-8 byte cap), `TurnKind::Imported` turns with compact
//! `TurnItem::ToolCall` summaries and zero checkpoints, and FTS5 search indexing.

use pamu_provider_api::{
    ImportedToolSummary, ImportedTurnRecord, ProviderAccentColor, ToolCallStatus, TurnStatus,
    apply_history_import_budget, classify_tool_kind,
};
use rusqlite::{OptionalExtension, Transaction, params};
use uuid::Uuid;

use crate::{
    RuntimeError,
    error::{RuntimeCoreError, SessionOpsError},
    model::{Thread, TurnItem},
    session_ops::TurnKind,
    storage::{
        Store, THREAD_SELECT, read_thread,
        search::{
            DOC_KIND_ASSISTANT, DOC_KIND_PROMPT, extract_assistant_text_for_turn,
            upsert_title_index, upsert_turn_doc_index,
        },
        threads::{derive_auto_title, normalize_stored_title},
        workspaces::upsert_workspace_in_tx,
    },
    turn::truncate_utf8_head_str,
    workspace::CanonicalWorkspace,
};

use super::find_owner_in_tx;

/// Maximum UTF-8 byte length retained for one imported tool summary description.
const MAX_IMPORTED_TOOL_SUMMARY_BYTES: usize = 512;

/// Input payload for atomically persisting one imported external native session as a Pamu thread.
pub(crate) struct PersistImportedThreadInput {
    pub thread: Thread,
    pub continuation_identity: Option<String>,
    pub canonical_workspace: Option<CanonicalWorkspace>,
    pub imported_turns: Vec<ImportedTurnRecord>,
    pub adapter_truncated: bool,
    pub max_turns: usize,
    pub max_bytes: usize,
}

/// Outcome returned by `Store::persist_imported_thread` after transactional dedup and persistence.
pub(crate) enum PersistImportedThreadOutcome {
    Imported {
        thread: Box<Thread>,
        imported_turn_count: u32,
        history_truncated: bool,
    },
    AlreadyImported {
        existing_thread_id: Uuid,
    },
}

/// Sanitizes an `ImportedToolSummary` so no imported tool record retains oversized raw payloads.
fn compact_tool_summary(tool: ImportedToolSummary) -> ImportedToolSummary {
    let (tool_name, _) =
        truncate_utf8_head_str(tool.tool_name.trim(), MAX_IMPORTED_TOOL_SUMMARY_BYTES);
    let raw_title = if tool.title.trim().is_empty() {
        tool_name.clone()
    } else {
        tool.title.trim().to_string()
    };
    let (title, _) = truncate_utf8_head_str(&raw_title, MAX_IMPORTED_TOOL_SUMMARY_BYTES);
    let summary = tool
        .summary
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| truncate_utf8_head_str(s, MAX_IMPORTED_TOOL_SUMMARY_BYTES).0);
    ImportedToolSummary {
        tool_name,
        title,
        summary,
    }
}

/// Truncates imported history to the most recent `max_turns` turns and at most `max_bytes` UTF-8 bytes,
/// dropping earliest turns first and returning `(kept_chronological, truncated)`.
pub(crate) fn truncate_imported_turns(
    turns: Vec<ImportedTurnRecord>,
    max_turns: usize,
    max_bytes: usize,
) -> (Vec<ImportedTurnRecord>, bool) {
    if turns.is_empty() {
        return (Vec::new(), false);
    }
    if max_turns == 0 || max_bytes == 0 {
        return (Vec::new(), true);
    }
    let dropped_by_turns = turns.len() > max_turns;
    let skip = turns.len().saturating_sub(max_turns);
    let compacted = turns
        .into_iter()
        .skip(skip)
        .map(|mut turn| {
            turn.tool_summaries = turn
                .tool_summaries
                .into_iter()
                .map(compact_tool_summary)
                .collect();
            turn
        })
        .collect();
    let (kept, truncated, _) = apply_history_import_budget(compacted, max_turns, max_bytes);
    (kept, dropped_by_turns || truncated)
}

/// Converts one normalized imported turn into ordered read-only `TurnItem`s (compact tool calls
/// followed by assistant prose so `TurnWorkSection` folds tools cleanly above the reply).
fn build_imported_turn_items(
    turn_id: Uuid,
    turn: &ImportedTurnRecord,
    started_at: i64,
    completed_at: i64,
) -> Vec<TurnItem> {
    let mut items =
        Vec::with_capacity(turn.tool_summaries.len() + usize::from(!turn.response.is_empty()));
    for (idx, summary) in turn.tool_summaries.iter().enumerate() {
        items.push(TurnItem::ToolCall {
            id: format!("imp-tool-{turn_id}-{idx}"),
            call_id: format!("imp-call-{turn_id}-{idx}"),
            tool_kind: classify_tool_kind(&summary.tool_name),
            tool_name: summary.tool_name.clone(),
            title: summary.title.clone(),
            status: ToolCallStatus::Completed,
            command: None,
            input: None,
            input_truncated: false,
            output: None,
            output_spans: Vec::new(),
            output_truncated: false,
            result: summary.summary.clone(),
            result_truncated: false,
            exit_code: None,
            error: None,
            has_more_detail: false,
            started_at,
            completed_at: Some(completed_at),
        });
    }
    if !turn.response.is_empty() {
        items.push(TurnItem::AssistantText {
            id: format!("imp-text-{turn_id}"),
            text: turn.response.clone(),
            created_at: completed_at,
        });
    }
    items
}

/// Resolves or upserts the target workspace row inside an open import write transaction.
fn resolve_import_workspace_in_tx(
    tx: &Transaction<'_>,
    thread: &Thread,
    canonical_workspace: Option<&CanonicalWorkspace>,
    now_ms: i64,
) -> Result<(Option<Uuid>, String), RuntimeError> {
    if let Some(canonical) = canonical_workspace {
        let stored = upsert_workspace_in_tx(tx, canonical, now_ms)?;
        return Ok((Some(stored.id), canonical.path_str.clone()));
    }
    if let Some(workspace_id) = thread.workspace_id {
        let path: Option<String> = tx
            .query_row(
                "SELECT path FROM workspaces WHERE id = ?",
                [workspace_id],
                |row| row.get(0),
            )
            .optional()?;
        let path_str = path.ok_or(RuntimeError::Core(RuntimeCoreError::WorkspaceNotFound))?;
        return Ok((Some(workspace_id), path_str));
    }
    let path_str = thread
        .workspace
        .to_str()
        .ok_or(RuntimeError::Core(RuntimeCoreError::InvalidPath))?
        .to_string();
    Ok((None, path_str))
}

/// Inserts the imported thread row into `threads` with persisted truncation metadata.
fn insert_imported_thread_row(
    tx: &Transaction<'_>,
    thread: &Thread,
    resolved_workspace_id: Option<Uuid>,
    resolved_workspace_str: &str,
    normalized_title: Option<&str>,
    history_truncated: bool,
    now_ms: i64,
) -> Result<(), RuntimeError> {
    let sanitized_snapshot = thread
        .provider
        .provider_config
        .as_ref()
        .map(|cfg| serde_json::to_string(&cfg.without_secret_refs()))
        .transpose()
        .map_err(|err| rusqlite::Error::ToSqlConversionFailure(Box::new(err)))?;
    let executable_path_str = thread
        .provider
        .executable_path
        .as_deref()
        .map(|path| {
            path.to_str()
                .ok_or(RuntimeError::Core(RuntimeCoreError::InvalidPath))
        })
        .transpose()?;
    let native_session_id = thread
        .native_session_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());

    tx.prepare_cached(
        "INSERT INTO threads (
             id, workspace_id, execution_root_path, worktree_path, worktree_identity_key,
             worktree_branch, provider_id, instance_id, executable_path, server_url,
             instance_display_name, instance_accent_color, instance_config_json,
             native_session_id, forked_from_thread_id, forked_from_turn_id,
             forked_from_turn_ordinal, import_source_provider_id, is_import_history_truncated,
             imported_at, context_used_tokens, context_max_tokens, is_context_usage_pending,
             permission_mode, model_id, reasoning_effort, title, is_title_locked,
             created_at, updated_at
         )
         VALUES (?, ?, ?, NULL, NULL, NULL, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, ?, ?, ?, NULL, NULL, 0, ?, ?, ?, ?, ?, ?, ?)",
    )?
    .execute(params![
            thread.id,
            resolved_workspace_id,
            resolved_workspace_str,
            thread.provider.provider,
            thread.instance_id,
            executable_path_str,
            thread.provider.server_url,
            thread.instance_display_name,
            thread.instance_accent_color.map(ProviderAccentColor::as_str),
            sanitized_snapshot,
            native_session_id,
            thread
                .import_source_provider_id
                .as_deref()
                .unwrap_or(&thread.provider.provider),
            history_truncated as i64,
            now_ms,
            thread.permission_mode.as_str(),
            thread.model_id,
            thread.reasoning_effort,
            normalized_title,
            thread.is_title_locked as i64,
            thread.created_at,
            thread.updated_at,
        ],
    )?;
    Ok(())
}

/// Inserts read-only `TurnKind::Imported` turns, compact `TurnItem`s, and FTS5 docs for an imported thread.
fn insert_imported_turns_in_tx(
    tx: &Transaction<'_>,
    thread: &Thread,
    kept_turns: &[ImportedTurnRecord],
    now_ms: i64,
) -> Result<(), RuntimeError> {
    for (idx, imported) in kept_turns.iter().enumerate() {
        let turn_id = Uuid::new_v4();
        let ordinal = (idx + 1) as i64;
        let started_at = imported.started_at.unwrap_or(now_ms);
        let completed_at = imported.completed_at.unwrap_or(started_at);

        tx.prepare_cached(
            "INSERT INTO turns (
                 id, thread_id, ordinal, kind, provider_id, instance_id,
                 permission_mode, prompt, attachments_json, references_json, skills_json,
                 status, failure_json, started_at, completed_at
             )
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, '[]', '[]', '[]', ?, NULL, ?, ?)",
        )?
        .execute(params![
            turn_id,
            thread.id,
            ordinal,
            TurnKind::Imported.as_str(),
            thread.provider.provider,
            thread.instance_id,
            thread.permission_mode.as_str(),
            imported.prompt,
            TurnStatus::Completed.as_str(),
            started_at,
            completed_at,
        ])?;

        let items = build_imported_turn_items(turn_id, imported, started_at, completed_at);
        for (item_ordinal, item) in items.iter().enumerate() {
            let payload_json = serde_json::to_string(item)
                .map_err(|err| rusqlite::Error::ToSqlConversionFailure(Box::new(err)))?;
            tx.prepare_cached(
                "INSERT INTO turn_items (
                     turn_id, id, ordinal, kind, status, payload_json, created_at, completed_at
                 )
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
            )?
            .execute(params![
                turn_id,
                item.id(),
                item_ordinal as i64,
                item.kind_str(),
                item.status_str(),
                payload_json,
                item.created_at(),
                item.completed_at(),
            ])?;
        }

        upsert_turn_doc_index(tx, thread.id, turn_id, DOC_KIND_PROMPT, &imported.prompt)?;
        let assistant_text = extract_assistant_text_for_turn(tx, turn_id)?;
        upsert_turn_doc_index(tx, thread.id, turn_id, DOC_KIND_ASSISTANT, &assistant_text)?;
    }
    Ok(())
}

impl Store {
    /// Atomically checks dual ownership and persists an imported external native session thread,
    /// its `Imported` binding, bounded read-only `TurnKind::Imported` history, and FTS5 entries.
    pub(crate) fn persist_imported_thread(
        &mut self,
        input: PersistImportedThreadInput,
        now_ms: i64,
    ) -> Result<PersistImportedThreadOutcome, RuntimeError> {
        let tx = self.write_tx()?;
        let thread = &input.thread;
        let native_session_id = thread
            .native_session_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| {
                RuntimeError::SessionOps(SessionOpsError::NativeSessionImportFailed(
                    "导入线程缺少有效的原生会话标识".into(),
                ))
            })?;

        // Dual deduplication inside the write transaction closes any TOCTOU window across active
        // and historical bindings (including threads that previously switched providers).
        if let Some(owner) = find_owner_in_tx(&tx, &thread.instance_id, native_session_id)? {
            return Ok(PersistImportedThreadOutcome::AlreadyImported {
                existing_thread_id: owner.thread_id,
            });
        }

        let (resolved_workspace_id, resolved_workspace_str) = resolve_import_workspace_in_tx(
            &tx,
            thread,
            input.canonical_workspace.as_ref(),
            now_ms,
        )?;
        let (kept_turns, locally_truncated) =
            truncate_imported_turns(input.imported_turns, input.max_turns, input.max_bytes);
        let history_truncated = input.adapter_truncated || locally_truncated;
        let imported_turn_count = kept_turns.len() as u32;
        let normalized_title = normalize_stored_title(thread.title.as_deref()).or_else(|| {
            kept_turns
                .first()
                .map(|turn| derive_auto_title(&turn.prompt))
                .filter(|title| !title.is_empty())
        });

        insert_imported_thread_row(
            &tx,
            thread,
            resolved_workspace_id,
            &resolved_workspace_str,
            normalized_title.as_deref(),
            history_truncated,
            now_ms,
        )?;

        insert_imported_turns_in_tx(&tx, thread, &kept_turns, now_ms)?;
        let max_ord = super::max_non_compaction_ordinal_in_tx(&tx, thread.id)?;
        super::upsert_thread_session_cursor_in_tx(
            &tx,
            &super::UpsertThreadSessionCursorInput {
                thread_id: thread.id,
                active_instance_id: &thread.instance_id,
                instance_id: &thread.instance_id,
                provider_id: &thread.provider.provider,
                continuation_identity: input.continuation_identity.as_deref(),
                native_session_id,
                last_seen_turn_ordinal: max_ord,
                updated_at: now_ms,
            },
        )?;
        upsert_title_index(&tx, thread.id, normalized_title.as_deref())?;
        let hydrated = tx.query_row(
            &format!("{THREAD_SELECT} WHERE t.id = ?"),
            [thread.id],
            read_thread,
        )?;
        tx.commit()?;

        Ok(PersistImportedThreadOutcome::Imported {
            thread: Box::new(hydrated),
            imported_turn_count,
            history_truncated,
        })
    }
}
