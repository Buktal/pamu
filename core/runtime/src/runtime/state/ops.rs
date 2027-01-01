//! In-memory `State` turn-transition, delta-flushing, live-turn checkpoint batching,
//! provider dispatch, and interaction-closing operations.

use std::sync::Arc;

use pamu_provider_api::{ProviderCommand, TurnStatus};
use uuid::Uuid;

use crate::{
    RuntimeError,
    model::{Thread, ThreadChange, ThreadEvent},
    runtime::{
        activity::{WorkspaceHint, map_turn_status_to_activity},
        connection::ConnectionExecution,
    },
    storage::Store,
    support::now_epoch_millis,
    turn::live::LiveTurnState,
};

use super::inner::{
    ActiveTurn, CachedThreadMeta, CommittingTurnOverlay, OwnedTurnFlushBatch, PersistBatch,
    ProviderTurnDispatch, State, TurnStatusUpdate,
};

impl State {
    /// Takes all non-blockingly enqueued SQLite writes so the caller can await them after unlocking `State`.
    pub(in crate::runtime) fn take_persist_batch(&mut self) -> PersistBatch {
        std::mem::take(&mut self.pending_persist)
    }

    /// Enqueues a single ordered SQLite write onto `RuntimeInner::store`'s FIFO writer lane without blocking.
    pub(in crate::runtime) fn enqueue_store_write<F>(&mut self, f: F)
    where
        F: FnOnce(&mut Store) -> Result<(), RuntimeError> + Send + 'static,
    {
        if let Some(inner) = self.weak_inner.upgrade() {
            self.pending_persist.push(inner.store.enqueue_write(f));
        }
    }

    /// Caches hot metadata for `thread` in the bounded `thread_meta` LRU without touching SQLite.
    pub(in crate::runtime) fn cache_thread_meta(&mut self, thread: &Thread) {
        self.thread_meta
            .put(thread.id, CachedThreadMeta::from_thread(thread));
    }

    /// Seeds `thread_seqs` with `db_seq` while never regressing an already higher in-memory sequence.
    pub(in crate::runtime) fn seed_thread_seq(&mut self, thread_id: Uuid, db_seq: i64) -> i64 {
        let entry = self.thread_seqs.entry(thread_id).or_insert(db_seq);
        if db_seq > *entry {
            *entry = db_seq;
        }
        *entry
    }

    /// Removes one committed turn snapshot from `committing_turns` once its SQLite write finishes.
    pub(in crate::runtime) fn clear_committing_turn(&mut self, thread_id: Uuid, turn_id: Uuid) {
        if let Some(entries) = self.committing_turns.get_mut(&thread_id) {
            entries.retain(|entry| entry.turn.id != turn_id);
            if entries.is_empty() {
                self.committing_turns.remove(&thread_id);
            }
        }
    }

    /// Aborts and removes any pending streaming timers armed for `thread_id`.
    pub(in crate::runtime) fn abort_live_turn_timers(&mut self, thread_id: Uuid) {
        if let Some(mut timers) = self.live_turn_timers.remove(&thread_id) {
            timers.abort_all();
        }
    }

    /// Aborts and clears all pending streaming timers across all threads.
    pub(in crate::runtime) fn abort_all_live_turn_timers(&mut self) {
        for (_, mut timers) in self.live_turn_timers.drain() {
            timers.abort_all();
        }
    }

    /// Rejects mutating operations once runtime shutdown has begun.
    pub(in crate::runtime) fn ensure_not_shutting_down(&self) -> Result<(), RuntimeError> {
        if self.shutting_down {
            return Err(RuntimeError::Core(
                crate::error::RuntimeCoreError::ShuttingDown,
            ));
        }
        Ok(())
    }

    /// Rejects reads or mutations against a thread currently undergoing hard deletion.
    pub(in crate::runtime) fn ensure_thread_visible(
        &self,
        thread_id: Uuid,
    ) -> Result<(), RuntimeError> {
        if self.deleting_threads.contains(&thread_id) {
            return Err(RuntimeError::Core(
                crate::error::RuntimeCoreError::ThreadNotFound,
            ));
        }
        Ok(())
    }

    /// Rejects mutating operations when the runtime is shutting down or the thread is being deleted.
    pub(in crate::runtime) fn ensure_thread_mutable(
        &self,
        thread_id: Uuid,
    ) -> Result<(), RuntimeError> {
        self.ensure_not_shutting_down()?;
        self.ensure_thread_visible(thread_id)
    }

