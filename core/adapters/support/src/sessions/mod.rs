//! Shared native session discovery and history normalization helpers reused across provider
//! adapters: bounded file prefix pre-reading (16 lines / 64 KiB), mtime-ordered bounded parallel
//! scanning with LRU metadata caching, RFC 3339 / epoch timestamp parsing, workspace path
//! matching, preview compaction, deterministic offset pagination, and bounded history collection.

mod history;
mod scan;

pub use self::{
    history::{
        DEFAULT_IMPORT_FIELD_MAX_BYTES, DEFAULT_IMPORT_MAX_BYTES, DEFAULT_IMPORT_MAX_TURNS,
        ImportedHistoryCollector, MAX_LOCAL_HISTORY_FILE_BYTES, MAX_LOCAL_HISTORY_LINES,
        open_bounded_jsonl_tail,
    },
    scan::{
        DEFAULT_FILE_SCAN_TIMEOUT, DEFAULT_META_MAX_BYTES, DEFAULT_META_MAX_LINES,
        DEFAULT_SCAN_CONCURRENCY, DEFAULT_SCAN_MAX_TOTAL, DEFAULT_SCAN_PAGE_SIZE,
        DEFAULT_SESSION_META_CACHE_CAPACITY, DEFAULT_TOTAL_SCAN_TIMEOUT, EpochParseMode,
        MIN_UNIX_EPOCH_MILLIS, MIN_UNIX_EPOCH_SECONDS, SessionFileCacheKey, SessionMetaCache,
        compact_preview, file_mtime_ms, filter_by_workspace, is_excluded_session_path,
        normalize_workspace_key, paginate_summaries, parse_epoch_value_ms, parse_iso8601_ms,
        parse_quota_reset_ms, parse_rfc3339_utc_ms, parse_timestamp_ms, read_bounded_prefix_lines,
        scan_files_with_budgets, scan_files_with_budgets_cached, workspace_matches,
    },
};
