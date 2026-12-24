//! Bounded native subagent lifecycle and interaction-bubbling state machine shared across adapters.
//! Tracks child subagents in an `lru::LruCache` with immediate insert-time eviction of settled
//! entries past `max_history` and a hard cross-turn cap (`max_total`) preventing leaked remote
//! subagents that never emit terminal events from accumulating unbounded memory.

use std::num::NonZeroUsize;

use lru::LruCache;
use pamu_provider_api::{ProviderEvent, SubagentLifecycleUpdate, SubagentOrigin, SubagentStatus};
use uuid::Uuid;

/// Default maximum number of settled subagent records retained across turns within one session.
pub const DEFAULT_MAX_SUBAGENT_HISTORY: usize = 128;

/// Default hard upper bound on total tracked subagents (including active/unsettled entries) per session.
pub const DEFAULT_MAX_TOTAL_SUBAGENTS: usize = DEFAULT_MAX_SUBAGENT_HISTORY * 2;

/// Hard upper bound on concurrent bubbled subagent interaction links retained within one turn.
pub const MAX_SUBAGENT_INTERACTIONS: usize = 256;

/// Tracked metadata for one native subagent with optional adapter-specific extra state `E`.
#[derive(Clone, Debug)]
pub struct SubagentEntry<E = ()> {
    pub native_subagent_id: String,
    pub parent_tool_call_id: Option<String>,
    pub name: String,
    pub role: Option<String>,
    pub task_title: Option<String>,
    pub prompt_preview: Option<String>,
    pub status: SubagentStatus,
    pub has_detailed_stream: bool,
    pub current_step_summary: Option<String>,
    pub error: Option<String>,
    pub extra: E,
}

impl<E> SubagentEntry<E> {
    /// Builds a `ProviderEvent::SubagentLifecycle` snapshot from this tracked entry.
    pub fn lifecycle_event(&self, turn_id: Uuid) -> ProviderEvent {
        ProviderEvent::SubagentLifecycle {
            turn_id,
            update: SubagentLifecycleUpdate {
                native_subagent_id: self.native_subagent_id.clone(),
                parent_tool_call_id: self.parent_tool_call_id.clone(),
                name: self.name.clone(),
                role: self.role.clone(),
                task_title: self.task_title.clone(),
                prompt_preview: self.prompt_preview.clone(),
                status: self.status,
                can_cancel: self.status.is_active(),
                has_detailed_stream: self.has_detailed_stream,
                current_step_summary: self.current_step_summary.clone(),
                error: self.error.clone(),
            },
        }
    }
}

/// Bounded per-session registry tracking native subagent lifecycles and bubbled interactions.
pub struct SubagentRegistry<E = ()> {
    entries: LruCache<String, SubagentEntry<E>>,
    interaction_to_subagent: LruCache<Uuid, String>,
    max_history: usize,
    max_total: usize,
}

impl<E> Default for SubagentRegistry<E> {
    /// Creates an empty registry bounded by [`DEFAULT_MAX_SUBAGENT_HISTORY`] and [`DEFAULT_MAX_TOTAL_SUBAGENTS`].
    fn default() -> Self {
        Self::with_limits(DEFAULT_MAX_SUBAGENT_HISTORY, DEFAULT_MAX_TOTAL_SUBAGENTS)
    }
}

impl<E> SubagentRegistry<E> {
    /// Creates an empty registry retaining at most `max_history` settled entries and a hard ceiling
    /// of `max_history * 2` total entries (including unsettled active subagents).
    pub fn new(max_history: usize) -> Self {
        let clamped = max_history.max(1);
        let max_total = clamped.saturating_mul(2).max(clamped);
        Self::with_limits(clamped, max_total)
    }

    /// Creates an empty registry with explicit settled (`max_history`) and hard total (`max_total`) bounds.
    pub fn with_limits(max_history: usize, max_total: usize) -> Self {
        let clamped_history = max_history.max(1);
        let clamped_total = max_total.max(clamped_history);
        Self {
            entries: LruCache::new(NonZeroUsize::new(clamped_total).expect("non-zero max_total")),
            interaction_to_subagent: LruCache::new(
                NonZeroUsize::new(MAX_SUBAGENT_INTERACTIONS).expect("non-zero interaction cap"),
            ),
            max_history: clamped_history,
            max_total: clamped_total,
        }
    }

    /// Returns the configured hard upper bound on total tracked subagent entries.
    pub fn max_total(&self) -> usize {
        self.max_total
    }

    /// Returns the number of tracked subagent entries currently retained in memory.
    pub fn len(&self) -> usize {
        self.entries.len()
    }

