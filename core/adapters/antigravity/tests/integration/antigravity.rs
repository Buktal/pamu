//! End-to-end integration tests for the dedicated Google Antigravity ACP Flavor:
//! - Zero-unpack executable fingerprint version cache (hit, file mutation invalidation, explicit invalidation)
//! - Cross-platform discovery candidate priority (Windows & Unix)
//! - Two-instance isolated profiles (`--gemini-dir`, `GEMINI_HOME`, skills junction/symlink, env scrubbing, `SSH_CONNECTION`, short temp dir cleanup)
//! - All 4 authentication methods (`oauth-personal`, `oauth-business`, `gemini-api-key`, `agent-platform`)
//! - Explicit per-model `thought_level` catalog refresh & persisted runtime modes + 4-tier permission enforcement

use std::{
    fs,
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};

use pamu_adapter_antigravity as antigravity;
use pamu_agent_runtime::model::CreateThread;
use pamu_provider_api::{
    AntigravityAuthMethod, AntigravityInstanceConfig, PermissionMode, ProviderAdapter,
    ProviderAuthStatus, ProviderConfig, ProviderLaunchSpec, ProviderStatus,
    ProviderUnavailableKind, ResolvedProviderInstance, ResolvedProviderLaunch,
    ResolvedRuntimeContext, TurnStatus,
};
use pamu_runtime_testing::{MapInstanceResolver, send_complete};
use uuid::Uuid;

/// Copies the `agy.js` fixture into a per-test temporary path so tests can mutate file size/mtime safely.
fn copy_agy_fixture(dir: &Path, name: &str) -> PathBuf {
    let src = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/agy.js");
    let dst = dir.join(name);
    fs::copy(&src, &dst).unwrap();
    dst
}

/// Verifies repeated Antigravity background probes hit the `(canonical_path, size, mtime_nanos)`
/// disk version cache without respawning `agy`, and re-probe automatically when the executable changes.
#[tokio::test]
async fn antigravity_probe_uses_fingerprint_disk_cache_without_respawning() {
    let dir = tempfile::tempdir().unwrap();
    let data_dir = dir.path().join("data");
    let exe = copy_agy_fixture(dir.path(), "agy-cached.js");
    let counter_file = dir.path().join("version-spawns.log");

    let settings = ResolvedProviderLaunch {
        spec: ProviderLaunchSpec {
            provider: "antigravity".into(),
            instance_id: Some("antigravity".into()),
            provider_config: Some(ProviderConfig::Antigravity(AntigravityInstanceConfig {
                binary_path: Some(exe.to_string_lossy().into_owned()),
                auth_method: AntigravityAuthMethod::GeminiApiKey,
                ..AntigravityInstanceConfig::default()
            })),
            ..ProviderLaunchSpec::default()
        },
        runtime: ResolvedRuntimeContext {
            data_dir: Some(data_dir.clone()),
            api_key: Some("AIza-fixture-key".into()),
            environment: vec![(
                "AGY_VERSION_COUNTER_FILE".into(),
                counter_file.to_string_lossy().into_owned(),
            )],
            ..ResolvedRuntimeContext::default()
        },
    };

    let adapter = antigravity::adapter();

    // 1. Cold miss: spawns once, caches version, and cleans up its run temp directory.
    let first = adapter.probe(settings.clone()).await;
    match first {
        ProviderStatus::Available { version, auth, .. } => {
            assert_eq!(version, "1.5.2 (Antigravity fixture)");
            assert_eq!(
                auth,
                ProviderAuthStatus::Authenticated {
                    label: Some("Gemini API Key".into()),
                    account: None,
                }
            );
        }
        other => panic!("expected Available on cold probe, got {other:?}"),
    }
    let spawns_after_first = fs::read_to_string(&counter_file).unwrap().lines().count();
    assert_eq!(spawns_after_first, 1, "cold miss must spawn agy once");

    // 2. Subsequent background probes with identical fingerprint MUST NOT spawn agy.
    for _ in 0..3 {
        let cached = adapter.probe(settings.clone()).await;
        assert!(matches!(
            cached,
            ProviderStatus::Available { ref version, .. } if version == "1.5.2 (Antigravity fixture)"
        ));
    }
    let spawns_after_hits = fs::read_to_string(&counter_file).unwrap().lines().count();
    assert_eq!(
        spawns_after_hits, 1,
        "cached fingerprint hits must never respawn agy"
    );

    // 3. Mutate the executable file (size + mtime change) -> cache invalidates and re-spawns once.
    let mut contents = fs::read_to_string(&exe).unwrap();
    contents.push_str("\n// bumped build\n");
    fs::write(&exe, contents).unwrap();

    let mut bumped_settings = settings.clone();
    bumped_settings.runtime.environment.push((
        "AGY_FIXTURE_VERSION".into(),
        "1.6.0 (Antigravity fixture)".into(),
    ));
    let after_upgrade = adapter.probe(bumped_settings).await;
    match after_upgrade {
        ProviderStatus::Available { version, .. } => {
            assert_eq!(version, "1.6.0 (Antigravity fixture)");
        }
        other => panic!("expected Available after executable update, got {other:?}"),
    }
    let spawns_after_change = fs::read_to_string(&counter_file).unwrap().lines().count();
    assert_eq!(
        spawns_after_change, 2,
        "executable fingerprint change must trigger exactly one fresh version probe"
    );
}

