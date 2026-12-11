//! Host-independent streaming offline diagnostic bundle generator (`<= 10 MiB` strict `.zip` cap).
//! Streams whitelisted metadata and redacted local logs directly to disk or any seekable writer,
//! trimming older logs chronologically when over budget and recording truncation in `manifest.json`.

mod logs;
pub mod model;
mod redaction;

use std::{
    collections::VecDeque,
    fs::{self, File, OpenOptions},
    io::{self, BufRead, BufReader, BufWriter, Read, Seek, SeekFrom, Write},
    path::Path,
    sync::{
        Arc,
        atomic::{AtomicU64, Ordering},
    },
};

use uuid::Uuid;
use zip::{CompressionMethod, DateTime, ZipWriter, write::SimpleFileOptions};

use crate::{
    fs_atomic::rename_with_retry,
    redaction::{REDACTED_MARKER, is_sensitive_key},
    support::format_utc_compact_timestamp,
};

use self::{
    logs::{
        MAX_SINGLE_LOG_READ_BYTES, WhitelistedLogFile, count_non_empty_lines,
        list_whitelisted_log_files_newest_first, redact_log_line,
    },
    redaction::{BundleRedactor, RedactionCounters},
};

pub use self::model::{
    DIAGNOSTIC_BUNDLE_EXCLUDED_STORES, DIAGNOSTIC_BUNDLE_MAX_BYTES,
    DIAGNOSTIC_BUNDLE_SCHEMA_VERSION, DiagnosticBundleError, DiagnosticBundleExportResult,
    DiagnosticBundleInput, DiagnosticBundleManifest, DiagnosticBundleRedactionSummary,
    DiagnosticBundleTimeRange, DiagnosticBundleWriteSummary, DiagnosticEnvironmentReport,
    DiagnosticProviderEnvSnapshot, DiagnosticProviderSnapshot, DiagnosticSettingsSnapshot,
};

// Conservative byte reserve for the trailing `manifest.json` entry plus EOCD record.
const MANIFEST_BASE_RESERVE_BYTES: u64 = 1024;
// Conservative per-entry reserve for ZIP local/central-directory headers and `manifest.json` filename listing.
const PER_ENTRY_OVERHEAD_BYTES: u64 = 128;

/// Static base JSON payloads packaged alongside `logs/*.jsonl` and `manifest.json`.
struct StaticPayloads {
    environment_json: String,
    settings_json: String,
    providers_json: String,
    external_mcp_json: String,
}

/// Running counts and timestamp bounds collected while streaming log files into the archive.
#[derive(Default)]
struct StreamStats {
    truncated: bool,
    included_events: u64,
    omitted_events: u64,
    uncompressed_log_bytes: u64,
    min_ts: Option<u64>,
    max_ts: Option<u64>,
    included_log_files: Vec<String>,
}

impl StreamStats {
    /// Updates included event counters and timestamp bounds for one written log line.
    fn record_included(&mut self, bytes_len: usize, timestamp_ms: Option<u64>) {
        self.included_events = self.included_events.saturating_add(1);
        self.uncompressed_log_bytes = self
            .uncompressed_log_bytes
            .saturating_add((bytes_len + 1) as u64);
        if let Some(ts) = timestamp_ms {
            self.min_ts = Some(self.min_ts.map_or(ts, |curr| curr.min(ts)));
            self.max_ts = Some(self.max_ts.map_or(ts, |curr| curr.max(ts)));
        }
    }

    /// Converts tracked timestamps into an optional manifest time range.
    fn time_range(&self) -> Option<DiagnosticBundleTimeRange> {
        self.min_ts
            .zip(self.max_ts)
            .map(|(start_ms, end_ms)| DiagnosticBundleTimeRange { start_ms, end_ms })
    }
}

/// Thin `Write + Seek` wrapper tracking the exact end-of-stream byte length written to the `.zip`.
struct CountingWriter<W> {
    inner: W,
    position: u64,
    written: Arc<AtomicU64>,
}

