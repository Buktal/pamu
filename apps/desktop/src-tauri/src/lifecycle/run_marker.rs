//! Detects an unfinished run while the application owns its user data.
//! The marker contains only the identifier used in the previous run's log records.

use std::{
    fs::{self, File},
    io::{self, Read, Write},
    path::{Path, PathBuf},
};

use pamu_agent_runtime::diagnostics;
use uuid::Uuid;

const MARKER_NAME: &str = "running";
const UUID_LENGTH: u64 = 36;

/// Owns this run's marker file so it can be cleared once shutdown completes.
pub struct RunMarker(PathBuf);

impl RunMarker {
    // Records an unfinished prior run, then installs this run's marker.
    pub fn start(data_directory: &Path, run_id: Uuid) -> io::Result<Self> {
        let path = data_directory.join(MARKER_NAME);
        match File::open(&path) {
            Ok(previous) => report_previous_run(previous),
            Err(error) if error.kind() == io::ErrorKind::NotFound => {}
            Err(error) => return Err(error),
        }

        let mut file = File::create(&path)?;
        file.write_all(run_id.to_string().as_bytes())?;
        file.sync_all()?;
        Ok(Self(path))
    }

    // Clears the marker idempotently once shutdown settles cleanly.
    pub fn finish(&self) -> io::Result<()> {
        match fs::remove_file(&self.0) {
            Ok(()) => Ok(()),
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
            Err(error) => Err(error),
        }
    }
}

// Treats a partial marker as an unfinished run without accepting arbitrary log fields.
fn report_previous_run(file: File) {
    let mut bytes = Vec::new();
    let read = file.take(UUID_LENGTH + 1).read_to_end(&mut bytes);
    let previous = (read.is_ok() && bytes.len() as u64 == UUID_LENGTH)
        .then(|| Uuid::try_parse_ascii(&bytes).ok())
        .flatten();
    let summary = "上次运行未正常退出";
    if let Some(run_id) = previous {
        diagnostics::unfinished_run(diagnostics::stage::EXIT, summary, run_id);
    } else {
        diagnostics::failure(diagnostics::stage::EXIT, summary);
    }
}
