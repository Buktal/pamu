//! Runtime exit summaries and bounded graceful shutdown draining active connections,
//! pending interactions, and queued write-lease turns.

use std::time::Duration;

use pamu_provider_api::ProviderCommand;
use uuid::Uuid;

use crate::{
    model::{
        ActiveTurnSummary, Interaction, InteractionRequest, PendingInteractionKind,
        PendingInteractionSummary, RuntimeExitSummary, TurnStatus,
    },
    storage::{INTERRUPTED_BY_EXIT_REASON, INTERRUPTED_UNSTARTED_BY_EXIT_REASON},
    support::now_epoch_millis,
};

use super::{AgentRuntime, RUNTIME_SHUTDOWN_DEADLINE, ShutdownOutcome};

impl AgentRuntime {
    /// Returns the number of currently active turns and queued write-lease turns without touching SQLite.
    pub async fn active_turn_count(&self) -> usize {
        let state = self.inner.state.lock().await;
        let running_conn = state
            .connections
            .values()
            .filter(|connection| connection.turn.is_some())
            .count();
        let running_unattached = state
            .live_turns
            .iter()
            .filter(|&(thread_id, live)| {
                !live.status().is_terminal()
                    && live.status() != TurnStatus::Queued
                    && !state
                        .connections
                        .get(thread_id)
                        .is_some_and(|conn| conn.turn.is_some())
            })
            .count();
        let queued = state.write_leases.all_queued().len()
            + state.compactions.all_queued_post_compaction_turns().len();
        running_conn + running_unattached + queued
    }

    /// Collects active connection turns, queued write/post-compaction turns, and pending interactions.
    fn collect_turn_and_interaction_summaries(
        state: &super::state::State,
        active_turns: &mut Vec<ActiveTurnSummary>,
        pending_interactions: &mut Vec<PendingInteractionSummary>,
    ) {
        let mut thread_ids: Vec<Uuid> = state.connections.keys().copied().collect();
        thread_ids.sort();

        for thread_id in thread_ids {
            let Some(connection) = state.connections.get(&thread_id) else {
                continue;
            };
            let thread = state
                .store
                .with_reader_sync(|store| store.thread(thread_id))
                .ok();
            let thread_title = thread.as_ref().and_then(|record| record.title.clone());
            let provider = thread
                .as_ref()
                .map(|record| record.provider.provider.clone())
                .unwrap_or_default();

            if let Some(turn) = connection.turn {
                let is_dedicated_compaction = state
                    .compactions
                    .active
                    .get(&thread_id)
                    .is_some_and(|entry| entry.is_dedicated_turn && entry.turn_id == turn.id);
                if !is_dedicated_compaction {
                    active_turns.push(ActiveTurnSummary {
                        thread_id,
                        thread_title: thread_title.clone(),
                        provider,
                        turn_id: turn.id,
                        status: turn.status,
                        pending_requests: connection.requests.len(),
                    });
                }
            }

            for request in &connection.requests {
                let (kind, summary) = summarize_interaction_request(request);
                pending_interactions.push(PendingInteractionSummary {
                    thread_id,
                    thread_title: thread_title.clone(),
                    turn_id: request.turn_id,
                    request_id: request.id,
                    kind,
                    summary,
                });
            }
        }

        Self::collect_unattached_and_queued_turn_summaries(state, active_turns);
    }

    /// Appends pre-dispatch/promoted live turns (not yet bound to a connection) and queued turns.
    fn collect_unattached_and_queued_turn_summaries(
        state: &super::state::State,
        active_turns: &mut Vec<ActiveTurnSummary>,
    ) {
        let mut unattached_ids: Vec<Uuid> = state
            .live_turns
            .iter()
            .filter(|&(thread_id, live)| {
                !live.status().is_terminal()
                    && live.status() != TurnStatus::Queued
                    && live.kind() != crate::session_ops::TurnKind::Compaction
                    && !state
                        .connections
                        .get(thread_id)
                        .is_some_and(|conn| conn.turn.is_some())
            })
            .map(|(&thread_id, _)| thread_id)
            .collect();
        unattached_ids.sort();
        for thread_id in unattached_ids {
            let Some(live) = state.live_turns.get(&thread_id) else {
                continue;
            };
            let thread = state
                .store
                .with_reader_sync(|store| store.thread(thread_id))
                .ok();
            active_turns.push(ActiveTurnSummary {
                thread_id,
                thread_title: thread.as_ref().and_then(|record| record.title.clone()),
                provider: thread
                    .as_ref()
                    .map(|record| record.provider.provider.clone())
                    .unwrap_or_default(),
                turn_id: live.turn_id(),
                status: live.status(),
                pending_requests: 0,
            });
        }

        for (thread_id, turn_id) in state
            .write_leases
            .all_queued()
            .into_iter()
            .chain(state.compactions.all_queued_post_compaction_turns())
        {
            let thread = state
                .store
                .with_reader_sync(|store| store.thread(thread_id))
                .ok();
            active_turns.push(ActiveTurnSummary {
                thread_id,
                thread_title: thread.as_ref().and_then(|record| record.title.clone()),
                provider: thread
                    .as_ref()
                    .map(|record| record.provider.provider.clone())
                    .unwrap_or_default(),
                turn_id,
                status: TurnStatus::Queued,
                pending_requests: 0,
            });
        }
    }

