//! Atomic SQLite persistence for forked child threads: inserts the child thread record,
//! copies read-only historical turns and items up to the fork boundary (stripping non-terminal
//! subagents, queue state, and checkpoints), appends the terminal `TurnItem::ForkNotice` item, and
//! updates the FTS5 search index inside a single transaction.

use std::path::Path;

use pamu_provider_api::{ProviderAccentColor, TurnStatus};
use rusqlite::params;
use uuid::Uuid;

use crate::{
    RuntimeError,
    error::{RuntimeCoreError, SessionOpsError},
    model::{Thread, Turn, TurnItem},
    session_ops::TurnKind,
    storage::{
        Store, THREAD_SELECT, read_thread,
        search::{
            DOC_KIND_ASSISTANT, DOC_KIND_PROMPT, extract_assistant_text_for_turn,
            upsert_title_index, upsert_turn_doc_index,
        },
        threads::{
            compute_worktree_identity_key, derive_auto_title, normalize_stored_title,
            trim_non_empty,
        },
    },
};

use super::find_owner_in_tx;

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
        TurnItem::SubagentSummary { status, .. } => status.is_terminal(),
        _ => true,
    }
}

/// Inserts the forked child thread row into `threads` inside an open SQLite transaction.
fn insert_forked_thread_row(
    tx: &rusqlite::Transaction<'_>,
    child: &Thread,
    resolved_title: Option<&str>,
    now_ms: i64,
) -> Result<(), RuntimeError> {
    let sanitized_snapshot = child
        .provider
        .provider_config
        .as_ref()
        .map(|cfg| serde_json::to_string(&cfg.without_secret_refs()))
        .transpose()
        .map_err(|err| rusqlite::Error::ToSqlConversionFailure(Box::new(err)))?;
    let worktree_path_str = trim_non_empty(
        child
            .worktree_path
            .as_deref()
            .map(|path| {
                path.to_str()
                    .ok_or(RuntimeError::Core(RuntimeCoreError::InvalidPath))
            })
            .transpose()?,
    );
    let worktree_identity_key = compute_worktree_identity_key(worktree_path_str.map(Path::new));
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
    let native_session_id = trim_non_empty(child.native_session_id.as_deref());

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
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 0, NULL, NULL, NULL, 0, ?, ?, ?, ?, ?, ?, ?)",
    )?
    .execute(params![
            child.id,
            child.workspace_id,
            workspace_str,
            worktree_path_str,
            worktree_identity_key,
            child.worktree_branch,
            child.provider.provider,
            child.instance_id,
            executable_path_str,
            child.provider.server_url,
            child.instance_display_name,
            child.instance_accent_color.map(ProviderAccentColor::as_str),
            sanitized_snapshot,
            native_session_id,
            child.forked_from_thread_id,
            child.forked_from_turn_id,
            child.forked_from_turn_ordinal.map(i64::from),
            child.permission_mode.as_str(),
            child.model_id,
            child.reasoning_effort,
            resolved_title,
            child.is_title_locked as i64,
            now_ms,
            now_ms,
        ],
    )?;
    Ok(())
}

