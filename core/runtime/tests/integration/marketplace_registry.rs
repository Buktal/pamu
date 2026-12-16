//! Acceptance tests for official ACP Registry strict validation, built-in 5 deduplication,
//! exact size/count bounds (1 MiB / 512 entries), CDN icon allowlisting, and atomic offline caching.

use std::{
    fs,
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
};

use pamu_agent_runtime::{
    AcpRegistryCache, RegistryValidationError,
    host_contracts::{ACP_REGISTRY_MAX_AGENTS, ACP_REGISTRY_MAX_BYTES, MARKETPLACE_CACHE_TTL_MS},
    parse_and_validate_registry, parse_and_validate_registry_for_targets,
    registry_executable_candidates,
};
use serde_json::{Value, json};
use tempfile::tempdir;

/// Builds a minimal valid ACP Registry agent JSON entry for test fixtures.
fn sample_agent(id: &str, version: &str) -> Value {
    json!({
        "id": id,
        "name": format!("Agent {id}"),
        "version": version,
        "description": format!("Description for {id}"),
        "authors": ["Test Author"],
        "license": "Apache-2.0",
        "website": format!("https://example.com/{id}"),
        "repository": format!("https://github.com/example/{id}"),
        "icon": format!("https://cdn.agentclientprotocol.com/icons/{id}.svg"),
        "distribution": {
            "npx": {
                "package": format!("@example/{id}@{version}"),
                "args": ["--acp"]
            }
        }
    })
}

#[test]
fn validates_normal_registry_dedupes_builtins_and_skips_single_malformed_entry() {
    let payload = json!({
        "version": "1.0.0",
        "agents": [
            sample_agent("claude-acp", "1.2.3"),
            sample_agent("codex-acp", "0.9.0"),
            sample_agent("antigravity-acp", "2.0.0"),
            sample_agent("opencode", "2.1.0"),
            sample_agent("pi-acp", "0.5.0"),
            sample_agent("gemini", "0.4.2"),
            {
                "id": "goose",
                "name": "Goose",
                "version": "1.1.0",
                "description": "Binary + uvx agent",
                "icon": "https://evil.example.com/goose.png",
                "distribution": {
                    "uvx": { "package": "goose-acp==1.1.0", "args": ["acp"] },
                    "binary": {
                        "windows-x86_64": {
                            "archive": "https://example.com/goose.zip",
                            "cmd": "./goose.exe",
                            "args": ["acp"]
                        }
                    }
                }
            },
            {
                "id": "../escape",
                "name": "Malicious ID",
                "version": "1.0.0",
                "distribution": { "npx": { "package": "evil@1.0.0" } }
            },
            {
                "id": "bad-version",
                "name": "Bad Version",
                "version": "../1.0",
                "distribution": { "npx": { "package": "bad@1.0.0" } }
            },
            {
                "id": "missing-dist",
                "name": "No Dist",
                "version": "1.0.0",
                "distribution": {}
            }
        ]
    });
    let bytes = serde_json::to_vec(&payload).expect("serialize fixture");
    let parsed = parse_and_validate_registry_for_targets(&bytes, &["windows-x86_64"])
        .expect("registry with malformed entries should still succeed");

    assert_eq!(parsed.version, "1.0.0");
    assert_eq!(parsed.deduped_builtin_count, 5);
    assert_eq!(parsed.skipped_malformed_count, 3);
    assert_eq!(parsed.agents.len(), 2);

    let gemini = &parsed.agents[0];
    assert_eq!(gemini.id, "gemini");
    assert_eq!(
        gemini.icon.as_deref(),
        Some("https://cdn.agentclientprotocol.com/icons/gemini.svg")
    );
    assert_eq!(
        gemini.distribution.npx.as_ref().map(|d| d.package.as_str()),
        Some("@example/gemini")
    );
    assert_eq!(
        gemini
            .distribution
            .npx
            .as_ref()
            .and_then(|d| d.version.as_deref()),
        Some("0.4.2")
    );

    let goose = &parsed.agents[1];
    assert_eq!(goose.id, "goose");
    // Non-CDN icon must be rejected and fall back to None.
    assert_eq!(goose.icon, None);
    assert_eq!(
        goose.distribution.binary.as_ref().map(|b| b.cmd.as_str()),
        Some("./goose.exe")
    );
    assert_eq!(
        registry_executable_candidates(goose),
        vec!["goose", "goose-acp"]
    );
}

