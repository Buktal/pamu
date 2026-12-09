//! Integration tests for data backup and recovery: SQLite binary snapshots, pre-migration automatic backups,
//! same-volume free-space prechecks, dual-bound retention (5 snapshots / 1 GiB + protected newest),
//! 24-hour orphan temp cleanup, 5-class startup failure classification, restore validation,
//! corrupt quarantine (`agent.sqlite3.corrupt-<ts>`), and `CommandFailureCode::DiskFull`.

use std::{
    fs,
    path::Path,
    time::{Duration, SystemTime},
};

use pamu_agent_runtime::{
    BACKUP_TEMP_PREFIX, CommandFailureCode, DatabaseBackupReason, DiskSpaceProbe, MAX_BACKUP_COUNT,
    MAX_BACKUP_TOTAL_BYTES, MIGRATION_FREE_SPACE_MARGIN_BYTES, ORPHAN_TEMP_MAX_AGE, RuntimeError,
    StorageError, StorageFailureKind, SystemDiskSpaceProbe, backups_dir_for_data_dir,
    create_database_snapshot_from_conn, create_managed_backup_from_conn, delete_managed_backup,
    list_managed_backups, prune_backups, quarantine_database_files, replace_database_from_snapshot,
    required_migration_free_bytes, sweep_orphan_backup_temps, validate_restore_snapshot,
};
use rusqlite::Connection;
use tempfile::tempdir;

/// Fixed disk-space probe returning a caller-controlled byte count for deterministic precheck tests.
struct FixedDiskSpaceProbe(Option<u64>);

impl DiskSpaceProbe for FixedDiskSpaceProbe {
    /// Returns the configured synthetic available disk bytes.
    fn available_bytes(&self, _path: &Path) -> Option<u64> {
        self.0
    }
}

/// Seeds a minimal valid v1 Pamu database so opening it exercises the pre-migration backup path.
fn seed_v1_database(path: &Path) {
    let conn = Connection::open(path).expect("open v1 db");
    conn.execute_batch(
        "CREATE TABLE threads (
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
         PRAGMA user_version = 1;",
    )
    .expect("seed v1 schema");
}

/// Seeds a valid current-version database by opening `AgentRuntime` once and closing it.
fn seed_current_database(path: &Path) {
    let rt = pamu_agent_runtime::AgentRuntime::open(path, std::iter::empty())
        .expect("open fresh runtime");
    drop(rt);
}

#[test]
fn pre_migration_creates_verified_backup_before_upgrading_old_database() {
    let dir = tempdir().expect("tempdir");
    let db_path = dir.path().join("agent.sqlite3");
    seed_v1_database(&db_path);

    let rt = pamu_agent_runtime::AgentRuntime::open(&db_path, std::iter::empty())
        .expect("upgrade v1 database");
    drop(rt);

    let backups = list_managed_backups(dir.path());
    assert_eq!(backups.len(), 1);
    assert_eq!(backups[0].reason, DatabaseBackupReason::PreMigration);
    assert_eq!(backups[0].schema_version, Some(1));
    assert!(backups[0].filename.starts_with("pre-migration-v1-to-v"));

    let backup_path = backups_dir_for_data_dir(dir.path()).join(&backups[0].filename);
    let validated = validate_restore_snapshot(&backup_path).expect("pre-migration backup valid");
    assert_eq!(validated.schema_version, 1);
}

#[test]
fn disk_full_precheck_blocks_migration_without_modifying_original_database() {
    let dir = tempdir().expect("tempdir");
    let db_path = dir.path().join("agent.sqlite3");
    seed_v1_database(&db_path);
    let original_bytes = fs::read(&db_path).expect("read original v1 db");

    let required = required_migration_free_bytes(&db_path);
    assert!(required >= MIGRATION_FREE_SPACE_MARGIN_BYTES);
    let low_probe = FixedDiskSpaceProbe(Some(required.saturating_sub(1)));

    let err =
        pamu_agent_runtime::AgentRuntime::open_with_probe(&db_path, std::iter::empty(), &low_probe)
            .err()
            .expect("low disk space must block migration");
    assert_eq!(err.code(), CommandFailureCode::DiskFull);
    match err {
        RuntimeError::Storage(StorageError::OpenFailed(failure)) => {
            assert_eq!(failure.kind, StorageFailureKind::DiskFull);
            assert_eq!(failure.required_bytes, Some(required));
            assert_eq!(failure.available_bytes, Some(required.saturating_sub(1)));
            assert!(failure.pre_migration_backup.is_none());
        }
        other => panic!("expected OpenFailed(DiskFull), got {other:?}"),
    }

    // Original database MUST remain byte-for-byte untouched.
    assert_eq!(fs::read(&db_path).expect("re-read db"), original_bytes);
    assert!(list_managed_backups(dir.path()).is_empty());
}

