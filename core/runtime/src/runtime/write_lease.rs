//! Per-physical-workspace-directory FIFO write lease scheduler with transient external write leases.
//! Guarantees that at most one mutating Agent turn (`ask`, `auto_edit`, `full_access`) executes per
//! canonical workspace `identity_key` at a time, and coordinates mutual exclusion with transient
//! local Git writes across overlapping `repo_root` / subdirectory workspace paths.

use std::{
    collections::{HashMap, VecDeque},
    sync::{Arc, Weak},
};

use pamu_provider_api::{TurnInput, WorkspaceBinding};
use uuid::Uuid;

use crate::{
    model::{Thread, ThreadChange, TurnQueueBlocker, TurnQueueSummary, TurnStatus},
    workspace::identity_key_for_stored_path,
};

use super::{
    hooks::CheckpointLifecycleHook,
    state::{RuntimeInner, State},
};

/// Identifies the active thread and turn currently holding a workspace's exclusive write lease.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct LeaseHolder {
    pub thread_id: Uuid,
    pub turn_id: Uuid,
}

/// One mutating turn queued in FIFO order awaiting its workspace's write lease.
#[derive(Clone, Debug)]
pub(super) struct QueuedWriteTurn {
    pub thread_id: Uuid,
    pub turn_id: Uuid,
    pub input: TurnInput,
}

/// Identifies the active lock blocking queued write turns for a workspace directory.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) enum LeaseBlocker {
    Thread(Uuid),
    LocalGit,
}

/// Updated queue metadata broadcast to waiting turns when a lease holder or queue order changes.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct QueuePositionUpdate {
    pub thread_id: Uuid,
    pub turn_id: Uuid,
    pub position: usize,
    pub blocker: LeaseBlocker,
}

/// Outcome returned when a mutating turn requests a workspace's write lease.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) enum LeaseAcquisition {
    Acquired,
    Queued {
        position: usize,
        blocker: LeaseBlocker,
    },
}

/// Result returned after releasing a workspace's write lease and optionally promoting the next waiter.
pub(super) struct LeaseReleaseOutcome {
    pub promoted: Option<QueuedWriteTurn>,
    pub queue_updates: Vec<QueuePositionUpdate>,
}

/// Tracks the current write-lease holder and FIFO wait queue for one canonical workspace directory.
#[derive(Default)]
struct WorkspaceLeaseSlot {
    holder: Option<LeaseHolder>,
    queue: VecDeque<QueuedWriteTurn>,
}

/// Derives the normalized lease key for a thread's physical execution root.
/// Local directories share the exact physical `identity_key` of `thread.execution_root()` so
/// distinct managed worktrees of the same workspace execute concurrently while threads sharing
/// one execution root serialize in FIFO order; remote workspaces scope by server URL + remote path.
pub(super) fn lease_key_for_thread(thread: &Thread) -> String {
    if let Some(url) = thread.provider.server_url.as_deref() {
        return format!("remote:{url}:{}", thread.workspace.to_string_lossy().trim());
    }
    let (_, identity_key, _) =
        identity_key_for_stored_path(&thread.execution_root().to_string_lossy());
    identity_key
}

/// Returns whether two canonical local workspace/repository identity keys refer to the same directory
/// or an ancestor/descendant pair without false positives on sibling prefix names (e.g. `/repo` vs `/repo-2`).
pub(super) fn identity_keys_overlap(left: &str, right: &str) -> bool {
    if left == right {
        return true;
    }
    if left.starts_with("remote:") || right.starts_with("remote:") {
        return false;
    }
    let a = left.replace('\\', "/");
    let b = right.replace('\\', "/");
    let a_trimmed = trim_slash_except_root(&a);
    let b_trimmed = trim_slash_except_root(&b);
    a_trimmed == b_trimmed
        || is_path_ancestor(a_trimmed, b_trimmed)
        || is_path_ancestor(b_trimmed, a_trimmed)
}

/// Trims trailing forward slashes while preserving POSIX `/` and Windows drive roots (`c:/`).
fn trim_slash_except_root(path: &str) -> &str {
    if path == "/" || (path.len() == 3 && path.as_bytes()[1] == b':' && path.ends_with('/')) {
        return path;
    }
    let stripped = path.trim_end_matches('/');
    if stripped.is_empty() { path } else { stripped }
}

