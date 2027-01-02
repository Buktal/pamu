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

/// Verifies Claude API Key mode probes and lists models strictly against the configured
/// `ANTHROPIC_BASE_URL` + `ANTHROPIC_API_KEY`, never falling back to official CLI login.
#[tokio::test]
async fn api_key_mode_isolates_probe_and_catalog_from_official_login() {
    use std::io::{Read, Write};
    use std::net::TcpListener;

    let dir = tempfile::tempdir().unwrap();
    let bridge = dir.path().join("bridge.mjs");
    fs::write(&bridge, "// stub").unwrap();
    let adapter = ClaudeAdapter::new(bridge);
    // CLI fixture reports official "Claude Max" login if queried.
    let official_cli = write_mode_wrapper(dir.path(), "claude-official", "authenticated");

    // 1. Valid mock Anthropic API server -> Authenticated + returns API server models.
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let addr = listener.local_addr().unwrap();
    let server = std::thread::spawn(move || {
        for _ in 0..2 {
            let (mut stream, _) = listener.accept().unwrap();
            let mut buf = [0u8; 4096];
            let _ = stream.read(&mut buf);
            let body = r#"{"data":[{"id":"claude-proxy-model","display_name":"Claude Proxy"}]}"#;
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            );
            let _ = stream.write_all(resp.as_bytes());
        }
    });

    let valid_launch = ResolvedProviderLaunch {
        spec: ProviderLaunchSpec {
            provider: "claude".into(),
            executable_path: Some(official_cli.clone()),
            ..ProviderLaunchSpec::default()
        },
        runtime: ResolvedRuntimeContext {
            environment: vec![
                ("ANTHROPIC_API_KEY".into(), "test-claude-key-fixture".into()),
                ("ANTHROPIC_BASE_URL".into(), format!("http://{addr}")),
            ],
            secret_values: vec!["test-claude-key-fixture".into()],
            ..ResolvedRuntimeContext::default()
        },
    };

    let status = adapter.probe(valid_launch.clone()).await;
    match status {
        ProviderStatus::Available { auth, .. } => {
            assert_eq!(
                auth,
                ProviderAuthStatus::Authenticated {
                    label: Some("Anthropic API Key".into()),
                    account: None,
                }
            );
        }
        other => panic!("expected Available + Anthropic API Key auth, got {other:?}"),
    }

    let catalog = adapter
        .list_catalog(dir.path().to_path_buf(), valid_launch)
        .await
        .expect("API key catalog refresh must succeed");
    assert_eq!(catalog.models.len(), 1);
    assert_eq!(catalog.models[0].id, "claude-proxy-model");
    server.join().unwrap();

    // 2. Invalid Base URL / unauthorized key -> Unauthenticated & catalog error (never official login).
    let invalid_launch = ResolvedProviderLaunch {
        spec: ProviderLaunchSpec {
            provider: "claude".into(),
            executable_path: Some(official_cli),
            ..ProviderLaunchSpec::default()
        },
        runtime: ResolvedRuntimeContext {
            environment: vec![
                ("ANTHROPIC_API_KEY".into(), "bad-key-fixture".into()),
                ("ANTHROPIC_BASE_URL".into(), "not-a-valid-url".into()),
            ],
            secret_values: vec!["bad-key-fixture".into()],
            ..ResolvedRuntimeContext::default()
        },
    };

    let bad_status = adapter.probe(invalid_launch.clone()).await;
    match bad_status {
        ProviderStatus::Available {
            auth: ProviderAuthStatus::Unauthenticated { detail: Some(msg) },
            ..
        } => {
            assert!(msg.contains("Invalid API Base URL"), "got: {msg}");
            assert!(!msg.contains("bad-key-fixture"));
        }
        other => panic!("expected Unauthenticated with invalid URL detail, got {other:?}"),
    }

    let catalog_err = adapter
        .list_catalog(dir.path().to_path_buf(), invalid_launch)
        .await
        .unwrap_err();
    assert!(
        catalog_err.to_string().contains("Invalid API Base URL"),
        "got: {catalog_err}"
    );
}

