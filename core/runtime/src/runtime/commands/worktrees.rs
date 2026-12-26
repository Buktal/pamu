//! Runtime-side worktree and execution-root helpers on `AgentRuntime`: branch synchronization,
//! post-rebuild thread rebinding, idle provider subprocess teardown before directory removal,
//! thread reverse lookup, and deduplicated execution-root activity inspection.
//! All SQLite reads and writes execute strictly outside `Mutex<State>`.

use std::{
    collections::{HashMap, HashSet},
    path::{Path, PathBuf},
    sync::Arc,
};

use uuid::Uuid;

use crate::{
    RuntimeError, model::Thread, support::now_epoch_millis, workspace::normalize_identity_key,
};

use crate::runtime::{AgentRuntime, connection};

/// Thread-level activity summaries blocking removal of one worktree execution root.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(crate) struct ExecutionRootThreadBlockers {
    pub active_turns: Vec<String>,
    pub queued_turns: Vec<String>,
    pub pending_interactions: Vec<String>,
}

/// Raw in-memory activity snapshot captured under `State` lock before off-lock SQLite lookup.
struct RawExecutionRootActivity {
    conn_entries: Vec<(Uuid, bool, usize)>,
    queued_ids: Vec<Uuid>,
    has_overlapping_agent_holder: bool,
    has_overlapping_external_lease: bool,
}

/// Resolves thread display label for worktree blocker reporting.
fn thread_blocker_label(thread: &Thread) -> String {
    thread
        .title
        .clone()
        .unwrap_or_else(|| thread.id.to_string())
}

/// Builds `ExecutionRootThreadBlockers` from raw in-memory activity and loaded thread records.
fn build_execution_root_blockers(
    raw: RawExecutionRootActivity,
    threads: &HashMap<Uuid, Thread>,
    wanted_key: &str,
) -> ExecutionRootThreadBlockers {
    let matches_root = |thread: &Thread| {
        normalize_identity_key(&thread.execution_root().to_string_lossy()) == wanted_key
    };
    let mut out = ExecutionRootThreadBlockers::default();
    let mut active_ids = HashSet::new();
    for (thread_id, has_turn, request_count) in raw.conn_entries {
        let Some(thread) = threads.get(&thread_id).filter(|t| matches_root(t)) else {
            continue;
        };
        let label = thread_blocker_label(thread);
        if has_turn {
            active_ids.insert(thread_id);
            out.active_turns.push(label.clone());
        }
        for _ in 0..request_count {
            out.pending_interactions.push(label.clone());
        }
    }
    for thread_id in raw.queued_ids {
        if let Some(thread) = threads.get(&thread_id).filter(|t| matches_root(t)) {
            out.queued_turns.push(thread_blocker_label(thread));
        }
    }
    if active_ids.is_empty() && raw.has_overlapping_agent_holder {
        out.active_turns.push("active write turn".to_string());
    }
    if raw.has_overlapping_external_lease {
        out.active_turns.push("active git write".to_string());
    }
    out
}

impl AgentRuntime {
    /// Returns the currently recognized managed worktree root directories from the active provider.
    pub fn managed_worktree_roots(&self) -> Vec<PathBuf> {
        self.inner.worktree_roots_provider.managed_worktree_roots()
    }

    /// Returns the active root directory where newly created managed worktrees should be placed.
    pub fn active_worktree_root(&self) -> Option<PathBuf> {
        self.inner.worktree_roots_provider.active_worktree_root()
    }

    /// Returns a cloned handle to the immutable synchronous worktree removal gate.
    pub(in crate::runtime) fn worktree_removal_gate(
        &self,
    ) -> Arc<crate::worktrees::WorktreeRemovalGate> {
        Arc::clone(&self.inner.worktree_removal_gate)
    }

