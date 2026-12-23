//! Unit tests for usage pricing tiers and quota-cache shutdown serialization.

use std::{
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};

use crate::usage::{
    ModelPricingEntry, QuotaWindowSlot, UsageTokenBuckets,
    pricing::compute_cache_savings_nanodollars,
    quota_cache::{QuotaWindowTracker, load_persisted_quota_windows},
};

/// Verifies `compute_cache_savings_nanodollars` uses the base input rate at or below 200k total
/// input context and switches to `over_200k_input_nanodollars_per_million` above 200k.
#[test]
fn cache_savings_aligns_with_over_200k_input_tier_and_base_tier() {
    let entry = ModelPricingEntry {
        input_nanodollars_per_million: 3_000_000_000,
        output_nanodollars_per_million: 15_000_000_000,
        cache_read_nanodollars_per_million: Some(300_000_000),
        cache_write_nanodollars_per_million: None,
        input_above_200k_nanodollars_per_million: Some(6_000_000_000),
        output_above_200k_nanodollars_per_million: Some(22_500_000_000),
    };

    // Total input context = 100k + 100k = 200k (<= 200k): base tier $3.00 - $0.30 = $2.70/M.
    let base_tokens = UsageTokenBuckets {
        input_tokens: 100_000,
        output_tokens: 10_000,
        reasoning_tokens: 0,
        cache_read_tokens: 100_000,
        cache_write_tokens: 0,
        total_tokens: 210_000,
    };
    assert_eq!(
        compute_cache_savings_nanodollars(entry, &base_tokens),
        270_000_000
    );

    // Total input context = 100k + 150k = 250k (> 200k): over-200k tier $6.00 - $0.30 = $5.70/M.
    let over_tokens = UsageTokenBuckets {
        input_tokens: 100_000,
        output_tokens: 10_000,
        reasoning_tokens: 0,
        cache_read_tokens: 150_000,
        cache_write_tokens: 0,
        total_tokens: 260_000,
    };
    assert_eq!(
        compute_cache_savings_nanodollars(entry, &over_tokens),
        855_000_000
    );
}

/// Verifies `QuotaWindowTracker::flush_on_shutdown` waits behind `disk_write_lock` even when an
/// in-flight background writer already cleared `cache_dirty = false`.
#[tokio::test]
async fn quota_cache_flush_on_shutdown_waits_for_inflight_disk_writer_even_when_dirty_is_false() {
    let dir = tempfile::tempdir().unwrap();
    let db_path = dir.path().join("agent.sqlite3");
    let cache_path = dir.path().join("cache").join("quota-windows.json");
    let tracker = QuotaWindowTracker::new(&db_path, dir.path());

    tracker.record(
        "inst-flush",
        vec![QuotaWindowSlot {
            window_id: "5h".into(),
            label: "5h".into(),
            used_percent: Some(42.0),
            reset_at_ms: Some(1_700_000_000_000),
        }],
        false,
    );

    // Simulate an in-flight background writer thread that holds `disk_write_lock` after swapping
    // `cache_dirty = false` before finishing its atomic write.
    let (locked_tx, locked_rx) = std::sync::mpsc::channel();
    let (release_tx, release_rx) = std::sync::mpsc::channel();
    let tracker_holder = Arc::clone(&tracker);
    let holder_thread = std::thread::spawn(move || {
        let _writer_guard = tracker_holder
            .disk_write_lock
            .lock()
            .expect("acquire disk_write_lock");
        tracker_holder.cache_dirty.store(false, Ordering::Release);
        locked_tx.send(()).expect("signal lock acquired");
        release_rx.recv().expect("wait for release signal");
        tracker_holder.cache_dirty.store(true, Ordering::Release);
    });
    locked_rx.recv().expect("wait for holder lock");

    let flush_finished = Arc::new(AtomicBool::new(false));
    let flush_finished_bg = Arc::clone(&flush_finished);
    let tracker_bg = Arc::clone(&tracker);
    let handle = tokio::spawn(async move {
        tracker_bg.flush_on_shutdown().await;
        flush_finished_bg.store(true, Ordering::Release);
    });

    tokio::time::sleep(Duration::from_millis(80)).await;
    assert!(
        !flush_finished.load(Ordering::Acquire),
        "flush_on_shutdown must block behind disk_write_lock even when cache_dirty is false"
    );

    release_tx.send(()).expect("release holder lock");
    holder_thread.join().expect("join holder thread");

    handle.await.expect("join shutdown flush task");
    assert!(flush_finished.load(Ordering::Acquire));

    let persisted = load_persisted_quota_windows(&cache_path);
    assert_eq!(
        persisted
            .get("inst-flush")
            .and_then(|slots| slots.first())
            .and_then(|slot| slot.used_percent),
        Some(42.0)
    );
}
