//! Integration tests for dynamic remote pricing catalog (`16 MiB` cap, atomic cache,
//! offline fallback, cooldown, `i64` nanodollar per-1M-token precision without sub-nanocent
//! truncation, and 3-state historical cost upgrade) (ADR 0016).

use std::{
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
    time::Duration,
};

use pamu_agent_runtime::{
    AgentRuntime, NewUsageRecordInput, PRICING_CATALOG_MAX_BYTES,
    usage::{
        MODEL_PRICING_CACHE_FILENAME, PricingCatalogService, UsageDashboardQuery, UsageDateRange,
        parse_litellm_pricing_json,
    },
};
use pamu_provider_api::CostConfidence;
use tempfile::tempdir;
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpListener,
};
use uuid::Uuid;

/// Spawns a deterministic local loopback HTTP server returning `(status_code, body)` from `handler`.
async fn spawn_http_mock(
    handler: impl Fn(usize) -> (u16, Vec<u8>) + Send + Sync + 'static,
) -> (String, Arc<AtomicUsize>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let addr = listener.local_addr().expect("local addr");
    let hits = Arc::new(AtomicUsize::new(0));
    let hits_clone = Arc::clone(&hits);
    let handler = Arc::new(handler);

    tokio::spawn(async move {
        while let Ok((mut socket, _)) = listener.accept().await {
            let n = hits_clone.fetch_add(1, Ordering::SeqCst);
            let h = Arc::clone(&handler);
            tokio::spawn(async move {
                let mut req_buf = [0u8; 1024];
                let _ = socket.read(&mut req_buf).await;
                let (status, body) = h(n);
                let header = format!(
                    "HTTP/1.1 {status} OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                    body.len()
                );
                let _ = socket.write_all(header.as_bytes()).await;
                let _ = socket.write_all(&body).await;
                let _ = socket.shutdown().await;
            });
        }
    });

    (format!("http://{addr}/prices.json"), hits)
}