/// Returns whether `parent` is a strict directory ancestor of `child` at a `/` path boundary.
fn is_path_ancestor(parent: &str, child: &str) -> bool {
    if parent == "/" {
        return child.starts_with('/') && child.len() > 1;
    }
    if parent.len() == 3 && parent.as_bytes()[1] == b':' && parent.ends_with('/') {
        return child.starts_with(parent) && child.len() > parent.len();
    }
    child.starts_with(parent) && child.as_bytes().get(parent.len()) == Some(&b'/')
}

/// In-memory registry coordinating exclusive write leases, transient external (Git) leases,
/// and FIFO wait queues keyed by physical directory.
#[derive(Default)]
pub(super) struct WriteLeaseRegistry {
    slots: HashMap<String, WorkspaceLeaseSlot>,
    held_by_thread: HashMap<Uuid, (String, Uuid)>,
    queued_by_thread: HashMap<Uuid, String>,
    external_leases: HashMap<Uuid, String>,
}

impl WriteLeaseRegistry {
    /// Returns whether `thread_id` currently has a write turn waiting in a lease queue.
    pub(super) fn has_queued_turn(&self, thread_id: Uuid) -> bool {
        self.queued_by_thread.contains_key(&thread_id)
    }

    /// Returns whether `thread_id` currently holds an active workspace write lease.
    pub(super) fn holds_lease(&self, thread_id: Uuid) -> bool {
        self.held_by_thread.contains_key(&thread_id)
    }

    /// Returns the thread ID of any active Agent turn holding a write lease overlapping `scope_key`.
    pub(super) fn overlapping_agent_holder(&self, scope_key: &str) -> Option<Uuid> {
        self.slots.iter().find_map(|(key, slot)| {
            slot.holder
                .as_ref()
                .filter(|_| identity_keys_overlap(scope_key, key))
                .map(|holder| holder.thread_id)
        })
    }

    /// Returns whether any active Agent turn holds a write lease overlapping `scope_key`.
    pub(super) fn has_overlapping_agent_holder(&self, scope_key: &str) -> bool {
        self.overlapping_agent_holder(scope_key).is_some()
    }

    /// Returns whether any active transient external lease overlaps `scope_key`.
    pub(super) fn has_overlapping_external_lease(&self, scope_key: &str) -> bool {
        self.overlapping_external_lease_id(scope_key).is_some()
    }

    /// Returns the current active blocker (Agent holder or transient external Git lease) overlapping `scope_key`.
    fn active_blocker_for_key(&self, scope_key: &str) -> Option<LeaseBlocker> {
        self.overlapping_agent_holder(scope_key)
            .map(LeaseBlocker::Thread)
            .or_else(|| {
                self.has_overlapping_external_lease(scope_key)
                    .then_some(LeaseBlocker::LocalGit)
            })
    }

    /// Returns the identifier of any active transient external lease overlapping `scope_key`.
    fn overlapping_external_lease_id(&self, scope_key: &str) -> Option<Uuid> {
        self.external_leases
            .iter()
            .find_map(|(id, ext_scope)| identity_keys_overlap(scope_key, ext_scope).then_some(*id))
    }

    /// Attempts to acquire a transient external (local Git) write lease for `scope_key`.
    /// Rejects immediately if any overlapping Agent write turn or external lease is active.
    pub(super) fn try_acquire_external_lease(&mut self, scope_key: String) -> Option<Uuid> {
        if self.has_overlapping_agent_holder(&scope_key)
            || self.overlapping_external_lease_id(&scope_key).is_some()
        {
            return None;
        }
        let lease_id = Uuid::new_v4();
        self.external_leases.insert(lease_id, scope_key);
        Some(lease_id)
    }

    /// Releases a transient external write lease and promotes FIFO heads of any now-unblocked waiting slots.
    pub(super) fn release_external_lease(&mut self, lease_id: Uuid) -> Vec<LeaseReleaseOutcome> {
        let Some(released_scope) = self.external_leases.remove(&lease_id) else {
            return Vec::new();
        };
        self.promote_unblocked_overlapping(&released_scope)
    }

