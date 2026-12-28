//! Core `TurnDriver<P>` state machine coordinating start, text/reasoning deduplication,
//! tool calls, compaction cycles, context usage, pending interactions, and terminal ordering.

use lru::LruCache;
use uuid::Uuid;

use pamu_provider_api::{
    CompactionTrigger, ContextUsage, ProviderEvent, ProviderFailure, TurnStatus, TurnUsageReport,
};

use super::{
    compaction::TurnCompactionState,
    tracks::{
        MAX_PENDING_INTERACTION_REQUESTS, MAX_TRACKED_REASONING_ITEMS, MAX_TRACKED_TEXT_BLOCKS,
        ReasoningTrack, TextTrack, ToolCallCompletion, ToolCallStart, ToolCallTrack,
        ToolCallUpdate, TrackedToolCall, bounded_lru,
    },
};

/// The turn's outcome fact as reported by the native side; terminal states are ruled by `terminal_status`.
pub enum NativeOutcome {
    Completed,
    Interrupted,
    Failed(String),
}

/// Applies the single terminal-state rule: stopping always resolves to `Interrupted`;
/// otherwise follows the native outcome fact.
pub fn terminal_status(stopping: bool, outcome: NativeOutcome) -> (TurnStatus, Option<String>) {
    if stopping {
        return (TurnStatus::Interrupted, None);
    }
    match outcome {
        NativeOutcome::Failed(error) => (TurnStatus::Failed, Some(error)),
        NativeOutcome::Interrupted => (TurnStatus::Interrupted, None),
        NativeOutcome::Completed => (TurnStatus::Completed, None),
    }
}

/// Per-turn state machine combining single-shot start, assistant text reconciliation,
/// bounded reasoning deduplication, tool call lifecycle tracking, context compaction and usage
/// invalidation, pending interaction bookkeeping, and ordered terminal settlement.
pub struct TurnDriver<P> {
    id: Uuid,
    stopping: bool,
    started: bool,
    blocks: LruCache<String, TextTrack>,
    reasoning: LruCache<String, ReasoningTrack>,
    tools: ToolCallTrack,
    compaction: TurnCompactionState,
    requests: LruCache<Uuid, P>,
}

impl<P> TurnDriver<P> {
    /// Creates an empty standard turn driver keyed by the Pamu turn ID.
    pub fn new(id: Uuid) -> Self {
        Self::with_mode(id, false)
    }

    /// Creates a turn driver dedicated to a manual `/compact` turn (buffering assistant text as summary).
    pub fn new_compaction(id: Uuid) -> Self {
        Self::with_mode(id, true)
    }

    /// Constructs a turn driver with explicit manual-compaction mode.
    fn with_mode(id: Uuid, manual_compaction: bool) -> Self {
        Self {
            id,
            stopping: false,
            started: false,
            blocks: bounded_lru(MAX_TRACKED_TEXT_BLOCKS),
            reasoning: bounded_lru(MAX_TRACKED_REASONING_ITEMS),
            tools: ToolCallTrack::new(),
            compaction: TurnCompactionState::new(manual_compaction),
            requests: bounded_lru(MAX_PENDING_INTERACTION_REQUESTS),
        }
    }

    /// Returns whether this driver owns a dedicated manual `/compact` turn.
    pub fn is_manual_compaction(&self) -> bool {
        self.compaction.is_manual()
    }

    /// Updates manual-compaction mode when a turn is promoted to or falls back from `/compact`.
    pub fn set_manual_compaction(&mut self, manual: bool) {
        self.compaction.set_manual(manual);
    }

    /// Returns the number of assistant text block trackers currently retained.
    pub fn tracked_text_block_count(&self) -> usize {
        self.blocks.len()
    }

    /// Returns the number of reasoning item trackers currently retained.
    pub fn tracked_reasoning_count(&self) -> usize {
        self.reasoning.len()
    }

    /// Returns the number of pending interaction requests currently retained.
    pub fn pending_request_count(&self) -> usize {
        self.requests.len()
    }

    /// Returns the Pamu turn identifier owned by this driver.
    pub fn id(&self) -> Uuid {
        self.id
    }

    /// Marks the turn stopping and returns `true` only on the first call.
    pub fn mark_stopping(&mut self) -> bool {
        let first = !self.stopping;
        self.stopping = true;
        first
    }

    /// Returns whether this turn has been marked stopping by an interrupt request.
    pub fn is_stopping(&self) -> bool {
        self.stopping
    }

