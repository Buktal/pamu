//! Thread creation, listing, full-text search, sequenced snapshots, history pagination,
//! on-demand turn item detail retrieval, thread export, and live event subscriptions.

use std::path::PathBuf;

use pamu_provider_api::{ProviderAdapter, ProviderLaunchSpec, WorkspaceBinding};
use tokio::sync::broadcast;
use uuid::Uuid;

use crate::{
    RuntimeError,
    export::{
        ExportedThreadContent, ThreadExportFormat, format_thread_json, format_thread_markdown,
        sanitize_export_file_name,
    },
    model::{
        CreateThread, HistoryPageDirection, MAX_THREAD_TRACE_TURNS, ReconciledTurn, Thread,
        ThreadHistoryPage, ThreadSnapshot, ThreadTraceSnapshot, TurnItemDetail,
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

use crate::runtime::{
    AgentRuntime, SUBSCRIPTION_BUFFER_CAPACITY, ThreadSubscription,
    resolver::ResolvedThreadInstance,
};

/// In-memory overlay fields captured under one brief `State` lock before reading SQLite history.
struct SnapshotMemoryOverlay {
    requests: Vec<pamu_provider_api::InteractionRequest>,
    live_turn: Option<crate::model::Turn>,
    committing_turns: Vec<crate::model::Turn>,
    mem_seq: Option<i64>,
    live_plan: Option<pamu_provider_api::ExecutionPlan>,
    capabilities: Option<pamu_provider_api::ProviderCapabilities>,
    notices: Vec<pamu_provider_api::ProviderNotice>,
    native_session_id: Option<String>,
    events: Option<broadcast::Receiver<crate::model::ThreadEvent>>,
}

/// Captures live turn state, committing overlays, capabilities, notices, and optional broadcast subscription.
fn capture_snapshot_memory_overlay(
    state: &mut crate::runtime::state::State,
    thread_id: Uuid,
    register_subscription: bool,
) -> Result<SnapshotMemoryOverlay, RuntimeError> {
    state.ensure_thread_visible(thread_id)?;
    state.flush_pending_deltas(thread_id);
    let conn = state.connections.get(&thread_id);
    let requests = conn.map(|c| c.requests.clone()).unwrap_or_default();
    let capabilities = conn.and_then(|c| c.negotiated_capabilities);
    let notices = conn.map(|c| c.notices.clone()).unwrap_or_default();
    let live = state.live_turns.get(&thread_id);
    let live_turn = live.map(LiveTurnState::to_snapshot_turn);
    let committing_overlays = state
        .committing_turns
        .get(&thread_id)
        .cloned()
        .unwrap_or_default();
    let live_plan = live.and_then(|l| l.latest_plan().cloned()).or_else(|| {
        committing_overlays
            .iter()
            .rev()
            .find_map(|entry| entry.plan.clone())
    });
    let committing_turns = committing_overlays
        .into_iter()
        .map(|entry| entry.turn)
        .collect();
    let mem_seq = Some(state.current_seq(thread_id));
    let native_session_id = state
        .thread_meta
        .peek(&thread_id)
        .and_then(|meta| meta.native_session_id.clone());
    let events = register_subscription.then(|| {
        state
            .subscriptions
            .entry(thread_id)
            .or_insert_with(|| broadcast::channel(SUBSCRIPTION_BUFFER_CAPACITY).0)
            .subscribe()
    });
    Ok(SnapshotMemoryOverlay {
        requests,
        live_turn,
        committing_turns,
        mem_seq,
        live_plan,
        capabilities,
        notices,
        native_session_id,
        events,
    })
}

/// Merges in-memory committing overlays, monotonic sequence, plan, capabilities, and notices into `snapshot`.
fn merge_snapshot_overlay(snapshot: &mut ThreadSnapshot, overlay: &SnapshotMemoryOverlay) {
    for committed in &overlay.committing_turns {
        if let Some(slot) = snapshot
            .turns
            .iter_mut()
            .find(|turn| turn.id == committed.id)
            && !slot.status.is_terminal()
        {
            *slot = committed.clone();
        }
    }
    let db_seq = snapshot.seq;
    if let Some(seq) = overlay.mem_seq {
        snapshot.seq = snapshot.seq.max(seq);
    }
    if overlay.mem_seq.is_none_or(|seq| db_seq <= seq)
        && let Some(plan) = overlay.live_plan.clone()
    {
        snapshot.plan = Some(plan);
    }
    snapshot.requests.retain(|req| {
        snapshot
            .turns
            .iter()
            .any(|turn| turn.id == req.turn_id && !turn.status.is_terminal())
    });
    if overlay.capabilities.is_some() {
        snapshot.capabilities = overlay.capabilities;
    }
    if snapshot.thread.native_session_id.is_none()
        && (overlay.live_turn.is_some() || !overlay.committing_turns.is_empty())
        && let Some(native_session_id) = overlay.native_session_id.as_ref()
    {
        snapshot.thread.native_session_id = Some(native_session_id.clone());
    }
    snapshot.notices = overlay.notices.clone();
}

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

/// Assembles the initial persisted `Thread` record from validated creation inputs.
fn build_initial_thread_record(
    input: &CreateThread,
    is_side_chat: bool,
    provider: ProviderLaunchSpec,
    resolved: ResolvedThreadInstance,
    root: &CreateThreadRootResolution,
    now_ms: i64,
) -> Thread {
    let default_permission = if is_side_chat {
        pamu_provider_api::PermissionMode::ReadOnly
    } else {
        pamu_provider_api::PermissionMode::default()
    };
    Thread {
        id: Uuid::new_v4(),
        workspace_id: None,
        workspace: root.workspace.clone(),
        worktree_path: root.worktree_path.clone(),
        worktree_branch: root.worktree_branch.clone(),
        execution_root_available: true,
        provider,
        instance_id: resolved.instance_id,
        instance_display_name: resolved.display_name,
        instance_accent_color: resolved.accent_color,
        instance_deleted: false,
        title: None,
        is_title_locked: false,
        native_session_id: None,
        forked_from_thread_id: None,
        forked_from_turn_id: None,
        forked_from_turn_ordinal: None,
        side_chat_parent_thread_id: input.side_chat_parent_thread_id,
        import_source_provider_id: None,
        is_import_history_truncated: false,
        imported_at: None,
        context_usage: None,
        is_context_usage_pending: false,
        permission_mode: input.permission_mode.unwrap_or(default_permission),
        model_id: normalize_optional_non_empty(input.model_id.as_deref()),
        reasoning_effort: normalize_optional_non_empty(input.reasoning_effort.as_deref()),
        pinned_at: None,
        archived_at: None,
        created_at: now_ms,
        updated_at: now_ms,
    }
}

impl AgentRuntime {
    /// Resolves local or remote workspace bindings and managed worktree guards for `create_thread`.
    fn resolve_create_thread_execution_root(
        &self,
        adapter: &dyn ProviderAdapter,
        provider: &ProviderLaunchSpec,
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

    /// Validates and normalizes `CreateThread` input for a read-only side-chat anchored to its parent.
    async fn prepare_side_chat_create_input(
        &self,
        input: &mut CreateThread,
    ) -> Result<Option<Thread>, RuntimeError> {
        let Some(parent_id) = input.side_chat_parent_thread_id else {
            return Ok(None);
        };
        {
            let state = self.inner.state.lock().await;
            state.ensure_not_shutting_down()?;
            if state.deleting_threads.contains(&parent_id) {
                return Err(RuntimeError::Core(
                    crate::error::RuntimeCoreError::CommandConflict,
                ));
            }
        }
        let parent = self
            .inner
            .store
            .read(move |store| store.thread(parent_id))
            .await?;
        if parent.side_chat_parent_thread_id.is_some() {
            return Err(RuntimeError::Core(
                crate::error::RuntimeCoreError::CommandConflict,
            ));
        }
        // Side chats always inherit the parent thread's execution root and provider instance
        // and remain locked to `ReadOnly` regardless of caller overrides.
        input.workspace = parent.workspace.clone();
        input.worktree_path = parent.worktree_path.clone();
        input.worktree_branch = parent.worktree_branch.clone();
        input.provider = parent.provider.clone();
        input.instance_id = Some(parent.instance_id.clone());
        input.permission_mode = Some(pamu_provider_api::PermissionMode::ReadOnly);
        Ok(Some(parent))
    }

    /// Creates and persists a new thread bound to a workspace and provider instance.
    pub async fn create_thread(&self, input: CreateThread) -> Result<Thread, RuntimeError> {
        self.create_thread_with_locked_title(input, None).await
    }

    /// Creates and persists a new thread, optionally applying and FTS5-indexing a validated locked title atomically.
    pub(crate) async fn create_thread_with_locked_title(
        &self,
        input: CreateThread,
        locked_title: Option<String>,
    ) -> Result<Thread, RuntimeError> {
        let normalized_locked_title = locked_title
            .as_deref()
            .map(crate::storage::normalize_and_validate_title)
            .transpose()?;
        let mut effective_input = input;
        let parent_thread = self
            .prepare_side_chat_create_input(&mut effective_input)
            .await?;

        let requested_instance_id =
            normalize_optional_non_empty(effective_input.instance_id.as_deref()).or_else(|| {
                normalize_optional_non_empty(effective_input.provider.instance_id.as_deref())
            });

        let resolved_instance = self
            .inner
            .instance_resolver
            .resolve_for_create_thread(effective_input.provider.clone(), requested_instance_id)?;

        // Connection rules belong to each adapter: map typed `ProviderError` exhaustively so
        // non-URL configuration errors surface as `ProviderInstanceInvalid` rather than `InvalidServerUrl`.
        let adapter = self.provider(&resolved_instance.sanitized_spec.provider)?;
        let mut provider = adapter
            .normalize_settings(resolved_instance.sanitized_spec.clone())
            .map_err(|err| {
                RuntimeError::Core(crate::error::RuntimeCoreError::from_provider_error(err))
            })?;
        let root_resolution = self.resolve_create_thread_execution_root(
            adapter.as_ref(),
            &provider,
            &effective_input,
        )?;
        if let Some(path) = provider.executable_path.as_mut() {
            if path.as_os_str().is_empty() {
                provider.executable_path = None;
            } else if !path.is_absolute() {
                *path = std::path::absolute(&*path)?;
            }
        }
        let now_ms = now_epoch_millis();
        let mut thread = build_initial_thread_record(
            &effective_input,
            parent_thread.is_some(),
            provider,
            resolved_instance,
            &root_resolution,
            now_ms,
        );
        if let Some(title) = normalized_locked_title {
            thread.title = Some(title);
            thread.is_title_locked = true;
        }
        {
            let state = self.inner.state.lock().await;
            state.ensure_not_shutting_down()?;
            if let Some(parent_id) = effective_input.side_chat_parent_thread_id
                && state.deleting_threads.contains(&parent_id)
            {
                return Err(RuntimeError::Core(
                    crate::error::RuntimeCoreError::CommandConflict,
                ));
            }
        }
        let canonical_workspace = root_resolution.canonical_workspace;
        let _removal_guard = root_resolution.removal_guard;
        let thread = self
            .inner
            .store
            .write(move |store| {
                store.insert_thread_with_workspace(
                    canonical_workspace.as_ref(),
                    &mut thread,
                    now_ms,
                )?;
                Ok(thread)
            })
            .await?;
        {
            let mut state = self.inner.state.lock().await;
            state.seed_thread_seq(thread.id, 0);
            state.cache_thread_meta(&thread);
        }
        Ok(thread)
    }

    /// Lists all persisted primary threads ordered by most recently updated first.
    pub async fn threads(&self) -> Result<Vec<Thread>, RuntimeError> {
        let mut threads = self.inner.store.read(|store| store.list_threads()).await?;
        self.annotate_threads_instance_status(&mut threads).await;
        Ok(threads)
    }

    /// Lists all persisted read-only side-chat threads belonging to `parent_thread_id`.
    pub async fn list_side_chats(
        &self,
        parent_thread_id: Uuid,
    ) -> Result<Vec<Thread>, RuntimeError> {
        let mut threads = self
            .inner
            .store
            .read(move |store| store.list_side_chats(parent_thread_id))
            .await?;
        self.annotate_threads_instance_status(&mut threads).await;
        Ok(threads)
    }

    /// Searches active (non-archived) threads across titles, user prompts, and assistant responses.
    /// Uses FTS5 trigram for >= 3-char queries and bounded newest-doc scanning for 1-2-char queries.
    pub async fn search_threads(
        &self,
        query: ThreadSearchQuery,
    ) -> Result<ThreadSearchResponse, RuntimeError> {
        let has_committing = !self.inner.state.lock().await.committing_turns.is_empty();
        if has_committing {
            self.inner.store.write(|_| Ok(())).await?;
        }
        let policy = self.inner.options.search;
        self.inner
            .store
            .read(move |store| store.search_threads_with_policy(&query, policy))
            .await
    }

    /// Builds a sequenced snapshot off-lock, optionally registering a live broadcast subscription
    /// under the same brief `State` lock before reading SQLite so no post-snapshot event is missed.
    async fn snapshot_with_optional_subscription(
        &self,
        thread_id: Uuid,
        register_subscription: bool,
    ) -> Result<
        (
            ThreadSnapshot,
            Option<broadcast::Receiver<crate::model::ThreadEvent>>,
        ),
        RuntimeError,
    > {
        {
            let state = self.inner.state.lock().await;
            state.ensure_thread_visible(thread_id)?;
        }
        self.flush_committing_turns(thread_id).await?;
        self.inner.ensure_thread_seq(thread_id).await?;
        let mut overlay = {
            let mut state = self.inner.state.lock().await;
            capture_snapshot_memory_overlay(&mut state, thread_id, register_subscription)?
        };
        let events = overlay.events.take();
        let requests = overlay.requests.clone();
        let live_turn = overlay.live_turn.clone();
        let mem_seq = overlay.mem_seq;
        let policy = self.inner.options.history_page;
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
        merge_snapshot_overlay(&mut snapshot, &overlay);
        self.annotate_thread_instance_status(&mut snapshot.thread)
            .await;
        Ok((snapshot, events))
    }

    /// Returns a sequenced snapshot merging SQLite history with any live in-memory active turn state.
    pub async fn snapshot(&self, thread_id: Uuid) -> Result<ThreadSnapshot, RuntimeError> {
        let (snapshot, _) = self
            .snapshot_with_optional_subscription(thread_id, false)
            .await?;
        Ok(snapshot)
    }

    /// Drains the FIFO SQLite writer lane when `thread_id` has a terminal turn still committing
    /// so WAL readers never observe a stale pre-finish turn or item row.
    pub(in crate::runtime) async fn flush_committing_turns(
        &self,
        thread_id: Uuid,
    ) -> Result<(), RuntimeError> {
        let has_committing = self
            .inner
            .state
            .lock()
            .await
            .committing_turns
            .contains_key(&thread_id);
        if has_committing {
            self.inner.store.write(|_| Ok(())).await?;
        }
        Ok(())
    }

    /// Loads one bounded historical turn page strictly older or newer than `cursor`.
    pub async fn get_thread_history_page(
        &self,
        thread_id: Uuid,
        cursor: String,
        direction: HistoryPageDirection,
    ) -> Result<ThreadHistoryPage, RuntimeError> {
        {
            let state = self.inner.state.lock().await;
            state.ensure_thread_visible(thread_id)?;
        }
        self.flush_committing_turns(thread_id).await?;
        self.inner.ensure_thread_seq(thread_id).await?;
        let (seq, live_turn) = {
            let mut state = self.inner.state.lock().await;
            state.ensure_thread_visible(thread_id)?;
            state.flush_pending_deltas(thread_id);
            let seq = state.current_seq(thread_id);
            let live_turn = state
                .live_turns
                .get(&thread_id)
                .map(LiveTurnState::to_snapshot_turn);
            (seq, live_turn)
        };
        let policy = self.inner.options.history_page;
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
        {
            let state = self.inner.state.lock().await;
            state.ensure_thread_visible(thread_id)?;
        }
        self.flush_committing_turns(thread_id).await?;
        self.inner.ensure_thread_seq(thread_id).await?;
        let (seq, live_turn) = {
            let mut state = self.inner.state.lock().await;
            state.ensure_thread_visible(thread_id)?;
            state.flush_pending_deltas(thread_id);
            let seq = state.current_seq(thread_id);
            let live_turn = state
                .live_turns
                .get(&thread_id)
                .map(LiveTurnState::to_snapshot_turn);
            (seq, live_turn)
        };
        let policy = self.inner.options.history_page;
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

    /// Loads the bounded call trace for a thread (latest `MAX_THREAD_TRACE_TURNS` preview-capped
    /// turns, committing/live overlays, and per-turn usage) so full payloads load lazily via `get_turn_item_detail`.
    pub async fn get_thread_trace(
        &self,
        thread_id: Uuid,
    ) -> Result<ThreadTraceSnapshot, RuntimeError> {
        {
            let state = self.inner.state.lock().await;
            state.ensure_thread_visible(thread_id)?;
        }
        self.flush_committing_turns(thread_id).await?;
        self.inner.ensure_thread_seq(thread_id).await?;
        let (mem_seq, live_turn, committing_turns, live_native_session) = {
            let mut state = self.inner.state.lock().await;
            state.ensure_thread_visible(thread_id)?;
            state.flush_pending_deltas(thread_id);
            let mem_seq = state.current_seq(thread_id);
            let live_turn = state
                .live_turns
                .get(&thread_id)
                .map(LiveTurnState::to_snapshot_turn);
            let committing_turns = state
                .committing_turns
                .get(&thread_id)
                .cloned()
                .unwrap_or_default()
                .into_iter()
                .map(|entry| entry.turn)
                .collect::<Vec<_>>();
            let live_native_session = state
                .thread_meta
                .peek(&thread_id)
                .and_then(|meta| meta.native_session_id.clone());
            (mem_seq, live_turn, committing_turns, live_native_session)
        };
        let pricing = self.inner.usage.pricing_resolver();
        let mut trace = self
            .inner
            .store
            .read(move |store| store.load_thread_trace(thread_id, pricing.as_ref()))
            .await?;
        for committed in &committing_turns {
            if let Some(slot) = trace.turns.iter_mut().find(|turn| turn.id == committed.id)
                && !slot.status.is_terminal()
            {
                *slot = committed.clone();
            }
        }
        let has_in_flight_overlay = live_turn.is_some() || !committing_turns.is_empty();
        if let Some(live_turn) = live_turn {
            if let Some(slot) = trace.turns.iter_mut().find(|turn| turn.id == live_turn.id) {
                if !slot.status.is_terminal() {
                    *slot = live_turn;
                }
            } else {
                trace.turns.push(live_turn);
                trace.total_turn_count = trace.total_turn_count.saturating_add(1);
            }
        }
        if has_in_flight_overlay
            && trace.thread.native_session_id.is_none()
            && let Some(native_session_id) = live_native_session
        {
            trace.thread.native_session_id = Some(native_session_id);
        }
        if trace.turns.len() > MAX_THREAD_TRACE_TURNS {
            let excess = trace.turns.len() - MAX_THREAD_TRACE_TURNS;
            trace.turns.drain(0..excess);
            trace.omitted_older_turn_count =
                trace.omitted_older_turn_count.saturating_add(excess as u64);
            let retained: std::collections::HashSet<Uuid> =
                trace.turns.iter().map(|turn| turn.id).collect();
            trace
                .turn_usage
                .retain(|row| retained.contains(&row.turn_id));
        }
        trace.seq = trace.seq.max(mem_seq);
        self.inner
            .usage
            .maybe_refresh_pricing_for_unknown_turns(trace.usage_summary.cost.unknown_cost_turns);
        self.annotate_thread_instance_status(&mut trace.thread)
            .await;
        Ok(trace)
    }

    /// Loads the full retained payload (up to 64 KiB terminal tail / 2 MiB structured head) of one reasoning or tool item on demand.
    pub async fn get_turn_item_detail(
        &self,
        thread_id: Uuid,
        turn_id: Uuid,
        item_id: &str,
    ) -> Result<TurnItemDetail, RuntimeError> {
        {
            let state = self.inner.state.lock().await;
            state.ensure_thread_visible(thread_id)?;
        }
        let _ = self
            .inner
            .store
            .read(move |store| store.thread(thread_id))
            .await?;
        {
            let state = self.inner.state.lock().await;
            state.ensure_thread_visible(thread_id)?;
            if let Some(live) = state.live_turns.get(&thread_id)
                && live.turn_id() == turn_id
                && let Some(detail) = live.get_item_detail(item_id)
            {
                return Ok(detail);
            }
        }
        self.flush_committing_turns(thread_id).await?;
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
    pub async fn export_thread_content(
        &self,
        thread_id: Uuid,
        format: ThreadExportFormat,
    ) -> Result<ExportedThreadContent, RuntimeError> {
        self.flush_committing_turns(thread_id).await?;
        let live_overlay = {
            let mut state = self.inner.state.lock().await;
            state.ensure_thread_visible(thread_id)?;
            state.flush_pending_deltas(thread_id);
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

    /// Subscribes to non-sensitive lightweight thread activity transitions across all workspaces.
    pub fn subscribe_thread_activity(
        &self,
    ) -> broadcast::Receiver<crate::host_contracts::ThreadActivityEvent> {
        self.inner.thread_activity_tx.subscribe()
    }

    /// Returns turns reconciled from unfinished states to `interrupted` when this runtime opened SQLite.
    pub fn reconciled_turns(&self) -> Vec<ReconciledTurn> {
        self.inner.reconciled_turns.clone()
    }

    /// Subscribes to live sequenced thread events starting immediately after the returned snapshot.
    pub async fn subscribe(&self, thread_id: Uuid) -> Result<ThreadSubscription, RuntimeError> {
        let (snapshot, events) = self
            .snapshot_with_optional_subscription(thread_id, true)
            .await?;
        Ok(ThreadSubscription {
            snapshot,
            events: events.expect("subscription receiver registered"),
        })
    }
}
