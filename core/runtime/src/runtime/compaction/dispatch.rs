//! Provider dispatch and 180s/15s watchdog enforcement for dedicated context compaction turns.
//! Reuses `State::ensure_ready_provider_connection` so compaction and normal turns share a single
//! hot-switch and restart decision path with zero blocking I/O under `Mutex<State>`.

use std::{
    collections::HashMap,
    sync::{Arc, Weak},
    time::Duration,
};

use pamu_provider_api::{
    CompactionTrigger, PermissionMode, ProviderAdapter, ProviderCommand, ResolvedProviderLaunch,
    ResolvedRuntimeContext, SessionContext, TurnStatus, WorkspaceSessionTrustPolicy,
};
use tokio::{
    sync::{mpsc, watch},
    time::{Instant, sleep_until},
};
use uuid::Uuid;

use crate::{
    model::{Thread, ThreadChange},
    runtime::{
        connection::{
            ConnectionTask, run_connection, stop_watchdog_after, teardown_provider_connection,
        },
        state::{ActiveTurn, Connection, RuntimeInner, State, TurnStatusUpdate},
    },
    session_ops::CompactionStatus,
    support::now_epoch_millis,
};

use super::{ActiveCompaction, CompactionDispatchContext};

/// Per-turn execution configuration applied when spawning or updating a provider connection.
pub(in crate::runtime) struct ConnectionExecution {
    pub permission_mode: PermissionMode,
    pub model_id: Option<String>,
    pub reasoning_effort: Option<String>,
    pub allow_hot_switch: bool,
}

impl State {
    /// Ensures a live provider connection matching `execution`, `runtime_launch`, and `workspace_trust` exists,
    /// spawning a fresh connection preserving `native_session` if absent and updating applied execution tracking.
    pub(in crate::runtime) fn ensure_provider_connection(
        &mut self,
        thread_id: Uuid,
        record: &Thread,
        execution: ConnectionExecution,
        runtime_launch: ResolvedProviderLaunch,
        provider: Arc<dyn ProviderAdapter>,
        workspace_trust: WorkspaceSessionTrustPolicy,
    ) -> &mut Connection {
        let weak_inner = self.weak_inner.clone();
        let capabilities = provider.description().capabilities;
        let ConnectionExecution {
            permission_mode,
            model_id,
            reasoning_effort,
            ..
        } = execution;
        let mut inserted_new = false;
        let connection = self.connections.entry(thread_id).or_insert_with(|| {
            inserted_new = true;
            let generation = Uuid::new_v4();
            let (commands, rx) = mpsc::channel(64);
            let (close_signal, closed) = watch::channel(());
            let cached_launch =
                runtime_launch
                    .spec
                    .sanitized()
                    .with_runtime(ResolvedRuntimeContext {
                        config_fingerprint: runtime_launch.runtime.config_fingerprint.clone(),
                        ..ResolvedRuntimeContext::default()
                    });
            let mut active_secret_values = runtime_launch.runtime.secret_values.clone();
            for server in &workspace_trust.external_mcp_servers {
                active_secret_values.extend(server.secret_values.iter().cloned());
            }
            let workspace = record.execution_root().to_path_buf();
            let context = SessionContext {
                launch: runtime_launch,
                workspace: workspace.clone(),
                native_session: record.native_session.clone(),
                permission_mode,
                model_id: model_id.clone(),
                reasoning_effort: reasoning_effort.clone(),
                workspace_trust: workspace_trust.clone(),
            };
            let connection_future = run_connection(ConnectionTask {
                runtime: weak_inner.clone(),
                thread_id,
                generation,
                provider,
                context,
                input: rx,
                _close_signal: close_signal,
            });
            let task_abort = match weak_inner.upgrade() {
                Some(inner) => inner.task_tracker.spawn(connection_future).abort_handle(),
                None => tokio::spawn(connection_future).abort_handle(),
            };
            Connection {
                generation,
                commands,
                closed,
                task_abort,
                turn: None,
                requests: Vec::new(),
                provider_launch: cached_launch,
                workspace,
                negotiated_capabilities: None,
                active_secret_values,
                supports_hot_switch_model: capabilities.hot_switch_model,
                supports_hot_switch_permission: capabilities.hot_switch_permission,
                applied_permission_mode: permission_mode,
                applied_model_id: model_id.clone(),
                applied_reasoning_effort: reasoning_effort.clone(),
                applied_workspace_trust: workspace_trust,
                needs_restart: false,
                last_activity_at: std::time::Instant::now(),
                subagent_states: HashMap::new(),
                notices: Vec::new(),
            }
        });
        if inserted_new {
            connection.needs_restart = false;
        } else {
            if connection.supports_hot_switch_permission {
                connection.applied_permission_mode = permission_mode;
            }
            if connection.supports_hot_switch_model {
                connection.applied_model_id = model_id;
                connection.applied_reasoning_effort = reasoning_effort;
            }
        }
        connection.last_activity_at = std::time::Instant::now();
        connection
    }

