//! Thread read queries, bounded trace retrieval, lazy turn-item detail loading, export,
//! activity subscription, stream close classification, and live sequenced event subscription.

use tokio::sync::broadcast;
use uuid::Uuid;

use crate::{
    RuntimeError,
    export::{
        ExportedThreadContent, ThreadExportFormat, format_thread_json, format_thread_markdown,
        sanitize_export_file_name,
    },
    model::{MAX_THREAD_TRACE_TURNS, ReconciledTurn, ThreadTraceSnapshot, TurnItemDetail},
    runtime::{AgentRuntime, ThreadSubscription},
    support::now_epoch_millis,
    turn::live::LiveTurnState,
};

impl AgentRuntime {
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
        let pricing_for_query = std::sync::Arc::clone(&pricing);
        let mut trace = self
            .inner
            .store
            .read_heavy(move |store| store.load_thread_trace(thread_id, pricing_for_query.as_ref()))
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
            .maybe_refresh_pricing_for_unknown_turns(pricing.saw_refreshable_unknown());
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
            .read_heavy(move |store| store.load_full_thread_for_export(thread_id))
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

    /// Classifies why a thread's broadcast stream channel closed unexpectedly.
    pub async fn classify_stream_close_reason(
        &self,
        thread_id: Uuid,
    ) -> crate::model::StreamCloseReason {
        {
            let state = self.inner.state.lock().await;
            if state.shutting_down {
                return crate::model::StreamCloseReason::Shutdown;
            }
            if state.deleting_threads.contains(&thread_id) {
                return crate::model::StreamCloseReason::ThreadDeleted;
            }
        }
        self.inner
            .store
            .read(move |store| match store.thread(thread_id) {
                Ok(_) => Ok(crate::model::StreamCloseReason::ChannelClosed),
                Err(crate::RuntimeError::Core(crate::error::RuntimeCoreError::ThreadNotFound)) => {
                    Ok(crate::model::StreamCloseReason::ThreadDeleted)
                }
                Err(_) => Ok(crate::model::StreamCloseReason::ChannelClosed),
            })
            .await
            .unwrap_or(crate::model::StreamCloseReason::ChannelClosed)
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

    /// Returns the shared `Semaphore(2)` bounding concurrent heavy SQLite history/inspect reads.
    pub(crate) fn heavy_history_read_semaphore(&self) -> std::sync::Arc<tokio::sync::Semaphore> {
        self.inner.store.heavy_read_semaphore()
    }

    /// Lists secret-free descriptors for all configured provider instances.
    pub(crate) fn list_provider_instance_descriptors(
        &self,
    ) -> Vec<pamu_provider_api::ProviderInstanceDescriptor> {
        self.inner.instance_resolver.list_descriptors()
    }

    /// Resolves and normalizes a provider launch spec for `instance_id`.
    pub(crate) fn resolve_provider_instance(
        &self,
        instance_id: &str,
    ) -> Result<pamu_provider_api::ResolvedProviderInstance, RuntimeError> {
        let mut resolved = self.inner.instance_resolver.resolve_instance(instance_id)?;
        let adapter = self.provider(&resolved.sanitized_spec.provider)?;
        resolved.sanitized_spec = adapter
            .normalize_settings(resolved.sanitized_spec)
            .map_err(|err| {
                RuntimeError::Core(crate::error::RuntimeCoreError::from_provider_error(err))
            })?;
        Ok(resolved)
    }

    /// Loads one persisted thread record by ID off-lock.
    pub(crate) async fn thread_by_id(
        &self,
        thread_id: Uuid,
    ) -> Result<crate::model::Thread, RuntimeError> {
        {
            let state = self.inner.state.lock().await;
            state.ensure_thread_visible(thread_id)?;
        }
        self.inner
            .store
            .read(move |store| store.thread(thread_id))
            .await
    }

    /// Captures live occupancy and pending-interaction state for `thread_id` without I/O.
    pub(crate) async fn thread_busy_snapshot(
        &self,
        thread_id: Uuid,
    ) -> Result<ThreadBusySnapshot, RuntimeError> {
        let state = self.inner.state.lock().await;
        state.ensure_thread_visible(thread_id)?;
        let work = state.thread_work_status(thread_id);
        let conn = state.connections.get(&thread_id);
        let active_turn_id = conn
            .and_then(|c| c.turn.map(|t| t.id))
            .or_else(|| state.live_turns.get(&thread_id).map(|l| l.turn_id()))
            .or_else(|| {
                state
                    .pre_dispatch_turns
                    .get(&thread_id)
                    .map(|pre| pre.turn_id)
            });
        let pending_interaction_count = conn.map_or(0, |c| c.requests.len());
        Ok(ThreadBusySnapshot {
            is_busy: work.has_any_blocking_work(),
            has_active_turn: work.has_active_or_queued_turn() || work.active_subagents,
            has_pending_interaction: work.pending_interaction,
            pending_interaction_count,
            active_turn_id,
        })
    }

    /// Interrupts the currently active, pre-dispatch, or queued post-compaction turn on `thread_id`
    /// and cascades cancellation to any active MCP child turns.
    pub(crate) async fn interrupt_active_turn_for_thread(
        &self,
        thread_id: Uuid,
    ) -> Result<Option<Uuid>, RuntimeError> {
        let cancelled = self.interrupt_active_turn_single_thread(thread_id).await?;
        self.cascade_interrupt_mcp_children(thread_id).await;
        Ok(cancelled)
    }

    /// Interrupts any active, pre-dispatch, or queued post-compaction turn on `thread_id` alone.
    pub(crate) async fn interrupt_active_turn_single_thread(
        &self,
        thread_id: Uuid,
    ) -> Result<Option<Uuid>, RuntimeError> {
        let active_turn_id = {
            let state = self.inner.state.lock().await;
            state.ensure_thread_mutable(thread_id)?;
            state
                .connections
                .get(&thread_id)
                .and_then(|c| c.turn.map(|t| t.id))
                .or_else(|| state.live_turns.get(&thread_id).map(|l| l.turn_id()))
                .or_else(|| {
                    state
                        .pre_dispatch_turns
                        .get(&thread_id)
                        .map(|pre| pre.turn_id)
                })
                .or_else(|| {
                    state
                        .compactions
                        .post_compaction_turns
                        .get(&thread_id)
                        .and_then(|q| q.front().map(|t| t.turn_id))
                })
        };
        let Some(turn_id) = active_turn_id else {
            return Ok(None);
        };
        self.interrupt_single_turn(thread_id, turn_id).await?;
        Ok(Some(turn_id))
    }

    /// Returns whether `target_thread_id` equals `caller_thread_id` or lies on `caller_thread_id`'s
    /// `mcp_parent_thread_id` ancestor chain (bounded walk).
    pub(crate) async fn is_ancestor_or_self_thread(
        &self,
        caller_thread_id: Uuid,
        target_thread_id: Uuid,
        max_depth: usize,
    ) -> Result<bool, RuntimeError> {
        if caller_thread_id == target_thread_id {
            return Ok(true);
        }
        self.inner
            .store
            .read(move |store| {
                let mut cursor = caller_thread_id;
                let mut visited = std::collections::HashSet::with_capacity(max_depth.min(16));
                visited.insert(cursor);
                for _ in 0..max_depth {
                    let Ok(thread) = store.thread(cursor) else {
                        break;
                    };
                    let Some(parent_id) = thread.mcp_parent_thread_id else {
                        break;
                    };
                    if parent_id == target_thread_id {
                        return Ok(true);
                    }
                    if !visited.insert(parent_id) {
                        break;
                    }
                    cursor = parent_id;
                }
                Ok(false)
            })
            .await
    }

    /// Spawns a tracked background task tied to the runtime's shutdown lifecycle.
    pub(crate) fn spawn_mcp_background<F>(&self, future: F)
    where
        F: std::future::Future<Output = ()> + Send + 'static,
    {
        let _ = self.inner.spawn_tracked(future);
    }

    /// Returns the runtime shutdown cancellation token for cooperative MCP background loops.
    pub(crate) fn shutdown_token(&self) -> tokio_util::sync::CancellationToken {
        self.inner.shutdown_token.clone()
    }
}

/// Live occupancy snapshot of one thread queried by MCP orchestration tools.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct ThreadBusySnapshot {
    pub is_busy: bool,
    pub has_active_turn: bool,
    pub has_pending_interaction: bool,
    pub pending_interaction_count: usize,
    pub active_turn_id: Option<Uuid>,
}
