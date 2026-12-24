//! Shared native session discovery and history normalization helpers reused across provider
//! adapters: bounded file prefix pre-reading (16 lines / 64 KiB), RFC 3339 / epoch timestamp
//! parsing, workspace path matching, preview compaction, and deterministic offset pagination.

use std::{
    fs::File,
    io::{self, BufRead, BufReader, Read, Seek, SeekFrom},
    path::{Path, PathBuf},
    sync::Arc,
    time::{Duration, UNIX_EPOCH},
};

use pamu_provider_api::{
    ImportedToolSummary, ImportedTurnRecord, NATIVE_SESSION_FILE_TIMEOUT_MS,
    NATIVE_SESSION_IMPORT_MAX_BYTES, NATIVE_SESSION_IMPORT_MAX_TURNS,
    NATIVE_SESSION_META_MAX_BYTES, NATIVE_SESSION_META_MAX_LINES, NATIVE_SESSION_SCAN_MAX_TOTAL,
    NATIVE_SESSION_SCAN_PAGE_SIZE, NATIVE_SESSION_SCAN_TIMEOUT_MS, NativeSessionListPage,
    NativeSessionSummary,
};
use serde_json::Value;
use tokio::time::{Instant, timeout};

/// Single-source default per-file line budget for local JSONL metadata pre-reads.
pub const DEFAULT_META_MAX_LINES: usize = NATIVE_SESSION_META_MAX_LINES;

/// Single-source default per-file byte budget for local JSONL metadata pre-reads (64 KiB).
pub const DEFAULT_META_MAX_BYTES: usize = NATIVE_SESSION_META_MAX_BYTES;

/// Single-source default page size for native session list responses.
pub const DEFAULT_SCAN_PAGE_SIZE: u32 = NATIVE_SESSION_SCAN_PAGE_SIZE;

/// Single-source default total session cap per scan.
pub const DEFAULT_SCAN_MAX_TOTAL: usize = NATIVE_SESSION_SCAN_MAX_TOTAL as usize;

/// Single-source per-file parsing timeout for local JSONL scans (5 seconds).
pub const DEFAULT_FILE_SCAN_TIMEOUT: Duration =
    Duration::from_millis(NATIVE_SESSION_FILE_TIMEOUT_MS);

/// Single-source total wall-clock budget for local directory session scans (30 seconds).
pub const DEFAULT_TOTAL_SCAN_TIMEOUT: Duration =
    Duration::from_millis(NATIVE_SESSION_SCAN_TIMEOUT_MS);

/// Single-source read-side history turn budget (200 turns, ADR 0014).
pub const DEFAULT_IMPORT_MAX_TURNS: usize = NATIVE_SESSION_IMPORT_MAX_TURNS;

/// Single-source read-side history cumulative UTF-8 byte budget (4 MiB, ADR 0014).
pub const DEFAULT_IMPORT_MAX_BYTES: usize = NATIVE_SESSION_IMPORT_MAX_BYTES;

/// Default per-field UTF-8 byte cap retained when accumulating imported prompt/response text (64 KiB).
pub const DEFAULT_IMPORT_FIELD_MAX_BYTES: usize = 64 * 1024;

/// Maximum compact tool summaries retained per imported turn during read-side collection.
pub const MAX_IMPORTED_TOOLS_PER_TURN: usize = 64;

/// Safety ceiling on bytes read from a single local JSONL history file (32 MiB) so runaway logs
/// cannot exhaust memory before runtime 200-turn / 4 MiB truncation runs.
pub const MAX_LOCAL_HISTORY_FILE_BYTES: u64 = 32 * 1024 * 1024;

/// Maximum parsed lines retained from one local JSONL history file as a secondary memory bound.
pub const MAX_LOCAL_HISTORY_LINES: usize = 50_000;

/// Opens a local JSONL transcript bounded to its trailing `MAX_LOCAL_HISTORY_FILE_BYTES` window.
/// Returns `(reader, skipped_leading_bytes)` so callers mark `truncated = true` when large files clip.
pub fn open_bounded_jsonl_tail(path: &Path) -> io::Result<(BufReader<File>, bool)> {
    let mut file = File::open(path)?;
    let file_len = file.metadata().map(|meta| meta.len()).unwrap_or(0);
    if file_len <= MAX_LOCAL_HISTORY_FILE_BYTES {
        return Ok((BufReader::new(file), false));
    }
    file.seek(SeekFrom::Start(file_len - MAX_LOCAL_HISTORY_FILE_BYTES))?;
    let mut reader = BufReader::new(file);
    // Discard the partial first line after seeking into the middle of the file.
    let mut discard = Vec::new();
    let _ = reader.read_until(b'\n', &mut discard)?;
    Ok((reader, true))
}

