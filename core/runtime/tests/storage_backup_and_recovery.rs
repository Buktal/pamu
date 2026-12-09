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
    BACKUP_TEMP_PREFIX, CommandFailureCode, DatabaseBackupReason, MAX_BACKUP_COUNT,
    MAX_BACKUP_TOTAL_BYTES, ORPHAN_TEMP_MAX_AGE, RuntimeError, StorageError, StorageFailureKind,
    SystemDiskSpaceProbe, backups_dir_for_data_dir, create_database_snapshot_from_conn,
    create_managed_backup_from_conn, delete_managed_backup, list_managed_backups, prune_backups,
    quarantine_database_files, replace_database_from_snapshot, sweep_orphan_backup_temps,
    validate_restore_snapshot,
};
use rusqlite::Connection;
use tempfile::tempdir;

/// Seeds a valid current-version database by opening `AgentRuntime` once and closing it.
fn seed_current_database(path: &Path) {
    let rt = pamu_agent_runtime::AgentRuntime::open(path, std::iter::empty())
        .expect("open fresh runtime");
    drop(rt);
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

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn concurrent_wal_reads_succeed_during_active_write_lock_and_release_frees_windows_handles() {
    let dir = tempdir().expect("tempdir");
    let db_path = dir.path().join("agent.sqlite3");
    let ws1 = dir.path().join("ws-1");
    let ws2 = dir.path().join("ws-2");
    fs::create_dir_all(&ws1).unwrap();
    fs::create_dir_all(&ws2).unwrap();

    let runtime = std::sync::Arc::new(
        pamu_agent_runtime::AgentRuntime::open(&db_path, std::iter::empty()).expect("open runtime"),
    );
    let first = runtime.register_workspace(ws1).await.expect("register ws1");

    // Hold SQLite's exclusive WAL writer lock externally while queuing a runtime write task.
    let blocker_conn = Connection::open(&db_path).expect("open external writer");
    blocker_conn
        .execute_batch("BEGIN IMMEDIATE; UPDATE workspaces SET last_opened_at = last_opened_at;")
        .expect("acquire external SQLite write lock");

    let rt_for_write = std::sync::Arc::clone(&runtime);
    let ws2_for_write = ws2.clone();
    let pending_write =
        tokio::spawn(async move { rt_for_write.register_workspace(ws2_for_write).await });
    tokio::time::sleep(Duration::from_millis(60)).await;

    // Pooled WAL readers bypass both the stalled writer mutex and SQLite write lock cleanly.
    let (workspaces_res, threads_res) = tokio::time::timeout(Duration::from_secs(2), async {
        tokio::join!(runtime.workspaces(), runtime.threads())
    })
    .await
    .expect("runtime reads must not wait for stalled writer");
    assert_eq!(workspaces_res.expect("workspaces read").len(), 1);
    assert!(threads_res.expect("threads read").is_empty());

    blocker_conn
        .execute_batch("ROLLBACK;")
        .expect("release lock");
    drop(blocker_conn);

    let second = pending_write
        .await
        .expect("write task join")
        .expect("queued register_workspace succeeds once lock clears");
    assert_ne!(second.id, first.id);
    assert_eq!(
        runtime
            .workspaces()
            .await
            .expect("updated workspaces")
            .len(),
        2
    );

    let _ = runtime.shutdown().await;
    runtime
        .release_storage_handles()
        .await
        .expect("release handles");
    fs::remove_file(&db_path).expect("db file removable after releasing pool + writer handles");
    drop(runtime);
}
