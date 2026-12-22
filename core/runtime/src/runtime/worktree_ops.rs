//! Runtime-side worktree and execution-root helpers on `AgentRuntime`: branch synchronization,
//! post-rebuild thread rebinding, idle provider subprocess teardown before directory removal,
//! thread reverse lookup, and deduplicated execution-root activity inspection.

use std::{collections::HashSet, path::Path};

use pamu_provider_api::TurnStatus;
use uuid::Uuid;

use crate::{
    RuntimeError, model::Thread, support::now_epoch_millis, workspace::normalize_identity_key,
};

use super::{AgentRuntime, connection, state::State};

/// Thread-level activity summaries blocking removal of one worktree execution root.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(crate) struct ExecutionRootThreadBlockers {
    pub active_turns: Vec<String>,
    pub queued_turns: Vec<String>,
    pub pending_interactions: Vec<String>,
}

/// Scans in-memory provider connections and write-lease queues for blocking activity targeting
/// `execution_root_key`, optionally excluding `exclude_thread_id`.
fn collect_execution_root_thread_activity(
    state: &State,
    execution_root_key: &str,
    exclude_thread_id: Option<Uuid>,
) -> ExecutionRootThreadBlockers {
    let wanted_key = normalize_identity_key(execution_root_key);
    let mut out = ExecutionRootThreadBlockers::default();
    let mut active_ids = HashSet::new();

    for (&thread_id, conn) in &state.connections {
        if exclude_thread_id == Some(thread_id) {
            continue;
        }
        let Ok(thread) = state
            .store
            .with_reader_sync(|store| store.thread(thread_id))
        else {
            continue;
        };
        if normalize_identity_key(&thread.execution_root().to_string_lossy()) != wanted_key {
            continue;
        }
        let label = thread.title.unwrap_or_else(|| thread.id.to_string());
        if conn.turn.is_some() {
            active_ids.insert(thread_id);
            out.active_turns.push(label.clone());
        }
        for _ in &conn.requests {
            out.pending_interactions.push(label.clone());
        }
    }

    for (&thread_id, live) in &state.live_turns {
        if exclude_thread_id == Some(thread_id)
            || active_ids.contains(&thread_id)
            || live.status().is_terminal()
            || live.status() == TurnStatus::Queued
        {
            continue;
        }
        let Ok(thread) = state
            .store
            .with_reader_sync(|store| store.thread(thread_id))
        else {
            continue;
        };
        if normalize_identity_key(&thread.execution_root().to_string_lossy()) != wanted_key {
            continue;
        }
        active_ids.insert(thread_id);
        out.active_turns
            .push(thread.title.unwrap_or_else(|| thread.id.to_string()));
    }

    for (thread_id, _) in state
        .write_leases
        .all_queued()
        .into_iter()
        .chain(state.compactions.all_queued_post_compaction_turns())
    {
        if exclude_thread_id == Some(thread_id) {
            continue;
        }
        let Ok(thread) = state
            .store
            .with_reader_sync(|store| store.thread(thread_id))
        else {
            continue;
        };
        if normalize_identity_key(&thread.execution_root().to_string_lossy()) != wanted_key {
            continue;
        }
        let label = thread.title.unwrap_or_else(|| thread.id.to_string());
        out.queued_turns.push(label);
    }

    // Catch live turns that hold a write lease before connection dispatch completes.
    if active_ids.is_empty()
        && exclude_thread_id.is_none()
        && state.write_leases.has_overlapping_agent_holder(&wanted_key)
    {
        out.active_turns.push("active write turn".to_string());
    }

    out
}

impl AgentRuntime {
    /// Synchronizes cached `worktree_branch` across all threads bound to `worktree_path`.
    pub(crate) async fn sync_worktree_branch_for_path(
        &self,
        worktree_path: &Path,
        branch: Option<&str>,
    ) -> Result<usize, RuntimeError> {
        if self.inner.state.lock().await.shutting_down {
            return Ok(0);
        }
        let worktree_path = worktree_path.to_path_buf();
        let branch = branch.map(str::to_string);
        self.inner
            .store
            .write(move |store| {
                store.update_worktree_branch_for_path(&worktree_path, branch.as_deref())
            })
            .await
    }

