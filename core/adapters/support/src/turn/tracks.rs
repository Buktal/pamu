//! Bounded per-block text, reasoning, and tool-call lifecycle trackers used by `TurnDriver`.

use std::num::NonZeroUsize;

use lru::LruCache;
use uuid::Uuid;

use pamu_provider_api::{ProviderEvent, ToolCallStatus, ToolKind};

/// Upper bound in bytes retained per reasoning item prefix for delta/snapshot deduplication (64 KiB).
pub const MAX_REASONING_BYTES: usize = 64 * 1024;

/// Upper bound in bytes retained per assistant text block prefix for delta/snapshot deduplication (64 KiB).
pub const MAX_TEXT_BLOCK_TRACK_BYTES: usize = 64 * 1024;

/// Upper bound in bytes retained per tool call output prefix for cumulative snapshot diffing (64 KiB).
pub const MAX_TOOL_OUTPUT_TRACK_BYTES: usize = 64 * 1024;

/// Upper bound in UTF-8 bytes retained for an active turn's compaction summary buffer (64 KiB).
pub const MAX_COMPACTION_SUMMARY_BYTES: usize = 64 * 1024;

/// Upper bound on active/recent tool calls retained in one turn's `ToolCallTrack` LRU map.
pub const MAX_TRACKED_TOOL_CALLS: usize = 512;

/// Upper bound on terminal tool call IDs retained for duplicate/late-event suppression in one turn.
pub const MAX_COMPLETED_TOOL_CALLS: usize = 2048;

/// Upper bound on concurrent assistant text block deduplication keys retained in one `TurnDriver`.
pub const MAX_TRACKED_TEXT_BLOCKS: usize = 128;

/// Upper bound on reasoning item deduplication keys retained in one `TurnDriver`.
pub const MAX_TRACKED_REASONING_ITEMS: usize = 128;

/// Upper bound on concurrent pending interaction requests tracked in one `TurnDriver`.
pub const MAX_PENDING_INTERACTION_REQUESTS: usize = 64;

/// Constructs a bounded `LruCache` from a non-zero compile-time capacity constant.
pub(super) fn bounded_lru<K: std::hash::Hash + Eq, V>(capacity: usize) -> LruCache<K, V> {
    LruCache::new(NonZeroUsize::new(capacity.max(1)).expect("non-zero capacity"))
}

/// Shared bounded leading-prefix tracker supporting both incremental deltas and cumulative snapshots.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
struct BoundedPrefixTrack {
    prefix: String,
    emitted_bytes: usize,
}

impl BoundedPrefixTrack {
    /// Reconciles an incremental (`delta = true`) or cumulative (`delta = false`) chunk against
    /// the bounded prefix and total emitted byte count, returning only newly unseen bytes.
    fn reconcile<'a>(&mut self, text: &'a str, delta: bool, max_bytes: usize) -> &'a str {
        let next = if delta || self.emitted_bytes == 0 {
            text
        } else if self.emitted_bytes == self.prefix.len() {
            text.strip_prefix(self.prefix.as_str()).unwrap_or("")
        } else if text.starts_with(self.prefix.as_str())
            && text.len() > self.emitted_bytes
            && text.is_char_boundary(self.emitted_bytes)
        {
            &text[self.emitted_bytes..]
        } else {
            ""
        };
        if next.is_empty() {
            return "";
        }
        // Only extend `prefix` while it is still contiguous with the stream head; once
        // `emitted_bytes > prefix.len()`, freeze `prefix` at the char boundary so future
        // cumulative snapshots continue to match `text.starts_with(&self.prefix)`.
        if self.emitted_bytes == self.prefix.len() {
            append_bounded_utf8(&mut self.prefix, next, max_bytes);
        }
        self.emitted_bytes = self.emitted_bytes.saturating_add(next.len());
        next
    }
}

/// Bounded per-block assistant text deduplication state retaining at most `MAX_TEXT_BLOCK_TRACK_BYTES`
/// of the leading UTF-8 prefix alongside the total emitted byte count.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct TextTrack {
    inner: BoundedPrefixTrack,
}

