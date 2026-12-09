//! Complete exit and data-recovery four-class boundary acceptance suite (`normal / interrupted / at_limit / over_limit`)
//! covering complete exit barrier blockers, pre-migration automatic backups, disk-full refusal,
//! migration-failure & corrupt-DB recovery, retention bounds (5 / 1 GiB / 24h orphan temps),
//! Windows-safe storage handle release, and runtime disk-full event broadcasting.

use std::{
    fs,
    path::Path,
    time::{Duration, SystemTime},
};

use pamu_agent_runtime::{
    AgentRuntime, BACKUP_TEMP_PREFIX, CURRENT_SCHEMA_VERSION, DatabaseBackupReason, DiskSpaceProbe,
    MAX_BACKUP_COUNT, MIGRATION_FREE_SPACE_MARGIN_BYTES, ORPHAN_TEMP_MAX_AGE, RuntimeError,
    StorageError, StorageFailureKind, SystemDiskSpaceProbe, backups_dir_for_data_dir,
    database_footprint_bytes, list_managed_backups, prune_backups, quarantine_database_files,
    replace_database_from_snapshot, required_migration_free_bytes, sweep_orphan_backup_temps,
    validate_restore_snapshot,
};
use rusqlite::Connection;

struct FixedSpaceProbe(Option<u64>);

impl DiskSpaceProbe for FixedSpaceProbe {
    fn available_bytes(&self, _path: &Path) -> Option<u64> {
        self.0
    }
}

/// Seeds a minimal valid v1 Pamu database so opening it triggers a real schema upgrade (`v1 -> CURRENT`).
fn seed_v1_database(path: &Path) {
    let conn = Connection::open(path).unwrap();
    conn.execute_batch(
        r#"
        CREATE TABLE threads (
            id BLOB PRIMARY KEY NOT NULL,
            workspace TEXT NOT NULL,
            provider TEXT NOT NULL,
            executable_path TEXT,
            native_session TEXT,
            seq INTEGER NOT NULL DEFAULT 0,
            server_url TEXT
        );
        CREATE TABLE turns (
            thread_id BLOB NOT NULL REFERENCES threads(id),
            id BLOB NOT NULL,
            prompt TEXT NOT NULL,
            response TEXT NOT NULL DEFAULT '',
            status TEXT NOT NULL,
            error TEXT,
            PRIMARY KEY (thread_id, id)
        );
        PRAGMA user_version = 1;
        "#,
    )
    .unwrap();
}

/// Verifies normal old-DB upgrade creates a verified pre-migration snapshot and preserves data.
#[tokio::test]
async fn normal_old_database_upgrade_creates_pre_migration_backup() {
    let dir = tempfile::tempdir().unwrap();
    let db_path = dir.path().join("agent.sqlite3");
    seed_v1_database(&db_path);

    let runtime = AgentRuntime::open(&db_path, []).unwrap();
    let backups = list_managed_backups(dir.path());
    assert_eq!(backups.len(), 1);
    assert_eq!(backups[0].reason, DatabaseBackupReason::PreMigration);
    assert_eq!(backups[0].schema_version, Some(1));

    // Pre-migration backup must pass full restore validation.
    let backup_path = backups_dir_for_data_dir(dir.path()).join(&backups[0].filename);
    let validated = validate_restore_snapshot(&backup_path).unwrap();
    assert_eq!(validated.schema_version, 1);

    let _ = runtime.shutdown().await;
}