    /// Returns `true` when an idle thread connection must be restarted before dispatching the next
    /// turn (`execution.allow_hot_switch = true`) or dedicated compaction (`false`).
    pub(in crate::runtime) fn should_restart_connection(
        conn: &Connection,
        runtime_launch: &ResolvedProviderLaunch,
        workspace_trust: &WorkspaceSessionTrustPolicy,
        execution: &ConnectionExecution,
    ) -> bool {
        let fingerprint_changed = conn.provider_launch.runtime.config_fingerprint
            != runtime_launch.runtime.config_fingerprint;
        let model_changed = conn.applied_model_id != execution.model_id
            || conn.applied_reasoning_effort != execution.reasoning_effort;
        let permission_changed = conn.applied_permission_mode != execution.permission_mode;
        let execution_requires_restart = if execution.allow_hot_switch {
            (!conn.supports_hot_switch_model && model_changed)
                || (!conn.supports_hot_switch_permission && permission_changed)
        } else {
            model_changed || permission_changed
        };
        conn.turn.is_none()
            && (conn.needs_restart
                || fingerprint_changed
                || conn.workspace_trust_differs(workspace_trust)
                || execution_requires_restart)
    }

    /// Ensures a live provider connection matches `execution`, `runtime_launch`, and pre-resolved
    /// `workspace_trust`, tearing down and recreating any idle connection that requires restart.
    pub(in crate::runtime) fn ensure_ready_provider_connection(
        &mut self,
        thread_id: Uuid,
        record: &Thread,
        execution: ConnectionExecution,
        runtime_launch: ResolvedProviderLaunch,
        provider: Arc<dyn ProviderAdapter>,
        workspace_trust: WorkspaceSessionTrustPolicy,
    ) -> &mut Connection {
        let should_restart = !self.has_active_subagents(thread_id)
            && self.connections.get(&thread_id).is_some_and(|conn| {
                Self::should_restart_connection(conn, &runtime_launch, &workspace_trust, &execution)
            });
        if should_restart && let Some(stale) = self.connections.remove(&thread_id) {
            let teardown = teardown_provider_connection(None, stale.commands, stale.closed);
            match self.weak_inner.upgrade() {
                Some(inner) => {
                    inner.task_tracker.spawn(teardown);
                }
                None => {
                    tokio::spawn(teardown);
                }
            }
        }
        self.ensure_provider_connection(
            thread_id,
            record,
            execution,
            runtime_launch,
            provider,
            workspace_trust,
        )
    }

