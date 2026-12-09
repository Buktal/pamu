//! Incremental external local CLI session log scanner for Claude Code, Codex, OpenCode 2.x, and Pi.
//! Enforces Fail-Closed cursor loading, byte-offset + tail-fingerprint resume, 4-way concurrency,
//! 30s timeout, 256 KiB streaming reads, per-line fault isolation, and Pamu session dedup (ADR 0016).

use std::{
    collections::{HashMap, HashSet},
    fs::{self, File},
    io::{Read, Seek, SeekFrom},
    path::{Path, PathBuf},
    sync::Arc,
    time::{Duration, UNIX_EPOCH},
};

use pamu_provider_api::{
    EXTERNAL_SCAN_CHUNK_BYTES, EXTERNAL_SCAN_CONCURRENCY, EXTERNAL_SCAN_TIMEOUT_SECS,
};
use sha2::{Digest, Sha256};
use tokio::sync::Semaphore;

use crate::{
    storage::{NewUsageRecordInput, UsageScanCursor},
    support::time::now_epoch_millis,
    usage::ExternalScanStatus,
};

use super::parsers::{
    FileParserState, parse_claude_jsonl_line, parse_codex_jsonl_line, parse_opencode_json_file,
    parse_opencode_sqlite_db, parse_pi_jsonl_line,
};

/// Maximum trailing bytes hashed into `tail_fingerprint` to detect truncated or rewritten log files.
const TAIL_FINGERPRINT_BYTES: u64 = 4_096;

/// Maximum directory recursion depth while discovering local CLI session logs.
const MAX_SCAN_DEPTH: usize = 6;

/// Root directories scanned for the 4 external CLIs with standard local session log formats.
#[derive(Clone, Debug, Default)]
pub struct ExternalScanRoots {
    pub claude_projects_dir: Option<PathBuf>,
    pub codex_sessions_dir: Option<PathBuf>,
    pub opencode_storage_dir: Option<PathBuf>,
    pub pi_sessions_dir: Option<PathBuf>,
}

impl ExternalScanRoots {
    /// Resolves default native CLI session log directories from standard home and env overrides.
    pub fn discover_default() -> Self {
        let home = home_dir();
        let claude_projects_dir = std::env::var_os("CLAUDE_CONFIG_DIR")
            .filter(|v| !v.is_empty())
            .map(PathBuf::from)
            .or_else(|| home.as_ref().map(|h| h.join(".claude")))
            .map(|root| root.join("projects"));
        let codex_sessions_dir = std::env::var_os("CODEX_HOME")
            .filter(|v| !v.is_empty())
            .map(PathBuf::from)
            .or_else(|| home.as_ref().map(|h| h.join(".codex")))
            .map(|root| root.join("sessions"));
        let opencode_storage_dir = std::env::var_os("XDG_DATA_HOME")
            .filter(|v| !v.is_empty())
            .map(|base| PathBuf::from(base).join("opencode").join("storage"))
            .or_else(|| {
                home.as_ref().map(|h| {
                    h.join(".local")
                        .join("share")
                        .join("opencode")
                        .join("storage")
                })
            });
        let pi_sessions_dir = std::env::var_os("PI_CODING_AGENT_DIR")
            .filter(|v| !v.is_empty())
            .map(PathBuf::from)
            .or_else(|| home.as_ref().map(|h| h.join(".pi").join("agent")))
            .map(|root| root.join("sessions"));
        Self {
            claude_projects_dir,
            codex_sessions_dir,
            opencode_storage_dir,
            pi_sessions_dir,
        }
    }
}

/// Discovered log file format paired with its provider identifier.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum ScanTargetFormat {
    Jsonl,
    OpenCodeJson,
    OpenCodeSqlite,
}

/// Discovered log file candidate paired with its provider identifier.
#[derive(Clone, Debug)]
struct ScanTarget {
    provider: &'static str,
    path: PathBuf,
    format: ScanTargetFormat,
}

/// Output produced by scanning a single log file off-lock.
pub(crate) struct FileScanOutcome {
    pub records: Vec<NewUsageRecordInput>,
    pub updated_cursor: Option<UsageScanCursor>,
    pub skipped_malformed_lines: u64,
}

