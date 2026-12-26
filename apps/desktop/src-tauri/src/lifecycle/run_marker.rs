//! Detects an unfinished run while the application owns its user data.
//! The marker contains only the identifier used in the previous run's log records.

use std::{
    fs::{self, File},
    io::{self, Read, Write},
    path::{Path, PathBuf},
    sync::Mutex,
};

use pamu_agent_runtime::{diagnostics, host_contracts::UncleanExitInfo};
use uuid::Uuid;

const MARKER_NAME: &str = "running";
const UUID_LENGTH: u64 = 36;
const UNKNOWN_PREVIOUS_RUN_ID: &str = "unknown";

/// Owns this run's marker file so it can be cleared once shutdown completes, while retaining
/// any unclean previous exit metadata detected at startup for `shell_startup_recovery`.
pub struct RunMarker {
    path: PathBuf,
    unclean_exit: Mutex<Option<UncleanExitInfo>>,
}

impl RunMarker {
    /// Records an unfinished prior run (if any), then installs this run's marker atomically.
    pub fn start(data_directory: &Path, run_id: Uuid) -> io::Result<Self> {
        let path = data_directory.join(MARKER_NAME);
        let unclean_exit = match File::open(&path) {
            Ok(previous) => Some(report_previous_run(previous)),
            Err(error) if error.kind() == io::ErrorKind::NotFound => None,
            Err(error) => return Err(error),
        };

        let mut file = File::create(&path)?;
        file.write_all(run_id.to_string().as_bytes())?;
        file.sync_all()?;
        Ok(Self {
            path,
            unclean_exit: Mutex::new(unclean_exit),
        })
    }

    /// Returns any unclean previous exit detected when this run started.
    pub fn unclean_exit(&self) -> Option<UncleanExitInfo> {
        self.unclean_exit
            .lock()
            .expect("run marker lock poisoned")
            .clone()
    }

    /// Clears the in-memory unclean exit notice after the user dismisses it in this session.
    pub fn acknowledge_unclean_exit(&self) {
        *self.unclean_exit.lock().expect("run marker lock poisoned") = None;
    }

    /// Clears the marker idempotently once shutdown settles cleanly.
    pub fn finish(&self) -> io::Result<()> {
        match fs::remove_file(&self.path) {
            Ok(()) => Ok(()),
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
            Err(error) => Err(error),
        }
    }
}

/// Treats a partial marker as an unfinished run without accepting arbitrary log fields.
fn report_previous_run(file: File) -> UncleanExitInfo {
    let mut bytes = Vec::new();
    let read = file.take(UUID_LENGTH + 1).read_to_end(&mut bytes);
    let previous = (read.is_ok() && bytes.len() as u64 == UUID_LENGTH)
        .then(|| Uuid::try_parse_ascii(&bytes).ok())
        .flatten();
    let summary = "上次运行未正常退出";
    if let Some(run_id) = previous {
        diagnostics::unfinished_run(diagnostics::stage::EXIT, summary, run_id);
        UncleanExitInfo {
            previous_run_id: run_id.to_string(),
        }
    } else {
        diagnostics::failure(diagnostics::stage::EXIT, summary);
        UncleanExitInfo {
            previous_run_id: UNKNOWN_PREVIOUS_RUN_ID.to_string(),
        }
    }
}