/// Shared user/assistant message pairing accumulator normalizing external conversation logs
/// into ordered `ImportedTurnRecord` entries across Claude, OpenCode, and Pi adapters.
#[derive(Default)]
pub struct TurnPairAccumulator {
    turns: Vec<ImportedTurnRecord>,
    current: Option<ImportedTurnRecord>,
    max_response_bytes: Option<usize>,
    response_truncated: bool,
}

impl TurnPairAccumulator {
    /// Creates an accumulator that caps each turn's concatenated assistant response to `max_bytes`.
    pub fn with_max_response_bytes(max_bytes: usize) -> Self {
        Self {
            turns: Vec::new(),
            current: None,
            max_response_bytes: Some(max_bytes),
            response_truncated: false,
        }
    }

    /// Starts a new turn from a non-empty user prompt, flushing any previously open turn.
    pub fn push_user(&mut self, prompt: String, native_turn_ref: Option<String>, ts: Option<i64>) {
        if prompt.is_empty() {
            return;
        }
        if let Some(prev) = self.current.take() {
            self.turns.push(prev);
        }
        self.current = Some(ImportedTurnRecord {
            prompt,
            response: String::new(),
            tool_summaries: Vec::new(),
            native_turn_ref,
            started_at: ts,
            completed_at: ts,
        });
    }

    /// Appends assistant response prose and compact tool summaries onto the active turn.
    pub fn push_assistant(
        &mut self,
        text: String,
        tools: Vec<ImportedToolSummary>,
        native_turn_ref: Option<String>,
        ts: Option<i64>,
        update_ref: bool,
    ) {
        if text.is_empty() && tools.is_empty() {
            return;
        }
        let turn = self.current.get_or_insert_with(|| ImportedTurnRecord {
            prompt: String::new(),
            response: String::new(),
            tool_summaries: Vec::new(),
            native_turn_ref: native_turn_ref.clone(),
            started_at: ts,
            completed_at: ts,
        });
        if !text.is_empty() {
            if !turn.response.is_empty() {
                turn.response.push_str("\n\n");
            }
            turn.response.push_str(&text);
            if let Some(limit) = self.max_response_bytes
                && turn.response.len() > limit
            {
                let cut = turn.response.floor_char_boundary(limit);
                turn.response.truncate(cut);
                self.response_truncated = true;
            }
        }
        turn.tool_summaries.extend(tools);
        if update_ref && native_turn_ref.is_some() {
            turn.native_turn_ref = native_turn_ref;
        }
        if ts.is_some() {
            turn.completed_at = ts;
        }
    }

    /// Finalizes and returns all accumulated turns in chronological order.
    pub fn finish(self) -> Vec<ImportedTurnRecord> {
        self.finish_with_truncated().0
    }

    /// Finalizes and returns `(turns, truncated)` reflecting whether any response hit `max_response_bytes`.
    pub fn finish_with_truncated(mut self) -> (Vec<ImportedTurnRecord>, bool) {
        if let Some(last) = self.current.take() {
            self.turns.push(last);
        }
        (self.turns, self.response_truncated)
    }
}

/// Computes the cumulative UTF-8 byte footprint of one `ImportedTurnRecord`.
pub fn imported_turn_utf8_bytes(turn: &ImportedTurnRecord) -> usize {
    let tool_bytes: usize = turn
        .tool_summaries
        .iter()
        .map(|tool| {
            tool.tool_name.len() + tool.title.len() + tool.summary.as_deref().map_or(0, str::len)
        })
        .sum();
    turn.prompt.len() + turn.response.len() + tool_bytes
}

