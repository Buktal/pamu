//! Integration tests for `models.dev` typed streaming pricing catalog (`16 MiB` cap, atomic cache,
//! offline fallback, cooldown, `i64` nanodollar per-1M-token precision without sub-nanocent
//! truncation, 3-state historical cost upgrade), `workspace_id` aggregation, and `[start_ms, end_ms)`
//! indexed range queries (ADR 0016).

use std::{
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
    time::Duration,
};

use pamu_agent_runtime::{
    DEFAULT_PRICING_CATALOG_URL, NewUsageRecordInput, PRICING_CATALOG_MAX_BYTES,
    usage::{
        MODEL_PRICING_CACHE_FILENAME, PricingCatalogService, PricingResolver, UsageDashboardQuery,
        UsageDateRange, UsageTokenBuckets, parse_models_dev_pricing_json,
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

    (format!("http://{addr}/api.json"), hits)
}

#[tokio::test]
async fn pricing_catalog_syncs_models_dev_atomically_upgrades_history_enforces_cap_and_falls_back()
{
    assert_eq!(DEFAULT_PRICING_CATALOG_URL, "https://models.dev/api.json");

    let dir = tempdir().expect("tempdir");
    let db_path = dir.path().join("agent.sqlite3");
    let cache_path = dir.path().join("cache").join(MODEL_PRICING_CACHE_FILENAME);

    let catalog_json = serde_json::json!({
        "openrouter": {
            "id": "openrouter",
            "name": "OpenRouter",
            "models": {
                "anthropic/claude-sonnet-4": {
                    "id": "anthropic/claude-sonnet-4",
                    "name": "Aggregator Sonnet",
                    "cost": { "input": 99.0, "output": 199.0 }
                }
            }
        },
        "anthropic": {
            "id": "anthropic",
            "name": "Anthropic",
            "env": ["ANTHROPIC_API_KEY"],
            "models": {
                "claude-sonnet-4": {
                    "id": "claude-sonnet-4",
                    "name": "Claude Sonnet 4",
                    "modalities": { "input": ["text"], "output": ["text"] },
                    "cost": {
                        "input": 3.0,
                        "output": 15.0,
                        "cache_read": 0.3,
                        "cache_write": 3.75,
                        "context_over_200k": {
                            "input": 6.0,
                            "output": 22.5
                        }
                    }
                }
            }
        },
        "openai": {
            "id": "openai",
            "models": {
                "gpt-5": {
                    "id": "gpt-5",
                    "cost": {
                        "input": 2.0,
                        "output": 8.0,
                        "cache_read": 0.5
                    }
                }
            }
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

    let service = Arc::new(PricingCatalogService::with_config(
        cache_path.clone(),
        url,
        cap,
        86_400_000,
        60_000,
        Duration::from_secs(5),
    ));
    let runtime = pamu_agent_runtime::RuntimeBuilder::new(&db_path, [])
        .pricing_catalog_service(Arc::clone(&service))
        .build()
        .expect("open runtime");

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
            native_session_id: Some("s1".into()),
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
            native_session_id: Some("s2".into()),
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
    assert!(status0.model_count >= 4);
    assert!(!status0.using_cached_fallback);
    assert!(status0.last_error.is_none());
    assert!(cache_path.is_file());

    // First-party `anthropic` pricing must win over `openrouter` aggregator pricing, and >200k tier applies.
    let small_turn = service.resolve_record_cost(
        "claude",
        None,
        Some("claude-sonnet-4"),
        &UsageTokenBuckets::new(100_000, 10_000, 0, 0, 0),
        None,
    );
    assert_eq!(small_turn.confidence, CostConfidence::Estimated);
    assert_eq!(small_turn.cost_nanodollars, Some(450_000_000)); // 0.1M*$3 + 0.01M*$15 = $0.45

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
    // Input context = 1M + 1M cache_read > 200k -> over-200k tier ($6 input, $22.5 output) + $0.30 cache_read:
    // 1M * $6 + 0.1M * $22.5 + 1M * $0.30 = $8.55 (8_550_000_000);
    // cache savings = 1M * ($6 - $0.30) = $5.70 (5_700_000_000).
    assert_eq!(
        after_sync.summary.cost.estimated_cost_nanodollars,
        8_550_000_000
    );
    assert_eq!(
        after_sync.summary.cost.cache_savings_nanodollars,
        5_700_000_000
    );

    // Oversized (> cap) is rejected WITHOUT overwriting cache and sets 60s cooldown.
    let status1 = runtime.sync_model_pricing().await.expect("sync 1");
    assert!(status1.using_cached_fallback);
    assert_eq!(status1.model_count, status0.model_count);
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
    assert_eq!(offline_service.status().model_count, status0.model_count);
}

#[tokio::test]
async fn low_cost_model_nanodollars_per_million_avoids_truncation_and_local_free_ignored() {
    let payload = serde_json::json!({
        "google": {
            "id": "google",
            "models": {
                "micro-budget-model": {
                    "id": "micro-budget-model",
                    // $0.0005 / 1M tokens -> 500_000 nanodollars / 1M tokens (0.5 nanodollar/token; zero truncation!)
                    "cost": {
                        "input": 0.0005,
                        "output": 0.0025
                    }
                },
                "zero-sentinel-model": {
                    "id": "zero-sentinel-model",
                    "cost": {
                        "input": 0.0,
                        "output": 0.0
                    }
                },
                "no-cost-model": {
                    "id": "no-cost-model",
                    "name": "Missing cost block"
                }
            }
        }
    });
    let parsed = parse_models_dev_pricing_json(&serde_json::to_vec(&payload).unwrap()).unwrap();
    assert!(!parsed.contains_key("zero-sentinel-model"));
    assert!(!parsed.contains_key("no-cost-model"));
    let entry = parsed
        .get("google/micro-budget-model")
        .expect("qualified entry");
    assert_eq!(entry.input_nanodollars_per_million, 500_000);
    assert_eq!(entry.output_nanodollars_per_million, 2_500_000);
    assert_eq!(
        parsed
            .get("micro-budget-model")
            .unwrap()
            .input_nanodollars_per_million,
        500_000
    );
}

#[tokio::test]
async fn workspace_id_aggregation_and_indexed_timestamp_range_queries() {
    let dir = tempdir().expect("tempdir");
    let db_path = dir.path().join("agent.sqlite3");
    let ws_a_dir = dir.path().join("ws-a");
    let ws_b_dir = dir.path().join("ws-b");
    std::fs::create_dir_all(&ws_a_dir).unwrap();
    std::fs::create_dir_all(&ws_b_dir).unwrap();

    let runtime = pamu_agent_runtime::RuntimeBuilder::new(&db_path, [])
        .build()
        .expect("open runtime");
    let ws_a = runtime.register_workspace(ws_a_dir).await.unwrap();
    let ws_b = runtime.register_workspace(ws_b_dir).await.unwrap();

    // Pick a stable noon timestamp so `now_ms - 48h` is strictly before local midnight of `now_ms`.
    let now_ms = 1_765_022_400_000_i64;
    let two_days_ago_ms = now_ms - 48 * 60 * 60 * 1_000;

    // WS-A: one turn today, one turn 2 days ago.
    runtime
        .record_usage(NewUsageRecordInput {
            turn_id: Uuid::new_v4(),
            thread_id: None,
            workspace_id: Some(ws_a.id),
            thread_title_snapshot: Some("WS-A today".into()),
            instance_id: Some("claude".into()),
            provider: "claude".into(),
            native_session_id: None,
            model_id: Some("claude-sonnet-4".into()),
            started_at: now_ms - 1_000,
            completed_at: now_ms,
            duration_ms: Some(1_000),
            input_tokens: 1_000,
            output_tokens: 500,
            cache_read_tokens: 0,
            cache_write_tokens: 0,
            reasoning_tokens: 0,
            reported_cost_nanodollars: Some(100_000_000),
        })
        .await
        .unwrap();
    runtime
        .record_usage(NewUsageRecordInput {
            turn_id: Uuid::new_v4(),
            thread_id: None,
            workspace_id: Some(ws_a.id),
            thread_title_snapshot: Some("WS-A older".into()),
            instance_id: Some("claude".into()),
            provider: "claude".into(),
            native_session_id: None,
            model_id: Some("claude-sonnet-4".into()),
            started_at: two_days_ago_ms - 1_000,
            completed_at: two_days_ago_ms,
            duration_ms: Some(1_000),
            input_tokens: 4_000,
            output_tokens: 1_000,
            cache_read_tokens: 0,
            cache_write_tokens: 0,
            reasoning_tokens: 0,
            reported_cost_nanodollars: Some(250_000_000),
        })
        .await
        .unwrap();
    // WS-B: one turn today.
    runtime
        .record_usage(NewUsageRecordInput {
            turn_id: Uuid::new_v4(),
            thread_id: None,
            workspace_id: Some(ws_b.id),
            thread_title_snapshot: Some("WS-B today".into()),
            instance_id: Some("codex".into()),
            provider: "codex".into(),
            native_session_id: None,
            model_id: Some("gpt-5".into()),
            started_at: now_ms - 500,
            completed_at: now_ms,
            duration_ms: Some(500),
            input_tokens: 2_000,
            output_tokens: 1_000,
            cache_read_tokens: 0,
            cache_write_tokens: 0,
            reasoning_tokens: 0,
            reported_cost_nanodollars: Some(150_000_000),
        })
        .await
        .unwrap();

    // Workspace-scoped aggregation isolates WS-A from WS-B cleanly.
    let ws_a_all = runtime
        .get_usage_dashboard_at(
            UsageDashboardQuery {
                date_range: UsageDateRange::All,
                workspace_id: Some(ws_a.id),
                thread_limit: None,
            },
            now_ms,
        )
        .await
        .unwrap();
    assert_eq!(ws_a_all.summary.total_turns, 2);
    assert_eq!(ws_a_all.summary.tokens.total_tokens, 6_500);
    assert_eq!(
        ws_a_all.summary.cost.total_priced_cost_nanodollars,
        Some(350_000_000)
    );

    // `[start_ms, end_ms)` Today range excludes 2-day-old turn while preserving heatmap.
    let ws_a_today = runtime
        .get_usage_dashboard_at(
            UsageDashboardQuery {
                date_range: UsageDateRange::Today,
                workspace_id: Some(ws_a.id),
                thread_limit: None,
            },
            now_ms,
        )
        .await
        .unwrap();
    assert_eq!(ws_a_today.summary.total_turns, 1);
    assert_eq!(ws_a_today.summary.tokens.total_tokens, 1_500);
    assert_eq!(ws_a_today.heatmap_days.len(), 2);

    let ws_b_today = runtime
        .get_usage_dashboard_at(
            UsageDashboardQuery {
                date_range: UsageDateRange::Today,
                workspace_id: Some(ws_b.id),
                thread_limit: None,
            },
            now_ms,
        )
        .await
        .unwrap();
    assert_eq!(ws_b_today.summary.total_turns, 1);
    assert_eq!(ws_b_today.summary.tokens.total_tokens, 3_000);

    let global_today = runtime
        .get_usage_dashboard_at(
            UsageDashboardQuery {
                date_range: UsageDateRange::Today,
                workspace_id: None,
                thread_limit: None,
            },
            now_ms,
        )
        .await
        .unwrap();
    assert_eq!(global_today.summary.total_turns, 2);
    assert_eq!(global_today.summary.tokens.total_tokens, 4_500);

    runtime.shutdown().await;
}

/// Mutable in-memory `ProviderInstanceResolver` supplying live pricing policies for integration tests.
struct MutablePricingPolicyResolver {
    policies: std::sync::RwLock<
        std::collections::HashMap<String, pamu_provider_api::InstancePricingPolicy>,
    >,
}

impl MutablePricingPolicyResolver {
    fn new(
        policies: std::collections::HashMap<String, pamu_provider_api::InstancePricingPolicy>,
    ) -> Self {
        Self {
            policies: std::sync::RwLock::new(policies),
        }
    }

    fn set_policy(&self, instance_id: &str, policy: pamu_provider_api::InstancePricingPolicy) {
        self.policies
            .write()
            .unwrap()
            .insert(instance_id.to_string(), policy);
    }
}

impl pamu_provider_api::ProviderInstanceResolver for MutablePricingPolicyResolver {
    fn resolve(
        &self,
        instance_id: &str,
    ) -> Result<pamu_provider_api::ResolvedProviderInstance, pamu_provider_api::InstanceResolveError>
    {
        if !self.policies.read().unwrap().contains_key(instance_id) {
            return Err(pamu_provider_api::InstanceResolveError::NotFound(
                instance_id.to_string(),
            ));
        }
        let mut spec = pamu_provider_api::ProviderLaunchSpec::new("claude");
        spec.instance_id = Some(instance_id.to_string());
        Ok(pamu_provider_api::ResolvedProviderInstance {
            instance_id: instance_id.to_string(),
            display_name: instance_id.to_string(),
            accent_color: None,
            enabled: true,
            runtime_launch: pamu_provider_api::ResolvedProviderLaunch::from_spec(spec.clone()),
            sanitized_spec: spec,
        })
    }

    fn exists(&self, instance_id: &str) -> bool {
        self.policies.read().unwrap().contains_key(instance_id)
    }

    fn resolve_pricing_policy(
        &self,
        instance_id: &str,
    ) -> Option<pamu_provider_api::InstancePricingPolicy> {
        self.policies.read().unwrap().get(instance_id).cloned()
    }

    fn list_pricing_policies(
        &self,
    ) -> std::collections::HashMap<String, pamu_provider_api::InstancePricingPolicy> {
        self.policies.read().unwrap().clone()
    }
}

/// Minimal stub adapter recording live turns without external processes.
struct PricingTestAdapter {
    model_id: &'static str,
}

impl pamu_provider_api::ProviderAdapter for PricingTestAdapter {
    fn description(&self) -> pamu_provider_api::ProviderDescription {
        pamu_provider_api::ProviderDescription {
            id: "claude",
            name: "Claude Stub",
            supports_server_url: false,
            capabilities: pamu_provider_api::ProviderCapabilities::default(),
        }
    }

    fn probe(
        &self,
        _settings: pamu_provider_api::ResolvedProviderLaunch,
    ) -> pamu_provider_api::ProviderFuture<pamu_provider_api::ProviderStatus> {
        Box::pin(async {
            pamu_provider_api::ProviderStatus::available(
                "1.0",
                None,
                pamu_provider_api::ProviderAuthStatus::Unknown { detail: None },
            )
        })
    }

    fn connect(
        &self,
        _context: pamu_provider_api::SessionContext,
    ) -> pamu_provider_api::ProviderFuture<
        Result<pamu_provider_api::ProviderSession, pamu_provider_api::ProviderError>,
    > {
        let model_id = self.model_id;
        Box::pin(async move {
            let (cmd_tx, mut cmd_rx) = tokio::sync::mpsc::channel(8);
            let (evt_tx, evt_rx) = tokio::sync::mpsc::channel(16);
            tokio::spawn(async move {
                while let Some(cmd) = cmd_rx.recv().await {
                    if matches!(cmd, pamu_provider_api::ProviderCommand::Shutdown) {
                        break;
                    }
                    if let pamu_provider_api::ProviderCommand::Start { turn_id, .. } = cmd {
                        let _ = evt_tx
                            .send(pamu_provider_api::ProviderEvent::TurnStarted { turn_id })
                            .await;
                        let _ = evt_tx
                            .send(pamu_provider_api::ProviderEvent::TurnUsageRecorded {
                                turn_id,
                                usage: pamu_provider_api::TurnUsageReport {
                                    model_id: Some(model_id.to_string()),
                                    input_tokens: 1_000,
                                    output_tokens: 500,
                                    cache_read_tokens: 0,
                                    cache_write_tokens: 0,
                                    reasoning_tokens: 0,
                                    provider_reported_cost_usd: None,
                                    duration_ms: Some(100),
                                },
                            })
                            .await;
                        let _ = evt_tx
                            .send(pamu_provider_api::ProviderEvent::TurnFinished {
                                turn_id,
                                status: pamu_provider_api::TurnStatus::Completed,
                                error: None,
                                failure: None,
                            })
                            .await;
                    }
                }
            });
            Ok(pamu_provider_api::ProviderSession {
                commands: cmd_tx,
                events: evt_rx,
            })
        })
    }
}

/// Verifies end-to-end 4-level override priority across dashboard, heatmap tail, thread summary,
/// and call trace, and guarantees already-frozen `usage_daily_rollups` are never retroactively mutated.
#[tokio::test]
async fn instance_pricing_overrides_plumb_all_query_paths_and_never_mutate_frozen_rollups() {
    use pamu_agent_runtime::{RuntimeOptions, model::CreateThread, usage::UsagePolicy};
    use pamu_provider_api::{
        CustomModelConfig, CustomModelPricing, InstancePricingPolicy, ProviderLaunchSpec,
    };

    let dir = tempdir().expect("tempdir");
    let db_path = dir.path().join("agent.sqlite3");
    let ws_dir = dir.path().join("ws");
    std::fs::create_dir_all(&ws_dir).unwrap();
    let cache_path = dir.path().join("cache").join(MODEL_PRICING_CACHE_FILENAME);
    std::fs::create_dir_all(cache_path.parent().unwrap()).unwrap();
    std::fs::write(
        &cache_path,
        serde_json::to_vec(&serde_json::json!({
            "synced_at_ms": 1_765_000_000_000_i64,
            "source_url": "https://models.dev/api.json",
            "models": {
                "claude-sonnet-4": {
                    "input_nanodollars_per_million": 3_000_000_000_i64,
                    "output_nanodollars_per_million": 15_000_000_000_i64,
                    "cache_read_nanodollars_per_million": 300_000_000_i64
                }
            }
        }))
        .unwrap(),
    )
    .unwrap();

    let mut initial_policies = std::collections::HashMap::new();
    // 20%-cost relay instance (0.2x = 2_000 bps).
    initial_policies.insert(
        "claude-relay".to_string(),
        InstancePricingPolicy {
            cost_multiplier_bps: Some(2_000),
            custom_models: Vec::new(),
            is_loopback_endpoint: false,
        },
    );
    // Free channel reporting official list cost that MUST settle to $0.
    initial_policies.insert(
        "claude-free".to_string(),
        InstancePricingPolicy {
            cost_multiplier_bps: None,
            custom_models: vec![CustomModelConfig {
                id: "claude-sonnet-4".into(),
                pricing: CustomModelPricing::Free,
                ..Default::default()
            }],
            is_loopback_endpoint: false,
        },
    );
    // Custom rates + 0.5x multiplier overriding reported cost.
    initial_policies.insert(
        "claude-custom".to_string(),
        InstancePricingPolicy {
            cost_multiplier_bps: Some(5_000),
            custom_models: vec![CustomModelConfig {
                id: "private-sonnet".into(),
                pricing: CustomModelPricing::Custom {
                    input_nanodollars_per_million: 4_000_000_000,
                    output_nanodollars_per_million: 20_000_000_000,
                    cache_read_nanodollars_per_million: Some(400_000_000),
                    cache_write_nanodollars_per_million: None,
                },
                ..Default::default()
            }],
            is_loopback_endpoint: false,
        },
    );
    let resolver = Arc::new(MutablePricingPolicyResolver::new(initial_policies));

    let runtime =
        pamu_agent_runtime::RuntimeBuilder::new(
            &db_path,
            [Arc::new(PricingTestAdapter {
                model_id: "claude-sonnet-4",
            })
                as Arc<dyn pamu_provider_api::ProviderAdapter>],
        )
        .runtime_options(RuntimeOptions {
            usage: UsagePolicy {
                raw_retention_days: 90,
                raw_max_rows: 1_000,
                thread_ranking_limit: 100,
            },
            ..RuntimeOptions::default()
        })
        .instance_resolver(
            Arc::clone(&resolver) as Arc<dyn pamu_provider_api::ProviderInstanceResolver>
        )
        .pricing_catalog_service(Arc::new(PricingCatalogService::with_config(
            cache_path,
            "http://127.0.0.1:1/unused".into(),
            64 * 1024,
            86_400_000,
            60_000,
            Duration::from_secs(1),
        )))
        .build()
        .expect("open runtime");

    let relay_thread = runtime
        .create_thread(CreateThread {
            workspace: ws_dir.clone(),
            worktree_path: None,
            worktree_branch: None,
            worktree_strategy: None,
            provider: ProviderLaunchSpec::new("claude"),
            instance_id: Some("claude-relay".into()),
            permission_mode: None,
            model_id: None,
            reasoning_effort: None,
            side_chat_parent_thread_id: None,
        })
        .await
        .expect("relay thread");

    let now_ms = 1_765_022_400_000_i64;
    let day_ms = 86_400_000_i64;

    // 1. Relay turn today with reported $1.00 -> settles to $0.20 (200M) Estimated.
    let relay_today_turn = Uuid::new_v4();
    runtime
        .record_usage(NewUsageRecordInput {
            turn_id: relay_today_turn,
            thread_id: Some(relay_thread.id),
            workspace_id: relay_thread.workspace_id,
            thread_title_snapshot: Some("Relay Today".into()),
            instance_id: Some("claude-relay".into()),
            provider: "claude".into(),
            native_session_id: None,
            model_id: Some("claude-sonnet-4".into()),
            started_at: now_ms - 1_000,
            completed_at: now_ms,
            duration_ms: Some(1_000),
            input_tokens: 100_000,
            output_tokens: 10_000,
            cache_read_tokens: 100_000,
            cache_write_tokens: 0,
            reasoning_tokens: 0,
            reported_cost_nanodollars: Some(1_000_000_000),
        })
        .await
        .unwrap();

    // 2. Relay turn 10 days ago (falls into heatmap tail when querying Today!) with reported $1.00 -> $0.20.
    runtime
        .record_usage(NewUsageRecordInput {
            turn_id: Uuid::new_v4(),
            thread_id: None,
            workspace_id: relay_thread.workspace_id,
            thread_title_snapshot: Some("Relay Heatmap Tail".into()),
            instance_id: Some("claude-relay".into()),
            provider: "claude".into(),
            native_session_id: None,
            model_id: Some("claude-sonnet-4".into()),
            started_at: now_ms - 10 * day_ms - 1_000,
            completed_at: now_ms - 10 * day_ms,
            duration_ms: Some(1_000),
            input_tokens: 100_000,
            output_tokens: 10_000,
            cache_read_tokens: 0,
            cache_write_tokens: 0,
            reasoning_tokens: 0,
            reported_cost_nanodollars: Some(1_000_000_000),
        })
        .await
        .unwrap();

    // 3. Relay turn 100 days ago (>90d retention) -> will freeze into `usage_daily_rollups` at 0.2x ($0.20).
    runtime
        .record_usage(NewUsageRecordInput {
            turn_id: Uuid::new_v4(),
            thread_id: None,
            workspace_id: relay_thread.workspace_id,
            thread_title_snapshot: Some("Relay Old Rollup".into()),
            instance_id: Some("claude-relay".into()),
            provider: "claude".into(),
            native_session_id: None,
            model_id: Some("claude-sonnet-4".into()),
            started_at: now_ms - 100 * day_ms - 1_000,
            completed_at: now_ms - 100 * day_ms,
            duration_ms: Some(1_000),
            input_tokens: 100_000,
            output_tokens: 10_000,
            cache_read_tokens: 0,
            cache_write_tokens: 0,
            reasoning_tokens: 0,
            reported_cost_nanodollars: Some(1_000_000_000),
        })
        .await
        .unwrap();

    // 4. Free channel turn today reporting $2.00 -> settles to $0 Estimated.
    runtime
        .record_usage(NewUsageRecordInput {
            turn_id: Uuid::new_v4(),
            thread_id: None,
            workspace_id: relay_thread.workspace_id,
            thread_title_snapshot: Some("Free Channel".into()),
            instance_id: Some("claude-free".into()),
            provider: "claude".into(),
            native_session_id: None,
            model_id: Some("claude-sonnet-4".into()),
            started_at: now_ms - 500,
            completed_at: now_ms,
            duration_ms: Some(500),
            input_tokens: 100_000,
            output_tokens: 10_000,
            cache_read_tokens: 100_000,
            cache_write_tokens: 0,
            reasoning_tokens: 0,
            reported_cost_nanodollars: Some(2_000_000_000),
        })
        .await
        .unwrap();

    // 5. Custom-priced model turn today reporting $9.99 -> settles to custom($4/$20/$0.4) * 0.5x:
    //    base = 0.1M*$4 + 0.01M*$20 + 0.1M*$0.4 = $0.64 -> 0.5x = $0.32 (320M), savings = 0.1M*$3.6 * 0.5 = 180M.
    runtime
        .record_usage(NewUsageRecordInput {
            turn_id: Uuid::new_v4(),
            thread_id: None,
            workspace_id: relay_thread.workspace_id,
            thread_title_snapshot: Some("Custom Channel".into()),
            instance_id: Some("claude-custom".into()),
            provider: "claude".into(),
            native_session_id: None,
            model_id: Some("private-sonnet".into()),
            started_at: now_ms - 300,
            completed_at: now_ms,
            duration_ms: Some(300),
            input_tokens: 100_000,
            output_tokens: 10_000,
            cache_read_tokens: 100_000,
            cache_write_tokens: 0,
            reasoning_tokens: 0,
            reported_cost_nanodollars: Some(9_990_000_000),
        })
        .await
        .unwrap();

    // Verify Today dashboard + heatmap tail both apply instance overrides cleanly.
    let today_dash = runtime
        .get_usage_dashboard_at(
            UsageDashboardQuery {
                date_range: UsageDateRange::Today,
                workspace_id: None,
                thread_limit: None,
            },
            now_ms,
        )
        .await
        .unwrap();
    // Today = relay ($0.20) + free ($0) + custom ($0.32) = $0.52 (520_000_000).
    assert_eq!(
        today_dash.summary.cost.confidence,
        CostConfidence::Estimated
    );
    assert_eq!(
        today_dash.summary.cost.total_priced_cost_nanodollars,
        Some(520_000_000)
    );
    // Cache savings today = relay (270M * 0.2 = 54M) + free (0) + custom (180M) = 234M.
    assert_eq!(
        today_dash.summary.cost.cache_savings_nanodollars,
        234_000_000
    );
    // Heatmap tail day (10 days ago) MUST have relay override applied ($0.20, Estimated), not $1.00 Known!
    let ten_day_tile = today_dash
        .heatmap_days
        .iter()
        .find(|d| d.turns == 1 && d.total_priced_cost_nanodollars == Some(200_000_000))
        .expect("heatmap tail day must apply instance multiplier");
    assert_eq!(ten_day_tile.cost_confidence, CostConfidence::Estimated);

    // Verify single-thread usage summary & call trace apply `instance_id` override.
    let thread_summary = runtime
        .get_thread_usage_summary(relay_thread.id)
        .await
        .unwrap();
    assert_eq!(thread_summary.cost.confidence, CostConfidence::Estimated);
    assert_eq!(
        thread_summary.cost.total_priced_cost_nanodollars,
        Some(200_000_000)
    );
    let trace = runtime.get_thread_trace(relay_thread.id).await.unwrap();
    assert_eq!(
        trace.usage_summary.cost.total_priced_cost_nanodollars,
        Some(200_000_000)
    );

    // Freeze the 100-day-old relay turn into `usage_daily_rollups` at 0.2x ($0.20 = 200M).
    let outcome = runtime.run_usage_rollup_now(now_ms).await.unwrap();
    assert_eq!(outcome.rolled_up_records, 1);
    assert_eq!(outcome.upserted_rollup_buckets, 1);

    // Now change `claude-relay` multiplier from 0.2x (2_000 bps) to 0.5x (5_000 bps).
    resolver.set_policy(
        "claude-relay",
        InstancePricingPolicy {
            cost_multiplier_bps: Some(5_000),
            custom_models: Vec::new(),
            is_loopback_endpoint: false,
        },
    );

    // Raw records (today + 10d ago) immediately recompute to 0.5x ($0.50 each),
    // while frozen rollup (100d ago) stays immutable at $0.20!
    let after_change = runtime
        .get_usage_dashboard_at(
            UsageDashboardQuery {
                date_range: UsageDateRange::All,
                workspace_id: None,
                thread_limit: None,
            },
            now_ms,
        )
        .await
        .unwrap();
    assert_eq!(after_change.rollup_row_count, 1);
    // Expected total = relay today ($0.50) + relay 10d ($0.50) + FROZEN relay 100d ($0.20)
    //                + free ($0) + custom ($0.32) = $1.52 (1_520_000_000).
    assert_eq!(
        after_change.summary.cost.total_priced_cost_nanodollars,
        Some(1_520_000_000)
    );
    let frozen_day = after_change
        .daily_series
        .first()
        .expect("oldest day is frozen rollup");
    assert_eq!(
        frozen_day.cost.total_priced_cost_nanodollars,
        Some(200_000_000)
    );

    runtime.shutdown().await;
}

/// Verifies gzip-compressed remote pricing catalog fetch and proves explicitly `free` models and
/// local loopback endpoints suppress futile unpriced catalog refetches on live turns and queries.
#[tokio::test]
async fn pricing_catalog_supports_gzip_and_suppresses_futile_refetches_for_free_and_loopback() {
    use pamu_agent_runtime::model::CreateThread;
    use pamu_provider_api::{
        CustomModelConfig, CustomModelPricing, InstancePricingPolicy, PRICING_FETCH_TIMEOUT_SECS,
        ProviderLaunchSpec, TurnInput, TurnStatus,
    };

    assert_eq!(PRICING_FETCH_TIMEOUT_SECS, 60);

    // Valid RFC 1952 gzip payload for:
    // `{"anthropic":{"models":{"claude-sonnet-4":{"cost":{"input":3.0,"output":15.0,"cache_read":0.3}}}}}`
    const GZIP_CATALOG_JSON: &[u8] = &[
        0x1f, 0x8b, 0x08, 0x00, 0x00, 0x00, 0x00, 0x00, 0x04, 0x00, 0x1d, 0x88, 0x41, 0x0e, 0x80,
        0x20, 0x0c, 0x04, 0xff, 0xd2, 0xb3, 0x10, 0x0c, 0x7a, 0xe1, 0x33, 0x86, 0x94, 0x26, 0x90,
        0x20, 0x25, 0x50, 0x4e, 0xc4, 0xbf, 0x2b, 0xee, 0x65, 0x66, 0x76, 0x82, 0x2f, 0x12, 0x1b,
        0xd7, 0x84, 0xe0, 0x26, 0xdc, 0x1c, 0x28, 0xf7, 0x65, 0x98, 0xfd, 0x08, 0xa4, 0x3a, 0x97,
        0x42, 0xa2, 0x8e, 0xff, 0xe2, 0x2e, 0x8b, 0xa9, 0xd4, 0xf1, 0x89, 0xd5, 0x66, 0x03, 0x1e,
        0xf2, 0xc7, 0x7e, 0xae, 0x42, 0x8f, 0x91, 0xae, 0x46, 0x3e, 0x80, 0x33, 0xda, 0x3e, 0x6b,
        0x2f, 0x8b, 0x1e, 0x90, 0x18, 0x62, 0x00, 0x00, 0x00,
    ];

    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let addr = listener.local_addr().expect("addr");
    let saw_gzip_header = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let saw_gzip_clone = Arc::clone(&saw_gzip_header);
    let hits = Arc::new(AtomicUsize::new(0));
    let hits_clone = Arc::clone(&hits);
    tokio::spawn(async move {
        while let Ok((mut socket, _)) = listener.accept().await {
            hits_clone.fetch_add(1, Ordering::SeqCst);
            let saw_flag = Arc::clone(&saw_gzip_clone);
            tokio::spawn(async move {
                let mut req_buf = [0u8; 2048];
                let n = socket.read(&mut req_buf).await.unwrap_or(0);
                let req_text = String::from_utf8_lossy(&req_buf[..n]).to_ascii_lowercase();
                if req_text.contains("accept-encoding:") && req_text.contains("gzip") {
                    saw_flag.store(true, Ordering::SeqCst);
                }
                let header = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Encoding: gzip\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                    GZIP_CATALOG_JSON.len()
                );
                let _ = socket.write_all(header.as_bytes()).await;
                let _ = socket.write_all(GZIP_CATALOG_JSON).await;
                let _ = socket.shutdown().await;
            });
        }
    });

    let dir = tempdir().expect("tempdir");
    let gzip_cache = dir.path().join("cache").join("gzip-pricing.json");
    let gzip_service = PricingCatalogService::with_config(
        gzip_cache,
        format!("http://{addr}/api.json"),
        64 * 1024,
        86_400_000,
        60_000,
        Duration::from_secs(5),
    );
    let synced = gzip_service.sync(true).await;
    assert!(
        saw_gzip_header.load(Ordering::SeqCst),
        "reqwest client must advertise Accept-Encoding: gzip"
    );
    assert_eq!(synced.model_count, 2);
    assert!(synced.last_error.is_none());

    // Now test live turns on `free` and `loopback` instances against a fresh unsynced service.
    let (unused_url, refetch_hits) = spawn_http_mock(|_| (500, b"should not fetch".to_vec())).await;
    let mut policies = std::collections::HashMap::new();
    policies.insert(
        "free-inst".to_string(),
        InstancePricingPolicy {
            cost_multiplier_bps: None,
            custom_models: vec![CustomModelConfig {
                id: "local-free-model".into(),
                pricing: CustomModelPricing::Free,
                ..Default::default()
            }],
            is_loopback_endpoint: false,
        },
    );
    policies.insert(
        "loopback-inst".to_string(),
        InstancePricingPolicy {
            cost_multiplier_bps: None,
            custom_models: Vec::new(),
            is_loopback_endpoint: true,
        },
    );
    let resolver = Arc::new(MutablePricingPolicyResolver::new(policies));
    let ws_dir = dir.path().join("ws-suppress");
    std::fs::create_dir_all(&ws_dir).unwrap();
    let runtime = pamu_agent_runtime::RuntimeBuilder::new(
        dir.path().join("suppress.sqlite3"),
        [Arc::new(PricingTestAdapter {
            model_id: "local-free-model",
        }) as Arc<dyn pamu_provider_api::ProviderAdapter>],
    )
    .instance_resolver(resolver as Arc<dyn pamu_provider_api::ProviderInstanceResolver>)
    .pricing_catalog_service(Arc::new(PricingCatalogService::with_config(
        dir.path().join("cache").join("unsynced.json"),
        unused_url,
        64 * 1024,
        86_400_000,
        60_000,
        Duration::from_secs(5),
    )))
    .build()
    .expect("open runtime");

    for (instance_id, expected_confidence, expected_cost) in [
        ("free-inst", CostConfidence::Estimated, Some(0)),
        ("loopback-inst", CostConfidence::Unknown, None),
    ] {
        let thread = runtime
            .create_thread(CreateThread {
                workspace: ws_dir.clone(),
                worktree_path: None,
                worktree_branch: None,
                worktree_strategy: None,
                provider: ProviderLaunchSpec::new("claude"),
                instance_id: Some(instance_id.into()),
                permission_mode: None,
                model_id: None,
                reasoning_effort: None,
                side_chat_parent_thread_id: None,
            })
            .await
            .unwrap();
        let turn_id = Uuid::new_v4();
        runtime
            .send_turn(
                thread.id,
                turn_id,
                TurnInput {
                    prompt: "hello".into(),
                    ..TurnInput::default()
                },
            )
            .await
            .unwrap();
        assert_eq!(
            crate::common::wait_turn_terminal(&runtime, thread.id, turn_id).await,
            TurnStatus::Completed
        );
        let summary = runtime.get_thread_usage_summary(thread.id).await.unwrap();
        assert_eq!(summary.cost.confidence, expected_confidence);
        assert_eq!(summary.cost.total_priced_cost_nanodollars, expected_cost);
        let trace = runtime.get_thread_trace(thread.id).await.unwrap();
        assert_eq!(trace.usage_summary.cost.confidence, expected_confidence);
    }

    let dashboard = runtime
        .get_usage_dashboard(UsageDashboardQuery {
            date_range: UsageDateRange::All,
            workspace_id: None,
            thread_limit: None,
        })
        .await
        .unwrap();
    assert_eq!(dashboard.summary.total_turns, 2);
    assert_eq!(dashboard.summary.cost.estimated_cost_turns, 1);
    assert_eq!(dashboard.summary.cost.unknown_cost_turns, 1);
    assert_eq!(
        dashboard.summary.cost.total_priced_cost_nanodollars,
        Some(0)
    );

    tokio::time::sleep(Duration::from_millis(80)).await;
    assert_eq!(
        refetch_hits.load(Ordering::SeqCst),
        0,
        "free models and loopback endpoints must not trigger futile remote catalog refetches"
    );

    runtime.shutdown().await;
}

/// Verifies `get_usage_dashboard` suppresses expired-catalog refetches when only `free` and
/// loopback records exist, while triggering 24h TTL refresh when catalog-priced remote records exist.
#[tokio::test]
async fn get_usage_dashboard_refreshes_expired_catalog_for_remote_records_while_suppressing_free_and_loopback()
 {
    use pamu_provider_api::{CustomModelConfig, CustomModelPricing, InstancePricingPolicy};

    let dir = tempdir().expect("tempdir");
    let cache_path = dir.path().join("cache").join(MODEL_PRICING_CACHE_FILENAME);
    std::fs::create_dir_all(cache_path.parent().unwrap()).unwrap();

    let now_ms = pamu_agent_runtime::now_epoch_millis();
    let expired_synced_at_ms = now_ms - 25 * 60 * 60 * 1_000;
    std::fs::write(
        &cache_path,
        serde_json::to_vec(&serde_json::json!({
            "synced_at_ms": expired_synced_at_ms,
            "source_url": "https://models.dev/api.json",
            "models": {
                "claude-sonnet-4": {
                    "input_nanodollars_per_million": 3_000_000_000_i64,
                    "output_nanodollars_per_million": 15_000_000_000_i64
                }
            }
        }))
        .unwrap(),
    )
    .unwrap();

    let updated_catalog = serde_json::to_vec(&serde_json::json!({
        "anthropic": {
            "id": "anthropic",
            "models": {
                "claude-sonnet-4": {
                    "id": "claude-sonnet-4",
                    "cost": { "input": 4.0, "output": 20.0 }
                }
            }
        }
    }))
    .unwrap();
    let (mock_url, hits) = spawn_http_mock(move |_| (200, updated_catalog.clone())).await;

    let mut policies = std::collections::HashMap::new();
    policies.insert(
        "free-inst".to_string(),
        InstancePricingPolicy {
            cost_multiplier_bps: None,
            custom_models: vec![CustomModelConfig {
                id: "claude-sonnet-4".into(),
                pricing: CustomModelPricing::Free,
                ..Default::default()
            }],
            is_loopback_endpoint: false,
        },
    );
    policies.insert(
        "loopback-inst".to_string(),
        InstancePricingPolicy {
            cost_multiplier_bps: None,
            custom_models: Vec::new(),
            is_loopback_endpoint: true,
        },
    );
    policies.insert(
        "remote-catalog-inst".to_string(),
        InstancePricingPolicy {
            cost_multiplier_bps: None,
            custom_models: Vec::new(),
            is_loopback_endpoint: false,
        },
    );
    let resolver = Arc::new(MutablePricingPolicyResolver::new(policies));

    let runtime = pamu_agent_runtime::RuntimeBuilder::new(dir.path().join("ttl.sqlite3"), [])
        .instance_resolver(resolver as Arc<dyn pamu_provider_api::ProviderInstanceResolver>)
        .pricing_catalog_service(Arc::new(PricingCatalogService::with_config(
            cache_path,
            mock_url,
            64 * 1024,
            24 * 60 * 60 * 1_000,
            60_000,
            Duration::from_secs(5),
        )))
        .build()
        .expect("open runtime");

    // 1. Only `free` and `loopback` records must trigger 0 catalog refetches even when cache is >24h old.
    for (instance_id, model_id) in [
        ("free-inst", "claude-sonnet-4"),
        ("loopback-inst", "ollama/qwen-32b"),
    ] {
        runtime
            .record_usage(NewUsageRecordInput {
                turn_id: Uuid::new_v4(),
                thread_id: None,
                workspace_id: None,
                thread_title_snapshot: Some(instance_id.into()),
                instance_id: Some(instance_id.into()),
                provider: "claude".into(),
                native_session_id: None,
                model_id: Some(model_id.into()),
                started_at: now_ms - 1_000,
                completed_at: now_ms,
                duration_ms: Some(1_000),
                input_tokens: 1_000_000,
                output_tokens: 0,
                cache_read_tokens: 0,
                cache_write_tokens: 0,
                reasoning_tokens: 0,
                reported_cost_nanodollars: None,
            })
            .await
            .unwrap();
    }

    let before_remote = runtime
        .get_usage_dashboard(UsageDashboardQuery {
            date_range: UsageDateRange::All,
            workspace_id: None,
            thread_limit: None,
        })
        .await
        .unwrap();
    assert_eq!(before_remote.summary.total_turns, 2);
    tokio::time::sleep(Duration::from_millis(80)).await;
    assert_eq!(
        hits.load(Ordering::SeqCst),
        0,
        "expired catalog must not refetch when only free and loopback records exist"
    );

    // 2. Adding a catalog-priced remote record (present in expired cache -> Estimated, not Unknown)
    //    must trigger the 24h TTL background refresh on `get_usage_dashboard`.
    runtime
        .record_usage(NewUsageRecordInput {
            turn_id: Uuid::new_v4(),
            thread_id: None,
            workspace_id: None,
            thread_title_snapshot: Some("Remote Catalog Turn".into()),
            instance_id: Some("remote-catalog-inst".into()),
            provider: "claude".into(),
            native_session_id: None,
            model_id: Some("claude-sonnet-4".into()),
            started_at: now_ms - 500,
            completed_at: now_ms,
            duration_ms: Some(500),
            input_tokens: 1_000_000,
            output_tokens: 0,
            cache_read_tokens: 0,
            cache_write_tokens: 0,
            reasoning_tokens: 0,
            reported_cost_nanodollars: None,
        })
        .await
        .unwrap();

    let first_remote = runtime
        .get_usage_dashboard(UsageDashboardQuery {
            date_range: UsageDateRange::All,
            workspace_id: None,
            thread_limit: None,
        })
        .await
        .unwrap();
    assert_eq!(
        first_remote.summary.cost.total_priced_cost_nanodollars,
        Some(3_000_000_000)
    );

    let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
    let mut refreshed_cost = None;
    while tokio::time::Instant::now() < deadline {
        let dash = runtime
            .get_usage_dashboard(UsageDashboardQuery {
                date_range: UsageDateRange::All,
                workspace_id: None,
                thread_limit: None,
            })
            .await
            .unwrap();
        if dash.pricing_status.synced_at_ms > Some(expired_synced_at_ms) {
            refreshed_cost = dash.summary.cost.total_priced_cost_nanodollars;
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert_eq!(
        hits.load(Ordering::SeqCst),
        1,
        "expired catalog must refresh once on get_usage_dashboard for catalog-priced remote records"
    );
    assert_eq!(
        refreshed_cost,
        Some(4_000_000_000),
        "refreshed catalog rate ($4/1M) must apply after 24h TTL refresh"
    );

    runtime.shutdown().await;
}

/// Verifies first-party vendor pricing precedence extends across all mainstream model vendors
/// (DeepSeek, xAI, Mistral, Zhipu, Moonshot, MiniMax, Alibaba/Qwen, Cohere, Perplexity, etc.)
/// regardless of JSON key order, preventing aggregator/reseller or foreign-prefixed entries from
/// shadowing canonical first-party rates while preserving aggregator-qualified lookups.
#[test]
fn first_party_pricing_precedence_beats_aggregators_for_all_mainstream_vendors() {
    // Place aggregators and foreign-prefixed resellers BEFORE first-party vendors in JSON order.
    let raw = r#"{
        "amazon-bedrock": {
            "models": {
                "mistral-large-latest": { "cost": { "input": 88.0, "output": 188.0 } }
            }
        },
        "deepinfra": {
            "models": {
                "deepseek-ai/deepseek-r1": { "cost": { "input": 77.0, "output": 177.0 } },
                "qwen/qwen3-coder-plus": { "cost": { "input": 66.0, "output": 166.0 } }
            }
        },
        "nvidia": {
            "models": {
                "deepseek-ai/deepseek-r1": { "cost": { "input": 55.0, "output": 155.0 } },
                "nemotron-ultra-253b": { "cost": { "input": 0.6, "output": 1.8 } }
            }
        },
        "openrouter": {
            "models": {
                "deepseek/deepseek-chat": { "cost": { "input": 99.0, "output": 199.0 } },
                "x-ai/grok-4": { "cost": { "input": 95.0, "output": 195.0 } },
                "z-ai/glm-4.5": { "cost": { "input": 91.0, "output": 191.0 } },
                "moonshotai/kimi-k2": { "cost": { "input": 92.0, "output": 192.0 } },
                "minimax/minimax-m1": { "cost": { "input": 93.0, "output": 193.0 } },
                "cohere/command-a": { "cost": { "input": 94.0, "output": 194.0 } },
                "perplexity/sonar-pro": { "cost": { "input": 96.0, "output": 196.0 } }
            }
        },
        "moonshotai-cn": {
            "models": {
                "kimi-k2": { "cost": { "input": 1.2, "output": 3.6 } },
                "kimi-k2-turbo": { "cost": { "input": 2.4, "output": 7.2 } }
            }
        },
        "togetherai": {
            "models": {
                "moonshotai/kimi-k2-turbo": { "cost": { "input": 50.0, "output": 100.0 } }
            }
        },
        "deepseek": {
            "models": {
                "deepseek-chat": { "cost": { "input": 0.27, "output": 1.1 } },
                "deepseek-r1": { "cost": { "input": 0.55, "output": 2.19 } }
            }
        },
        "xai": {
            "models": {
                "grok-4": { "cost": { "input": 3.0, "output": 15.0 } }
            }
        },
        "mistral": {
            "models": {
                "mistral-large-latest": { "cost": { "input": 2.0, "output": 6.0 } }
            }
        },
        "zhipuai": {
            "models": {
                "glm-4.5": { "cost": { "input": 0.6, "output": 2.2 } }
            }
        },
        "moonshotai": {
            "models": {
                "kimi-k2": { "cost": { "input": 0.6, "output": 2.5 } }
            }
        },
        "minimax": {
            "models": {
                "minimax-m1": { "cost": { "input": 0.4, "output": 2.2 } }
            }
        },
        "alibaba": {
            "models": {
                "qwen3-coder-plus": { "cost": { "input": 1.0, "output": 5.0 } }
            }
        },
        "cohere": {
            "models": {
                "command-a": { "cost": { "input": 2.5, "output": 10.0 } }
            }
        },
        "perplexity": {
            "models": {
                "sonar-pro": { "cost": { "input": 3.0, "output": 15.0 } }
            }
        },
        "fireworks-ai": {
            "models": {
                "deepseek/deepseek-chat": { "cost": { "input": 80.0, "output": 180.0 } },
                "x-ai/grok-4": { "cost": { "input": 81.0, "output": 181.0 } }
            }
        }
    }"#;

    let parsed = parse_models_dev_pricing_json(raw.as_bytes()).expect("parse catalog");

    // Canonical first-party vendors win over preceding AND trailing aggregators/resellers.
    assert_eq!(
        parsed["deepseek-chat"].input_nanodollars_per_million,
        270_000_000
    );
    assert_eq!(
        parsed["deepseek-r1"].input_nanodollars_per_million,
        550_000_000
    );
    assert_eq!(
        parsed["grok-4"].input_nanodollars_per_million,
        3_000_000_000
    );
    assert_eq!(
        parsed["mistral-large-latest"].input_nanodollars_per_million,
        2_000_000_000
    );
    assert_eq!(parsed["glm-4.5"].input_nanodollars_per_million, 600_000_000);
    assert_eq!(parsed["kimi-k2"].input_nanodollars_per_million, 600_000_000);
    assert_eq!(
        parsed["minimax-m1"].input_nanodollars_per_million,
        400_000_000
    );
    assert_eq!(
        parsed["qwen3-coder-plus"].input_nanodollars_per_million,
        1_000_000_000
    );
    assert_eq!(
        parsed["command-a"].input_nanodollars_per_million,
        2_500_000_000
    );
    assert_eq!(
        parsed["sonar-pro"].input_nanodollars_per_million,
        3_000_000_000
    );
    assert_eq!(
        parsed["nemotron-ultra-253b"].input_nanodollars_per_million,
        600_000_000
    );

    // Regional first-party variant beats aggregator when canonical vendor does not list the model,
    // while canonical first-party (`moonshotai`) beats regional (`moonshotai-cn`) for `kimi-k2`.
    assert_eq!(
        parsed["kimi-k2-turbo"].input_nanodollars_per_million,
        2_400_000_000
    );

    // Explicit aggregator-qualified key remains intact for users routing explicitly via OpenRouter.
    assert_eq!(
        parsed["openrouter/deepseek/deepseek-chat"].input_nanodollars_per_million,
        99_000_000_000
    );
}