    /// Emits `TurnStarted` on the first real output; repeated calls emit nothing.
    pub fn mark_started(&mut self) -> Option<ProviderEvent> {
        if self.started {
            return None;
        }
        self.started = true;
        Some(ProviderEvent::TurnStarted { turn_id: self.id })
    }

    /// Reconciles assistant text for `key`: manual `/compact` turns capture prose into the bounded
    /// summary buffer instead of emitting `TextDelta`, while standard turns (including after mid-turn
    /// auto-compaction) continue emitting deduplicated `TextDelta` events.
    pub fn push_text(&mut self, key: &str, text: &str, delta: bool) -> Option<ProviderEvent> {
        if text.is_empty() {
            return None;
        }
        if self.compaction.is_manual() {
            self.compaction.capture_summary_text(text, delta);
            return None;
        }
        if !self.blocks.contains(key) {
            self.blocks.put(key.to_string(), TextTrack::new());
        }
        let track = self
            .blocks
            .get_mut(key)
            .expect("inserted text block track must exist");
        let addition = track.reconcile(text, delta);
        if addition.is_empty() {
            return None;
        }
        Some(ProviderEvent::TextDelta {
            turn_id: self.id,
            text: addition.to_string(),
        })
    }

    /// Clears accumulated assistant text blocks when a new assistant message begins.
    pub fn clear_text(&mut self) {
        self.blocks.clear();
    }

    /// Records a context-usage reading, suppressing noisy updates while compaction is active.
    pub fn record_context_usage(&mut self, usage: ContextUsage) -> Option<ProviderEvent> {
        self.compaction.record_context_usage(self.id, usage)
    }

    /// Records context usage for protocols that emit fresh post-compaction usage inside an active
    /// compaction cycle (attaching it to `CompactionCompleted` without premature emission).
    pub fn record_compaction_context_usage(
        &mut self,
        usage: ContextUsage,
    ) -> Option<ProviderEvent> {
        self.compaction
            .record_compaction_context_usage(self.id, usage)
    }

    /// Begins a compaction cycle using the driver's default trigger (`Manual` or `Auto`).
    pub fn begin_compaction(&mut self) -> Option<ProviderEvent> {
        let trigger = if self.compaction.is_manual() {
            CompactionTrigger::Manual
        } else {
            CompactionTrigger::Auto
        };
        self.compaction.begin(self.id, trigger)
    }

    /// Begins a compaction cycle with an explicit trigger, clearing stale pre-compaction context usage.
    pub fn begin_compaction_with_trigger(
        &mut self,
        trigger: CompactionTrigger,
    ) -> Option<ProviderEvent> {
        self.compaction.begin(self.id, trigger)
    }

    /// Settles the active compaction cycle once, returning any synthesized start and completion events.
    pub fn complete_compaction(
        &mut self,
        explicit_summary: Option<String>,
        explicit_usage: Option<ContextUsage>,
    ) -> Vec<ProviderEvent> {
        self.compaction
            .complete(self.id, explicit_summary, explicit_usage)
    }

    /// Marks the active compaction cycle failed once and returns `CompactionFailed`.
    pub fn fail_compaction(&mut self, message: impl Into<String>) -> Option<ProviderEvent> {
        self.compaction.fail(self.id, message.into())
    }

    /// Appends (`delta = true`) or reconciles (`delta = false`) reasoning text for `item_id`.
    pub fn push_reasoning(
        &mut self,
        item_id: &str,
        text: &str,
        delta: bool,
    ) -> Option<ProviderEvent> {
        if text.is_empty() {
            return None;
        }
        if !self.reasoning.contains(item_id) {
            self.reasoning
                .put(item_id.to_string(), ReasoningTrack::new());
        }
        let track = self
            .reasoning
            .get_mut(item_id)
            .expect("inserted reasoning track must exist");
        let addition = track.reconcile(text, delta);
        if addition.is_empty() {
            return None;
        }
        Some(ProviderEvent::ReasoningDelta {
            turn_id: self.id,
            item_id: item_id.to_string(),
            text: addition.to_string(),
        })
    }

    /// Emits `ReasoningCompleted` once for `item_id` if reasoning text was previously emitted.
    pub fn complete_reasoning(&mut self, item_id: &str) -> Option<ProviderEvent> {
        let track = self.reasoning.get_mut(item_id)?;
        if !track.mark_completed() {
            return None;
        }
        Some(ProviderEvent::ReasoningCompleted {
            turn_id: self.id,
            item_id: item_id.to_string(),
        })
    }