/// Clamps a single oversized imported turn in place so its UTF-8 text fits within `max_bytes`.
pub fn clamp_imported_turn_to_bytes(
    mut turn: ImportedTurnRecord,
    max_bytes: usize,
) -> ImportedTurnRecord {
    turn.tool_summaries.clear();
    let prompt_cut = turn
        .prompt
        .floor_char_boundary((max_bytes / 2).min(turn.prompt.len()));
    turn.prompt.truncate(prompt_cut);
    let remaining = max_bytes.saturating_sub(turn.prompt.len());
    let response_cut = turn
        .response
        .floor_char_boundary(remaining.min(turn.response.len()));
    turn.response.truncate(response_cut);
    turn
}

/// Retains the most recent `max_turns` and at most `max_bytes` UTF-8 bytes of imported turns,
/// dropping earliest turns first and returning `(kept_chronological, truncated, omitted_turns)`.
pub fn apply_history_import_budget(
    turns: Vec<ImportedTurnRecord>,
    max_turns: usize,
    max_bytes: usize,
) -> (Vec<ImportedTurnRecord>, bool, u32) {
    if turns.is_empty() {
        return (Vec::new(), false, 0);
    }
    let total = turns.len();
    if max_turns == 0 || max_bytes == 0 {
        return (Vec::new(), true, u32::try_from(total).unwrap_or(u32::MAX));
    }

    let mut kept_rev: Vec<ImportedTurnRecord> = Vec::with_capacity(total.min(max_turns));
    let mut used_bytes = 0usize;
    let mut truncated = false;

    for turn in turns.into_iter().rev() {
        if kept_rev.len() >= max_turns {
            truncated = true;
            break;
        }
        let cost = imported_turn_utf8_bytes(&turn);
        if used_bytes.saturating_add(cost) > max_bytes {
            if kept_rev.is_empty() {
                kept_rev.push(clamp_imported_turn_to_bytes(turn, max_bytes));
            }
            truncated = true;
            break;
        }
        used_bytes = used_bytes.saturating_add(cost);
        kept_rev.push(turn);
    }

    let omitted = u32::try_from(total.saturating_sub(kept_rev.len())).unwrap_or(u32::MAX);
    kept_rev.reverse();
    (kept_rev, truncated, omitted)
}

/// Reads at most `max_lines` lines and at most `max_bytes` UTF-8 bytes from the start of `path`.
pub fn read_bounded_prefix_lines(
    path: &Path,
    max_lines: usize,
    max_bytes: usize,
) -> io::Result<Vec<String>> {
    let file = File::open(path)?;
    let limited = file.take(max_bytes as u64);
    let mut reader = BufReader::new(limited);
    let mut lines = Vec::with_capacity(max_lines.min(32));
    let mut buf = Vec::with_capacity(1024);

    for _ in 0..max_lines {
        buf.clear();
        let read = reader.read_until(b'\n', &mut buf)?;
        if read == 0 {
            break;
        }
        let line = String::from_utf8_lossy(&buf)
            .trim_end_matches(['\r', '\n'])
            .to_string();
        if !line.trim().is_empty() {
            lines.push(line);
        }
    }
    Ok(lines)
}

/// Returns whether any path component indicates a subagent or worktree auxiliary directory.
pub fn is_excluded_session_path(path: &Path) -> bool {
    path.components().any(|component| {
        let name = component.as_os_str().to_string_lossy();
        name.eq_ignore_ascii_case("subagents") || name.eq_ignore_ascii_case("worktrees")
    })
}

/// Compacts arbitrary prompt/message text into a single-line preview capped at `max_chars` characters.
pub fn compact_preview(text: &str, max_chars: usize) -> Option<String> {
    let collapsed = text.split_whitespace().collect::<Vec<_>>().join(" ");
    if collapsed.is_empty() {
        return None;
    }
    let mut chars = collapsed.chars();
    let truncated: String = chars.by_ref().take(max_chars).collect();
    if chars.next().is_some() {
        Some(format!("{}…", truncated.trim_end()))
    } else {
        Some(truncated)
    }
}

/// Returns the file's modification time as Unix epoch milliseconds, if readable.
pub fn file_mtime_ms(path: &Path) -> Option<i64> {
    let modified = path.metadata().ok()?.modified().ok()?;
    let duration = modified.duration_since(UNIX_EPOCH).ok()?;
    i64::try_from(duration.as_millis()).ok()
}

/// Minimum plausible Unix timestamp in seconds (`2001-09-09T01:46:40Z`), rejecting small integers
/// like HTTP status codes or relative retry delays when parsing reset timestamps.
pub const MIN_UNIX_EPOCH_SECONDS: i64 = 1_000_000_000;