impl TextTrack {
    /// Creates an empty text block tracker with zero emitted bytes.
    pub fn new() -> Self {
        Self::default()
    }

    /// Returns the bounded leading UTF-8 prefix retained for snapshot reconciliation.
    pub fn prefix(&self) -> &str {
        &self.inner.prefix
    }

    /// Returns the total UTF-8 byte count emitted so far for this text block.
    pub fn emitted_bytes(&self) -> usize {
        self.inner.emitted_bytes
    }

    /// Reconciles an incremental (`delta = true`) or cumulative snapshot (`delta = false`) chunk
    /// against the bounded 64 KiB prefix and total emitted byte count.
    pub fn reconcile<'a>(&mut self, text: &'a str, delta: bool) -> &'a str {
        self.inner
            .reconcile(text, delta, MAX_TEXT_BLOCK_TRACK_BYTES)
    }
}

/// Bounded per-item reasoning deduplication state retaining at most `MAX_REASONING_BYTES` of the
/// leading UTF-8 prefix alongside the total emitted byte count and completion flag.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct ReasoningTrack {
    inner: BoundedPrefixTrack,
    completed: bool,
}

impl ReasoningTrack {
    /// Creates an empty reasoning tracker with zero emitted bytes.
    pub fn new() -> Self {
        Self::default()
    }

    /// Returns the bounded leading UTF-8 prefix retained for snapshot reconciliation.
    pub fn prefix(&self) -> &str {
        &self.inner.prefix
    }

    /// Returns the total UTF-8 byte count emitted so far for this reasoning item.
    pub fn emitted_bytes(&self) -> usize {
        self.inner.emitted_bytes
    }

    /// Reconciles an incremental (`delta = true`) or cumulative snapshot (`delta = false`) chunk
    /// against the bounded 64 KiB prefix and total emitted byte count.
    pub fn reconcile<'a>(&mut self, text: &'a str, delta: bool) -> &'a str {
        self.inner.reconcile(text, delta, MAX_REASONING_BYTES)
    }

    /// Marks this reasoning item completed, returning `true` only once and only if text was emitted.
    pub fn mark_completed(&mut self) -> bool {
        if self.inner.emitted_bytes == 0 || self.completed {
            return false;
        }
        self.completed = true;
        true
    }
}

/// Normalized descriptor emitted once when a tool call first starts.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ToolCallStart {
    pub call_id: String,
    pub kind: ToolKind,
    pub tool_name: String,
    pub title: String,
    pub command: Option<String>,
    pub input: Option<String>,
}

/// Partial metadata update for an already-started, non-completed tool call.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ToolCallUpdate {
    pub call_id: String,
    pub kind: Option<ToolKind>,
    pub tool_name: Option<String>,
    pub title: Option<String>,
    pub command: Option<String>,
    pub input: Option<String>,
    pub status: Option<ToolCallStatus>,
}

/// Normalized terminal payload emitted once when a tool call finishes.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ToolCallCompletion {
    pub call_id: String,
    pub status: ToolCallStatus,
    pub output: Option<String>,
    pub result: Option<String>,
    pub exit_code: Option<i32>,
    pub error: Option<String>,
}

/// Tracked metadata and bounded cumulative output diff state for a single tool call.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TrackedToolCall {
    pub kind: ToolKind,
    pub tool_name: String,
    pub title: String,
    pub command: Option<String>,
    emitted_output_prefix: String,
    emitted_output_bytes: usize,
    completed: bool,
}

impl TrackedToolCall {
    /// Returns the bounded output prefix retained for cumulative snapshot diffing.
    pub fn emitted_output_prefix(&self) -> &str {
        &self.emitted_output_prefix
    }

    /// Returns the total output byte count emitted for this tool call.
    pub fn emitted_output_bytes(&self) -> usize {
        self.emitted_output_bytes
    }

    /// Returns whether this tool call has already settled with `ToolCallCompleted`.
    pub fn is_completed(&self) -> bool {
        self.completed
    }
}

