//! Thread creation, listing, full-text search, sequenced snapshots, history pagination,
//! on-demand turn item detail retrieval, thread export, and live event subscriptions.

use pamu_provider_api::WorkspaceBinding;
use tokio::sync::broadcast;
use uuid::Uuid;

use crate::{
    RuntimeError,
    export::{
        ExportedThreadContent, ThreadExportFormat, format_thread_json, format_thread_markdown,
        sanitize_export_file_name,
    },
    model::{
        CreateThread, HistoryPageDirection, Thread, ThreadHistoryPage, ThreadSnapshot,
        TurnItemDetail,
    },
    storage::{ThreadSearchQuery, ThreadSearchResponse},
    support::now_epoch_millis,
    turn::live::LiveTurnState,
    workspace::{
        GitHeadState, canonicalize_local_workspace, is_managed_worktree_layout,
        read_git_head_state, verify_linked_git_worktree,
    },
};

use super::super::{
    AgentRuntime, SUBSCRIPTION_BUFFER_CAPACITY, ThreadSubscription,
    resolver::ResolvedThreadInstance,
};

impl AgentRuntime {
    /// Creates and persists a new thread bound to a workspace and provider instance.
    pub async fn create_thread(&self, input: CreateThread) -> Result<Thread, RuntimeError> {
        let requested_instance_id = input
            .instance_id
            .as_deref()
            .map(str::trim)
            .filter(|id| !id.is_empty())
            .map(str::to_string)
            .or_else(|| {
                input
                    .provider
                    .instance_id
                    .as_deref()
                    .map(str::trim)
                    .filter(|id| !id.is_empty())
                    .map(str::to_string)
            });

        let ResolvedThreadInstance {
            sanitized_settings: raw_provider,
            instance_id,
            display_name: instance_display_name,
            accent_color: instance_accent_color,
        } = self
            .inner
            .instance_resolver
            .resolve_for_create_thread(input.provider, requested_instance_id)?;

        // Connection rules belong to each adapter: settings normalization failures surface as an invalid server URL, and the workspace follows local or remote semantics.
        let adapter = self.provider(&raw_provider.provider)?;
        let mut provider = adapter
            .normalize_settings(raw_provider)
            .map_err(|_| RuntimeError::Core(crate::error::RuntimeCoreError::InvalidServerUrl))?;
        let (canonical_workspace, workspace, worktree_path, worktree_branch, _removal_guard) =
            match adapter.workspace_binding(&provider) {
                WorkspaceBinding::Remote => {
                    if input.worktree_path.is_some() {
                        return Err(RuntimeError::Core(
                            crate::error::RuntimeCoreError::InvalidExecutionRoot,
                        ));
                    }
                    if input.workspace.as_os_str().is_empty() {
                        return Err(RuntimeError::Core(
                            crate::error::RuntimeCoreError::WorkspaceNotFound,
                        ));
                    }
                    (None, input.workspace, None, None, None)
                }
                WorkspaceBinding::Local => {
                    let canonical = canonicalize_local_workspace(&input.workspace)?;
                    if let Some(raw_worktree) = input.worktree_path {
                        let managed_roots = self.managed_worktree_roots();
                        let verified = verify_linked_git_worktree(&canonical.path, &raw_worktree)
                            .ok_or(RuntimeError::Core(
                            crate::error::RuntimeCoreError::InvalidExecutionRoot,
                        ))?;
                        if !is_managed_worktree_layout(&verified.worktree_toplevel, &managed_roots)
                        {
                            return Err(RuntimeError::Core(
                                crate::error::RuntimeCoreError::InvalidExecutionRoot,
                            ));
                        }
                        let removal_guard = self
                            .worktree_removal_gate()
                            .enter_operation(&verified.worktree_toplevel)?;
                        let resolved_branch = input
                            .worktree_branch
                            .as_deref()
                            .map(str::trim)
                            .filter(|v| !v.is_empty())
                            .map(str::to_string)
                            .or_else(|| match read_git_head_state(&verified.git_dir) {
                                GitHeadState::Branch(branch) => Some(branch),
                                GitHeadState::Detached { short_oid } => Some(short_oid),
                                GitHeadState::Unknown => None,
                            });
                        (
                            Some(canonical),
                            verified.execution_path,
                            Some(verified.worktree_toplevel),
                            resolved_branch,
                            Some(removal_guard),
                        )
                    } else {
                        let path = canonical.path.clone();
                        (Some(canonical), path, None, None, None)
                    }
                }
            };
        if let Some(path) = provider.executable_path.as_mut() {
            if path.as_os_str().is_empty() {
                provider.executable_path = None;
            } else if !path.is_absolute() {
                *path = std::path::absolute(&*path)?;
            }
        }
        let now_ms = now_epoch_millis();
        let mut thread = Thread {
            id: Uuid::new_v4(),
            workspace_id: None,
            workspace,
            worktree_path,
            worktree_branch,
            execution_root_available: true,
            provider,
            instance_id,
            instance_display_name,
            instance_accent_color,
            instance_deleted: false,
            title: None,
            title_locked: false,
            native_session: None,
            active_binding_id: None,
            binding_count: 0,
            forked_from_thread_id: None,
            forked_from_turn_id: None,
            forked_from_turn_ordinal: None,
            imported_from_native: false,
            import_source_provider: None,
            import_history_truncated: false,
            imported_at: None,
            context_usage: None,
            context_usage_pending: false,
            permission_mode: input.permission_mode.unwrap_or_default(),
            model_id: input
                .model_id
                .as_deref()
                .map(str::trim)
                .filter(|v| !v.is_empty())
                .map(str::to_string),
            reasoning_effort: input
                .reasoning_effort
                .as_deref()
                .map(str::trim)
                .filter(|v| !v.is_empty())
                .map(str::to_string),
            pinned_at: None,
            archived_at: None,
            created_at: now_ms,
            updated_at: now_ms,
        };
        let mut state = self.inner.state.lock().await;
        state.ensure_not_shutting_down()?;
        state.ensure_writable_quota()?;
        state.store.insert_thread_with_workspace(
            canonical_workspace.as_ref(),
            &mut thread,
            now_ms,
        )?;
        state.publish_quota_if_changed();
        Ok(thread)
    }

