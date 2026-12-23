//! Shared startup smoke-log state machine and SQLite immutability verifier for Ubuntu, macOS,
//! and Windows packaging smoke scripts. Imports `pamu_agent_runtime::diagnostics::stage` directly
//! at compile time so stage token mismatches fail compilation instead of relying on regex tests.

use std::{
    fs,
    path::{Path, PathBuf},
    thread,
    time::{Duration, Instant},
};

use pamu_agent_runtime::diagnostics::stage;
use serde::Deserialize;
use sha2::{Digest, Sha256};
use uuid::Uuid;

use crate::cli::{SmokeLogExpectation, VerifySmokeLogCliArgs};

/// Polling interval while waiting for the packaged desktop app to emit diagnostic JSONL entries.
const POLL_INTERVAL: Duration = Duration::from_millis(250);

/// Minimal structured projection of one JSONL line in `pamu.log`.
#[derive(Debug, Deserialize)]
struct SmokeLogEntry {
    #[serde(default)]
    stage: Option<String>,
    #[serde(default)]
    level: Option<String>,
    #[serde(default)]
    error_id: Option<String>,
}

/// Summary of relevant diagnostic milestones observed in a startup log snapshot.
#[derive(Debug, Default)]
struct LogObservations {
    saw_ready: bool,
    saw_activation: bool,
    saw_numbered_storage_error: bool,
}

/// Scans a JSONL log file and extracts readiness, activation, and numbered storage failure flags.
fn inspect_log_file(log_path: &Path) -> LogObservations {
    let Ok(contents) = fs::read_to_string(log_path) else {
        return LogObservations::default();
    };
    let mut obs = LogObservations::default();
    for line in contents.lines() {
        let Ok(entry) = serde_json::from_str::<SmokeLogEntry>(line) else {
            continue;
        };
        match entry.stage.as_deref() {
            Some(stage::READY) => obs.saw_ready = true,
            Some(stage::ACTIVATION) => obs.saw_activation = true,
            Some(stage::STORAGE)
                if entry.level.as_deref() == Some("ERROR")
                    && entry
                        .error_id
                        .as_deref()
                        .and_then(|id| Uuid::parse_str(id).ok())
                        .is_some() =>
            {
                obs.saw_numbered_storage_error = true;
            }
            _ => {}
        }
    }
    obs
}

/// Computes lowercase hex SHA-256 of one file on disk.
pub fn file_sha256_hex(path: &Path) -> Result<String, String> {
    let bytes =
        fs::read(path).map_err(|err| format!("Failed to read {}: {err}", path.display()))?;
    let mut hasher = Sha256::new();
    hasher.update(&bytes);
    Ok(hex::encode(hasher.finalize()))
}

/// Verifies that `database` matches `expected_sha256` and has no SQLite `-wal` or `-shm` sidecars.
pub fn verify_database_unchanged(database: &Path, expected_sha256: &str) -> Result<(), String> {
    let actual = file_sha256_hex(database)?;
    if !actual.eq_ignore_ascii_case(expected_sha256.trim()) {
        return Err(format!(
            "Rejected startup modified {}: expected sha256 {}, got {}",
            database.display(),
            expected_sha256.trim(),
            actual
        ));
    }
    for suffix in ["-wal", "-shm"] {
        let mut sidecar = database.as_os_str().to_os_string();
        sidecar.push(suffix);
        let sidecar_path = PathBuf::from(sidecar);
        if sidecar_path.exists() {
            return Err(format!(
                "Rejected startup left unexpected SQLite sidecar {}",
                sidecar_path.display()
            ));
        }
    }
    Ok(())
}

/// Evaluates one log snapshot against `expectation`; returns `Ok(Some(()))` when satisfied,
/// `Ok(None)` when still pending, or `Err` on immediate contradiction.
fn evaluate_snapshot(
    obs: &LogObservations,
    expectation: SmokeLogExpectation,
    database: Option<&Path>,
) -> Result<Option<()>, String> {
    match expectation {
        SmokeLogExpectation::Ready => {
            if obs.saw_numbered_storage_error {
                return Err(
                    "Pamu recorded an unexpected numbered storage failure while expecting readiness."
                        .to_string(),
                );
            }
            let db_ready = database.is_none_or(|db| fs::metadata(db).is_ok_and(|m| m.len() > 0));
            if obs.saw_ready && db_ready {
                return Ok(Some(()));
            }
            Ok(None)
        }
        SmokeLogExpectation::Activation => {
            if obs.saw_activation {
                return Ok(Some(()));
            }
            Ok(None)
        }
        SmokeLogExpectation::StorageFailure => {
            if obs.saw_ready {
                return Err(
                    "Pamu reached UI readiness while expecting a numbered storage failure."
                        .to_string(),
                );
            }
            if obs.saw_numbered_storage_error {
                return Ok(Some(()));
            }
            Ok(None)
        }
        SmokeLogExpectation::DbUnchanged => Ok(Some(())),
    }
}

/// Runs the `verify-smoke-log` subcommand with bounded polling and optional DB immutability checks.
pub fn run_verify_smoke_log(flags: &VerifySmokeLogCliArgs) -> Result<(), String> {
    if flags.expect == SmokeLogExpectation::DbUnchanged {
        let db = flags
            .database
            .as_deref()
            .ok_or_else(|| "--database is required when --expect db-unchanged".to_string())?;
        let sha = flags.expected_sha256.as_deref().ok_or_else(|| {
            "--expected-sha256 is required when --expect db-unchanged".to_string()
        })?;
        return verify_database_unchanged(db, sha);
    }

    let log_path = flags
        .log
        .as_deref()
        .ok_or_else(|| "--log is required for startup log verification".to_string())?;
    let deadline = Instant::now() + Duration::from_millis(flags.timeout_ms);
    loop {
        let obs = inspect_log_file(log_path);
        if evaluate_snapshot(&obs, flags.expect, flags.database.as_deref())?.is_some() {
            if let (Some(db), Some(sha)) =
                (flags.database.as_deref(), flags.expected_sha256.as_deref())
            {
                verify_database_unchanged(db, sha)?;
            }
            return Ok(());
        }
        if Instant::now() >= deadline {
            return Err(format!(
                "Pamu did not reach {:?} in {} within {}ms",
                flags.expect,
                log_path.display(),
                flags.timeout_ms
            ));
        }
        thread::sleep(POLL_INTERVAL);
    }
}