#[test]
fn startup_classifies_higher_version_corrupt_and_locked_databases() {
    let dir = tempdir().expect("tempdir");

    // 1. HigherSchemaVersion
    let higher_path = dir.path().join("higher.sqlite3");
    {
        let conn = Connection::open(&higher_path).expect("open higher db");
        conn.pragma_update(None, "user_version", 999)
            .expect("set future version");
    }
    let err = pamu_agent_runtime::AgentRuntime::open(&higher_path, std::iter::empty())
        .err()
        .expect("future version rejected");
    assert_eq!(err.code(), CommandFailureCode::UnsupportedDataVersion);
    match err {
        RuntimeError::Storage(StorageError::OpenFailed(failure)) => {
            assert_eq!(failure.kind, StorageFailureKind::HigherSchemaVersion);
            assert_eq!(failure.found_version, Some(999));
        }
        other => panic!("expected HigherSchemaVersion, got {other:?}"),
    }

    // 2. CorruptDatabase (garbage bytes)
    let corrupt_path = dir.path().join("corrupt.sqlite3");
    fs::write(&corrupt_path, b"not-a-valid-sqlite-database-at-all").expect("write garbage");
    let err = pamu_agent_runtime::AgentRuntime::open(&corrupt_path, std::iter::empty())
        .err()
        .expect("corrupt db rejected");
    assert_eq!(err.code(), CommandFailureCode::CorruptDatabase);
    match err {
        RuntimeError::Storage(StorageError::OpenFailed(failure)) => {
            assert_eq!(failure.kind, StorageFailureKind::CorruptDatabase);
        }
        other => panic!("expected CorruptDatabase, got {other:?}"),
    }

    // 3. DatabaseLocked (second open while first runtime holds lock)
    let locked_path = dir.path().join("locked.sqlite3");
    let _holder = pamu_agent_runtime::AgentRuntime::open(&locked_path, std::iter::empty())
        .expect("first holder opens");
    let err = pamu_agent_runtime::AgentRuntime::open(&locked_path, std::iter::empty())
        .err()
        .expect("second open must fail with DatabaseLocked");
    assert_eq!(err.code(), CommandFailureCode::DatabaseInUse);
    match err {
        RuntimeError::Storage(StorageError::OpenFailed(failure)) => {
            assert_eq!(failure.kind, StorageFailureKind::DatabaseLocked);
        }
        other => panic!("expected DatabaseLocked, got {other:?}"),
    }
}

#[test]
fn retention_enforces_count_and_size_caps_while_protecting_newest_and_restore_source() {
    let dir = tempdir().expect("tempdir");
    let db_path = dir.path().join("agent.sqlite3");
    seed_current_database(&db_path);
    let conn = Connection::open(&db_path).expect("open db");

    // Create MAX_BACKUP_COUNT + 2 snapshots and confirm cap settles to MAX_BACKUP_COUNT (5).
    for _ in 0..(MAX_BACKUP_COUNT + 2) {
        create_managed_backup_from_conn(
            &conn,
            dir.path(),
            DatabaseBackupReason::Manual,
            Some(9),
            None,
            &[],
        )
        .expect("create manual backup");
        std::thread::sleep(Duration::from_millis(5));
    }
    let backups = list_managed_backups(dir.path());
    assert_eq!(backups.len(), MAX_BACKUP_COUNT);

    // Protect the oldest remaining backup and prune with a tiny 1-byte total size budget:
    // both the newest backup AND the protected backup MUST survive!
    let backups_dir = backups_dir_for_data_dir(dir.path());
    let oldest_path = backups_dir.join(&backups.last().unwrap().filename);
    let newest_path = backups_dir.join(&backups[0].filename);
    prune_backups(&backups_dir, &[oldest_path.as_path()], MAX_BACKUP_COUNT, 1)
        .expect("prune with tiny size cap");
    assert!(newest_path.is_file(), "newest backup must never be evicted");
    assert!(
        oldest_path.is_file(),
        "protected restore source must never be evicted"
    );
    assert_eq!(list_managed_backups(dir.path()).len(), 2);

    // Verify orphan temp sweep removes stale `.pamu-backup-*.tmp` and spares fresh ones.
    let orphan = backups_dir.join(format!("{BACKUP_TEMP_PREFIX}stale.tmp"));
    fs::write(&orphan, b"partial").expect("write stale temp");
    let future_now = SystemTime::now() + ORPHAN_TEMP_MAX_AGE + Duration::from_secs(60);
    let swept = sweep_orphan_backup_temps(&backups_dir, future_now, ORPHAN_TEMP_MAX_AGE);
    assert_eq!(swept, 1);
    assert!(!orphan.exists());

    // Delete backup by bare filename works and rejects traversal.
    assert!(delete_managed_backup(dir.path(), "../agent.sqlite3").is_err());
    let target_name = backups[0].filename.clone();
    assert!(delete_managed_backup(dir.path(), &target_name).is_ok());
    assert_eq!(MAX_BACKUP_TOTAL_BYTES, 1024 * 1024 * 1024);
}