/// Aggregated result of a bounded external scan ready to commit into SQLite.
pub(crate) struct ExternalScanBatch {
    pub records: Vec<NewUsageRecordInput>,
    pub cursors: Vec<UsageScanCursor>,
    pub scanned_files: u32,
    pub skipped_malformed_lines: u64,
    pub timed_out: bool,
}

/// Runs a bounded concurrent scan across `roots` using pre-loaded `existing_cursors`,
/// skipping any record belonging to `pamu_owned_sessions`.
pub(crate) async fn scan_external_roots(
    roots: &ExternalScanRoots,
    existing_cursors: Arc<HashMap<String, UsageScanCursor>>,
    pamu_owned_sessions: Arc<HashSet<(String, String)>>,
    timeout_override: Option<Duration>,
) -> ExternalScanBatch {
    let targets = discover_scan_targets(roots);
    if targets.is_empty() {
        return ExternalScanBatch {
            records: Vec::new(),
            cursors: Vec::new(),
            scanned_files: 0,
            skipped_malformed_lines: 0,
            timed_out: false,
        };
    }

    let timeout =
        timeout_override.unwrap_or_else(|| Duration::from_secs(EXTERNAL_SCAN_TIMEOUT_SECS));
    let semaphore = Arc::new(Semaphore::new(EXTERNAL_SCAN_CONCURRENCY));
    let now_ms = now_epoch_millis();

    let mut handles = Vec::with_capacity(targets.len());
    for target in targets {
        let sem = Arc::clone(&semaphore);
        let cursors = Arc::clone(&existing_cursors);
        let owned = Arc::clone(&pamu_owned_sessions);
        handles.push(tokio::spawn(async move {
            let Ok(_permit) = sem.acquire_owned().await else {
                return None;
            };
            tokio::task::spawn_blocking(move || scan_single_file(&target, &cursors, &owned, now_ms))
                .await
                .ok()
                .flatten()
        }));
    }

    let mut batch = ExternalScanBatch {
        records: Vec::new(),
        cursors: Vec::new(),
        scanned_files: 0,
        skipped_malformed_lines: 0,
        timed_out: false,
    };

    let deadline = tokio::time::Instant::now() + timeout;
    for handle in handles {
        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        if remaining.is_zero() {
            handle.abort();
            batch.timed_out = true;
            continue;
        }
        match tokio::time::timeout(remaining, handle).await {
            Ok(Ok(Some(outcome))) => {
                batch.scanned_files = batch.scanned_files.saturating_add(1);
                batch.skipped_malformed_lines = batch
                    .skipped_malformed_lines
                    .saturating_add(outcome.skipped_malformed_lines);
                batch.records.extend(outcome.records);
                if let Some(cursor) = outcome.updated_cursor {
                    batch.cursors.push(cursor);
                }
            }
            Ok(_) => {}
            Err(_) => {
                batch.timed_out = true;
            }
        }
    }
    batch
}

/// Builds a Fail-Closed `ExternalScanStatus` when `usage_scan_cursors` cannot be read.
pub(crate) fn fail_closed_scan_status(now_ms: i64, err: String) -> ExternalScanStatus {
    ExternalScanStatus {
        last_scanned_at_ms: Some(now_ms),
        scanned_files: 0,
        imported_records: 0,
        skipped_malformed_lines: 0,
        timed_out: false,
        aborted_fail_closed: true,
        last_error: Some(err),
    }
}

/// Resolves the user's home directory from `HOME` or `USERPROFILE`.
fn home_dir() -> Option<PathBuf> {
    std::env::var_os("HOME")
        .filter(|v| !v.is_empty())
        .or_else(|| std::env::var_os("USERPROFILE").filter(|v| !v.is_empty()))
        .map(PathBuf::from)
}

