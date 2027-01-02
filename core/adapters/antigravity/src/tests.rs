//! Unit tests for the Antigravity adapter auth, discovery, environment, profile, and version cache.
#![expect(
    clippy::disallowed_methods,
    reason = "test fixtures and platform command wrappers invoke std::process::Command directly"
)]

mod auth {
    use std::{process::Stdio, time::Duration};

    use pamu_platform::process::ManagedChild;
    use pamu_provider_api::ResolvedProviderLaunch;
    use tokio::sync::{mpsc, oneshot};

    use crate::auth::*;

    /// Verifies Google OAuth URL validation accepts only strict HTTPS Google domains and rejects phishing/unsafe URLs.
    #[test]
    fn validates_strict_google_oauth_urls_only() {
        assert_eq!(
            extract_and_validate_oauth_url(
                "Open https://accounts.google.com/o/oauth2/v2/auth?client_id=123 to continue."
            ),
            Some("https://accounts.google.com/o/oauth2/v2/auth?client_id=123".into())
        );
        assert_eq!(
            extract_and_validate_oauth_url("Visit https://antigravity.google/auth/callback"),
            Some("https://antigravity.google/auth/callback".into())
        );

        for rejected in [
            "http://accounts.google.com/o/oauth2/v2/auth",
            "https://accounts.google.com.evil.example/oauth",
            "https://accounts.google.com@evil.example/oauth",
            r"https://evil.com\.google.com/oauth",
            "https://evil.com\\.google.com/oauth",
            "javascript:alert(1)",
            "file:///etc/passwd",
            "https://evil.example/google.com",
        ] {
            assert_eq!(
                extract_and_validate_oauth_url(rejected),
                None,
                "expected URL validator to reject {rejected}"
            );
        }
    }

    /// Verifies `run_login_task` parks cleanly without busy-spinning when stdout/stderr close before process exit.
    #[tokio::test]
    async fn login_task_does_not_busy_spin_when_stdio_closes_before_exit() {
        let dir = tempfile::tempdir().unwrap();
        let mut command = tokio::process::Command::new("node");
        command
            .arg("-e")
            .arg(
                "console.log('https://accounts.google.com/o/oauth2/v2/auth?client_id=test'); \
                 process.stdout.end(); \
                 process.stderr.end(); \
                 setTimeout(() => process.exit(0), 250);",
            )
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());

        let child = ManagedChild::spawn(command).unwrap();
        let (_cancel_tx, cancel_rx) = oneshot::channel();
        let (tx, mut rx) = mpsc::channel(16);
        let settings = ResolvedProviderLaunch::new("antigravity");

        let started_at = std::time::Instant::now();
        let handle = tokio::spawn(run_login_task(
            "antigravity".into(),
            settings,
            dir.path().to_path_buf(),
            child,
            cancel_rx,
            AntigravityLoginTimeouts {
                overall: Duration::from_secs(5),
                startup_hint: Duration::from_secs(4),
                connectivity_hint: Duration::from_secs(4),
            },
            tx,
        ));

        let mut saw_url = false;
        let mut saw_completed = false;
        while let Some(event) = rx.recv().await {
            match event {
                AntigravityAuthEvent::AuthUrl { url, .. } => {
                    assert!(url.starts_with("https://accounts.google.com/"));
                    saw_url = true;
                }
                AntigravityAuthEvent::Completed { .. } => {
                    saw_completed = true;
                }
                _ => {}
            }
        }
        handle.await.unwrap();
        assert!(saw_url, "expected validated OAuth URL before stdio closed");
        assert!(
            saw_completed,
            "expected clean completion after delayed exit"
        );
        assert!(
            started_at.elapsed() < Duration::from_secs(4),
            "login task took unexpectedly long"
        );
    }
}

mod discovery {
    use std::path::PathBuf;

    /// Verifies Windows and Unix fallback search directories match documented discovery precedence.
    #[test]
    fn builds_windows_and_unix_candidate_search_dirs() {
        let local = PathBuf::from(if cfg!(windows) {
            r"C:\Users\Dev\AppData\Local"
        } else {
            "/Users/dev/AppData/Local"
        });
        let home = PathBuf::from(if cfg!(windows) {
            r"C:\Users\Dev"
        } else {
            "/Users/dev"
        });

        let win_dirs = pamu_platform::process::extra_search_dirs_for(
            Some(pamu_platform::process::KnownCli::Antigravity),
            Some(&local),
            None,
            Some(&home),
            true,
            false,
        );
        assert_eq!(win_dirs[0], local.join("agy").join("bin"));
        assert_eq!(
            win_dirs[1],
            local.join("Programs").join("Antigravity").join("bin")
        );
        assert!(win_dirs.contains(&home.join(".antigravity").join("antigravity").join("bin")));
        assert!(win_dirs.contains(&home.join(".local").join("bin")));

        let unix_dirs = pamu_platform::process::extra_search_dirs_for(
            Some(pamu_platform::process::KnownCli::Antigravity),
            Some(&local),
            None,
            Some(&home),
            false,
            false,
        );
        assert!(unix_dirs.contains(&home.join(".antigravity").join("antigravity").join("bin")));
        assert!(unix_dirs.contains(&home.join(".local").join("bin")));
        assert!(unix_dirs.contains(&PathBuf::from("/usr/local/bin")));
        assert!(unix_dirs.contains(&PathBuf::from("/opt/homebrew/bin")));
    }
}

