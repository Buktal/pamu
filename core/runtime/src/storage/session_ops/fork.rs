//! Atomic SQLite persistence for forked child threads: inserts the child thread record,
//! registers its new `Forked` session binding in `thread_session_bindings`, copies read-only
//! historical turns and items up to the fork boundary (stripping non-terminal subagents,
//! queue state, and checkpoints), appends the terminal `TurnItem::ForkNotice` item, and
//! updates the FTS5 search index inside a single transaction.

use pamu_provider_api::SubagentStatus;
use rusqlite::params;
use uuid::Uuid;

use crate::{
    RuntimeError,
    error::RuntimeCoreError,
    model::{ProviderAccentColor, Thread, Turn, TurnItem, TurnStatus},
    session_ops::{SessionBindingOrigin, TurnKind},
    storage::{
        Store,
        search_index::{
            DOC_KIND_ASSISTANT, DOC_KIND_PROMPT, extract_assistant_text_for_turn,
            upsert_title_index, upsert_turn_doc_index,
        },
        thread_records::{THREAD_SELECT, read_thread},
    },
};

use super::{UpsertSessionBindingInput, activate_binding_in_tx};

/// Parameters for atomically persisting a newly forked child thread and its read-only history.
pub(crate) struct PersistForkedThreadInput {
    pub child_thread: Thread,
    pub continuation_identity: Option<String>,
    pub copied_turns: Vec<Turn>,
    pub fork_notice: TurnItem,
}

/// Returns whether a historical `TurnItem` is safe to retain in a forked child thread.
/// Strips non-terminal active subagent runtime state while preserving completed/terminal items.
fn is_fork_copyable_item(item: &TurnItem) -> bool {
    match item {
        TurnItem::SubagentSummary { status, .. } => matches!(
            status,
            SubagentStatus::Completed | SubagentStatus::Failed | SubagentStatus::Cancelled
        ),
        _ => true,
    }
}

/// Inserts the forked child thread row into `threads` inside an open SQLite transaction.
fn insert_forked_thread_row(
    tx: &rusqlite::Transaction<'_>,
    child: &Thread,
    now_ms: i64,
) -> Result<(), RuntimeError> {
    let sanitized_snapshot = child
        .provider
        .driver_config
        .as_ref()
        .map(|cfg| serde_json::to_string(&cfg.without_secret_refs()))
        .transpose()
        .map_err(|err| rusqlite::Error::ToSqlConversionFailure(Box::new(err)))?;
    let worktree_path_str = child
        .worktree_path
        .as_deref()
        .map(|path| {
            path.to_str()
                .ok_or(RuntimeError::Core(RuntimeCoreError::InvalidPath))
        })
        .transpose()?;
    let workspace_str = child
        .workspace
        .to_str()
        .ok_or(RuntimeError::Core(RuntimeCoreError::InvalidPath))?;
    let executable_path_str = child
        .provider
        .executable_path
        .as_deref()
        .map(|path| {
            path.to_str()
                .ok_or(RuntimeError::Core(RuntimeCoreError::InvalidPath))
        })
        .transpose()?;

    tx.execute(
        "INSERT INTO threads (
             id, workspace_id, workspace, worktree_path, worktree_branch,
             provider, executable_path, server_url, instance_id, instance_display_name,
             instance_accent_color, instance_config_snapshot, title, title_locked,
             native_session, active_binding_id, forked_from_thread_id, forked_from_turn_id,
             forked_from_turn_ordinal, imported_from_native, import_source_provider, imported_at,
             context_usage_json, context_usage_pending, permission_mode, model_id,
             reasoning_effort, created_at, updated_at
         )
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?, 0, NULL, NULL, NULL, 0, ?, ?, ?, ?, ?)",
        params![
            child.id,
            child.workspace_id,
            workspace_str,
            worktree_path_str,
            child.worktree_branch,
            child.provider.provider,
            executable_path_str,
            child.provider.server_url,
            child.instance_id,
            child.instance_display_name,
            child.instance_accent_color.map(ProviderAccentColor::as_str),
            sanitized_snapshot,
            child.title,
            child.title_locked as i64,
            child.forked_from_thread_id,
            child.forked_from_turn_id,
            child.forked_from_turn_ordinal.map(i64::from),
            child.permission_mode.as_str(),
            child.model_id,
            child.reasoning_effort,
            now_ms,
            now_ms,
        ],
    )?;
    Ok(())
}

/// Builds sanitized read-only turn copies for the forked child thread and appends `fork_notice`.
fn prepare_forked_turn_copies(
    child: &Thread,
    new_binding_id: Uuid,
    copied_turns: Vec<Turn>,
    fork_notice: TurnItem,
    now_ms: i64,
) -> Vec<Turn> {
    let mut turns_to_insert: Vec<Turn> = copied_turns
        .into_iter()
        .enumerate()
        .map(|(idx, mut turn)| {
            let belongs_to_child_instance =
                turn.instance_id.as_deref().unwrap_or(&child.instance_id) == child.instance_id;
            turn.id = Uuid::new_v4();
            turn.ordinal = if turn.ordinal > 0 {
                turn.ordinal
            } else {
                (idx + 1) as u32
            };
            turn.binding_id = belongs_to_child_instance.then_some(new_binding_id);
            turn.queue = None;
            turn.checkpoint = None;
            turn.items.retain(is_fork_copyable_item);
            turn
        })
        .collect();

    if let Some(last_turn) = turns_to_insert.last_mut() {
        last_turn.items.push(fork_notice);
    } else {
        turns_to_insert.push(Turn {
            id: Uuid::new_v4(),
            kind: TurnKind::Standard,
            ordinal: 1,
            instance_id: Some(child.instance_id.clone()),
            provider: Some(child.provider.provider.clone()),
            binding_id: Some(new_binding_id),
            model_id: child.model_id.clone(),
            prompt: String::new(),
            response: String::new(),
            status: TurnStatus::Completed,
            permission_mode: child.permission_mode,
            attachments: Vec::new(),
            references: Vec::new(),
            queue: None,
            error: None,
            items: vec![fork_notice],
            failure: None,
            checkpoint: None,
            started_at: now_ms,
            completed_at: Some(now_ms),
        });
    }
    turns_to_insert
}

