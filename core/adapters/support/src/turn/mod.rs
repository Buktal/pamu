//! Turn state machine primitives reused across Rust protocol adapters:
//! assistant text reconciliation, 64 KiB bounded reasoning deduplication (`ReasoningTrack`),
//! tool call lifecycle and output diff tracking (`ToolCallTrack`), per-turn context compaction
//! and usage tracking, single-shot `TurnStarted` semantics, and terminal event ordering.

mod compaction;
mod driver;
mod tracks;

pub use self::{
    compaction::build_compaction_rejection_events,
    driver::{NativeOutcome, TurnDriver, terminal_status},
    tracks::{
        MAX_COMPACTION_SUMMARY_BYTES, MAX_COMPLETED_TOOL_CALLS, MAX_PENDING_INTERACTION_REQUESTS,
        MAX_REASONING_BYTES, MAX_TEXT_BLOCK_TRACK_BYTES, MAX_TOOL_OUTPUT_TRACK_BYTES,
        MAX_TRACKED_REASONING_ITEMS, MAX_TRACKED_TEXT_BLOCKS, MAX_TRACKED_TOOL_CALLS,
        ReasoningTrack, TextTrack, ToolCallCompletion, ToolCallStart, ToolCallTrack,
        ToolCallUpdate, TrackedToolCall, append_bounded_utf8,
    },
};