/// Walks the 4 CLI root directories up to `MAX_SCAN_DEPTH` collecting JSONL, JSON, and SQLite targets.
fn discover_scan_targets(roots: &ExternalScanRoots) -> Vec<ScanTarget> {
    let mut targets = Vec::new();
    if let Some(dir) = roots.claude_projects_dir.as_deref() {
        collect_files_by_ext(
            dir,
            "claude",
            "jsonl",
            ScanTargetFormat::Jsonl,
            0,
            &mut targets,
        );
    }
    if let Some(dir) = roots.codex_sessions_dir.as_deref() {
        collect_files_by_ext(
            dir,
            "codex",
            "jsonl",
            ScanTargetFormat::Jsonl,
            0,
            &mut targets,
        );
    }
    if let Some(dir) = roots.opencode_storage_dir.as_deref() {
        collect_files_by_ext(
            dir,
            "opencode",
            "json",
            ScanTargetFormat::OpenCodeJson,
            0,
            &mut targets,
        );
        // OpenCode 2.x also persists message rows inside `<opencode_data>/opencode.db`.
        for candidate in [
            Some(dir.join("opencode.db")),
            dir.parent().map(|p| p.join("opencode.db")),
        ]
        .into_iter()
        .flatten()
        {
            if fs::symlink_metadata(&candidate).is_ok_and(|m| m.is_file()) {
                targets.push(ScanTarget {
                    provider: "opencode",
                    path: candidate,
                    format: ScanTargetFormat::OpenCodeSqlite,
                });
                break;
            }
        }
    }
    if let Some(dir) = roots.pi_sessions_dir.as_deref() {
        collect_files_by_ext(dir, "pi", "jsonl", ScanTargetFormat::Jsonl, 0, &mut targets);
    }
    targets
}

/// Recursively collects regular files matching `ext` without following symlinks outside roots.
fn collect_files_by_ext(
    dir: &Path,
    provider: &'static str,
    ext: &str,
    format: ScanTargetFormat,
    depth: usize,
    out: &mut Vec<ScanTarget>,
) {
    if depth > MAX_SCAN_DEPTH || !dir.is_dir() {
        return;
    }
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        let Ok(meta) = fs::symlink_metadata(&path) else {
            continue;
        };
        if meta.file_type().is_symlink() {
            continue;
        }
        if meta.is_dir() {
            collect_files_by_ext(&path, provider, ext, format, depth + 1, out);
        } else if meta.is_file()
            && path
                .extension()
                .and_then(|e| e.to_str())
                .is_some_and(|e| e.eq_ignore_ascii_case(ext))
        {
            out.push(ScanTarget {
                provider,
                path,
                format,
            });
        }
    }
}

/// Incrementally scans one external CLI file using cursor offset + tail fingerprint validation.
fn scan_single_file(
    target: &ScanTarget,
    cursors: &HashMap<String, UsageScanCursor>,
    pamu_owned: &HashSet<(String, String)>,
    now_ms: i64,
) -> Option<FileScanOutcome> {
    let meta = fs::metadata(&target.path).ok()?;
    let file_len = meta.len();
    let mtime_ms = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis().min(i64::MAX as u128) as i64)
        .unwrap_or(now_ms);
    let key = target.path.to_string_lossy().to_string();
    let existing = cursors.get(&key);

    if let Some(cur) = existing
        && cur.byte_offset == file_len
        && cur.last_modified_ms == mtime_ms
    {
        return None;
    }

    if target.format == ScanTargetFormat::OpenCodeSqlite {
        return scan_opencode_sqlite(target, &key, file_len, mtime_ms, now_ms, pamu_owned);
    }
    let mut file = File::open(&target.path).ok()?;
    if target.format == ScanTargetFormat::OpenCodeJson {
        return scan_opencode_file(
            target, &mut file, &key, file_len, mtime_ms, now_ms, pamu_owned,
        );
    }

    let (start_offset, parser_state) = resolve_resume_offset(&mut file, existing, file_len);
    let mut ctx = JsonlScanContext {
        target,
        mtime_ms,
        parser_state,
        pamu_owned,
        records: Vec::new(),
        skipped_malformed_lines: 0,
    };
    let new_offset = stream_parse_jsonl(&mut file, start_offset, &mut ctx)?;

    let tail_fingerprint = compute_tail_fingerprint(&mut file, new_offset).unwrap_or_default();
    let updated_cursor = UsageScanCursor {
        file_path: key,
        provider: target.provider.to_string(),
        last_modified_ms: mtime_ms,
        byte_offset: new_offset,
        tail_fingerprint,
        parser_state: serde_json::to_string(&ctx.parser_state).ok(),
        last_synced_at: now_ms,
    };
    Some(FileScanOutcome {
        records: ctx.records,
        updated_cursor: Some(updated_cursor),
        skipped_malformed_lines: ctx.skipped_malformed_lines,
    })
}

