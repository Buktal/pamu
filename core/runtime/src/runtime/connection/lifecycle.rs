//! Provider connection creation, hot-switch / restart decisions, tracked abortable spawning,
//! and idle connection reclamation shared by normal turns, compactions, and maintenance tasks.

use std::{collections::HashMap, path::PathBuf, sync::Arc, time::Duration};

use pamu_provider_api::{
    PermissionMode, ProviderAdapter, ProviderCommand, ResolvedProviderLaunch,
    ResolvedRuntimeContext, SessionContext, SessionMcpPolicy, SubagentStatus,
};
use tokio::sync::{mpsc, watch};
use uuid::Uuid;

use crate::{
    model::Thread,
    runtime::{
        AgentRuntime,
        state::{ActiveTurn, Connection, RuntimeInner, State},
    },
    support::now_epoch_millis,
};

use super::{
    session::{ConnectionTask, run_connection, teardown_provider_connection},
    subagents::settle_drained_connection_subagents,
};

/// Computes the canonical repository root key off the async executor, logging on join errors
/// and falling back to normalized identity key so workspace command rules never silently disable.
pub(in crate::runtime) async fn resolve_repo_root_key_off_lock(workspace: PathBuf) -> String {
    let fallback =
        crate::workspace::normalize_stored_path_identity_key(&workspace.to_string_lossy());
    match tokio::task::spawn_blocking(move || {
        crate::workspace::resolve_canonical_repo_root_key(&workspace)
    })
    .await
    {
        Ok(key) => key,
        Err(err) => {
            log::warn!(
                target: "pamu::runtime",
                "resolve_canonical_repo_root_key join failed; using normalized path fallback: {err}"
            );
            fallback
        }
    }
}

/// Detached provider connection handle and drained non-terminal subagents settled outside `Mutex<State>`.
pub(in crate::runtime) struct DetachedConnection {
    thread_id: Uuid,
    connection: Option<(
        Option<ActiveTurn>,
        mpsc::Sender<ProviderCommand>,
        watch::Receiver<()>,
    )>,
    drained_subagents: Vec<(Uuid, String, SubagentStatus)>,
}

impl DetachedConnection {
    /// Returns whether a live provider connection was actually removed from `State::connections`.
    pub(in crate::runtime) fn has_connection(&self) -> bool {
        self.connection.is_some()
    }

    /// Settles drained subagent summaries and tears down the detached connection either inline or in the background.
    pub(in crate::runtime) async fn settle_and_teardown(
        self,
        inner: &Arc<RuntimeInner>,
        now_ms: i64,
        background_teardown: bool,
    ) {
        settle_drained_connection_subagents(inner, self.thread_id, self.drained_subagents, now_ms)
            .await;
        if let Some((turn, commands, closed)) = self.connection {
            inner.revoke_internal_mcp_token(self.thread_id);
            if background_teardown {
                let _ = inner.spawn_tracked(teardown_provider_connection(turn, commands, closed));
            } else {
                teardown_provider_connection(turn, commands, closed).await;
            }
        }
    }
}

impl State {
    /// Drains non-terminal subagents and removes any idle provider connection for `thread_id`.
    /// Non-idle connections are marked `needs_restart` instead of removed so active turns are
    /// never stranded when connection teardown exits.
    pub(in crate::runtime) fn detach_connection(&mut self, thread_id: Uuid) -> DetachedConnection {
        if self.connections.contains_key(&thread_id) && !self.is_connection_idle(thread_id) {
            if let Some(conn) = self.connections.get_mut(&thread_id) {
                conn.needs_restart = true;
            }
            return DetachedConnection {
                thread_id,
                connection: None,
                drained_subagents: Vec::new(),
            };
        }
        let drained_subagents = self.drain_connection_subagents(thread_id);
        let connection = self
            .connections
            .remove(&thread_id)
            .map(|conn| (conn.turn, conn.commands, conn.closed));
        DetachedConnection {
            thread_id,
            connection,
            drained_subagents,
        }
    }
}

/// Per-turn execution configuration applied when spawning or updating a provider connection.
pub(in crate::runtime) struct ConnectionExecution {
    pub permission_mode: PermissionMode,
    pub model_id: Option<String>,
    pub reasoning_effort: Option<String>,
    pub allow_hot_switch: bool,
    pub repo_root_key: String,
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
        workspace_trust: SessionMcpPolicy,
    ) -> &mut Connection {
        let weak_inner = self.weak_inner.clone();
        let capabilities = provider.description().capabilities;
        let ConnectionExecution {
            permission_mode,
            model_id,
            reasoning_effort,
            repo_root_key,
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
                native_session_id: record.native_session_id.clone(),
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
            let task_abort = weak_inner
                .upgrade()
                .and_then(|inner| inner.spawn_tracked_abortable(connection_future));
            Connection {
                generation,
                commands,
                closed,
                task_abort,
                turn: None,
                requests: Vec::new(),
                provider_launch: cached_launch,
                workspace,
                repo_root_key,
                thread_origin: record.origin,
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
        workspace_trust: &SessionMcpPolicy,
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
        workspace_trust: SessionMcpPolicy,
    ) -> &mut Connection {
        let should_restart = !self.has_active_subagents(thread_id)
            && self.connections.get(&thread_id).is_some_and(|conn| {
                Self::should_restart_connection(conn, &runtime_launch, &workspace_trust, &execution)
            });
        if should_restart && let Some(stale) = self.connections.remove(&thread_id) {
            let teardown = teardown_provider_connection(None, stale.commands, stale.closed);
            if let Some(inner) = self.weak_inner.upgrade() {
                let _ = inner.spawn_tracked(teardown);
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
}

impl AgentRuntime {
    /// Reclaims idle provider connections older than `max_idle`, preserving any connection with
    /// blocking work and retaining sequence counters for every occupied or subscribed thread.
    #[doc(hidden)]
    pub async fn reclaim_idle_connections(&self, max_idle: Duration) -> usize {
        let now = std::time::Instant::now();
        let stale = {
            let mut state = self.inner.state.lock().await;
            let candidate_ids: Vec<Uuid> = state
                .connections
                .iter()
                .filter(|&(thread_id, conn)| {
                    now.saturating_duration_since(conn.last_activity_at) >= max_idle
                        && state.is_connection_idle(*thread_id)
                })
                .map(|(&thread_id, _)| thread_id)
                .collect();
            let mut removed = Vec::with_capacity(candidate_ids.len());
            for thread_id in candidate_ids {
                let detached = state.detach_connection(thread_id);
                if detached.has_connection() {
                    removed.push(detached);
                }
            }
            state.subscriptions.retain(|_, tx| tx.receiver_count() > 0);
            let keep_ids: Vec<Uuid> = state
                .thread_seqs
                .keys()
                .copied()
                .filter(|id| {
                    state.thread_work_status(*id).has_any_blocking_work()
                        || state.connections.contains_key(id)
                        || state.live_turns.contains_key(id)
                        || state.committing_turns.contains_key(id)
                        || state.subscriptions.contains_key(id)
                })
                .collect();
            let keep_set: std::collections::HashSet<Uuid> = keep_ids.into_iter().collect();
            state.thread_seqs.retain(|id, _| keep_set.contains(id));
            removed
        };
        let count = stale.len();
        let now_ms = now_epoch_millis();
        for detached in stale {
            detached
                .settle_and_teardown(&self.inner, now_ms, true)
                .await;
        }
        count
    }
}