mod env {
    use std::path::Path;

    use pamu_provider_api::{
        AntigravityAuthMethod, AntigravityInstanceConfig, ProviderConfig, ProviderLaunchSpec,
        ResolvedProviderLaunch, ResolvedRuntimeContext,
    };

    use crate::env::*;

    /// Verifies narrowed Antigravity env rules:
    /// - `SSH_CONNECTION` is injected strictly for `OauthPersonal` when absent (preserving existing value),
    /// - live sessions (`temp_dir = None`) do not overwrite `TEMP`/`TMP`/`TMPDIR`,
    /// - unrelated host GCP credential/project vars are never stripped.
    #[test]
    fn builds_distinct_env_for_all_four_auth_methods() {
        let profile = Path::new("/tmp/profile-a");
        let temp = Path::new("/tmp/run-1");
        let preserved_gcp_vars = [
            "GOOGLE_APPLICATION_CREDENTIALS",
            "GOOGLE_CLOUD_PROJECT",
            "GOOGLE_CLOUD_LOCATION",
            "GOOGLE_CLOUD_QUOTA_PROJECT",
            "GCLOUD_PROJECT",
            "CLOUDSDK_CORE_PROJECT",
        ];

        // 1. oauth-personal injects SSH_CONNECTION only when neither host nor instance has one,
        //    and live sessions (temp_dir = None) do not overwrite TEMP/TMP/TMPDIR.
        let personal = ResolvedProviderLaunch::from_spec(ProviderLaunchSpec {
            provider: "antigravity".into(),
            provider_config: Some(ProviderConfig::Antigravity(AntigravityInstanceConfig {
                auth_method: AntigravityAuthMethod::OauthPersonal,
                ..AntigravityInstanceConfig::default()
            })),
            ..ProviderLaunchSpec::default()
        });
        let (remove, set) = build_antigravity_env_with_host(&personal, profile, None, None);
        assert!(remove.iter().any(|k| k == "GEMINI_API_KEY"));
        assert!(remove.iter().any(|k| k == "ELECTRON_RUN_AS_NODE"));
        for var in preserved_gcp_vars {
            assert!(
                !remove.iter().any(|k| k == var),
                "unrelated GCP env var {var} must not be stripped"
            );
        }
        assert!(
            set.iter()
                .any(|(k, v)| k == "SSH_CONNECTION" && v == SSH_CONNECTION_FILE_STORAGE_MARKER)
        );
        assert!(
            set.iter()
                .any(|(k, v)| k == "AGY_ACP_FORCE_FILE_STORAGE" && v == "1")
        );
        assert!(
            !set.iter()
                .any(|(k, _)| matches!(k.as_str(), "TEMP" | "TMP" | "TMPDIR")),
            "live session env must not overwrite TEMP/TMP/TMPDIR"
        );

        // Existing host SSH_CONNECTION is preserved untouched for OauthPersonal.
        let (_, set_with_host_ssh) = build_antigravity_env_with_host(
            &personal,
            profile,
            None,
            Some("10.0.0.2 54321 10.0.0.1 22"),
        );
        assert!(
            !set_with_host_ssh.iter().any(|(k, _)| k == "SSH_CONNECTION"),
            "existing host SSH_CONNECTION must be preserved rather than overwritten"
        );

        // Existing instance SSH_CONNECTION is also preserved untouched.
        let mut personal_with_instance_ssh = personal.clone();
        personal_with_instance_ssh.runtime.environment.push((
            "SSH_CONNECTION".into(),
            "192.168.1.5 1111 192.168.1.1 22".into(),
        ));
        let (_, set_inst_ssh) =
            build_antigravity_env_with_host(&personal_with_instance_ssh, profile, None, None);
        assert_eq!(
            set_inst_ssh
                .iter()
                .filter(|(k, _)| k == "SSH_CONNECTION")
                .map(|(_, v)| v.as_str())
                .collect::<Vec<_>>(),
            vec!["192.168.1.5 1111 192.168.1.1 22"]
        );

        // Short-lived probe env (Some(temp)) still redirects TEMP/TMP/TMPDIR.
        let (_, set_probe) = build_antigravity_env_with_host(&personal, profile, Some(temp), None);
        assert!(set_probe.iter().any(|(k, _)| k == "TEMP"));
        assert!(set_probe.iter().any(|(k, _)| k == "TMP"));
        assert!(set_probe.iter().any(|(k, _)| k == "TMPDIR"));
    }