    /// Returns a shared reference to the turn's tool call tracker.
    pub fn tools(&self) -> &ToolCallTrack {
        &self.tools
    }

    /// Returns tracked metadata for `call_id` if started on this turn.
    pub fn tracked_tool(&self, call_id: &str) -> Option<&TrackedToolCall> {
        self.tools.get(call_id)
    }

    /// Registers a started tool call once per `call_id` and returns `ToolCallStarted`.
    pub fn start_tool(&mut self, start: ToolCallStart) -> Option<ProviderEvent> {
        self.tools.start(self.id, start)
    }

    /// Emits `ToolCallUpdated` for an active tool call with changed metadata fields.
    pub fn update_tool(&mut self, update: ToolCallUpdate) -> Option<ProviderEvent> {
        self.tools.update(self.id, update)
    }

    /// Starts a tool call on first sight or updates it if already active and not completed.
    pub fn start_or_update_tool(&mut self, desc: ToolCallStart) -> Option<ProviderEvent> {
        self.tools.start_or_update(self.id, desc)
    }

    /// Emits `ToolCallOutputDelta` for an incremental output chunk if the call is not completed.
    pub fn push_tool_output_delta(&mut self, call_id: &str, chunk: &str) -> Option<ProviderEvent> {
        self.tools.push_output_delta(self.id, call_id, chunk)
    }

    /// Emits `ToolCallOutputDelta` by diffing a cumulative snapshot or chunk for a started call.
    pub fn push_tool_output_snapshot(
        &mut self,
        call_id: &str,
        full_or_chunk: &str,
    ) -> Option<ProviderEvent> {
        self.tools
            .push_output_snapshot(self.id, call_id, full_or_chunk)
    }

    /// Emits `ToolCallCompleted` once per `call_id`.
    pub fn complete_tool(&mut self, completion: ToolCallCompletion) -> Option<ProviderEvent> {
        self.tools.complete(self.id, completion)
    }

    /// Registers the adapter-side payload of a pending interaction under the LRU request cap.
    pub fn open_request(&mut self, id: Uuid, payload: P) {
        self.requests.put(id, payload);
    }

    /// Takes and deregisters a pending interaction by Pamu request ID.
    pub fn take_request(&mut self, id: Uuid) -> Option<P> {
        self.requests.pop(&id)
    }

    /// Finds the Pamu-side ID of a pending interaction matching `predicate`.
    pub fn find_request_where(&self, predicate: impl Fn(&P) -> bool) -> Option<Uuid> {
        self.requests
            .iter()
            .find(|(_, payload)| predicate(payload))
            .map(|(id, _)| *id)
    }

    /// Builds the terminal `TurnFinished` event with failure details attached only on `Failed`.
    fn build_turn_finished_event(
        turn_id: Uuid,
        status: TurnStatus,
        error: Option<String>,
        failure: Option<ProviderFailure>,
    ) -> ProviderEvent {
        ProviderEvent::TurnFinished {
            turn_id,
            status,
            error,
            failure: if status == TurnStatus::Failed {
                failure
            } else {
                None
            },
        }
    }

    /// Rules the terminal state and produces `TurnFinished`; pending interactions clear with the driver.
    pub fn finish(self, outcome: NativeOutcome) -> ProviderEvent {
        self.finish_with_failure(outcome, None)
    }

    /// Rules the terminal state and attaches structured failure details only when the final status is `Failed`.
    pub fn finish_with_failure(
        self,
        outcome: NativeOutcome,
        failure: Option<ProviderFailure>,
    ) -> ProviderEvent {
        let (status, error) = terminal_status(self.stopping, outcome);
        Self::build_turn_finished_event(self.id, status, error, failure)
    }

    /// Produces ordered terminal events: any unsettled compaction settlement first, then optional
    /// `TurnUsageRecorded`, and finally `TurnFinished`.
    pub fn finish_events(
        mut self,
        outcome: NativeOutcome,
        failure: Option<ProviderFailure>,
        usage_report: Option<TurnUsageReport>,
    ) -> Vec<ProviderEvent> {
        let (status, error) = terminal_status(self.stopping, outcome);
        let mut events = self
            .compaction
            .settle_on_finish(self.id, status, error.as_deref());
        if let Some(usage) = usage_report {
            events.push(ProviderEvent::TurnUsageRecorded {
                turn_id: self.id,
                usage,
            });
        }
        events.push(Self::build_turn_finished_event(
            self.id, status, error, failure,
        ));
        events
    }
}
