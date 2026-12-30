//! Shared native session discovery helpers: bounded JSONL prefix pre-reading, timestamp parsing,
//! recency-ordered bounded parallel file scanning, bounded LRU metadata caching, workspace path
//! matching, and deterministic offset pagination.

use std::{
    collections::HashMap,
    fs::{self, File},
    io::{self, BufRead, BufReader, Read},
    num::NonZeroUsize,
    path::{Path, PathBuf},
    sync::{Arc, Mutex as StdMutex},
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use futures_util::stream::{self, StreamExt};
use lru::LruCache;
use pamu_provider_api::{
    NATIVE_SESSION_FILE_TIMEOUT_MS, NATIVE_SESSION_META_MAX_BYTES, NATIVE_SESSION_META_MAX_LINES,
    NATIVE_SESSION_SCAN_MAX_TOTAL, NATIVE_SESSION_SCAN_PAGE_SIZE, NATIVE_SESSION_SCAN_TIMEOUT_MS,
    NativeSessionListPage, NativeSessionSummary,
};
use serde_json::Value;
use tokio::time::{Instant, timeout, timeout_at};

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

/// Maximum concurrent blocking file-read tasks during local native session directory scans.
pub const DEFAULT_SCAN_CONCURRENCY: usize = 16;

/// Default maximum number of cached session file metadata entries retained in memory per adapter.
pub const DEFAULT_SESSION_META_CACHE_CAPACITY: usize = 4_096;

/// Minimum plausible Unix timestamp in seconds (`2001-09-09T01:46:40Z`), rejecting small integers
/// like HTTP status codes or relative retry delays when parsing reset timestamps.
pub const MIN_UNIX_EPOCH_SECONDS: i64 = 1_000_000_000;

/// Minimum plausible Unix timestamp in milliseconds (`2001-09-09T01:46:40Z`).
pub const MIN_UNIX_EPOCH_MILLIS: i64 = 1_000_000_000_000;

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

/// Cache key identifying a specific file version by path, modification timestamp, and byte length.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct SessionFileCacheKey {
    path: PathBuf,
    modified: SystemTime,
    file_len: u64,
}

impl SessionFileCacheKey {
    /// Builds a cache key from a file path, modification timestamp, and byte length.
    pub fn new(path: PathBuf, modified: SystemTime, file_len: u64) -> Self {
        Self {
            path,
            modified,
            file_len,
        }
    }
}

/// Bounded in-memory LRU cache for parsed local session file metadata keyed by path, mtime, and length.
pub struct SessionMetaCache<T> {
    entries: StdMutex<LruCache<SessionFileCacheKey, Option<T>>>,
}

impl<T> Default for SessionMetaCache<T> {
    /// Creates a cache bounded by [`DEFAULT_SESSION_META_CACHE_CAPACITY`].
    fn default() -> Self {
        Self::new()
    }
}

impl<T> SessionMetaCache<T> {
    /// Creates a cache bounded by [`DEFAULT_SESSION_META_CACHE_CAPACITY`].
    pub fn new() -> Self {
        Self::with_capacity(DEFAULT_SESSION_META_CACHE_CAPACITY)
    }

    /// Creates a cache bounded by `capacity` entries (clamped to at least 1).
    pub fn with_capacity(capacity: usize) -> Self {
        let cap = NonZeroUsize::new(capacity.max(1)).expect("non-zero cache capacity");
        Self {
            entries: StdMutex::new(LruCache::new(cap)),
        }
    }

    /// Returns the number of cached entries currently retained.
    pub fn len(&self) -> usize {
        self.entries
            .lock()
            .expect("session metadata cache lock poisoned")
            .len()
    }

    /// Reports whether the cache currently holds zero entries.
    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }

    /// Looks up a cached parse outcome by file stat key without performing any disk I/O.
    pub fn get(&self, key: &SessionFileCacheKey) -> Option<Option<T>>
    where
        T: Clone,
    {
        self.entries
            .lock()
            .expect("session metadata cache lock poisoned")
            .get(key)
            .cloned()
    }

    /// Inserts or refreshes a parsed metadata entry under `key`.
    pub fn put(&self, key: SessionFileCacheKey, value: Option<T>) {
        self.entries
            .lock()
            .expect("session metadata cache lock poisoned")
            .put(key, value);
    }

    /// Partitions sorted file candidates into in-memory cache hits and misses under a single short lock.
    fn partition_hits(&self, candidates: Vec<FileScanCandidate>) -> (Vec<T>, Vec<FileScanCandidate>)
    where
        T: Clone,
    {
        let mut guard = self
            .entries
            .lock()
            .expect("session metadata cache lock poisoned");
        let mut hits = Vec::new();
        let mut misses = Vec::new();
        for candidate in candidates {
            if let Some(key) = candidate.cache_key.as_ref()
                && let Some(cached) = guard.get(key)
            {
                if let Some(item) = cached {
                    hits.push(item.clone());
                }
                continue;
            }
            misses.push(candidate);
        }
        (hits, misses)
    }
}

/// Candidate session file annotated with filesystem modification time and optional cache key.
struct FileScanCandidate {
    path: PathBuf,
    modified: Option<SystemTime>,
    cache_key: Option<SessionFileCacheKey>,
}

/// Outcome of one concurrent file metadata pre-read task.
enum ScanStep<T> {
    Parsed {
        cache_key: Option<SessionFileCacheKey>,
        parsed: Option<T>,
    },
    Failed,
    TimedOut,
}

