//! Native subagent orchestration on `AgentRuntime`:
//! 8-state lifecycle persistence (`pending`/`running`/`waiting`/`idle`/terminal with in-place
//! reuse), parent timeline single-line `SubagentSummary` projection, trace delta storage,
//! active-subagent connection keep-alive against idle reclamation, individual subagent
//! cancellation, and atomic parent-turn cascade settlement.

use std::time::{Duration, Instant};

use pamu_provider_api::{
    ProviderCommand, SubagentItemDelta, SubagentLifecycleUpdate, SubagentStatus,
};
use uuid::Uuid;

use crate::{
    RuntimeError,
    error::SessionOpsError,
    model::{ThreadChange, TurnStatus},
    session_ops::CancelSubagentRequest,
    storage::UpsertSubagentInput,
};

use crate::runtime::{AgentRuntime, connection::teardown_provider_connection, state::State};

impl State {
    /// Persists one `SubagentLifecycleUpdate`, upserts its single-line `TurnItem::SubagentSummary`
    /// on the parent live turn, and broadcasts `SubagentUpdated` to thread subscribers.
    pub(in crate::runtime) fn receive_subagent_lifecycle(
        &mut self,
        thread_id: Uuid,
        turn_id: Uuid,
        update: SubagentLifecycleUpdate,
        now_ms: i64,
    ) -> Result<(), RuntimeError> {
        if let Some(conn) = self.connections.get_mut(&thread_id) {
            conn.last_activity_at = Instant::now();
        }
        let ended_at = update.status.is_terminal().then_some(now_ms);
        let summary = self.store.upsert_thread_subagent(
            &UpsertSubagentInput {
                thread_id,
                parent_turn_id: turn_id,
                parent_tool_call_id: update.parent_tool_call_id.as_deref(),
                native_subagent_id: &update.native_subagent_id,
                name: &update.name,
                role: update.role.as_deref(),
                task_title: update.task_title.as_deref(),
                prompt_preview: update.prompt_preview.as_deref(),
                status: update.status,
                can_cancel: update.can_cancel && update.status.is_active(),
                has_detailed_stream: update.has_detailed_stream,
                current_step_summary: update
                    .current_step_summary
                    .as_deref()
                    .or(update.error.as_deref()),
                started_at: now_ms,
                ended_at,
            },
            now_ms,
        )?;
        let total_count = self.store.count_thread_subagents(thread_id)?;

        if let Some(item) = self
            .live_turns
            .get_mut(&thread_id)
            .filter(|live| live.turn_id() == turn_id)
            .map(|live| live.upsert_subagent_summary(&summary))
        {
            self.flush_pending_deltas(thread_id)?;
            self.broadcast_change(thread_id, ThreadChange::TurnItemUpserted { turn_id, item })?;
            self.persist_live_turn(thread_id)?;
        }

        let seq = self.broadcast_change(
            thread_id,
            ThreadChange::SubagentUpdated {
                subagent: summary,
                total_count,
            },
        )?;
        self.store.persist_seq_only(thread_id, seq, now_ms)?;
        Ok(())
    }

