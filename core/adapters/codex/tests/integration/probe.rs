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