/// Verifies `ClaudeAdapter::refresh_quota_windows` prefers the official zero-token CLI `get_usage`
/// control request and gracefully falls back to `.claude.json` when unsupported or unavailable.
#[tokio::test]
async fn refreshes_claude_quota_via_official_get_usage_with_cached_file_fallback() {
    let dir = tempfile::tempdir().unwrap();
    let fixture = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/claude-cli.js");
    let adapter = ClaudeAdapter::new(crate::claude_bridge_path());

    let home_dir = dir.path().join("claude-home");
    fs::create_dir_all(&home_dir).unwrap();
    fs::write(
        home_dir.join(".claude.json"),
        r#"{"rateLimits":{"five_hour":{"utilization":0.82,"resetsAt":1893456000}}}"#,
    )
    .unwrap();

    // 1. Official `get_usage` supported: returns live windows from control request (27% 5h, 54% 7d).
    let live_launch = ResolvedProviderLaunch {
        spec: ProviderLaunchSpec {
            provider: "claude".into(),
            provider_config: Some(ProviderConfig::Claude(ClaudeInstanceConfig {
                binary_path: Some(fixture.to_string_lossy().into_owned()),
                home_path: Some(home_dir.to_string_lossy().into_owned()),
                custom_models: vec![],
            })),
            ..ProviderLaunchSpec::default()
        },
        runtime: ResolvedRuntimeContext {
            environment: vec![("PAMU_CLAUDE_USAGE_MODE".into(), "rate_limits".into())],
            ..ResolvedRuntimeContext::default()
        },
    };
    let live_windows = adapter
        .refresh_quota_windows(live_launch)
        .await
        .expect("live get_usage quota windows must load");
    assert_eq!(live_windows.len(), 2);
    assert_eq!(live_windows[0].window_id, "five_hour");
    assert_eq!(live_windows[0].label, "5h");
    assert_eq!(live_windows[0].used_percent, Some(27.0));
    assert_eq!(live_windows[1].window_id, "seven_day");
    assert_eq!(live_windows[1].label, "7d");
    assert_eq!(live_windows[1].used_percent, Some(54.0));

    // 2. Official `get_usage` rejected by older CLI: falls back gracefully to `.claude.json` (82% 5h).
    let fallback_launch = ResolvedProviderLaunch {
        spec: ProviderLaunchSpec {
            provider: "claude".into(),
            provider_config: Some(ProviderConfig::Claude(ClaudeInstanceConfig {
                binary_path: Some(fixture.to_string_lossy().into_owned()),
                home_path: Some(home_dir.to_string_lossy().into_owned()),
                custom_models: vec![],
            })),
            ..ProviderLaunchSpec::default()
        },
        runtime: ResolvedRuntimeContext {
            environment: vec![("PAMU_CLAUDE_USAGE_MODE".into(), "unsupported".into())],
            ..ResolvedRuntimeContext::default()
        },
    };
    let fallback_windows = adapter
        .refresh_quota_windows(fallback_launch)
        .await
        .expect("unsupported get_usage must fall back to .claude.json");
    assert_eq!(fallback_windows.len(), 1);
    assert_eq!(fallback_windows[0].window_id, "five_hour");
    assert_eq!(fallback_windows[0].used_percent, Some(82.0));

    // 3. `rate_limits_available: false` with empty home dir degrades cleanly to None.
    let empty_home = dir.path().join("claude-empty");
    fs::create_dir_all(&empty_home).unwrap();
    let unavailable_launch = ResolvedProviderLaunch {
        spec: ProviderLaunchSpec {
            provider: "claude".into(),
            provider_config: Some(ProviderConfig::Claude(ClaudeInstanceConfig {
                binary_path: Some(fixture.to_string_lossy().into_owned()),
                home_path: Some(empty_home.to_string_lossy().into_owned()),
                custom_models: vec![],
            })),
            ..ProviderLaunchSpec::default()
        },
        runtime: ResolvedRuntimeContext {
            environment: vec![("PAMU_CLAUDE_USAGE_MODE".into(), "unavailable".into())],
            ..ResolvedRuntimeContext::default()
        },
    };
    assert!(
        adapter
            .refresh_quota_windows(unavailable_launch)
            .await
            .is_none()
    );

    // 4. API Key mode skips official CLI quota probing completely.
    let api_key_launch = ResolvedProviderLaunch {
        spec: ProviderLaunchSpec {
            provider: "claude".into(),
            provider_config: Some(ProviderConfig::Claude(ClaudeInstanceConfig {
                binary_path: Some(fixture.to_string_lossy().into_owned()),
                home_path: Some(home_dir.to_string_lossy().into_owned()),
                custom_models: vec![],
            })),
            ..ProviderLaunchSpec::default()
        },
        runtime: ResolvedRuntimeContext {
            environment: vec![
                ("ANTHROPIC_API_KEY".into(), "test-key".into()),
                (
                    "ANTHROPIC_BASE_URL".into(),
                    "https://api.example.test".into(),
                ),
                ("PAMU_CLAUDE_USAGE_MODE".into(), "rate_limits".into()),
            ],
            ..ResolvedRuntimeContext::default()
        },
    };
    assert!(
        adapter
            .refresh_quota_windows(api_key_launch)
            .await
            .is_none()
    );

    // 5. Missing/unusable bridge file still falls back gracefully to `.claude.json`.
    let broken_adapter = ClaudeAdapter::new(dir.path().join("missing-bridge.mjs"));
    let broken_fallback = broken_adapter
        .refresh_quota_windows(ResolvedProviderLaunch::from_spec(ProviderLaunchSpec {
            provider: "claude".into(),
            provider_config: Some(ProviderConfig::Claude(ClaudeInstanceConfig {
                binary_path: Some(fixture.to_string_lossy().into_owned()),
                home_path: Some(home_dir.to_string_lossy().into_owned()),
                custom_models: vec![],
            })),
            ..ProviderLaunchSpec::default()
        }))
        .await
        .expect("missing bridge must gracefully fall back to .claude.json");
    assert_eq!(broken_fallback.len(), 1);
    assert_eq!(broken_fallback[0].used_percent, Some(82.0));

    // 6. Hanging `get_usage` honors caller cancellation cleanly.
    let hang_launch = ResolvedProviderLaunch {
        spec: ProviderLaunchSpec {
            provider: "claude".into(),
            provider_config: Some(ProviderConfig::Claude(ClaudeInstanceConfig {
                binary_path: Some(fixture.to_string_lossy().into_owned()),
                home_path: Some(home_dir.to_string_lossy().into_owned()),
                custom_models: vec![],
            })),
            ..ProviderLaunchSpec::default()
        },
        runtime: ResolvedRuntimeContext {
            environment: vec![("PAMU_CLAUDE_USAGE_MODE".into(), "hang".into())],
            ..ResolvedRuntimeContext::default()
        },
    };
    let timed = tokio::time::timeout(
        std::time::Duration::from_millis(400),
        adapter.refresh_quota_windows(hang_launch),
    )
    .await;
    assert!(
        timed.is_err(),
        "hanging Claude usage probe must be cleanly cancellable"
    );
}