    /// Verifies non-personal Antigravity auth modes (`OauthBusiness`, `GeminiApiKey`, `AgentPlatform`)
    /// never inject or strip `SSH_CONNECTION` or unrelated host GCP credential variables.
    #[test]
    fn non_personal_auth_methods_keep_ssh_and_unrelated_gcp_env_untouched() {
        let profile = Path::new("/tmp/profile-a");
        let preserved_gcp_vars = [
            "GOOGLE_APPLICATION_CREDENTIALS",
            "GOOGLE_CLOUD_PROJECT",
            "GOOGLE_CLOUD_LOCATION",
            "GOOGLE_CLOUD_QUOTA_PROJECT",
            "GCLOUD_PROJECT",
            "CLOUDSDK_CORE_PROJECT",
        ];

        // 2. oauth-business does NOT inject or strip SSH_CONNECTION.
        let business = ResolvedProviderLaunch::from_spec(ProviderLaunchSpec {
            provider: "antigravity".into(),
            provider_config: Some(ProviderConfig::Antigravity(AntigravityInstanceConfig {
                auth_method: AntigravityAuthMethod::OauthBusiness,
                gcp_project: Some("corp-proj".into()),
                gcp_location: Some("us-central1".into()),
                ..AntigravityInstanceConfig::default()
            })),
            ..ProviderLaunchSpec::default()
        });
        let (rem_biz, set_biz) = build_antigravity_env_with_host(&business, profile, None, None);
        assert!(!rem_biz.iter().any(|k| k == "SSH_CONNECTION"));
        assert!(!set_biz.iter().any(|(k, _)| k == "SSH_CONNECTION"));

        // 3. gemini-api-key does NOT inject or strip SSH_CONNECTION.
        let gemini_key = ResolvedProviderLaunch {
            spec: ProviderLaunchSpec {
                provider: "antigravity".into(),
                provider_config: Some(ProviderConfig::Antigravity(AntigravityInstanceConfig {
                    auth_method: AntigravityAuthMethod::GeminiApiKey,
                    ..AntigravityInstanceConfig::default()
                })),
                ..ProviderLaunchSpec::default()
            },
            runtime: ResolvedRuntimeContext {
                api_key: Some("gemini-key".into()),
                ..ResolvedRuntimeContext::default()
            },
        };
        let (rem_gk, set_gk) = build_antigravity_env_with_host(&gemini_key, profile, None, None);
        assert!(!rem_gk.iter().any(|k| k == "SSH_CONNECTION"));
        assert!(!set_gk.iter().any(|(k, _)| k == "SSH_CONNECTION"));

        // 4. agent-platform injects GOOGLE_API_KEY + Vertex AI vars without stripping unrelated GCP vars or SSH_CONNECTION.
        let platform = ResolvedProviderLaunch {
            spec: ProviderLaunchSpec {
                provider: "antigravity".into(),
                provider_config: Some(ProviderConfig::Antigravity(AntigravityInstanceConfig {
                    auth_method: AntigravityAuthMethod::AgentPlatform,
                    gcp_project: Some("proj-x".into()),
                    gcp_location: Some("us-east1".into()),
                    ..AntigravityInstanceConfig::default()
                })),
                ..ProviderLaunchSpec::default()
            },
            runtime: ResolvedRuntimeContext {
                api_key: Some("key-platform".into()),
                ..ResolvedRuntimeContext::default()
            },
        };
        let (rem_platform_key, set_platform) =
            build_antigravity_env_with_host(&platform, profile, None, None);
        assert!(!rem_platform_key.iter().any(|k| k == "SSH_CONNECTION"));
        for var in preserved_gcp_vars {
            assert!(!rem_platform_key.iter().any(|k| k == var));
        }
        assert!(
            set_platform
                .iter()
                .any(|(k, v)| k == "GOOGLE_API_KEY" && v == "key-platform")
        );
        assert!(
            set_platform
                .iter()
                .any(|(k, v)| k == "GOOGLE_CLOUD_PROJECT" && v == "proj-x")
        );
        assert!(
            set_platform
                .iter()
                .any(|(k, v)| k == "GOOGLE_CLOUD_LOCATION" && v == "us-east1")
        );
        assert!(
            set_platform
                .iter()
                .any(|(k, v)| k == "GOOGLE_GENAI_USE_VERTEXAI" && v == "true")
        );
    }
}