    /// Returns the authoritative in-memory monotonic sequence number for `thread_id`.
    pub(in crate::runtime) fn current_seq(&self, thread_id: Uuid) -> i64 {
        self.thread_seqs.get(&thread_id).copied().unwrap_or(0)
    }

    /// Commits a pre-persisted metadata sequence update into memory and broadcasts it to live subscribers.
    pub(in crate::runtime) fn publish_metadata_update(
        &mut self,
        thread_id: Uuid,
        next_seq: i64,
        change: ThreadChange,
    ) {
        self.thread_seqs.insert(thread_id, next_seq);
        if let Some(subscribers) = self.subscriptions.get(&thread_id) {
            let _ = subscribers.send(ThreadEvent {
                seq: next_seq,
                change,
            });
        }
    }

    /// Advances the thread's in-memory `seq` and broadcasts one change to live subscribers without writing SQLite.
    pub(in crate::runtime) fn broadcast_change(
        &mut self,
        thread_id: Uuid,
        change: ThreadChange,
    ) -> i64 {
        let next_seq = self.current_seq(thread_id) + 1;
        self.thread_seqs.insert(thread_id, next_seq);
        if let Some(subscribers) = self.subscriptions.get(&thread_id) {
            let _ = subscribers.send(ThreadEvent {
                seq: next_seq,
                change,
            });
        }
        next_seq
    }

    /// Flushes all coalesced in-memory deltas for `thread_id` to live subscribers without committing SQLite.
    pub(in crate::runtime) fn flush_pending_deltas(&mut self, thread_id: Uuid) {
        let changes = match self.live_turns.get_mut(&thread_id) {
            Some(live) if live.has_pending_deltas() => live.drain_pending_changes(),
            _ => return,
        };
        for change in changes {
            self.broadcast_change(thread_id, change);
        }
    }

    /// Enqueues persistence of the live turn's dirty response, items, optional plan, and current `seq`.
    pub(in crate::runtime) fn enqueue_persist_live_turn(&mut self, thread_id: Uuid) {
        let seq = self.current_seq(thread_id);
        let now_ms = now_epoch_millis();
        let Some(live) = self.live_turns.get_mut(&thread_id) else {
            return;
        };
        if !live.is_dirty_for_disk() {
            return;
        }
        let dirty_items = live.collect_dirty_items();
        let owned = {
            let cp = live.as_checkpoint(&dirty_items);
            let turn_id = cp.turn_id;
            let status = cp.status;
            let error = cp.error.map(str::to_string);
            let failure = cp.failure.cloned();
            let completed_at = cp.completed_at;
            let plan = cp.plan.cloned();
            OwnedTurnFlushBatch {
                turn_id,
                status,
                error,
                failure,
                completed_at,
                items: dirty_items,
                plan,
            }
        };
        live.mark_persisted();
        self.enqueue_store_write(move |store| {
            let batch = owned.as_flush_batch();
            store.persist_turn_checkpoint(thread_id, &batch, seq, now_ms)
        });
    }

