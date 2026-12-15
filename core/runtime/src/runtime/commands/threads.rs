//! Thread creation, listing, full-text search, sequenced snapshots, history pagination,
//! on-demand turn item detail retrieval, thread export, and live event subscriptions.

use std::path::PathBuf;

use pamu_provider_api::{ProviderAdapter, ProviderSettings, WorkspaceBinding};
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
        CanonicalWorkspace, GitHeadState, canonicalize_local_workspace, is_managed_worktree_layout,
        read_git_head_state, verify_linked_git_worktree,
    },
    worktrees::RemovalOperationGuard,
};

use super::super::{
    AgentRuntime, SUBSCRIPTION_BUFFER_CAPACITY, ThreadSubscription,
    resolver::ResolvedThreadInstance,
};

/// Trims `value` and maps empty strings to `None`.
fn normalize_optional_non_empty(value: Option<&str>) -> Option<String> {
    value
        .map(str::trim)
        .filter(|trimmed| !trimmed.is_empty())
        .map(str::to_string)
}

/// Validated execution-root bindings and worktree removal guard for `create_thread`.
struct CreateThreadRootResolution {
    canonical_workspace: Option<CanonicalWorkspace>,
    workspace: PathBuf,
    worktree_path: Option<PathBuf>,
    worktree_branch: Option<String>,
    removal_guard: Option<RemovalOperationGuard>,
}