mod profile {
    use std::fs;

    use crate::profile::*;

    /// Verifies `RunTempGuard` cleans up on drop and `sweep_stale_run_temp_dirs` removes orphaned dirs
    /// without touching active concurrent runs.
    #[test]
    fn run_temp_guard_cleans_up_and_sweeper_preserves_active_runs() {
        let dir = tempfile::tempdir().unwrap();
        let active_guard = RunTempGuard::create(Some(dir.path()), "agy-1").unwrap();
        let active_path = active_guard.path().to_path_buf();
        assert!(active_path.is_dir());

        let stale_path = active_path.parent().unwrap().join("run-stale001");
        fs::create_dir_all(&stale_path).unwrap();
        fs::write(stale_path.join("leftover.tmp"), b"123").unwrap();

        let swept = sweep_stale_run_temp_dirs(dir.path());
        assert_eq!(swept, 1);
        assert!(!stale_path.exists(), "stale run dir must be swept");
        assert!(active_path.is_dir(), "active run dir must be preserved");

        drop(active_guard);
        assert!(
            !active_path.exists(),
            "dropped run temp dir must be deleted"
        );
    }

    /// Verifies lock-poison helpers fail fast without clearing or sweeping active run-temp entries.
    #[test]
    fn active_run_temp_lock_poison_fails_fast() {
        use std::{
            collections::HashSet,
            path::PathBuf,
            sync::{Arc, Mutex},
        };

        let registry = Arc::new(Mutex::new(HashSet::from([PathBuf::from("run-active")])));
        let poisoner = Arc::clone(&registry);
        let _ = std::thread::spawn(move || {
            let _guard = poisoner.lock().unwrap();
            panic!("intentional poison");
        })
        .join();

        let snap_res = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            snapshot_active_run_temps(&registry)
        }));
        assert!(
            snap_res.is_err(),
            "snapshot must panic on poisoned lock instead of sweeping active temp dirs"
        );

        let remove_res = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            remove_active_run_temp(&registry, PathBuf::from("run-active").as_path())
        }));
        assert!(
            remove_res.is_err(),
            "remove outside unwind must panic on poisoned lock"
        );
    }

    /// Verifies user skills linking exposes `~/.gemini/skills` files inside an isolated profile dir.
    #[test]
    fn links_user_skills_into_isolated_profile() {
        let dir = tempfile::tempdir().unwrap();
        let user_skills = dir.path().join("user-gemini-skills");
        let profile = dir.path().join("profile");
        fs::create_dir_all(&user_skills).unwrap();
        fs::create_dir_all(&profile).unwrap();
        fs::write(user_skills.join("tdd.md"), "# TDD Skill").unwrap();

        link_user_skills_into_profile(&user_skills, &profile).unwrap();
        assert_eq!(
            fs::read_to_string(profile.join("skills").join("tdd.md")).unwrap(),
            "# TDD Skill"
        );

        let agy_global_skills = dir.path().join("user-agy-skills");
        fs::create_dir_all(&agy_global_skills).unwrap();
        fs::write(agy_global_skills.join("deploy.md"), "# Deploy Skill").unwrap();
        link_antigravity_global_skills_into_profile(&agy_global_skills, &profile).unwrap();
        assert_eq!(
            fs::read_to_string(profile.join("antigravity").join("skills").join("deploy.md"))
                .unwrap(),
            "# Deploy Skill"
        );
    }
}

mod version_cache {
    use std::fs;

    use crate::version_cache::*;

    /// Verifies disk version cache hits on matching fingerprint, misses on size/mtime change, and supports invalidation.
    #[test]
    fn caches_invalidates_and_evicts_by_fingerprint() {
        let dir = tempfile::tempdir().unwrap();
        let data_dir = dir.path().join("data");
        let exe = dir.path().join("agy.exe");
        fs::write(&exe, b"binary-v1").unwrap();

        assert_eq!(lookup_cached_version(&data_dir, &exe), None);
        store_cached_version(&data_dir, &exe, "1.5.0").unwrap();
        assert_eq!(
            lookup_cached_version(&data_dir, &exe).as_deref(),
            Some("1.5.0")
        );

        // Mutating file size invalidates the fingerprint match immediately.
        fs::write(&exe, b"binary-v2-longer").unwrap();
        assert_eq!(lookup_cached_version(&data_dir, &exe), None);

        store_cached_version(&data_dir, &exe, "1.6.0").unwrap();
        assert_eq!(
            lookup_cached_version(&data_dir, &exe).as_deref(),
            Some("1.6.0")
        );

        invalidate_version_cache(&data_dir, Some(&exe)).unwrap();
        assert_eq!(lookup_cached_version(&data_dir, &exe), None);
    }