    /// Lists all persisted threads ordered by most recently updated first.
    pub async fn threads(&self) -> Result<Vec<Thread>, RuntimeError> {
        let mut threads = self.inner.state.lock().await.store.list_threads()?;
        for thread in &mut threads {
            self.annotate_thread_instance_status(thread);
        }
        Ok(threads)
    }

    /// Searches active (non-archived) threads across titles, user prompts, and assistant responses.
    /// Uses FTS5 trigram for >= 3-char queries and bounded newest-doc scanning for 1-2-char queries.
    pub async fn search_threads(
        &self,
        query: ThreadSearchQuery,
    ) -> Result<ThreadSearchResponse, RuntimeError> {
        let state = self.inner.state.lock().await;
        state.store.search_threads_with_policy(&query, state.search)
    }

    /// Returns a sequenced snapshot merging SQLite history with any live in-memory active turn state.
    pub async fn snapshot(&self, thread_id: Uuid) -> Result<ThreadSnapshot, RuntimeError> {
        let (mut snapshot, interrupted_ref_probe) = {
            let mut state = self.inner.state.lock().await;
            state.ensure_thread_visible(thread_id)?;
            let snapshot = state.snapshot(thread_id)?;
            let probe = if snapshot.interrupted_restore.is_some() {
                state
                    .store
                    .latest_interrupted_restore_for_thread(thread_id)?
                    .map(|tx| (std::path::PathBuf::from(tx.repo_root), tx.pre_restore_ref))
            } else {
                None
            };
            (snapshot, probe)
        };
        if let Some((repo_root, pre_restore_ref)) = interrupted_ref_probe
            && let Some(hook) = self.checkpoint_lifecycle_hook()
            && let Some(interrupted) = snapshot.interrupted_restore.as_mut()
        {
            interrupted.pre_restore_ref_available = hook
                .is_pre_restore_ref_available(repo_root, pre_restore_ref)
                .await;
        }
        self.annotate_thread_instance_status(&mut snapshot.thread);
        Ok(snapshot)
    }

    /// Loads one bounded historical turn page strictly older or newer than `cursor`.
    pub async fn get_thread_history_page(
        &self,
        thread_id: Uuid,
        cursor: String,
        direction: HistoryPageDirection,
    ) -> Result<ThreadHistoryPage, RuntimeError> {
        let mut state = self.inner.state.lock().await;
        state.ensure_thread_visible(thread_id)?;
        state.flush_pending_deltas(thread_id)?;
        let seq = state.current_seq(thread_id)?;
        let live_turn = state
            .live_turns
            .get(&thread_id)
            .map(LiveTurnState::to_snapshot_turn);
        let policy = state.history_page;
        state.store.history_page(
            thread_id,
            &cursor,
            direction,
            seq,
            live_turn.as_ref(),
            policy,
        )
    }