    /// Persists one incremental `SubagentItemDelta` (synthesizing a summary row if needed)
    /// and broadcasts `SubagentItemUpdated` for live subagent side-pane streaming.
    pub(in crate::runtime) fn receive_subagent_item_delta(
        &mut self,
        thread_id: Uuid,
        turn_id: Uuid,
        delta: SubagentItemDelta,
        now_ms: i64,
    ) -> Result<(), RuntimeError> {
        if let Some(conn) = self.connections.get_mut(&thread_id) {
            conn.last_activity_at = Instant::now();
        }
        let subagent = match self
            .store
            .find_subagent_by_native_id(thread_id, &delta.native_subagent_id)?
        {
            Some(existing) => existing,
            None => {
                // Synthesize a running summary row when a child trace delta arrives ahead of lifecycle.
                let created = self.store.upsert_thread_subagent(
                    &UpsertSubagentInput {
                        thread_id,
                        parent_turn_id: turn_id,
                        parent_tool_call_id: None,
                        native_subagent_id: &delta.native_subagent_id,
                        name: "Subagent",
                        role: None,
                        task_title: delta.title.as_deref(),
                        prompt_preview: None,
                        status: SubagentStatus::Running,
                        can_cancel: false,
                        has_detailed_stream: true,
                        current_step_summary: delta.title.as_deref(),
                        started_at: now_ms,
                        ended_at: None,
                    },
                    now_ms,
                )?;
                let total_count = self.store.count_thread_subagents(thread_id)?;
                if let Some(item) = self
                    .live_turns
                    .get_mut(&thread_id)
                    .filter(|live| live.turn_id() == turn_id)
                    .map(|live| live.upsert_subagent_summary(&created))
                {
                    self.broadcast_change(
                        thread_id,
                        ThreadChange::TurnItemUpserted { turn_id, item },
                    )?;
                }
                self.broadcast_change(
                    thread_id,
                    ThreadChange::SubagentUpdated {
                        subagent: created.clone(),
                        total_count,
                    },
                )?;
                created
            }
        };

        let item = self
            .store
            .append_subagent_item_delta(thread_id, subagent.id, &delta, now_ms)?;
        let seq = self.broadcast_change(
            thread_id,
            ThreadChange::SubagentItemUpdated {
                subagent_id: subagent.id,
                item,
            },
        )?;
        self.store.persist_seq_only(thread_id, seq, now_ms)?;
        Ok(())
    }

    /// Atomically cascades settlement of non-terminal subagents when a parent turn finishes,
    /// is cancelled, disconnects, or during forced provider switch / runtime shutdown.
    pub(in crate::runtime) fn cascade_settle_subagents(
        &mut self,
        thread_id: Uuid,
        parent_turn_id: Option<Uuid>,
        parent_status: TurnStatus,
        now_ms: i64,
    ) -> Result<(), RuntimeError> {
        let target_status = match parent_status {
            TurnStatus::Completed => SubagentStatus::Cancelled,
            _ => SubagentStatus::Interrupted,
        };
        let include_idle =
            !matches!(parent_status, TurnStatus::Completed) || parent_turn_id.is_none();
        let (settled, total_count) = self.store.settle_non_terminal_subagents(
            thread_id,
            parent_turn_id,
            target_status,
            include_idle,
            now_ms,
        )?;
        if settled.is_empty() {
            return Ok(());
        }
        let mut last_seq = None;
        for summary in settled {
            if let Some(item) = self
                .live_turns
                .get_mut(&thread_id)
                .filter(|live| live.turn_id() == summary.parent_turn_id)
                .map(|live| live.upsert_subagent_summary(&summary))
            {
                let turn_id = summary.parent_turn_id;
                let _ = self.broadcast_change(
                    thread_id,
                    ThreadChange::TurnItemUpserted { turn_id, item },
                )?;
            }
            last_seq = Some(self.broadcast_change(
                thread_id,
                ThreadChange::SubagentUpdated {
                    subagent: summary,
                    total_count,
                },
            )?);
        }
        if let Some(seq) = last_seq {
            let _ = self.store.persist_seq_only(thread_id, seq, now_ms);
        }
        Ok(())
    }

    /// Sends best-effort `CancelSubagent` commands for active subagents on `thread_id` and settles
    /// all non-terminal subagents atomically under the state lock (used during forced provider switch).
    pub(in crate::runtime) fn cancel_and_settle_active_subagents(
        &mut self,
        thread_id: Uuid,
        now_ms: i64,
    ) -> Result<(), RuntimeError> {
        if let Some(conn) = self.connections.get(&thread_id) {
            let list = self.store.list_thread_subagents(thread_id)?;
            for sub in list
                .subagents
                .into_iter()
                .filter(|s| s.status.is_active() && s.can_cancel)
            {
                let _ = conn.commands.try_send(ProviderCommand::CancelSubagent {
                    native_subagent_id: sub.native_subagent_id,
                });
            }
        }
        self.cascade_settle_subagents(thread_id, None, TurnStatus::Completed, now_ms)
    }

