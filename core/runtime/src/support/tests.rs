//! Unit tests for foundational debounced watcher identity caching, read-only file removal, and UTC timestamp utilities.

use std::{fs, io};

use super::{
    WindowsFileSymlinkUnlinkMode, clear_readonly_if_needed, remove_file_clearing_readonly,
    time::{format_utc_compact_timestamp, format_utc_iso8601_timestamp},
    unlink_symlink_or_junction,
};

/// Verifies native identities retain recent entries and clear removed subtrees.
#[test]
fn native_identity_cache_evicts_least_recent_entries_at_its_limit() {
    use super::observed_debouncer::BoundedFileIds;
    use notify_debouncer_full::FileIdCache;

    let directory = tempfile::tempdir().unwrap();
    let paths: Vec<_> = ["first", "second", "third", "fourth"]
        .into_iter()
        .map(|name| directory.path().join(name))
        .collect();
    for path in &paths {
        std::fs::write(path, "identity").unwrap();
    }
    let mut ids = BoundedFileIds::with_observer(
        std::num::NonZeroUsize::new(2).unwrap(),
        None,
        std::sync::Arc::new(std::sync::Mutex::new(None)),
    );
    ids.add_single_path(&paths[0]);
    ids.add_single_path(&paths[1]);
    assert!(ids.cached_file_id(&paths[0]).is_some());
    ids.add_single_path(&paths[2]);
    assert!(ids.cached_file_id(&paths[1]).is_none());
    assert!(ids.cached_file_id(&paths[0]).is_some());
    ids.add_single_path(&paths[3]);
    assert!(ids.cached_file_id(&paths[2]).is_none());
    ids.remove_path(directory.path());
    assert!(ids.cached_file_id(&paths[0]).is_none());
    assert!(ids.cached_file_id(&paths[3]).is_none());
}

/// Verifies shared UTC formatting helpers produce deterministic compact and RFC 3339 outputs.
#[test]
fn formats_unix_seconds_to_compact_and_iso8601_utc() {
    assert_eq!(format_utc_compact_timestamp(0), "19700101-000000Z");
    assert_eq!(format_utc_iso8601_timestamp(0), "1970-01-01T00:00:00Z");
    assert_eq!(
        format_utc_iso8601_timestamp(1_735_689_600),
        "2025-01-01T00:00:00Z"
    );
    assert_eq!(
        format_utc_compact_timestamp(1_709_164_800),
        "20240229-000000Z"
    );
    assert_eq!(
        format_utc_iso8601_timestamp(1_709_164_800),
        "2024-02-29T00:00:00Z"
    );
}

/// Verifies raw-observer suppression only silences the thread holding the suppression slot,
/// leaving concurrent OS watcher callback threads unaffected.
#[test]
fn bounded_file_ids_suppression_is_thread_scoped() {
    use std::sync::{
        Arc, Mutex,
        atomic::{AtomicUsize, Ordering},
    };

    use super::observed_debouncer::BoundedFileIds;
    use notify_debouncer_full::FileIdCache;

    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("file.txt");
    std::fs::write(&path, "x").unwrap();

    let hits = Arc::new(AtomicUsize::new(0));
    let hits_clone = Arc::clone(&hits);
    let suppressed = Arc::new(Mutex::new(Some(std::thread::current().id())));
    let mut ids = BoundedFileIds::with_observer(
        std::num::NonZeroUsize::new(4).unwrap(),
        Some(Arc::new(move |_| {
            hits_clone.fetch_add(1, Ordering::SeqCst);
        })),
        Arc::clone(&suppressed),
    );
    ids.add_single_path(&path);
    assert_eq!(hits.load(Ordering::SeqCst), 0);

    // Another thread simulating the OS watcher callback must still observe raw events.
    let path_for_other = path.clone();
    let suppressed_other = Arc::clone(&suppressed);
    let hits_other = Arc::clone(&hits);
    std::thread::spawn(move || {
        let mut other_ids = BoundedFileIds::with_observer(
            std::num::NonZeroUsize::new(4).unwrap(),
            Some(Arc::new(move |_| {
                hits_other.fetch_add(1, Ordering::SeqCst);
            })),
            suppressed_other,
        );
        other_ids.add_single_path(&path_for_other);
    })
    .join()
    .unwrap();
    assert_eq!(hits.load(Ordering::SeqCst), 1);
}