    /// Updates a turn's status and terminal metadata, broadcasting `TurnState` and
    /// enqueuing its atomic SQLite checkpoint onto the FIFO writer lane.
    pub(in crate::runtime) fn set_status(
        &mut self,
        thread_id: Uuid,
        turn_id: Uuid,
        update: TurnStatusUpdate,
    ) {
        let TurnStatusUpdate {
            status,
            error,
            failure,
            completed_at,
        } = update;
        let matches_live = self
            .live_turns
            .get(&thread_id)
            .is_some_and(|live| live.turn_id() == turn_id);
        if matches_live && let Some(live) = self.live_turns.get_mut(&thread_id) {
            live.apply_status(status, error.clone(), failure.clone(), completed_at);
        }
        let seq = self.broadcast_change(
            thread_id,
            ThreadChange::TurnState {
                turn_id,
                status,
                error: error.clone(),
                failure: failure.clone(),
                completed_at,
            },
        );
        if matches_live {
            self.enqueue_persist_live_turn(thread_id);
        } else {
            let now_ms = now_epoch_millis();
            let owned = OwnedTurnFlushBatch {
                turn_id,
                status,
                error,
                failure,
                completed_at,
                items: Vec::new(),
                plan: None,
            };
            self.enqueue_store_write(move |store| {
                let batch = owned.as_flush_batch();
                store.persist_turn_checkpoint(thread_id, &batch, seq, now_ms)
            });
        }
        if status.is_terminal() && matches_live {
            if let Some(removed) = self.live_turns.remove(&thread_id) {
                let plan = removed.latest_plan().cloned();
                self.committing_turns
                    .entry(thread_id)
                    .or_default()
                    .push(CommittingTurnOverlay {
                        turn: removed.to_snapshot_turn(),
                        plan,
                    });
                self.pending_persist
                    .track_committed_turn(thread_id, turn_id);
            }
            self.abort_live_turn_timers(thread_id);
        }
        if let Some(connection) = self.connections.get_mut(&thread_id) {
            if status.is_terminal() {
                if connection.turn.is_some_and(|turn| turn.id == turn_id) {
                    connection.turn = None;
                }
            } else {
                connection.turn = Some(ActiveTurn {
                    id: turn_id,
                    status,
                });
            }
        }
        let mapped_activity = map_turn_status_to_activity(status);
        if status.is_terminal() {
            self.emit_thread_settled_or_running(
                thread_id,
                Some(turn_id),
                mapped_activity,
                completed_at,
            );
        } else {
            self.emit_thread_activity(
                thread_id,
                WorkspaceHint::Unknown,
                Some(turn_id),
                mapped_activity,
                completed_at,
            );
        }
    }

    /// Sends a `Starting` turn to its thread's provider connection, spawning or restarting the
    /// connection using pre-resolved `workspace_trust` (zero blocking I/O under `Mutex<State>`).
    /// Returns `false` if dispatching failed immediately and the turn was settled as `Failed`.
    pub(in crate::runtime) fn dispatch_turn_to_provider(
        &mut self,
        dispatch: ProviderTurnDispatch,
    ) -> bool {
        let ProviderTurnDispatch {
            thread_id,
            turn_id,
            record,
            runtime_launch,
            provider,
            mut input,
            workspace_trust,
            repo_root_key,
            db_pending_handoff,
        } = dispatch;
        self.cache_thread_meta(&record);
        self.consume_pending_handoff_for_dispatch(
            thread_id,
            turn_id,
            &mut input,
            db_pending_handoff,
        );
        input.prompt = super::prompt_quotes::project_prompt_quotes_for_provider(&input.prompt);
        let execution = ConnectionExecution {
            permission_mode: input.permission_mode,
            model_id: input.model_id.clone(),
            reasoning_effort: input.reasoning_effort.clone(),
            allow_hot_switch: true,
            repo_root_key,
        };
        let connection = self.ensure_ready_provider_connection(
            thread_id,
            &record,
            execution,
            runtime_launch,
            Arc::clone(&provider),
            workspace_trust,
        );
        connection.turn = Some(ActiveTurn {
            id: turn_id,
            status: TurnStatus::Starting,
        });
        let commands = connection.commands.clone();
        match commands.try_send(ProviderCommand::Start { turn_id, input }) {
            Ok(()) => true,
            Err(err) => {
                if matches!(err, tokio::sync::mpsc::error::TrySendError::Closed(_)) {
                    self.connections.remove(&thread_id);
                }
                self.finish(
                    thread_id,
                    turn_id,
                    TurnStatus::Failed,
                    Some("Provider 连接已断开".into()),
                    None,
                );
                false
            }
        }
    }

    /// Closes one pending interaction request, broadcasts `InteractionClosed`, and enqueues persistence.
    pub(in crate::runtime) fn close_request(&mut self, thread_id: Uuid, request_id: Uuid) {
        if let Some(connection) = self.connections.get_mut(&thread_id)
            && let Some(index) = connection
                .requests
                .iter()
                .position(|request| request.id == request_id)
        {
            connection.requests.remove(index);
            self.flush_pending_deltas(thread_id);
            let seq =
                self.broadcast_change(thread_id, ThreadChange::InteractionClosed { request_id });
            if self
                .live_turns
                .get(&thread_id)
                .is_some_and(LiveTurnState::is_dirty_for_disk)
            {
                self.enqueue_persist_live_turn(thread_id);
            } else {
                let now_ms = now_epoch_millis();
                self.enqueue_store_write(move |store| {
                    store.persist_seq_only(thread_id, seq, now_ms)
                });
            }
            let active_turn_id = self
                .connections
                .get(&thread_id)
                .and_then(|connection| connection.turn)
                .map(|turn| turn.id)
                .or_else(|| self.live_turns.get(&thread_id).map(|live| live.turn_id()));
            let next_status = if self.has_continuing_activity(thread_id) {
                crate::host_contracts::ThreadActivityStatus::Running
            } else {
                crate::host_contracts::ThreadActivityStatus::Idle
            };
            self.emit_thread_activity(
                thread_id,
                WorkspaceHint::Unknown,
                active_turn_id,
                next_status,
                None,
            );
        }
    }