/// Scans an OpenCode 2.x local SQLite database (`opencode.db`) read-only and skips Pamu-owned sessions.
fn scan_opencode_sqlite(
    target: &ScanTarget,
    key: &str,
    file_len: u64,
    mtime_ms: i64,
    now_ms: i64,
    pamu_owned: &HashSet<(String, String)>,
) -> Option<FileScanOutcome> {
    let (raw_records, skipped) = parse_opencode_sqlite_db(&target.path, mtime_ms);
    let records = raw_records
        .into_iter()
        .filter(|rec| !is_pamu_owned(rec, pamu_owned))
        .collect();
    Some(FileScanOutcome {
        records,
        updated_cursor: Some(UsageScanCursor {
            file_path: key.to_string(),
            provider: target.provider.to_string(),
            last_modified_ms: mtime_ms,
            byte_offset: file_len,
            tail_fingerprint: format!("sqlite:{file_len}:{mtime_ms}"),
            parser_state: None,
            last_synced_at: now_ms,
        }),
        skipped_malformed_lines: skipped,
    })
}

/// Scans one OpenCode JSON storage file (capped at 4 MiB) and skips Pamu-owned sessions.
fn scan_opencode_file(
    target: &ScanTarget,
    file: &mut File,
    key: &str,
    file_len: u64,
    mtime_ms: i64,
    now_ms: i64,
    pamu_owned: &HashSet<(String, String)>,
) -> Option<FileScanOutcome> {
    if file_len > 4 * 1024 * 1024 {
        return None;
    }
    let mut buf = Vec::with_capacity(file_len as usize);
    file.read_to_end(&mut buf).ok()?;
    let mut records = Vec::new();
    let mut skipped = 0u64;
    match parse_opencode_json_file(&buf, &target.path, mtime_ms) {
        Ok(Some(rec)) => {
            if !is_pamu_owned(&rec, pamu_owned) {
                records.push(rec);
            }
        }
        Ok(None) => {}
        Err(()) => skipped += 1,
    }
    let tail_fingerprint = compute_tail_fingerprint(file, file_len).unwrap_or_default();
    Some(FileScanOutcome {
        records,
        updated_cursor: Some(UsageScanCursor {
            file_path: key.to_string(),
            provider: target.provider.to_string(),
            last_modified_ms: mtime_ms,
            byte_offset: file_len,
            tail_fingerprint,
            parser_state: None,
            last_synced_at: now_ms,
        }),
        skipped_malformed_lines: skipped,
    })
}

/// Determines whether incremental tail resume is valid or the file was truncated/rewritten.
fn resolve_resume_offset(
    file: &mut File,
    existing: Option<&UsageScanCursor>,
    file_len: u64,
) -> (u64, FileParserState) {
    let Some(cur) = existing else {
        return (0, FileParserState::default());
    };
    if cur.byte_offset == 0 || cur.byte_offset > file_len {
        return (0, FileParserState::default());
    }
    let Ok(fp) = compute_tail_fingerprint(file, cur.byte_offset) else {
        return (0, FileParserState::default());
    };
    if fp != cur.tail_fingerprint {
        return (0, FileParserState::default());
    }
    let state = cur
        .parser_state
        .as_deref()
        .and_then(|raw| serde_json::from_str::<FileParserState>(raw).ok())
        .unwrap_or_default();
    (cur.byte_offset, state)
}

/// Shared mutable scan state passed across streaming JSONL line reads for one file.
struct JsonlScanContext<'a> {
    target: &'a ScanTarget,
    mtime_ms: i64,
    parser_state: FileParserState,
    pamu_owned: &'a HashSet<(String, String)>,
    records: Vec<NewUsageRecordInput>,
    skipped_malformed_lines: u64,
}