impl<W> CountingWriter<W> {
    /// Wraps `inner` starting at byte offset zero and returns a shared byte-length counter.
    fn new(inner: W) -> (Self, Arc<AtomicU64>) {
        let written = Arc::new(AtomicU64::new(0));
        (
            Self {
                inner,
                position: 0,
                written: Arc::clone(&written),
            },
            written,
        )
    }

    /// Updates the monotonic high-water byte length observed across writes and seeks.
    fn record_position(&self, pos: u64) {
        self.written.fetch_max(pos, Ordering::Relaxed);
    }
}

impl<W: Write> Write for CountingWriter<W> {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        let written = self.inner.write(buf)?;
        self.position = self.position.saturating_add(written as u64);
        self.record_position(self.position);
        Ok(written)
    }

    fn flush(&mut self) -> io::Result<()> {
        self.inner.flush()
    }
}

impl<W: Seek> Seek for CountingWriter<W> {
    fn seek(&mut self, pos: SeekFrom) -> io::Result<u64> {
        let next = self.inner.seek(pos)?;
        self.position = next;
        self.record_position(next);
        Ok(next)
    }
}

/// Stateless builder streaming strict-whitelist, redacted, `<= 10 MiB` diagnostic `.zip` bundles.
pub struct DiagnosticBundleBuilder;

impl DiagnosticBundleBuilder {
    /// Streams a redacted `.zip` bundle into a sibling temporary file, syncs it, and atomically replaces `target_path`.
    pub fn write_to_file(
        input: DiagnosticBundleInput,
        target_path: &Path,
    ) -> Result<DiagnosticBundleWriteSummary, DiagnosticBundleError> {
        let parent = target_path
            .parent()
            .filter(|dir| !dir.as_os_str().is_empty())
            .unwrap_or_else(|| Path::new("."));
        let temp_path = parent.join(format!(".pamu-diag-{}.tmp", Uuid::new_v4().simple()));

        let write_result = (|| -> Result<DiagnosticBundleWriteSummary, DiagnosticBundleError> {
            let file = OpenOptions::new()
                .read(true)
                .write(true)
                .create_new(true)
                .open(&temp_path)?;
            let mut buffered = BufWriter::new(file);
            let summary = Self::write_to(input, &mut buffered)?;
            buffered.flush()?;
            buffered
                .into_inner()
                .map_err(|err| err.into_error())?
                .sync_all()?;
            Ok(summary)
        })();

        let summary = match write_result {
            Ok(summary) => summary,
            Err(error) => {
                let _ = fs::remove_file(&temp_path);
                return Err(error);
            }
        };

        if let Err(error) = rename_with_retry(&temp_path, target_path) {
            let _ = fs::remove_file(&temp_path);
            return Err(DiagnosticBundleError::Io(error));
        }

        Ok(summary)
    }