/// Per-turn tool call lifecycle tracker deduplicating starts, progressive updates,
/// streaming/cumulative output chunks, and completions under explicit LRU bounds.
#[derive(Debug)]
pub struct ToolCallTrack {
    calls: LruCache<String, TrackedToolCall>,
    completed: LruCache<String, ()>,
}

impl Default for ToolCallTrack {
    /// Creates an empty bounded tool call tracker using `MAX_TRACKED_TOOL_CALLS` and `MAX_COMPLETED_TOOL_CALLS`.
    fn default() -> Self {
        Self::new()
    }
}

impl ToolCallTrack {
    /// Creates an empty per-turn tool call tracker bounded by LRU eviction.
    pub fn new() -> Self {
        Self {
            calls: bounded_lru(MAX_TRACKED_TOOL_CALLS),
            completed: bounded_lru(MAX_COMPLETED_TOOL_CALLS),
        }
    }

    /// Returns the number of tool call descriptors currently retained in the LRU cache.
    pub fn tracked_len(&self) -> usize {
        self.calls.len()
    }

    /// Returns the number of terminal call IDs currently retained for completion deduplication.
    pub fn completed_len(&self) -> usize {
        self.completed.len()
    }

    /// Returns tracked metadata for `call_id` if the call is still retained.
    pub fn get(&self, call_id: &str) -> Option<&TrackedToolCall> {
        self.calls.peek(call_id)
    }

    /// Returns whether `call_id` has already emitted `ToolCallStarted` and is currently tracked.
    pub fn is_started(&self, call_id: &str) -> bool {
        self.calls.contains(call_id)
    }

    /// Registers a tool call on first sight and produces `ToolCallStarted`.
    pub fn start(&mut self, turn_id: Uuid, start: ToolCallStart) -> Option<ProviderEvent> {
        if self.calls.contains(&start.call_id) || self.completed.contains(&start.call_id) {
            return None;
        }
        self.calls.put(
            start.call_id.clone(),
            TrackedToolCall {
                kind: start.kind,
                tool_name: start.tool_name.clone(),
                title: start.title.clone(),
                command: start.command.clone(),
                emitted_output_prefix: String::new(),
                emitted_output_bytes: 0,
                completed: false,
            },
        );
        Some(ProviderEvent::ToolCallStarted {
            turn_id,
            call_id: start.call_id,
            kind: start.kind,
            tool_name: start.tool_name,
            title: start.title,
            command: start.command,
            input: start.input,
        })
    }

    /// Updates tracked metadata for an active tool call and emits `ToolCallUpdated` when changed.
    pub fn update(&mut self, turn_id: Uuid, update: ToolCallUpdate) -> Option<ProviderEvent> {
        if self.completed.contains(&update.call_id) {
            return None;
        }
        let tracked = self.calls.get_mut(&update.call_id)?;
        if let Some(kind) = update.kind {
            tracked.kind = kind;
        }
        if let Some(tool_name) = update.tool_name {
            tracked.tool_name = tool_name;
        }
        if let Some(ref title) = update.title {
            tracked.title = title.clone();
        }
        if let Some(ref command) = update.command {
            tracked.command = Some(command.clone());
        }
        let has_visible_change = update.kind.is_some()
            || update.title.is_some()
            || update.command.is_some()
            || update.input.is_some()
            || update.status.is_some();
        if !has_visible_change {
            return None;
        }
        Some(ProviderEvent::ToolCallUpdated {
            turn_id,
            call_id: update.call_id,
            kind: update.kind,
            title: update.title,
            command: update.command,
            input: update.input,
            status: update.status,
        })
    }

    /// Starts a tool call if unseen, or emits `ToolCallUpdated` if already active.
    pub fn start_or_update(&mut self, turn_id: Uuid, desc: ToolCallStart) -> Option<ProviderEvent> {
        if self.completed.contains(&desc.call_id) {
            return None;
        }
        if !self.calls.contains(&desc.call_id) {
            return self.start(turn_id, desc);
        }
        self.update(
            turn_id,
            ToolCallUpdate {
                call_id: desc.call_id,
                kind: Some(desc.kind),
                tool_name: Some(desc.tool_name),
                title: Some(desc.title),
                command: desc.command,
                input: desc.input,
                status: None,
            },
        )
    }