    /// Returns whether `thread_id` currently has any `pending`, `running`, or `waiting` subagent
    /// that must protect its parent CLI connection from premature idle reclamation.
    pub(in crate::runtime) fn has_active_subagents(&self, thread_id: Uuid) -> bool {
        self.store
            .count_active_subagents(thread_id)
            .is_ok_and(|count| count > 0)
    }

    /// Reclaims idle provider connections older than `max_idle`, strictly preserving any connection
    /// with an active turn, pending interaction request, or active (`pending`/`running`/`waiting`) subagent.
    pub(in crate::runtime) fn reclaim_idle_connections_locked(
        &mut self,
        max_idle: Duration,
    ) -> Vec<Uuid> {
        let now = Instant::now();
        let candidates: Vec<Uuid> = self
            .connections
            .iter()
            .filter(|(thread_id, conn)| {
                conn.turn.is_none()
                    && conn.requests.is_empty()
                    && now.saturating_duration_since(conn.last_activity_at) >= max_idle
                    && !self.has_active_subagents(**thread_id)
            })
            .map(|(thread_id, _)| *thread_id)
            .collect();
        for &thread_id in &candidates {
            if let Some(stale) = self.connections.remove(&thread_id) {
                tokio::spawn(teardown_provider_connection(
                    None,
                    stale.commands,
                    stale.closed,
                ));
            }
        }
        candidates
    }
}

impl AgentRuntime {
    /// Cancels one running native subagent on a thread when supported by the live provider connection.
    pub(in crate::runtime) async fn cancel_thread_subagent_impl(
        &self,
        request: CancelSubagentRequest,
    ) -> Result<(), RuntimeError> {
        let (commands, native_subagent_id) = {
            let state = self.inner.state.lock().await;
            state.ensure_thread_mutable(request.thread_id)?;
            let thread = state.store.thread(request.thread_id)?;
            let subagent = state
                .store
                .find_subagent_by_id(request.thread_id, request.subagent_id)?
                .ok_or(RuntimeError::SessionOps(SessionOpsError::SubagentNotFound))?;
            if !subagent.status.is_active() {
                return Err(RuntimeError::SessionOps(
                    SessionOpsError::SubagentNotRunning,
                ));
            }
            let adapter_supports_cancel = self
                .inner
                .providers
                .get(thread.provider.provider.as_str())
                .is_some_and(|p| p.description().capabilities.subagent_cancel);
            let live_supports_cancel = state
                .connections
                .get(&request.thread_id)
                .and_then(|c| c.negotiated_capabilities)
                .map(|caps| caps.subagent_cancel)
                .unwrap_or(adapter_supports_cancel);
            if !subagent.can_cancel || !live_supports_cancel {
                return Err(RuntimeError::SessionOps(
                    SessionOpsError::SubagentCancelUnsupported,
                ));
            }
            let conn =
                state
                    .connections
                    .get(&request.thread_id)
                    .ok_or(RuntimeError::SessionOps(
                        SessionOpsError::SubagentNotRunning,
                    ))?;
            (conn.commands.clone(), subagent.native_subagent_id)
        };

        commands
            .send(ProviderCommand::CancelSubagent { native_subagent_id })
            .await
            .map_err(|_| RuntimeError::SessionOps(SessionOpsError::SubagentNotRunning))?;
        Ok(())
    }

    /// Reclaims idle provider connections older than `max_idle` while protecting threads with
    /// active (`pending`/`running`/`waiting`) subagents, returning the count of reclaimed connections.
    pub async fn reclaim_idle_connections(&self, max_idle: Duration) -> usize {
        let mut state = self.inner.state.lock().await;
        state.reclaim_idle_connections_locked(max_idle).len()
    }

    /// Returns whether `thread_id` currently holds a live provider connection in runtime memory.
    pub async fn has_live_connection(&self, thread_id: Uuid) -> bool {
        let state = self.inner.state.lock().await;
        state.connections.contains_key(&thread_id)
    }
}