    /// Streams a redacted `.zip` archive directly into `sink`, enforcing `max_bytes` strictly.
    pub fn write_to<W: Write + Seek>(
        mut input: DiagnosticBundleInput,
        sink: W,
    ) -> Result<DiagnosticBundleWriteSummary, DiagnosticBundleError> {
        let max_bytes = if input.max_bytes == 0 {
            DIAGNOSTIC_BUNDLE_MAX_BYTES
        } else {
            input.max_bytes
        };
        let known_secrets = std::mem::take(&mut input.known_secrets);
        let redactor = BundleRedactor::new(
            known_secrets,
            input.home_dir.as_deref(),
            &input.workspace_roots,
        );
        let mut counters = RedactionCounters::default();
        let static_payloads = build_static_payloads(&input, &redactor, &mut counters)?;
        let log_files = input
            .log_dir
            .as_deref()
            .map(list_whitelisted_log_files_newest_first)
            .unwrap_or_default();

        let options = zip_entry_options();
        let (counting, written_counter) = CountingWriter::new(sink);
        let mut writer = ZipWriter::new(counting);
        write_static_entries(&mut writer, &static_payloads, options)?;

        let mut stats = StreamStats::default();
        let total_entries_cap = 5 + log_files.len();
        let tail_reserve =
            MANIFEST_BASE_RESERVE_BYTES + (total_entries_cap as u64) * PER_ENTRY_OVERHEAD_BYTES;

        stream_log_files(
            &mut writer,
            &written_counter,
            &log_files,
            &redactor,
            &mut counters,
            &mut stats,
            max_bytes,
            tail_reserve,
            options,
        )?;

        let manifest = build_manifest(&input, &static_payloads, &stats, counters, max_bytes);
        let manifest_json = serde_json::to_string_pretty(&manifest)?;
        write_zip_entry(
            &mut writer,
            "manifest.json",
            manifest_json.as_bytes(),
            options,
        )?;

        let mut counting = writer.finish()?;
        counting.flush()?;
        let bytes_written = written_counter.load(Ordering::Relaxed);
        if bytes_written > max_bytes {
            return Err(DiagnosticBundleError::BudgetTooSmall);
        }

        Ok(DiagnosticBundleWriteSummary {
            bytes_written,
            truncated: stats.truncated,
            included_events: stats.included_events,
            omitted_events: stats.omitted_events,
        })
    }
}

/// Returns deterministic ZIP entry options shared across metadata and log entries.
fn zip_entry_options() -> SimpleFileOptions {
    SimpleFileOptions::default()
        .compression_method(CompressionMethod::Deflated)
        .compression_level(Some(1))
        .last_modified_time(DateTime::default())
}

/// Writes the four whitelisted static metadata JSON entries into `writer`.
fn write_static_entries<W: Write + Seek>(
    writer: &mut ZipWriter<CountingWriter<W>>,
    static_payloads: &StaticPayloads,
    options: SimpleFileOptions,
) -> Result<(), DiagnosticBundleError> {
    write_zip_entry(
        writer,
        "environment.json",
        static_payloads.environment_json.as_bytes(),
        options,
    )?;
    write_zip_entry(
        writer,
        "settings.redacted.json",
        static_payloads.settings_json.as_bytes(),
        options,
    )?;
    write_zip_entry(
        writer,
        "providers.redacted.json",
        static_payloads.providers_json.as_bytes(),
        options,
    )?;
    write_zip_entry(
        writer,
        "external_mcp.redacted.json",
        static_payloads.external_mcp_json.as_bytes(),
        options,
    )?;
    Ok(())
}

/// Streams newest log files first within the remaining ZIP byte budget, dropping oldest lines/files on overflow.
#[allow(clippy::too_many_arguments)]
fn stream_log_files<W: Write + Seek>(
    writer: &mut ZipWriter<CountingWriter<W>>,
    written_counter: &AtomicU64,
    log_files: &[WhitelistedLogFile],
    redactor: &BundleRedactor,
    counters: &mut RedactionCounters,
    stats: &mut StreamStats,
    max_bytes: u64,
    tail_reserve: u64,
    options: SimpleFileOptions,
) -> Result<(), DiagnosticBundleError> {
    for log_file in log_files {
        writer.flush()?;
        let current_written = written_counter.load(Ordering::Relaxed);
        let entry_overhead = 64 + log_file.archive_path.len() as u64;
        let remaining = max_bytes.saturating_sub(current_written.saturating_add(tail_reserve));
        let safe_cap = remaining.saturating_sub(remaining / 1000 + entry_overhead);

        if stats.truncated || safe_cap == 0 {
            let skipped = count_non_empty_lines(&log_file.path);
            if skipped > 0 {
                stats.truncated = true;
                stats.omitted_events = stats.omitted_events.saturating_add(skipped);
            }
            continue;
        }

        if log_file.raw_bytes <= safe_cap {
            stream_whole_log_file(
                writer, log_file, redactor, counters, stats, safe_cap, options,
            )?;
        } else {
            stream_tail_log_file(
                writer, log_file, redactor, counters, stats, safe_cap, options,
            )?;
        }
    }
    Ok(())
}

