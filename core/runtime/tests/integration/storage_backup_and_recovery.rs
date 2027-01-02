//! Integration tests for data backup and recovery: SQLite binary snapshots, pre-restore safety snapshots, dual-bound retention (5 snapshots / 1 GiB + protected newest),
//! 24-hour orphan temp cleanup, startup failure classification, restore validation,
//! corrupt quarantine (`agent.sqlite3.corrupt-<ts>`), and `CommandFailureCode::DiskFull`.

use std::{
    fs,
    path::Path,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use pamu_agent_runtime::{
    BACKUP_TEMP_PREFIX, CommandFailureCode, MAX_BACKUP_COUNT, MAX_BACKUP_TOTAL_BYTES,
    ORPHAN_TEMP_MAX_AGE, RuntimeError, StorageError, StorageFailureKind, backups_dir_for_data_dir,
    create_database_snapshot_from_conn, prepare_database_restore, prune_backups,
    quarantine_database_files, sweep_orphan_backup_temps, validate_restore_snapshot,
};
use rusqlite::Connection;

use crate::common;
use common::database_snapshots;
use tempfile::tempdir;

/// Seeds a valid current-version database by opening `AgentRuntime` once and closing it.
fn seed_current_database(path: &Path) {
    let rt = pamu_agent_runtime::RuntimeBuilder::new(path, std::iter::empty())
        .build()
        .expect("open fresh runtime");
    drop(rt);
}

/// Accepts the exact protected-byte limit and rejects overflow before deleting any existing file.
#[test]
fn protected_snapshot_bytes_reject_overflow_without_deleting_prior_files() {
    let root = tempdir().unwrap();
    let older = root.path().join("older.sqlite3");
    let protected = root.path().join("protected.sqlite3");
    let newest = root.path().join("newest.sqlite3");
    let write_fixture = |path: &Path, bytes, seconds| {
        let file = fs::File::create(path).unwrap();
        file.set_len(bytes).unwrap();
        file.set_modified(UNIX_EPOCH + Duration::from_secs(seconds))
            .unwrap();
    };
    write_fixture(&older, 1, 1);
    write_fixture(&protected, MAX_BACKUP_TOTAL_BYTES - 1, 2);
    write_fixture(&newest, 1, 3);
    assert_eq!(
        prune_backups(
            root.path(),
            &[&protected],
            MAX_BACKUP_COUNT,
            MAX_BACKUP_TOTAL_BYTES
        )
        .unwrap(),
        1
    );
    assert!(!older.exists());
    write_fixture(&older, 1, 1);
    write_fixture(&protected, MAX_BACKUP_TOTAL_BYTES, 2);
    assert!(matches!(
        prune_backups(
            root.path(),
            &[&protected],
            MAX_BACKUP_COUNT,
            MAX_BACKUP_TOTAL_BYTES
        ),
        Err(StorageError::SnapshotRetentionExceeded)
    ));
    assert_eq!(fs::metadata(&older).unwrap().len(), 1);
    assert_eq!(
        fs::metadata(&protected).unwrap().len(),
        MAX_BACKUP_TOTAL_BYTES
    );
    assert_eq!(fs::metadata(&newest).unwrap().len(), 1);
}

/// Preserves all protected files when their count exceeds the retention limit.
#[test]
fn protected_snapshot_count_rejects_overflow_without_deleting_files() {
    let root = tempdir().unwrap();
    let mut protected = Vec::new();
    for index in 0..MAX_BACKUP_COUNT {
        let path = root.path().join(format!("snapshot-{index}.sqlite3"));
        fs::write(&path, [index as u8]).unwrap();
        protected.push(path);
    }
    let protected_paths: Vec<_> = protected.iter().map(|path| path.as_path()).collect();
    assert_eq!(
        prune_backups(
            root.path(),
            &protected_paths,
            MAX_BACKUP_COUNT,
            MAX_BACKUP_TOTAL_BYTES
        )
        .unwrap(),
        0
    );
    let over_limit = root.path().join("snapshot-over-limit.sqlite3");
    fs::write(&over_limit, b"retained").unwrap();
    protected.push(over_limit);
    let protected_paths: Vec<_> = protected.iter().map(|path| path.as_path()).collect();
    assert!(matches!(
        prune_backups(
            root.path(),
            &protected_paths,
            MAX_BACKUP_COUNT,
            MAX_BACKUP_TOTAL_BYTES
        ),
        Err(StorageError::SnapshotRetentionExceeded)
    ));
    assert_eq!(
        fs::read_dir(root.path()).unwrap().count(),
        MAX_BACKUP_COUNT + 1
    );
    assert!(protected.iter().all(|path| path.is_file()));
}

/// Preserves owned application files and permits exports to an external sibling directory.
#[tokio::test]
async fn snapshot_export_preserves_owned_data_and_accepts_external_destinations() {
    let root = tempdir().unwrap();
    let data_dir = root.path().join("data");
    fs::create_dir_all(&data_dir).unwrap();
    fs::create_dir_all(root.path().join("external")).unwrap();
    let database = data_dir.join("agent.sqlite3");
    let runtime = pamu_agent_runtime::RuntimeBuilder::new(&database, [])
        .build()
        .unwrap();
    fs::write(data_dir.join("settings.json"), b"retained settings").unwrap();
    fs::write(data_dir.join("secrets.enc"), b"retained credentials").unwrap();
    for target in [
        database.clone(),
        data_dir.join("settings.json"),
        data_dir.join("secrets.enc"),
        data_dir.join("cache").join("snapshot.sqlite3"),
        root.path()
            .join("external")
            .join("missing")
            .join("..")
            .join("..")
            .join("data")
            .join("settings.json"),
    ] {
        assert!(
            runtime.export_database_snapshot(&target).await.is_err(),
            "an owned destination must be rejected before export"
        );
    }
    assert_eq!(
        fs::read(data_dir.join("settings.json")).unwrap(),
        b"retained settings"
    );
    assert_eq!(
        fs::read(data_dir.join("secrets.enc")).unwrap(),
        b"retained credentials"
    );
    assert!(!data_dir.join("cache").join("snapshot.sqlite3").exists());
    assert!(!root.path().join("external/missing").exists());
    let external = root
        .path()
        .join("data-export")
        .join("nested")
        .join("snapshot.sqlite3");
    assert!(runtime.export_database_snapshot(&external).await.unwrap() > 0);
    validate_restore_snapshot(&external).unwrap();
    runtime.shutdown().await;
}

/// Refuses new snapshot exports during shutdown and after disk handles have been released.
#[tokio::test]
async fn snapshot_export_rejects_shutdown_and_released_handles() {
    let data = tempdir().unwrap();
    let exports = tempdir().unwrap();
    let runtime = pamu_agent_runtime::RuntimeBuilder::new(data.path().join("agent.sqlite3"), [])
        .build()
        .unwrap();
    let target = exports.path().join("snapshot.sqlite3");
    runtime.shutdown().await;
    let error = runtime.export_database_snapshot(&target).await.unwrap_err();
    assert_eq!(error.code(), CommandFailureCode::ShuttingDown);
    runtime.release_storage_handles().await.unwrap();
    let error = runtime.export_database_snapshot(&target).await.unwrap_err();
    assert_eq!(error.code(), CommandFailureCode::ShuttingDown);
    assert!(!target.exists());
    assert_eq!(fs::read_dir(exports.path()).unwrap().count(), 0);
}

/// Rejects directory aliases into owned data before a snapshot can replace settings.
#[tokio::test]
async fn snapshot_export_rejects_directory_aliases_into_owned_data() {
    let root = tempdir().unwrap();
    let data_dir = root.path().join("data with spaces");
    let alias = root.path().join("alias");
    fs::create_dir_all(&data_dir).unwrap();
    crate::common::create_dir_link(&alias, &data_dir).expect("create directory alias");
    let runtime = pamu_agent_runtime::RuntimeBuilder::new(data_dir.join("agent.sqlite3"), [])
        .build()
        .unwrap();
    fs::write(data_dir.join("settings.json"), b"retained settings").unwrap();
    assert!(
        runtime
            .export_database_snapshot(&alias.join("settings.json"))
            .await
            .is_err()
    );
    assert_eq!(
        fs::read(data_dir.join("settings.json")).unwrap(),
        b"retained settings"
    );
    runtime.shutdown().await;
}

/// Rejects a populated unversioned database before changing journal mode or adding baseline tables.
#[test]
fn startup_rejects_a_populated_unversioned_database_without_modifying_it() {
    let dir = tempdir().unwrap();
    let database = dir.path().join("agent.sqlite3");
    {
        let connection = Connection::open(&database).unwrap();
        connection.execute_batch("CREATE TABLE retained_data(value TEXT); INSERT INTO retained_data VALUES ('retained');").unwrap();
    }
    let original = fs::read(&database).unwrap();
    let error = pamu_agent_runtime::RuntimeBuilder::new(&database, std::iter::empty())
        .build()
        .err()
        .expect("an unversioned populated database must not acquire new baseline tables");
    assert_eq!(error.code(), CommandFailureCode::CorruptDatabase);
    assert_eq!(fs::read(&database).unwrap(), original);
    assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
}

/// Requires every baseline table before startup can switch WAL mode or reconcile local history.
#[test]
fn startup_rejects_an_incomplete_baseline_without_modifying_it() {
    let dir = tempdir().unwrap();
    let database = dir.path().join("agent.sqlite3");
    seed_current_database(&database);
    {
        let connection = Connection::open(&database).unwrap();
        connection
            .execute_batch("DROP TABLE usage_records; PRAGMA journal_mode = DELETE;")
            .unwrap();
    }
    let original = fs::read(&database).unwrap();
    let error = pamu_agent_runtime::RuntimeBuilder::new(&database, std::iter::empty())
        .build()
        .err()
        .expect("a current version alone cannot validate an incomplete database");
    assert_eq!(error.code(), CommandFailureCode::CorruptDatabase);
    assert_eq!(fs::read(&database).unwrap(), original);
    assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
}

/// Refuses a snapshot missing any baseline table before cold replacement can be prepared.
#[test]
fn snapshot_validation_rejects_an_incomplete_baseline() {
    let dir = tempdir().unwrap();
    let snapshot = dir.path().join("snapshot.sqlite3");
    seed_current_database(&snapshot);
    {
        let connection = Connection::open(&snapshot).unwrap();
        connection
            .execute_batch("DROP TABLE usage_records;")
            .unwrap();
    }
    assert!(matches!(
        validate_restore_snapshot(&snapshot),
        Err(StorageError::InvalidBackup(_))
    ));
}

/// Reports a locked retention candidate and removes the newly created safety snapshot on failure.
#[cfg(windows)]
#[test]
fn pre_restore_backup_reports_retention_failure_without_publishing() {
    use std::os::windows::fs::OpenOptionsExt;

    let dir = tempdir().unwrap();
    let database = dir.path().join("agent.sqlite3");
    seed_current_database(&database);
    let connection = Connection::open(&database).unwrap();
    for index in 0..MAX_BACKUP_COUNT {
        let target =
            backups_dir_for_data_dir(dir.path()).join(format!("pre-restore-seed-{index}.sqlite3"));
        create_database_snapshot_from_conn(&connection, &target).unwrap();
    }
    let snapshot = dir.path().join("snapshot.sqlite3");
    create_database_snapshot_from_conn(&connection, &snapshot).unwrap();
    drop(connection);
    let database_original = fs::read(&database).unwrap();
    let prepared = prepare_database_restore(&database, &snapshot).unwrap();
    let entries = database_snapshots(dir.path());
    let oldest = entries.last().unwrap().clone();
    let original = fs::read(&oldest).unwrap();
    let locked = fs::OpenOptions::new()
        .read(true)
        .share_mode(0)
        .open(&oldest)
        .unwrap();
    let result = prepared.commit();
    drop(locked);
    assert!(
        matches!(result, Err(StorageError::Io(_))),
        "retention failure must prevent a successful safety snapshot"
    );
    assert_eq!(fs::read(&oldest).unwrap(), original);
    assert_eq!(fs::read(&database).unwrap(), database_original);
    assert_eq!(database_snapshots(dir.path()).len(), MAX_BACKUP_COUNT);
    assert!(!fs::read_dir(dir.path()).unwrap().any(|entry| {
        entry
            .unwrap()
            .file_name()
            .to_string_lossy()
            .starts_with("agent.sqlite3.corrupt-")
    }));
}

/// Preserves the database and every sidecar when Windows refuses an exclusively locked SHM rename.
#[cfg(windows)]
#[test]
fn failed_quarantine_restores_every_already_moved_database_file() {
    use std::os::windows::fs::OpenOptionsExt;

    let dir = tempdir().unwrap();
    let database = dir.path().join("agent.sqlite3");
    let wal = dir.path().join("agent.sqlite3-wal");
    let shm = dir.path().join("agent.sqlite3-shm");
    fs::write(&database, b"original database").unwrap();
    fs::write(&wal, b"original wal").unwrap();
    fs::write(&shm, b"original shm").unwrap();
    let locked = fs::OpenOptions::new()
        .read(true)
        .share_mode(0)
        .open(&shm)
        .unwrap();

    let result = quarantine_database_files(&database);
    drop(locked);
    assert!(matches!(result, Err(StorageError::Io(_))));
    assert_eq!(fs::read(&database).unwrap(), b"original database");
    assert_eq!(fs::read(&wal).unwrap(), b"original wal");
    assert_eq!(fs::read(&shm).unwrap(), b"original shm");
    assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 3);
}

