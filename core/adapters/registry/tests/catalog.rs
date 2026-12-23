//! Catalog acceptance: verifies the converged 6-driver catalog (5 built-ins + 1 generic `acp`),
//! confirms baseline capabilities, accent-color uniqueness, and capability invariants, confirms
//! legacy static ACP vendors are absent, and replays a full protocol round trip through `acp`.

#![allow(clippy::too_many_lines)]

use std::{
    collections::HashSet,
    path::{Path, PathBuf},
    sync::Arc,
};

use pamu_adapter_acp::AcpAdapter;
use pamu_adapters::{ALL_DRIVERS, BUILTIN_DRIVERS, builtin_adapters};
use pamu_provider_api::{
    ALL_PROVIDER_KINDS, ProviderAdapter, ProviderKind, default_builtin_instances,
};
use pamu_runtime_testing::protocol_round_trip;

/// Verifies `builtin_adapters` exposes exactly the 5 built-ins + 1 generic `acp` driver without conflicts.
#[test]
fn catalog_converges_to_five_builtins_and_one_generic_acp_driver() {
    let adapters = builtin_adapters(PathBuf::from("claude-bridge.mjs"));
    let ids: Vec<_> = adapters
        .iter()
        .map(|adapter| adapter.description().id)
        .collect();
    assert_eq!(ids, ALL_DRIVERS);
    assert_eq!(
        BUILTIN_DRIVERS,
        &["claude", "codex", "antigravity", "opencode", "pi"]
    );
    assert_eq!(
        ALL_PROVIDER_KINDS
            .iter()
            .map(|driver| driver.as_str())
            .collect::<Vec<_>>(),
        ALL_DRIVERS
    );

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
        let driver =
            ProviderKind::parse(desc.id).unwrap_or_else(|| panic!("unknown driver id {}", desc.id));
        assert_eq!(
            desc.capabilities,
            driver.baseline_capabilities(),
            "adapter capability baseline drifted for {}",
            desc.id
        );
    }
}

/// Verifies compiled adapters, `pamu-provider-api` baselines, built-in default instances,
/// unique driver accent colors, and capability structural invariants. TypeScript parity with
/// `packages/contracts/constants.ts` is enforced byte-for-byte by `pamu::ipc::tests::export_contracts`.
#[test]
fn cross_end_capabilities_accents_and_builtin_instance_invariants_hold() {
    let adapters = builtin_adapters(PathBuf::from("claude-bridge.mjs"));
    let mut seen_accents = HashSet::new();
    let mut seen_names = HashSet::new();

    for adapter in &adapters {
        let desc = adapter.description();
        let driver = ProviderKind::parse(desc.id).expect("known driver");
        let caps = desc.capabilities;

        assert!(!desc.name.trim().is_empty());
        assert!(
            seen_names.insert(desc.name),
            "duplicate adapter display name: {}",
            desc.name
        );
        assert!(
            seen_accents.insert(driver.default_accent_color()),
            "duplicate default accent color for driver {}",
            desc.id
        );

        // Cross-driver structural capability invariants.
        assert_eq!(
            desc.supports_server_url,
            driver == ProviderKind::OpenCode,
            "only OpenCode supports remote server URLs"
        );
        assert_eq!(
            caps.dynamic_capabilities,
            matches!(driver, ProviderKind::Antigravity | ProviderKind::Acp),
            "only ACP-based drivers declare dynamic_capabilities"
        );
        assert!(caps.text_streaming);
        assert!(caps.interrupt);
        assert!(caps.approval);
        assert!(caps.question);
        if caps.pdf_inline {
            assert!(caps.image_inline, "pdf_inline requires image_inline");
        }
        if caps.image_inline {
            let max_one = caps
                .max_inline_attachment_bytes
                .expect("image_inline requires max_inline_attachment_bytes");
            let max_total = caps
                .max_inline_total_bytes
                .expect("image_inline requires max_inline_total_bytes");
            assert!(max_one > 0 && max_one <= max_total);
        }
        if caps.fork_at_turn {
            assert!(caps.fork_session, "fork_at_turn requires fork_session");
        }
        if caps.subagent_cancel {
            assert!(caps.subagents, "subagent_cancel requires subagents");
        }
        if caps.compact_custom_instructions {
            assert!(caps.compact, "compact_custom_instructions requires compact");
        }
    }

    // Built-in default instances match `BUILTIN_DRIVERS` 1:1 with matching accent colors and configs.
    let defaults = default_builtin_instances();
    assert_eq!(defaults.len(), BUILTIN_DRIVERS.len());
    assert!(!defaults.contains_key("acp"));
    for builtin_id in BUILTIN_DRIVERS {
        let inst = defaults
            .get(*builtin_id)
            .unwrap_or_else(|| panic!("missing built-in instance {builtin_id}"));
        let driver = ProviderKind::parse(builtin_id).unwrap();
        assert!(inst.builtin_default);
        assert!(inst.enabled);
        assert_eq!(inst.provider_kind, driver);
        assert_eq!(inst.config.provider_kind(), driver);
        assert_eq!(inst.accent_color, Some(driver.default_accent_color()));
    }
}

/// Verifies the generic `acp` driver registers cleanly alongside built-ins and passes protocol round-trip.
#[tokio::test]
async fn generic_acp_driver_serves_runtime_and_completes_protocol_round_trip() {
    let folder = tempfile::tempdir().unwrap();
    let assembled = builtin_adapters(PathBuf::from("claude-bridge.mjs"));
    let runtime =
        pamu_agent_runtime::RuntimeBuilder::new(folder.path().join("runtime.sqlite3"), assembled)
            .build()
            .unwrap();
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
    let fixture =
        Path::new(env!("PAMU_WORKSPACE_ROOT")).join("core/adapters/acp/tests/fixtures/acp.js");
    protocol_round_trip(acp, &fixture).await;
}
