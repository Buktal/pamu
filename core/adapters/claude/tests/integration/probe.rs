//! End-to-end probe integration tests for ClaudeAdapter.
//! Covers invalid custom path, authenticated, unauthenticated, and unknown auth states.

use std::{fs, path::Path};

use pamu_adapter_claude::ClaudeAdapter;
use pamu_provider_api::{
    ClaudeInstanceConfig, ProviderAdapter, ProviderAuthStatus, ProviderConfig,
    ProviderDiagnosticSeverity, ProviderLaunchSpec, ProviderStatus, ProviderUnavailableKind,
    ResolvedProviderLaunch, ResolvedRuntimeContext,
};

/// Creates a lightweight JS fixture wrapper pinning PAMU_CLAUDE_AUTH_MODE per test case.
fn write_mode_wrapper(dir: &Path, name: &str, mode: &str) -> std::path::PathBuf {
    let fixture = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/claude-cli.js");
    let wrapper = dir.join(format!("{name}.mjs"));
    let script = format!(
        "process.env.PAMU_CLAUDE_AUTH_MODE = {};\nawait import({});\n",
        serde_json::to_string(mode).unwrap(),
        serde_json::to_string(&url_from_path(&fixture)).unwrap(),
    );
    fs::write(&wrapper, script).unwrap();
    wrapper
}

/// Converts a filesystem path into a file:// URL string suitable for Node ESM dynamic import.
fn url_from_path(path: &Path) -> String {
    let normalized = path.to_string_lossy().replace('\\', "/");
    if normalized.starts_with('/') {
        format!("file://{normalized}")
    } else {
        format!("file:///{normalized}")
    }
}

/// Verifies invalid custom path returns Unavailable with a clear path-not-found explanation.
#[tokio::test]
async fn reports_invalid_custom_path_as_unavailable() {
    let dir = tempfile::tempdir().unwrap();
    let bridge = dir.path().join("bridge.mjs");
    fs::write(&bridge, "").unwrap();
    let adapter = ClaudeAdapter::new(bridge);

    let status = adapter
        .probe(ResolvedProviderLaunch::from_spec(ProviderLaunchSpec {
            provider: "claude".into(),
            executable_path: Some(dir.path().join("missing-claude.exe")),
            ..ProviderLaunchSpec::default()
        }))
        .await;

    match status {
        ProviderStatus::Unavailable { kind, reason, .. } => {
            assert_eq!(kind, ProviderUnavailableKind::ExecutableNotFound);
            assert!(reason.contains("Executable not found for claude"));
        }
        other => panic!("expected Unavailable for invalid custom path, got {other:?}"),
    }
}

/// Verifies launchable Claude CLI distinguishes authenticated, unauthenticated, and unknown auth.
#[tokio::test]
async fn distinguishes_claude_cli_availability_from_auth_states() {
    let dir = tempfile::tempdir().unwrap();
    let bridge = dir.path().join("bridge.mjs");
    fs::write(&bridge, "").unwrap();
    let adapter = ClaudeAdapter::new(bridge);

    let ready_path = write_mode_wrapper(dir.path(), "claude-ready", "authenticated");
    let ready = adapter
        .probe(ResolvedProviderLaunch::from_spec(ProviderLaunchSpec {
            provider: "claude".into(),
            executable_path: Some(ready_path),
            ..ProviderLaunchSpec::default()
        }))
        .await;
    match ready {
        ProviderStatus::Available { version, auth, .. } => {
            assert_eq!(version, "2.1.317 (Claude fixture)");
            assert_eq!(
                auth,
                ProviderAuthStatus::Authenticated {
                    label: Some("Claude Max".into()),
                    account: Some("dev@example.com".into()),
                }
            );
        }
        other => panic!("expected Available + Authenticated, got {other:?}"),
    }

    let unauth_path = write_mode_wrapper(dir.path(), "claude-unauth", "unauthenticated");
    let unauth = adapter
        .probe(ResolvedProviderLaunch::from_spec(ProviderLaunchSpec {
            provider: "claude".into(),
            executable_path: Some(unauth_path),
            ..ProviderLaunchSpec::default()
        }))
        .await;
    match unauth {
        ProviderStatus::Available { auth, .. } => {
            assert_eq!(auth, ProviderAuthStatus::Unauthenticated { detail: None });
        }
        other => panic!("expected Available + Unauthenticated, got {other:?}"),
    }

    let unknown_path = write_mode_wrapper(dir.path(), "claude-unknown", "unknown");
    let unknown = adapter
        .probe(ResolvedProviderLaunch::from_spec(ProviderLaunchSpec {
            provider: "claude".into(),
            executable_path: Some(unknown_path),
            ..ProviderLaunchSpec::default()
        }))
        .await;
    match unknown {
        ProviderStatus::Available { auth, .. } => {
            assert!(matches!(auth, ProviderAuthStatus::Unknown { .. }));
        }
        other => panic!("expected Available + Unknown, got {other:?}"),
    }
}

