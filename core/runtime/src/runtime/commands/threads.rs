//! Thread creation, listing, full-text search, sequenced snapshots, history pagination,
//! on-demand turn item detail retrieval, thread export, and live event subscriptions.

use std::path::PathBuf;

use pamu_provider_api::{ProviderAdapter, ProviderLaunchSpec, WorkspaceBinding};
use tokio::sync::broadcast;
use uuid::Uuid;

use crate::{
    RuntimeError,
    model::{CreateThread, HistoryPageDirection, Thread, ThreadHistoryPage, ThreadSnapshot},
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
    AgentRuntime, SUBSCRIPTION_BUFFER_CAPACITY, resolver::ResolvedThreadInstance,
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
    compaction_starting: bool,
    pending_immediate_followup_id: Option<Uuid>,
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
    let compaction_starting =
        state.compactions.is_starting(thread_id) || state.compactions.is_promoting(thread_id);
    let pending_immediate_followup_id = state.followups.pending_immediate.get(&thread_id).copied();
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
        compaction_starting,
        pending_immediate_followup_id,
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
    snapshot.compaction_starting = overlay.compaction_starting;
    snapshot.pending_immediate_followup_id = overlay.pending_immediate_followup_id;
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
    provider: ProviderLaunchSpec,
    resolved: ResolvedThreadInstance,
    root: &CreateThreadRootResolution,
    now_ms: i64,
) -> Thread {
    let default_permission = pamu_provider_api::PermissionMode::default();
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
        origin: crate::model::ThreadOrigin::Desktop,
        mcp_caller_label: None,
        mcp_parent_thread_id: None,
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
        tags: Vec::new(),
        created_at: now_ms,
        updated_at: now_ms,
    }
}

/// Optional non-desktop provenance metadata applied when creating a thread from scheduled tasks
/// or bidirectional MCP orchestration tools.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct ThreadProvenance {
    pub origin: crate::model::ThreadOrigin,
    pub mcp_caller_label: Option<String>,
    pub mcp_parent_thread_id: Option<Uuid>,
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

    /// Validates and normalizes `CreateThread` input for a side-chat anchored to its parent.
    async fn prepare_side_chat_create_input(
        &self,
        input: &mut CreateThread,
    ) -> Result<(), RuntimeError> {
        let Some(parent_id) = input.side_chat_parent_thread_id else {
            return Ok(());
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
        // Side chats inherit the parent thread's execution root, provider instance, and initial
        // permission mode (unless explicitly overridden by the caller).
        input.workspace = parent.workspace.clone();
        input.worktree_path = parent.worktree_path.clone();
        input.worktree_branch = parent.worktree_branch.clone();
        input.provider = parent.provider.clone();
        input.instance_id = Some(parent.instance_id.clone());
        if input.permission_mode.is_none() {
            input.permission_mode = Some(parent.permission_mode);
        }
        Ok(())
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
        self.create_thread_with_provenance(input, locked_title, ThreadProvenance::default())
            .await
    }

    /// Creates and persists a new thread with explicit provenance metadata and optional locked title.
    pub async fn create_thread_with_provenance(
        &self,
        input: CreateThread,
        locked_title: Option<String>,
        provenance: ThreadProvenance,
    ) -> Result<Thread, RuntimeError> {
        self.create_thread_with_provenance_and_registration(input, locked_title, provenance, true)
            .await
    }

    /// Creates and persists a workspace-less ephemeral thread anchored to an empty scratch root
    /// without inserting the scratch directory into the registered `workspaces` table.
    pub(crate) async fn create_ephemeral_scratch_thread(
        &self,
        input: CreateThread,
        locked_title: Option<String>,
        provenance: ThreadProvenance,
    ) -> Result<Thread, RuntimeError> {
        self.create_thread_with_provenance_and_registration(input, locked_title, provenance, false)
            .await
    }

    /// Creates and persists a new thread with explicit provenance and optional workspace registration.
    async fn create_thread_with_provenance_and_registration(
        &self,
        input: CreateThread,
        locked_title: Option<String>,
        provenance: ThreadProvenance,
        register_workspace: bool,
    ) -> Result<Thread, RuntimeError> {
        let normalized_locked_title = locked_title
            .as_deref()
            .map(crate::storage::normalize_and_validate_title)
            .transpose()?;
        let mut effective_input = input;
        self.prepare_side_chat_create_input(&mut effective_input)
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
            provider,
            resolved_instance,
            &root_resolution,
            now_ms,
        );
        thread.origin = provenance.origin;
        thread.mcp_caller_label =
            normalize_optional_non_empty(provenance.mcp_caller_label.as_deref());
        thread.mcp_parent_thread_id = provenance.mcp_parent_thread_id;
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
        let canonical_workspace = if register_workspace {
            root_resolution.canonical_workspace
        } else {
            None
        };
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

    /// Drains the FIFO SQLite writer lane when any thread has a terminal turn still committing
    /// so WAL readers observe up-to-date recency timestamps and persisted turn records.
    async fn flush_all_committing_turns(&self) -> Result<(), RuntimeError> {
        let has_committing = !self.inner.state.lock().await.committing_turns.is_empty();
        if has_committing {
            self.inner.store.write(|_| Ok(())).await?;
        }
        Ok(())
    }

    /// Lists all persisted primary threads ordered by most recently updated first.
    pub async fn threads(&self) -> Result<Vec<Thread>, RuntimeError> {
        self.flush_all_committing_turns().await?;
        let mut threads = self.inner.store.read(|store| store.list_threads()).await?;
        self.annotate_threads_instance_status(&mut threads).await;
        Ok(threads)
    }

    /// Lists all persisted side-chat threads belonging to `parent_thread_id`.
    pub async fn list_side_chats(
        &self,
        parent_thread_id: Uuid,
    ) -> Result<Vec<Thread>, RuntimeError> {
        self.flush_all_committing_turns().await?;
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
        self.flush_all_committing_turns().await?;
        let policy = self.inner.options.search;
        self.inner
            .store
            .read_heavy(move |store| store.search_threads_with_policy(&query, policy))
            .await
    }

    /// Builds a sequenced snapshot off-lock, optionally registering a live broadcast subscription
    /// under the same brief `State` lock before reading SQLite so no post-snapshot event is missed.
    pub(super) async fn snapshot_with_optional_subscription(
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
            .read_heavy(move |store| {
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
            .read_heavy(move |store| {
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
}