    /// Collects execution-root blocking thread activity using a brief `State` lock followed by
    /// one off-lock batched SQLite read.
    async fn collect_execution_root_thread_activity(
        &self,
        execution_root_key: &str,
        exclude_thread_id: Option<Uuid>,
    ) -> ExecutionRootThreadBlockers {
        let wanted_key = normalize_identity_key(execution_root_key);
        let raw = {
            let state = self.inner.state.lock().await;
            let mut conn_entries = Vec::new();
            let mut queued_ids = Vec::new();
            for thread_id in state.occupied_thread_ids() {
                if exclude_thread_id == Some(thread_id) {
                    continue;
                }
                let status = state.thread_work_status(thread_id);
                let request_count = state
                    .connections
                    .get(&thread_id)
                    .map_or(0, |conn| conn.requests.len());
                let is_active = status.has_active_work() || status.active_subagents;
                if is_active || request_count > 0 {
                    conn_entries.push((thread_id, is_active, request_count));
                }
                if status.has_queued_work() {
                    queued_ids.push(thread_id);
                }
            }
            let has_overlapping_agent_holder = exclude_thread_id.is_none()
                && state.write_leases.has_overlapping_agent_holder(&wanted_key);
            let has_overlapping_external_lease = state
                .write_leases
                .has_overlapping_external_lease(&wanted_key);
            RawExecutionRootActivity {
                conn_entries,
                queued_ids,
                has_overlapping_agent_holder,
                has_overlapping_external_lease,
            }
        };

        let ids_vec: Vec<Uuid> = raw
            .conn_entries
            .iter()
            .map(|&(id, _, _)| id)
            .chain(raw.queued_ids.iter().copied())
            .collect::<HashSet<_>>()
            .into_iter()
            .collect();
        let threads: HashMap<Uuid, Thread> = if ids_vec.is_empty() {
            HashMap::new()
        } else {
            self.inner
                .store
                .read(move |store| {
                    let mut map = HashMap::with_capacity(ids_vec.len());
                    for id in ids_vec {
                        if let Ok(thread) = store.thread(id) {
                            map.insert(id, thread);
                        }
                    }
                    Ok(map)
                })
                .await
                .unwrap_or_default()
        };
        build_execution_root_blockers(raw, &threads, &wanted_key)
    }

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
        {
            let state = self.inner.state.lock().await;
            state.ensure_thread_mutable(thread_id)?;
        }
        let old_path_owned = old_worktree_path.to_path_buf();
        let mut target_ids: Vec<Uuid> = self
            .inner
            .store
            .read(move |store| store.find_threads_by_worktree_path(&old_path_owned))
            .await?
            .into_iter()
            .filter(|t| t.workspace_id == Some(workspace_id))
            .map(|t| t.id)
            .collect();
        if !target_ids.contains(&thread_id) {
            target_ids.push(thread_id);
        }
        for &id in &target_ids {
            let _ = self.inner.ensure_thread_seq(id).await;
        }

        {
            let state = self.inner.state.lock().await;
            state.ensure_thread_mutable(thread_id)?;
        }

        let new_exec = new_execution_path.to_path_buf();
        let new_wt = new_worktree_path.to_path_buf();
        let branch_owned = branch.to_string();
        let updated_threads: Vec<Thread> = self
            .inner
            .store
            .write(move |store| {
                let mut rows = Vec::with_capacity(target_ids.len());
                for id in target_ids {
                    let updated = store.update_thread_worktree(
                        id,
                        &new_exec,
                        Some(&new_wt),
                        Some(&branch_owned),
                        0,
                    )?;
                    rows.push(updated);
                }
                Ok(rows)
            })
            .await?;

        let (stale_connections, drained_subagents) = {
            let mut state = self.inner.state.lock().await;
            let mut stale = Vec::new();
            let mut drained = Vec::new();
            for updated in &updated_threads {
                state.cache_thread_meta(updated);
                let next_seq = state.current_seq(updated.id) + 1;
                state.thread_seqs.insert(updated.id, next_seq);
                let updated_id = updated.id;
                self.inner
                    .store
                    .enqueue_write_detached("advance thread seq", move |store| {
                        store.advance_thread_seq(updated_id, next_seq)
                    });
                let subagents = state.drain_connection_subagents(updated.id);
                if !subagents.is_empty() {
                    drained.push((updated.id, subagents));
                }
                if let Some(conn) = state.connections.remove(&updated.id) {
                    stale.push((conn.turn, conn.commands, conn.closed));
                }
            }
            (stale, drained)
        };