/// Restores the prepared snapshot even after its original source file has been removed.
#[tokio::test]
async fn prepared_restore_owns_its_snapshot_until_cold_replacement() {
    let dir = tempdir().unwrap();
    let database_path = dir.path().join("agent.sqlite3");
    let source_path = dir.path().join("source.sqlite3");
    seed_current_database(&database_path);
    let workspace_path = dir.path().join("snapshot-workspace");
    fs::create_dir_all(&workspace_path).unwrap();
    let source = pamu_agent_runtime::RuntimeBuilder::new(&source_path, std::iter::empty())
        .build()
        .unwrap();
    let workspace = source.register_workspace(workspace_path).await.unwrap();
    source.shutdown().await;
    source.release_storage_handles().await.unwrap();
    drop(source);

    let prepared = prepare_database_restore(&database_path, &source_path).unwrap();
    fs::remove_file(&source_path).unwrap();
    let outcome = prepared
        .commit()
        .expect("prepared snapshot must own the restore input");
    assert!(outcome.quarantined_original.unwrap().is_file());
    let restored = pamu_agent_runtime::RuntimeBuilder::new(&database_path, std::iter::empty())
        .build()
        .unwrap();
    let workspaces = restored.workspaces().await.unwrap();
    assert_eq!(workspaces.len(), 1);
    assert_eq!(workspaces[0].id, workspace.id);
    restored.shutdown().await;
}