    #[test]
    fn antigravity_declares_and_preserves_question_capability() {
        use agent_client_protocol::v1::schema::AgentCapabilities;
        use pamu_adapter_acp::flavor::{AcpFlavor, negotiate_initialize_capabilities};

        let flavor = crate::AntigravityFlavor;
        let baseline = flavor.baseline_capabilities();
        assert!(baseline.question);

        let negotiated = negotiate_initialize_capabilities(baseline, &AgentCapabilities::default());
        assert!(negotiated.question);

        let parsed = crate::flavor::parse_antigravity_usage_json(&serde_json::json!({
            "models": [
                {
                    "id": "gemini-2.5-pro",
                    "label": "Gemini 2.5 Pro",
                    "remainingFraction": 0.25,
                    "resetAt": "2026-07-01T12:00:00Z"
                }
            ]
        }));
        assert_eq!(parsed.len(), 1);
        assert_eq!(parsed[0].window_id, "gemini-2.5-pro");
        assert_eq!(parsed[0].label, "Gemini 2.5 Pro");
        assert_eq!(parsed[0].used_percent, Some(75.0));
        assert!(parsed[0].reset_at_ms.is_some());
    }
}

mod catalog_cache {
    use std::fs;

    use pamu_adapter_acp::flavor::AcpFlavor;
    use pamu_provider_api::{
        AntigravityAuthMethod, AntigravityInstanceConfig, ModelInfo, ProviderCatalog,
        ProviderConfig, ProviderLaunchSpec, ResolvedProviderLaunch, ResolvedRuntimeContext,
        SlashCommandInfo, SlashCommandSource,
    };

    use crate::{
        AntigravityFlavor,
        profile::{load_model_catalog_cache, resolve_profile_dir, save_model_catalog_cache},
    };

    /// Builds deterministic Antigravity test launch settings backed by `data_dir`.
    fn make_agy_cache_test_settings(data_dir: &std::path::Path) -> ResolvedProviderLaunch {
        ResolvedProviderLaunch {
            spec: ProviderLaunchSpec {
                provider: "antigravity".into(),
                instance_id: Some("agy-cache-test".into()),
                provider_config: Some(ProviderConfig::Antigravity(AntigravityInstanceConfig {
                    auth_method: AntigravityAuthMethod::OauthPersonal,
                    custom_models: vec![
                        pamu_provider_api::CustomModelConfig {
                            id: "gemini-2.5-pro".into(),
                            ..Default::default()
                        },
                        pamu_provider_api::CustomModelConfig {
                            id: "custom-agy-model".into(),
                            ..Default::default()
                        },
                    ],
                    ..AntigravityInstanceConfig::default()
                })),
                ..ProviderLaunchSpec::default()
            },
            runtime: ResolvedRuntimeContext {
                data_dir: Some(data_dir.to_path_buf()),
                ..ResolvedRuntimeContext::default()
            },
        }
    }

