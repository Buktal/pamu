//! Strict whitelist reader and priority classifier for Pamu-owned rotated JSONL diagnostic logs.
//! Never follows subdirectories or symlinks and ignores non-Pamu files such as lockfiles or databases.

use std::{
    fs::{self, File},
    io::{BufRead, BufReader, Read},
    path::{Path, PathBuf},
    time::UNIX_EPOCH,
};

use serde_json::Value;

use super::redaction::{BundleRedactor, RedactionCounters};

/// Per-file safety cap (64 MiB) when scanning rotated diagnostic logs to guard host memory.
const MAX_SINGLE_LOG_READ_BYTES: u64 = 64 * 1024 * 1024;

/// Relative retention priority assigned to a diagnostic log record under the 10 MiB budget.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum LogPriority {
    /// `ERROR` and `WARN` records are always prioritized ahead of routine `INFO` records.
    ErrorOrWarn,
    /// `INFO` and unstructured fallback lines fill remaining space newest-first.
    Info,
}

/// One parsed and redacted diagnostic log line with deterministic ordering metadata.
#[derive(Clone, Debug)]
pub struct RedactedLogRecord {
    pub archive_path: String,
    pub timestamp_ms: Option<u64>,
    pub priority: LogPriority,
    pub seq: usize,
    pub line: String,
}

/// Returns true only for Pamu-owned log filenames (`pamu.log`, `pamu_*.log`, `pamu_*.log.bak`).
pub fn is_pamu_owned_log_file_name(name: &str) -> bool {
    name == "pamu.log"
        || (name.starts_with("pamu_") && (name.ends_with(".log") || name.ends_with(".log.bak")))
}

/// Collects and redacts all Pamu-owned log records from `log_dir` in chronological order.
pub fn collect_redacted_log_records(
    log_dir: &Path,
    redactor: &BundleRedactor,
    counters: &mut RedactionCounters,
) -> Vec<RedactedLogRecord> {
    let files = list_whitelisted_log_files(log_dir);
    let mut records = Vec::new();
    let mut seq: usize = 0;

    for (archive_path, file_path) in files {
        let Ok(file) = File::open(&file_path) else {
            continue;
        };
        let reader = BufReader::new(file.take(MAX_SINGLE_LOG_READ_BYTES));
        for line_result in reader.lines() {
            let Ok(raw_line) = line_result else {
                break;
            };
            let trimmed = raw_line.trim();
            if trimmed.is_empty() {
                continue;
            }
            let (redacted_line, timestamp_ms, priority) =
                redact_log_line(trimmed, redactor, counters);
            records.push(RedactedLogRecord {
                archive_path: archive_path.clone(),
                timestamp_ms,
                priority,
                seq,
                line: redacted_line,
            });
            seq = seq.saturating_add(1);
        }
    }

    // Order chronologically by timestamp_ms when present, preserving deterministic file/line order on ties.
    records.sort_by_key(|record| (record.timestamp_ms.unwrap_or(0), record.seq));
    records
}

/// Lists regular Pamu-owned log files inside `log_dir`, placing older rotated archives before active `pamu.log`.
fn list_whitelisted_log_files(log_dir: &Path) -> Vec<(String, PathBuf)> {
    let Ok(entries) = fs::read_dir(log_dir) else {
        return Vec::new();
    };
    let mut found = Vec::new();

    for entry in entries.flatten() {
        let Ok(file_type) = entry.file_type() else {
            continue;
        };
        // Reject directories and symlinks so arbitrary external targets can never be bundled.
        if !file_type.is_file() {
            continue;
        }
        let file_name = entry.file_name();
        let name = file_name.to_string_lossy();
        if !is_pamu_owned_log_file_name(&name) {
            continue;
        }
        let modified = entry
            .metadata()
            .and_then(|meta| meta.modified())
            .unwrap_or(UNIX_EPOCH);
        let is_active = name == "pamu.log";
        let archive_path = normalize_log_archive_path(&name);
        found.push((
            is_active,
            modified,
            name.into_owned(),
            archive_path,
            entry.path(),
        ));
    }

    found.sort_by(|a, b| {
        a.0.cmp(&b.0)
            .then_with(|| a.1.cmp(&b.1))
            .then_with(|| a.2.cmp(&b.2))
    });

    found
        .into_iter()
        .map(|(_, _, _, archive_path, path)| (archive_path, path))
        .collect()
}

/// Maps a Pamu log filename (`pamu.log` / `pamu_*.log` / `pamu_*.log.bak`) to its archive path under `logs/`.
fn normalize_log_archive_path(name: &str) -> String {
    if let Some(stem) = name.strip_suffix(".log.bak") {
        format!("logs/{stem}.bak.jsonl")
    } else if let Some(stem) = name.strip_suffix(".log") {
        format!("logs/{stem}.jsonl")
    } else {
        format!("logs/{name}.jsonl")
    }
}

/// Parses and redacts one JSONL log record, falling back to plain-text redaction for malformed lines.
fn redact_log_line(
    line: &str,
    redactor: &BundleRedactor,
    counters: &mut RedactionCounters,
) -> (String, Option<u64>, LogPriority) {
    if let Ok(value) = serde_json::from_str::<Value>(line) {
        let timestamp_ms = value
            .as_object()
            .and_then(|obj| obj.get("timestamp_ms"))
            .and_then(Value::as_u64);
        let priority = match value
            .as_object()
            .and_then(|obj| obj.get("level"))
            .and_then(Value::as_str)
        {
            Some(level)
                if level.eq_ignore_ascii_case("error") || level.eq_ignore_ascii_case("warn") =>
            {
                LogPriority::ErrorOrWarn
            }
            _ => LogPriority::Info,
        };
        let redacted = redactor.redact_json_value(value, counters, 0);
        let serialized = serde_json::to_string(&redacted)
            .unwrap_or_else(|_| redactor.redact_text(line, counters));
        return (serialized, timestamp_ms, priority);
    }

    (
        redactor.redact_text(line, counters),
        None,
        LogPriority::Info,
    )
}