    /// Promotes waiting FIFO heads across slots overlapping `scope_key` that are now completely unblocked.
    fn promote_unblocked_overlapping(&mut self, scope_key: &str) -> Vec<LeaseReleaseOutcome> {
        let mut candidate_keys: Vec<String> = self
            .slots
            .iter()
            .filter(|(key, slot)| {
                slot.holder.is_none()
                    && !slot.queue.is_empty()
                    && identity_keys_overlap(scope_key, key)
            })
            .map(|(key, _)| key.clone())
            .collect();
        candidate_keys.sort();

        let mut outcomes = Vec::new();
        for key in candidate_keys {
            if self.active_blocker_for_key(&key).is_none()
                && let Some(slot) = self.slots.get_mut(&key)
                && let Some(next) = slot.queue.pop_front()
            {
                self.queued_by_thread.remove(&next.thread_id);
                slot.holder = Some(LeaseHolder {
                    thread_id: next.thread_id,
                    turn_id: next.turn_id,
                });
                self.held_by_thread
                    .insert(next.thread_id, (key.clone(), next.turn_id));
                let blocker = LeaseBlocker::Thread(next.thread_id);
                let queue_updates = collect_queue_updates(slot, Some(&blocker));
                outcomes.push(LeaseReleaseOutcome {
                    promoted: Some(next),
                    queue_updates,
                });
                continue;
            }
            let current_blocker = self.active_blocker_for_key(&key);
            if let Some(slot) = self.slots.get(&key) {
                let queue_updates = collect_queue_updates(slot, current_blocker.as_ref());
                if !queue_updates.is_empty() {
                    outcomes.push(LeaseReleaseOutcome {
                        promoted: None,
                        queue_updates,
                    });
                }
            }
        }
        outcomes
    }

    /// Lists all currently queued `(thread_id, turn_id)` pairs ordered by thread identifier.
    pub(super) fn all_queued(&self) -> Vec<(Uuid, Uuid)> {
        let mut items = Vec::with_capacity(self.queued_by_thread.len());
        for (thread_id, key) in &self.queued_by_thread {
            if let Some(slot) = self.slots.get(key)
                && let Some(entry) = slot.queue.iter().find(|item| item.thread_id == *thread_id)
            {
                items.push((entry.thread_id, entry.turn_id));
            }
        }
        items.sort_by_key(|(thread_id, _)| *thread_id);
        items
    }

    /// Attempts to acquire the exclusive write lease for `identity_key`, or enqueues in FIFO order
    /// when held by an overlapping Agent turn or transient external Git write lease.
    pub(super) fn acquire_or_enqueue(
        &mut self,
        identity_key: String,
        thread_id: Uuid,
        turn_id: Uuid,
        input: TurnInput,
    ) -> LeaseAcquisition {
        let blocker = self.active_blocker_for_key(&identity_key);
        let slot = self.slots.entry(identity_key.clone()).or_default();
        if let Some(blocker) = blocker {
            slot.queue.push_back(QueuedWriteTurn {
                thread_id,
                turn_id,
                input,
            });
            let position = slot.queue.len();
            self.queued_by_thread.insert(thread_id, identity_key);
            LeaseAcquisition::Queued { position, blocker }
        } else {
            slot.holder = Some(LeaseHolder { thread_id, turn_id });
            self.held_by_thread
                .insert(thread_id, (identity_key, turn_id));
            LeaseAcquisition::Acquired
        }
    }

    /// Removes a queued turn for `thread_id` (optionally matching `turn_id`) and returns updated positions for remaining waiters.
    pub(super) fn remove_queued(
        &mut self,
        thread_id: Uuid,
        expected_turn_id: Option<Uuid>,
    ) -> Option<(QueuedWriteTurn, Vec<QueuePositionUpdate>)> {
        let key = self.queued_by_thread.get(&thread_id)?.clone();
        let blocker = self.active_blocker_for_key(&key);
        let slot = self.slots.get_mut(&key)?;
        let pos = slot.queue.iter().position(|entry| {
            entry.thread_id == thread_id
                && expected_turn_id.is_none_or(|wanted| entry.turn_id == wanted)
        })?;
        let removed = slot.queue.remove(pos)?;
        self.queued_by_thread.remove(&thread_id);
        let updates = collect_queue_updates(slot, blocker.as_ref());
        if slot.holder.is_none() && slot.queue.is_empty() {
            self.slots.remove(&key);
        }
        Some((removed, updates))
    }

