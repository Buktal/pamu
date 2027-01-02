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
    pricing::compute_cache_savings_nanodollars_scaled,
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
        compute_cache_savings_nanodollars_scaled(
            entry,
            &base_tokens,
            pamu_provider_api::DEFAULT_COST_MULTIPLIER_BPS,
        ),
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
        compute_cache_savings_nanodollars_scaled(
            entry,
            &over_tokens,
            pamu_provider_api::DEFAULT_COST_MULTIPLIER_BPS,
        ),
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
    let tracker = QuotaWindowTracker::new(
        &db_path,
        dir.path(),
        tokio_util::sync::CancellationToken::new(),
        tokio_util::task::TaskTracker::new(),
    );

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

/// Verifies `QuotaWindowTracker::flush_on_shutdown` cancels trailing throttle timers via the
/// runtime `CancellationToken` and prevents any post-shutdown writes to disk.
#[tokio::test]
async fn quota_cache_shutdown_cancels_trailing_timer_and_blocks_post_shutdown_writes() {
    let dir = tempfile::tempdir().unwrap();
    let db_path = dir.path().join("agent.sqlite3");
    let cache_path = dir.path().join("cache").join("quota-windows.json");
    let shutdown = tokio_util::sync::CancellationToken::new();
    let tracker_tasks = tokio_util::task::TaskTracker::new();
    let tracker = QuotaWindowTracker::new(
        &db_path,
        dir.path(),
        shutdown.clone(),
        tracker_tasks.clone(),
    );

    // Trigger immediate push followed by a second update within the 2s throttle window so a
    // trailing sleep task is spawned onto `tracker_tasks`.
    tracker.record(
        "inst-trailing",
        vec![QuotaWindowSlot {
            window_id: "5h".into(),
            label: "5h".into(),
            used_percent: Some(10.0),
            reset_at_ms: Some(1_700_000_000_000),
        }],
        false,
    );
    tracker.record(
        "inst-trailing",
        vec![QuotaWindowSlot {
            window_id: "5h".into(),
            label: "5h".into(),
            used_percent: Some(55.0),
            reset_at_ms: Some(1_700_000_000_000),
        }],
        false,
    );

    tracker.flush_on_shutdown().await;
    assert!(
        !shutdown.is_cancelled(),
        "QuotaWindowTracker shutdown must cancel only its child token, not the root runtime token"
    );
    tracker_tasks.close();
    tokio::time::timeout(Duration::from_secs(1), tracker_tasks.wait())
        .await
        .expect("trailing quota timer and persist tasks must drain immediately on shutdown");

    let persisted = load_persisted_quota_windows(&cache_path);
    assert_eq!(
        persisted
            .get("inst-trailing")
            .and_then(|slots| slots.first())
            .and_then(|slot| slot.used_percent),
        Some(55.0)
    );

    // Delete cache file and attempt a late post-shutdown record; nothing may recreate it.
    let _ = std::fs::remove_file(&cache_path);
    tracker.record(
        "inst-trailing",
        vec![QuotaWindowSlot {
            window_id: "5h".into(),
            label: "5h".into(),
            used_percent: Some(99.0),
            reset_at_ms: Some(1_700_000_000_000),
        }],
        true,
    );
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert!(
        !cache_path.exists(),
        "post-shutdown quota record must never spawn background disk writes"
    );
}

/// Seeds a `PricingCatalogService` backed by a cached `claude-sonnet-4` entry for override tests.
fn seed_sonnet_pricing_service(dir: &std::path::Path) -> crate::usage::PricingCatalogService {
    let cache_path = dir.join("model-pricing.json");
    let cached = serde_json::json!({
        "synced_at_ms": 1_760_000_000_000_i64,
        "source_url": "https://models.dev/api.json",
        "models": {
            "anthropic/claude-sonnet-4": {
                "input_nanodollars_per_million": 3_000_000_000_i64,
                "output_nanodollars_per_million": 15_000_000_000_i64,
                "cache_read_nanodollars_per_million": 300_000_000_i64,
                "cache_write_nanodollars_per_million": 3_750_000_000_i64
            },
            "claude-sonnet-4": {
                "input_nanodollars_per_million": 3_000_000_000_i64,
                "output_nanodollars_per_million": 15_000_000_000_i64,
                "cache_read_nanodollars_per_million": 300_000_000_i64,
                "cache_write_nanodollars_per_million": 3_750_000_000_i64
            }
        }
    });
    std::fs::write(&cache_path, serde_json::to_vec(&cached).unwrap()).unwrap();
    crate::usage::PricingCatalogService::with_config(
        cache_path,
        "http://127.0.0.1:1/unused".into(),
        64 * 1024,
        86_400_000,
        60_000,
        Duration::from_secs(1),
    )
}

