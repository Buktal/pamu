//! Configures the official Tauri log writer and enforces Pamu's local retention limits.
//! File logging can degrade to stderr without preventing startup.

use std::{
    fs, io,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use log::{LevelFilter, Log, Metadata, Record};
use pamu_agent_runtime::diagnostics::{self, LOG_TARGET, stage};
use tauri::{AppHandle, Manager};
use tauri_plugin_log::{Builder, FileOpenStrategy, RotationStrategy, Target, TargetKind};
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

use super::exit::ExitCoordinator;

const LOG_NAME: &str = "pamu";
pub(super) const MAX_FILE_BYTES: u64 = 5 * 1024 * 1024;
pub(super) const MAX_TOTAL_BYTES: u64 = 50 * 1024 * 1024;
const ARCHIVE_COUNT: usize = 9;
pub(super) const RETENTION: Duration = Duration::from_secs(7 * 24 * 60 * 60);
const SWEEP_INTERVAL: Duration = Duration::from_secs(60 * 60);
const ROTATION_INTERVAL: Duration = Duration::from_secs(24 * 60 * 60);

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

/// Serializes writing and maintenance so rotation can safely replace the current sink.
#[derive(Clone)]
struct LogOutput(Arc<Mutex<Option<Box<dyn Log>>>>);

impl Log for LogOutput {
    // Rejects dependency logs and any record outside Pamu's controlled stream.
    fn enabled(&self, metadata: &Metadata<'_>) -> bool {
        metadata.target() == LOG_TARGET && metadata.level() <= log::Level::Info
    }

    // Sends the record to the active Tauri sink.
    fn log(&self, record: &Record<'_>) {
        if self.enabled(record.metadata())
            && let Ok(output) = self.0.lock()
            && let Some(logger) = output.as_ref()
        {
            logger.log(record);
        }
    }

    // Flushes the active sink during termination.
    fn flush(&self) {
        if let Ok(output) = self.0.lock()
            && let Some(logger) = output.as_ref()
        {
            logger.flush();
        }
    }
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
    {
        let output = LogOutput(Arc::new(Mutex::new(Some(logger))));
        if tauri_plugin_log::attach_logger(LevelFilter::Info, Box::new(output.clone())).is_ok() {
            let coordinator = app.state::<ExitCoordinator>();
            let shutdown = coordinator.shutdown_token();
            coordinator.track_background_task(maintain(
                app.clone(),
                path.clone(),
                context,
                output,
                shutdown,
            ));
            return LocalLogs {
                directory,
                run_id,
                log_failure_id: None,
            };
        }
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
    sweep(path, SystemTime::now(), true)?;
    Ok(())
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
            let fields = record.key_values();
            let string = |key| fields.get(log::kv::Key::from_str(key)).and_then(|v| v.to_borrowed_str());
            let entry = serde_json::json!({
                "timestamp_ms": SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_millis() as u64,
                "version": context.version,
                "run_id": context.run_id,
                "stage": string("stage"),
                "level": record.level().as_str(),
                "error_id": string("error_id"),
                "previous_run_id": string("previous_run_id"),
                "summary": message.to_string(),
            });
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

// Sweeps aged archives and rolls quiet logs daily even when they stay below the size threshold.
async fn maintain(
    app: AppHandle,
    directory: PathBuf,
    context: LogContext,
    output: LogOutput,
    shutdown: CancellationToken,
) {
    let mut rotated_at = Instant::now();
    loop {
        tokio::select! {
            _ = shutdown.cancelled() => return,
            _ = tokio::time::sleep(SWEEP_INTERVAL) => {}
        }
        let rotate = rotated_at.elapsed() >= ROTATION_INTERVAL;
        let Ok(mut sink) = output.0.lock() else {
            return;
        };
        let result = if rotate {
            *sink = None;
            rotated_at = Instant::now();
            let logger = sweep(&directory, SystemTime::now(), true)
                .ok()
                .and_then(|()| build_logger(&app, &context, true).ok());
            let ok = logger.is_some();
            *sink = logger.or_else(|| build_logger(&app, &context, false).ok());
            ok
        } else {
            sweep(&directory, SystemTime::now(), false).is_ok()
        };
        drop(sink);
        if !result {
            diagnostics::failure(stage::LOGGING, "无法维护本地日志");
        }
    }
}

// Expires aged logs and trims the oldest closed archives whenever total size exceeds ~50 MiB.
pub(super) fn sweep(directory: &Path, now: SystemTime, include_active: bool) -> io::Result<()> {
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

        if age >= RETENTION && (is_archive || include_active) {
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