/// Minimum plausible Unix timestamp in milliseconds (`2001-09-09T01:46:40Z`).
pub const MIN_UNIX_EPOCH_MILLIS: i64 = 1_000_000_000_000;

/// Normalizes a numeric Unix timestamp (seconds or milliseconds) into epoch milliseconds.
/// Controls numeric epoch bounds and string timezone strictness when parsing JSON timestamps.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EpochParseMode {
    /// Accepts any Unix epoch integer/float and timezone-less civil ISO-8601 strings as UTC.
    PermissiveIso,
    /// Rejects integers below [`MIN_UNIX_EPOCH_SECONDS`] and accepts ISO-8601 or civil UTC strings.
    ModernIso,
    /// Rejects integers below [`MIN_UNIX_EPOCH_SECONDS`] and requires explicit RFC 3339 timezone offsets.
    ModernRfc3339,
}

impl EpochParseMode {
    /// Returns whether numeric inputs below [`MIN_UNIX_EPOCH_SECONDS`] are rejected.
    fn requires_modern_epoch(self) -> bool {
        matches!(self, Self::ModernIso | Self::ModernRfc3339)
    }
}

/// Parses an RFC 3339 timestamp (`YYYY-MM-DDTHH:MM:SS[.fff](Z|+HH:MM|-HH:MM)`) into epoch ms via `jiff`.
pub fn parse_rfc3339_utc_ms(raw: &str) -> Option<i64> {
    raw.trim()
        .parse::<jiff::Timestamp>()
        .ok()
        .map(jiff::Timestamp::as_millisecond)
}

/// Normalizes a raw Unix integer timestamp (seconds or ms) into epoch milliseconds.
fn normalize_unix_epoch_ms(raw: i64, mode: EpochParseMode) -> Option<i64> {
    if mode.requires_modern_epoch() {
        if raw >= MIN_UNIX_EPOCH_MILLIS {
            return Some(raw);
        }
        if raw >= MIN_UNIX_EPOCH_SECONDS {
            return raw.checked_mul(1_000);
        }
        return None;
    }
    if raw > 0 && raw < 10_000_000_000 {
        Some(raw.saturating_mul(1_000))
    } else {
        Some(raw)
    }
}

/// Parses a JSON numeric epoch (seconds or ms) or RFC 3339 / ISO-8601 string into epoch milliseconds.
pub fn parse_epoch_value_ms(val: &Value, mode: EpochParseMode) -> Option<i64> {
    if let Some(number) = val.as_i64() {
        return normalize_unix_epoch_ms(number, mode);
    }
    if let Some(number) = val.as_u64().and_then(|n| i64::try_from(n).ok()) {
        return normalize_unix_epoch_ms(number, mode);
    }
    if let Some(float) = val.as_f64()
        && float.is_finite()
        && float >= 0.0
    {
        let rounded = if mode.requires_modern_epoch() {
            float.round() as i64
        } else {
            float as i64
        };
        return normalize_unix_epoch_ms(rounded, mode);
    }
    val.as_str().and_then(|raw| match mode {
        EpochParseMode::ModernRfc3339 => parse_rfc3339_utc_ms(raw),
        EpochParseMode::PermissiveIso | EpochParseMode::ModernIso => parse_iso8601_ms(raw),
    })
}

/// Parses either a numeric Unix timestamp (seconds or milliseconds) or an ISO-8601 / RFC 3339
/// timestamp string into Unix epoch milliseconds.
pub fn parse_timestamp_ms(value: &Value) -> Option<i64> {
    parse_epoch_value_ms(value, EpochParseMode::PermissiveIso)
}

/// Parses an ISO-8601 / RFC 3339 timestamp string (`YYYY-MM-DDTHH:MM:SS[.fff][Z|±HH:MM]`) into epoch ms via `jiff`.
pub fn parse_iso8601_ms(raw: &str) -> Option<i64> {
    let text = raw.trim();
    if let Ok(ts) = text.parse::<jiff::Timestamp>() {
        return Some(ts.as_millisecond());
    }
    // Support timezone-less civil timestamps (e.g. `2026-04-01 12:34:56`) by treating them as UTC.
    let civil = text.parse::<jiff::civil::DateTime>().ok()?;
    let ts = jiff::tz::Offset::UTC.to_timestamp(civil).ok()?;
    Some(ts.as_millisecond())
}