/// Streams a log file whose raw size already fits within `safe_cap` directly line-by-line into `writer`.
fn stream_whole_log_file<W: Write + Seek>(
    writer: &mut ZipWriter<CountingWriter<W>>,
    log_file: &WhitelistedLogFile,
    redactor: &BundleRedactor,
    counters: &mut RedactionCounters,
    stats: &mut StreamStats,
    safe_cap: u64,
    options: SimpleFileOptions,
) -> Result<(), DiagnosticBundleError> {
    let Ok(file) = File::open(&log_file.path) else {
        return Ok(());
    };
    let reader = BufReader::new(file.take(MAX_SINGLE_LOG_READ_BYTES));
    let mut started = false;
    let mut written_raw = 0u64;

    for line_result in reader.lines() {
        let Ok(raw_line) = line_result else {
            break;
        };
        let trimmed = raw_line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let (redacted_line, timestamp_ms) = redact_log_line(trimmed, redactor, counters);
        let line_bytes = (redacted_line.len() + 1) as u64;
        if written_raw.saturating_add(line_bytes) > safe_cap {
            stats.truncated = true;
            stats.omitted_events = stats.omitted_events.saturating_add(1);
            continue;
        }
        if !started {
            writer.start_file(&log_file.archive_path, options)?;
            stats.included_log_files.push(log_file.archive_path.clone());
            started = true;
        }
        writer.write_all(redacted_line.as_bytes())?;
        writer.write_all(b"\n")?;
        written_raw = written_raw.saturating_add(line_bytes);
        stats.record_included(redacted_line.len(), timestamp_ms);
    }
    Ok(())
}

/// Streams only the newest trailing lines of an oversized log file within `safe_cap`, dropping oldest lines first.
fn stream_tail_log_file<W: Write + Seek>(
    writer: &mut ZipWriter<CountingWriter<W>>,
    log_file: &WhitelistedLogFile,
    redactor: &BundleRedactor,
    counters: &mut RedactionCounters,
    stats: &mut StreamStats,
    safe_cap: u64,
    options: SimpleFileOptions,
) -> Result<(), DiagnosticBundleError> {
    let Ok(file) = File::open(&log_file.path) else {
        return Ok(());
    };
    let reader = BufReader::new(file.take(MAX_SINGLE_LOG_READ_BYTES));
    let mut kept: VecDeque<(String, Option<u64>)> = VecDeque::new();
    let mut kept_bytes = 0u64;

    for line_result in reader.lines() {
        let Ok(raw_line) = line_result else {
            break;
        };
        let trimmed = raw_line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let (redacted_line, timestamp_ms) = redact_log_line(trimmed, redactor, counters);
        let line_bytes = (redacted_line.len() + 1) as u64;
        if line_bytes > safe_cap {
            // Drop everything queued before an individually oversized line and omit the line itself.
            stats.truncated = true;
            stats.omitted_events = stats.omitted_events.saturating_add(kept.len() as u64 + 1);
            kept.clear();
            kept_bytes = 0;
            continue;
        }
        while kept_bytes.saturating_add(line_bytes) > safe_cap {
            if let Some((dropped, _)) = kept.pop_front() {
                kept_bytes = kept_bytes.saturating_sub((dropped.len() + 1) as u64);
                stats.truncated = true;
                stats.omitted_events = stats.omitted_events.saturating_add(1);
            } else {
                break;
            }
        }
        kept_bytes = kept_bytes.saturating_add(line_bytes);
        kept.push_back((redacted_line, timestamp_ms));
    }

    if !kept.is_empty() {
        writer.start_file(&log_file.archive_path, options)?;
        stats.included_log_files.push(log_file.archive_path.clone());
        for (line, timestamp_ms) in kept {
            writer.write_all(line.as_bytes())?;
            writer.write_all(b"\n")?;
            stats.record_included(line.len(), timestamp_ms);
        }
    }
    Ok(())
}