/// Verifies Claude API Key mode preserves native slash commands and known model metadata (effort
/// levels, vision) while additively merging remote `/v1/models` entries and tolerating HTTP 404.
#[tokio::test]
async fn api_key_mode_preserves_native_slash_commands_and_model_capabilities() {
    use std::io::{Read, Write};
    use std::net::TcpListener;

    let dir = tempfile::tempdir().unwrap();
    let bridge = dir.path().join("catalog-bridge.mjs");
    fs::write(
        &bridge,
        r#"
if (process.argv.includes("--catalog")) {
  process.stdout.write(JSON.stringify({
    ok: true,
    catalog: {
      models: [{
        id: "claude-sonnet-4-5",
        displayName: "Claude Sonnet 4.5",
        description: "Balanced flagship",
        supportsVision: true,
        effortLevels: ["low", "medium", "high"],
        defaultEffort: "medium",
        contextWindow: null
      }],
      slashCommands: [{
        name: "review",
        description: "Review local changes",
        argumentHint: null,
        source: "native"
      }]
    }
  }) + "\n");
}
"#,
    )
    .unwrap();
    let adapter = ClaudeAdapter::new(bridge);
    let cli = write_mode_wrapper(dir.path(), "claude-catalog", "authenticated");

    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let addr = listener.local_addr().unwrap();
    let server = std::thread::spawn(move || {
        let (mut stream, _) = listener.accept().unwrap();
        let mut buf = [0u8; 4096];
        let _ = stream.read(&mut buf);
        let body = r#"{"data":[{"id":"claude-sonnet-4-5","context_window":200000},{"id":"deepseek-chat","display_name":"DeepSeek Chat"}]}"#;
        let resp = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        );
        let _ = stream.write_all(resp.as_bytes());
    });

    let launch = ResolvedProviderLaunch {
        spec: ProviderLaunchSpec {
            provider: "claude".into(),
            executable_path: Some(cli.clone()),
            ..ProviderLaunchSpec::default()
        },
        runtime: ResolvedRuntimeContext {
            environment: vec![
                ("ANTHROPIC_API_KEY".into(), "test-claude-key-fixture".into()),
                ("ANTHROPIC_BASE_URL".into(), format!("http://{addr}")),
            ],
            secret_values: vec!["test-claude-key-fixture".into()],
            ..ResolvedRuntimeContext::default()
        },
    };

    let catalog = adapter
        .list_catalog(dir.path().to_path_buf(), launch)
        .await
        .expect("API key catalog merge must succeed");
    server.join().unwrap();

    assert_eq!(catalog.slash_commands.len(), 1);
    assert_eq!(catalog.slash_commands[0].name, "review");
    let sonnet = catalog
        .models
        .iter()
        .find(|m| m.id == "claude-sonnet-4-5")
        .expect("native model must be preserved");
    assert!(sonnet.supports_vision);
    assert_eq!(sonnet.effort_levels, vec!["low", "medium", "high"]);
    assert_eq!(sonnet.default_effort.as_deref(), Some("medium"));
    assert_eq!(sonnet.context_window, Some(200_000));
    assert!(catalog.models.iter().any(|m| m.id == "deepseek-chat"));

    // HTTP 404 on /v1/models reports Unknown auth (not Unauthenticated) and preserves native catalog.
    let listener_404 = TcpListener::bind("127.0.0.1:0").unwrap();
    let addr_404 = listener_404.local_addr().unwrap();
    let server_404 = std::thread::spawn(move || {
        for _ in 0..2 {
            let (mut stream, _) = listener_404.accept().unwrap();
            let mut buf = [0u8; 4096];
            let _ = stream.read(&mut buf);
            let resp =
                "HTTP/1.1 404 Not Found\r\nContent-Length: 9\r\nConnection: close\r\n\r\nnot found";
            let _ = stream.write_all(resp.as_bytes());
        }
    });
    let launch_404 = ResolvedProviderLaunch {
        spec: ProviderLaunchSpec {
            provider: "claude".into(),
            executable_path: Some(cli),
            ..ProviderLaunchSpec::default()
        },
        runtime: ResolvedRuntimeContext {
            environment: vec![
                ("ANTHROPIC_API_KEY".into(), "test-claude-key-fixture".into()),
                ("ANTHROPIC_BASE_URL".into(), format!("http://{addr_404}")),
            ],
            secret_values: vec!["test-claude-key-fixture".into()],
            ..ResolvedRuntimeContext::default()
        },
    };
    let status_404 = adapter.probe(launch_404.clone()).await;
    assert!(matches!(
        status_404,
        ProviderStatus::Available {
            auth: ProviderAuthStatus::Unknown { .. },
            ..
        }
    ));
    let catalog_404 = adapter
        .list_catalog(dir.path().to_path_buf(), launch_404)
        .await
        .expect("404 on /v1/models must preserve native catalog");
    assert_eq!(catalog_404.slash_commands.len(), 1);
    assert_eq!(catalog_404.models.len(), 1);
    server_404.join().unwrap();
}
