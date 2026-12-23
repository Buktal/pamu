//! Configures the official Tauri log writer and enforces Pamu's local retention limits.
//! File logging can degrade to stderr without preventing startup.

use std::{
    fs, io,
    path::{Path, PathBuf},
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use log::{LevelFilter, Log};
use pamu_agent_runtime::diagnostics::{self, LOG_TARGET, stage};
use tauri::{AppHandle, Manager};
use tauri_plugin_log::{Builder, FileOpenStrategy, RotationStrategy, Target, TargetKind};
use uuid::Uuid;

const LOG_NAME: &str = "pamu";
pub(super) const MAX_FILE_BYTES: u64 = 5 * 1024 * 1024;
pub(super) const MAX_TOTAL_BYTES: u64 = 50 * 1024 * 1024;
const ARCHIVE_COUNT: usize = 9;
pub(super) const RETENTION: Duration = Duration::from_secs(7 * 24 * 60 * 60);

/// Exposes the directory, run identifier, and any initialization problem to native dialogs and diagnostics.
pub struct LocalLogs {
    pub directory: Option<PathBuf>,
    pub run_id: Uuid,
    pub log_failure_id: Option<Uuid>,
}

/// Gives each record the same version and run identifier across the host and runtime.
#[derive(Clone)]
struct LogContext {
    version: String,
    run_id: Uuid,
}

/// Opens the file sink before database and WebView initialization.
pub fn start(app: &AppHandle, run_id: Uuid) -> LocalLogs {
    let context = LogContext {
        version: app.package_info().version.to_string(),
        run_id,
    };
    let directory = app.path().app_log_dir().ok();
    if let Some(path) = &directory
        && prepare_directory(path).is_ok()
        && let Ok(logger) = build_logger(app, &context, true)
        && tauri_plugin_log::attach_logger(LevelFilter::Info, logger).is_ok()
    {
        return LocalLogs {
            directory,
            run_id,
            log_failure_id: None,
        };
    }

    if let Ok(logger) = build_logger(app, &context, false) {
        let _ = tauri_plugin_log::attach_logger(LevelFilter::Info, logger);
    }
    // A directory this run cannot write to would only mislead the open-log entry.
    LocalLogs {
        directory: None,
        run_id,
        log_failure_id: Some(diagnostics::failure(stage::LOGGING, "无法写入本地日志")),
    }
}

// Prepares the log directory and sweeps expired archives; single-instance enforcement owns exclusivity.
fn prepare_directory(path: &Path) -> io::Result<()> {
    fs::create_dir_all(path)?;
    sweep(path, SystemTime::now())?;
    Ok(())
}

/// Collects every structured key-value field attached to a `log::Record` into a JSON object map.
struct JsonKvVisitor<'a> {
    map: &'a mut serde_json::Map<String, serde_json::Value>,
}

impl<'kvs> log::kv::VisitSource<'kvs> for JsonKvVisitor<'_> {
    fn visit_pair(
        &mut self,
        key: log::kv::Key<'kvs>,
        value: log::kv::Value<'kvs>,
    ) -> Result<(), log::kv::Error> {
        let json_value = if let Some(s) = value.to_borrowed_str() {
            serde_json::Value::String(s.to_string())
        } else if let Some(b) = value.to_bool() {
            serde_json::Value::Bool(b)
        } else if let Some(u) = value.to_u64() {
            serde_json::Value::from(u)
        } else if let Some(i) = value.to_i64() {
            serde_json::Value::from(i)
        } else if let Some(f) = value.to_f64() {
            serde_json::Value::from(f)
        } else {
            serde_json::Value::String(value.to_string())
        };
        self.map.insert(key.as_str().to_string(), json_value);
        Ok(())
    }
}