/// Streams a JSONL file from `start_offset` in `256 KiB` chunks, parsing complete lines with fault isolation.
fn stream_parse_jsonl(
    file: &mut File,
    start_offset: u64,
    ctx: &mut JsonlScanContext<'_>,
) -> Option<u64> {
    file.seek(SeekFrom::Start(start_offset)).ok()?;
    let mut buf = vec![0u8; EXTERNAL_SCAN_CHUNK_BYTES];
    let mut pending = Vec::new();
    let mut cursor_offset = start_offset;
    let mut line_start_offset = start_offset;

    loop {
        let n = file.read(&mut buf).ok()?;
        if n == 0 {
            break;
        }
        pending.extend_from_slice(&buf[..n]);
        let mut consumed = 0usize;
        while let Some(rel_nl) = pending[consumed..].iter().position(|&b| b == b'\n') {
            let line_end = consumed + rel_nl;
            process_jsonl_line(&pending[consumed..line_end], line_start_offset, ctx);
            let step = (rel_nl + 1) as u64;
            line_start_offset = line_start_offset.saturating_add(step);
            cursor_offset = line_start_offset;
            consumed = line_end + 1;
        }
        if consumed > 0 {
            pending.drain(..consumed);
        }
    }

    // Parse a final trailing line without `\n` if it is complete valid JSON (else leave offset before partial line).
    if !pending.is_empty()
        && let Ok(text) = std::str::from_utf8(&pending)
        && !text.trim().is_empty()
        && serde_json::from_str::<serde_json::Value>(text.trim()).is_ok()
    {
        process_jsonl_line(&pending, line_start_offset, ctx);
        cursor_offset = line_start_offset.saturating_add(pending.len() as u64);
    }

    Some(cursor_offset)
}

/// Parses one raw JSONL line with UTF-8 and JSON fault isolation, skipping Pamu-owned sessions.
fn process_jsonl_line(raw_line: &[u8], line_offset: u64, ctx: &mut JsonlScanContext<'_>) {
    let Ok(line_str) = std::str::from_utf8(raw_line) else {
        ctx.skipped_malformed_lines = ctx.skipped_malformed_lines.saturating_add(1);
        return;
    };
    let trimmed = line_str.trim();
    if trimmed.is_empty() {
        return;
    }
    let parsed = match ctx.target.provider {
        "claude" => parse_claude_jsonl_line(
            trimmed,
            &ctx.target.path,
            line_offset,
            ctx.mtime_ms,
            &mut ctx.parser_state,
        ),
        "codex" => parse_codex_jsonl_line(
            trimmed,
            &ctx.target.path,
            line_offset,
            ctx.mtime_ms,
            &mut ctx.parser_state,
        ),
        "pi" => parse_pi_jsonl_line(
            trimmed,
            &ctx.target.path,
            line_offset,
            ctx.mtime_ms,
            &mut ctx.parser_state,
        ),
        _ => Ok(None),
    };
    match parsed {
        Ok(Some(rec)) => {
            if !is_pamu_owned(&rec, ctx.pamu_owned) {
                ctx.records.push(rec);
            }
        }
        Ok(None) => {}
        Err(()) => {
            ctx.skipped_malformed_lines = ctx.skipped_malformed_lines.saturating_add(1);
        }
    }
}

/// Returns whether a parsed external record belongs to a `(provider, native_session)` already owned by Pamu.
fn is_pamu_owned(rec: &NewUsageRecordInput, pamu_owned: &HashSet<(String, String)>) -> bool {
    rec.native_session
        .as_deref()
        .is_some_and(|sid| pamu_owned.contains(&(rec.provider.clone(), sid.to_string())))
}

/// Computes SHA-256 hex digest of up to `TAIL_FINGERPRINT_BYTES` ending at `end_offset`.
fn compute_tail_fingerprint(file: &mut File, end_offset: u64) -> Result<String, std::io::Error> {
    if end_offset == 0 {
        return Ok(String::new());
    }
    let start = end_offset.saturating_sub(TAIL_FINGERPRINT_BYTES);
    let len = (end_offset - start) as usize;
    file.seek(SeekFrom::Start(start))?;
    let mut buf = vec![0u8; len];
    file.read_exact(&mut buf)?;
    let digest = Sha256::digest(&buf);
    Ok(format!("{digest:x}"))
}