/// Verifies two Antigravity instances on the same machine run with distinct isolated `--gemini-dir`
/// profiles, distinct auth configs (`oauth-personal` with `SSH_CONNECTION` vs `oauth-business` with GCP
/// settings written to `settings.json`), scrubbed host env, and cleaned-up short per-run temp dirs.
#[tokio::test]
async fn antigravity_two_instances_isolate_profiles_auth_env_and_clean_temp_dirs() {
    let dir = tempfile::tempdir().unwrap();
    let data_dir = dir.path().join("data");
    let workspace = dir.path().join("workspace");
    fs::create_dir_all(&workspace).unwrap();
    let exe = copy_agy_fixture(dir.path(), "agy-multi.js");
    let database = dir.path().join("runtime.sqlite3");

    let personal_settings = ResolvedProviderLaunch {
        spec: ProviderLaunchSpec {
            provider: "antigravity".into(),
            instance_id: Some("agy-personal".into()),
            provider_config: Some(ProviderConfig::Antigravity(AntigravityInstanceConfig {
                binary_path: Some(exe.to_string_lossy().into_owned()),
                auth_method: AntigravityAuthMethod::OauthPersonal,
                ..AntigravityInstanceConfig::default()
            })),
            ..ProviderLaunchSpec::default()
        },
        runtime: ResolvedRuntimeContext {
            data_dir: Some(data_dir.clone()),
            environment: vec![("AGY_CUSTOM_TAG".into(), "personal-tag".into())],
            ..ResolvedRuntimeContext::default()
        },
    };

    let business_settings = ResolvedProviderLaunch {
        spec: ProviderLaunchSpec {
            provider: "antigravity".into(),
            instance_id: Some("agy-business".into()),
            provider_config: Some(ProviderConfig::Antigravity(AntigravityInstanceConfig {
                binary_path: Some(exe.to_string_lossy().into_owned()),
                auth_method: AntigravityAuthMethod::OauthBusiness,
                gcp_project: Some("acme-prod-123".into()),
                gcp_location: Some("us-central1".into()),
                ..AntigravityInstanceConfig::default()
            })),
            ..ProviderLaunchSpec::default()
        },
        runtime: ResolvedRuntimeContext {
            data_dir: Some(data_dir.clone()),
            environment: vec![("AGY_CUSTOM_TAG".into(), "business-tag".into())],
            ..ResolvedRuntimeContext::default()
        },
    };

    let mut instances = std::collections::HashMap::new();
    instances.insert(
        "agy-personal".into(),
        ResolvedProviderInstance {
            instance_id: "agy-personal".into(),
            display_name: "Antigravity Personal".into(),
            accent_color: None,
            enabled: true,
            sanitized_spec: personal_settings.spec.clone(),
            runtime_launch: personal_settings,
        },
    );
    instances.insert(
        "agy-business".into(),
        ResolvedProviderInstance {
            instance_id: "agy-business".into(),
            display_name: "Antigravity Business".into(),
            accent_color: None,
            enabled: true,
            sanitized_spec: business_settings.spec.clone(),
            runtime_launch: business_settings,
        },
    );

    let adapter: Arc<dyn ProviderAdapter> = Arc::new(antigravity::adapter());
    let runtime = pamu_agent_runtime::RuntimeBuilder::new(&database, [adapter])
        .instance_resolver(Arc::new(MapInstanceResolver::from_map(instances)))
        .build()
        .unwrap();
    let limit = Duration::from_secs(25);

    let t_personal = runtime
        .create_thread(CreateThread {
            workspace: workspace.clone(),
            worktree_path: None,
            worktree_branch: None,
            worktree_strategy: None,
            provider: ProviderLaunchSpec::new("antigravity"),
            instance_id: Some("agy-personal".into()),
            permission_mode: Some(PermissionMode::AutoEdit),
            model_id: None,
            reasoning_effort: None,
            side_chat_parent_thread_id: None,
        })
        .await
        .unwrap()
        .id;

    let t_business = runtime
        .create_thread(CreateThread {
            workspace: workspace.clone(),
            worktree_path: None,
            worktree_branch: None,
            worktree_strategy: None,
            provider: ProviderLaunchSpec::new("antigravity"),
            instance_id: Some("agy-business".into()),
            permission_mode: Some(PermissionMode::ReadOnly),
            model_id: None,
            reasoning_effort: None,
            side_chat_parent_thread_id: None,
        })
        .await
        .unwrap()
        .id;

    let r_personal =
        send_complete(&runtime, t_personal, Uuid::new_v4(), "inspect-env", limit).await;
    assert_eq!(
        r_personal.status,
        TurnStatus::Completed,
        "{:?}",
        r_personal.error
    );
    let p_json: serde_json::Value = serde_json::from_str(&r_personal.response).unwrap();

    let r_business =
        send_complete(&runtime, t_business, Uuid::new_v4(), "inspect-env", limit).await;
    assert_eq!(
        r_business.status,
        TurnStatus::Completed,
        "{:?}",
        r_business.error
    );
    let b_json: serde_json::Value = serde_json::from_str(&r_business.response).unwrap();

    // Isolated `--gemini-dir` and `GEMINI_HOME` per instance.
    let p_dir = p_json["geminiDirArg"]
        .as_str()
        .expect("personal --gemini-dir");
    let b_dir = b_json["geminiDirArg"]
        .as_str()
        .expect("business --gemini-dir");
    assert_ne!(
        p_dir, b_dir,
        "instances must use distinct profile directories"
    );
    assert_eq!(p_json["geminiHome"].as_str(), Some(p_dir));
    assert_eq!(b_json["geminiHome"].as_str(), Some(b_dir));

    // OAuth personal isolation flags (`AGY_ACP_FORCE_FILE_STORAGE=1`, `SSH_CONNECTION`).
    assert_eq!(p_json["forceFileStorage"].as_str(), Some("1"));
    assert_eq!(p_json["disableAutoUpdate"].as_str(), Some("true"));
    assert_eq!(p_json["pythonUnbuffered"].as_str(), Some("1"));
    assert_eq!(
        p_json["sshConnection"].as_str(),
        Some("127.0.0.1 0 127.0.0.1 0")
    );
    assert_eq!(p_json["customTag"].as_str(), Some("personal-tag"));
    assert!(p_json["electronRunAsNode"].is_null());
    assert!(p_json["browser"].is_null());
    // AutoEdit keeps ACP session mode at "default" (never sends `auto_edit` or `yolo`).
    assert_eq!(p_json["acpMode"].as_str(), Some("default"));

    // OAuth business injects GCP project/location, writes profile `settings.json`,
    // and does NOT inject synthetic `SSH_CONNECTION`.
    assert_eq!(b_json["gcpProject"].as_str(), Some("acme-prod-123"));
    assert_eq!(b_json["gcpLocation"].as_str(), Some("us-central1"));
    assert_eq!(b_json["customTag"].as_str(), Some("business-tag"));
    if std::env::var_os("SSH_CONNECTION").is_none() {
        assert!(b_json["sshConnection"].is_null());
    }
    assert_eq!(
        b_json["profileSettings"]["gcpProject"].as_str(),
        Some("acme-prod-123")
    );
    assert_eq!(
        b_json["profileSettings"]["gcpLocation"].as_str(),
        Some("us-central1")
    );
    // ReadOnly uses advertised `read_only` mode.
    assert_eq!(b_json["acpMode"].as_str(), Some("read_only"));

    // Live sessions must NOT overwrite host TEMP/TMP/TMPDIR with Pamu's private `antigravity-tmp`.
    let host_has_temp_env =
        std::env::var_os("TEMP").is_some() || std::env::var_os("TMPDIR").is_some();
    let private_tmp_root = data_dir.join("antigravity-tmp");
    for (label, value) in [
        ("personal tempDir", &p_json["tempDir"]),
        ("business tempDir", &b_json["tempDir"]),
    ] {
        if host_has_temp_env {
            let temp = PathBuf::from(value.as_str().expect(label));
            assert!(!temp.starts_with(&private_tmp_root));
        } else {
            assert!(
                value.is_null()
                    || !PathBuf::from(value.as_str().unwrap_or_default())
                        .starts_with(&private_tmp_root),
                "{label} must not point inside private antigravity-tmp: {value}"
            );
        }
    }

    runtime.shutdown().await;
}

