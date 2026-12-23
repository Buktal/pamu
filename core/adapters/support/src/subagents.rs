//! Bounded native subagent lifecycle and interaction-bubbling state machine shared across adapters.
//! Tracks child subagents by native identifier, manages `Waiting <-> Running` transitions for
//! bubbled interactions, and prunes settled historical entries in FIFO order after each parent turn.

use std::collections::{HashMap, VecDeque};

use pamu_provider_api::{ProviderEvent, SubagentLifecycleUpdate, SubagentOrigin, SubagentStatus};
use uuid::Uuid;

/// Default maximum number of settled subagent records retained across turns within one session.
pub const DEFAULT_MAX_SUBAGENT_HISTORY: usize = 128;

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
    entries: HashMap<String, SubagentEntry<E>>,
    insertion_order: VecDeque<String>,
    interaction_to_subagent: HashMap<Uuid, String>,
    max_history: usize,
}

impl<E> Default for SubagentRegistry<E> {
    /// Creates an empty registry bounded by [`DEFAULT_MAX_SUBAGENT_HISTORY`].
    fn default() -> Self {
        Self::new(DEFAULT_MAX_SUBAGENT_HISTORY)
    }
}

impl<E> SubagentRegistry<E> {
    /// Creates an empty registry retaining at most `max_history` entries after turn-end pruning.
    pub fn new(max_history: usize) -> Self {
        Self {
            entries: HashMap::new(),
            insertion_order: VecDeque::new(),
            interaction_to_subagent: HashMap::new(),
            max_history,
        }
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
        self.entries.contains_key(native_subagent_id)
    }

    /// Returns a shared reference to a tracked subagent entry by native identifier.
    pub fn get(&self, native_subagent_id: &str) -> Option<&SubagentEntry<E>> {
        self.entries.get(native_subagent_id)
    }

    /// Returns a mutable reference to a tracked subagent entry by native identifier.
    pub fn get_mut(&mut self, native_subagent_id: &str) -> Option<&mut SubagentEntry<E>> {
        self.entries.get_mut(native_subagent_id)
    }

    /// Looks up an existing subagent entry or inserts one created by `make_entry`, recording FIFO order.
    pub fn get_or_insert_with(
        &mut self,
        native_subagent_id: String,
        make_entry: impl FnOnce(&str) -> SubagentEntry<E>,
    ) -> &mut SubagentEntry<E> {
        if !self.entries.contains_key(&native_subagent_id) {
            let entry = make_entry(&native_subagent_id);
            self.insertion_order.push_back(native_subagent_id.clone());
            self.entries.insert(native_subagent_id.clone(), entry);
        }
        self.entries
            .get_mut(&native_subagent_id)
            .expect("inserted subagent entry must exist")
    }

    /// Marks `native_subagent_id` as `Waiting` for `request_id` and returns its `SubagentOrigin`
    /// together with the updated lifecycle event.
    pub fn begin_interaction(
        &mut self,
        turn_id: Uuid,
        native_subagent_id: &str,
        request_id: Uuid,
    ) -> Option<(SubagentOrigin, ProviderEvent)> {
        let entry = self.entries.get_mut(native_subagent_id)?;
        entry.status = SubagentStatus::Waiting;
        self.interaction_to_subagent
            .insert(request_id, native_subagent_id.to_string());
        let origin = SubagentOrigin {
            subagent_id: entry.native_subagent_id.clone(),
            name: entry.name.clone(),
            role: entry.role.clone(),
        };
        Some((origin, entry.lifecycle_event(turn_id)))
    }

    /// Restores a waiting subagent back to `Running` when `request_id` settles.
    pub fn end_interaction(&mut self, turn_id: Uuid, request_id: Uuid) -> Option<ProviderEvent> {
        let subagent_id = self.interaction_to_subagent.remove(&request_id)?;
        let entry = self.entries.get_mut(&subagent_id)?;
        if entry.status == SubagentStatus::Waiting {
            entry.status = SubagentStatus::Running;
            return Some(entry.lifecycle_event(turn_id));
        }
        None
    }

    /// Clears per-turn interaction links and prunes oldest settled (non-active) entries in FIFO
    /// order so long-lived sessions never accumulate unbounded subagent history.
    pub fn finish_turn(&mut self) {
        self.interaction_to_subagent.clear();
        if self.entries.len() <= self.max_history {
            return;
        }
        let mut retained_order = VecDeque::with_capacity(self.insertion_order.len());
        while let Some(id) = self.insertion_order.pop_front() {
            let should_evict = self.entries.len() > self.max_history
                && self
                    .entries
                    .get(&id)
                    .is_some_and(|entry| !entry.status.is_active());
            if should_evict {
                self.entries.remove(&id);
            } else if self.entries.contains_key(&id) {
                retained_order.push_back(id);
            }
        }
        self.insertion_order = retained_order;
    }
}
