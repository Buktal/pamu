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