/// Builds sanitized read-only turn copies for the forked child thread and appends `fork_notice`.
fn prepare_forked_turn_copies(
    child: &Thread,
    copied_turns: Vec<Turn>,
    fork_notice: TurnItem,
    now_ms: i64,
) -> Vec<Turn> {
    let mut turns_to_insert: Vec<Turn> = copied_turns
        .into_iter()
        .enumerate()
        .map(|(idx, mut turn)| {
            turn.id = Uuid::new_v4();
            turn.ordinal = if turn.ordinal > 0 {
                turn.ordinal
            } else {
                (idx + 1) as u32
            };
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
            model_id: child.model_id.clone(),
            prompt: String::new(),
            response: String::new(),
            status: TurnStatus::Completed,
            permission_mode: child.permission_mode,
            attachments: Vec::new(),
            references: Vec::new(),
            skills: Vec::new(),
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
        let attachments_json = serde_json::to_string(&turn.attachments)
            .map_err(|err| rusqlite::Error::ToSqlConversionFailure(Box::new(err)))?;
        let references_json = serde_json::to_string(&turn.references)
            .map_err(|err| rusqlite::Error::ToSqlConversionFailure(Box::new(err)))?;
        let skills_json = crate::storage::turns::serialize_persisted_skills(&turn.skills)?;
        let failure_json = match turn.failure.as_ref() {
            Some(detail) => Some(
                serde_json::to_string(detail)
                    .map_err(|err| rusqlite::Error::ToSqlConversionFailure(Box::new(err)))?,
            ),
            None if turn.status == TurnStatus::Interrupted => turn
                .error
                .as_deref()
                .filter(|reason| !reason.trim().is_empty())
                .map(crate::storage::schema::interrupted_failure_detail_json)
                .transpose()?,
            None => None,
        };

        tx.prepare_cached(
            "INSERT INTO turns (
                 id, thread_id, ordinal, kind, provider_id, instance_id, model_id,
                 permission_mode, prompt, attachments_json, references_json, skills_json, status,
                 failure_json, started_at, completed_at
             )
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        )?
        .execute(params![
            turn.id,
            child.id,
            i64::from(turn.ordinal),
            turn.kind.as_str(),
            turn.provider.as_deref().unwrap_or(&child.provider.provider),
            turn.instance_id.as_deref().unwrap_or(&child.instance_id),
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
            failure_json,
            turn.started_at,
            turn.completed_at,
        ])?;

        for (item_ordinal, item) in turn.items.iter().enumerate() {
            let payload_json = serde_json::to_string(item)
                .map_err(|err| rusqlite::Error::ToSqlConversionFailure(Box::new(err)))?;
            tx.prepare_cached(
                "INSERT INTO turn_items (
                     turn_id, id, ordinal, kind, status, payload_json, created_at, completed_at
                 )
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
            )?
            .execute(params![
                turn.id,
                item.id(),
                item_ordinal as i64,
                item.kind_str(),
                item.status_str(),
                payload_json,
                item.created_at(),
                item.completed_at(),
            ])?;
        }

        upsert_turn_doc_index(tx, child.id, turn.id, DOC_KIND_PROMPT, &turn.prompt)?;
        let assistant_text = extract_assistant_text_for_turn(tx, turn.id)?;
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
        let tx = self.write_tx()?;
        let child = &input.child_thread;
        let native_session_id =
            trim_non_empty(child.native_session_id.as_deref()).ok_or_else(|| {
                RuntimeError::SessionOps(SessionOpsError::ForkFailed(
                    "分叉子线程缺少新的原生会话标识".into(),
                ))
            })?;
        if let Some(owner) = find_owner_in_tx(&tx, &child.instance_id, native_session_id)?
            && owner.thread_id != child.id
        {
            return Err(RuntimeError::SessionOps(
                SessionOpsError::NativeSessionAlreadyBound {
                    thread_id: owner.thread_id,
                },
            ));
        }

        let turns_to_insert =
            prepare_forked_turn_copies(child, input.copied_turns, input.fork_notice, now_ms);
        let resolved_title = normalize_stored_title(child.title.as_deref()).or_else(|| {
            turns_to_insert
                .iter()
                .map(|turn| derive_auto_title(&turn.prompt))
                .find(|title| !title.is_empty())
        });
        insert_forked_thread_row(&tx, child, resolved_title.as_deref(), now_ms)?;
        insert_forked_turns_in_tx(&tx, child, &turns_to_insert)?;
        let max_ord = super::max_non_compaction_ordinal_in_tx(&tx, child.id)?;
        super::upsert_thread_session_cursor_in_tx(
            &tx,
            &super::UpsertThreadSessionCursorInput {
                thread_id: child.id,
                active_instance_id: &child.instance_id,
                instance_id: &child.instance_id,
                provider_id: &child.provider.provider,
                continuation_identity: input.continuation_identity.as_deref(),
                native_session_id,
                last_seen_turn_ordinal: max_ord,
                updated_at: now_ms,
            },
        )?;
        upsert_title_index(&tx, child.id, resolved_title.as_deref())?;
        let hydrated = tx.query_row(
            &format!("{THREAD_SELECT} WHERE t.id = ?"),
            [child.id],
            read_thread,
        )?;
        tx.commit()?;
        Ok(hydrated)
    }

    /// Atomically persists a zero-turn child thread created by rewinding to turn 1, with
    /// `native_session_id` unset and lineage (`forked_from_thread_id`) pointing to the source thread.
    pub(crate) fn persist_empty_rewound_thread(
        &mut self,
        child: &Thread,
        now_ms: i64,
    ) -> Result<Thread, RuntimeError> {
        let tx = self.write_tx()?;
        let resolved_title = normalize_stored_title(child.title.as_deref());
        insert_forked_thread_row(&tx, child, resolved_title.as_deref(), now_ms)?;
        upsert_title_index(&tx, child.id, resolved_title.as_deref())?;
        let hydrated = tx.query_row(
            &format!("{THREAD_SELECT} WHERE t.id = ?"),
            [child.id],
            read_thread,
        )?;
        tx.commit()?;
        Ok(hydrated)
    }
}
