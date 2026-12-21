//! Smoke-test SQLite fixture generator backed by `pamu-agent-runtime`'s real schema initializer.
//!
//! Produces disposable `current`, `higher-version`, and `corrupt` fixtures for packaged desktop
//! startup verification without scraping DDL from Rust source files.

use std::{
    fs,
    path::{Path, PathBuf},
};

use pamu_agent_runtime::{CURRENT_SCHEMA_VERSION, initialize_baseline_schema};
use rusqlite::{Connection, params};
use uuid::Uuid;

/// Deterministic non-SQLite payload written for `corrupt` startup-failure smoke tests.
pub const CORRUPT_FIXTURE_BYTES: &[u8] = b"Pamu smoke fixture: invalid SQLite database\n";

/// Deterministic fixture UUIDs matching packaged startup smoke test expectations.
const SMOKE_WORKSPACE_ID: Uuid = Uuid::from_u128(0x0001_0203_0405_0607_0809_0a0b_0c0d_0e0f);
const SMOKE_THREAD_ID: Uuid = Uuid::from_u128(0x1011_1213_1415_1617_1819_1a1b_1c1d_1e1f);
const SMOKE_TURN_ID: Uuid = Uuid::from_u128(0x2021_2223_2425_2627_2829_2a2b_2c2d_2e2f);

/// Supported smoke database fixture categories.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SmokeDbKind {
    Current,
    HigherVersion,
    Corrupt,
}

impl SmokeDbKind {
    /// Parses a CLI kind identifier into `SmokeDbKind`.
    pub fn parse(raw: &str) -> Result<Self, String> {
        match raw {
            "current" => Ok(Self::Current),
            "higher-version" => Ok(Self::HigherVersion),
            "corrupt" => Ok(Self::Corrupt),
            other => Err(format!(
                "Unknown smoke fixture kind \"{other}\". Expected current, higher-version, or corrupt."
            )),
        }
    }
}

/// Removes an existing database file along with any SQLite WAL/SHM sidecars.
fn remove_database_and_sidecars(path: &Path) -> Result<(), String> {
    let base = path.as_os_str().to_os_string();
    for suffix in ["", "-wal", "-shm"] {
        let mut candidate = base.clone();
        candidate.push(suffix);
        let candidate_path = PathBuf::from(candidate);
        match fs::remove_file(&candidate_path) {
            Ok(()) => {}
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
            Err(err) => {
                return Err(format!(
                    "Failed to remove prior fixture file {}: {err}",
                    candidate_path.display()
                ));
            }
        }
    }
    Ok(())
}

/// Inserts deterministic workspace, thread, turn, and composer draft smoke rows.
fn seed_baseline_rows(connection: &mut Connection, workspace_dir: &Path) -> Result<(), String> {
    let workspace_str = workspace_dir.to_string_lossy().into_owned();
    let tx = connection
        .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
        .map_err(|err| format!("Failed to begin seed transaction: {err}"))?;
    tx.execute(
        "INSERT INTO workspaces (id, path, identity_key, name, last_opened_at)
         VALUES (?1, ?2, ?3, 'Smoke workspace', 0)",
        params![SMOKE_WORKSPACE_ID, &workspace_str, &workspace_str],
    )
    .map_err(|err| format!("Failed to insert smoke workspace: {err}"))?;
    tx.execute(
        "INSERT INTO threads (id, workspace_id, workspace, provider, instance_id, seq, title)
         VALUES (?1, ?2, ?3, 'claude', 'smoke-instance', 1, 'Smoke thread')",
        params![SMOKE_THREAD_ID, SMOKE_WORKSPACE_ID, &workspace_str],
    )
    .map_err(|err| format!("Failed to insert smoke thread: {err}"))?;
    tx.execute(
        "INSERT INTO turns (thread_id, id, ordinal, prompt, status)
         VALUES (?1, ?2, 1, 'Smoke check: current baseline', 'completed')",
        params![SMOKE_THREAD_ID, SMOKE_TURN_ID],
    )
    .map_err(|err| format!("Failed to insert smoke turn: {err}"))?;
    tx.execute(
        "INSERT INTO composer_drafts (thread_id, text, updated_at)
         VALUES (?1, 'Smoke draft', 0)",
        params![SMOKE_THREAD_ID],
    )
    .map_err(|err| format!("Failed to insert smoke composer draft: {err}"))?;
    tx.commit()
        .map_err(|err| format!("Failed to commit smoke seed transaction: {err}"))?;
    Ok(())
}

/// Generates a `current`, `higher-version`, or `corrupt` smoke database at `output_path`.
pub fn seed_smoke_db(output_path: &Path, kind: SmokeDbKind) -> Result<(), String> {
    let parent = output_path
        .parent()
        .filter(|dir| !dir.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    fs::create_dir_all(parent)
        .map_err(|err| format!("Failed to create directory {}: {err}", parent.display()))?;
    remove_database_and_sidecars(output_path)?;

    if kind == SmokeDbKind::Corrupt {
        fs::write(output_path, CORRUPT_FIXTURE_BYTES).map_err(|err| {
            format!(
                "Failed to write corrupt fixture {}: {err}",
                output_path.display()
            )
        })?;
        return Ok(());
    }

    let workspace_dir = parent.join("smoke-workspace");
    fs::create_dir_all(&workspace_dir).map_err(|err| {
        format!(
            "Failed to create smoke workspace {}: {err}",
            workspace_dir.display()
        )
    })?;

    let mut connection = Connection::open(output_path).map_err(|err| {
        format!(
            "Failed to open SQLite fixture {}: {err}",
            output_path.display()
        )
    })?;
    initialize_baseline_schema(&mut connection)
        .map_err(|err| format!("Failed to initialize runtime baseline schema: {err}"))?;
    seed_baseline_rows(&mut connection, &workspace_dir)?;

    if kind == SmokeDbKind::HigherVersion {
        connection
            .pragma_update(None, "user_version", CURRENT_SCHEMA_VERSION + 1)
            .map_err(|err| format!("Failed to bump smoke fixture user_version: {err}"))?;
    }

    connection
        .close()
        .map_err(|(_, err)| format!("Failed to close SQLite fixture cleanly: {err}"))?;
    Ok(())
}

/// Parses CLI arguments and executes `cargo xtask seed-smoke-db <output-path> [kind]`.
pub fn run_cli(args: &[String]) -> Result<(), String> {
    if args.is_empty() || args.len() > 2 {
        return Err(
            "Usage: cargo xtask seed-smoke-db <output-path> [current|higher-version|corrupt]"
                .to_string(),
        );
    }
    let output_path = PathBuf::from(&args[0]);
    let kind = match args.get(1) {
        Some(raw) => SmokeDbKind::parse(raw)?,
        None => SmokeDbKind::Current,
    };
    seed_smoke_db(&output_path, kind)?;
    println!("Seeded Pamu smoke database at {}", output_path.display());
    Ok(())
}
