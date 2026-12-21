//! Unit tests for foundational atomic rename retry and UTC timestamp utilities.

#![allow(clippy::too_many_lines)]

use std::{
    io::{self, ErrorKind},
    path::Path,
};

#[cfg(windows)]
use super::fs_atomic::{
    WIN_ERROR_ACCESS_DENIED, WIN_ERROR_LOCK_VIOLATION, WIN_ERROR_SHARING_VIOLATION,
};
use super::{
    fs_atomic::{is_retryable_rename_error, rename_with_retry_fn, write_bytes_atomic},
    time::{format_utc_compact_timestamp, format_utc_iso8601_timestamp},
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
    let mut ids = BoundedFileIds::new(std::num::NonZeroUsize::new(2).unwrap());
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

/// Verifies retryable error classification covers PermissionDenied, ResourceBusy, and Windows 5/32/33 only.
#[test]
fn classifies_retryable_and_non_retryable_rename_errors() {
    assert!(is_retryable_rename_error(&io::Error::new(
        ErrorKind::PermissionDenied,
        "denied"
    )));
    assert!(is_retryable_rename_error(&io::Error::new(
        ErrorKind::ResourceBusy,
        "busy"
    )));
    #[cfg(windows)]
    {
        assert!(is_retryable_rename_error(&io::Error::from_raw_os_error(
            WIN_ERROR_ACCESS_DENIED
        )));
        assert!(is_retryable_rename_error(&io::Error::from_raw_os_error(
            WIN_ERROR_SHARING_VIOLATION
        )));
        assert!(is_retryable_rename_error(&io::Error::from_raw_os_error(
            WIN_ERROR_LOCK_VIOLATION
        )));
    }
    #[cfg(unix)]
    {
        assert!(!is_retryable_rename_error(&io::Error::from_raw_os_error(5)));
    }
    assert!(!is_retryable_rename_error(&io::Error::new(
        ErrorKind::NotFound,
        "missing"
    )));
}

/// Verifies `write_bytes_atomic` creates missing parent dirs and atomically replaces existing content.
#[test]
fn write_bytes_atomic_creates_parents_and_replaces_existing_file() {
    let dir = tempfile::tempdir().unwrap();
    let target = dir.path().join("nested").join("state.json");
    write_bytes_atomic(&target, b"v1").unwrap();
    assert_eq!(std::fs::read(&target).unwrap(), b"v1");
    write_bytes_atomic(&target, b"v2-longer").unwrap();
    assert_eq!(std::fs::read(&target).unwrap(), b"v2-longer");
}

/// Verifies transient lock errors retry up to the bounded delay schedule and non-retryable errors abort immediately.
#[test]
fn retries_transient_errors_and_stops_on_exhaustion_or_fatal_error() {
    let mut calls = 0usize;
    let ok = rename_with_retry_fn(Path::new("a"), Path::new("b"), &[0, 0, 0], &mut |_, _| {
        calls += 1;
        if calls < 3 {
            Err(io::Error::new(ErrorKind::ResourceBusy, "transient lock"))
        } else {
            Ok(())
        }
    });
    assert!(ok.is_ok());
    assert_eq!(calls, 3);

    let mut exhausted_calls = 0usize;
    let err = rename_with_retry_fn(Path::new("a"), Path::new("b"), &[0, 0], &mut |_, _| {
        exhausted_calls += 1;
        Err(io::Error::new(ErrorKind::ResourceBusy, "still locked"))
    })
    .unwrap_err();
    assert_eq!(err.kind(), ErrorKind::ResourceBusy);
    assert_eq!(exhausted_calls, 3);

    let mut fatal_calls = 0usize;
    let fatal = rename_with_retry_fn(Path::new("a"), Path::new("b"), &[0, 0], &mut |_, _| {
        fatal_calls += 1;
        Err(io::Error::new(ErrorKind::NotFound, "missing"))
    })
    .unwrap_err();
    assert_eq!(fatal.kind(), ErrorKind::NotFound);
    assert_eq!(fatal_calls, 1);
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
