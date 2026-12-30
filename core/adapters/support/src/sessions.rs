//! Shared native session discovery and history normalization helpers reused across provider
//! adapters: bounded file prefix pre-reading (16 lines / 64 KiB), RFC 3339 / epoch timestamp
//! parsing, workspace path matching, preview compaction, and deterministic offset pagination.

use std::{
    collections::{HashMap, VecDeque},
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
    NATIVE_SESSION_SCAN_PAGE_SIZE, NATIVE_SESSION_SCAN_TIMEOUT_MS, NativeSessionHistory,
    NativeSessionListPage, NativeSessionSummary, PermissionMode,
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

use pamu_provider_api::{
    MAX_IMPORTED_TOOLS_PER_TURN, clamp_imported_turn_to_bytes, imported_turn_utf8_bytes,
};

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

/// Streaming bounded accumulator normalizing replayed chunks, whole messages, or pre-grouped
/// turns into `NativeSessionHistory` while enforcing ADR 0014 caps: 200 turns, 64 KiB per
/// prompt/response field, 64 tool summaries per turn, and 4 MiB cumulative UTF-8 bytes.
pub struct ImportedHistoryCollector {
    turns: VecDeque<ImportedTurnRecord>,
    retained_bytes: usize,
    current: Option<ImportedTurnRecord>,
    in_assistant_phase: bool,
    first_title: Option<String>,
    truncated: bool,
    omitted_turns: u32,
    max_turns: usize,
    max_field_bytes: usize,
    max_total_bytes: usize,
}

impl Default for ImportedHistoryCollector {
    /// Creates a collector governed by the ADR 0014 production bounds (200 turns / 64 KiB / 4 MiB).
    fn default() -> Self {
        Self::new()
    }
}

impl ImportedHistoryCollector {
    /// Creates a collector enforcing default ADR 0014 import caps.
    pub fn new() -> Self {
        Self::with_limits(
            DEFAULT_IMPORT_MAX_TURNS,
            DEFAULT_IMPORT_FIELD_MAX_BYTES,
            DEFAULT_IMPORT_MAX_BYTES,
        )
    }

    /// Creates a collector with explicit turn, per-field UTF-8 byte, and cumulative UTF-8 byte bounds.
    pub fn with_limits(max_turns: usize, max_field_bytes: usize, max_total_bytes: usize) -> Self {
        Self {
            turns: VecDeque::new(),
            retained_bytes: 0,
            current: None,
            in_assistant_phase: false,
            first_title: None,
            truncated: false,
            omitted_turns: 0,
            max_turns,
            max_field_bytes,
            max_total_bytes,
        }
    }

    /// Appends one streaming user text chunk, committing the prior turn when transitioning from assistant output.
    pub fn push_user_chunk(&mut self, text: &str) {
        if text.is_empty() {
            return;
        }
        if self.in_assistant_phase
            && let Some(prev) = self.current.take()
        {
            self.commit_turn(prev);
            self.in_assistant_phase = false;
        }
        let turn = self.current.get_or_insert_with(empty_imported_turn);
        if append_capped_field(&mut turn.prompt, text, self.max_field_bytes) {
            self.truncated = true;
        }
    }

    /// Appends one streaming assistant text chunk onto the active turn.
    pub fn push_assistant_chunk(&mut self, text: &str) {
        if text.is_empty() {
            return;
        }
        self.in_assistant_phase = true;
        let turn = self.current.get_or_insert_with(empty_imported_turn);
        if append_capped_field(&mut turn.response, text, self.max_field_bytes) {
            self.truncated = true;
        }
    }

    /// Records one tool summary onto the active turn, capping per-turn entries at `MAX_IMPORTED_TOOLS_PER_TURN`.
    pub fn push_tool_summary(&mut self, tool: ImportedToolSummary) {
        self.in_assistant_phase = true;
        let turn = self.current.get_or_insert_with(empty_imported_turn);
        if turn.tool_summaries.len() >= MAX_IMPORTED_TOOLS_PER_TURN {
            self.truncated = true;
            return;
        }
        turn.tool_summaries.push(tool);
    }

    /// Starts a new turn from one whole user message, flushing any previously open turn.
    pub fn push_user_message(
        &mut self,
        prompt: &str,
        native_turn_ref: Option<String>,
        ts: Option<i64>,
    ) {
        if prompt.is_empty() {
            return;
        }
        if let Some(prev) = self.current.take() {
            self.commit_turn(prev);
        }
        let mut bounded_prompt = String::new();
        if append_capped_field(&mut bounded_prompt, prompt, self.max_field_bytes) {
            self.truncated = true;
        }
        self.in_assistant_phase = false;
        self.current = Some(ImportedTurnRecord {
            prompt: bounded_prompt,
            response: String::new(),
            tool_summaries: Vec::new(),
            native_turn_ref,
            started_at: ts,
            completed_at: ts,
        });
    }

    /// Appends one whole assistant message and its tool summaries onto the active turn.
    pub fn push_assistant_message(
        &mut self,
        text: &str,
        tools: Vec<ImportedToolSummary>,
        native_turn_ref: Option<String>,
        ts: Option<i64>,
        update_ref: bool,
    ) {
        if text.is_empty() && tools.is_empty() {
            return;
        }
        self.in_assistant_phase = true;
        let turn = self.current.get_or_insert_with(|| ImportedTurnRecord {
            prompt: String::new(),
            response: String::new(),
            tool_summaries: Vec::new(),
            native_turn_ref: native_turn_ref.clone(),
            started_at: ts,
            completed_at: ts,
        });
        if !text.is_empty() {
            if !turn.response.is_empty()
                && append_capped_field(&mut turn.response, "\n\n", self.max_field_bytes)
            {
                self.truncated = true;
            }
            if append_capped_field(&mut turn.response, text, self.max_field_bytes) {
                self.truncated = true;
            }
        }
        for tool in tools {
            if turn.tool_summaries.len() >= MAX_IMPORTED_TOOLS_PER_TURN {
                self.truncated = true;
                break;
            }
            turn.tool_summaries.push(tool);
        }
        if update_ref && native_turn_ref.is_some() {
            turn.native_turn_ref = native_turn_ref;
        }
        if ts.is_some() {
            turn.completed_at = ts;
        }
    }

    /// Pushes one pre-grouped turn after applying per-field and per-turn tool caps.
    pub fn push_turn(&mut self, mut turn: ImportedTurnRecord) {
        if let Some(prev) = self.current.take() {
            self.commit_turn(prev);
        }
        self.in_assistant_phase = false;
        if turn.prompt.len() > self.max_field_bytes {
            let cut = turn.prompt.floor_char_boundary(self.max_field_bytes);
            turn.prompt.truncate(cut);
            self.truncated = true;
        }
        if turn.response.len() > self.max_field_bytes {
            let cut = turn.response.floor_char_boundary(self.max_field_bytes);
            turn.response.truncate(cut);
            self.truncated = true;
        }
        if turn.tool_summaries.len() > MAX_IMPORTED_TOOLS_PER_TURN {
            turn.tool_summaries.truncate(MAX_IMPORTED_TOOLS_PER_TURN);
            self.truncated = true;
        }
        self.commit_turn(turn);
    }

    /// Finalizes accumulated entries directly into a bounded `NativeSessionHistory`.
    pub fn into_history(
        mut self,
        native_session_id: String,
        explicit_title: Option<String>,
        workspace_path: Option<PathBuf>,
        source_permission_mode: Option<PermissionMode>,
        upstream_truncated: bool,
    ) -> NativeSessionHistory {
        if let Some(last) = self.current.take() {
            self.commit_turn(last);
        }
        let turns: Vec<ImportedTurnRecord> = self.turns.into_iter().collect();
        let title = explicit_title.or(self.first_title).or_else(|| {
            turns
                .first()
                .and_then(|turn| compact_preview(&turn.prompt, 96))
        });
        NativeSessionHistory {
            native_session_id,
            title,
            workspace_path,
            turns,
            truncated: self.truncated || upstream_truncated,
            omitted_turns: self.omitted_turns,
            source_permission_mode,
        }
    }

    /// Normalizes one completed turn, locks the earliest user title, and evicts oldest turns
    /// to maintain `max_turns` and `max_total_bytes` on the fly.
    fn commit_turn(&mut self, mut turn: ImportedTurnRecord) {
        turn.prompt = turn.prompt.trim().to_string();
        turn.response = turn.response.trim().to_string();
        if turn.prompt.is_empty() && turn.response.is_empty() && turn.tool_summaries.is_empty() {
            return;
        }
        if self.first_title.is_none() {
            self.first_title = compact_preview(&turn.prompt, 96);
        }
        if self.max_turns == 0 || self.max_total_bytes == 0 {
            self.truncated = true;
            self.omitted_turns = self.omitted_turns.saturating_add(1);
            return;
        }

        let mut cost = imported_turn_utf8_bytes(&turn);
        if cost > self.max_total_bytes {
            turn = clamp_imported_turn_to_bytes(turn, self.max_total_bytes);
            cost = imported_turn_utf8_bytes(&turn);
            self.truncated = true;
        }

        self.turns.push_back(turn);
        self.retained_bytes = self.retained_bytes.saturating_add(cost);
        while self.turns.len() > self.max_turns
            || (self.turns.len() > 1 && self.retained_bytes > self.max_total_bytes)
        {
            let Some(oldest) = self.turns.pop_front() else {
                break;
            };
            self.retained_bytes = self
                .retained_bytes
                .saturating_sub(imported_turn_utf8_bytes(&oldest));
            self.omitted_turns = self.omitted_turns.saturating_add(1);
            self.truncated = true;
        }
    }
}

/// Appends `chunk` onto `target` up to `max_bytes` UTF-8 bytes and reports whether bytes were dropped.
fn append_capped_field(target: &mut String, chunk: &str, max_bytes: usize) -> bool {
    let before = target.len();
    crate::turn::append_bounded_utf8(target, chunk, max_bytes);
    target.len() - before < chunk.len()
}

/// Constructs an empty `ImportedTurnRecord` ready for streaming chunk accumulation.
fn empty_imported_turn() -> ImportedTurnRecord {
    ImportedTurnRecord {
        prompt: String::new(),
        response: String::new(),
        tool_summaries: Vec::new(),
        native_turn_ref: None,
        started_at: None,
        completed_at: None,
    }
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

/// Filters `items` to those matching `workspace_filter` off the async runtime thread via a single
/// `tokio::task::spawn_blocking` batch, canonicalizing the filter once and caching candidate keys.
pub async fn filter_by_workspace<T, F>(
    items: Vec<T>,
    workspace_filter: Option<&Path>,
    extract_path: F,
) -> Vec<T>
where
    T: Send + 'static,
    F: Fn(&T) -> Option<&Path> + Send + 'static,
{
    let Some(filter_path) = workspace_filter else {
        return items;
    };
    if items.is_empty() {
        return items;
    }
    let filter_owned = filter_path.to_path_buf();
    tokio::task::spawn_blocking(move || {
        let filter_key = normalize_workspace_key(&filter_owned.to_string_lossy());
        let mut cache: HashMap<PathBuf, String> = HashMap::new();
        items
            .into_iter()
            .filter(|item| {
                let Some(candidate_path) = extract_path(item).filter(|p| !p.as_os_str().is_empty())
                else {
                    return false;
                };
                if let Some(cached) = cache.get(candidate_path) {
                    return cached == &filter_key;
                }
                let key = normalize_workspace_key(&candidate_path.to_string_lossy());
                let matched = key == filter_key;
                cache.insert(candidate_path.to_path_buf(), key);
                matched
            })
            .collect()
    })
    .await
    .unwrap_or_default()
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
            .then_with(|| left.native_session_id.cmp(&right.native_session_id))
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