impl AgentRuntime {
    /// Resolves local or remote workspace bindings and managed worktree guards for `create_thread`.
    fn resolve_create_thread_execution_root(
        &self,
        adapter: &dyn ProviderAdapter,
        provider: &ProviderSettings,
        input: &CreateThread,
    ) -> Result<CreateThreadRootResolution, RuntimeError> {
        match adapter.workspace_binding(provider) {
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
                Ok(CreateThreadRootResolution {
                    canonical_workspace: None,
                    workspace: input.workspace.clone(),
                    worktree_path: None,
                    worktree_branch: None,
                    removal_guard: None,
                })
            }
            WorkspaceBinding::Local => {
                let canonical = canonicalize_local_workspace(&input.workspace)?;
                let Some(raw_worktree) = input.worktree_path.as_deref() else {
                    let path = canonical.path.clone();
                    return Ok(CreateThreadRootResolution {
                        canonical_workspace: Some(canonical),
                        workspace: path,
                        worktree_path: None,
                        worktree_branch: None,
                        removal_guard: None,
                    });
                };
                let managed_roots = self.managed_worktree_roots();
                let verified = verify_linked_git_worktree(&canonical.path, raw_worktree).ok_or(
                    RuntimeError::Core(crate::error::RuntimeCoreError::InvalidExecutionRoot),
                )?;
                if !is_managed_worktree_layout(&verified.worktree_toplevel, &managed_roots) {
                    return Err(RuntimeError::Core(
                        crate::error::RuntimeCoreError::InvalidExecutionRoot,
                    ));
                }
                let removal_guard = self
                    .worktree_removal_gate()
                    .enter_operation(&verified.worktree_toplevel)?;
                let worktree_branch =
                    normalize_optional_non_empty(input.worktree_branch.as_deref()).or_else(|| {
                        match read_git_head_state(&verified.git_dir) {
                            GitHeadState::Branch(branch) => Some(branch),
                            GitHeadState::Detached { short_oid } => Some(short_oid),
                            GitHeadState::Unknown => None,
                        }
                    });
                Ok(CreateThreadRootResolution {
                    canonical_workspace: Some(canonical),
                    workspace: verified.execution_path,
                    worktree_path: Some(verified.worktree_toplevel),
                    worktree_branch,
                    removal_guard: Some(removal_guard),
                })
            }
        }
    }

    /// Creates and persists a new thread bound to a workspace and provider instance.
    pub async fn create_thread(&self, input: CreateThread) -> Result<Thread, RuntimeError> {
        let requested_instance_id = normalize_optional_non_empty(input.instance_id.as_deref())
            .or_else(|| normalize_optional_non_empty(input.provider.instance_id.as_deref()));

        let ResolvedThreadInstance {
            sanitized_settings: raw_provider,
            instance_id,
            display_name: instance_display_name,
            accent_color: instance_accent_color,
        } = self
            .inner
            .instance_resolver
            .resolve_for_create_thread(input.provider.clone(), requested_instance_id)?;

        // Connection rules belong to each adapter: settings normalization failures surface as an invalid server URL, and the workspace follows local or remote semantics.
        let adapter = self.provider(&raw_provider.provider)?;
        let mut provider = adapter
            .normalize_settings(raw_provider)
            .map_err(|_| RuntimeError::Core(crate::error::RuntimeCoreError::InvalidServerUrl))?;
        let CreateThreadRootResolution {
            canonical_workspace,
            workspace,
            worktree_path,
            worktree_branch,
            removal_guard: _removal_guard,
        } = self.resolve_create_thread_execution_root(adapter.as_ref(), &provider, &input)?;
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
            model_id: normalize_optional_non_empty(input.model_id.as_deref()),
            reasoning_effort: normalize_optional_non_empty(input.reasoning_effort.as_deref()),
            pinned_at: None,
            archived_at: None,
            created_at: now_ms,
            updated_at: now_ms,
        };
        let state = self.inner.state.lock().await;
        state.ensure_not_shutting_down()?;
        state.store.with_writer_sync(|store| {
            store.insert_thread_with_workspace(canonical_workspace.as_ref(), &mut thread, now_ms)
        })?;
        Ok(thread)
    }

    /// Lists all persisted threads ordered by most recently updated first.
    pub async fn threads(&self) -> Result<Vec<Thread>, RuntimeError> {
        let mut threads = self.inner.store.read(|store| store.list_threads()).await?;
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
        let policy = self.inner.search;
        self.inner
            .store
            .read(move |store| store.search_threads_with_policy(&query, policy))
            .await
    }

    /// Returns a sequenced snapshot merging SQLite history with any live in-memory active turn state.
    pub async fn snapshot(&self, thread_id: Uuid) -> Result<ThreadSnapshot, RuntimeError> {
        let (requests, live_turn, mem_seq, live_plan, capabilities, notices) = {
            let mut state = self.inner.state.lock().await;
            state.ensure_thread_visible(thread_id)?;
            state.flush_pending_deltas(thread_id)?;
            let requests = state
                .connections
                .get(&thread_id)
                .map(|connection| connection.requests.clone())
                .unwrap_or_default();
            let live_turn = state
                .live_turns
                .get(&thread_id)
                .map(LiveTurnState::to_snapshot_turn);
            let mem_seq = Some(state.current_seq(thread_id)?);
            let live_plan = state
                .live_turns
                .get(&thread_id)
                .and_then(|live| live.latest_plan().cloned());
            let capabilities = state
                .connections
                .get(&thread_id)
                .and_then(|connection| connection.negotiated_capabilities);
            let notices = state
                .connections
                .get(&thread_id)
                .map(|connection| connection.notices.clone())
                .unwrap_or_default();
            (
                requests,
                live_turn,
                mem_seq,
                live_plan,
                capabilities,
                notices,
            )
        };
        let policy = self.inner.history_page;
        let mut snapshot = self
            .inner
            .store
            .read(move |store| {
                let live = live_turn
                    .as_ref()
                    .map(|turn| crate::storage::LiveTurnOverlay { turn, mem_seq });
                store.snapshot_page(thread_id, requests, live, policy)
            })
            .await?;
        let db_seq = snapshot.seq;
        if let Some(seq) = mem_seq {
            snapshot.seq = snapshot.seq.max(seq);
        }
        if mem_seq.is_none_or(|seq| db_seq <= seq)
            && let Some(plan) = live_plan
        {
            snapshot.plan = Some(plan);
        }
        snapshot.requests.retain(|req| {
            snapshot
                .turns
                .iter()
                .any(|turn| turn.id == req.turn_id && !turn.status.is_terminal())
        });
        if capabilities.is_some() {
            snapshot.capabilities = capabilities;
        }
        snapshot.notices = notices;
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
        let (seq, live_turn) = {
            let mut state = self.inner.state.lock().await;
            state.ensure_thread_visible(thread_id)?;
            state.flush_pending_deltas(thread_id)?;
            let seq = state.current_seq(thread_id)?;
            let live_turn = state
                .live_turns
                .get(&thread_id)
                .map(LiveTurnState::to_snapshot_turn);
            (seq, live_turn)
        };
        let policy = self.inner.history_page;
        self.inner
            .store
            .read(move |store| {
                let live = live_turn
                    .as_ref()
                    .map(|turn| crate::storage::LiveTurnOverlay {
                        turn,
                        mem_seq: Some(seq),
                    });
                store.history_page(thread_id, &cursor, direction, seq, live, policy)
            })
            .await
    }

    /// Loads a bounded contiguous history window anchored on `turn_id` for cross-page search jumps.
    pub async fn get_thread_history_around_turn(
        &self,
        thread_id: Uuid,
        turn_id: Uuid,
    ) -> Result<ThreadHistoryPage, RuntimeError> {
        let (seq, live_turn) = {
            let mut state = self.inner.state.lock().await;
            state.ensure_thread_visible(thread_id)?;
            state.flush_pending_deltas(thread_id)?;
            let seq = state.current_seq(thread_id)?;
            let live_turn = state
                .live_turns
                .get(&thread_id)
                .map(LiveTurnState::to_snapshot_turn);
            (seq, live_turn)
        };
        let policy = self.inner.history_page;
        self.inner
            .store
            .read(move |store| {
                let live = live_turn
                    .as_ref()
                    .map(|turn| crate::storage::LiveTurnOverlay {
                        turn,
                        mem_seq: Some(seq),
                    });
                store.history_around_turn(thread_id, turn_id, seq, live, policy)
            })
            .await
    }

    /// Loads the full retained payload (up to 64 KiB / 32 KiB) of one reasoning or tool item on demand.
    pub async fn get_turn_item_detail(
        &self,
        thread_id: Uuid,
        turn_id: Uuid,
        item_id: &str,
    ) -> Result<TurnItemDetail, RuntimeError> {
        let _ = self
            .inner
            .store
            .read(move |store| store.thread(thread_id))
            .await?;
        {
            let state = self.inner.state.lock().await;
            if let Some(live) = state.live_turns.get(&thread_id)
                && live.turn_id() == turn_id
                && let Some(detail) = live.get_item_detail(item_id)
            {
                return Ok(detail);
            }
        }
        let item_id = item_id.to_string();
        self.inner
            .store
            .read(move |store| store.get_turn_item_detail(thread_id, turn_id, &item_id))
            .await?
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
        let live_overlay = {
            let mut state = self.inner.state.lock().await;
            state.ensure_thread_visible(thread_id)?;
            state.flush_pending_deltas(thread_id)?;
            state.live_turns.get(&thread_id).map(|live| {
                // Use unprojected `to_full_turn` so completed tool calls/reasoning in a live turn are not capped to 4 KiB previews.
                (live.to_full_turn(), live.latest_plan().cloned())
            })
        };
        let mut record = self
            .inner
            .store
            .read(move |store| store.load_full_thread_for_export(thread_id))
            .await?;
        if let Some((live_turn, live_plan)) = live_overlay {
            if let Some(slot) = record.turns.iter_mut().find(|turn| turn.id == live_turn.id) {
                if !slot.status.is_terminal() {
                    *slot = live_turn;
                }
            } else {
                record.turns.push(live_turn);
            }
            if let Some(plan) = live_plan {
                record.plan = Some(plan);
            }
        }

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
        let (mut snapshot, events) = {
            let mut state = self.inner.state.lock().await;
            state.ensure_thread_visible(thread_id)?;
            let snapshot = state.snapshot(thread_id)?;
            let events = state
                .subscriptions
                .entry(thread_id)
                .or_insert_with(|| broadcast::channel(SUBSCRIPTION_BUFFER_CAPACITY).0)
                .subscribe();
            (snapshot, events)
        };
        self.annotate_thread_instance_status(&mut snapshot.thread);
        Ok(ThreadSubscription { snapshot, events })
    }
}