    /// Loads a bounded contiguous history window anchored on `turn_id` for cross-page search jumps.
    pub async fn get_thread_history_around_turn(
        &self,
        thread_id: Uuid,
        turn_id: Uuid,
    ) -> Result<ThreadHistoryPage, RuntimeError> {
        let mut state = self.inner.state.lock().await;
        state.ensure_thread_visible(thread_id)?;
        state.flush_pending_deltas(thread_id)?;
        let seq = state.current_seq(thread_id)?;
        let live_turn = state
            .live_turns
            .get(&thread_id)
            .map(LiveTurnState::to_snapshot_turn);
        let policy = state.history_page;
        state
            .store
            .history_around_turn(thread_id, turn_id, seq, live_turn.as_ref(), policy)
    }

    /// Loads the full retained payload (up to 64 KiB / 32 KiB) of one reasoning or tool item on demand.
    pub async fn get_turn_item_detail(
        &self,
        thread_id: Uuid,
        turn_id: Uuid,
        item_id: &str,
    ) -> Result<TurnItemDetail, RuntimeError> {
        let state = self.inner.state.lock().await;
        let _ = state.store.thread(thread_id)?;
        if let Some(live) = state.live_turns.get(&thread_id)
            && live.turn_id() == turn_id
            && let Some(detail) = live.get_item_detail(item_id)
        {
            return Ok(detail);
        }
        state
            .store
            .get_turn_item_detail(thread_id, turn_id, item_id)?
            .ok_or(RuntimeError::Core(
                crate::error::RuntimeCoreError::TurnItemNotFound,
            ))
    }

    /// Exports one thread's complete chronological history (active or archived) as Markdown or JSON.
    /// Always permitted while storage quota is exceeded so users can back up data before deleting.
    pub async fn export_thread_content(
        &self,
        thread_id: Uuid,
        format: ThreadExportFormat,
    ) -> Result<ExportedThreadContent, RuntimeError> {
        let mut state = self.inner.state.lock().await;
        state.ensure_thread_visible(thread_id)?;
        state.flush_pending_deltas(thread_id)?;
        let mut record = state.store.load_full_thread_for_export(thread_id)?;
        if let Some(live) = state.live_turns.get(&thread_id) {
            // Use unprojected `to_full_turn` so completed tool calls/reasoning in a live turn are not capped to 4 KiB previews.
            let live_turn = live.to_full_turn();
            if let Some(slot) = record.turns.iter_mut().find(|turn| turn.id == live_turn.id) {
                *slot = live_turn;
            } else {
                record.turns.push(live_turn);
            }
            if let Some(plan) = live.latest_plan() {
                record.plan = Some(plan.clone());
            }
        }
        drop(state);

        let exported_at = now_epoch_millis();
        let content = match format {
            ThreadExportFormat::Markdown => format_thread_markdown(&record, exported_at),
            ThreadExportFormat::Json => format_thread_json(&record, exported_at)?,
        };
        let suggested_file_name =
            sanitize_export_file_name(record.thread.title.as_deref(), thread_id, format);

        Ok(ExportedThreadContent {
            thread_id,
            format,
            suggested_file_name,
            content,
            turn_count: record.turns.len() as u64,
        })
    }

    /// Subscribes to live sequenced thread events starting immediately after the returned snapshot.
    pub async fn subscribe(&self, thread_id: Uuid) -> Result<ThreadSubscription, RuntimeError> {
        let (mut snapshot, events, interrupted_ref_probe) = {
            let mut state = self.inner.state.lock().await;
            state.ensure_thread_visible(thread_id)?;
            let snapshot = state.snapshot(thread_id)?;
            let probe = if snapshot.interrupted_restore.is_some() {
                state
                    .store
                    .latest_interrupted_restore_for_thread(thread_id)?
                    .map(|tx| (std::path::PathBuf::from(tx.repo_root), tx.pre_restore_ref))
            } else {
                None
            };
            let events = state
                .subscriptions
                .entry(thread_id)
                .or_insert_with(|| broadcast::channel(SUBSCRIPTION_BUFFER_CAPACITY).0)
                .subscribe();
            (snapshot, events, probe)
        };
        if let Some((repo_root, pre_restore_ref)) = interrupted_ref_probe
            && let Some(hook) = self.checkpoint_lifecycle_hook()
            && let Some(interrupted) = snapshot.interrupted_restore.as_mut()
        {
            interrupted.pre_restore_ref_available = hook
                .is_pre_restore_ref_available(repo_root, pre_restore_ref)
                .await;
        }
        self.annotate_thread_instance_status(&mut snapshot.thread);
        Ok(ThreadSubscription { snapshot, events })
    }
}