/// Verifies Priority 1 (`Free`) and Priority 2 (`Custom`) override `reported_cost > 0`, scale
/// cache savings proportionally, and preserve `i128` single-division nanodollar precision.
#[test]
fn pricing_override_free_and_custom_modes_override_reported_cost_with_i128_precision() {
    use pamu_provider_api::{
        CostConfidence, CustomModelConfig, CustomModelPricing, InstancePricingPolicy,
        PRICING_FETCH_TIMEOUT_SECS,
    };

    assert_eq!(PRICING_FETCH_TIMEOUT_SECS, 60);
    let dir = tempfile::tempdir().unwrap();
    let service = seed_sonnet_pricing_service(dir.path());
    let tokens = UsageTokenBuckets::new(100_000, 10_000, 100_000, 0, 0);

    // Priority 1: `Free` ALWAYS settles to 0 (`Estimated`) with 0 cache savings.
    let free_policy = InstancePricingPolicy {
        cost_multiplier_bps: Some(50_000),
        custom_models: vec![CustomModelConfig {
            id: "claude-sonnet-4".into(),
            pricing: CustomModelPricing::Free,
            ..Default::default()
        }],
        is_loopback_endpoint: false,
    };
    let free_res = service.resolve_record_cost_with_policy(
        "claude",
        Some("claude-sonnet-4-20250514"),
        &tokens,
        Some(999_000_000),
        Some(&free_policy),
    );
    assert_eq!(free_res.confidence, CostConfidence::Estimated);
    assert_eq!(free_res.cost_nanodollars, Some(0));
    assert_eq!(free_res.cache_savings_nanodollars, 0);

    // Priority 2: `Custom` settles to `custom_rate * multiplier` (`Estimated`), overriding reported_cost.
    let custom_policy = InstancePricingPolicy {
        cost_multiplier_bps: Some(5_000),
        custom_models: vec![CustomModelConfig {
            id: "claude-sonnet-4".into(),
            pricing: CustomModelPricing::Custom {
                input_nanodollars_per_million: 2_000_000_000,
                output_nanodollars_per_million: 10_000_000_000,
                cache_read_nanodollars_per_million: Some(200_000_000),
                cache_write_nanodollars_per_million: None,
            },
            ..Default::default()
        }],
        is_loopback_endpoint: false,
    };
    let custom_res = service.resolve_record_cost_with_policy(
        "claude",
        Some("claude-sonnet-4"),
        &tokens,
        Some(888_000_000),
        Some(&custom_policy),
    );
    assert_eq!(custom_res.confidence, CostConfidence::Estimated);
    assert_eq!(custom_res.cost_nanodollars, Some(160_000_000));
    assert_eq!(custom_res.cache_savings_nanodollars, 90_000_000);

    // Single-division `i128` precision: 1 token at $0.0005/M * 2.0x = exact 1 nanodollar.
    let micro_policy = InstancePricingPolicy {
        cost_multiplier_bps: Some(20_000),
        custom_models: vec![CustomModelConfig {
            id: "micro".into(),
            pricing: CustomModelPricing::Custom {
                input_nanodollars_per_million: 500_000,
                output_nanodollars_per_million: 0,
                cache_read_nanodollars_per_million: None,
                cache_write_nanodollars_per_million: None,
            },
            ..Default::default()
        }],
        is_loopback_endpoint: false,
    };
    let micro_res = service.resolve_record_cost_with_policy(
        "claude",
        Some("micro"),
        &UsageTokenBuckets::new(1, 0, 0, 0, 0),
        None,
        Some(&micro_policy),
    );
    assert_eq!(micro_res.cost_nanodollars, Some(1));
}