/// Normalizes a provider quota reset value (Unix seconds/ms integer or float, or ISO-8601 string)
/// into epoch ms, rejecting small integers below [`MIN_UNIX_EPOCH_SECONDS`].
pub fn parse_quota_reset_ms(value: Option<&Value>) -> Option<i64> {
    parse_epoch_value_ms(value?, EpochParseMode::ModernIso)
}

/// Scans `files` off the async runtime thread via `tokio::task::spawn_blocking`, enforcing both
/// `per_file_timeout` and `total_timeout` budgets and returning `(parsed_items, truncated)`.
pub async fn scan_files_with_budgets<T, F>(
    files: Vec<PathBuf>,
    per_file_timeout: Duration,
    total_timeout: Duration,
    read_one: F,
) -> (Vec<T>, bool)
where
    T: Send + 'static,
    F: Fn(&Path) -> Option<T> + Send + Sync + 'static,
{
    let reader = Arc::new(read_one);
    let deadline = Instant::now() + total_timeout;
    let mut results = Vec::new();
    let mut truncated = false;

    for file_path in files {
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            truncated = true;
            break;
        }
        let step_budget = remaining.min(per_file_timeout);
        let reader_clone = Arc::clone(&reader);
        let read_result = timeout(
            step_budget,
            tokio::task::spawn_blocking(move || reader_clone(&file_path)),
        )
        .await;
        match read_result {
            Ok(Ok(Some(item))) => results.push(item),
            Ok(Ok(None)) | Ok(Err(_)) => {}
            Err(_) => {
                truncated = true;
                if Instant::now() >= deadline {
                    break;
                }
            }
        }
    }

    (results, truncated)
}

/// Normalizes a filesystem path string for cross-platform equality comparison.
pub fn normalize_workspace_key(raw: &str) -> String {
    let path = Path::new(raw.trim());
    let canonical = dunce::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    let mut text = canonical.to_string_lossy().replace('\\', "/");
    while text.len() > 1 && text.ends_with('/') {
        // Keep Windows drive root like `D:/` intact.
        if text.len() == 3 && text.as_bytes().get(1) == Some(&b':') {
            break;
        }
        text.pop();
    }
    if cfg!(windows) {
        text.to_ascii_lowercase()
    } else {
        text
    }
}

/// Reports whether an optional session workspace matches an optional requested workspace filter.
pub fn workspace_matches(candidate: Option<&Path>, filter: Option<&Path>) -> bool {
    let Some(filter_path) = filter else {
        return true;
    };
    let Some(candidate_path) = candidate.filter(|p| !p.as_os_str().is_empty()) else {
        return false;
    };
    normalize_workspace_key(&candidate_path.to_string_lossy())
        == normalize_workspace_key(&filter_path.to_string_lossy())
}

/// Sorts discovered session summaries by recency descending and returns one bounded cursor page.
pub fn paginate_summaries(
    mut summaries: Vec<NativeSessionSummary>,
    limit: u32,
    cursor: Option<&str>,
    max_total: usize,
) -> NativeSessionListPage {
    summaries.sort_by(|left, right| {
        right
            .updated_at
            .cmp(&left.updated_at)
            .then_with(|| left.native_session.cmp(&right.native_session))
    });

    let truncated = summaries.len() > max_total;
    if truncated {
        summaries.truncate(max_total);
    }

    let page_size = if limit == 0 {
        DEFAULT_SCAN_PAGE_SIZE as usize
    } else {
        (limit as usize).min(DEFAULT_SCAN_PAGE_SIZE as usize)
    };
    let offset = cursor
        .and_then(|raw| raw.trim().parse::<usize>().ok())
        .unwrap_or(0);

    if offset >= summaries.len() {
        return NativeSessionListPage {
            sessions: Vec::new(),
            next_cursor: None,
            truncated,
        };
    }

    let end = (offset + page_size).min(summaries.len());
    let next_cursor = (end < summaries.len()).then(|| end.to_string());
    let sessions = summaries.drain(offset..end).collect();
    NativeSessionListPage {
        sessions,
        next_cursor,
        truncated,
    }
}
