//! Single-source explicit capacity upper bounds exported to Rust runtime modules
//! and TypeScript (`packages/contracts/constants.ts`) per ADR 0014.

// --- Context Handoff bounds ---

/// Maximum token budget carried across a cross-provider context handoff (whichever limit hits first).
pub const CONTEXT_HANDOFF_MAX_TOKENS: u32 = 16_000;

/// Maximum UTF-8 byte budget carried across a cross-provider context handoff (64 KiB).
pub const CONTEXT_HANDOFF_MAX_BYTES: usize = 64 * 1024;

/// Conservative fallback context window assumed when a target model's window size is unknown.
pub const CONTEXT_HANDOFF_DEFAULT_CONTEXT_WINDOW: u32 = 128_000;

/// Minimum token headroom reserved for the new turn and model response on the target provider.
pub const CONTEXT_HANDOFF_MIN_RESERVE_TOKENS: u32 = 16_000;

/// Minimum percentage of the target model's context window reserved alongside `CONTEXT_HANDOFF_MIN_RESERVE_TOKENS`.
pub const CONTEXT_HANDOFF_RESERVE_PERCENT: u32 = 25;

/// Maximum UTF-8 bytes retained for any single carried message in a deterministic handoff payload (6 KiB).
pub const CONTEXT_HANDOFF_MAX_MESSAGE_BYTES: usize = 6 * 1024;

/// Maximum UTF-8 bytes retained for any single tool call summary in a deterministic handoff payload (512 B).
pub const CONTEXT_HANDOFF_MAX_TOOL_SUMMARY_BYTES: usize = 512;

// --- Native Session Scan & Import bounds ---

pub use pamu_provider_api::{
    NATIVE_SESSION_FILE_TIMEOUT_MS, NATIVE_SESSION_META_MAX_BYTES, NATIVE_SESSION_META_MAX_LINES,
    NATIVE_SESSION_SCAN_MAX_TOTAL, NATIVE_SESSION_SCAN_PAGE_SIZE, NATIVE_SESSION_SCAN_TIMEOUT_MS,
};

/// Maximum recent turns restored into local SQLite when importing an external native session.
pub const NATIVE_SESSION_IMPORT_MAX_TURNS: usize = 200;

/// Maximum cumulative UTF-8 text bytes restored into local SQLite when importing one native session (4 MiB).
pub const NATIVE_SESSION_IMPORT_MAX_BYTES: usize = 4 * 1024 * 1024;

// --- Context Compaction bounds ---

/// Wall-clock timeout for one provider context compaction operation (180 seconds).
pub const CONTEXT_COMPACTION_TIMEOUT_MS: u64 = 180_000;

/// Interrupt watchdog timeout when cancelling an in-flight context compaction (15 seconds).
pub const CONTEXT_COMPACTION_INTERRUPT_WATCHDOG_MS: u64 = 15_000;

/// Maximum queued maintenance compaction commands allowed per thread while a turn is active.
pub const MAX_QUEUED_COMPACTIONS_PER_THREAD: usize = 1;

// --- Thread Fork & Session Bindings bounds ---

/// Wall-clock timeout for the native provider fork call itself (30 seconds).
pub const THREAD_FORK_NATIVE_TIMEOUT_MS: u64 = 30_000;

/// Maximum historical native session bindings retained per thread (same-instance switches reuse in place;
/// overflow evicts the oldest inactive binding FIFO).
pub const MAX_SESSION_BINDINGS_PER_THREAD: usize = 64;

// --- Native Subagents bounds ---

/// Maximum persisted native subagents with retained trace items per thread (overflow prunes earliest
/// terminated subagent details FIFO while preserving total count).
pub const MAX_SUBAGENTS_PER_THREAD: usize = 128;

/// Maximum persisted read-only trace items retained per native subagent (overflow evicts oldest items).
pub const MAX_ITEMS_PER_SUBAGENT: usize = 500;

/// Maximum UTF-8 bytes retained per subagent item text/output field (64 KiB, aligned with ADR 0004).
pub const MAX_SUBAGENT_ITEM_TEXT_BYTES: usize = 64 * 1024;

/// Maximum ended subagent detail payloads cached simultaneously in the desktop renderer LRU.
pub const MAX_CACHED_ENDED_SUBAGENTS_UI: usize = 16;