/// Verifies Priority 3 (`Catalog` + non-identity multiplier) and Priority 4 (`Catalog` + 1.0x
/// identity), including unlisted unconfigured models remaining strictly `Unknown`.
#[test]
fn pricing_override_catalog_mode_scales_by_multiplier_and_preserves_unknown() {
    use pamu_provider_api::{CostConfidence, DEFAULT_COST_MULTIPLIER_BPS, InstancePricingPolicy};

    use crate::usage::pricing::scale_nanodollars_by_bps;

    let dir = tempfile::tempdir().unwrap();
    let service = seed_sonnet_pricing_service(dir.path());
    let tokens = UsageTokenBuckets::new(100_000, 10_000, 100_000, 0, 0);

    // Priority 3: `Catalog` + multiplier != 1.0 (0.2x = 2_000 bps relay).
    let relay_policy = InstancePricingPolicy {
        cost_multiplier_bps: Some(2_000),
        custom_models: Vec::new(),
        is_loopback_endpoint: false,
    };
    let relay_reported = service.resolve_record_cost_with_policy(
        "claude",
        Some("claude-sonnet-4"),
        &tokens,
        Some(500_000_000),
        Some(&relay_policy),
    );
    assert_eq!(relay_reported.confidence, CostConfidence::Estimated);
    assert_eq!(relay_reported.cost_nanodollars, Some(100_000_000));
    assert_eq!(relay_reported.cache_savings_nanodollars, 54_000_000);
    assert_eq!(scale_nanodollars_by_bps(500_000_000, 2_000), 100_000_000);

    let relay_catalog = service.resolve_record_cost_with_policy(
        "claude",
        Some("claude-sonnet-4"),
        &tokens,
        None,
        Some(&relay_policy),
    );
    assert_eq!(relay_catalog.confidence, CostConfidence::Estimated);
    assert_eq!(relay_catalog.cost_nanodollars, Some(96_000_000));
    assert_eq!(relay_catalog.cache_savings_nanodollars, 54_000_000);

    // Unlisted model + no reported_cost stays strictly `Unknown` (NEVER `$0`).
    let relay_unknown = service.resolve_record_cost_with_policy(
        "claude",
        Some("unlisted-relay-model"),
        &tokens,
        None,
        Some(&relay_policy),
    );
    assert_eq!(relay_unknown.confidence, CostConfidence::Unknown);
    assert_eq!(relay_unknown.cost_nanodollars, None);
    assert_eq!(relay_unknown.cache_savings_nanodollars, 0);

    // Priority 4: `Catalog` + multiplier == 1.0 (`None` or `Some(10_000)`): preserves baseline.
    let identity_policy = InstancePricingPolicy {
        cost_multiplier_bps: Some(DEFAULT_COST_MULTIPLIER_BPS),
        custom_models: Vec::new(),
        is_loopback_endpoint: false,
    };
    for policy in [None, Some(&identity_policy)] {
        let known = service.resolve_record_cost_with_policy(
            "claude",
            Some("claude-sonnet-4"),
            &tokens,
            Some(500_000_000),
            policy,
        );
        assert_eq!(known.confidence, CostConfidence::Known);
        assert_eq!(known.cost_nanodollars, Some(500_000_000));
        assert_eq!(known.cache_savings_nanodollars, 270_000_000);

        let est = service.resolve_record_cost_with_policy(
            "claude",
            Some("claude-sonnet-4"),
            &tokens,
            None,
            policy,
        );
        assert_eq!(est.confidence, CostConfidence::Estimated);
        assert_eq!(est.cost_nanodollars, Some(480_000_000));
        assert_eq!(est.cache_savings_nanodollars, 270_000_000);

        let unk = service.resolve_record_cost_with_policy(
            "claude",
            Some("unlisted-model"),
            &tokens,
            None,
            policy,
        );
        assert_eq!(unk.confidence, CostConfidence::Unknown);
        assert_eq!(unk.cost_nanodollars, None);
    }
}

/// Verifies futile unpriced-model catalog refetches are suppressed for explicit `Free`, `Custom`,
/// and local loopback provider instances while remaining enabled for remote unlisted models.
#[test]
fn pricing_refresh_suppression_skips_free_custom_and_loopback_instances() {
    use pamu_provider_api::{CustomModelConfig, CustomModelPricing, InstancePricingPolicy};

    let dir = tempfile::tempdir().unwrap();
    let service = seed_sonnet_pricing_service(dir.path());
    let expired_now = 1_760_000_000_000_i64 + 90_000_000;

    assert!(service.should_refresh_for_unpriced_model_with_policy(
        "claude",
        "unlisted-remote",
        None,
        expired_now
    ));

    let free_policy = InstancePricingPolicy {
        cost_multiplier_bps: None,
        custom_models: vec![CustomModelConfig {
            id: "free-unlisted".into(),
            pricing: CustomModelPricing::Free,
            ..Default::default()
        }],
        is_loopback_endpoint: false,
    };
    assert!(!service.should_refresh_for_unpriced_model_with_policy(
        "claude",
        "free-unlisted",
        Some(&free_policy),
        expired_now
    ));

    let custom_policy = InstancePricingPolicy {
        cost_multiplier_bps: None,
        custom_models: vec![CustomModelConfig {
            id: "custom-unlisted".into(),
            pricing: CustomModelPricing::Custom {
                input_nanodollars_per_million: 1_000_000_000,
                output_nanodollars_per_million: 2_000_000_000,
                cache_read_nanodollars_per_million: None,
                cache_write_nanodollars_per_million: None,
            },
            ..Default::default()
        }],
        is_loopback_endpoint: false,
    };
    assert!(!service.should_refresh_for_unpriced_model_with_policy(
        "claude",
        "custom-unlisted",
        Some(&custom_policy),
        expired_now
    ));

    let loopback_policy = InstancePricingPolicy {
        cost_multiplier_bps: None,
        custom_models: Vec::new(),
        is_loopback_endpoint: true,
    };
    assert!(!service.should_refresh_for_unpriced_model_with_policy(
        "codex",
        "ollama/qwen-32b",
        Some(&loopback_policy),
        expired_now
    ));
}