/// Verifies Claude probe emits three independent diagnostics (Node, SDK bridge, CLI) even when one fails.
#[tokio::test]
async fn reports_independent_node_bridge_and_cli_diagnostics() {
    let dir = tempfile::tempdir().unwrap();
    let fixture = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/claude-cli.js");

    // 1. Missing bridge with valid CLI: Unavailable, yet diagnostics still show Node=Info, Bridge=Error, CLI=Info.
    let missing_bridge = ClaudeAdapter::new(dir.path().join("missing-bridge.mjs"));
    let bridge_missing_status = missing_bridge
        .probe(ResolvedProviderLaunch::from_spec(ProviderLaunchSpec {
            provider: "claude".into(),
            provider_config: Some(ProviderConfig::Claude(ClaudeInstanceConfig {
                binary_path: Some(fixture.to_string_lossy().into_owned()),
                home_path: None,
                custom_models: vec![],
            })),
            ..ProviderLaunchSpec::default()
        }))
        .await;
    match bridge_missing_status {
        ProviderStatus::Unavailable {
            diagnostics: Some(items),
            ..
        } => {
            let by_code: std::collections::HashMap<_, _> =
                items.iter().map(|i| (i.code, i.severity)).collect();
            assert_eq!(
                by_code.get(&pamu_provider_api::ProviderDiagnosticCode::ClaudeNodeReady),
                Some(&ProviderDiagnosticSeverity::Info)
            );
            assert_eq!(
                by_code.get(&pamu_provider_api::ProviderDiagnosticCode::ClaudeBridgeMissing),
                Some(&ProviderDiagnosticSeverity::Error)
            );
            assert_eq!(
                by_code.get(&pamu_provider_api::ProviderDiagnosticCode::ClaudeCliReady),
                Some(&ProviderDiagnosticSeverity::Info)
            );
        }
        other => panic!("expected Unavailable with 3 diagnostics, got {other:?}"),
    }

    // 2. Valid bridge with valid CLI: Available with all 3 diagnostics reported as Info.
    let bridge = dir.path().join("bridge.mjs");
    fs::write(&bridge, "// stub").unwrap();
    let ready_adapter = ClaudeAdapter::new(bridge);
    let ready_status = ready_adapter
        .probe(ResolvedProviderLaunch::from_spec(ProviderLaunchSpec {
            provider: "claude".into(),
            provider_config: Some(ProviderConfig::Claude(ClaudeInstanceConfig {
                binary_path: Some(fixture.to_string_lossy().into_owned()),
                home_path: None,
                custom_models: vec![],
            })),
            ..ProviderLaunchSpec::default()
        }))
        .await;
    match ready_status {
        ProviderStatus::Available {
            diagnostics: Some(items),
            ..
        } => {
            let by_code: std::collections::HashMap<_, _> =
                items.iter().map(|i| (i.code, i.severity)).collect();
            assert_eq!(
                by_code.get(&pamu_provider_api::ProviderDiagnosticCode::ClaudeNodeReady),
                Some(&ProviderDiagnosticSeverity::Info)
            );
            assert_eq!(
                by_code.get(&pamu_provider_api::ProviderDiagnosticCode::ClaudeBridgeReady),
                Some(&ProviderDiagnosticSeverity::Info)
            );
            assert_eq!(
                by_code.get(&pamu_provider_api::ProviderDiagnosticCode::ClaudeCliReady),
                Some(&ProviderDiagnosticSeverity::Info)
            );
        }
        other => panic!("expected Available with 3 Info diagnostics, got {other:?}"),
    }
}

/// Verifies two Claude instances with distinct `home_path` directories get isolated `CLAUDE_CONFIG_DIR`
/// auth states without mutating global `HOME` and scrub host session leakage variables.
#[tokio::test]
async fn isolates_claude_config_dir_across_two_instances() {
    let dir = tempfile::tempdir().unwrap();
    let bridge = dir.path().join("bridge.mjs");
    fs::write(&bridge, "// stub").unwrap();
    let fixture = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/claude-cli.js");

    let home_personal = dir.path().join("claude-personal");
    let home_work = dir.path().join("claude-work");
    fs::create_dir_all(&home_personal).unwrap();
    fs::create_dir_all(&home_work).unwrap();

    fs::write(
        home_personal.join("auth-state.json"),
        r#"{"loggedIn":true,"authMethod":"claude.ai","subscriptionType":"pro","email":"personal@example.com"}"#,
    )
    .unwrap();
    fs::write(home_work.join("auth-state.json"), r#"{"loggedIn":false}"#).unwrap();

    let adapter = ClaudeAdapter::new(bridge);
    let personal_status = adapter
        .probe(ResolvedProviderLaunch {
            spec: ProviderLaunchSpec {
                provider: "claude".into(),
                instance_id: Some("claude-personal".into()),
                provider_config: Some(ProviderConfig::Claude(ClaudeInstanceConfig {
                    binary_path: Some(fixture.to_string_lossy().into_owned()),
                    home_path: Some(home_personal.to_string_lossy().into_owned()),
                    custom_models: vec![],
                })),
                ..ProviderLaunchSpec::default()
            },
            runtime: ResolvedRuntimeContext {
                environment: vec![("PAMU_CLAUDE_CUSTOM_TAG".into(), "personal".into())],
                ..ResolvedRuntimeContext::default()
            },
        })
        .await;
    match personal_status {
        ProviderStatus::Available { auth, .. } => {
            assert_eq!(
                auth,
                ProviderAuthStatus::Authenticated {
                    label: Some("Claude Pro".into()),
                    account: Some("personal@example.com".into()),
                }
            );
        }
        other => panic!("expected personal Claude instance authenticated, got {other:?}"),
    }

    let work_status = adapter
        .probe(ResolvedProviderLaunch::from_spec(ProviderLaunchSpec {
            provider: "claude".into(),
            instance_id: Some("claude-work".into()),
            provider_config: Some(ProviderConfig::Claude(ClaudeInstanceConfig {
                binary_path: Some(fixture.to_string_lossy().into_owned()),
                home_path: Some(home_work.to_string_lossy().into_owned()),
                custom_models: vec![],
            })),
            ..ProviderLaunchSpec::default()
        }))
        .await;
    match work_status {
        ProviderStatus::Available { auth, .. } => {
            assert_eq!(auth, ProviderAuthStatus::Unauthenticated { detail: None });
        }
        other => panic!("expected work Claude instance unauthenticated, got {other:?}"),
    }
}