    /// Reads registered host exit providers outside the state lock and populates `summary`.
    fn populate_external_exit_entries(
        &self,
        summary: &mut RuntimeExitSummary,
        workspace_names: &std::collections::HashMap<Uuid, String>,
    ) {
        summary.active_worktree_creations = self
            .inner
            .worktree_exit_provider
            .read()
            .expect("lock poisoned")
            .as_ref()
            .map(|provider| provider.active_worktree_creations())
            .unwrap_or_default();

        summary.active_checkpoint_restores = self
            .inner
            .checkpoint_exit_provider
            .read()
            .expect("lock poisoned")
            .as_ref()
            .map(|provider| provider.active_checkpoint_restores())
            .unwrap_or_default();

        summary.active_git_deliveries = self
            .inner
            .git_delivery_exit_provider
            .read()
            .expect("lock poisoned")
            .as_ref()
            .map(|provider| provider.active_git_deliveries())
            .unwrap_or_default();

        let mut active_local_git_writes = self
            .inner
            .local_git_write_exit_provider
            .read()
            .expect("lock poisoned")
            .as_ref()
            .map(|provider| provider.active_local_git_writes())
            .unwrap_or_default();
        for item in &mut active_local_git_writes {
            if item.workspace_name.is_none() {
                item.workspace_name = workspace_names.get(&item.workspace_id).cloned();
            }
        }
        summary.active_local_git_writes = active_local_git_writes;

        let mut active_terminals = self
            .inner
            .terminal_exit_provider
            .read()
            .expect("lock poisoned")
            .as_ref()
            .map(|provider| provider.active_terminals())
            .unwrap_or_default();
        for item in &mut active_terminals {
            if item.workspace_name.is_none() {
                item.workspace_name = workspace_names.get(&item.workspace_id).cloned();
            }
        }
        summary.active_terminals = active_terminals;

        let (active_mcp_servers, active_mcp_tool_calls) = self
            .inner
            .external_mcp_exit_provider
            .read()
            .expect("lock poisoned")
            .as_ref()
            .map(|provider| {
                (
                    provider.active_mcp_servers(),
                    provider.active_mcp_tool_calls(),
                )
            })
            .unwrap_or_default();
        summary.active_mcp_servers = active_mcp_servers;
        summary.active_mcp_tool_calls = active_mcp_tool_calls;
    }

    /// Summarizes all currently active/queued turns and pending interaction requests across live connections.
    pub async fn exit_summary(&self) -> RuntimeExitSummary {
        let workspace_names: std::collections::HashMap<Uuid, String> = self
            .inner
            .store
            .read(|store| store.list_workspaces())
            .await
            .unwrap_or_default()
            .into_iter()
            .map(|ws| (ws.id, ws.name))
            .collect();
        let state = self.inner.state.lock().await;
        let mut active_turns = Vec::new();
        let mut pending_interactions = Vec::new();
        Self::collect_turn_and_interaction_summaries(
            &state,
            &mut active_turns,
            &mut pending_interactions,
        );
        let active_compactions = state.active_compaction_summaries();
        let shutting_down = state.shutting_down;
        drop(state);

        let mut summary = RuntimeExitSummary {
            shutting_down,
            active_turns,
            pending_interactions,
            active_worktree_creations: Vec::new(),
            active_checkpoint_restores: Vec::new(),
            active_git_deliveries: Vec::new(),
            active_compactions,
            active_mcp_servers: 0,
            active_terminals: Vec::new(),
            active_local_git_writes: Vec::new(),
            active_mcp_tool_calls: Vec::new(),
        };
        self.populate_external_exit_entries(&mut summary, &workspace_names);
        summary
    }

    /// Sends bounded shutdown signals to all live provider connections and awaits completion.
    async fn await_graceful_connection_shutdown(
        connections: Vec<(
            tokio::sync::mpsc::Sender<ProviderCommand>,
            tokio::sync::watch::Receiver<()>,
        )>,
    ) -> bool {
        tokio::time::timeout(RUNTIME_SHUTDOWN_DEADLINE, async {
            let mut handles = Vec::with_capacity(connections.len());
            for (commands, mut closed) in connections {
                handles.push(tokio::spawn(async move {
                    let _ = tokio::time::timeout(
                        Duration::from_secs(2),
                        commands.send(ProviderCommand::Shutdown),
                    )
                    .await;
                    let _ = closed.changed().await;
                }));
            }
            for handle in handles {
                let _ = handle.await;
            }
        })
        .await
        .is_ok()
    }