    /// Releases the write lease held by `thread_id` (optionally matching `turn_id`) and promotes any unblocked overlapping FIFO heads.
    pub(super) fn release_holder(
        &mut self,
        thread_id: Uuid,
        expected_turn_id: Option<Uuid>,
    ) -> Vec<LeaseReleaseOutcome> {
        let Some((key, held_turn_id)) = self.held_by_thread.get(&thread_id).cloned() else {
            return Vec::new();
        };
        if expected_turn_id.is_some_and(|wanted| held_turn_id != wanted) {
            return Vec::new();
        }
        self.held_by_thread.remove(&thread_id);
        if let Some(slot) = self.slots.get_mut(&key) {
            if slot.holder.as_ref().is_some_and(|holder| {
                holder.thread_id == thread_id && holder.turn_id == held_turn_id
            }) {
                slot.holder = None;
            }
            if slot.holder.is_none() && slot.queue.is_empty() {
                self.slots.remove(&key);
            }
        }
        self.promote_unblocked_overlapping(&key)
    }

    /// Drains every queued write turn across all workspaces without promoting any during shutdown.
    pub(super) fn drain_all_queued(&mut self) -> Vec<QueuedWriteTurn> {
        self.queued_by_thread.clear();
        let mut drained = Vec::new();
        let mut empty_keys = Vec::new();
        for (key, slot) in &mut self.slots {
            drained.extend(slot.queue.drain(..));
            if slot.holder.is_none() {
                empty_keys.push(key.clone());
            }
        }
        for key in empty_keys {
            self.slots.remove(&key);
        }
        drained
    }
}

/// Builds updated 1-based queue positions for every waiting turn in a workspace slot.
fn collect_queue_updates(
    slot: &WorkspaceLeaseSlot,
    blocker: Option<&LeaseBlocker>,
) -> Vec<QueuePositionUpdate> {
    let Some(blocker) = blocker else {
        return Vec::new();
    };
    slot.queue
        .iter()
        .enumerate()
        .map(|(index, entry)| QueuePositionUpdate {
            thread_id: entry.thread_id,
            turn_id: entry.turn_id,
            position: index + 1,
            blocker: blocker.clone(),
        })
        .collect()
}

/// RAII guard settling a pre-dispatch `Starting` turn (releasing its write lease and aborting any
/// unfinalized baseline checkpoint) if the async off-lock preparation future is dropped or aborted.
pub(super) struct PreDispatchTurnGuard {
    weak_inner: Weak<RuntimeInner>,
    thread_id: Uuid,
    turn_id: Uuid,
    checkpoint_hook: Option<Arc<dyn CheckpointLifecycleHook>>,
    captured_before: bool,
    armed: bool,
}

impl PreDispatchTurnGuard {
    /// Creates an armed guard for `(thread_id, turn_id)` covering off-lock pre-dispatch work.
    pub(super) fn new(
        weak_inner: Weak<RuntimeInner>,
        thread_id: Uuid,
        turn_id: Uuid,
        checkpoint_hook: Option<Arc<dyn CheckpointLifecycleHook>>,
    ) -> Self {
        Self {
            weak_inner,
            thread_id,
            turn_id,
            checkpoint_hook,
            captured_before: false,
            armed: true,
        }
    }

    /// Marks that a pre-turn baseline checkpoint was captured and needs `abort_before` on abort.
    pub(super) fn mark_captured_before(&mut self) {
        self.captured_before = true;
    }

    /// Disarms the guard once the turn is explicitly dispatched or settled cleanly.
    pub(super) fn disarm(&mut self) {
        self.armed = false;
    }
}

impl Drop for PreDispatchTurnGuard {
    /// Spawns asynchronous cleanup to release any held write lease and settle `Starting` turns on cancellation.
    fn drop(&mut self) {
        if !self.armed {
            return;
        }
        let Some(inner) = self.weak_inner.upgrade() else {
            return;
        };
        let thread_id = self.thread_id;
        let turn_id = self.turn_id;
        let checkpoint_hook = self.checkpoint_hook.take();
        let captured_before = self.captured_before;
        if let Ok(handle) = tokio::runtime::Handle::try_current() {
            handle.spawn(async move {
                {
                    let mut state = inner.state.lock().await;
                    let still_starting = state.live_turns.get(&thread_id).is_some_and(|live| {
                        live.turn_id() == turn_id && live.status() == TurnStatus::Starting
                    });
                    if still_starting {
                        let _ = state.finish(
                            thread_id,
                            turn_id,
                            TurnStatus::Interrupted,
                            Some("轮次派发被中止".into()),
                            None,
                        );
                    } else if state.write_leases.holds_lease(thread_id) {
                        state.release_write_lease_and_promote(thread_id, Some(turn_id));
                    }
                }
                if captured_before && let Some(hook) = checkpoint_hook {
                    hook.abort_before(thread_id, turn_id).await;
                }
            });
        }
    }
}

