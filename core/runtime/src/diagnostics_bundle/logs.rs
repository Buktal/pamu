//! Strict whitelist discovery and line-level redaction for Pamu-owned JSONL diagnostic and crash logs.
//! Never follows subdirectories or symlinks and ignores non-Pamu files such as lockfiles or databases.

use std::{
    fs::{self, File},
    io::{BufRead, BufReader, Read},
    path::{Path, PathBuf},
    time::UNIX_EPOCH,
};

use serde_json::Value;

use super::redaction::{BundleRedactor, RedactionCounters};

/// Per-file safety cap (64 MiB) when streaming rotated diagnostic logs.
pub(super) const MAX_SINGLE_LOG_READ_BYTES: u64 = 64 * 1024 * 1024;

/// One whitelisted regular log file eligible for streaming into `logs/*.jsonl`.
#[derive(Clone, Debug)]
pub(super) struct WhitelistedLogFile {
    pub archive_path: String,
    pub path: PathBuf,
    pub raw_bytes: u64,
}

/// Returns true only for Pamu-owned log filenames (`pamu.log`, `pamu_*.log`, `pamu_*.log.bak`, `crash.log`, `crash.previous.log`).
pub fn is_pamu_owned_log_file_name(name: &str) -> bool {
    matches!(name, "pamu.log" | "crash.log" | "crash.previous.log")
        || (name.starts_with("pamu_") && (name.ends_with(".log") || name.ends_with(".log.bak")))
}

/// Lists regular Pamu-owned log files inside `log_dir`, ordering newest files first so over-budget trimming drops older logs.
pub(super) fn list_whitelisted_log_files_newest_first(log_dir: &Path) -> Vec<WhitelistedLogFile> {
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
        let metadata = entry.metadata().ok();
        let modified = metadata
            .as_ref()
            .and_then(|meta| meta.modified().ok())
            .unwrap_or(UNIX_EPOCH);
        let raw_bytes = metadata.as_ref().map_or(0, fs::Metadata::len);
        let is_active = matches!(name.as_ref(), "pamu.log" | "crash.log");
        let archive_path = normalize_log_archive_path(&name);
        found.push((
            is_active,
            modified,
            name.into_owned(),
            WhitelistedLogFile {
                archive_path,
                path: entry.path(),
                raw_bytes,
            },
        ));
    }

    found.sort_by(|a, b| {
        b.0.cmp(&a.0)
            .then_with(|| b.1.cmp(&a.1))
            .then_with(|| b.2.cmp(&a.2))
    });

    found.into_iter().map(|(_, _, _, file)| file).collect()
}

/// Counts non-empty lines in one skipped older log file without retaining its bytes in memory.
pub(super) fn count_non_empty_lines(path: &Path) -> u64 {
    let Ok(file) = File::open(path) else {
        return 0;
    };
    let reader = BufReader::new(file.take(MAX_SINGLE_LOG_READ_BYTES));
    let mut count = 0u64;
    for line in reader.lines() {
        let Ok(raw) = line else {
            break;
        };
        if !raw.trim().is_empty() {
            count = count.saturating_add(1);
        }
    }
    count
}

/// Parses and redacts one JSONL log record, falling back to plain-text redaction for malformed lines.
pub(super) fn redact_log_line(
    line: &str,
    redactor: &BundleRedactor,
    counters: &mut RedactionCounters,
) -> (String, Option<u64>) {
    if let Ok(value) = serde_json::from_str::<Value>(line) {
        let timestamp_ms = value
            .as_object()
            .and_then(|obj| obj.get("timestamp_ms"))
            .and_then(Value::as_u64);
        let redacted = redactor.redact_json_value(value, counters, 0);
        let serialized = serde_json::to_string(&redacted)
            .unwrap_or_else(|_| redactor.redact_text(line, counters));
        return (serialized, timestamp_ms);
    }

    (redactor.redact_text(line, counters), None)
}

/// Maps a Pamu log filename (`pamu.log` / `pamu_*.log` / `pamu_*.log.bak` / `crash*.log`) to its archive path under `logs/`.
fn normalize_log_archive_path(name: &str) -> String {
    if let Some(stem) = name.strip_suffix(".log.bak") {
        format!("logs/{stem}.bak.jsonl")
    } else if let Some(stem) = name.strip_suffix(".log") {
        format!("logs/{stem}.jsonl")
    } else {
        format!("logs/{name}.jsonl")
    }
}
