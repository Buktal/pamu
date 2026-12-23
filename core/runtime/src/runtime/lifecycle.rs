//! Runtime exit summaries and bounded graceful shutdown draining active connections,
//! pending interactions, and queued write-lease turns without blocking `Mutex<State>` on SQLite.

use std::{
    collections::{HashMap, HashSet},
    time::Duration,
};

use pamu_provider_api::{
    Interaction, InteractionRequest, ProviderCommand, SubagentStatus, TurnStatus,
};
use uuid::Uuid;

use crate::{
    RuntimeError,
    model::{
        ActiveTurnSummary, PendingInteractionKind, PendingInteractionSummary, RuntimeExitSummary,
    },
    session_ops::ActiveCompactionSummary,
    storage::{INTERRUPTED_BY_EXIT_REASON, INTERRUPTED_UNSTARTED_BY_EXIT_REASON},
    support::now_epoch_millis,
};

use super::{
    AgentRuntime, RUNTIME_SHUTDOWN_DEADLINE, ShutdownOutcome,
    connection::settle_drained_connection_subagents,
    state::{State, TurnStatusUpdate},
};

/// Per-thread drained native subagent tuples awaiting off-lock settlement after forced shutdown.
type DrainedThreadSubagents = (Uuid, Vec<(Uuid, String, SubagentStatus)>);

/// Outcome of force-settling remaining live turns when graceful shutdown hits its deadline.
type ForcedShutdownSettlement = (usize, Vec<DrainedThreadSubagents>);

/// Raw in-memory active/queued turn descriptor captured under `State` lock before off-lock enrichment.
struct RawActiveTurnEntry {
    thread_id: Uuid,
    turn_id: Uuid,
    status: TurnStatus,
    pending_requests: usize,
}

/// Raw in-memory pending interaction captured under `State` lock before off-lock enrichment.
struct RawPendingInteractionEntry {
    thread_id: Uuid,
    turn_id: Uuid,
    request_id: Uuid,
    kind: PendingInteractionKind,
    summary: String,
}