/// Captures a pre-turn workspace checkpoint when the resolved launch binds locally to a mutating turn.
async fn capture_promoted_before_checkpoint(
    inner: &RuntimeInner,
    resolved: &Result<pamu_provider_api::ResolvedProviderLaunch, crate::RuntimeError>,
    next: &QueuedWriteTurn,
    record: &Thread,
    checkpoint_hook: Option<&Arc<dyn CheckpointLifecycleHook>>,
    guard: &mut PreDispatchTurnGuard,
) -> bool {
    let is_local_workspace = resolved.as_ref().ok().is_some_and(|launch| {
        inner
            .providers
            .get(launch.spec.provider.as_str())
            .is_some_and(|provider| {
                provider.workspace_binding(&launch.spec) == WorkspaceBinding::Local
            })
    });
    if is_local_workspace
        && next.input.permission_mode.requires_write_lease()
        && record.provider.server_url.is_none()
        && let Some(hook) = checkpoint_hook
    {
        hook.capture_before(
            next.thread_id,
            next.turn_id,
            record.workspace_id,
            record.execution_root().to_path_buf(),
        )
        .await;
        guard.mark_captured_before();
        true
    } else {
        false
    }
}

/// Resolves provider instance settings for a promoted write-lease turn outside the global runtime mutex,
/// then re-validates turn liveness and dispatches (or fails and advances the queue) under the lock.
pub(super) async fn finish_promoted_turn_dispatch(
    weak_inner: Weak<RuntimeInner>,
    next: QueuedWriteTurn,
    record: Thread,
) {
    let Some(inner) = weak_inner.upgrade() else {
        return;
    };
    let checkpoint_hook = inner.checkpoint_hook.read().expect("lock poisoned").clone();
    let mut guard = PreDispatchTurnGuard::new(
        weak_inner,
        next.thread_id,
        next.turn_id,
        checkpoint_hook.clone(),
    );
    let resolved = inner.instance_resolver.resolve_for_turn(&record);
    let captured_before = capture_promoted_before_checkpoint(
        &inner,
        &resolved,
        &next,
        &record,
        checkpoint_hook.as_ref(),
        &mut guard,
    )
    .await;
    let prepared_mcps = match resolved.as_ref() {
        Ok(_) => {
            super::commands::extensions::prepare_session_mcp_servers_inner(&inner, &record).await
        }
        Err(_) => super::commands::extensions::PreparedSessionMcps::default(),
    };
    let mut state = inner.state.lock().await;
    let still_starting = !state.shutting_down
        && !state.deleting_threads.contains(&next.thread_id)
        && state.live_turns.get(&next.thread_id).is_some_and(|live| {
            live.turn_id() == next.turn_id && live.status() == TurnStatus::Starting
        });
    if !still_starting {
        if state.write_leases.holds_lease(next.thread_id) {
            state.release_write_lease_and_promote(next.thread_id, Some(next.turn_id));
        }
        guard.disarm();
        drop(state);
        if captured_before && let Some(hook) = checkpoint_hook {
            hook.abort_before(next.thread_id, next.turn_id).await;
        }
        return;
    }
    guard.disarm();
    let runtime_launch = match resolved {
        Ok(launch) => launch,
        Err(error) => {
            let _ = state.finish(
                next.thread_id,
                next.turn_id,
                TurnStatus::Failed,
                Some(error.to_string()),
                None,
            );
            return;
        }
    };
    let Some(provider) = inner
        .providers
        .get(runtime_launch.spec.provider.as_str())
        .cloned()
    else {
        let _ = state.finish(
            next.thread_id,
            next.turn_id,
            TurnStatus::Failed,
            Some("Provider 未接入".into()),
            None,
        );
        return;
    };
    let _ = state.dispatch_turn_to_provider(
        next.thread_id,
        next.turn_id,
        record,
        runtime_launch,
        provider,
        next.input,
        prepared_mcps.servers,
        prepared_mcps.fingerprint,
    );
    for notice in prepared_mcps.notices {
        let _ = state.receive_provider_notice(next.thread_id, Some(next.turn_id), notice);
    }
}

