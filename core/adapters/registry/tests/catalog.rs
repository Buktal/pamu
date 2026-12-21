//! Catalog acceptance: verifies the converged 6-driver catalog (5 built-ins + 1 generic `acp`),
//! confirms cross-end capability and accent-color parity against `@pamu/contracts`, enforces
//! capability invariants, confirms legacy static ACP vendors are absent, and replays a full
//! protocol round trip through the generic `acp` driver.

#![allow(clippy::too_many_lines)]

use std::{
    collections::{BTreeMap, HashSet},
    fs,
    path::{Path, PathBuf},
    sync::Arc,
};

use pamu_adapter_acp::AcpAdapter;
use pamu_adapters::{ALL_DRIVERS, BUILTIN_DRIVERS, builtin_adapters};
use pamu_agent_runtime::AgentRuntime;
use pamu_provider_api::{
    ALL_DRIVER_KINDS, ProviderAccentColor, ProviderAdapter, ProviderCapabilities,
    ProviderDriverKind, default_builtin_instances,
};
use pamu_runtime_testing::protocol_round_trip;

/// Extracts a generated TypeScript object literal constant from `packages/contracts/constants.ts`
/// and normalizes unquoted JS object keys into valid JSON for cross-end equality checks.
fn parse_ts_object_constant(source: &str, const_name: &str) -> serde_json::Value {
    let marker = format!("export const {const_name}:");
    let start = source
        .find(&marker)
        .unwrap_or_else(|| panic!("missing {const_name} in packages/contracts/constants.ts"));
    let eq_pos = source[start..].find('=').expect("constant assignment `=`") + start;
    let brace_start = source[eq_pos..]
        .find('{')
        .expect("object literal opening `{`")
        + eq_pos;
    let mut depth = 0usize;
    let mut brace_end = None;
    for (offset, ch) in source[brace_start..].char_indices() {
        match ch {
            '{' => depth += 1,
            '}' => {
                depth -= 1;
                if depth == 0 {
                    brace_end = Some(brace_start + offset);
                    break;
                }
            }
            _ => {}
        }
    }
    let raw_obj = &source[brace_start..=brace_end.expect("matching closing `}`")];
    // Convert JS object literal keys (`fooBar:`) and trailing commas into strict JSON.
    let mut json_lines = Vec::new();
    for line in raw_obj.lines() {
        let trimmed = line.trim();
        if let Some((key, rest)) = trimmed.split_once(':')
            && !key.starts_with('"')
            && key
                .chars()
                .all(|ch| ch.is_ascii_alphanumeric() || ch == '_')
        {
            json_lines.push(format!("\"{key}\":{rest}"));
        } else {
            json_lines.push(trimmed.to_string());
        }
    }
    let joined = json_lines.join("\n").replace(",\n}", "\n}");
    serde_json::from_str(&joined)
        .unwrap_or_else(|err| panic!("failed to parse {const_name} as JSON: {err}\n{joined}"))
}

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
        ALL_DRIVER_KINDS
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

/// Verifies cross-end parity between compiled adapters, `pamu-provider-api` baselines, built-in
/// default instances, unique driver accent colors, capability structural invariants, and generated
/// `@pamu/contracts` (`packages/contracts/constants.ts`).
#[test]
fn cross_end_capabilities_accents_and_builtin_instance_invariants_hold() {
    let adapters = builtin_adapters(PathBuf::from("claude-bridge.mjs"));
    let mut seen_accents = HashSet::new();
    let mut seen_names = HashSet::new();

    for adapter in &adapters {
        let desc = adapter.description();
        let driver = ProviderDriverKind::parse(desc.id).expect("known driver");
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
            driver == ProviderDriverKind::OpenCode,
            "only OpenCode supports remote server URLs"
        );
        assert_eq!(
            caps.dynamic_capabilities,
            matches!(
                driver,
                ProviderDriverKind::Antigravity | ProviderDriverKind::Acp
            ),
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
        let driver = ProviderDriverKind::parse(builtin_id).unwrap();
        assert!(inst.builtin_default);
        assert!(inst.enabled);
        assert_eq!(inst.driver, driver);
        assert_eq!(inst.config.driver(), driver);
        assert_eq!(inst.accent_color, Some(driver.default_accent_color()));
    }

    // Cross-end check against generated `packages/contracts/constants.ts`.
    let repo_root = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../..")
        .canonicalize()
        .unwrap();
    let constants_ts =
        fs::read_to_string(repo_root.join("packages/contracts/constants.ts")).unwrap();
    let ts_accents: BTreeMap<ProviderDriverKind, ProviderAccentColor> = serde_json::from_value(
        parse_ts_object_constant(&constants_ts, "DEFAULT_DRIVER_ACCENT_COLOR"),
    )
    .unwrap();
    let ts_caps: BTreeMap<ProviderDriverKind, ProviderCapabilities> = serde_json::from_value(
        parse_ts_object_constant(&constants_ts, "DEFAULT_DRIVER_CAPABILITIES"),
    )
    .unwrap();

    assert_eq!(ts_accents.len(), ALL_DRIVER_KINDS.len());
    assert_eq!(ts_caps.len(), ALL_DRIVER_KINDS.len());
    for adapter in &adapters {
        let desc = adapter.description();
        let driver = ProviderDriverKind::parse(desc.id).unwrap();
        assert_eq!(
            ts_accents.get(&driver).copied(),
            Some(driver.default_accent_color()),
            "TS DEFAULT_DRIVER_ACCENT_COLOR drifted for {}",
            desc.id
        );
        assert_eq!(
            ts_caps.get(&driver).copied(),
            Some(desc.capabilities),
            "TS DEFAULT_DRIVER_CAPABILITIES drifted for {}",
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