    /// Applies a provider `SteerAccepted` or `SteerRejected` receipt onto the active live turn.
    pub(in crate::runtime) fn receive_steer_event(
        &mut self,
        thread_id: Uuid,
        turn_id: Uuid,
        steer_id: Uuid,
        accepted: bool,
        reason: Option<String>,
        now_ms: i64,
    ) {
        let updated = self
            .live_turns
            .get_mut(&thread_id)
            .filter(|live| live.turn_id() == turn_id)
            .and_then(|live| live.settle_user_steer(steer_id, accepted, reason, now_ms, false));
        if let Some(item) = updated {
            self.broadcast_change(thread_id, ThreadChange::TurnItemUpserted { turn_id, item });
            self.enqueue_persist_live_turn(thread_id);
        }
    }

    /// Rejects a pending steer whose command failed to reach the provider and strips rolled-back attachments.
    pub(in crate::runtime) fn reject_unsent_steer(
        &mut self,
        thread_id: Uuid,
        turn_id: Uuid,
        steer_id: Uuid,
        reason: String,
        now_ms: i64,
    ) {
        let updated = self
            .live_turns
            .get_mut(&thread_id)
            .filter(|live| live.turn_id() == turn_id)
            .and_then(|live| live.settle_user_steer(steer_id, false, Some(reason), now_ms, true));
        if let Some(item) = updated {
            self.broadcast_change(thread_id, ThreadChange::TurnItemUpserted { turn_id, item });
            self.enqueue_persist_live_turn(thread_id);
        }
    }

    /// Updates bounded per-instance passive failure diagnostics when a turn settles.
    pub(in crate::runtime) fn record_instance_finish_failure(
        &self,
        thread_id: Uuid,
        status: TurnStatus,
        failure_detail: Option<&pamu_provider_api::FailureDetail>,
        now_ms: i64,
    ) {
        if let (Some(inner), Some(instance_id)) =
            (self.weak_inner.upgrade(), self.known_instance_id(thread_id))
        {
            inner.usage.record_instance_finish_failure(
                instance_id,
                thread_id,
                status,
                failure_detail,
                now_ms,
            );
        }
    }

    /// Closes all pending interaction requests currently open on `thread_id`.
    pub(in crate::runtime) fn close_requests(&mut self, thread_id: Uuid) {
        let request_ids = self
            .connections
            .get(&thread_id)
            .map(|connection| {
                connection
                    .requests
                    .iter()
                    .map(|request| request.id)
                    .collect::<Vec<_>>()
            })
            .unwrap_or_default();
        for request_id in request_ids {
            self.close_request(thread_id, request_id);
        }
    }
}

/// Spawns a cancellable delayed timer task tracked by `RuntimeInner` when available.
pub(in crate::runtime) fn spawn_cancellable_timer(
    weak_inner: &std::sync::Weak<super::RuntimeInner>,
    delay: std::time::Duration,
    on_fire: impl std::future::Future<Output = ()> + Send + 'static,
) -> tokio::task::AbortHandle {
    let controls = weak_inner
        .upgrade()
        .map(|i| (i.shutdown_token.clone(), i.task_tracker.clone()));
    let token = controls.as_ref().map(|(t, _)| t.clone());
    let fut = async move {
        if let Some(tok) = token {
            tokio::select! {
                biased;
                _ = tok.cancelled() => return,
                _ = tokio::time::sleep(delay) => {}
            }
        } else {
            tokio::time::sleep(delay).await;
        }
        on_fire.await;
    };
    match controls {
        Some((_, tracker)) => tokio::spawn(tracker.track_future(fut)).abort_handle(),
        None => tokio::spawn(fut).abort_handle(),
    }
}