/// Serializes one diagnostic `log::Record` and all of its structured `key_values()` into JSON.
pub(super) fn format_log_record_json(
    version: &str,
    run_id: Uuid,
    timestamp_ms: u64,
    record: &log::Record<'_>,
    message: &std::fmt::Arguments<'_>,
) -> serde_json::Value {
    let mut map = serde_json::Map::new();
    map.insert(
        "timestamp_ms".to_string(),
        serde_json::Value::from(timestamp_ms),
    );
    map.insert(
        "version".to_string(),
        serde_json::Value::String(version.to_string()),
    );
    map.insert(
        "run_id".to_string(),
        serde_json::Value::String(run_id.to_string()),
    );
    map.insert("stage".to_string(), serde_json::Value::Null);
    map.insert(
        "level".to_string(),
        serde_json::Value::String(record.level().as_str().to_string()),
    );
    map.insert("error_id".to_string(), serde_json::Value::Null);
    map.insert("previous_run_id".to_string(), serde_json::Value::Null);
    map.insert(
        "summary".to_string(),
        serde_json::Value::String(message.to_string()),
    );
    let mut visitor = JsonKvVisitor { map: &mut map };
    let _ = record.key_values().visit(&mut visitor);
    serde_json::Value::Object(map)
}

// Configures JSON lines and caps the active file plus nine archives at 50 MiB.
fn build_logger(
    app: &AppHandle,
    context: &LogContext,
    persist: bool,
) -> Result<Box<dyn Log>, tauri_plugin_log::Error> {
    let context = context.clone();
    let mut builder = Builder::new()
        .targets([Target::new(TargetKind::Stderr)])
        .level(LevelFilter::Info)
        .filter(|metadata| metadata.target() == LOG_TARGET)
        .format(move |out, message, record| {
            let timestamp_ms = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap_or_default()
                .as_millis() as u64;
            let entry = format_log_record_json(
                &context.version,
                context.run_id,
                timestamp_ms,
                record,
                message,
            );
            out.finish(format_args!("{entry}"));
        });
    if persist {
        builder = builder
            .target(Target::new(TargetKind::LogDir {
                file_name: Some(LOG_NAME.into()),
            }))
            .max_file_size(MAX_FILE_BYTES.into())
            .rotation_strategy(RotationStrategy::KeepSome(ARCHIVE_COUNT))
            .file_open_strategy(FileOpenStrategy::Rotate);
    }
    let (_, _, logger) = builder.split(app)?;
    Ok(logger)
}

// Expires owned logs and trims the oldest closed archives once before the official writer starts.
pub(super) fn sweep(directory: &Path, now: SystemTime) -> io::Result<()> {
    let active_name = format!("{LOG_NAME}.log");
    let archive_prefix = format!("{LOG_NAME}_");
    let mut total_bytes: u64 = 0;
    let mut archives: Vec<(SystemTime, u64, PathBuf)> = Vec::new();

    for entry in fs::read_dir(directory)? {
        let entry = entry?;
        let name = entry.file_name();
        let name = name.to_string_lossy();
        let is_active = name == active_name;
        let is_archive = name.starts_with(&archive_prefix)
            && (name.ends_with(".log") || name.ends_with(".log.bak"));
        if !is_archive && !is_active {
            continue;
        }
        let kind = entry.file_type()?;
        if is_active && !kind.is_file() {
            return Err(io::Error::other(
                "The active log path is not a regular file",
            ));
        }
        if !kind.is_file() {
            continue;
        }
        let metadata = entry.metadata()?;
        let modified = metadata.modified().unwrap_or(UNIX_EPOCH);
        let size = metadata.len();
        let age = now.duration_since(modified).unwrap_or_default();

        if age >= RETENTION {
            fs::remove_file(entry.path())?;
            continue;
        }
        total_bytes = total_bytes.saturating_add(size);
        if is_archive {
            archives.push((modified, size, entry.path()));
        }
    }

    if total_bytes > MAX_TOTAL_BYTES {
        // Delete oldest archives first until total log footprint falls within the ~50 MiB budget.
        archives.sort_by_key(|(modified, _, _)| *modified);
        for (_, size, path) in archives {
            if total_bytes <= MAX_TOTAL_BYTES {
                break;
            }
            fs::remove_file(path)?;
            total_bytes = total_bytes.saturating_sub(size);
        }
    }
    Ok(())
}