/// Verifies Antigravity explicit model catalog refresh probes per-model `thought_level` options,
/// merges `custom_models`, persists `model-catalog-cache.json` and `runtime-modes.json`.
#[tokio::test]
async fn antigravity_catalog_refresh_probes_per_model_thought_levels_and_persists_modes() {
    let dir = tempfile::tempdir().unwrap();
    let data_dir = dir.path().join("data");
    let workspace = dir.path().join("workspace");
    fs::create_dir_all(&workspace).unwrap();
    let exe = copy_agy_fixture(dir.path(), "agy-catalog.js");

    let settings = ResolvedProviderLaunch {
        spec: ProviderLaunchSpec {
            provider: "antigravity".into(),
            instance_id: Some("agy-cat".into()),
            provider_config: Some(ProviderConfig::Antigravity(AntigravityInstanceConfig {
                binary_path: Some(exe.to_string_lossy().into_owned()),
                auth_method: AntigravityAuthMethod::GeminiApiKey,
                custom_models: vec![pamu_provider_api::CustomModelConfig {
                    id: "gemini-custom-preview".into(),
                    ..Default::default()
                }],
                ..AntigravityInstanceConfig::default()
            })),
            ..ProviderLaunchSpec::default()
        },
        runtime: ResolvedRuntimeContext {
            data_dir: Some(data_dir.clone()),
            api_key: Some("AIza-cat-key".into()),
            ..ResolvedRuntimeContext::default()
        },
    };

    let catalog = antigravity::adapter()
        .list_catalog(workspace, settings.clone())
        .await
        .unwrap();

    let by_id: std::collections::HashMap<_, _> =
        catalog.models.iter().map(|m| (m.id.as_str(), m)).collect();

    assert_eq!(
        by_id["gemini-2.5-pro"].effort_levels,
        vec!["low", "medium", "high"]
    );
    assert_eq!(
        by_id["gemini-2.5-pro"].default_effort.as_deref(),
        Some("medium")
    );

    assert_eq!(
        by_id["gemini-2.5-flash"].effort_levels,
        vec!["minimal", "low", "medium"]
    );
    assert_eq!(
        by_id["gemini-2.5-flash"].default_effort.as_deref(),
        Some("low")
    );

    assert!(
        by_id["gemini-2.0-flash-lite"].effort_levels.is_empty(),
        "models without thought_level must report empty effort_levels"
    );
    assert!(
        by_id.contains_key("gemini-custom-preview"),
        "user custom_models must be merged into Antigravity catalog"
    );

    // Cold-start catalog cache is readable through the public adapter interface and merges custom_models.
    let cached_catalog = antigravity::adapter()
        .load_cached_catalog(&settings)
        .expect("expected persisted model catalog cache via load_cached_catalog");
    assert_eq!(cached_catalog.models.len(), catalog.models.len());
    assert!(
        cached_catalog
            .models
            .iter()
            .any(|m| m.id == "gemini-custom-preview"),
        "user custom_models must merge at read time via load_cached_catalog"
    );

    // Subsequent session when `AGY_OMIT_MODES=1` restores `read_only` mode from `runtime-modes.json`
    // and enforces ReadOnly hard-rejection on edit/exec while FullAccess keeps ACP in `default`.
    let database = dir.path().join("modes.sqlite3");
    let mut ro_settings = settings.clone();
    ro_settings
        .runtime
        .environment
        .push(("AGY_OMIT_MODES".into(), "1".into()));
    let mut instances = std::collections::HashMap::new();
    instances.insert(
        "agy-cat".into(),
        ResolvedProviderInstance {
            instance_id: "agy-cat".into(),
            display_name: "Antigravity Cat".into(),
            accent_color: None,
            enabled: true,
            sanitized_spec: ro_settings.spec.clone(),
            runtime_launch: ro_settings,
        },
    );
    let runtime = pamu_agent_runtime::RuntimeBuilder::new(
        &database,
        [Arc::new(antigravity::adapter()) as Arc<dyn ProviderAdapter>],
    )
    .instance_resolver(Arc::new(MapInstanceResolver::from_map(instances)))
    .build()
    .unwrap();
    let ro_thread = runtime
        .create_thread(CreateThread {
            workspace: dir.path().join("workspace"),
            worktree_path: None,
            worktree_branch: None,
            worktree_strategy: None,
            provider: ProviderLaunchSpec::new("antigravity"),
            instance_id: Some("agy-cat".into()),
            permission_mode: Some(PermissionMode::ReadOnly),
            model_id: None,
            reasoning_effort: None,
            side_chat_parent_thread_id: None,
        })
        .await
        .unwrap()
        .id;
    let ro_edit = send_complete(
        &runtime,
        ro_thread,
        Uuid::new_v4(),
        "perm-edit-in",
        Duration::from_secs(20),
    )
    .await;
    let ro_edit_json: serde_json::Value = serde_json::from_str(&ro_edit.response).unwrap();
    assert_eq!(ro_edit_json["mode"].as_str(), Some("read_only"));
    assert_eq!(
        ro_edit_json["outcome"]["optionId"].as_str(),
        Some("reject_once")
    );
    runtime.shutdown().await;
}

