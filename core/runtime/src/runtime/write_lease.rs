//! Per-physical-workspace-directory FIFO write lease scheduler with transient external write leases.
//! Guarantees that at most one mutating Agent turn (`ask`, `auto_edit`, `full_access`) executes per
//! canonical workspace `identity_key` at a time, and coordinates mutual exclusion with transient
//! local Git writes across overlapping `repo_root` / subdirectory workspace paths.

use std::{
    collections::{HashMap, VecDeque},
    sync::Weak,
};

use pamu_provider_api::{TurnInput, WorkspaceBinding};
use uuid::Uuid;

use crate::{
    model::{Thread, TurnStatus},
    workspace::identity_key_for_stored_path,
};

use super::state::RuntimeInner;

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

/// Updated queue metadata broadcast to waiting turns when a lease holder or queue order changes.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct QueuePositionUpdate {
    pub thread_id: Uuid,
    pub turn_id: Uuid,
    pub position: usize,
    pub holder_thread_id: Uuid,
}

/// Outcome returned when a mutating turn requests a workspace's write lease.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) enum LeaseAcquisition {
    Acquired,
    Queued {
        position: usize,
        holder_thread_id: Uuid,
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

    /// Returns whether any active Agent turn holds a write lease overlapping `scope_key`.
    pub(super) fn has_overlapping_agent_holder(&self, scope_key: &str) -> bool {
        self.slots
            .iter()
            .any(|(key, slot)| slot.holder.is_some() && identity_keys_overlap(scope_key, key))
    }

    /// Returns whether any active transient external lease overlaps `scope_key`.
    pub(super) fn has_overlapping_external_lease(&self, scope_key: &str) -> bool {
        self.overlapping_external_lease_id(scope_key).is_some()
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

        let mut candidate_keys: Vec<String> = self
            .slots
            .iter()
            .filter(|(key, slot)| {
                slot.holder.is_none()
                    && !slot.queue.is_empty()
                    && identity_keys_overlap(&released_scope, key)
            })
            .map(|(key, _)| key.clone())
            .collect();
        candidate_keys.sort();

        let mut outcomes = Vec::new();
        for key in candidate_keys {
            if self.overlapping_external_lease_id(&key).is_some() {
                continue;
            }
            let Some(slot) = self.slots.get_mut(&key) else {
                continue;
            };
            if slot.holder.is_some() {
                continue;
            }
            let promoted = slot.queue.pop_front();
            if let Some(next) = &promoted {
                self.queued_by_thread.remove(&next.thread_id);
                slot.holder = Some(LeaseHolder {
                    thread_id: next.thread_id,
                    turn_id: next.turn_id,
                });
                self.held_by_thread
                    .insert(next.thread_id, (key.clone(), next.turn_id));
            }
            let holder_id = slot.holder.as_ref().map(|holder| holder.thread_id);
            let queue_updates = collect_queue_updates(slot, holder_id);
            if slot.holder.is_none() && slot.queue.is_empty() {
                self.slots.remove(&key);
            }
            if promoted.is_some() || !queue_updates.is_empty() {
                outcomes.push(LeaseReleaseOutcome {
                    promoted,
                    queue_updates,
                });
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
    /// when held by an active Agent turn or an overlapping transient Git write lease.
    pub(super) fn acquire_or_enqueue(
        &mut self,
        identity_key: String,
        thread_id: Uuid,
        turn_id: Uuid,
        input: TurnInput,
    ) -> LeaseAcquisition {
        let external_holder = self.overlapping_external_lease_id(&identity_key);
        let slot = self.slots.entry(identity_key.clone()).or_default();
        if let Some(holder_thread_id) = slot
            .holder
            .as_ref()
            .map(|holder| holder.thread_id)
            .or(external_holder)
        {
            slot.queue.push_back(QueuedWriteTurn {
                thread_id,
                turn_id,
                input,
            });
            let position = slot.queue.len();
            self.queued_by_thread.insert(thread_id, identity_key);
            LeaseAcquisition::Queued {
                position,
                holder_thread_id,
            }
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
        let external_holder = self.overlapping_external_lease_id(&key);
        let slot = self.slots.get_mut(&key)?;
        let pos = slot.queue.iter().position(|entry| {
            entry.thread_id == thread_id
                && expected_turn_id.is_none_or(|wanted| entry.turn_id == wanted)
        })?;
        let removed = slot.queue.remove(pos)?;
        self.queued_by_thread.remove(&thread_id);
        let holder_id = slot
            .holder
            .as_ref()
            .map(|holder| holder.thread_id)
            .or(external_holder);
        let updates = collect_queue_updates(slot, holder_id);
        if slot.holder.is_none() && slot.queue.is_empty() {
            self.slots.remove(&key);
        }
        Some((removed, updates))
    }

    /// Releases the write lease held by `thread_id` (optionally matching `turn_id`) and promotes the FIFO head if unblocked.
    pub(super) fn release_holder(
        &mut self,
        thread_id: Uuid,
        expected_turn_id: Option<Uuid>,
    ) -> Option<LeaseReleaseOutcome> {
        let (key, held_turn_id) = self.held_by_thread.get(&thread_id)?.clone();
        if expected_turn_id.is_some_and(|wanted| held_turn_id != wanted) {
            return None;
        }
        self.held_by_thread.remove(&thread_id);
        let external_holder = self.overlapping_external_lease_id(&key);
        let slot = self.slots.get_mut(&key)?;
        if slot
            .holder
            .as_ref()
            .is_some_and(|holder| holder.thread_id == thread_id && holder.turn_id == held_turn_id)
        {
            slot.holder = None;
        }
        let promoted = if external_holder.is_none() {
            slot.queue.pop_front()
        } else {
            None
        };
        if let Some(next) = &promoted {
            self.queued_by_thread.remove(&next.thread_id);
            slot.holder = Some(LeaseHolder {
                thread_id: next.thread_id,
                turn_id: next.turn_id,
            });
            self.held_by_thread
                .insert(next.thread_id, (key.clone(), next.turn_id));
        }
        let holder_id = slot
            .holder
            .as_ref()
            .map(|holder| holder.thread_id)
            .or(external_holder);
        let queue_updates = collect_queue_updates(slot, holder_id);
        if slot.holder.is_none() && slot.queue.is_empty() {
            self.slots.remove(&key);
        }
        Some(LeaseReleaseOutcome {
            promoted,
            queue_updates,
        })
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
    holder_thread_id: Option<Uuid>,
) -> Vec<QueuePositionUpdate> {
    let Some(holder_thread_id) = holder_thread_id else {
        return Vec::new();
    };
    slot.queue
        .iter()
        .enumerate()
        .map(|(index, entry)| QueuePositionUpdate {
            thread_id: entry.thread_id,
            turn_id: entry.turn_id,
            position: index + 1,
            holder_thread_id,
        })
        .collect()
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
    let resolved = inner.instance_resolver.resolve_for_turn(&record);
    let checkpoint_hook = inner
        .checkpoint_hook
        .read()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .clone();
    let is_local_workspace = resolved.as_ref().ok().is_some_and(|settings| {
        inner
            .providers
            .get(settings.provider.as_str())
            .is_some_and(|provider| provider.workspace_binding(settings) == WorkspaceBinding::Local)
    });
    let captured_before = if is_local_workspace
        && next.input.permission_mode.requires_write_lease()
        && record.provider.server_url.is_none()
        && let Some(hook) = checkpoint_hook.as_ref()
    {
        hook.capture_before(
            next.thread_id,
            next.turn_id,
            record.workspace_id,
            record.execution_root().to_path_buf(),
        )
        .await;
        true
    } else {
        false
    };
    let (mcp_endpoint, suppressed_native) = match resolved.as_ref() {
        Ok(settings) => {
            super::commands::extensions::prepare_session_mcp_endpoint_inner(
                &inner,
                &record,
                &settings.provider,
            )
            .await
        }
        Err(_) => (None, Vec::new()),
    };
    let mut state = inner.state.lock().await;
    if state.shutting_down
        || state.deleting_threads.contains(&next.thread_id)
        || !state.live_turns.get(&next.thread_id).is_some_and(|live| {
            live.turn_id() == next.turn_id && live.status() == TurnStatus::Starting
        })
    {
        drop(state);
        if captured_before && let Some(hook) = checkpoint_hook {
            hook.abort_before(next.thread_id, next.turn_id).await;
        }
        return;
    }
    let runtime_settings = match resolved {
        Ok(settings) => settings,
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
        .get(runtime_settings.provider.as_str())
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
        runtime_settings,
        provider,
        next.input,
        mcp_endpoint,
        suppressed_native,
    );
}