/// Persists sanitized forked turns, their items, and their FTS5 prompt/assistant search docs.
fn insert_forked_turns_in_tx(
    tx: &rusqlite::Transaction<'_>,
    child: &Thread,
    turns: &[Turn],
) -> Result<(), RuntimeError> {
    for turn in turns {
        let attachments_json = (!turn.attachments.is_empty())
            .then(|| serde_json::to_string(&turn.attachments))
            .transpose()
            .map_err(|err| rusqlite::Error::ToSqlConversionFailure(Box::new(err)))?;
        let references_json = (!turn.references.is_empty())
            .then(|| serde_json::to_string(&turn.references))
            .transpose()
            .map_err(|err| rusqlite::Error::ToSqlConversionFailure(Box::new(err)))?;
        let failure_json = turn
            .failure
            .as_ref()
            .map(serde_json::to_string)
            .transpose()
            .map_err(|err| rusqlite::Error::ToSqlConversionFailure(Box::new(err)))?;

        tx.execute(
            "INSERT INTO turns (
                 thread_id, id, kind, ordinal, instance_id, provider, binding_id,
                 prompt, response, status, permission_mode, attachments_json, references_json,
                 error, failure_json, started_at, completed_at
             )
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            params![
                child.id,
                turn.id,
                turn.kind.as_str(),
                i64::from(turn.ordinal),
                turn.instance_id.as_deref().unwrap_or(&child.instance_id),
                turn.provider.as_deref().unwrap_or(&child.provider.provider),
                turn.binding_id,
                turn.prompt,
                turn.response,
                turn.status.as_str(),
                turn.permission_mode.as_str(),
                attachments_json,
                references_json,
                turn.error,
                failure_json,
                turn.started_at,
                turn.completed_at,
            ],
        )?;

        for (item_ordinal, item) in turn.items.iter().enumerate() {
            let payload_json = serde_json::to_string(item)
                .map_err(|err| rusqlite::Error::ToSqlConversionFailure(Box::new(err)))?;
            tx.execute(
                "INSERT INTO turn_items (
                     thread_id, turn_id, item_id, ordinal, kind, status,
                     payload_json, created_at, completed_at
                 )
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
                params![
                    child.id,
                    turn.id,
                    item.id(),
                    item_ordinal as i64,
                    item.kind_str(),
                    item.status_str(),
                    payload_json,
                    item.created_at(),
                    item.completed_at(),
                ],
            )?;
        }

        upsert_turn_doc_index(tx, child.id, turn.id, DOC_KIND_PROMPT, &turn.prompt)?;
        let assistant_text =
            extract_assistant_text_for_turn(tx, child.id, turn.id, &turn.response)?;
        upsert_turn_doc_index(tx, child.id, turn.id, DOC_KIND_ASSISTANT, &assistant_text)?;
    }
    Ok(())
}

impl Store {
    /// Atomically persists a forked child thread, its new active `Forked` session binding,
    /// its sanitized read-only copied turns/items, and its trailing `TurnItem::ForkNotice`.
    pub(crate) fn persist_forked_thread(
        &mut self,
        input: PersistForkedThreadInput,
        now_ms: i64,
    ) -> Result<Thread, RuntimeError> {
        let tx = self.connection.transaction()?;
        let child = &input.child_thread;
        let native_session = child.native_session.as_deref().ok_or_else(|| {
            RuntimeError::SessionOps(crate::error::SessionOpsError::ForkFailed(
                "分叉子线程缺少新的原生会话标识".into(),
            ))
        })?;

        insert_forked_thread_row(&tx, child, now_ms)?;
        let max_copied_ordinal = input
            .copied_turns
            .iter()
            .map(|turn| turn.ordinal)
            .max()
            .unwrap_or(0);
        let new_binding = activate_binding_in_tx(
            &tx,
            &UpsertSessionBindingInput {
                thread_id: child.id,
                instance_id: &child.instance_id,
                provider: &child.provider.provider,
                continuation_identity: input.continuation_identity.as_deref(),
                native_session,
                origin: SessionBindingOrigin::Forked,
                last_seen_turn_ordinal: max_copied_ordinal,
                sync_thread_provider: true,
            },
            now_ms,
        )?;

        let turns_to_insert = prepare_forked_turn_copies(
            child,
            new_binding.id,
            input.copied_turns,
            input.fork_notice,
            now_ms,
        );
        insert_forked_turns_in_tx(&tx, child, &turns_to_insert)?;
        upsert_title_index(&tx, child.id, child.title.as_deref())?;
        let hydrated = tx.query_row(
            &format!("{THREAD_SELECT} WHERE t.id = ?"),
            [child.id],
            read_thread,
        )?;
        tx.commit()?;
        self.record_write_tx();
        Ok(hydrated)
    }
}