    /// Verifies disk catalog hydration, non-empty protection, auth-method isolation,
    /// and `reconcile_observed_catalog` effort preservation without persisting `custom_models`.
    #[test]
    fn hydrates_disk_catalog_cache_preserves_effort_and_ignores_empty_updates() {
        let dir = tempfile::tempdir().unwrap();
        let settings = make_agy_cache_test_settings(dir.path());
        let profile_dir = resolve_profile_dir(&settings);
        fs::create_dir_all(&profile_dir).unwrap();

        let seeded = ProviderCatalog {
            models: vec![ModelInfo {
                id: "gemini-2.5-pro".into(),
                display_name: "Gemini 2.5 Pro".into(),
                supports_vision: true,
                effort_levels: vec!["low".into(), "high".into()],
                default_effort: Some("high".into()),
                ..ModelInfo::default()
            }],
            slash_commands: vec![SlashCommandInfo {
                name: "plan".into(),
                description: Some("Plan work".into()),
                argument_hint: None,
                source: SlashCommandSource::Native,
            }],
        };
        save_model_catalog_cache(&profile_dir, AntigravityAuthMethod::OauthPersonal, &seeded)
            .unwrap();

        // Empty saves must never wipe an existing non-empty disk cache.
        save_model_catalog_cache(
            &profile_dir,
            AntigravityAuthMethod::OauthPersonal,
            &ProviderCatalog::default(),
        )
        .unwrap();

        let flavor = AntigravityFlavor;
        assert_eq!(
            flavor.native_config_dir(&settings),
            Some(profile_dir.clone())
        );
        let hydrated = flavor
            .load_cached_catalog(&settings)
            .expect("disk cache should hydrate offline without spawning agy");
        let model_ids: Vec<&str> = hydrated.models.iter().map(|m| m.id.as_str()).collect();
        assert_eq!(model_ids, vec!["gemini-2.5-pro", "custom-agy-model"]);
        assert_eq!(hydrated.models[0].effort_levels, vec!["low", "high"]);
        assert_eq!(hydrated.models[0].default_effort.as_deref(), Some("high"));
        assert_eq!(hydrated.slash_commands.len(), 1);

        // Switching auth method must not read stale cache from a different auth method.
        let mut business_settings = settings.clone();
        business_settings.spec.provider_config =
            Some(ProviderConfig::Antigravity(AntigravityInstanceConfig {
                auth_method: AntigravityAuthMethod::OauthBusiness,
                ..AntigravityInstanceConfig::default()
            }));
        assert!(flavor.load_cached_catalog(&business_settings).is_none());

        let empty_reconciled =
            flavor.reconcile_observed_catalog(&settings, ProviderCatalog::default(), None);
        assert_eq!(empty_reconciled.models.len(), 2);
        let live_reconciled = flavor.reconcile_observed_catalog(
            &settings,
            ProviderCatalog {
                models: vec![
                    ModelInfo {
                        id: "gemini-2.5-pro".into(),
                        display_name: "Gemini 2.5 Pro Updated".into(),
                        supports_vision: true,
                        effort_levels: vec!["medium".into()],
                        default_effort: Some("medium".into()),
                        ..ModelInfo::default()
                    },
                    ModelInfo {
                        id: "gemini-2.0-flash-lite".into(),
                        display_name: "Flash Lite".into(),
                        supports_vision: true,
                        effort_levels: vec!["medium".into()],
                        default_effort: Some("medium".into()),
                        ..ModelInfo::default()
                    },
                ],
                slash_commands: Vec::new(),
            },
            None,
        );
        let live_ids: Vec<&str> = live_reconciled
            .models
            .iter()
            .map(|m| m.id.as_str())
            .collect();
        assert_eq!(
            live_ids,
            vec![
                "gemini-2.5-pro",
                "gemini-2.0-flash-lite",
                "custom-agy-model"
            ]
        );
        let updated =
            load_model_catalog_cache(&profile_dir, AntigravityAuthMethod::OauthPersonal).unwrap();
        let disk_ids: Vec<&str> = updated.models.iter().map(|m| m.id.as_str()).collect();
        assert_eq!(disk_ids, vec!["gemini-2.5-pro", "gemini-2.0-flash-lite"]);
        assert_eq!(updated.models[0].display_name, "Gemini 2.5 Pro Updated");
        assert_eq!(updated.models[0].effort_levels, vec!["low", "high"]);
        assert_eq!(updated.models[0].default_effort.as_deref(), Some("high"));
        assert_eq!(updated.slash_commands.len(), 1);
    }

    /// Verifies `reconcile_observed_catalog` preserves both cached no-thinking (`[]`) and thinking
    /// effort lists for non-active models when switching active session models.
    #[test]
    fn reconcile_observed_catalog_preserves_efforts_across_active_switches() {
        let dir = tempfile::tempdir().unwrap();
        let settings = make_agy_cache_test_settings(dir.path());
        let profile_dir = resolve_profile_dir(&settings);
        fs::create_dir_all(&profile_dir).unwrap();

        let seeded = ProviderCatalog {
            models: vec![
                ModelInfo {
                    id: "gemini-2.5-pro".into(),
                    display_name: "Gemini 2.5 Pro".into(),
                    description: None,
                    supports_vision: true,
                    supports_tools: None,
                    effort_levels: vec!["low".into(), "high".into()],
                    default_effort: Some("high".into()),
                    context_window: None,
                },
                ModelInfo {
                    id: "gemini-2.0-flash-lite".into(),
                    display_name: "Flash Lite".into(),
                    description: None,
                    supports_vision: true,
                    supports_tools: None,
                    effort_levels: Vec::new(),
                    default_effort: None,
                    context_window: None,
                },
            ],
            slash_commands: Vec::new(),
        };
        save_model_catalog_cache(&profile_dir, AntigravityAuthMethod::OauthPersonal, &seeded)
            .unwrap();

        let flavor = AntigravityFlavor;
        let thinking_active = flavor.reconcile_observed_catalog(
            &settings,
            ProviderCatalog {
                models: seeded
                    .models
                    .iter()
                    .map(|m| ModelInfo {
                        effort_levels: vec!["low".into(), "high".into()],
                        default_effort: Some("high".into()),
                        ..m.clone()
                    })
                    .collect(),
                slash_commands: Vec::new(),
            },
            Some("gemini-2.5-pro"),
        );
        assert!(
            thinking_active.models[1].effort_levels.is_empty(),
            "active thinking model must not overwrite cached no-thinking model"
        );

        let no_thinking_active = flavor.reconcile_observed_catalog(
            &settings,
            ProviderCatalog {
                models: seeded
                    .models
                    .iter()
                    .map(|m| ModelInfo {
                        effort_levels: Vec::new(),
                        default_effort: None,
                        ..m.clone()
                    })
                    .collect(),
                slash_commands: Vec::new(),
            },
            Some("gemini-2.0-flash-lite"),
        );
        assert_eq!(
            no_thinking_active.models[0].effort_levels,
            vec!["low", "high"]
        );
        assert!(no_thinking_active.models[1].effort_levels.is_empty());
    }