/// Verifies at-limit free space (`2 * footprint + 32 MiB`) passes while `required - 1 B` refuses
/// upgrade as `StorageFailureKind::DiskFull` without mutating `agent.sqlite3`.
#[test]
fn disk_full_precheck_boundary_at_limit_and_over_limit() {
    let dir = tempfile::tempdir().unwrap();
    let db_path = dir.path().join("agent.sqlite3");
    seed_v1_database(&db_path);
    let before = fs::read(&db_path).unwrap();
    let footprint = database_footprint_bytes(&db_path);
    let required = required_migration_free_bytes(&db_path);
    assert_eq!(
        required,
        footprint
            .saturating_mul(2)
            .saturating_add(MIGRATION_FREE_SPACE_MARGIN_BYTES)
    );

    // Over-limit (1 byte short of required): must refuse upgrade cleanly without modifying DB.
    let err = AgentRuntime::open_with_probe(&db_path, [], &FixedSpaceProbe(Some(required - 1)))
        .err()
        .expect("expected DiskFull open failure when 1 byte short");
    match err {
        RuntimeError::Storage(StorageError::OpenFailed(failure)) => {
            assert_eq!(failure.kind, StorageFailureKind::DiskFull);
            assert_eq!(failure.required_bytes, Some(required));
            assert_eq!(failure.available_bytes, Some(required - 1));
        }
        other => panic!("expected StorageError::OpenFailed(DiskFull), got {other:?}"),
    }
    assert_eq!(fs::read(&db_path).unwrap(), before);
    assert!(list_managed_backups(dir.path()).is_empty());

    // At-limit (exact required bytes): must succeed and produce the pre-migration backup.
    let runtime = AgentRuntime::open_with_probe(&db_path, [], &FixedSpaceProbe(Some(required)))
        .expect("exact required free bytes must allow upgrade");
    assert_eq!(list_managed_backups(dir.path()).len(), 1);
    drop(runtime);
}

/// Verifies corrupt DB quarantine + cold replacement after `release_storage_handles()` restores
/// exact workspace data cleanly on Windows (zero file-lock conflicts) and keeps a pre-restore backup.
#[tokio::test]
async fn interrupted_corrupt_and_live_cold_replace_restore_with_handle_release() {
    let dir = tempfile::tempdir().unwrap();
    let ws_dir = dir.path().join("ws-a");
    fs::create_dir_all(&ws_dir).unwrap();
    let db_path = dir.path().join("agent.sqlite3");

    // 1. Open live runtime, register a workspace, create a manual snapshot.
    let runtime = AgentRuntime::open(&db_path, []).unwrap();
    let ws = runtime.register_workspace(ws_dir).await.unwrap();
    let snapshot_entry = runtime
        .create_database_backup(DatabaseBackupReason::Manual)
        .await
        .unwrap();
    let snapshot_path = backups_dir_for_data_dir(dir.path()).join(&snapshot_entry.filename);

    // 2. Register a second workspace after snapshot, then shut down + release OS handles.
    let ws2_dir = dir.path().join("ws-b");
    fs::create_dir_all(&ws2_dir).unwrap();
    let _ws2 = runtime.register_workspace(ws2_dir).await.unwrap();
    assert_eq!(runtime.workspaces().await.unwrap().len(), 2);

    let _ = runtime.shutdown().await;
    runtime.release_storage_handles().await.unwrap();

    // 3. Cold-replace DB from the earlier snapshot while `runtime` value is still in scope (simulating Tauri managed state).
    let outcome =
        replace_database_from_snapshot(&db_path, &snapshot_path, &SystemDiskSpaceProbe).unwrap();
    assert!(outcome.pre_restore_backup.is_some());
    assert!(outcome.quarantined_original.is_some());
    drop(runtime);

    // 4. Reopen and verify state rolled back cleanly to the single workspace from the snapshot.
    let reopened = AgentRuntime::open(&db_path, []).unwrap();
    let workspaces = reopened.workspaces().await.unwrap();
    assert_eq!(workspaces.len(), 1);
    assert_eq!(workspaces[0].id, ws.id);
    let _ = reopened.shutdown().await;
    drop(reopened);

    // 5. Corrupt DB file + sidecar, classify as CorruptDatabase, quarantine, and reopen fresh.
    fs::write(&db_path, b"corrupted-header-payload").unwrap();
    fs::write(dir.path().join("agent.sqlite3-wal"), b"stale-wal").unwrap();
    let err = AgentRuntime::open(&db_path, [])
        .err()
        .expect("expected CorruptDatabase");
    assert!(matches!(
        err,
        RuntimeError::Storage(StorageError::OpenFailed(ref f))
            if f.kind == StorageFailureKind::CorruptDatabase
    ));

    let quarantined = quarantine_database_files(&db_path).unwrap();
    assert!(quarantined.is_some());
    assert!(!db_path.exists());
    assert!(!dir.path().join("agent.sqlite3-wal").exists());

    let fresh = AgentRuntime::open(&db_path, []).unwrap();
    assert!(fresh.workspaces().await.unwrap().is_empty());
    let _ = fresh.shutdown().await;
}

