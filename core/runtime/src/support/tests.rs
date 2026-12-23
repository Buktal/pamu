//! Unit tests for foundational debounced watcher identity caching and UTC timestamp utilities.

use super::time::{format_utc_compact_timestamp, format_utc_iso8601_timestamp};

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