#[tokio::test]
async fn pricing_catalog_syncs_atomically_upgrades_unknown_history_enforces_size_cap_and_falls_back_offline()
 {
    let dir = tempdir().expect("tempdir");
    let db_path = dir.path().join("agent.sqlite3");
    let cache_path = dir.path().join("cache").join(MODEL_PRICING_CACHE_FILENAME);

    let catalog_json = serde_json::json!({
        "claude-sonnet-4": {
            "input_cost_per_token": 0.000003,
            "output_cost_per_token": 0.000015,
            "cache_read_input_token_cost": 0.0000003,
            "cache_creation_input_token_cost": 0.00000375
        },
        "openai/gpt-5": {
            "input_cost_per_token": 0.000002,
            "output_cost_per_token": 0.000008,
            "cache_read_input_token_cost": 0.0000005
        }
    });
    let valid_bytes = serde_json::to_vec(&catalog_json).expect("serialize");

    // Request 0: valid JSON; Request 1: oversized (> cap); Request 2: HTTP 500 failure.
    let cap = 2_048usize;
    let oversized_bytes = vec![b' '; cap + 1];
    let valid_for_mock = valid_bytes.clone();
    let (url, hits) = spawn_http_mock(move |n| match n {
        0 => (200, valid_for_mock.clone()),
        1 => (200, oversized_bytes.clone()),
        _ => (500, b"upstream down".to_vec()),
    })
    .await;

    let runtime = AgentRuntime::open(&db_path, []).expect("open runtime");
    let service = Arc::new(PricingCatalogService::with_config(
        cache_path.clone(),
        url,
        cap,
        86_400_000,
        60_000,
        Duration::from_secs(5),
    ));
    runtime.set_pricing_catalog_service(service);

    let now_ms = 1_760_000_000_000_i64;
    // Historical unpriced turn BEFORE catalog sync -> `unknown` (never $0).
    runtime
        .record_usage(NewUsageRecordInput {
            turn_id: Uuid::new_v4(),
            thread_id: None,
            workspace_id: None,
            thread_title_snapshot: Some("Pre-sync turn".into()),
            instance_id: Some("claude".into()),
            provider: "claude".into(),
            native_session: Some("s1".into()),
            model_id: Some("claude-sonnet-4-20250514".into()),
            started_at: now_ms - 2_000,
            completed_at: now_ms,
            duration_ms: Some(2_000),
            input_tokens: 1_000_000,
            output_tokens: 100_000,
            cache_read_tokens: 1_000_000,
            cache_write_tokens: 0,
            reasoning_tokens: 0,
            reported_cost_nanodollars: None,
        })
        .await
        .expect("record 1");
    // Unlisted local model -> remains `unknown` even after sync.
    runtime
        .record_usage(NewUsageRecordInput {
            turn_id: Uuid::new_v4(),
            thread_id: None,
            workspace_id: None,
            thread_title_snapshot: Some("Local llama".into()),
            instance_id: Some("pi".into()),
            provider: "pi".into(),
            native_session: Some("s2".into()),
            model_id: Some("ollama/local-qwen-32b".into()),
            started_at: now_ms - 1_000,
            completed_at: now_ms,
            duration_ms: Some(1_000),
            input_tokens: 50_000,
            output_tokens: 10_000,
            cache_read_tokens: 0,
            cache_write_tokens: 0,
            reasoning_tokens: 0,
            reported_cost_nanodollars: None,
        })
        .await
        .expect("record 2");

    let before_sync = runtime
        .get_usage_dashboard_at(
            UsageDashboardQuery {
                date_range: UsageDateRange::All,
                workspace_id: None,
                thread_limit: None,
            },
            now_ms,
        )
        .await
        .expect("before sync");
    assert_eq!(before_sync.summary.cost.confidence, CostConfidence::Unknown);
    assert_eq!(before_sync.summary.cost.total_priced_cost_nanodollars, None);

    let status0 = runtime.sync_model_pricing().await.expect("sync 0");
    assert_eq!(status0.model_count, 2);
    assert!(!status0.using_cached_fallback);
    assert!(status0.last_error.is_none());
    assert!(cache_path.is_file());

    let after_sync = runtime
        .get_usage_dashboard_at(
            UsageDashboardQuery {
                date_range: UsageDateRange::All,
                workspace_id: None,
                thread_limit: None,
            },
            now_ms,
        )
        .await
        .expect("after sync");
    assert_eq!(
        after_sync.summary.cost.confidence,
        CostConfidence::Estimated
    );
    assert_eq!(after_sync.summary.cost.estimated_cost_turns, 1);
    assert_eq!(after_sync.summary.cost.unknown_cost_turns, 1);
    // Exact nanodollars: 1M * $3 + 0.1M * $15 + 1M * $0.30 = $4.80 (4_800_000_000);
    // cache savings = 1M * ($3 - $0.30) = $2.70 (2_700_000_000).
    assert_eq!(
        after_sync.summary.cost.estimated_cost_nanodollars,
        4_800_000_000
    );
    assert_eq!(
        after_sync.summary.cost.cache_savings_nanodollars,
        2_700_000_000
    );

    // Oversized (> cap) is rejected WITHOUT overwriting cache and sets 60s cooldown.
    let status1 = runtime.sync_model_pricing().await.expect("sync 1");
    assert!(status1.using_cached_fallback);
    assert_eq!(status1.model_count, 2);
    assert!(status1.cooldown_until_ms.is_some());
    assert!(
        status1
            .last_error
            .as_deref()
            .unwrap_or("")
            .contains("size cap")
    );

    // Non-forced sync honors 60s cooldown without hitting network.
    let hits_before_cooldown = hits.load(Ordering::SeqCst);
    let _ = runtime
        .sync_model_pricing_mode(false)
        .await
        .expect("cooldown check");
    assert_eq!(hits.load(Ordering::SeqCst), hits_before_cooldown);

    // Offline cache fallback loads atomic disk cache immediately.
    let offline_service = PricingCatalogService::with_config(
        cache_path,
        "http://127.0.0.1:1/unreachable".into(),
        PRICING_CATALOG_MAX_BYTES,
        86_400_000,
        60_000,
        Duration::from_millis(200),
    );
    assert_eq!(offline_service.status().model_count, 2);
}

#[tokio::test]
async fn low_cost_model_nanodollars_per_million_avoids_truncation_and_local_free_ignored() {
    let payload = serde_json::json!({
        "micro-budget-model": {
            // $0.0005 / 1M tokens -> 0.5 nanodollar/token (would truncate to 0 if stored per-token!)
            "input_cost_per_token": 0.0000000005,
            "output_cost_per_token": 0.0000000025
        },
        "zero-sentinel-model": {
            "input_cost_per_token": 0.0,
            "output_cost_per_token": 0.0
        }
    });
    let parsed = parse_litellm_pricing_json(&serde_json::to_vec(&payload).unwrap()).unwrap();
    assert!(!parsed.contains_key("zero-sentinel-model"));
    let entry = parsed.get("micro-budget-model").expect("parsed entry");
    assert_eq!(entry.input_nanodollars_per_million, 500_000);
    assert_eq!(entry.output_nanodollars_per_million, 2_500_000);
}