    /// Emits `ToolCallOutputDelta` for an incremental output chunk if not yet completed.
    pub fn push_output_delta(
        &mut self,
        turn_id: Uuid,
        call_id: &str,
        chunk: &str,
    ) -> Option<ProviderEvent> {
        if chunk.is_empty() || self.completed.contains(call_id) {
            return None;
        }
        if let Some(tracked) = self.calls.get_mut(call_id) {
            if tracked.emitted_output_bytes == tracked.emitted_output_prefix.len() {
                append_bounded_utf8(
                    &mut tracked.emitted_output_prefix,
                    chunk,
                    MAX_TOOL_OUTPUT_TRACK_BYTES,
                );
            }
            tracked.emitted_output_bytes = tracked.emitted_output_bytes.saturating_add(chunk.len());
        }
        Some(ProviderEvent::ToolCallOutputDelta {
            turn_id,
            call_id: call_id.to_string(),
            chunk: chunk.to_string(),
        })
    }

    /// Emits `ToolCallOutputDelta` for either a cumulative snapshot or an independent chunk.
    pub fn push_output_snapshot(
        &mut self,
        turn_id: Uuid,
        call_id: &str,
        full_or_chunk: &str,
    ) -> Option<ProviderEvent> {
        if full_or_chunk.is_empty() || self.completed.contains(call_id) {
            return None;
        }
        let tracked = self.calls.get_mut(call_id)?;
        let chunk = if tracked.emitted_output_bytes > 0
            && full_or_chunk.starts_with(tracked.emitted_output_prefix.as_str())
        {
            if full_or_chunk.len() <= tracked.emitted_output_bytes
                || !full_or_chunk.is_char_boundary(tracked.emitted_output_bytes)
            {
                return None;
            }
            &full_or_chunk[tracked.emitted_output_bytes..]
        } else {
            full_or_chunk
        };
        if chunk.is_empty() {
            return None;
        }
        if tracked.emitted_output_bytes == tracked.emitted_output_prefix.len() {
            append_bounded_utf8(
                &mut tracked.emitted_output_prefix,
                chunk,
                MAX_TOOL_OUTPUT_TRACK_BYTES,
            );
        }
        tracked.emitted_output_bytes = tracked.emitted_output_bytes.saturating_add(chunk.len());
        Some(ProviderEvent::ToolCallOutputDelta {
            turn_id,
            call_id: call_id.to_string(),
            chunk: chunk.to_string(),
        })
    }

    /// Emits `ToolCallCompleted` once per `call_id` and immediately frees retained prefix memory.
    pub fn complete(
        &mut self,
        turn_id: Uuid,
        completion: ToolCallCompletion,
    ) -> Option<ProviderEvent> {
        if self.completed.contains(&completion.call_id) {
            return None;
        }
        self.completed.put(completion.call_id.clone(), ());
        if let Some(tracked) = self.calls.peek_mut(&completion.call_id) {
            tracked.completed = true;
            tracked.emitted_output_prefix = String::new();
        }
        Some(ProviderEvent::ToolCallCompleted {
            turn_id,
            call_id: completion.call_id,
            status: completion.status,
            output: completion.output,
            result: completion.result,
            exit_code: completion.exit_code,
            error: completion.error,
        })
    }
}

/// Appends as many leading bytes of `addition` onto `prefix` as fit within `max_bytes`
/// without splitting a multi-byte UTF-8 codepoint.
pub fn append_bounded_utf8(prefix: &mut String, addition: &str, max_bytes: usize) {
    if prefix.len() >= max_bytes {
        return;
    }
    let remaining = max_bytes - prefix.len();
    let take = addition.floor_char_boundary(remaining.min(addition.len()));
    if take > 0 {
        prefix.push_str(&addition[..take]);
    }
}