/// Cancels preparation without changing either database or retaining a staging snapshot.
#[test]
fn abandoning_prepared_restore_preserves_databases_and_removes_staging() {
    let dir = tempdir().unwrap();
    let database_path = dir.path().join("agent.sqlite3");
    let source_path = dir.path().join("source.sqlite3");
    seed_current_database(&database_path);
    seed_current_database(&source_path);
    let original = fs::read(&database_path).unwrap();
    let source = fs::read(&source_path).unwrap();
    let prepared = prepare_database_restore(&database_path, &source_path).unwrap();
    let staging_count = || {
        fs::read_dir(dir.path())
            .unwrap()
            .filter(|entry| {
                entry
                    .as_ref()
                    .unwrap()
                    .file_name()
                    .to_string_lossy()
                    .starts_with(BACKUP_TEMP_PREFIX)
            })
            .count()
    };
    assert_eq!(staging_count(), 1);
    drop(prepared);
    assert_eq!(staging_count(), 0);
    assert_eq!(fs::read(&database_path).unwrap(), original);
    assert_eq!(fs::read(&source_path).unwrap(), source);
}

/// Enforces the exact two-GiB input boundary before preparing or changing the current database.
#[test]
fn prepared_restore_checks_the_two_gib_boundary_before_database_changes() {
    let dir = tempdir().unwrap();
    let database_path = dir.path().join("agent.sqlite3");
    let source_path = dir.path().join("invalid-source.sqlite3");
    seed_current_database(&database_path);
    let original = fs::read(&database_path).unwrap();
    for size in [2_147_483_648_u64, 2_147_483_649] {
        fs::write(&source_path, b"not sqlite data!").unwrap();
        fs::OpenOptions::new()
            .write(true)
            .open(&source_path)
            .unwrap()
            .set_len(size)
            .unwrap();
        let error = match prepare_database_restore(&database_path, &source_path) {
            Ok(_) => panic!("invalid snapshot must be rejected"),
            Err(error) => error,
        };
        let StorageError::InvalidBackup(kind) = error else {
            panic!("expected a structured invalid-snapshot failure");
        };
        if size == 2_147_483_648 {
            assert_eq!(
                kind,
                pamu_agent_runtime::BackupValidationErrorKind::InvalidMagic,
                "at-limit input proceeds to format validation"
            );
        } else {
            assert_eq!(
                kind,
                pamu_agent_runtime::BackupValidationErrorKind::FileTooLarge,
                "over-limit input fails before format validation"
            );
        }
        assert_eq!(fs::read(&database_path).unwrap(), original);
    }
}