impl State {
    /// Builds a `TurnQueueSummary` enriched with the lease blocker identity and thread title when applicable.
    pub(super) fn build_queue_summary(
        &self,
        position: usize,
        blocker: LeaseBlocker,
    ) -> TurnQueueSummary {
        let blocker = match blocker {
            LeaseBlocker::Thread(thread_id) => {
                let thread_title = self
                    .store
                    .with_reader_sync(|store| store.thread(thread_id))
                    .ok()
                    .and_then(|thread| thread.title);
                TurnQueueBlocker::Thread {
                    thread_id,
                    thread_title,
                }
            }
            LeaseBlocker::LocalGit => TurnQueueBlocker::LocalGit,
        };
        TurnQueueSummary { position, blocker }
    }

    /// Broadcasts updated queue positions and blocker info to still-queued turns after a queue shift.
    pub(super) fn publish_queue_updates(&mut self, updates: Vec<QueuePositionUpdate>) {
        for update in updates {
            let summary = self.build_queue_summary(update.position, update.blocker);
            if let Some(live) = self.live_turns.get_mut(&update.thread_id)
                && live.turn_id() == update.turn_id
            {
                live.set_queue(Some(summary.clone()));
            }
            let _ = self.broadcast_change(
                update.thread_id,
                ThreadChange::TurnState {
                    turn_id: update.turn_id,
                    status: TurnStatus::Queued,
                    queue: Some(summary),
                    error: None,
                    failure: None,
                    completed_at: None,
                },
            );
        }
    }

    /// Releases any write lease held by `thread_id` (optionally matching `turn_id`) and promotes
    /// the next valid FIFO queued turns in any unblocked overlapping workspace directory.
    pub(super) fn release_write_lease_and_promote(
        &mut self,
        thread_id: Uuid,
        expected_turn_id: Option<Uuid>,
    ) {
        let outcomes = self
            .write_leases
            .release_holder(thread_id, expected_turn_id);
        self.apply_release_outcomes(outcomes);
    }

    /// Releases a transient external (local Git) write lease and promotes any newly unblocked FIFO waiters.
    pub(super) fn release_external_write_lease_and_promote(&mut self, lease_id: Uuid) {
        let outcomes = self.write_leases.release_external_lease(lease_id);
        self.apply_release_outcomes(outcomes);
    }

    /// Publishes queue updates and transitions newly promoted queued turns cleanly, advancing
    /// past non-runnable waiters without holding recursive state.
    fn apply_release_outcomes(&mut self, outcomes: Vec<LeaseReleaseOutcome>) {
        let mut pending = VecDeque::from(outcomes);
        while let Some(outcome) = pending.pop_front() {
            self.publish_queue_updates(outcome.queue_updates);
            let Some(next) = outcome.promoted else {
                continue;
            };
            let record = (!self.shutting_down && !self.deleting_threads.contains(&next.thread_id))
                .then(|| {
                    self.store
                        .with_reader_sync(|store| store.thread(next.thread_id))
                        .ok()
                        .filter(|r| r.archived_at.is_none())
                })
                .flatten();
            let Some(record) = record else {
                pending.extend(
                    self.write_leases
                        .release_holder(next.thread_id, Some(next.turn_id)),
                );
                continue;
            };
            let Some(handle) = tokio::runtime::Handle::try_current().ok().or_else(|| {
                self.weak_inner
                    .upgrade()
                    .and_then(|inner| inner.tokio_handle.get().cloned())
            }) else {
                pending.extend(
                    self.write_leases
                        .release_holder(next.thread_id, Some(next.turn_id)),
                );
                continue;
            };
            if self
                .set_status(
                    next.thread_id,
                    next.turn_id,
                    TurnStatus::Starting,
                    None,
                    None,
                    None,
                    None,
                )
                .is_err()
            {
                pending.extend(
                    self.write_leases
                        .release_holder(next.thread_id, Some(next.turn_id)),
                );
                continue;
            }
            handle.spawn(finish_promoted_turn_dispatch(
                self.weak_inner.clone(),
                next,
                record,
            ));
        }
    }
}