#[test]
fn rejects_non_allowlisted_icon_variants_and_accepts_cdn_png_svg() {
    let payload = json!({
        "version": "1.0.0",
        "agents": [
            {
                "id": "valid-png",
                "name": "Valid PNG",
                "version": "1.0.0",
                "icon": "https://cdn.agentclientprotocol.com/v1/icons/ok.PNG",
                "distribution": { "npx": { "package": "valid-png@1.0.0" } }
            },
            {
                "id": "traversal-icon",
                "name": "Traversal",
                "version": "1.0.0",
                "icon": "https://cdn.agentclientprotocol.com/icons/../evil.svg",
                "distribution": { "npx": { "package": "traversal-icon@1.0.0" } }
            },
            {
                "id": "bad-ext-icon",
                "name": "Bad Ext",
                "version": "1.0.0",
                "icon": "https://cdn.agentclientprotocol.com/icons/icon.gif",
                "distribution": { "npx": { "package": "bad-ext-icon@1.0.0" } }
            },
            {
                "id": "http-icon",
                "name": "Plain HTTP",
                "version": "1.0.0",
                "icon": "http://cdn.agentclientprotocol.com/icons/icon.svg",
                "distribution": { "npx": { "package": "http-icon@1.0.0" } }
            }
        ]
    });
    let bytes = serde_json::to_vec(&payload).expect("serialize");
    let parsed = parse_and_validate_registry(&bytes).expect("parse");
    assert_eq!(parsed.agents.len(), 4);
    assert!(parsed.agents[0].icon.is_some());
    assert!(parsed.agents[1].icon.is_none());
    assert!(parsed.agents[2].icon.is_none());
    assert!(parsed.agents[3].icon.is_none());
}

#[test]
fn enforces_exact_one_mib_payload_bound() {
    let base = r#"{"version":"1.0.0","agents":[{"id":"a","name":"A","version":"1.0.0","distribution":{"npx":{"package":"pkg-a@1.0.0"}}}]}"#;
    let exact_padding = ACP_REGISTRY_MAX_BYTES - base.len();
    let mut exact_bytes = Vec::with_capacity(ACP_REGISTRY_MAX_BYTES);
    exact_bytes.extend_from_slice(base.as_bytes());
    exact_bytes.resize(ACP_REGISTRY_MAX_BYTES, b' ');
    assert_eq!(exact_bytes.len(), ACP_REGISTRY_MAX_BYTES);
    assert!(exact_padding > 0);

    let ok = parse_and_validate_registry(&exact_bytes).expect("exact 1 MiB must succeed");
    assert_eq!(ok.agents.len(), 1);

    let mut over_bytes = exact_bytes;
    over_bytes.push(b' ');
    assert_eq!(over_bytes.len(), ACP_REGISTRY_MAX_BYTES + 1);
    let err = parse_and_validate_registry(&over_bytes).expect_err("1 MiB + 1 B must fail");
    assert!(matches!(
        err,
        RegistryValidationError::PayloadTooLarge {
            actual,
            limit
        } if actual == ACP_REGISTRY_MAX_BYTES + 1 && limit == ACP_REGISTRY_MAX_BYTES
    ));
}

#[test]
fn enforces_exact_512_agent_count_bound() {
    let make_registry = |count: usize| -> Vec<u8> {
        let agents: Vec<Value> = (0..count)
            .map(|idx| {
                json!({
                    "id": format!("agent-{idx}"),
                    "name": format!("A{idx}"),
                    "version": "1.0.0",
                    "distribution": { "npx": { "package": format!("a-{idx}@1.0.0") } }
                })
            })
            .collect();
        serde_json::to_vec(&json!({ "version": "1.0.0", "agents": agents })).expect("serialize")
    };

    let exact_512 = make_registry(ACP_REGISTRY_MAX_AGENTS);
    let parsed = parse_and_validate_registry(&exact_512).expect("exact 512 entries must succeed");
    assert_eq!(parsed.agents.len(), ACP_REGISTRY_MAX_AGENTS);

    let over_513 = make_registry(ACP_REGISTRY_MAX_AGENTS + 1);
    let err = parse_and_validate_registry(&over_513).expect_err("513 entries must fail");
    assert!(matches!(
        err,
        RegistryValidationError::TooManyAgents {
            actual,
            limit
        } if actual == ACP_REGISTRY_MAX_AGENTS + 1 && limit == ACP_REGISTRY_MAX_AGENTS
    ));
}