        let now_ms = now_epoch_millis();
        for (id, entries) in drained_subagents {
            connection::settle_drained_connection_subagents(&self.inner, id, entries, now_ms).await;
        }
        for (turn, commands, closed) in stale_connections {
            connection::teardown_provider_connection(turn, commands, closed).await;
        }
        let mut primary = updated_threads
            .into_iter()
            .find(|t| t.id == thread_id)
            .ok_or(RuntimeError::Core(
                crate::error::RuntimeCoreError::ThreadNotFound,
            ))?;
        self.annotate_thread_instance_status(&mut primary).await;
        Ok(primary)
    }

    /// Tears down all idle provider connections (zero active turns and zero pending interactions)
    /// bound to `execution_root_key` so OS subprocesses release Windows directory handles before removal.
    pub(crate) async fn teardown_idle_connections_for_execution_root(
        &self,
        execution_root_key: &str,
    ) {
        let wanted_key = normalize_identity_key(execution_root_key);
        let idle_candidates: Vec<Uuid> = {
            let state = self.inner.state.lock().await;
            state
                .connections
                .keys()
                .copied()
                .filter(|&thread_id| state.is_connection_idle(thread_id))
                .collect()
        };
        if idle_candidates.is_empty() {
            return;
        }
        let matching_ids: Vec<Uuid> = self
            .inner
            .store
            .read(move |store| {
                let mut matched = Vec::new();
                for id in idle_candidates {
                    if let Ok(thread) = store.thread(id)
                        && normalize_identity_key(&thread.execution_root().to_string_lossy())
                            == wanted_key
                    {
                        matched.push(id);
                    }
                }
                Ok(matched)
            })
            .await
            .unwrap_or_default();
        if matching_ids.is_empty() {
            return;
        }
        let (idle_connections, drained_subagents) = {
            let mut state = self.inner.state.lock().await;
            let mut detached = Vec::with_capacity(matching_ids.len());
            let mut drained = Vec::new();
            for id in matching_ids {
                if !state.connections.contains_key(&id) || !state.is_connection_idle(id) {
                    continue;
                }
                let subagents = state.drain_connection_subagents(id);
                if !subagents.is_empty() {
                    drained.push((id, subagents));
                }
                if let Some(conn) = state.connections.remove(&id) {
                    detached.push((conn.turn, conn.commands, conn.closed));
                }
            }
            (detached, drained)
        };
        let now_ms = now_epoch_millis();
        for (id, entries) in drained_subagents {
            connection::settle_drained_connection_subagents(&self.inner, id, entries, now_ms).await;
        }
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
        let mut blockers = self
            .collect_execution_root_thread_activity(execution_root_key, exclude_thread_id)
            .await;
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
        self.annotate_threads_instance_status(&mut threads).await;
        Ok(threads)
    }

    /// Rebinds one idle scheduled-task thread between workspace root and an ephemeral managed worktree.
    pub(crate) async fn set_scheduled_thread_worktree(
        &self,
        thread_id: Uuid,
        execution_path: &Path,
        worktree_path: Option<&Path>,
        worktree_branch: Option<&str>,
    ) -> Result<Thread, RuntimeError> {
        let _ = self.inner.ensure_thread_seq(thread_id).await;
        let exec_owned = execution_path.to_path_buf();
        let wt_owned = worktree_path.map(Path::to_path_buf);
        let branch_owned = worktree_branch.map(str::to_string);
        let updated = self
            .inner
            .store
            .write(move |store| {
                store.update_thread_worktree(
                    thread_id,
                    &exec_owned,
                    wt_owned.as_deref(),
                    branch_owned.as_deref(),
                    0,
                )
            })
            .await?;
        let (stale_connection, drained_subagents) = {
            let mut state = self.inner.state.lock().await;
            state.cache_thread_meta(&updated);
            let next_seq = state.broadcast_change(
                thread_id,
                crate::model::ThreadChange::ThreadMetadataUpdated {
                    title: updated.title.clone(),
                    is_title_locked: updated.is_title_locked,
                    pinned_at: updated.pinned_at,
                    archived_at: updated.archived_at,
                    permission_mode: updated.permission_mode,
                    model_id: updated.model_id.clone(),
                    reasoning_effort: updated.reasoning_effort.clone(),
                },
            );
            self.inner
                .store
                .enqueue_write_detached("advance thread seq", move |store| {
                    store.advance_thread_seq(thread_id, next_seq)
                });
            let subagents = state.drain_connection_subagents(thread_id);
            let conn = state
                .connections
                .remove(&thread_id)
                .map(|c| (c.turn, c.commands, c.closed));
            (conn, subagents)
        };
        let now_ms = now_epoch_millis();
        connection::settle_drained_connection_subagents(
            &self.inner,
            thread_id,
            drained_subagents,
            now_ms,
        )
        .await;
        if let Some((turn, commands, closed)) = stale_connection {
            connection::teardown_provider_connection(turn, commands, closed).await;
        }
        Ok(updated)
    }

    /// Returns whether any active or queued turn targets an execution root matching `execution_root_key`.
    pub async fn has_active_or_queued_turn_for_execution_root(
        &self,
        execution_root_key: &str,
    ) -> bool {
        let activity = self
            .collect_execution_root_thread_activity(execution_root_key, None)
            .await;
        !activity.active_turns.is_empty() || !activity.queued_turns.is_empty()
    }
}