/// Lightweight thread title and provider projection loaded off-lock for exit summaries.
struct ThreadExitLabel {
    title: Option<String>,
    provider: String,
}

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

    /// Collects raw active/queued turn and pending interaction identifiers strictly in-memory under `State`.
    fn collect_raw_turn_and_interaction_entries(
        state: &State,
    ) -> (Vec<RawActiveTurnEntry>, Vec<RawPendingInteractionEntry>) {
        let mut active_turns = Vec::new();
        let mut pending_interactions = Vec::new();
        let mut thread_ids: Vec<Uuid> = state.connections.keys().copied().collect();
        thread_ids.sort();

        for thread_id in thread_ids {
            let Some(connection) = state.connections.get(&thread_id) else {
                continue;
            };
            if let Some(turn) = connection.turn {
                let is_dedicated_compaction = state
                    .compactions
                    .active
                    .get(&thread_id)
                    .is_some_and(|entry| entry.is_dedicated_turn && entry.turn_id == turn.id);
                if !is_dedicated_compaction {
                    active_turns.push(RawActiveTurnEntry {
                        thread_id,
                        turn_id: turn.id,
                        status: turn.status,
                        pending_requests: connection.requests.len(),
                    });
                }
            }
            for request in &connection.requests {
                let (kind, summary) = summarize_interaction_request(request);
                pending_interactions.push(RawPendingInteractionEntry {
                    thread_id,
                    turn_id: request.turn_id,
                    request_id: request.id,
                    kind,
                    summary,
                });
            }
        }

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
            if let Some(live) = state.live_turns.get(&thread_id) {
                active_turns.push(RawActiveTurnEntry {
                    thread_id,
                    turn_id: live.turn_id(),
                    status: live.status(),
                    pending_requests: 0,
                });
            }
        }

        for (thread_id, turn_id) in state
            .write_leases
            .all_queued()
            .into_iter()
            .chain(state.compactions.all_queued_post_compaction_turns())
        {
            active_turns.push(RawActiveTurnEntry {
                thread_id,
                turn_id,
                status: TurnStatus::Queued,
                pending_requests: 0,
            });
        }

        (active_turns, pending_interactions)
    }

    /// Batch-loads thread titles and providers off-lock via the pooled WAL reader.
    async fn load_thread_exit_labels(&self, ids: Vec<Uuid>) -> HashMap<Uuid, ThreadExitLabel> {
        if ids.is_empty() {
            return HashMap::new();
        }
        self.inner
            .store
            .read(move |store| {
                let mut labels = HashMap::with_capacity(ids.len());
                for thread_id in ids {
                    if let Ok(record) = store.thread(thread_id) {
                        labels.insert(
                            thread_id,
                            ThreadExitLabel {
                                title: record.title,
                                provider: record.provider.provider,
                            },
                        );
                    }
                }
                Ok(labels)
            })
            .await
            .unwrap_or_default()
    }

    /// Queries all sealed `ExitBlockerSource` instances outside the state lock and populates `summary`.
    fn populate_external_exit_entries(
        &self,
        summary: &mut RuntimeExitSummary,
        workspace_names: &HashMap<Uuid, String>,
    ) {
        if let Some(bindings) = self.inner.sibling_bindings.get() {
            for source in &bindings.exit_blocker_sources {
                source.collect_blockers(summary);
            }
        }
        for item in &mut summary.active_local_git_writes {
            if item.workspace_name.is_none() {
                item.workspace_name = workspace_names.get(&item.workspace_id).cloned();
            }
        }
        for item in &mut summary.active_terminals {
            if item.workspace_name.is_none() {
                item.workspace_name = workspace_names.get(&item.workspace_id).cloned();
            }
        }
        for item in &mut summary.active_git_deliveries {
            if item.workspace_name.is_none() {
                item.workspace_name = workspace_names.get(&item.workspace_id).cloned();
            }
        }
        for item in &mut summary.active_worktree_creations {
            if item.workspace_name.is_none() {
                item.workspace_name = workspace_names.get(&item.workspace_id).cloned();
            }
        }
    }

    /// Summarizes all currently active/queued turns and pending interaction requests across live connections.
    pub async fn exit_summary(&self) -> RuntimeExitSummary {
        let workspace_names: HashMap<Uuid, String> = self
            .inner
            .store
            .read(|store| store.list_workspaces())
            .await
            .unwrap_or_default()
            .into_iter()
            .map(|ws| (ws.id, ws.name))
            .collect();
        let (raw_turns, raw_interactions, raw_compactions, shutting_down) = {
            let state = self.inner.state.lock().await;
            let (turns, interactions) = Self::collect_raw_turn_and_interaction_entries(&state);
            let compactions = state.raw_active_compaction_entries();
            (turns, interactions, compactions, state.shutting_down)
        };

        let mut unique_ids = HashSet::new();
        for entry in &raw_turns {
            unique_ids.insert(entry.thread_id);
        }
        for entry in &raw_interactions {
            unique_ids.insert(entry.thread_id);
        }
        for entry in &raw_compactions {
            unique_ids.insert(entry.thread_id);
        }
        let labels = self
            .load_thread_exit_labels(unique_ids.into_iter().collect())
            .await;

        let active_turns = raw_turns
            .into_iter()
            .map(|entry| {
                let label = labels.get(&entry.thread_id);
                ActiveTurnSummary {
                    thread_id: entry.thread_id,
                    thread_title: label.and_then(|l| l.title.clone()),
                    provider: label.map(|l| l.provider.clone()).unwrap_or_default(),
                    turn_id: entry.turn_id,
                    status: entry.status,
                    pending_requests: entry.pending_requests,
                }
            })
            .collect();
        let pending_interactions = raw_interactions
            .into_iter()
            .map(|entry| {
                let label = labels.get(&entry.thread_id);
                PendingInteractionSummary {
                    thread_id: entry.thread_id,
                    thread_title: label.and_then(|l| l.title.clone()),
                    turn_id: entry.turn_id,
                    request_id: entry.request_id,
                    kind: entry.kind,
                    summary: entry.summary,
                }
            })
            .collect();
        let active_compactions = raw_compactions
            .into_iter()
            .map(|entry| {
                let label = labels.get(&entry.thread_id);
                ActiveCompactionSummary {
                    thread_id: entry.thread_id,
                    thread_title: label.and_then(|l| l.title.clone()),
                    provider: label.map(|l| l.provider.clone()).unwrap_or_default(),
                    turn_id: Some(entry.turn_id),
                    status: entry.status,
                }
            })
            .collect();

        let mut summary = RuntimeExitSummary {
            shutting_down,
            active_turns,
            pending_interactions,
            active_worktree_creations: Vec::new(),
            active_checkpoint_restores: Vec::new(),
            active_git_deliveries: Vec::new(),
            active_compactions,
            active_terminals: Vec::new(),
            active_local_git_writes: Vec::new(),
        };
        self.populate_external_exit_entries(&mut summary, &workspace_names);
        self.backfill_checkpoint_restore_titles(&mut summary, &labels)
            .await;
        summary
    }

    /// Asynchronously fills missing thread titles on `active_checkpoint_restores` off the Tokio worker.
    async fn backfill_checkpoint_restore_titles(
        &self,
        summary: &mut RuntimeExitSummary,
        labels: &HashMap<Uuid, ThreadExitLabel>,
    ) {
        let missing_restore_ids: Vec<Uuid> = summary
            .active_checkpoint_restores
            .iter()
            .filter(|item| item.thread_title.is_none() && !labels.contains_key(&item.thread_id))
            .map(|item| item.thread_id)
            .collect::<HashSet<_>>()
            .into_iter()
            .collect();
        let extra_labels = if missing_restore_ids.is_empty() {
            HashMap::new()
        } else {
            self.load_thread_exit_labels(missing_restore_ids).await
        };
        for item in &mut summary.active_checkpoint_restores {
            if item.thread_title.is_none() {
                item.thread_title = labels
                    .get(&item.thread_id)
                    .or_else(|| extra_labels.get(&item.thread_id))
                    .and_then(|label| label.title.clone());
            }
        }
    }

    /// Sends bounded shutdown signals to all live provider connections, aborting any waiter and
    /// underlying connection task still running past `deadline` so zero orphan tasks survive.
    pub(in crate::runtime) async fn await_graceful_connection_shutdown_with_deadline(
        connections: Vec<(
            tokio::sync::mpsc::Sender<ProviderCommand>,
            tokio::sync::watch::Receiver<()>,
            tokio::task::AbortHandle,
        )>,
        deadline: Duration,
    ) -> bool {
        let mut handles = Vec::with_capacity(connections.len());
        for (commands, mut closed, task_abort) in connections {
            let waiter = tokio::spawn(async move {
                let _ = tokio::time::timeout(
                    Duration::from_secs(2),
                    commands.send(ProviderCommand::Shutdown),
                )
                .await;
                let _ = closed.changed().await;
            });
            handles.push((waiter, task_abort));
        }
        let all_done = tokio::time::timeout(deadline, async {
            for (waiter, _) in &mut handles {
                let _ = waiter.await;
            }
        })
        .await
        .is_ok();
        if !all_done {
            for (waiter, task_abort) in handles {
                if !waiter.is_finished() {
                    waiter.abort();
                    task_abort.abort();
                }
            }
        }
        all_done
    }

    /// Force-settles any connection-attached or pre-dispatch turns remaining after shutdown timeout.
    fn force_settle_remaining_turns_on_shutdown(state: &mut State) -> ForcedShutdownSettlement {
        let mut forced_turns = 0usize;
        let mut drained_subagents = Vec::new();
        let remaining_threads: Vec<Uuid> = state.connections.keys().copied().collect();
        for thread_id in remaining_threads {
            let active_turn = state
                .connections
                .get(&thread_id)
                .and_then(|connection| connection.turn);
            state.close_requests(thread_id);
            if let Some(turn) = active_turn {
                let reason = if turn.status == TurnStatus::Starting {
                    INTERRUPTED_UNSTARTED_BY_EXIT_REASON
                } else {
                    INTERRUPTED_BY_EXIT_REASON
                };
                state.finish(
                    thread_id,
                    turn.id,
                    TurnStatus::Interrupted,
                    Some(reason.into()),
                    None,
                );
                forced_turns += 1;
            }
            let drained = state.drain_connection_subagents(thread_id);
            if !drained.is_empty() {
                drained_subagents.push((thread_id, drained));
            }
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
            state.finish(
                thread_id,
                turn_id,
                TurnStatus::Interrupted,
                Some(reason.into()),
                None,
            );
            forced_turns += 1;
        }
        state.pre_dispatch_turns.clear();
        state.abort_all_live_turn_timers();
        state.live_turns.clear();
        (forced_turns, drained_subagents)
    }

    /// Stops accepting new work, drains queued turns and pending interactions, runs registered
    /// sibling shutdown hooks, waits up to `RUNTIME_SHUTDOWN_DEADLINE` for active sessions to exit
    /// cleanly, and forcefully settles any remaining turns on timeout.
    pub async fn shutdown(&self) -> ShutdownOutcome {
        let (connections, initial_persist) = {
            let mut state = self.inner.state.lock().await;
            state.shutting_down = true;
            state.drain_compactions_on_shutdown();
            // Drain and settle every queued write turn first so releasing live leases never wakes waiters during exit.
            let queued = state.write_leases.drain_all_queued();
            let now_ms = now_epoch_millis();
            for entry in queued {
                state.set_status(
                    entry.thread_id,
                    entry.turn_id,
                    TurnStatusUpdate {
                        status: TurnStatus::Interrupted,
                        queue: None,
                        error: Some(INTERRUPTED_UNSTARTED_BY_EXIT_REASON.into()),
                        failure: None,
                        completed_at: Some(now_ms),
                    },
                );
            }
            let thread_ids: Vec<Uuid> = state.connections.keys().copied().collect();
            for thread_id in thread_ids {
                state.close_requests(thread_id);
            }
            let conns = state
                .connections
                .values()
                .map(|connection| {
                    (
                        connection.commands.clone(),
                        connection.closed.clone(),
                        connection.task_abort.clone(),
                    )
                })
                .collect::<Vec<_>>();
            (conns, state.take_persist_batch())
        };
        let _ = initial_persist.finish(&self.inner).await;

        // Cancel periodic maintenance and live timers immediately once shutdown begins.
        self.inner.shutdown_token.cancel();
        self.inner.task_tracker.close();

        // Run sibling shutdown hooks after `shutting_down = true` so no new mutations or watches can slip in.
        self.run_shutdown_hooks().await;
        self.inner.extensions.shutdown().await;

        let graceful = Self::await_graceful_connection_shutdown_with_deadline(
            connections,
            RUNTIME_SHUTDOWN_DEADLINE,
        )
        .await;
        let (forced_turns, drained_subagents, final_persist) = {
            let mut state = self.inner.state.lock().await;
            let (forced, drained) = Self::force_settle_remaining_turns_on_shutdown(&mut state);
            (forced, drained, state.take_persist_batch())
        };
        let _ = final_persist.finish(&self.inner).await;
        let now_ms = now_epoch_millis();
        for (thread_id, entries) in drained_subagents {
            settle_drained_connection_subagents(&self.inner, thread_id, entries, now_ms).await;
        }
        let _ = tokio::time::timeout(Duration::from_secs(2), self.inner.task_tracker.wait()).await;

        self.inner.usage.flush_quota_cache_on_shutdown().await;

        ShutdownOutcome {
            graceful: graceful && forced_turns == 0,
            forced_turns,
        }
    }

    /// Rejects mutating operations if runtime shutdown has begun.
    pub(crate) async fn ensure_not_shutting_down(&self) -> Result<(), RuntimeError> {
        self.inner.state.lock().await.ensure_not_shutting_down()
    }

    /// Exports a verified atomic binary snapshot of `agent.sqlite3` to `target_path`.
    pub async fn export_database_snapshot(
        &self,
        target_path: &std::path::Path,
    ) -> Result<u64, RuntimeError> {
        if self.inner.state.lock().await.shutting_down {
            return Err(crate::RuntimeCoreError::ShuttingDown.into());
        }
        let target_path = target_path.to_path_buf();
        self.inner
            .store
            .read(move |store| store.export_snapshot(&target_path))
            .await
    }

    /// Releases OS handles to `agent.sqlite3` after shutdown for Windows-safe cold replacement.
    pub async fn release_storage_handles(&self) -> Result<(), RuntimeError> {
        {
            let mut state = self.inner.state.lock().await;
            state.shutting_down = true;
        }
        self.inner.store.release_handles().await
    }

    /// Resolves the registered filesystem root path of `workspace_id`.
    pub(crate) async fn workspace_path(
        &self,
        workspace_id: Uuid,
    ) -> Result<std::path::PathBuf, RuntimeError> {
        self.inner
            .store
            .read(move |store| Ok(store.workspace(workspace_id)?.path))
            .await
    }

    /// Loads one persisted thread record annotated with live instance and execution-root availability.
    pub(crate) async fn thread_record(
        &self,
        thread_id: Uuid,
    ) -> Result<crate::model::Thread, RuntimeError> {
        {
            let state = self.inner.state.lock().await;
            state.ensure_thread_visible(thread_id)?;
        }
        let mut thread = self
            .inner
            .store
            .read(move |store| store.thread(thread_id))
            .await?;
        self.annotate_thread_instance_status(&mut thread);
        Ok(thread)
    }

    /// Batch-annotates `instance_deleted` and deduplicated off-worker `execution_root_available`
    /// status across `threads`, avoiding repeated synchronous `stat` calls on Tokio worker threads.
    pub(in crate::runtime) async fn annotate_threads_instance_status(
        &self,
        threads: &mut [crate::model::Thread],
    ) {
        let mut unique_roots: Vec<std::path::PathBuf> = Vec::new();
        let mut seen = HashSet::new();
        for thread in threads.iter() {
            if thread.provider.server_url.is_none() {
                let root = thread.execution_root().to_path_buf();
                if seen.insert(root.clone()) {
                    unique_roots.push(root);
                }
            }
        }
        let availability: HashMap<std::path::PathBuf, bool> = if unique_roots.is_empty() {
            HashMap::new()
        } else {
            tokio::task::spawn_blocking(move || {
                unique_roots
                    .into_iter()
                    .map(|root| {
                        let exists = root.is_dir();
                        (root, exists)
                    })
                    .collect()
            })
            .await
            .unwrap_or_default()
        };
        for thread in threads {
            thread.instance_deleted = !self
                .inner
                .instance_resolver
                .instance_exists(&thread.instance_id);
            thread.execution_root_available = if thread.provider.server_url.is_some() {
                true
            } else {
                availability
                    .get(thread.execution_root())
                    .copied()
                    .unwrap_or(false)
            };
        }
    }

    /// Marks `thread.instance_deleted` and live `thread.execution_root_available` status.
    pub(in crate::runtime) fn annotate_thread_instance_status(
        &self,
        thread: &mut crate::model::Thread,
    ) {
        thread.instance_deleted = !self
            .inner
            .instance_resolver
            .instance_exists(&thread.instance_id);
        thread.execution_root_available = if thread.provider.server_url.is_some() {
            true
        } else {
            thread.execution_root().is_dir()
        };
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