/// Collects filesystem metadata for `files` and sorts them newest-modified first with deterministic tie-breaking.
fn collect_sorted_file_candidates(files: Vec<PathBuf>) -> Vec<FileScanCandidate> {
    let mut candidates: Vec<FileScanCandidate> = files
        .into_iter()
        .map(|path| {
            let stat = fs::metadata(&path).ok().and_then(|meta| {
                let modified = meta.modified().ok()?;
                Some((modified, meta.len()))
            });
            let (modified, cache_key) = match stat {
                Some((mtime, file_len)) => (
                    Some(mtime),
                    Some(SessionFileCacheKey::new(path.clone(), mtime, file_len)),
                ),
                None => (None, None),
            };
            FileScanCandidate {
                path,
                modified,
                cache_key,
            }
        })
        .collect();

    candidates.sort_by(|left, right| {
        right
            .modified
            .cmp(&left.modified)
            .then_with(|| left.path.cmp(&right.path))
    });
    candidates
}

/// Scans `candidates` concurrently with a bounded worker pool while enforcing per-file and total deadlines.
async fn scan_candidates_concurrently<T, F, C>(
    candidates: Vec<FileScanCandidate>,
    per_file_timeout: Duration,
    deadline: Instant,
    read_one: F,
    mut on_parsed: C,
) -> (Vec<T>, bool)
where
    T: Send + 'static,
    F: Fn(&Path) -> Option<T> + Send + Sync + 'static,
    C: FnMut(Option<SessionFileCacheKey>, &Option<T>),
{
    let reader = Arc::new(read_one);
    let mut results = Vec::new();
    let mut truncated = false;

    let mut stream = stream::iter(candidates)
        .map(|candidate| {
            let reader = Arc::clone(&reader);
            async move {
                let remaining = deadline.saturating_duration_since(Instant::now());
                if remaining.is_zero() {
                    return ScanStep::TimedOut;
                }
                let step_budget = remaining.min(per_file_timeout);
                let path = candidate.path;
                let cache_key = candidate.cache_key;
                match timeout(
                    step_budget,
                    tokio::task::spawn_blocking(move || reader(&path)),
                )
                .await
                {
                    Ok(Ok(parsed)) => ScanStep::Parsed { cache_key, parsed },
                    Ok(Err(_)) => ScanStep::Failed,
                    Err(_) => ScanStep::TimedOut,
                }
            }
        })
        .buffer_unordered(DEFAULT_SCAN_CONCURRENCY);

    loop {
        match timeout_at(deadline, stream.next()).await {
            Ok(Some(ScanStep::Parsed { cache_key, parsed })) => {
                on_parsed(cache_key, &parsed);
                if let Some(item) = parsed {
                    results.push(item);
                }
            }
            Ok(Some(ScanStep::Failed)) => {}
            Ok(Some(ScanStep::TimedOut)) => {
                truncated = true;
                if Instant::now() >= deadline {
                    break;
                }
            }
            Ok(None) => break,
            Err(_) => {
                truncated = true;
                break;
            }
        }
    }

    (results, truncated)
}

/// Scans `files` newest-modified first off the async runtime thread with bounded concurrency,
/// enforcing both `per_file_timeout` and `total_timeout` budgets and returning `(parsed_items, truncated)`.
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
    if files.is_empty() {
        return (Vec::new(), false);
    }
    let deadline = Instant::now() + total_timeout;
    let remaining = deadline.saturating_duration_since(Instant::now());
    if remaining.is_zero() {
        return (Vec::new(), true);
    }

    let candidates = match timeout(
        remaining,
        tokio::task::spawn_blocking(move || collect_sorted_file_candidates(files)),
    )
    .await
    {
        Ok(Ok(sorted)) => sorted,
        Ok(Err(_)) => return (Vec::new(), false),
        Err(_) => return (Vec::new(), true),
    };

    scan_candidates_concurrently(candidates, per_file_timeout, deadline, read_one, |_, _| {}).await
}

/// Scans `files` newest-modified first with bounded concurrency and an in-memory LRU metadata cache,
/// skipping file opens on cache hit and refreshing only files whose path, mtime, or byte length changed.
pub async fn scan_files_with_budgets_cached<T, F>(
    files: Vec<PathBuf>,
    cache: &SessionMetaCache<T>,
    per_file_timeout: Duration,
    total_timeout: Duration,
    read_one: F,
) -> (Vec<T>, bool)
where
    T: Clone + Send + 'static,
    F: Fn(&Path) -> Option<T> + Send + Sync + 'static,
{
    if files.is_empty() {
        return (Vec::new(), false);
    }
    let deadline = Instant::now() + total_timeout;
    let remaining = deadline.saturating_duration_since(Instant::now());
    if remaining.is_zero() {
        return (Vec::new(), true);
    }

    let candidates = match timeout(
        remaining,
        tokio::task::spawn_blocking(move || collect_sorted_file_candidates(files)),
    )
    .await
    {
        Ok(Ok(sorted)) => sorted,
        Ok(Err(_)) => return (Vec::new(), false),
        Err(_) => return (Vec::new(), true),
    };

    let (mut results, misses) = cache.partition_hits(candidates);
    if misses.is_empty() {
        return (results, false);
    }
    if deadline.saturating_duration_since(Instant::now()).is_zero() {
        return (results, true);
    }

    let (scanned, truncated) = scan_candidates_concurrently(
        misses,
        per_file_timeout,
        deadline,
        read_one,
        |cache_key, parsed| {
            if let Some(key) = cache_key {
                cache.put(key, parsed.clone());
            }
        },
    )
    .await;
    results.extend(scanned);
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