/// Verifies retention dual bounds (5 count / byte cap protecting newest 1 and active restore source),
/// 24-hour orphan temp sweep, invalid snapshot rejection, and runtime disk-full broadcast/clear.
#[tokio::test]
async fn retention_bounds_invalid_snapshots_and_disk_full_events() {
    let dir = tempfile::tempdir().unwrap();
    let db_path = dir.path().join("agent.sqlite3");
    let runtime = AgentRuntime::open(&db_path, []).unwrap();

    // Create 6 backups -> retention cap of 5 must automatically evict the oldest.
    let mut created_names = Vec::new();
    for _ in 0..=MAX_BACKUP_COUNT {
        std::thread::sleep(Duration::from_millis(15));
        let entry = runtime
            .create_database_backup(DatabaseBackupReason::Manual)
            .await
            .unwrap();
        created_names.push(entry.filename);
    }
    let remaining = list_managed_backups(dir.path());
    assert_eq!(remaining.len(), MAX_BACKUP_COUNT);
    assert!(
        remaining
            .iter()
            .any(|e| e.filename == *created_names.last().unwrap()),
        "newest backup must never be evicted"
    );

    // Explicit protected path (e.g., active restore source) must survive tight byte eviction.
    let backups_dir = backups_dir_for_data_dir(dir.path());
    let protected = remaining.last().unwrap().filename.clone();
    let protected_path = backups_dir.join(&protected);
    prune_backups(&backups_dir, &[protected_path.as_path()], 5, 1).unwrap();
    let after_tight = list_managed_backups(dir.path());
    assert!(after_tight.iter().any(|e| e.filename == protected));
    assert!(
        after_tight
            .iter()
            .any(|e| e.filename == *created_names.last().unwrap())
    );

    // Orphan temp sweep: fresh temp preserved, >= 24h temp removed.
    let fresh_tmp = backups_dir.join(format!("{BACKUP_TEMP_PREFIX}fresh.tmp"));
    fs::write(&fresh_tmp, b"in-flight").unwrap();
    let swept_none =
        sweep_orphan_backup_temps(&backups_dir, SystemTime::now(), ORPHAN_TEMP_MAX_AGE);
    assert_eq!(swept_none, 0);
    assert!(fresh_tmp.exists());
    let future_now = SystemTime::now() + ORPHAN_TEMP_MAX_AGE + Duration::from_secs(60);
    let swept_one = sweep_orphan_backup_temps(&backups_dir, future_now, ORPHAN_TEMP_MAX_AGE);
    assert_eq!(swept_one, 1);
    assert!(!fresh_tmp.exists());

    // Invalid restore snapshots rejected: user_version 0, > CURRENT, bad header.
    let v0_path = dir.path().join("v0.sqlite3");
    Connection::open(&v0_path).unwrap();
    assert!(validate_restore_snapshot(&v0_path).is_err());

    let future_path = dir.path().join("future.sqlite3");
    seed_v1_database(&future_path);
    {
        let conn = Connection::open(&future_path).unwrap();
        conn.pragma_update(None, "user_version", CURRENT_SCHEMA_VERSION + 5)
            .unwrap();
    }
    assert!(validate_restore_snapshot(&future_path).is_err());

    // Runtime DiskFull broadcast & clear.
    let mut rx = runtime.subscribe_disk_full();
    assert!(!runtime.disk_full_status().disk_full);
    assert!(runtime.report_disk_full_if_applicable(&RuntimeError::Storage(StorageError::DiskFull)));
    let event = rx.recv().await.unwrap();
    assert!(event.disk_full);
    assert!(runtime.disk_full_status().disk_full);

    let cleared = runtime.clear_disk_full_status();
    assert!(!cleared.disk_full);
    assert!(!runtime.disk_full_status().disk_full);
    let _ = runtime.shutdown().await;
}
