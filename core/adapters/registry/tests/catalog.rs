//! Catalog acceptance: verifies the converged 6-driver catalog (5 built-ins + 1 generic `acp`),
//! confirms the deleted 17 hardcoded ACP vendor declarations are absent, and replays a full
//! protocol round trip through the generic `acp` driver.

use std::{path::Path, path::PathBuf, sync::Arc};

use pamu_adapter_acp::AcpAdapter;
use pamu_adapters::{ALL_DRIVERS, BUILTIN_DRIVERS, builtin_adapters};
use pamu_agent_runtime::AgentRuntime;
use pamu_provider_api::{ProviderAdapter, ProviderDriverKind};
use pamu_runtime_testing::protocol_round_trip;

/// Verifies `builtin_adapters` exposes exactly the 5 built-ins + 1 generic `acp` driver without conflicts.
#[test]
fn catalog_converges_to_five_builtins_and_one_generic_acp_driver() {
    let adapters = builtin_adapters(PathBuf::from("claude-bridge.mjs"));
    let mut ids: Vec<_> = adapters
        .iter()
        .map(|adapter| adapter.description().id)
        .collect();
    ids.sort();
    assert_eq!(
        ids,
        vec!["acp", "antigravity", "claude", "codex", "opencode", "pi"]
    );
    assert_eq!(BUILTIN_DRIVERS.len(), 5);
    assert_eq!(ALL_DRIVERS.len(), 6);

    // Ensure deleted legacy 17-vendor ACP entries are completely gone from the runtime registry.
    for removed in ["goose", "gemini", "cursor", "cline", "kilo", "qwen", "kiro"] {
        assert!(
            !ids.contains(&removed),
            "legacy ACP vendor {removed} must be removed"
        );
    }

    // Verify every compiled adapter reports the exact capability baseline defined in `pamu-provider-api`.
    for adapter in &adapters {
        let desc = adapter.description();
        let driver = ProviderDriverKind::parse(desc.id)
            .unwrap_or_else(|| panic!("unknown driver id {}", desc.id));
        assert_eq!(
            desc.capabilities,
            driver.baseline_capabilities(),
            "adapter capability baseline drifted for {}",
            desc.id
        );
    }
}

/// Verifies the generic `acp` driver registers cleanly alongside built-ins and passes protocol round-trip.
#[tokio::test]
async fn generic_acp_driver_serves_runtime_and_completes_protocol_round_trip() {
    let folder = tempfile::tempdir().unwrap();
    let assembled = builtin_adapters(PathBuf::from("claude-bridge.mjs"));
    let runtime = AgentRuntime::open(&folder.path().join("runtime.sqlite3"), assembled).unwrap();
    let ids: Vec<_> = runtime
        .providers()
        .iter()
        .map(|description| description.id)
        .collect();
    assert!(ids.contains(&"acp"));
    assert!(ids.contains(&"antigravity"));
    assert!(ids.contains(&"opencode"));
    drop(runtime);

    // Probing, two-stage interactions, interrupt, and restart recovery complete under generic `acp`.
    let acp: Arc<dyn ProviderAdapter> = Arc::new(AcpAdapter::generic());
    let fixture = Path::new(env!("CARGO_MANIFEST_DIR")).join("../acp/tests/fixtures/acp.js");
    protocol_round_trip(acp, &fixture).await;
}