/// Builds the final `manifest.json` structure summarizing included files, redaction totals, and truncation.
fn build_manifest(
    input: &DiagnosticBundleInput,
    static_payloads: &StaticPayloads,
    stats: &StreamStats,
    counters: RedactionCounters,
    max_bytes: u64,
) -> DiagnosticBundleManifest {
    let mut files = vec![
        "manifest.json".to_string(),
        "environment.json".to_string(),
        "settings.redacted.json".to_string(),
        "providers.redacted.json".to_string(),
        "external_mcp.redacted.json".to_string(),
    ];
    let mut log_paths = stats.included_log_files.clone();
    log_paths.sort();
    files.extend(log_paths);

    let total_uncompressed_bytes = static_payloads.environment_json.len() as u64
        + static_payloads.settings_json.len() as u64
        + static_payloads.providers_json.len() as u64
        + static_payloads.external_mcp_json.len() as u64
        + stats.uncompressed_log_bytes;

    DiagnosticBundleManifest {
        schema_version: DIAGNOSTIC_BUNDLE_SCHEMA_VERSION,
        generated_at_ms: input.generated_at_ms,
        app_version: input.app_version.clone(),
        run_id: input.run_id.clone(),
        max_bytes,
        total_uncompressed_bytes,
        truncated: stats.truncated,
        included_events: stats.included_events,
        omitted_events: stats.omitted_events,
        included_time_range: stats.time_range(),
        files,
        excluded_stores: DIAGNOSTIC_BUNDLE_EXCLUDED_STORES
            .iter()
            .map(|s| (*s).to_string())
            .collect(),
        redaction_summary: counters.into_summary(),
    }
}

/// Constructs redacted JSON documents for `environment.json`, `settings.redacted.json`, `providers.redacted.json`, and `external_mcp.redacted.json`.
fn build_static_payloads(
    input: &DiagnosticBundleInput,
    redactor: &BundleRedactor,
    counters: &mut RedactionCounters,
) -> Result<StaticPayloads, DiagnosticBundleError> {
    let log_dir_redacted = input
        .log_dir
        .as_ref()
        .map(|path| redactor.redact_text(&path.to_string_lossy(), counters));

    let environment = DiagnosticEnvironmentReport {
        app_version: input.app_version.clone(),
        os: input.os.clone(),
        arch: input.arch.clone(),
        packaging: input.packaging.clone(),
        log_dir_available: input.log_dir.is_some(),
        log_dir_redacted,
        log_failure_id: input.log_failure_id.clone(),
        registered_workspace_count: input.workspace_roots.len(),
    };

    let redacted_settings = DiagnosticSettingsSnapshot {
        version: input.settings.version,
        theme: input.settings.theme.clone(),
        language: input.settings.language.clone(),
        window_maximized: input.settings.window_maximized,
        default_provider_instance_id: input.settings.default_provider_instance_id.clone(),
        onboarding_dismissed: input.settings.onboarding_dismissed,
        terminal_shell: redactor
            .redact_optional_text(input.settings.terminal_shell.as_deref(), counters),
        auto_check_updates: input.settings.auto_check_updates,
        provider_instance_count: input.settings.provider_instance_count,
    };

    let redacted_providers: Vec<DiagnosticProviderSnapshot> = input
        .providers
        .iter()
        .map(|provider| redact_provider_snapshot(provider, redactor, counters))
        .collect();

    let redacted_external_mcps: Vec<crate::extensions::DiagnosticExternalMcpSnapshot> = input
        .external_mcp_servers
        .iter()
        .map(|srv| {
            let mut cloned = srv.clone();
            cloned.server_name = redactor.redact_text(&cloned.server_name, counters);
            if let Some(diag) = cloned.last_diagnostic.as_mut() {
                diag.summary = redactor.redact_text(&diag.summary, counters);
                diag.stderr_tail =
                    redactor.redact_optional_text(diag.stderr_tail.as_deref(), counters);
            }
            cloned
        })
        .collect();

    Ok(StaticPayloads {
        environment_json: serde_json::to_string_pretty(&environment)?,
        settings_json: serde_json::to_string_pretty(&redacted_settings)?,
        providers_json: serde_json::to_string_pretty(&redacted_providers)?,
        external_mcp_json: serde_json::to_string_pretty(&redacted_external_mcps)?,
    })
}