    /// Returns whether the registry tracks no subagents.
    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }

    /// Returns whether `native_subagent_id` is currently tracked by this registry.
    pub fn contains(&self, native_subagent_id: &str) -> bool {
        self.entries.contains(native_subagent_id)
    }

    /// Returns a shared reference to a tracked subagent entry by native identifier.
    pub fn get(&self, native_subagent_id: &str) -> Option<&SubagentEntry<E>> {
        self.entries.peek(native_subagent_id)
    }

    /// Returns a mutable reference to a tracked subagent entry without perturbing insertion order.
    pub fn get_mut(&mut self, native_subagent_id: &str) -> Option<&mut SubagentEntry<E>> {
        self.entries.peek_mut(native_subagent_id)
    }

    /// Looks up an existing subagent entry or inserts one created by `make_entry`, enforcing both
    /// settled (`max_history`) and hard total (`max_total`) bounds immediately at insert time.
    pub fn get_or_insert_with(
        &mut self,
        native_subagent_id: String,
        make_entry: impl FnOnce(&str) -> SubagentEntry<E>,
    ) -> &mut SubagentEntry<E> {
        if !self.entries.contains(&native_subagent_id) {
            self.evict_for_insert();
            let entry = make_entry(&native_subagent_id);
            self.entries.put(native_subagent_id.clone(), entry);
        }
        self.entries
            .peek_mut(&native_subagent_id)
            .expect("inserted subagent entry must exist")
    }

    /// Evicts oldest settled entries when at `max_history`, falling back to hard oldest-entry
    /// eviction when `max_total` is reached so leaked remote subagents cannot grow unbounded.
    fn evict_for_insert(&mut self) {
        if self.entries.len() >= self.max_history {
            let settled_victim = self
                .entries
                .iter()
                .rev()
                .find(|(_, entry)| !entry.status.is_active())
                .map(|(id, _)| id.clone());
            if let Some(victim) = settled_victim {
                self.entries.pop(&victim);
                self.purge_interactions_for(&victim);
            }
        }
        if self.entries.len() >= self.max_total
            && let Some((evicted_id, _)) = self.entries.pop_lru()
        {
            self.purge_interactions_for(&evicted_id);
        }
    }

    /// Removes any pending interaction mappings pointing at an evicted subagent ID.
    fn purge_interactions_for(&mut self, subagent_id: &str) {
        let stale: Vec<Uuid> = self
            .interaction_to_subagent
            .iter()
            .filter(|(_, owner)| owner.as_str() == subagent_id)
            .map(|(req_id, _)| *req_id)
            .collect();
        for req_id in stale {
            self.interaction_to_subagent.pop(&req_id);
        }
    }

    /// Marks `native_subagent_id` as `Waiting` for `request_id` and returns its `SubagentOrigin`
    /// together with the updated lifecycle event.
    pub fn begin_interaction(
        &mut self,
        turn_id: Uuid,
        native_subagent_id: &str,
        request_id: Uuid,
    ) -> Option<(SubagentOrigin, ProviderEvent)> {
        let entry = self.entries.peek_mut(native_subagent_id)?;
        entry.status = SubagentStatus::Waiting;
        let origin = SubagentOrigin {
            subagent_id: entry.native_subagent_id.clone(),
            name: entry.name.clone(),
            role: entry.role.clone(),
        };
        let event = entry.lifecycle_event(turn_id);
        self.interaction_to_subagent
            .put(request_id, native_subagent_id.to_string());
        Some((origin, event))
    }

    /// Restores a waiting subagent back to `Running` when `request_id` settles.
    pub fn end_interaction(&mut self, turn_id: Uuid, request_id: Uuid) -> Option<ProviderEvent> {
        let subagent_id = self.interaction_to_subagent.pop(&request_id)?;
        let entry = self.entries.peek_mut(&subagent_id)?;
        if entry.status == SubagentStatus::Waiting {
            entry.status = SubagentStatus::Running;
            return Some(entry.lifecycle_event(turn_id));
        }
        None
    }

    /// Clears per-turn interaction links and prunes oldest settled (non-active) entries down to
    /// `max_history` while preserving active entries up to `max_total`.
    pub fn finish_turn(&mut self) {
        self.interaction_to_subagent.clear();
        if self.entries.len() <= self.max_history {
            return;
        }
        let excess = self.entries.len() - self.max_history;
        let victims: Vec<String> = self
            .entries
            .iter()
            .rev()
            .filter(|(_, entry)| !entry.status.is_active())
            .take(excess)
            .map(|(id, _)| id.clone())
            .collect();
        for id in victims {
            self.entries.pop(&id);
        }
    }
}