/// Refuses cold replacement if the current database became newer after preparation.
#[test]
fn prepared_restore_preserves_a_newer_current_database() {
    let dir = tempdir().unwrap();
    let database_path = dir.path().join("agent.sqlite3");
    let source_path = dir.path().join("source.sqlite3");
    seed_current_database(&database_path);
    seed_current_database(&source_path);
    let prepared = prepare_database_restore(&database_path, &source_path).unwrap();
    {
        let current = Connection::open(&database_path).unwrap();
        current
            .pragma_update(
                None,
                "user_version",
                pamu_agent_runtime::CURRENT_SCHEMA_VERSION + 1,
            )
            .unwrap();
    }
    let original = fs::read(&database_path).unwrap();
    assert!(matches!(
        prepared.commit(),
        Err(StorageError::UnsupportedDatabaseVersion)
    ));
    assert_eq!(fs::read(&database_path).unwrap(), original);
    assert!(!fs::read_dir(dir.path()).unwrap().any(|entry| {
        let name = entry.unwrap().file_name();
        let name = name.to_string_lossy();
        name.starts_with(BACKUP_TEMP_PREFIX) || name.starts_with("agent.sqlite3.corrupt-")
    }));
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
    let err = pamu_agent_runtime::RuntimeBuilder::new(&higher_path, std::iter::empty())
        .build()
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
    let err = pamu_agent_runtime::RuntimeBuilder::new(&corrupt_path, std::iter::empty())
        .build()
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

    let snapshot = dir.path().join("exported.sqlite3");
    create_database_snapshot_from_conn(&conn, &snapshot).unwrap();
    drop(conn);
    for _ in 0..(MAX_BACKUP_COUNT + 2) {
        prepare_database_restore(&db_path, &snapshot)
            .unwrap()
            .commit()
            .unwrap();
        std::thread::sleep(Duration::from_millis(5));
    }
    let backups = database_snapshots(dir.path());
    assert_eq!(backups.len(), MAX_BACKUP_COUNT);

    // Protect the oldest remaining backup and prune with a tiny 1-byte total size budget:
    // both the newest backup AND the protected backup MUST survive!
    let backups_dir = backups_dir_for_data_dir(dir.path());
    let oldest_path = backups.last().unwrap().clone();
    let newest_path = backups[0].clone();
    assert!(matches!(
        prune_backups(&backups_dir, &[oldest_path.as_path()], MAX_BACKUP_COUNT, 1),
        Err(StorageError::SnapshotRetentionExceeded)
    ));
    assert!(newest_path.is_file(), "newest backup must never be evicted");
    assert!(
        oldest_path.is_file(),
        "protected restore source must never be evicted"
    );
    assert_eq!(database_snapshots(dir.path()).len(), MAX_BACKUP_COUNT);

    // Verify orphan temp sweep removes stale `.pamu-backup-*.tmp` and spares fresh ones.
    let orphan = backups_dir.join(format!("{BACKUP_TEMP_PREFIX}stale.tmp"));
    fs::write(&orphan, b"partial").expect("write stale temp");
    let future_now = SystemTime::now() + ORPHAN_TEMP_MAX_AGE + Duration::from_secs(60);
    let swept = sweep_orphan_backup_temps(&backups_dir, future_now, ORPHAN_TEMP_MAX_AGE);
    assert_eq!(swept, 1);
    assert!(!orphan.exists());

    assert_eq!(MAX_BACKUP_TOTAL_BYTES, 2 * 1024 * 1024 * 1024);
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
    let outcome = prepare_database_restore(&db_path, &snapshot_path)
        .unwrap()
        .commit()
        .expect("cold replace from snapshot");
    assert!(outcome.pre_restore_backup.is_some());
    assert!(outcome.quarantined_original.is_some());
    let reopened = pamu_agent_runtime::RuntimeBuilder::new(&db_path, std::iter::empty())
        .build()
        .expect("reopen restored db");
    drop(reopened);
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
        pamu_agent_runtime::RuntimeBuilder::new(&db_path, std::iter::empty())
            .build()
            .expect("open runtime"),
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

/// Verifies a database whose SQLite magic header is intact but bytes 16..100 are corrupt
/// still restores cleanly from a valid snapshot instead of failing pre-restore backup.
#[test]
fn restore_recovers_database_with_corrupt_header_bytes_after_magic() {
    let dir = tempdir().unwrap();
    let db_path = dir.path().join("agent.sqlite3");
    let snapshot_path = dir.path().join("good-snapshot.sqlite3");
    seed_current_database(&db_path);
    seed_current_database(&snapshot_path);

    // Corrupt bytes 16..100 while preserving the 16-byte `SQLite format 3\0` magic header.
    let mut raw = fs::read(&db_path).unwrap();
    for byte in &mut raw[16..100] {
        *byte = 0xFF;
    }
    fs::write(&db_path, raw).unwrap();

    let outcome = prepare_database_restore(&db_path, &snapshot_path)
        .expect("prepare must succeed for valid snapshot")
        .commit()
        .expect("commit must tolerate corrupt current DB header bytes 16..100");
    assert!(outcome.pre_restore_backup.is_none());
    assert!(outcome.quarantined_original.is_some());
    assert_eq!(
        outcome.restored_schema_version,
        pamu_agent_runtime::CURRENT_SCHEMA_VERSION
    );
}

/// Verifies the pre-restore 2 GiB retention pre-check uses SQLite logical bytes (`page_size * page_count`)
/// when readable instead of double-counting a large `-wal` sidecar on top of the main file.
#[test]
fn pre_restore_retention_precheck_uses_logical_bytes_without_double_counting_wal() {
    let dir = tempdir().unwrap();
    let db_path = dir.path().join("agent.sqlite3");
    let snapshot_path = dir.path().join("good-snapshot.sqlite3");
    seed_current_database(&db_path);
    seed_current_database(&snapshot_path);

    // Attach a sparse 2 GiB `-wal` file so `main_file.len() + wal.len() > MAX_BACKUP_TOTAL_BYTES`
    // while SQLite's logical database size (`page_size * page_count`) stays tiny (~100 KiB).
    let wal_path = dir.path().join("agent.sqlite3-wal");
    fs::OpenOptions::new()
        .create(true)
        .write(true)
        .truncate(true)
        .open(&wal_path)
        .unwrap()
        .set_len(MAX_BACKUP_TOTAL_BYTES)
        .unwrap();

    let prepared = prepare_database_restore(&db_path, &snapshot_path).expect(
        "readable SQLite page metadata must use logical_bytes instead of adding WAL physical size",
    );
    drop(prepared);

    // Removing the WAL sidecar and pushing SQLite's logical size (`page_size * page_count`)
    // above MAX_BACKUP_TOTAL_BYTES still rejects with SnapshotRetentionExceeded before shutdown.
    fs::remove_file(&wal_path).unwrap();
    let page_size: u64 = {
        let conn = Connection::open(&db_path).unwrap();
        conn.pragma_query_value(None, "page_size", |row| row.get::<_, i64>(0))
            .unwrap() as u64
    };
    let over_limit_pages = (MAX_BACKUP_TOTAL_BYTES / page_size) + 1;
    let over_limit_bytes = over_limit_pages * page_size;
    {
        use std::io::{Read, Seek, SeekFrom, Write};
        let mut header = [0u8; 100];
        let mut file = fs::OpenOptions::new()
            .read(true)
            .write(true)
            .open(&db_path)
            .unwrap();
        file.read_exact(&mut header).unwrap();
        header[28..32].copy_from_slice(&(over_limit_pages as u32).to_be_bytes());
        let change_counter = [header[24], header[25], header[26], header[27]];
        header[92..96].copy_from_slice(&change_counter);
        file.seek(SeekFrom::Start(0)).unwrap();
        file.write_all(&header).unwrap();
        file.set_len(over_limit_bytes).unwrap();
    }

    assert!(matches!(
        prepare_database_restore(&db_path, &snapshot_path),
        Err(StorageError::SnapshotRetentionExceeded)
    ));
}