#[tokio::test]
async fn atomic_disk_cache_respects_ttl_offline_fallback_and_preserves_cache_on_invalid_payload() {
    let dir = tempdir().expect("tempdir");
    let cache = AcpRegistryCache::in_data_dir(dir.path());
    let fetch_calls = Arc::new(AtomicUsize::new(0));

    // 1. Cold start offline returns empty entries with stale_offline = true.
    let cold = cache
        .load_or_refresh(false, 1_000, || async {
            Err("network unreachable".to_string())
        })
        .await;
    assert!(cold.entries.is_empty());
    assert!(cold.stale_offline);
    assert!(cold.registry_error.is_some());

    // 2. Successful fetch writes atomic cache with zero leftover .tmp files.
    let valid_bytes = serde_json::to_vec(&json!({
        "version": "1.0.0",
        "agents": [sample_agent("gemini", "0.5.0")]
    }))
    .expect("serialize");
    let calls = Arc::clone(&fetch_calls);
    let bytes_clone = valid_bytes.clone();
    let fresh = cache
        .load_or_refresh(false, 10_000, move || async move {
            calls.fetch_add(1, Ordering::SeqCst);
            Ok(bytes_clone)
        })
        .await;
    assert!(!fresh.stale_offline);
    assert_eq!(fresh.entries.len(), 1);
    assert_eq!(fresh.entries[0].id, "gemini");
    assert_eq!(fetch_calls.load(Ordering::SeqCst), 1);

    let cache_dir = cache.path().parent().expect("cache dir");
    let leftover_tmps: Vec<_> = fs::read_dir(cache_dir)
        .expect("read cache dir")
        .flatten()
        .filter(|entry| entry.file_name().to_string_lossy().contains(".tmp"))
        .collect();
    assert!(
        leftover_tmps.is_empty(),
        "atomic write must leave no .tmp files"
    );

    // 3. Within 10-minute TTL, non-forced load hits disk cache without calling fetcher.
    let calls = Arc::clone(&fetch_calls);
    let hit = cache
        .load_or_refresh(
            false,
            10_000 + MARKETPLACE_CACHE_TTL_MS - 1,
            move || async move {
                calls.fetch_add(1, Ordering::SeqCst);
                Err("should not be called".to_string())
            },
        )
        .await;
    assert!(!hit.stale_offline);
    assert_eq!(hit.entries.len(), 1);
    assert_eq!(fetch_calls.load(Ordering::SeqCst), 1);

    // 4. Forced refresh encountering timeout falls back to valid disk cache and marks stale_offline.
    let calls = Arc::clone(&fetch_calls);
    let offline_fallback = cache
        .load_or_refresh(true, 20_000, move || async move {
            calls.fetch_add(1, Ordering::SeqCst);
            Err("request timed out".to_string())
        })
        .await;
    assert!(offline_fallback.stale_offline);
    assert_eq!(offline_fallback.entries.len(), 1);
    assert_eq!(offline_fallback.entries[0].id, "gemini");
    assert_eq!(fetch_calls.load(Ordering::SeqCst), 2);

    // 5. Invalid/oversized response after TTL rejects replacing disk cache and preserves previous valid entries.
    let oversized = vec![b' '; ACP_REGISTRY_MAX_BYTES + 1];
    let invalid_fallback = cache
        .load_or_refresh(
            false,
            10_000 + MARKETPLACE_CACHE_TTL_MS + 1,
            move || async move { Ok(oversized) },
        )
        .await;
    assert!(invalid_fallback.stale_offline);
    assert!(
        invalid_fallback
            .registry_error
            .as_deref()
            .unwrap_or_default()
            .contains("1 MiB")
    );
    assert_eq!(invalid_fallback.entries.len(), 1);
    assert_eq!(invalid_fallback.entries[0].id, "gemini");
    assert_eq!(
        cache.find_cached_entry("gemini").map(|e| e.version),
        Some("0.5.0".to_string())
    );
}
