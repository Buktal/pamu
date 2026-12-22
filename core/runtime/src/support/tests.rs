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
        std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false)),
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
