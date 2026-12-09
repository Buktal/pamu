//! Integration tests for dynamic remote LiteLLM pricing catalog (16 MiB cap, atomic cache,
//! offline fallback, cooldown, 3-state cost upgrade) and 4-CLI incremental external log scanner
//! (Claude, Codex, OpenCode, Pi, malformed-line isolation, Pamu ownership dedup, post-rollup safety,
//! and Fail-Closed cursor abort).

use std::{
    fs::{self, OpenOptions},
    io::Write,
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
    time::Duration,
};

use pamu_agent_runtime::{
    AgentRuntime, NewUsageRecordInput, PRICING_CATALOG_MAX_BYTES,
    usage::{
        ExternalScanRoots, MODEL_PRICING_CACHE_FILENAME, PricingCatalogService,
        UsageDashboardQuery, UsageDateRange, UsageOriginFilter,
    },
};
use pamu_provider_api::{CostConfidence, UsageOrigin};
use rusqlite::Connection;
use tempfile::tempdir;
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpListener,
};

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
        url.clone(),
        cap,
        86_400_000,
        60_000,
        Duration::from_secs(5),
    ));
    runtime.set_pricing_catalog_service(service);

    let now_ms = 1_760_000_000_000_i64;
    // Record an unpriced historical turn BEFORE catalog sync -> starts as `unknown` (never $0).
    runtime
        .record_usage(NewUsageRecordInput {
            dedup_key: "pamu:claude:s1:t1".into(),
            origin: UsageOrigin::Pamu,
            thread_id: None,
            thread_title_snapshot: Some("Pre-sync turn".into()),
            turn_id: None,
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
            provider_reported_cost_usd: None,
        })
        .await
        .expect("record 1");
    // Record a local custom model turn -> stays `unknown` even after sync.
    runtime
        .record_usage(NewUsageRecordInput {
            dedup_key: "pamu:pi:s2:t2".into(),
            origin: UsageOrigin::Pamu,
            thread_id: None,
            thread_title_snapshot: Some("Local llama".into()),
            turn_id: None,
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
            provider_reported_cost_usd: None,
        })
        .await
        .expect("record 2");

    let before_sync = runtime
        .get_usage_dashboard_at(
            UsageDashboardQuery {
                origin_filter: UsageOriginFilter::All,
                date_range: UsageDateRange::All,
                thread_limit: None,
            },
            now_ms,
        )
        .await
        .expect("before sync");
    assert_eq!(before_sync.summary.cost.confidence, CostConfidence::Unknown);
    assert_eq!(before_sync.summary.cost.total_priced_cost_usd, None);

    // Sync #0: valid catalog downloaded & persisted atomically to disk.
    let status0 = runtime.sync_model_pricing().await.expect("sync 0");
    assert_eq!(status0.model_count, 2);
    assert!(!status0.using_cached_fallback);
    assert!(status0.last_error.is_none());
    assert!(cache_path.is_file());

    // Previously `unknown` claude-sonnet-4-20250514 turn now resolves dynamically to `estimated` + cache savings!
    let after_sync = runtime
        .get_usage_dashboard_at(
            UsageDashboardQuery {
                origin_filter: UsageOriginFilter::All,
                date_range: UsageDateRange::All,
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
    // Expected: 1M * $3 + 0.1M * $15 + 1M * $0.30 = $4.80; cache savings = 1M * ($3 - $0.30) = $2.70.
    assert!((after_sync.summary.cost.estimated_cost_usd - 4.80).abs() < 1e-6);
    assert!((after_sync.summary.cost.cache_savings_usd - 2.70).abs() < 1e-6);

    // Sync #1: oversized (> cap) is rejected WITHOUT overwriting the valid cache, and sets 60s cooldown.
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

    // Non-forced sync immediately after failure honors 60s cooldown (does NOT hit network!).
    let hits_before_cooldown = hits.load(Ordering::SeqCst);
    let _ = runtime
        .sync_model_pricing_mode(false)
        .await
        .expect("cooldown check");
    assert_eq!(hits.load(Ordering::SeqCst), hits_before_cooldown);

    // Re-opening a fresh PricingCatalogService offline loads the atomic disk cache immediately.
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
async fn external_cli_scanner_parses_all_four_clis_dedups_pamu_sessions_and_aborts_fail_closed() {
    let dir = tempdir().expect("tempdir");
    let db_path = dir.path().join("agent.sqlite3");

    let claude_dir = dir.path().join("claude_projects").join("proj-a");
    let codex_dir = dir.path().join("codex_sessions").join("2025").join("10");
    let opencode_dir = dir.path().join("opencode_storage").join("message");
    let pi_dir = dir.path().join("pi_sessions");
    for d in [&claude_dir, &codex_dir, &opencode_dir, &pi_dir] {
        fs::create_dir_all(d).expect("mkdir");
    }

    // 1. Claude JSONL: 1 valid external session + 1 Pamu-owned session + 1 malformed line.
    let claude_ext_file = claude_dir.join("ext-claude.jsonl");
    fs::write(
        &claude_ext_file,
        concat!(
            "{\"type\":\"assistant\",\"sessionId\":\"ext-cl-1\",\"requestId\":\"req-1\",\"timestamp\":\"2025-10-09T10:00:00Z\",\"message\":{\"model\":\"claude-sonnet-4\",\"usage\":{\"input_tokens\":500,\"output_tokens\":200,\"cache_read_input_tokens\":1000,\"cache_creation_input_tokens\":100}}}\n",
            "{malformed json line\n"
        ),
    )
    .expect("write claude ext");
    let claude_pamu_file = claude_dir.join("pamu-owned.jsonl");
    fs::write(
        &claude_pamu_file,
        "{\"type\":\"assistant\",\"sessionId\":\"pamu-sess-1\",\"requestId\":\"req-p1\",\"timestamp\":\"2025-10-09T10:05:00Z\",\"message\":{\"model\":\"claude-sonnet-4\",\"usage\":{\"input_tokens\":9999,\"output_tokens\":100}}}\n",
    )
    .expect("write claude pamu");

    // 2. Codex JSONL: session_meta + turn_context + cumulative token_count.
    let codex_file = codex_dir.join("codex-sess-1.jsonl");
    fs::write(
        &codex_file,
        concat!(
            "{\"type\":\"session_meta\",\"payload\":{\"id\":\"ext-cx-1\"}}\n",
            "{\"type\":\"turn_context\",\"payload\":{\"model\":\"gpt-5-codex\"}}\n",
            "{\"type\":\"event_msg\",\"timestamp\":\"2025-10-09T10:10:00Z\",\"payload\":{\"type\":\"token_count\",\"info\":{\"total_token_usage\":{\"input_tokens\":800,\"cached_input_tokens\":300,\"output_tokens\":400,\"reasoning_output_tokens\":150}}}}\n"
        ),
    )
    .expect("write codex");

    // 3. OpenCode JSON storage file.
    fs::write(
        opencode_dir.join("msg-oc-1.json"),
        serde_json::json!({
            "id": "msg-oc-1",
            "sessionID": "ext-oc-1",
            "role": "assistant",
            "providerID": "anthropic",
            "modelID": "claude-sonnet-4",
            "tokens": { "input": 300, "output": 100, "reasoning": 50, "cache": { "read": 200, "write": 0 } },
            "cost": 0.012,
            "time": { "created": 1_760_000_000_000_i64, "completed": 1_760_000_002_000_i64 }
        })
        .to_string(),
    )
    .expect("write opencode");

    // 4. Pi JSONL session file.
    fs::write(
        pi_dir.join("pi-sess-1.jsonl"),
        concat!(
            "{\"type\":\"session\",\"id\":\"ext-pi-1\"}\n",
            "{\"type\":\"message\",\"id\":\"m-1\",\"timestamp\":\"2025-10-09T10:15:00Z\",\"message\":{\"role\":\"assistant\",\"model\":\"anthropic/claude-sonnet-4\",\"usage\":{\"input\":250,\"output\":150,\"cacheRead\":100,\"cacheWrite\":50,\"reasoning\":25,\"cost\":{\"total\":0.008}}}}\n"
        ),
    )
    .expect("write pi");

    let runtime = AgentRuntime::open(&db_path, []).expect("open runtime");
    // Seed Pamu-owned record for `("claude", "pamu-sess-1")` so external scanner skips `pamu-owned.jsonl`.
    runtime
        .record_usage(NewUsageRecordInput {
            dedup_key: "pamu:claude:pamu-sess-1:turn-1".into(),
            origin: UsageOrigin::Pamu,
            thread_id: None,
            thread_title_snapshot: Some("Owned by Pamu".into()),
            turn_id: None,
            instance_id: Some("claude".into()),
            provider: "claude".into(),
            native_session: Some("pamu-sess-1".into()),
            model_id: Some("claude-sonnet-4".into()),
            started_at: 1_760_000_000_000,
            completed_at: 1_760_000_001_000,
            duration_ms: Some(1_000),
            input_tokens: 100,
            output_tokens: 50,
            cache_read_tokens: 0,
            cache_write_tokens: 0,
            reasoning_tokens: 0,
            provider_reported_cost_usd: None,
        })
        .await
        .expect("seed pamu");

    let roots = ExternalScanRoots {
        claude_projects_dir: Some(dir.path().join("claude_projects")),
        codex_sessions_dir: Some(dir.path().join("codex_sessions")),
        opencode_storage_dir: Some(dir.path().join("opencode_storage")),
        pi_sessions_dir: Some(dir.path().join("pi_sessions")),
    };

    let scan1 = runtime
        .scan_external_usage_with_roots(&roots, None)
        .await
        .expect("scan 1");
    assert!(!scan1.aborted_fail_closed);
    assert_eq!(scan1.imported_records, 4); // 1 claude ext + 1 codex + 1 opencode + 1 pi (pamu-owned skipped!)
    assert_eq!(scan1.skipped_malformed_lines, 1);

    // Append one new cumulative token_count line to Codex -> only the delta is imported!
    {
        let mut f = OpenOptions::new()
            .append(true)
            .open(&codex_file)
            .expect("open append");
        writeln!(
            f,
            "{{\"type\":\"event_msg\",\"timestamp\":\"2025-10-09T10:20:00Z\",\"payload\":{{\"type\":\"token_count\",\"info\":{{\"total_token_usage\":{{\"input_tokens\":1000,\"cached_input_tokens\":400,\"output_tokens\":500,\"reasoning_output_tokens\":200}}}}}}}}"
        )
        .expect("append codex");
    }
    let scan2 = runtime
        .scan_external_usage_with_roots(&roots, None)
        .await
        .expect("scan 2");
    assert_eq!(scan2.imported_records, 1);

    let ext_dash = runtime
        .get_usage_dashboard_at(
            UsageDashboardQuery {
                origin_filter: UsageOriginFilter::ExternalCli,
                date_range: UsageDateRange::All,
                thread_limit: None,
            },
            1_760_000_000_000,
        )
        .await
        .expect("ext dashboard");
    assert_eq!(ext_dash.summary.total_turns, 5);
    // Verify Codex total across 2 turns == 1000 + 500 == 1500 (non-overlapping: 600 in + 400 cache + 300 out + 200 reason).
    let codex_row = ext_dash
        .providers
        .iter()
        .find(|p| p.provider == "codex")
        .expect("codex breakdown");
    assert_eq!(codex_row.turns, 2);
    assert_eq!(codex_row.tokens.input_tokens, 600);
    assert_eq!(codex_row.tokens.cache_read_tokens, 400);
    assert_eq!(codex_row.tokens.output_tokens, 300);
    assert_eq!(codex_row.tokens.reasoning_tokens, 200);
    assert_eq!(codex_row.tokens.total_tokens, 1_500);

    // Post-rollup re-scan protection: ensure everything is rolled up (> 90 days), then re-scan -> 0 re-imports!
    let future_ms = 1_760_000_000_000_i64 + 120 * 86_400_000_i64;
    let _ = runtime
        .run_usage_rollup_now(future_ms)
        .await
        .expect("rollup");
    let rolled_dash = runtime
        .get_usage_dashboard_at(
            UsageDashboardQuery {
                origin_filter: UsageOriginFilter::All,
                date_range: UsageDateRange::All,
                thread_limit: None,
            },
            future_ms,
        )
        .await
        .expect("rolled dash");
    assert_eq!(rolled_dash.raw_record_count, 0);
    assert!(rolled_dash.rollup_row_count >= 1);
    assert_eq!(rolled_dash.summary.total_turns, 6);
    let scan3 = runtime
        .scan_external_usage_with_roots(&roots, None)
        .await
        .expect("scan 3 post-rollup");
    assert_eq!(scan3.imported_records, 0);

    // Fail-Closed cursor error: corrupt a cursor row with negative byte_offset -> scan MUST abort with 0 imports!
    {
        let conn = Connection::open(&db_path).expect("open raw sqlite");
        conn.execute(
            "UPDATE usage_scan_cursors SET byte_offset = -1 WHERE provider = 'claude'",
            [],
        )
        .expect("corrupt cursor");
    }
    let scan4 = runtime
        .scan_external_usage_with_roots(&roots, None)
        .await
        .expect("scan 4 fail-closed");
    assert!(scan4.aborted_fail_closed);
    assert_eq!(scan4.imported_records, 0);
    assert!(scan4.last_error.is_some());
}