/// Verifies `remove_file_clearing_readonly` deletes read-only files with pre-fetched or fetched metadata and ignores `NotFound`.
#[test]
fn remove_file_clearing_readonly_handles_readonly_and_missing_files() {
    let dir = tempfile::tempdir().unwrap();

    // Case 1: pre-fetched metadata (`Some(&meta)`).
    let with_meta = dir.path().join("readonly_with_meta.txt");
    fs::write(&with_meta, "a").unwrap();
    let mut perms = fs::symlink_metadata(&with_meta).unwrap().permissions();
    perms.set_readonly(true);
    fs::set_permissions(&with_meta, perms).unwrap();
    let meta = fs::symlink_metadata(&with_meta).unwrap();
    assert!(meta.permissions().readonly());
    remove_file_clearing_readonly(&with_meta, Some(&meta)).unwrap();
    assert!(fs::symlink_metadata(&with_meta).is_err());

    // Case 2: fallback metadata fetch (`None`).
    let without_meta = dir.path().join("readonly_without_meta.txt");
    fs::write(&without_meta, "b").unwrap();
    let mut perms = fs::symlink_metadata(&without_meta).unwrap().permissions();
    perms.set_readonly(true);
    fs::set_permissions(&without_meta, perms).unwrap();
    assert!(
        fs::symlink_metadata(&without_meta)
            .unwrap()
            .permissions()
            .readonly()
    );
    remove_file_clearing_readonly(&without_meta, None).unwrap();
    assert!(fs::symlink_metadata(&without_meta).is_err());

    // Case 3: missing file returns `Ok(())`.
    let missing = dir.path().join("does_not_exist.txt");
    remove_file_clearing_readonly(&missing, None).unwrap();
    remove_file_clearing_readonly(&missing, Some(&meta)).unwrap();
}

/// Verifies `clear_readonly_if_needed` clears the read-only attribute on directories before removal.
#[test]
fn clear_readonly_if_needed_clears_directory_readonly_attribute() {
    let dir = tempfile::tempdir().unwrap();
    let sub = dir.path().join("readonly_dir");
    fs::create_dir(&sub).unwrap();

    let mut perms = fs::symlink_metadata(&sub).unwrap().permissions();
    perms.set_readonly(true);
    fs::set_permissions(&sub, perms).unwrap();

    let meta = fs::symlink_metadata(&sub).unwrap();
    assert!(meta.permissions().readonly());

    clear_readonly_if_needed(&sub, &meta);
    assert!(!fs::symlink_metadata(&sub).unwrap().permissions().readonly());
    fs::remove_dir(&sub).unwrap();
    assert!(!sub.exists());
}

/// Verifies `unlink_symlink_or_junction` unlinks directory links without touching targets and preserves `NotFound` propagation.
#[test]
fn unlink_symlink_or_junction_preserves_targets_and_propagates_not_found() {
    let dir = tempfile::tempdir().unwrap();
    let target_dir = dir.path().join("target_dir");
    fs::create_dir(&target_dir).unwrap();
    let sentinel = target_dir.join("keep.txt");
    fs::write(&sentinel, "intact").unwrap();

    for (name, mode) in [
        (
            "link_retry",
            WindowsFileSymlinkUnlinkMode::RetryClearingReadonlyIgnoreNotFound,
        ),
        (
            "link_upfront",
            WindowsFileSymlinkUnlinkMode::ClearReadonlyUpfront,
        ),
    ] {
        let link_path = dir.path().join(name);
        #[cfg(windows)]
        {
            pamu_platform::process::create_windows_junction(&link_path, &target_dir)
                .expect("create NTFS junction");
        }
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(&target_dir, &link_path).expect("create directory symlink");
        }

        let meta = fs::symlink_metadata(&link_path).unwrap();
        unlink_symlink_or_junction(&link_path, &meta, mode).unwrap();
        assert!(fs::symlink_metadata(&link_path).is_err());
        assert_eq!(fs::read_to_string(&sentinel).unwrap(), "intact");

        // Non-Windows always propagates `NotFound`, and Windows `ClearReadonlyUpfront` also propagates `NotFound`.
        if cfg!(not(windows)) || mode == WindowsFileSymlinkUnlinkMode::ClearReadonlyUpfront {
            let err = unlink_symlink_or_junction(&link_path, &meta, mode).unwrap_err();
            assert_eq!(err.kind(), io::ErrorKind::NotFound);
        }
    }
}