    /// Verifies `run_login_task` drains `last_error_line` after a short-lived failing child exits,
    /// continues reading past an oversized (>64 KiB) line, and redacts `secret_values`.
    #[tokio::test]
    async fn run_login_task_drains_short_lived_error_line_past_oversized_line() {
        use std::{process::Stdio, time::Duration};

        use pamu_platform::process::ManagedChild;
        use pamu_provider_api::{AntigravityAuthEvent, ProviderLaunchSpec, ResolvedRuntimeContext};
        use tokio::sync::{mpsc, oneshot};

        use crate::auth::{AntigravityLoginTimeouts, run_login_task};

        let node = pamu_platform::process::resolve_executable(
            "node",
            None,
            pamu_platform::process::native_entry,
        )
        .expect("node executable must be available for antigravity auth test");
        let secret = "agy-login-secret-token-777";
        let mut cmd = pamu_platform::process::command(&node);
        cmd.args([
            "-e",
            &format!(
                "process.stderr.write('x'.repeat(70000) + '\\nfatal oauth failure {secret}\\n', () => process.exit(1));"
            ),
        ])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

        let child = ManagedChild::spawn(cmd).expect("spawn short-lived failing child");
        let dir = tempfile::tempdir().unwrap();
        let launch = ResolvedProviderLaunch {
            spec: ProviderLaunchSpec {
                provider: "antigravity".into(),
                ..Default::default()
            },
            runtime: ResolvedRuntimeContext {
                data_dir: Some(dir.path().to_path_buf()),
                secret_values: vec![secret.to_string()],
                ..Default::default()
            },
        };
        let (_cancel_tx, cancel_rx) = oneshot::channel();
        let (tx, mut rx) = mpsc::channel(16);

        run_login_task(
            "antigravity".into(),
            launch,
            dir.path().to_path_buf(),
            child,
            cancel_rx,
            AntigravityLoginTimeouts {
                overall: Duration::from_secs(10),
                startup_hint: Duration::from_secs(5),
                connectivity_hint: Duration::from_secs(5),
            },
            tx,
        )
        .await;

        let mut failed_reason = None;
        while let Some(ev) = rx.recv().await {
            if let AntigravityAuthEvent::Failed { reason, .. } = ev {
                failed_reason = Some(reason);
            }
        }
        let reason = failed_reason.expect("expected Failed event from exiting child");
        assert!(
            reason.contains("fatal oauth failure"),
            "expected drained last_error_line in failure reason, got: {reason}"
        );
        assert!(
            !reason.contains(secret),
            "secret leaked into Antigravity login failure reason: {reason}"
        );
        assert!(
            reason.contains("[REDACTED]"),
            "expected redacted secret marker in failure reason: {reason}"
        );
    }

    /// Verifies concurrent `save_runtime_modes` and `store_cached_version` calls remain valid JSON
    /// and never lose keys or corrupt files under atomic RMW locking.
    #[test]
    fn concurrent_profile_and_version_cache_writes_are_atomic_and_race_free() {
        use std::sync::Arc;

        use crate::{
            profile::{load_runtime_modes, save_runtime_modes},
            version_cache::{lookup_cached_version, store_cached_version},
        };

        let dir = tempfile::tempdir().unwrap();
        let profile_dir = Arc::new(dir.path().join("profile"));
        fs::create_dir_all(profile_dir.as_ref()).unwrap();
        let fake_exe_a = dir.path().join("agy-a.bin");
        let fake_exe_b = dir.path().join("agy-b.bin");
        fs::write(&fake_exe_a, b"binary-a").unwrap();
        fs::write(&fake_exe_b, b"binary-b").unwrap();

        let data_dir = Arc::new(dir.path().to_path_buf());
        let handles: Vec<_> = (0..4)
            .map(|idx| {
                let p = Arc::clone(&profile_dir);
                let d = Arc::clone(&data_dir);
                let exe = if idx % 2 == 0 {
                    fake_exe_a.clone()
                } else {
                    fake_exe_b.clone()
                };
                let method = if idx % 2 == 0 {
                    AntigravityAuthMethod::OauthPersonal
                } else {
                    AntigravityAuthMethod::OauthBusiness
                };
                std::thread::spawn(move || {
                    for _ in 0..8 {
                        save_runtime_modes(&p, method, &["default".into(), "plan".into()]).unwrap();
                        store_cached_version(&d, &exe, "1.2.3").unwrap();
                    }
                })
            })
            .collect();
        for handle in handles {
            handle.join().unwrap();
        }
        assert_eq!(
            load_runtime_modes(&profile_dir, AntigravityAuthMethod::OauthPersonal),
            vec!["default", "plan"]
        );
        assert_eq!(
            load_runtime_modes(&profile_dir, AntigravityAuthMethod::OauthBusiness),
            vec!["default", "plan"]
        );
        assert_eq!(
            lookup_cached_version(dir.path(), &fake_exe_a).as_deref(),
            Some("1.2.3")
        );
        assert_eq!(
            lookup_cached_version(dir.path(), &fake_exe_b).as_deref(),
            Some("1.2.3")
        );
    }

