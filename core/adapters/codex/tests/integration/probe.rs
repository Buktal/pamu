//! End-to-end probe integration tests for CodexAdapter.
//! Covers invalid custom path, authenticated, unauthenticated, unknown auth, and login-status fallback.

use std::{fs, path::Path};

use pamu_adapter_codex::CodexAdapter;
use pamu_provider_api::{
    CodexInstanceConfig, ProviderAdapter, ProviderAuthStatus, ProviderConfig, ProviderLaunchSpec,
    ProviderStatus, ProviderUnavailableKind, ResolvedProviderLaunch, ResolvedRuntimeContext,
};

/// Creates a lightweight JS fixture wrapper that pins PAMU_CODEX_AUTH_MODE without mutating test env.
fn write_mode_wrapper(dir: &Path, name: &str, mode: &str) -> std::path::PathBuf {
    let fixture = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/codex.js");
    let wrapper = dir.join(format!("{name}.mjs"));
    let script = format!(
        "process.env.PAMU_CODEX_AUTH_MODE = {};\nawait import({});\n",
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

/// Verifies an invalid custom path returns Unavailable with a clear path-not-found explanation.
#[tokio::test]
async fn reports_invalid_custom_path_as_unavailable() {
    let dir = tempfile::tempdir().unwrap();
    let missing = dir.path().join("does-not-exist-codex.exe");

    let status = CodexAdapter
        .probe(ResolvedProviderLaunch::from_spec(ProviderLaunchSpec {
            provider: "codex".into(),
            executable_path: Some(missing),
            ..ProviderLaunchSpec::default()
        }))
        .await;

    match status {
        ProviderStatus::Unavailable { kind, reason, .. } => {
            assert_eq!(kind, ProviderUnavailableKind::ExecutableNotFound);
            assert!(reason.contains("Executable not found for codex"));
        }
        other => panic!("expected Unavailable for invalid custom path, got {other:?}"),
    }
}

/// Verifies launchable Codex CLI distinguishes authenticated, unauthenticated, unknown, and fallback states.
#[tokio::test]
async fn distinguishes_cli_availability_from_account_auth_states() {
    let dir = tempfile::tempdir().unwrap();

    let authenticated_path = write_mode_wrapper(dir.path(), "codex-ready", "chatgpt");
    let ready = CodexAdapter
        .probe(ResolvedProviderLaunch::from_spec(ProviderLaunchSpec {
            provider: "codex".into(),
            executable_path: Some(authenticated_path),
            ..ProviderLaunchSpec::default()
        }))
        .await;
    match ready {
        ProviderStatus::Available { version, auth, .. } => {
            assert_eq!(version, "codex-cli 0.170.0");
            assert_eq!(
                auth,
                ProviderAuthStatus::Authenticated {
                    label: Some("ChatGPT Plus".into()),
                    account: Some("dev@example.com".into()),
                }
            );
        }
        other => panic!("expected Available + Authenticated, got {other:?}"),
    }

    let unauth_path = write_mode_wrapper(dir.path(), "codex-unauth", "unauthenticated");
    let unauth = CodexAdapter
        .probe(ResolvedProviderLaunch::from_spec(ProviderLaunchSpec {
            provider: "codex".into(),
            executable_path: Some(unauth_path),
            ..ProviderLaunchSpec::default()
        }))
        .await;
    match unauth {
        ProviderStatus::Available { version, auth, .. } => {
            assert_eq!(version, "codex-cli 0.170.0");
            assert_eq!(auth, ProviderAuthStatus::Unauthenticated { detail: None });
        }
        other => panic!("expected Available + Unauthenticated, got {other:?}"),
    }

    let unknown_path = write_mode_wrapper(dir.path(), "codex-unknown", "unknown");
    let unknown = CodexAdapter
        .probe(ResolvedProviderLaunch::from_spec(ProviderLaunchSpec {
            provider: "codex".into(),
            executable_path: Some(unknown_path),
            ..ProviderLaunchSpec::default()
        }))
        .await;
    match unknown {
        ProviderStatus::Available { version, auth, .. } => {
            assert_eq!(version, "codex-cli 0.170.0");
            assert!(matches!(auth, ProviderAuthStatus::NotRequired { .. }));
        }
        other => panic!("expected Available + NotRequired, got {other:?}"),
    }

    let fallback_path = write_mode_wrapper(dir.path(), "codex-fallback", "fallback-logged-in");
    let fallback = CodexAdapter
        .probe(ResolvedProviderLaunch::from_spec(ProviderLaunchSpec {
            provider: "codex".into(),
            executable_path: Some(fallback_path),
            ..ProviderLaunchSpec::default()
        }))
        .await;
    match fallback {
        ProviderStatus::Available { version, auth, .. } => {
            assert_eq!(version, "codex-cli 0.170.0");
            assert_eq!(
                auth,
                ProviderAuthStatus::Authenticated {
                    label: Some("ChatGPT".into()),
                    account: None,
                }
            );
        }
        other => panic!("expected Available + fallback Authenticated, got {other:?}"),
    }
}

/// Verifies Codex multi-instance `homePath` and `shadowHomePath` isolate `auth.json` / `auth.lock` /
/// `models_cache.json` while linking shared subdirectories (`skills`, `sessions`, etc.) from base home.
#[tokio::test]
async fn isolates_codex_home_and_shadow_home_auth_while_sharing_subdirs() {
    let dir = tempfile::tempdir().unwrap();
    let fixture = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/codex.js");

    let base_home = dir.path().join("codex-base");
    let shadow_home = dir.path().join("codex-shadow");
    fs::create_dir_all(base_home.join("skills")).unwrap();
    fs::create_dir_all(base_home.join("sessions")).unwrap();
    fs::create_dir_all(&shadow_home).unwrap();

    fs::write(base_home.join("skills").join("review.md"), "# Shared Skill").unwrap();
    fs::write(base_home.join("sessions").join("s1.jsonl"), "{}\n").unwrap();
    fs::write(
        base_home.join("auth.json"),
        r#"{"account":{"type":"chatgpt","planType":"plus","email":"base@example.com"},"requiresOpenaiAuth":true}"#,
    )
    .unwrap();
    fs::write(base_home.join("models_cache.json"), r#"{"owner":"base"}"#).unwrap();

    fs::write(
        shadow_home.join("auth.json"),
        r#"{"account":{"type":"chatgpt","planType":"pro","email":"shadow@example.com"},"requiresOpenaiAuth":true}"#,
    )
    .unwrap();
    fs::write(
        shadow_home.join("models_cache.json"),
        r#"{"owner":"shadow"}"#,
    )
    .unwrap();

    let base_status = CodexAdapter
        .probe(ResolvedProviderLaunch::from_spec(ProviderLaunchSpec {
            provider: "codex".into(),
            instance_id: Some("codex-base".into()),
            provider_config: Some(ProviderConfig::Codex(CodexInstanceConfig {
                binary_path: Some(fixture.to_string_lossy().into_owned()),
                home_path: Some(base_home.to_string_lossy().into_owned()),
                shadow_home_path: None,
                custom_models: vec![],
            })),
            ..ProviderLaunchSpec::default()
        }))
        .await;
    match base_status {
        ProviderStatus::Available { auth, .. } => {
            assert_eq!(
                auth,
                ProviderAuthStatus::Authenticated {
                    label: Some("ChatGPT Plus".into()),
                    account: Some("base@example.com".into()),
                }
            );
        }
        other => panic!("expected base Codex authenticated, got {other:?}"),
    }

    let shadow_settings = ResolvedProviderLaunch {
        spec: ProviderLaunchSpec {
            provider: "codex".into(),
            instance_id: Some("codex-shadow".into()),
            provider_config: Some(ProviderConfig::Codex(CodexInstanceConfig {
                binary_path: Some(fixture.to_string_lossy().into_owned()),
                home_path: Some(base_home.to_string_lossy().into_owned()),
                shadow_home_path: Some(shadow_home.to_string_lossy().into_owned()),
                custom_models: vec![],
            })),
            ..ProviderLaunchSpec::default()
        },
        runtime: ResolvedRuntimeContext {
            environment: vec![("PAMU_CODEX_CUSTOM_TAG".into(), "shadow".into())],
            ..ResolvedRuntimeContext::default()
        },
    };

    let shadow_status = CodexAdapter.probe(shadow_settings.clone()).await;
    match shadow_status {
        ProviderStatus::Available { auth, .. } => {
            assert_eq!(
                auth,
                ProviderAuthStatus::Authenticated {
                    label: Some("ChatGPT Pro".into()),
                    account: Some("shadow@example.com".into()),
                }
            );
        }
        other => panic!("expected shadow Codex authenticated as shadow user, got {other:?}"),
    }

    // Shared subdirectories must be linked into shadow_home from base_home.
    assert_eq!(
        fs::read_to_string(shadow_home.join("skills").join("review.md")).unwrap(),
        "# Shared Skill"
    );
    assert_eq!(
        fs::read_to_string(shadow_home.join("sessions").join("s1.jsonl")).unwrap(),
        "{}\n"
    );
    // Isolated files must stay distinct between base_home and shadow_home.
    assert!(
        fs::read_to_string(base_home.join("models_cache.json"))
            .unwrap()
            .contains("base")
    );
    assert!(
        fs::read_to_string(shadow_home.join("models_cache.json"))
            .unwrap()
            .contains("shadow")
    );

    // Updating shadow_home/auth.json reflects immediately on re-probe without touching base_home.
    fs::write(
        shadow_home.join("auth.json"),
        r#"{"account":null,"requiresOpenaiAuth":true}"#,
    )
    .unwrap();
    let refreshed = CodexAdapter.probe(shadow_settings).await;
    match refreshed {
        ProviderStatus::Available { auth, .. } => {
            assert_eq!(auth, ProviderAuthStatus::Unauthenticated { detail: None });
        }
        other => panic!("expected refreshed shadow Codex unauthenticated, got {other:?}"),
    }
}

/// Verifies Codex API Key mode probes and lists models strictly against the configured
/// `OPENAI_BASE_URL` + `OPENAI_API_KEY`, never falling back to official ChatGPT login.
#[tokio::test]
async fn api_key_mode_isolates_probe_and_catalog_from_official_login() {
    use std::io::{Read, Write};
    use std::net::TcpListener;

    let dir = tempfile::tempdir().unwrap();
    // CLI fixture reports official "ChatGPT Plus" login if queried.
    let official_cli = write_mode_wrapper(dir.path(), "codex-official", "chatgpt");

    // 1. Valid mock OpenAI-compatible server -> Authenticated + returns API server models.
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let addr = listener.local_addr().unwrap();
    let server = std::thread::spawn(move || {
        for _ in 0..2 {
            let (mut stream, _) = listener.accept().unwrap();
            let mut buf = [0u8; 4096];
            let _ = stream.read(&mut buf);
            let body = r#"{"object":"list","data":[{"id":"gpt-proxy-model"}]}"#;
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            );
            let _ = stream.write_all(resp.as_bytes());
        }
    });

    let valid_launch = ResolvedProviderLaunch {
        spec: ProviderLaunchSpec {
            provider: "codex".into(),
            executable_path: Some(official_cli.clone()),
            ..ProviderLaunchSpec::default()
        },
        runtime: ResolvedRuntimeContext {
            environment: vec![
                ("OPENAI_API_KEY".into(), "test-openai-key-fixture".into()),
                ("OPENAI_BASE_URL".into(), format!("http://{addr}/v1")),
            ],
            secret_values: vec!["test-openai-key-fixture".into()],
            ..ResolvedRuntimeContext::default()
        },
    };

    let status = CodexAdapter.probe(valid_launch.clone()).await;
    match status {
        ProviderStatus::Available { auth, .. } => {
            assert_eq!(
                auth,
                ProviderAuthStatus::Authenticated {
                    label: Some("OpenAI API Key".into()),
                    account: None,
                }
            );
        }
        other => panic!("expected Available + OpenAI API Key auth, got {other:?}"),
    }

    let catalog = CodexAdapter
        .list_catalog(dir.path().to_path_buf(), valid_launch)
        .await
        .expect("API key catalog refresh must succeed");
    let gpt_5_4 = catalog
        .models
        .iter()
        .find(|m| m.id == "gpt-5.4")
        .expect("native Codex model metadata must be preserved in API key mode");
    assert!(gpt_5_4.supports_vision);
    assert_eq!(gpt_5_4.effort_levels, vec!["low", "medium", "high"]);
    assert!(
        catalog.models.iter().any(|m| m.id == "gpt-proxy-model"),
        "additive /v1/models entry must be merged into Codex catalog"
    );
    server.join().unwrap();

    // 2. Unauthorized mock server -> Unauthenticated & AuthFailed (never official ChatGPT login).
    let unauth_listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let unauth_addr = unauth_listener.local_addr().unwrap();
    let unauth_server = std::thread::spawn(move || {
        for _ in 0..2 {
            let (mut stream, _) = unauth_listener.accept().unwrap();
            let mut buf = [0u8; 4096];
            let _ = stream.read(&mut buf);
            let body = r#"{"error":{"message":"invalid api key"}}"#;
            let resp = format!(
                "HTTP/1.1 401 Unauthorized\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            );
            let _ = stream.write_all(resp.as_bytes());
        }
    });

    let bad_launch = ResolvedProviderLaunch {
        spec: ProviderLaunchSpec {
            provider: "codex".into(),
            executable_path: Some(official_cli),
            ..ProviderLaunchSpec::default()
        },
        runtime: ResolvedRuntimeContext {
            environment: vec![
                ("OPENAI_API_KEY".into(), "wrong-openai-key-fixture".into()),
                ("OPENAI_BASE_URL".into(), format!("http://{unauth_addr}/v1")),
            ],
            secret_values: vec!["wrong-openai-key-fixture".into()],
            ..ResolvedRuntimeContext::default()
        },
    };

    let bad_status = CodexAdapter.probe(bad_launch.clone()).await;
    match bad_status {
        ProviderStatus::Available {
            auth: ProviderAuthStatus::Unauthenticated { detail: Some(msg) },
            ..
        } => {
            assert!(msg.contains("HTTP 401"), "got: {msg}");
            assert!(!msg.contains("wrong-openai-key-fixture"));
        }
        other => panic!("expected Unauthenticated HTTP 401, got {other:?}"),
    }

    let catalog_err = CodexAdapter
        .list_catalog(dir.path().to_path_buf(), bad_launch)
        .await
        .unwrap_err();
    assert!(
        catalog_err.to_string().contains("HTTP 401"),
        "got: {catalog_err}"
    );
    unauth_server.join().unwrap();
}

/// Verifies `CodexAdapter::refresh_quota_windows` queries `account/rateLimits/read` with zero tokens,
/// ignores non-main sub-limits, isolates API Key mode & `CODEX_HOME`, and handles unsupported/cancelled RPCs.
#[tokio::test]
async fn refreshes_codex_quota_windows_via_app_server_and_ignores_non_main_sublimits() {
    use std::time::Duration;

    let dir = tempfile::tempdir().unwrap();
    let fixture = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/codex.js");

    // 1. Standard ChatGPT mode returns main primary/secondary windows and ignores `codex_spark`.
    let launch = ResolvedProviderLaunch {
        spec: ProviderLaunchSpec {
            provider: "codex".into(),
            executable_path: Some(fixture.clone()),
            ..ProviderLaunchSpec::default()
        },
        runtime: ResolvedRuntimeContext {
            environment: vec![("PAMU_CODEX_RATE_LIMITS_MODE".into(), "main-and-sub".into())],
            ..ResolvedRuntimeContext::default()
        },
    };
    let windows = CodexAdapter
        .refresh_quota_windows(launch)
        .await
        .expect("main Codex quota windows must be returned");
    assert_eq!(windows.len(), 2);
    assert_eq!(windows[0].window_id, "primary");
    assert_eq!(windows[0].label, "5h");
    assert_eq!(windows[0].used_percent, Some(38.0));
    assert_eq!(windows[0].reset_at_ms, Some(1_893_456_000_000));
    assert_eq!(windows[1].window_id, "secondary");
    assert_eq!(windows[1].label, "7d");
    assert_eq!(windows[1].used_percent, Some(64.0));
    assert_eq!(windows[1].reset_at_ms, Some(1_894_060_800_000));

    // 2. Non-main sub-limit-only response returns None.
    let sub_only_launch = ResolvedProviderLaunch {
        spec: ProviderLaunchSpec {
            provider: "codex".into(),
            executable_path: Some(fixture.clone()),
            ..ProviderLaunchSpec::default()
        },
        runtime: ResolvedRuntimeContext {
            environment: vec![("PAMU_CODEX_RATE_LIMITS_MODE".into(), "sub-only".into())],
            ..ResolvedRuntimeContext::default()
        },
    };
    assert!(
        CodexAdapter
            .refresh_quota_windows(sub_only_launch)
            .await
            .is_none()
    );

    // 3. Unsupported RPC method degrades cleanly to None.
    let unsupported_launch = ResolvedProviderLaunch {
        spec: ProviderLaunchSpec {
            provider: "codex".into(),
            executable_path: Some(fixture.clone()),
            ..ProviderLaunchSpec::default()
        },
        runtime: ResolvedRuntimeContext {
            environment: vec![("PAMU_CODEX_RATE_LIMITS_MODE".into(), "unsupported".into())],
            ..ResolvedRuntimeContext::default()
        },
    };
    assert!(
        CodexAdapter
            .refresh_quota_windows(unsupported_launch)
            .await
            .is_none()
    );

    // 4. API Key mode skips official ChatGPT quota probing completely.
    let api_key_launch = ResolvedProviderLaunch {
        spec: ProviderLaunchSpec {
            provider: "codex".into(),
            executable_path: Some(fixture.clone()),
            ..ProviderLaunchSpec::default()
        },
        runtime: ResolvedRuntimeContext {
            environment: vec![
                ("OPENAI_API_KEY".into(), "test-key".into()),
                (
                    "OPENAI_BASE_URL".into(),
                    "https://api.example.test/v1".into(),
                ),
                ("PAMU_CODEX_RATE_LIMITS_MODE".into(), "main-and-sub".into()),
            ],
            ..ResolvedRuntimeContext::default()
        },
    };
    assert!(
        CodexAdapter
            .refresh_quota_windows(api_key_launch)
            .await
            .is_none()
    );

    // 5. Per-instance `CODEX_HOME` isolation reads the target account's rate limits cleanly.
    let isolated_home = dir.path().join("codex-alt");
    fs::create_dir_all(&isolated_home).unwrap();
    fs::write(
        isolated_home.join("rate-limits.json"),
        r#"{"rateLimits":{"limitId":"codex","primary":{"usedPercent":91,"windowDurationMins":300,"resetsAt":1893456000}}}"#,
    )
    .unwrap();
    let isolated_windows = CodexAdapter
        .refresh_quota_windows(ResolvedProviderLaunch::from_spec(ProviderLaunchSpec {
            provider: "codex".into(),
            provider_config: Some(ProviderConfig::Codex(CodexInstanceConfig {
                binary_path: Some(fixture.to_string_lossy().into_owned()),
                home_path: Some(isolated_home.to_string_lossy().into_owned()),
                shadow_home_path: None,
                custom_models: vec![],
            })),
            ..ProviderLaunchSpec::default()
        }))
        .await
        .expect("isolated home quota windows must load");
    assert_eq!(isolated_windows.len(), 1);
    assert_eq!(isolated_windows[0].used_percent, Some(91.0));

    // 6. Cancellation (dropping future mid-flight) honors preemption without hanging.
    let hang_launch = ResolvedProviderLaunch {
        spec: ProviderLaunchSpec {
            provider: "codex".into(),
            executable_path: Some(fixture),
            ..ProviderLaunchSpec::default()
        },
        runtime: ResolvedRuntimeContext {
            environment: vec![("PAMU_CODEX_RATE_LIMITS_MODE".into(), "hang".into())],
            ..ResolvedRuntimeContext::default()
        },
    };
    let timed = tokio::time::timeout(
        Duration::from_millis(250),
        CodexAdapter.refresh_quota_windows(hang_launch),
    )
    .await;
    assert!(timed.is_err(), "hanging RPC must be cleanly cancellable");
}