/// Redacts all free-text paths, URLs, launch arguments, and environment values in one provider snapshot.
fn redact_provider_snapshot(
    provider: &DiagnosticProviderSnapshot,
    redactor: &BundleRedactor,
    counters: &mut RedactionCounters,
) -> DiagnosticProviderSnapshot {
    let environment = provider
        .environment
        .iter()
        .map(|entry| {
            let value = if entry.sensitive {
                None
            } else if is_sensitive_key(&entry.name) {
                if entry.value.as_deref().is_some_and(|v| !v.is_empty()) {
                    counters.sensitive_field_replacements =
                        counters.sensitive_field_replacements.saturating_add(1);
                }
                entry.value.as_ref().map(|_| REDACTED_MARKER.to_string())
            } else {
                redactor.redact_optional_text(entry.value.as_deref(), counters)
            };
            DiagnosticProviderEnvSnapshot {
                name: entry.name.clone(),
                sensitive: entry.sensitive,
                configured: entry.configured,
                value,
            }
        })
        .collect();

    DiagnosticProviderSnapshot {
        id: provider.id.clone(),
        driver: provider.driver.clone(),
        display_name: redactor.redact_text(&provider.display_name, counters),
        enabled: provider.enabled,
        builtin_default: provider.builtin_default,
        executable_path: redactor
            .redact_optional_text(provider.executable_path.as_deref(), counters),
        home_path: redactor.redact_optional_text(provider.home_path.as_deref(), counters),
        shadow_home_path: redactor
            .redact_optional_text(provider.shadow_home_path.as_deref(), counters),
        server_url: redactor.redact_optional_text(provider.server_url.as_deref(), counters),
        auth_method: provider.auth_method.clone(),
        has_api_key: provider.has_api_key,
        has_server_password: provider.has_server_password,
        launch_args: provider
            .launch_args
            .iter()
            .map(|arg| redactor.redact_text(arg, counters))
            .collect(),
        custom_models: provider.custom_models.clone(),
        environment,
    }
}

/// Appends one UTF-8 file entry into `writer` with deterministic options.
fn write_zip_entry<W: Write + Seek>(
    writer: &mut ZipWriter<CountingWriter<W>>,
    path: &str,
    bytes: &[u8],
    options: SimpleFileOptions,
) -> Result<(), DiagnosticBundleError> {
    writer.start_file(path, options)?;
    writer.write_all(bytes)?;
    Ok(())
}

/// Formats `pamu-diagnostics-v<version>-<YYYYMMDD-HHMMSSZ>.zip` using shared UTC calendar formatting.
pub fn format_suggested_file_name(app_version: &str, generated_at_ms: u64) -> String {
    let clean_version: String = app_version
        .chars()
        .map(|ch| {
            if ch.is_ascii_alphanumeric() || matches!(ch, '.' | '-' | '_') {
                ch
            } else {
                '-'
            }
        })
        .collect();
    let version = if clean_version.is_empty() {
        "0.0.0"
    } else {
        clean_version.as_str()
    };
    let timestamp = format_utc_compact_timestamp(generated_at_ms / 1000);
    format!("pamu-diagnostics-v{version}-{timestamp}.zip")
}

#[cfg(test)]
mod tests;