    /// Rebinds `thread_id` (and any sibling threads still pointing to the same removed `old_worktree_path`)
    /// to a freshly rebuilt managed worktree and tears down any stale idle provider connections.
    pub(crate) async fn update_thread_worktree_after_rebuild(
        &self,
        thread_id: Uuid,
        workspace_id: Uuid,
        old_worktree_path: &Path,
        new_execution_path: &Path,
        new_worktree_path: &Path,
        branch: &str,
    ) -> Result<Thread, RuntimeError> {
        let (mut primary, stale_connections) = {
            let mut state = self.inner.state.lock().await;
            state.ensure_thread_mutable(thread_id)?;
            let mut target_ids: Vec<Uuid> = state
                .store
                .with_reader_sync(|store| store.find_threads_by_worktree_path(old_worktree_path))?
                .into_iter()
                .filter(|t| t.workspace_id == Some(workspace_id))
                .map(|t| t.id)
                .collect();
            if !target_ids.contains(&thread_id) {
                target_ids.push(thread_id);
            }
            let mut primary_thread = None;
            let mut stale = Vec::new();
            for id in target_ids {
                let next_seq = state.current_seq(id)? + 1;
                let updated = state.store.with_writer_sync(|store| {
                    store.update_thread_worktree(
                        id,
                        new_execution_path,
                        Some(new_worktree_path),
                        Some(branch),
                        next_seq,
                    )
                })?;
                state.thread_seqs.insert(id, next_seq);
                let _ = state.settle_connection_subagents(id, now_epoch_millis());
                if let Some(conn) = state.connections.remove(&id) {
                    stale.push((conn.turn, conn.commands, conn.closed));
                }
                if id == thread_id {
                    primary_thread = Some(updated);
                }
            }
            let primary = primary_thread.ok_or(RuntimeError::Core(
                crate::error::RuntimeCoreError::ThreadNotFound,
            ))?;
            (primary, stale)
        };

        for (turn, commands, closed) in stale_connections {
            connection::teardown_provider_connection(turn, commands, closed).await;
        }
        self.annotate_thread_instance_status(&mut primary);
        Ok(primary)
    }

    /// Tears down all idle provider connections (zero active turns and zero pending interactions)
    /// bound to `execution_root_key` so OS subprocesses release Windows directory handles before removal.
    pub(crate) async fn teardown_idle_connections_for_execution_root(
        &self,
        execution_root_key: &str,
    ) {
        let wanted_key = normalize_identity_key(execution_root_key);
        let idle_connections = {
            let mut state = self.inner.state.lock().await;
            let matching_ids: Vec<Uuid> = state
                .connections
                .iter()
                .filter(|(thread_id, conn)| {
                    conn.turn.is_none()
                        && conn.requests.is_empty()
                        && !state.has_active_subagents(**thread_id)
                })
                .filter(|&(&thread_id, _)| {
                    state
                        .store
                        .with_reader_sync(|store| store.thread(thread_id))
                        .ok()
                        .is_some_and(|thread| {
                            normalize_identity_key(&thread.execution_root().to_string_lossy())
                                == wanted_key
                        })
                })
                .map(|(&thread_id, _)| thread_id)
                .collect();
            let now_ms = now_epoch_millis();
            let mut detached = Vec::with_capacity(matching_ids.len());
            for id in matching_ids {
                let _ = state.settle_connection_subagents(id, now_ms);
                if let Some(conn) = state.connections.remove(&id) {
                    detached.push((conn.turn, conn.commands, conn.closed));
                }
            }
            detached
        };
        for (turn, commands, closed) in idle_connections {
            connection::teardown_provider_connection(turn, commands, closed).await;
        }
    }

    /// Summarizes active turns, queued turns, and pending interactions blocking removal of `execution_root_key`,
    /// optionally excluding `exclude_thread_id` (used when previewing single-thread deletion).
    pub(crate) async fn blocking_thread_activity_for_execution_root(
        &self,
        execution_root_key: &str,
        exclude_thread_id: Option<Uuid>,
    ) -> ExecutionRootThreadBlockers {
        let mut blockers = {
            let state = self.inner.state.lock().await;
            collect_execution_root_thread_activity(&state, execution_root_key, exclude_thread_id)
        };
        if let Some(hook) = self.checkpoint_lifecycle_hook()
            && hook.has_active_restore_for_execution_root(execution_root_key)
        {
            blockers
                .active_turns
                .push("active checkpoint restore".to_string());
        }
        blockers
    }

    /// Finds all persisted threads (active and archived) bound to `worktree_path`.
    pub async fn find_threads_by_worktree_path(
        &self,
        worktree_path: &Path,
    ) -> Result<Vec<Thread>, RuntimeError> {
        let worktree_path = worktree_path.to_path_buf();
        let mut threads = self
            .inner
            .store
            .read(move |store| store.find_threads_by_worktree_path(&worktree_path))
            .await?;
        for thread in &mut threads {
            self.annotate_thread_instance_status(thread);
        }
        Ok(threads)
    }

    /// Returns whether any active or queued turn targets an execution root matching `execution_root_key`.
    pub async fn has_active_or_queued_turn_for_execution_root(
        &self,
        execution_root_key: &str,
    ) -> bool {
        let state = self.inner.state.lock().await;
        let activity = collect_execution_root_thread_activity(&state, execution_root_key, None);
        !activity.active_turns.is_empty() || !activity.queued_turns.is_empty()
    }
}
