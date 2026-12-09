//! Shared native session discovery and history normalization helpers reused across provider
//! adapters: bounded file prefix pre-reading (16 lines / 64 KiB), RFC 3339 / epoch timestamp
//! parsing, workspace path matching, preview compaction, and deterministic offset pagination.

use std::{
    fs::File,
    io::{self, BufRead, BufReader, Read, Seek, SeekFrom},
    path::Path,
    time::{Duration, UNIX_EPOCH},
};

use pamu_provider_api::{
    ImportedToolSummary, ImportedTurnRecord, NATIVE_SESSION_FILE_TIMEOUT_MS,
    NATIVE_SESSION_META_MAX_BYTES, NATIVE_SESSION_META_MAX_LINES, NATIVE_SESSION_SCAN_MAX_TOTAL,
    NATIVE_SESSION_SCAN_PAGE_SIZE, NATIVE_SESSION_SCAN_TIMEOUT_MS, NativeSessionListPage,
    NativeSessionSummary,
};
use serde_json::Value;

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
}

impl TurnPairAccumulator {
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
    pub fn finish(mut self) -> Vec<ImportedTurnRecord> {
        if let Some(last) = self.current.take() {
            self.turns.push(last);
        }
        self.turns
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

/// Parses either a numeric Unix timestamp (seconds or milliseconds) or an ISO-8601 / RFC 3339
/// timestamp string into Unix epoch milliseconds.
pub fn parse_timestamp_ms(value: &Value) -> Option<i64> {
    if let Some(number) = value.as_i64() {
        return Some(normalize_epoch_number(number));
    }
    if let Some(number) = value.as_u64().and_then(|n| i64::try_from(n).ok()) {
        return Some(normalize_epoch_number(number));
    }
    if let Some(float) = value.as_f64()
        && float.is_finite()
        && float >= 0.0
    {
        return Some(normalize_epoch_number(float as i64));
    }
    value.as_str().and_then(parse_iso8601_ms)
}

/// Normalizes Unix seconds vs milliseconds into epoch milliseconds.
fn normalize_epoch_number(raw: i64) -> i64 {
    if raw > 0 && raw < 10_000_000_000 {
        raw.saturating_mul(1000)
    } else {
        raw
    }
}

/// Parses an ISO-8601 / RFC 3339 timestamp string (`YYYY-MM-DDTHH:MM:SS[.fff][Z|±HH:MM]`) into epoch ms.
pub fn parse_iso8601_ms(raw: &str) -> Option<i64> {
    let text = raw.trim();
    if text.len() < 19 {
        return None;
    }
    let bytes = text.as_bytes();
    if bytes[4] != b'-'
        || bytes[7] != b'-'
        || (bytes[10] != b'T' && bytes[10] != b't' && bytes[10] != b' ')
        || bytes[13] != b':'
        || bytes[16] != b':'
    {
        return None;
    }

    let year: i64 = text[0..4].parse().ok()?;
    let month: u32 = text[5..7].parse().ok()?;
    let day: u32 = text[8..10].parse().ok()?;
    let hour: i64 = text[11..13].parse().ok()?;
    let minute: i64 = text[14..16].parse().ok()?;
    let second: i64 = text[17..19].parse().ok()?;
    if !(1..=12).contains(&month)
        || !(1..=31).contains(&day)
        || !(0..=23).contains(&hour)
        || !(0..=59).contains(&minute)
        || !(0..=60).contains(&second)
    {
        return None;
    }

    let mut rest = &text[19..];
    let mut millis: i64 = 0;
    if let Some(after_dot) = rest.strip_prefix('.') {
        let digits_len = after_dot.bytes().take_while(|b| b.is_ascii_digit()).count();
        let frac = &after_dot[..digits_len];
        millis = match frac.len() {
            0 => 0,
            1 => frac.parse::<i64>().ok()? * 100,
            2 => frac.parse::<i64>().ok()? * 10,
            _ => frac[..3].parse::<i64>().ok()?,
        };
        rest = &after_dot[digits_len..];
    }

    let offset_secs: i64 = if rest.is_empty() || rest == "Z" || rest == "z" {
        0
    } else if rest.len() >= 6 && (rest.starts_with('+') || rest.starts_with('-')) {
        let sign = if rest.starts_with('+') { 1 } else { -1 };
        let off_h: i64 = rest[1..3].parse().ok()?;
        let off_m: i64 = rest[4..6].parse().ok()?;
        sign * (off_h * 3600 + off_m * 60)
    } else {
        0
    };

    let days = days_from_civil(year, month as i64, day as i64);
    let secs = days * 86_400 + hour * 3_600 + minute * 60 + second - offset_secs;
    Some(secs.saturating_mul(1000).saturating_add(millis))
}

/// Converts a proleptic Gregorian calendar date to days since 1970-01-01 (Howard Hinnant's algorithm).
fn days_from_civil(year: i64, month: i64, day: i64) -> i64 {
    let adjusted_year = year - if month <= 2 { 1 } else { 0 };
    let era = if adjusted_year >= 0 {
        adjusted_year
    } else {
        adjusted_year - 399
    } / 400;
    let yoe = adjusted_year - era * 400;
    let doy = (153 * (month + if month > 2 { -3 } else { 9 }) + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

/// Normalizes a filesystem path string for cross-platform equality comparison.
pub fn normalize_workspace_key(raw: &str) -> String {
    let path = Path::new(raw.trim());
    let canonical = std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    let mut text = canonical.to_string_lossy().replace('\\', "/");
    if let Some(stripped) = text.strip_prefix("//?/") {
        text = stripped.to_string();
    }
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