    /// Dispatches a dedicated `TurnKind::Compaction` turn to the thread's provider connection
    /// using the unified `ensure_ready_provider_connection` seam and arms its timeout watchdog.
    pub(in crate::runtime) fn dispatch_compaction_to_provider(
        &mut self,
        turn_id: Uuid,
        dispatch: CompactionDispatchContext,
    ) -> bool {
        let CompactionDispatchContext {
            thread_id,
            record,
            runtime_launch,
            provider,
            workspace_trust,
            trigger,
            custom_instructions,
            timeout: timeout_duration,
        } = dispatch;
        self.cache_thread_meta(&record);
        let execution = ConnectionExecution {
            permission_mode: record.permission_mode,
            model_id: record.model_id.clone(),
            reasoning_effort: record.reasoning_effort.clone(),
            allow_hot_switch: false,
        };
        let connection = self.ensure_ready_provider_connection(
            thread_id,
            &record,
            execution,
            runtime_launch,
            provider,
            workspace_trust,
        );
        let generation = connection.generation;
        connection.turn = Some(ActiveTurn {
            id: turn_id,
            status: TurnStatus::Starting,
        });
        let commands = connection.commands.clone();

        let watchdog = compaction_timeout_watchdog(
            self.weak_inner.clone(),
            thread_id,
            generation,
            turn_id,
            timeout_duration,
        );
        let timeout_handle = match self.weak_inner.upgrade() {
            Some(inner) => inner.task_tracker.spawn(watchdog).abort_handle(),
            None => tokio::spawn(watchdog).abort_handle(),
        };
        self.compactions.active.insert(
            thread_id,
            ActiveCompaction {
                turn_id,
                trigger,
                is_dedicated_turn: true,
                saw_usage_update: false,
                timed_out: false,
                timeout_handle: Some(timeout_handle),
            },
        );

        let send_ok = commands
            .try_send(ProviderCommand::Compact {
                turn_id,
                custom_instructions,
            })
            .is_ok();
        if !send_ok {
            self.finish(
                thread_id,
                turn_id,
                TurnStatus::Failed,
                Some("Provider 连接已断开".into()),
                None,
            );
            return false;
        }
        true
    }
}

/// Enforces the 180-second wall-clock compaction timeout by marking failure, sending `Interrupt`,
/// and arming the 15-second interrupt watchdog to reclaim a hung provider subprocess.
async fn compaction_timeout_watchdog(
    weak_inner: Weak<RuntimeInner>,
    thread_id: Uuid,
    generation: Uuid,
    turn_id: Uuid,
    timeout_duration: Duration,
) {
    sleep_until(Instant::now() + timeout_duration).await;
    let Some(inner) = weak_inner.upgrade() else {
        return;
    };
    let persist = {
        let mut state = inner.state.lock().await;
        let still_active = state
            .connections
            .get(&thread_id)
            .filter(|conn| conn.generation == generation)
            .and_then(|conn| conn.turn)
            .is_some_and(|turn| {
                turn.id == turn_id
                    && turn.status != TurnStatus::Stopping
                    && !turn.status.is_terminal()
            });
        if !still_active {
            return;
        }

        let timeout_secs = timeout_duration.as_secs().max(1);
        let timeout_msg = format!("上下文压缩超时（超过 {timeout_secs} 秒），已中止");
        let now_ms = now_epoch_millis();
        if let Some(active) = state.compactions.active.get_mut(&thread_id)
            && active.turn_id == turn_id
        {
            active.timed_out = true;
        }
        let trigger = state
            .compactions
            .active
            .get(&thread_id)
            .map(|entry| entry.trigger)
            .unwrap_or(CompactionTrigger::Manual);
        if let Some(item) = state.live_turns.get_mut(&thread_id).map(|live| {
            live.fail_compaction_item(
                trigger,
                CompactionStatus::Failed,
                Some(timeout_msg.clone()),
                now_ms,
            )
        }) {
            state.flush_pending_deltas(thread_id);
            state.broadcast_change(thread_id, ThreadChange::TurnItemUpserted { turn_id, item });
            state.enqueue_persist_live_turn(thread_id);
        }

        let commands = state
            .connections
            .get(&thread_id)
            .map(|conn| conn.commands.clone());
        state.close_requests(thread_id);
        state.set_status(
            thread_id,
            turn_id,
            TurnStatusUpdate {
                status: TurnStatus::Stopping,
                queue: None,
                error: Some(timeout_msg.clone()),
                failure: None,
                completed_at: None,
            },
        );
        let interrupt_sent =
            commands.is_some_and(|tx| tx.try_send(ProviderCommand::Interrupt { turn_id }).is_ok());
        if !interrupt_sent {
            state.finish(
                thread_id,
                turn_id,
                TurnStatus::Failed,
                Some(timeout_msg),
                None,
            );
        } else {
            inner.task_tracker.spawn(stop_watchdog_after(
                weak_inner,
                thread_id,
                generation,
                turn_id,
                inner.options.compaction.interrupt_watchdog,
            ));
        }
        state.take_persist_batch()
    };
    let _ = persist.finish(&inner).await;
}