#[test]
fn restore_validation_and_cold_replacement_quarantine_original_and_preserve_settings_and_secrets() {
    let dir = tempdir().expect("tempdir");
    let db_path = dir.path().join("agent.sqlite3");
    let settings_path = dir.path().join("settings.json");
    let secrets_dir = dir.path().join("secrets");
    fs::write(&settings_path, r#"{"version":1}"#).expect("write settings");
    fs::create_dir_all(&secrets_dir).expect("create secrets dir");
    fs::write(secrets_dir.join("key.txt"), "secret-value").expect("write secret");

    seed_current_database(&db_path);
    let snapshot_path = dir.path().join("exported.sqlite3");
    {
        let conn = Connection::open(&db_path).expect("open live db");
        create_database_snapshot_from_conn(&conn, &snapshot_path).expect("export snapshot");
    }

    // Reject version 0 DB, future version DB, and missing core tables.
    let v0_path = dir.path().join("v0.sqlite3");
    Connection::open(&v0_path).expect("open v0");
    assert!(matches!(
        validate_restore_snapshot(&v0_path),
        Err(StorageError::InvalidBackup(_))
    ));

    let future_path = dir.path().join("future.sqlite3");
    {
        let conn = Connection::open(&future_path).expect("open future");
        conn.pragma_update(None, "user_version", 999).unwrap();
    }
    assert!(matches!(
        validate_restore_snapshot(&future_path),
        Err(StorageError::UnsupportedDatabaseVersion)
    ));

    let missing_tables = dir.path().join("missing-tables.sqlite3");
    {
        let conn = Connection::open(&missing_tables).expect("open missing tables");
        conn.execute_batch("CREATE TABLE unrelated (id INT); PRAGMA user_version = 1;")
            .unwrap();
    }
    assert!(matches!(
        validate_restore_snapshot(&missing_tables),
        Err(StorageError::InvalidBackup(_))
    ));

    // Corrupt live DB + sidecars and test quarantine preserves settings & secrets.
    let wal_path = dir.path().join("agent.sqlite3-wal");
    let shm_path = dir.path().join("agent.sqlite3-shm");
    fs::write(&wal_path, b"wal-bytes").expect("write wal");
    fs::write(&shm_path, b"shm-bytes").expect("write shm");
    let quarantined = quarantine_database_files(&db_path)
        .expect("quarantine")
        .expect("quarantined path");
    assert!(!db_path.exists());
    assert!(!wal_path.exists());
    assert!(!shm_path.exists());
    assert!(quarantined.is_file());
    assert!(Path::new(&format!("{}-wal", quarantined.display())).is_file());
    assert!(Path::new(&format!("{}-shm", quarantined.display())).is_file());
    assert_eq!(
        fs::read_to_string(&settings_path).unwrap(),
        r#"{"version":1}"#
    );
    assert_eq!(
        fs::read_to_string(secrets_dir.join("key.txt")).unwrap(),
        "secret-value"
    );

    // Cold replace from exported snapshot works and reopens cleanly.
    seed_current_database(&db_path);
    let outcome = replace_database_from_snapshot(&db_path, &snapshot_path, &SystemDiskSpaceProbe)
        .expect("cold replace from snapshot");
    assert!(outcome.pre_restore_backup.is_some());
    assert!(outcome.quarantined_original.is_some());
    let reopened = pamu_agent_runtime::AgentRuntime::open(&db_path, std::iter::empty())
        .expect("reopen restored db");
    drop(reopened);
}

#[test]
fn runtime_disk_full_status_broadcasts_and_clears_cleanly() {
    let dir = tempdir().expect("tempdir");
    let db_path = dir.path().join("agent.sqlite3");
    let rt =
        pamu_agent_runtime::AgentRuntime::open(&db_path, std::iter::empty()).expect("open runtime");
    let mut rx = rt.subscribe_disk_full();
    assert!(!rt.disk_full_status().disk_full);

    let err = RuntimeError::Storage(StorageError::DiskFull);
    assert_eq!(err.code(), CommandFailureCode::DiskFull);
    assert!(rt.report_disk_full_if_applicable(&err));
    assert!(rt.disk_full_status().disk_full);
    let event = rx.try_recv().expect("disk full event broadcast");
    assert!(event.disk_full);

    let cleared = rt.clear_disk_full_status();
    assert!(!cleared.disk_full);
    assert!(!rt.disk_full_status().disk_full);
}
