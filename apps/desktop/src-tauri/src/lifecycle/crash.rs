//! Independent, bounded panic diagnostics with a shared lifecycle incident identifier.

use std::{
    backtrace::Backtrace,
    fmt::{self, Write as _},
    fs::{self, OpenOptions},
    io::{self, Write},
    path::{Path, PathBuf},
    sync::atomic::{AtomicBool, Ordering},
    time::{SystemTime, UNIX_EPOCH},
};

use pamu_agent_runtime::diagnostics::{self, stage};
use uuid::Uuid;

static WRITE_IN_PROGRESS: AtomicBool = AtomicBool::new(false);
const MAX_FILE_BYTES: u64 = 5 * 1024 * 1024;
const MAX_TRACE_BYTES: usize = 64 * 1024;

/// Non-poisoning RAII guard serializing independent panic-hook writes to `crash.log`.
pub(super) struct CrashWriteGuard;

impl CrashWriteGuard {
    /// Acquires the non-blocking crash-log write flag or returns `None` when another panic holds it.
    pub(super) fn try_acquire() -> Option<Self> {
        WRITE_IN_PROGRESS
            .compare_exchange(false, true, Ordering::Acquire, Ordering::Relaxed)
            .ok()
            .map(|_| Self)
    }
}

impl Drop for CrashWriteGuard {
    /// Releases the crash-log write flag unconditionally, including during unwind.
    fn drop(&mut self) {
        WRITE_IN_PROGRESS.store(false, Ordering::Release);
    }
}

/// Installs independent panic reporting without exposing arbitrary panic payloads.
pub(super) fn install(directory: Option<PathBuf>, version: String, run_id: Uuid) {
    std::panic::set_hook(Box::new(move |info| {
        let id = Uuid::new_v4();
        let (backtrace, truncated) = render_trace(Backtrace::force_capture());
        let record = serde_json::json!({
            "timestamp_ms": SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_millis() as u64,
            "version": version,
            "run_id": run_id,
            "stage": stage::HOST,
            "level": "ERROR",
            "error_id": id,
            "summary": "桌面宿主发生异常",
            "location": info.location().map(|location| location.to_string()),
            "backtrace": backtrace,
            "truncated": truncated,
        });
        let encoded = format!("{record}\n");
        if !directory
            .as_ref()
            .is_some_and(|path| append(path, encoded.as_bytes()).is_ok())
        {
            eprint!("{encoded}");
        }
        diagnostics::failure_with_id(stage::HOST, id, "桌面宿主发生异常");
        log::logger().flush();
    }));
}

/// Renders the captured stack as text and reports whether capture was truncated.
pub(super) fn render_trace(value: impl fmt::Display) -> (String, bool) {
    let mut output = BoundedTrace {
        text: String::with_capacity(MAX_TRACE_BYTES),
        truncated: false,
    };
    // Formatting stops as soon as the stack capture reaches its byte budget.
    let _ = write!(&mut output, "{value}");
    (output.text, output.truncated)
}

/// Accepts only complete UTF-8 characters while bounding stack-formatting allocations.
struct BoundedTrace {
    text: String,
    truncated: bool,
}

impl fmt::Write for BoundedTrace {
    /// Stops display formatting when the remaining byte budget cannot hold the next text fragment.
    fn write_str(&mut self, value: &str) -> fmt::Result {
        let mut end = value.len().min(MAX_TRACE_BYTES - self.text.len());
        while !value.is_char_boundary(end) {
            end -= 1;
        }
        self.text.push_str(&value[..end]);
        if end < value.len() {
            self.truncated = true;
            return Err(fmt::Error);
        }
        Ok(())
    }
}

/// Appends a crash record through an independent writer without waiting on another panic.
pub(super) fn append(directory: &Path, record: &[u8]) -> io::Result<()> {
    let Some(_guard) = CrashWriteGuard::try_acquire() else {
        return Err(io::Error::other("Crash output is already in use"));
    };
    if record.len() as u64 > MAX_FILE_BYTES {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "Crash record exceeds its file budget",
        ));
    }
    fs::create_dir_all(directory)?;
    let active = directory.join("crash.log");
    let size = match fs::metadata(&active) {
        Ok(metadata) => metadata.len(),
        Err(error) if error.kind() == io::ErrorKind::NotFound => 0,
        Err(error) => return Err(error),
    };
    if size > 0 && size.saturating_add(record.len() as u64) > MAX_FILE_BYTES {
        fs::rename(&active, directory.join("crash.previous.log"))?;
    }
    let mut file = OpenOptions::new().create(true).append(true).open(active)?;
    file.write_all(record)?;
    file.sync_data()
}