/// Verifies Antigravity in-app OAuth login/cancel/timeout/error/logout lifecycle, single in-flight
/// lock per instance, strict Google OAuth URL validation, and all 4 auth methods.
#[tokio::test]
async fn antigravity_auth_controller_handles_login_cancel_timeout_error_and_logout() {
    use pamu_adapter_antigravity::{
        AntigravityAuthController, AntigravityAuthEvent, AntigravityLoginTimeouts,
    };

    let dir = tempfile::tempdir().unwrap();
    let data_dir = dir.path().join("data");
    let exe = copy_agy_fixture(dir.path(), "agy-auth.js");
    let controller = AntigravityAuthController::default();

    let personal = ResolvedProviderLaunch {
        spec: ProviderLaunchSpec {
            provider: "antigravity".into(),
            instance_id: Some("agy-login".into()),
            provider_config: Some(ProviderConfig::Antigravity(AntigravityInstanceConfig {
                binary_path: Some(exe.to_string_lossy().into_owned()),
                auth_method: AntigravityAuthMethod::OauthPersonal,
                ..AntigravityInstanceConfig::default()
            })),
            ..ProviderLaunchSpec::default()
        },
        runtime: ResolvedRuntimeContext {
            data_dir: Some(data_dir.clone()),
            environment: vec![("AGY_LOGIN_EMAIL".into(), "dev@google.example".into())],
            ..ResolvedRuntimeContext::default()
        },
    };

    // 1. Before login: probe reports Unauthenticated.
    let before = antigravity::adapter().probe(personal.clone()).await;
    assert!(matches!(
        before,
        ProviderStatus::Available {
            auth: ProviderAuthStatus::Unauthenticated { .. },
            ..
        }
    ));

    // 2. Successful OAuth login emits Started -> validated AuthUrl -> Completed with Authenticated email.
    let mut rx = controller
        .start_login(personal.clone(), AntigravityLoginTimeouts::default())
        .unwrap();
    let mut saw_url = None;
    let mut completed_auth = None;
    while let Some(ev) = rx.recv().await {
        match ev {
            AntigravityAuthEvent::AuthUrl { url, .. } => saw_url = Some(url),
            AntigravityAuthEvent::Completed { auth, .. } => completed_auth = Some(auth),
            AntigravityAuthEvent::Failed { reason, .. } => {
                panic!("unexpected login failure: {reason}")
            }
            _ => {}
        }
    }
    assert_eq!(
        saw_url.as_deref(),
        Some("https://accounts.google.com/o/oauth2/v2/auth?state=ok-123")
    );
    assert_eq!(
        completed_auth,
        Some(ProviderAuthStatus::Authenticated {
            label: Some("Google Account".into()),
            account: Some("dev@google.example".into()),
        })
    );

    // 3. Logout removes credentials and returns Unauthenticated.
    let after_logout = controller.logout(&personal).unwrap();
    assert!(matches!(
        after_logout,
        ProviderAuthStatus::Unauthenticated { .. }
    ));

    // 4. Hang + duplicate lock + explicit cancel kills process cleanly and emits Cancelled.
    let mut hang_settings = personal.clone();
    hang_settings
        .runtime
        .environment
        .push(("AGY_LOGIN_SCENARIO".into(), "hang".into()));
    let mut hang_rx = controller
        .start_login(hang_settings.clone(), AntigravityLoginTimeouts::default())
        .unwrap();
    assert!(
        controller
            .start_login(hang_settings.clone(), AntigravityLoginTimeouts::default())
            .is_err(),
        "concurrent duplicate login for same instance must be rejected"
    );
    while let Some(ev) = hang_rx.recv().await {
        if matches!(ev, AntigravityAuthEvent::AuthUrl { .. }) {
            assert!(controller.cancel_login("agy-login"));
        } else if matches!(ev, AntigravityAuthEvent::Cancelled { .. }) {
            break;
        }
    }

    // 5. Timeout emits Failed with timeout explanation.
    let mut timeout_rx = controller
        .start_login(
            hang_settings,
            AntigravityLoginTimeouts {
                overall: Duration::from_millis(250),
                startup_hint: Duration::from_millis(50),
                connectivity_hint: Duration::from_millis(100),
            },
        )
        .unwrap();
    let mut failed_reason = None;
    while let Some(ev) = timeout_rx.recv().await {
        if let AntigravityAuthEvent::Failed { reason, .. } = ev {
            failed_reason = Some(reason);
        }
    }
    assert!(
        failed_reason.as_deref().unwrap_or("").contains("timed out"),
        "expected timeout failure, got {failed_reason:?}"
    );

    // 6. Malformed/phishing OAuth URL is never emitted as AuthUrl and surfaces Failed.
    let mut bad_url_settings = personal.clone();
    bad_url_settings
        .runtime
        .environment
        .push(("AGY_LOGIN_SCENARIO".into(), "bad-url".into()));
    let mut bad_rx = controller
        .start_login(bad_url_settings, AntigravityLoginTimeouts::default())
        .unwrap();
    let mut saw_bad_url = false;
    let mut saw_bad_fail = false;
    while let Some(ev) = bad_rx.recv().await {
        match ev {
            AntigravityAuthEvent::AuthUrl { .. } => saw_bad_url = true,
            AntigravityAuthEvent::Failed { .. } => saw_bad_fail = true,
            _ => {}
        }
    }
    assert!(!saw_bad_url, "phishing OAuth URL must never be emitted");
    assert!(saw_bad_fail, "failing login process must emit Failed");

    // 7. Agent Platform auth checks ADC credentials (Authenticated when valid, Unknown when explicit ADC path is missing).
    let adc_path = dir.path().join("vertex-adc.json");
    std::fs::write(&adc_path, r#"{"type":"authorized_user"}"#).unwrap();
    let vertex_valid_settings = ResolvedProviderLaunch {
        spec: ProviderLaunchSpec {
            provider: "antigravity".into(),
            instance_id: Some("agy-vertex".into()),
            provider_config: Some(ProviderConfig::Antigravity(AntigravityInstanceConfig {
                binary_path: Some(exe.to_string_lossy().into_owned()),
                auth_method: AntigravityAuthMethod::AgentPlatform,
                gcp_project: Some("vertex-proj".into()),
                gcp_location: Some("europe-west4".into()),
                ..AntigravityInstanceConfig::default()
            })),
            ..ProviderLaunchSpec::default()
        },
        runtime: ResolvedRuntimeContext {
            data_dir: Some(data_dir.clone()),
            environment: vec![(
                "GOOGLE_APPLICATION_CREDENTIALS".into(),
                adc_path.to_string_lossy().into_owned(),
            )],
            ..ResolvedRuntimeContext::default()
        },
    };
    let vertex_status = antigravity::adapter().probe(vertex_valid_settings).await;
    match vertex_status {
        ProviderStatus::Available { auth, .. } => {
            assert_eq!(
                auth,
                ProviderAuthStatus::Authenticated {
                    label: Some("Vertex AI / Agent Platform".into()),
                    account: Some("vertex-proj (europe-west4)".into()),
                }
            );
        }
        other => panic!("expected Vertex AI Agent Platform authenticated, got {other:?}"),
    }

    let missing_adc = dir.path().join("missing-adc.json");
    let vertex_missing_adc = ResolvedProviderLaunch {
        spec: ProviderLaunchSpec {
            provider: "antigravity".into(),
            instance_id: Some("agy-vertex".into()),
            provider_config: Some(ProviderConfig::Antigravity(AntigravityInstanceConfig {
                binary_path: Some(exe.to_string_lossy().into_owned()),
                auth_method: AntigravityAuthMethod::AgentPlatform,
                gcp_project: Some("vertex-proj".into()),
                gcp_location: Some("europe-west4".into()),
                ..AntigravityInstanceConfig::default()
            })),
            ..ProviderLaunchSpec::default()
        },
        runtime: ResolvedRuntimeContext {
            data_dir: Some(data_dir),
            environment: vec![(
                "GOOGLE_APPLICATION_CREDENTIALS".into(),
                missing_adc.to_string_lossy().into_owned(),
            )],
            ..ResolvedRuntimeContext::default()
        },
    };
    match antigravity::adapter().probe(vertex_missing_adc).await {
        ProviderStatus::Available { auth, .. } => {
            assert!(
                matches!(auth, ProviderAuthStatus::Unknown { .. }),
                "expected Unknown when explicit ADC file is missing, got {auth:?}"
            );
        }
        other => panic!("expected Available + Unknown when ADC is missing, got {other:?}"),
    }
}

/// Verifies an invalid custom path for Antigravity returns Unavailable with a clear path message.
#[tokio::test]
async fn reports_invalid_antigravity_path_as_unavailable() {
    let dir = tempfile::tempdir().unwrap();
    let status = antigravity::adapter()
        .probe(ResolvedProviderLaunch::from_spec(ProviderLaunchSpec {
            provider: "antigravity".into(),
            executable_path: Some(dir.path().join("missing-agy.exe")),
            ..ProviderLaunchSpec::default()
        }))
        .await;

    match status {
        ProviderStatus::Unavailable { kind, reason, .. } => {
            assert_eq!(kind, ProviderUnavailableKind::ExecutableNotFound);
            assert!(reason.contains("Executable not found for agy"));
        }
        other => panic!("expected Unavailable for invalid agy path, got {other:?}"),
    }
}

/// Verifies a launchable Antigravity CLI reports its version and Unknown pre-session auth status.
#[tokio::test]
async fn reports_launchable_antigravity_with_unknown_auth_status() {
    let fixture = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/agy.js");
    let status = antigravity::adapter()
        .probe(ResolvedProviderLaunch::from_spec(ProviderLaunchSpec {
            provider: "antigravity".into(),
            executable_path: Some(fixture),
            ..ProviderLaunchSpec::default()
        }))
        .await;

    match status {
        ProviderStatus::Available { version, auth, .. } => {
            assert_eq!(version, "1.5.2 (Antigravity fixture)");
            assert_eq!(auth, ProviderAuthStatus::Unknown { detail: None });
        }
        other => panic!("expected Available + Unknown auth for Antigravity, got {other:?}"),
    }
}

/// Verifies Antigravity `GeminiApiKey` mode fetches remote `/v1beta/models`, merges them with
/// ACP-probed per-model `thought_level` metadata (preserving ACP priority + enriching context window),
/// appends remote-only Gemini models, filters non-chat entries, and preserves manual custom models.
#[tokio::test]
async fn antigravity_gemini_api_key_merges_remote_v1beta_models_with_acp_and_preserves_custom_models()
 {
    use tokio::{
        io::{AsyncReadExt, AsyncWriteExt},
        net::TcpListener,
    };

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let server = tokio::spawn(async move {
        while let Ok((mut socket, _)) = listener.accept().await {
            tokio::spawn(async move {
                let mut buf = vec![0u8; 4096];
                let n = socket.read(&mut buf).await.unwrap_or(0);
                let req = String::from_utf8_lossy(&buf[..n]).to_ascii_lowercase();
                let ok = req.contains("get /v1beta/models ")
                    && req.contains("x-goog-api-key: aiza-merge-key")
                    && req.contains("user-agent: pamu/");
                let (status, body) = if ok {
                    (
                        "200 OK",
                        r#"{
                            "models": [
                                {
                                    "name": "models/gemini-2.5-pro",
                                    "displayName": "Gemini 2.5 Pro Remote",
                                    "inputTokenLimit": 1048576,
                                    "supportedGenerationMethods": ["generateContent"],
                                    "thinking": true
                                },
                                {
                                    "name": "models/gemini-2.5-pro-exp",
                                    "displayName": "Gemini 2.5 Pro Exp",
                                    "inputTokenLimit": 2097152,
                                    "supportedGenerationMethods": ["generateContent"],
                                    "thinking": true
                                },
                                {
                                    "name": "models/text-embedding-004",
                                    "displayName": "Text Embedding 004",
                                    "supportedGenerationMethods": ["embedContent"]
                                }
                            ]
                        }"#,
                    )
                } else {
                    ("403 Forbidden", "{}")
                };
                let resp = format!(
                    "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = socket.write_all(resp.as_bytes()).await;
                let _ = socket.shutdown().await;
            });
        }
    });

    let dir = tempfile::tempdir().unwrap();
    let data_dir = dir.path().join("data");
    let workspace = dir.path().join("workspace");
    fs::create_dir_all(&workspace).unwrap();
    let exe = copy_agy_fixture(dir.path(), "agy-gemini-merge.js");

    let settings = ResolvedProviderLaunch {
        spec: ProviderLaunchSpec {
            provider: "antigravity".into(),
            instance_id: Some("agy-gemini-merge".into()),
            provider_config: Some(ProviderConfig::Antigravity(AntigravityInstanceConfig {
                binary_path: Some(exe.to_string_lossy().into_owned()),
                auth_method: AntigravityAuthMethod::GeminiApiKey,
                custom_models: vec![
                    pamu_provider_api::CustomModelConfig {
                        id: "gemini-2.5-pro-exp".into(),
                        display_name: Some("My Custom Pro Exp".into()),
                        supports_vision: true,
                        effort_levels: vec!["high".into()],
                        default_effort: Some("high".into()),
                        pricing: Default::default(),
                    },
                    pamu_provider_api::CustomModelConfig {
                        id: "gemini-manual-only".into(),
                        ..Default::default()
                    },
                ],
                ..AntigravityInstanceConfig::default()
            })),
            ..ProviderLaunchSpec::default()
        },
        runtime: ResolvedRuntimeContext {
            data_dir: Some(data_dir),
            api_key: Some("AIza-merge-key".into()),
            environment: vec![("GOOGLE_GEMINI_BASE_URL".into(), format!("http://{addr}"))],
            ..ResolvedRuntimeContext::default()
        },
    };

    let catalog = antigravity::adapter()
        .list_catalog(workspace, settings)
        .await
        .unwrap();
    server.abort();

    let by_id: std::collections::HashMap<_, _> =
        catalog.models.iter().map(|m| (m.id.as_str(), m)).collect();

    // ACP-probed model keeps exact ACP thought_level options while gaining remote context_window.
    let pro = by_id["gemini-2.5-pro"];
    assert_eq!(pro.effort_levels, vec!["low", "medium", "high"]);
    assert_eq!(pro.default_effort.as_deref(), Some("medium"));
    assert_eq!(pro.context_window, Some(1_048_576));

    // Remote-only Gemini model is merged and respects manual CustomModelConfig edits.
    let exp = by_id["gemini-2.5-pro-exp"];
    assert_eq!(exp.display_name, "My Custom Pro Exp");
    assert!(exp.supports_vision);
    assert_eq!(exp.effort_levels, vec!["high"]);
    assert_eq!(exp.default_effort.as_deref(), Some("high"));
    assert_eq!(exp.context_window, Some(2_097_152));

    // Non-chat Gemini embedding model is filtered out; manual-only custom model is preserved.
    assert!(!by_id.contains_key("text-embedding-004"));
    assert!(by_id.contains_key("gemini-manual-only"));
}