    /// Verifies Antigravity wire-exit escaping neutralizes standalone `/command` triggers in
    /// handoff context while keeping filesystem paths, ratios, and closing XML tags intact.
    #[test]
    fn escapes_handoff_slash_triggers_without_breaking_paths_or_closing_tags() {
        let flavor = AntigravityFlavor;
        let input = "<earlier_conversation>\nUser: run /review and /deploy-prod now\nCheck /usr/local/bin/foo.rs and a/b.\n</earlier_conversation>";
        let escaped = flavor.escape_handoff_context(input);
        assert_eq!(
            escaped.as_ref(),
            "<earlier_conversation>\nUser: run /\u{2060}review and /\u{2060}deploy-prod now\nCheck /usr/local/bin/foo.rs and a/b.\n</earlier_conversation>"
        );
    }

    /// Verifies ACP + remote Gemini catalog merge preserves ACP effort priority, enriches context
    /// windows from remote `/v1beta/models`, and appends unique remote-only models deduplicated.
    #[test]
    fn merges_acp_and_remote_gemini_models_with_acp_priority() {
        let acp = vec![
            ModelInfo {
                id: "gemini-2.5-pro".into(),
                display_name: "Gemini 2.5 Pro".into(),
                description: None,
                supports_vision: true,
                supports_tools: None,
                effort_levels: vec!["low".into(), "high".into()],
                default_effort: Some("high".into()),
                context_window: None,
            },
            ModelInfo {
                id: "gemini-2.0-flash-lite".into(),
                display_name: "Gemini 2.0 Flash Lite".into(),
                description: Some("ACP desc".into()),
                supports_vision: true,
                supports_tools: None,
                effort_levels: Vec::new(),
                default_effort: None,
                context_window: None,
            },
        ];
        let remote = vec![
            ModelInfo {
                id: "GEMINI-2.5-PRO".into(),
                display_name: "Gemini 2.5 Pro Remote".into(),
                description: Some("Remote desc".into()),
                supports_vision: false,
                supports_tools: Some(true),
                effort_levels: vec!["low".into(), "medium".into(), "high".into()],
                default_effort: Some("medium".into()),
                context_window: Some(1_048_576),
            },
            ModelInfo {
                id: "gemini-2.5-flash".into(),
                display_name: "Gemini 2.5 Flash".into(),
                description: Some("Fast model".into()),
                supports_vision: true,
                supports_tools: None,
                effort_levels: vec!["low".into(), "medium".into(), "high".into()],
                default_effort: Some("medium".into()),
                context_window: Some(1_048_576),
            },
        ];

        let merged = crate::catalog::merge_acp_and_gemini_models(acp, remote);
        let ids: Vec<&str> = merged.iter().map(|m| m.id.as_str()).collect();
        assert_eq!(
            ids,
            vec![
                "gemini-2.5-pro",
                "gemini-2.0-flash-lite",
                "gemini-2.5-flash"
            ]
        );
        // ACP model keeps its ACP efforts and display name while gaining remote context_window/description.
        assert_eq!(merged[0].display_name, "Gemini 2.5 Pro");
        assert_eq!(merged[0].effort_levels, vec!["low", "high"]);
        assert_eq!(merged[0].default_effort.as_deref(), Some("high"));
        assert_eq!(merged[0].context_window, Some(1_048_576));
        assert_eq!(merged[0].description.as_deref(), Some("Remote desc"));
        assert_eq!(merged[0].supports_tools, Some(true));
        // Remote-only model appended intact.
        assert_eq!(merged[2].context_window, Some(1_048_576));
        assert_eq!(merged[2].effort_levels, vec!["low", "medium", "high"]);
    }
}