    /// Force-settles any connection-attached or pre-dispatch turns remaining after shutdown timeout.
    fn force_settle_remaining_turns_on_shutdown(state: &mut super::state::State) -> usize {
        let mut forced_turns = 0usize;
        let remaining_threads: Vec<Uuid> = state.connections.keys().copied().collect();
        for thread_id in remaining_threads {
            let active_turn = state
                .connections
                .get(&thread_id)
                .and_then(|connection| connection.turn);
            let _ = state.close_requests(thread_id);
            if let Some(turn) = active_turn {
                let reason = if turn.status == TurnStatus::Starting {
                    INTERRUPTED_UNSTARTED_BY_EXIT_REASON
                } else {
                    INTERRUPTED_BY_EXIT_REASON
                };
                let _ = state.finish(
                    thread_id,
                    turn.id,
                    TurnStatus::Interrupted,
                    Some(reason.into()),
                    None,
                );
                forced_turns += 1;
            }
            let _ = state.settle_connection_subagents(thread_id, now_epoch_millis());
            state.connections.remove(&thread_id);
        }
        // Settle any pre-dispatch or promoted `Starting` turns that never attached to a Connection.
        let unattached_live: Vec<(Uuid, Uuid, TurnStatus)> = state
            .live_turns
            .iter()
            .filter(|(_, live)| !live.status().is_terminal())
            .map(|(&thread_id, live)| (thread_id, live.turn_id(), live.status()))
            .collect();
        for (thread_id, turn_id, status) in unattached_live {
            let reason = if status == TurnStatus::Starting {
                INTERRUPTED_UNSTARTED_BY_EXIT_REASON
            } else {
                INTERRUPTED_BY_EXIT_REASON
            };
            let _ = state.finish(
                thread_id,
                turn_id,
                TurnStatus::Interrupted,
                Some(reason.into()),
                None,
            );
            forced_turns += 1;
        }
        state.abort_all_live_turn_timers();
        state.live_turns.clear();
        forced_turns
    }

    /// Stops accepting new work, drains queued turns and pending interactions, runs registered
    /// sibling shutdown hooks, waits up to `RUNTIME_SHUTDOWN_DEADLINE` for active sessions to exit
    /// cleanly, and forcefully settles any remaining turns on timeout.
    pub async fn shutdown(&self) -> ShutdownOutcome {
        let connections = {
            let mut state = self.inner.state.lock().await;
            state.shutting_down = true;
            state.drain_compactions_on_shutdown();
            // Drain and settle every queued write turn first so releasing live leases never wakes waiters during exit.
            let queued = state.write_leases.drain_all_queued();
            let now_ms = now_epoch_millis();
            for entry in queued {
                let _ = state.set_status(
                    entry.thread_id,
                    entry.turn_id,
                    TurnStatus::Interrupted,
                    None,
                    Some(INTERRUPTED_UNSTARTED_BY_EXIT_REASON.into()),
                    None,
                    Some(now_ms),
                );
            }
            let thread_ids: Vec<Uuid> = state.connections.keys().copied().collect();
            for thread_id in thread_ids {
                let _ = state.close_requests(thread_id);
            }
            state
                .connections
                .values()
                .map(|connection| (connection.commands.clone(), connection.closed.clone()))
                .collect::<Vec<_>>()
        };

        // Run sibling shutdown hooks after `shutting_down = true` so no new mutations or watches can slip in.
        self.run_shutdown_hooks().await;
        self.inner.external_mcp_router.shutdown().await;

        let graceful = Self::await_graceful_connection_shutdown(connections).await;
        let forced_turns = {
            let mut state = self.inner.state.lock().await;
            Self::force_settle_remaining_turns_on_shutdown(&mut state)
        };

        self.inner.flush_quota_cache_on_shutdown().await;

        ShutdownOutcome {
            graceful: graceful && forced_turns == 0,
            forced_turns,
        }
    }
}

/// Extracts a typed interaction kind and display summary from a pending interaction request.
fn summarize_interaction_request(request: &InteractionRequest) -> (PendingInteractionKind, String) {
    match &request.interaction {
        Interaction::Approval { title, .. } => (PendingInteractionKind::Approval, title.clone()),
        Interaction::Question { questions } => {
            let summary = questions
                .first()
                .map(|question| question.prompt.clone())
                .unwrap_or_default();
            (PendingInteractionKind::Question, summary)
        }
    }
}
