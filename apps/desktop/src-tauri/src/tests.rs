//! Top-level desktop host assembly tests (diagnostic bundle, NSIS hooks, and IPC permissions).

mod diagnostics_bundle_tests {
    use pamu_agent_runtime::host_contracts::{OutboundProxyMode, OutboundProxySettings};
    use pamu_provider_api::{
        OpenCodeInstanceConfig, PiInstanceConfig, ProviderConfig, ProviderEnvVarEntry,
        ProviderInstanceConfig, ProviderKind,
    };

    use crate::{
        diagnostics_bundle::{build_provider_snapshot, build_settings_snapshot},
        host_store::settings::DesktopSettings,
    };

    /// Verifies `build_provider_snapshot` strips secret references and sensitive environment values.
    #[test]
    fn provider_snapshot_never_exposes_secret_refs_or_sensitive_env_values() {
        let instance = ProviderInstanceConfig {
            id: "opencode-custom".to_string(),
            provider_kind: ProviderKind::OpenCode,
            display_name: "Remote".to_string(),
            accent_color: None,
            enabled: true,
            builtin_default: false,
            environment: vec![
                ProviderEnvVarEntry {
                    name: "SECRET_TOKEN".to_string(),
                    sensitive: true,
                    value: Some("should-never-appear".to_string()),
                    secret_ref: Some("sec_0123456789abcdef".to_string()),
                },
                ProviderEnvVarEntry {
                    name: "HTTP_PROXY".to_string(),
                    sensitive: false,
                    value: Some("http://localhost:8080".to_string()),
                    secret_ref: None,
                },
            ],
            config: ProviderConfig::OpenCode(OpenCodeInstanceConfig {
                binary_path: None,
                server_url: Some("https://opencode.local:4096".to_string()),
                server_password_secret_ref: Some("sec_fedcba9876543210".to_string()),
                custom_models: vec![],
            }),
            hidden_models: Vec::new(),
            favorite_models: Vec::new(),
            cost_multiplier_bps: None,
            last_permission_mode: None,
            last_model_id: None,
            last_reasoning_effort: None,
        };

        let snap = build_provider_snapshot(&instance);
        assert!(snap.has_server_password);

        let serialized = serde_json::to_string(&snap).unwrap();
        assert!(!serialized.contains("should-never-appear"));
        assert!(!serialized.contains("sec_0123456789abcdef"));
        assert!(!serialized.contains("sec_fedcba9876543210"));
        assert!(serialized.contains("HTTP_PROXY"));

        let pi_instance = ProviderInstanceConfig {
            id: "pi-custom".to_string(),
            provider_kind: ProviderKind::Pi,
            display_name: "Pi".to_string(),
            accent_color: None,
            enabled: true,
            builtin_default: false,
            environment: vec![],
            config: ProviderConfig::Pi(pamu_provider_api::PiInstanceConfig {
                binary_path: None,
                launch_args: Some(
                    "--api-key custom-secret-val --model=m --token=t-val".to_string(),
                ),
                custom_models: vec![],
            }),
            hidden_models: Vec::new(),
            favorite_models: Vec::new(),
            cost_multiplier_bps: None,
            last_permission_mode: None,
            last_model_id: None,
            last_reasoning_effort: None,
        };
        let pi_snap = serde_json::to_string(&build_provider_snapshot(&pi_instance)).unwrap();
        assert!(!pi_snap.contains("custom-secret-val"));
        assert!(!pi_snap.contains("t-val"));
        assert!(pi_snap.contains("[REDACTED]"));
    }

    /// Verifies `build_settings_snapshot` captures every non-sensitive `settings.json` v1 field
    /// without exposing any `sec_*` references or provider secrets.
    #[test]
    fn settings_snapshot_includes_all_v1_fields_without_secret_refs() {
        let settings = DesktopSettings {
            close_to_tray: true,
            launch_at_login: true,
            start_minimized_to_tray: true,
            ui_zoom_percent: 120,
            ui_font_size: 16,
            ui_font_family: Some("Inter".to_string()),
            code_font_size: 15,
            code_font_family: Some("Fira Code".to_string()),
            code_word_wrap: true,
            terminal_font_size: 14,
            terminal_font_family: Some("MesloLGS NF".to_string()),
            preferred_external_editor: Some("code".to_string()),
            worktrees_directory: Some(r"D:\PamuWorktrees".to_string()),
            previous_worktrees_directories: vec![r"D:\OldWorktrees".to_string()],
            outbound_proxy: OutboundProxySettings {
                mode: OutboundProxyMode::Custom,
                custom_url: Some("http://127.0.0.1:7890".to_string()),
                no_proxy: Some("localhost".to_string()),
                username: None,
                password_secret_ref: None,
                custom_ca_cert_path: None,
            },
            disabled_user_skills: vec!["demo-skill".to_string()],
            ..DesktopSettings::default()
        };

        let snap = build_settings_snapshot(&settings);
        assert_eq!(snap.version, 1);
        assert!(snap.close_to_tray);
        assert!(snap.launch_at_login);
        assert!(snap.start_minimized_to_tray);
        assert_eq!(snap.ui_zoom_percent, 120);
        assert_eq!(snap.ui_font_size, 16);
        assert_eq!(snap.ui_font_family.as_deref(), Some("Inter"));
        assert_eq!(snap.code_font_size, 15);
        assert_eq!(snap.code_font_family.as_deref(), Some("Fira Code"));
        assert!(snap.code_word_wrap);
        assert_eq!(snap.terminal_font_size, 14);
        assert_eq!(snap.terminal_font_family.as_deref(), Some("MesloLGS NF"));
        assert_eq!(snap.preferred_external_editor.as_deref(), Some("code"));
        assert_eq!(
            snap.worktrees_directory.as_deref(),
            Some(r"D:\PamuWorktrees")
        );
        assert_eq!(
            snap.previous_worktrees_directories,
            vec![r"D:\OldWorktrees".to_string()]
        );
        assert_eq!(snap.outbound_proxy_mode, OutboundProxyMode::Custom);
        assert_eq!(
            snap.outbound_proxy_custom_url.as_deref(),
            Some("http://127.0.0.1:7890")
        );
        assert_eq!(snap.outbound_proxy_no_proxy.as_deref(), Some("localhost"));
        assert_eq!(snap.disabled_user_skills, vec!["demo-skill".to_string()]);
        assert_eq!(
            snap.provider_instance_count,
            settings.provider_instances.len()
        );
        assert_eq!(snap.external_mcp_server_count, 0);
    }

    /// Verifies `collect_known_secrets_for_diagnostics` fails closed whenever `secrets.enc` exists
    /// on disk (both with initialized services and when `host.services()` is `None`) and cannot be
    /// decrypted, preventing silent unredacted diagnostic bundle export.
    #[test]
    fn diagnostics_bundle_fails_closed_when_secrets_vault_is_unreadable() {
        use pamu_agent_runtime::CommandFailureCode;

        use crate::{
            diagnostics_bundle::collect_known_secrets_for_diagnostics,
            host_store::{secrets::InstanceSecretStore, tests::InMemoryMasterKeyProvider},
        };

        let dir = tempfile::tempdir().unwrap();
        let empty_dir = tempfile::tempdir().unwrap();
        let keyring = InMemoryMasterKeyProvider::new_arc();
        let writer = InstanceSecretStore::with_key_provider(dir.path(), keyring.clone());
        let _ = writer.put_new("top-secret-must-never-leak").unwrap();

        // Readable vault yields stored secrets for redaction.
        let ok_secrets = collect_known_secrets_for_diagnostics(Some(&writer), None, |_| {
            unreachable!("fallback store must not be constructed when services store exists")
        })
        .unwrap();
        assert_eq!(ok_secrets, vec!["top-secret-must-never-leak".to_string()]);

        // When host services are uninitialized and no `secrets.enc` exists, export is permitted.
        let no_vault = collect_known_secrets_for_diagnostics(None, Some(empty_dir.path()), |_| {
            unreachable!("fallback store must not be constructed when secrets.enc is absent")
        })
        .unwrap();
        assert!(no_vault.is_empty());

        // When host services are uninitialized and data dir cannot be resolved, fail closed.
        let missing_dir_err = collect_known_secrets_for_diagnostics(None, None, |_| {
            unreachable!("fallback store must not be constructed without data dir")
        })
        .expect_err("missing data dir must fail closed");
        assert_eq!(
            missing_dir_err.envelope().code,
            CommandFailureCode::CredentialVaultUnreadable
        );

        // When host services are uninitialized and readable `secrets.enc` exists, decrypt via fallback.
        let fallback_keyring = keyring.clone();
        let fallback_ok = collect_known_secrets_for_diagnostics(None, Some(dir.path()), |path| {
            InstanceSecretStore::with_key_provider(path, fallback_keyring)
        })
        .unwrap();
        assert_eq!(fallback_ok, vec!["top-secret-must-never-leak".to_string()]);

        // Missing master key on an existing vault must fail closed both with and without host services.
        keyring.clear_key();
        let unreadable = InstanceSecretStore::with_key_provider(dir.path(), keyring.clone());
        let err = collect_known_secrets_for_diagnostics(Some(&unreadable), None, |_| {
            unreachable!("fallback store unused")
        })
        .expect_err("unreadable vault must reject diagnostic export");
        assert_eq!(
            err.envelope().code,
            CommandFailureCode::CredentialVaultUnreadable
        );

        let fallback_unreadable_err =
            collect_known_secrets_for_diagnostics(None, Some(dir.path()), |path| {
                InstanceSecretStore::with_key_provider(path, keyring)
            })
            .expect_err("unreadable fallback secrets.enc must fail closed when services is None");
        assert_eq!(
            fallback_unreadable_err.envelope().code,
            CommandFailureCode::CredentialVaultUnreadable
        );
    }

    /// Verifies Pi `launch_args` are tokenized via `pamu_platform::tokenize_cli_args` so quoted
    /// multi-word secrets (such as `--api-key "my secret value"`) are redacted cleanly without
    /// leaking any fragment, and malformed unbalanced quotes fail closed.
    #[test]
    fn pi_launch_args_redacts_quoted_secret_values() {
        let pi_quoted = ProviderInstanceConfig {
            id: "pi-quoted".to_string(),
            provider_kind: ProviderKind::Pi,
            display_name: "Pi Quoted".to_string(),
            accent_color: None,
            enabled: true,
            builtin_default: false,
            environment: Vec::new(),
            config: ProviderConfig::Pi(PiInstanceConfig {
                launch_args: Some(r#"--api-key "my secret value" --model sonnet"#.to_string()),
                ..PiInstanceConfig::default()
            }),
            hidden_models: Vec::new(),
            favorite_models: Vec::new(),
            cost_multiplier_bps: None,
            last_permission_mode: None,
            last_model_id: None,
            last_reasoning_effort: None,
        };
        let snap = build_provider_snapshot(&pi_quoted);
        assert_eq!(
            snap.launch_args,
            vec!["--api-key", "[REDACTED]", "--model", "sonnet"]
        );
        let serialized = serde_json::to_string(&snap).unwrap();
        assert!(!serialized.contains("my secret value"));
        assert!(!serialized.contains("secret"));

        let pi_unbalanced = ProviderInstanceConfig {
            config: ProviderConfig::Pi(PiInstanceConfig {
                launch_args: Some(r#"--api-key "unterminated secret"#.to_string()),
                ..PiInstanceConfig::default()
            }),
            ..pi_quoted
        };
        let unbalanced_snap = build_provider_snapshot(&pi_unbalanced);
        assert_eq!(unbalanced_snap.launch_args, vec!["[REDACTED]"]);
    }
}

mod nsis_hooks_tests {
    use std::{fs, path::PathBuf};

    /// Verifies official NSIS configuration preserves installation separation and data ownership.
    #[test]
    fn windows_nsis_hooks_enforce_separation_and_ownership_invariants() {
        let crate_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
        let base_conf_raw = fs::read_to_string(crate_dir.join("tauri.conf.json")).unwrap();
        let base_conf: serde_json::Value = serde_json::from_str(&base_conf_raw).unwrap();
        assert!(
            base_conf["bundle"]["windows"]["nsis"]["installerHooks"].is_null(),
            "tauri.conf.json must not shadow tauri.windows.conf.json installerHooks"
        );

        let win_conf_raw = fs::read_to_string(crate_dir.join("tauri.windows.conf.json")).unwrap();
        let win_conf: serde_json::Value = serde_json::from_str(&win_conf_raw).unwrap();
        assert!(base_conf["bundle"]["windows"]["nsis"]["template"].is_null());
        assert!(win_conf["bundle"]["windows"]["nsis"]["template"].is_null());
        let hook_path = win_conf["bundle"]["windows"]["nsis"]["installerHooks"]
            .as_str()
            .expect("tauri.windows.conf.json must configure bundle.windows.nsis.installerHooks");
        assert_eq!(hook_path, "windows/hooks.nsi");
        let hooks = fs::read_to_string(crate_dir.join(hook_path)).unwrap();
        assert!(hooks.contains("Var PamuShouldCleanData"));
        assert!(hooks.contains("!macro PAMU_REJECT_DIR_OVERLAP"));
        assert!(hooks.contains("!macro NSIS_HOOK_PREINSTALL"));
        assert!(hooks.contains("!macro NSIS_HOOK_PREUNINSTALL"));
        assert!(hooks.contains("!macro NSIS_HOOK_POSTUNINSTALL"));
        assert!(hooks.contains("$DeleteAppDataCheckboxState = 1"));
        assert!(hooks.contains("StrCpy $DeleteAppDataCheckboxState 0"));
        assert!(hooks.contains("$UpdateMode <> 1"));
        assert!(hooks.contains("$PROFILE\\.pamu\\data"));
        assert!(hooks.contains("$PROFILE\\.pamu\\data\\providers"));
        assert!(hooks.contains("$PROFILE\\.pamu\\data\\antigravity-tmp"));
        assert!(hooks.contains("$LOCALAPPDATA\\pamu-webview"));
        // Non-upgrade full uninstall must unconditionally clean Pamu-owned Windows login autostart
        // values (matching `productName` / `AUTOSTART_APP_NAME`) without wiping other apps' Run keys.
        let post_uninstall = hooks
            .split("!macro NSIS_HOOK_POSTUNINSTALL")
            .nth(1)
            .expect("NSIS_HOOK_POSTUNINSTALL body");
        let run_cleanup = r#"DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "${PRODUCTNAME}""#;
        let startup_approved_cleanup = r#"DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run" "${PRODUCTNAME}""#;
        assert!(post_uninstall.contains(run_cleanup));
        assert!(post_uninstall.contains(startup_approved_cleanup));
        let run_pos = post_uninstall.find(run_cleanup).unwrap();
        let data_cleanup_pos = post_uninstall.find("$PamuShouldCleanData = 1").unwrap();
        assert!(
            run_pos < data_cleanup_pos,
            "autostart registry cleanup must execute on every non-upgrade full uninstall, not only when DeleteAppData is checked"
        );
        let managed_skills_cleanup = r#"Delete "$PROFILE\.pamu\data\managed-skills.json""#;
        let managed_skills_pos = post_uninstall
            .find(managed_skills_cleanup)
            .expect("NSIS_HOOK_POSTUNINSTALL must clean managed-skills.json on data cleanup");
        assert!(
            managed_skills_pos > data_cleanup_pos,
            "managed-skills.json deletion must be guarded by $PamuShouldCleanData = 1"
        );
        assert!(
            !hooks.contains(r#"DeleteRegKey HKCU "Software\Microsoft\Windows\CurrentVersion\Run""#)
        );
        assert!(
            !hooks
                .contains(r#"DeleteRegKey SHCTX "Software\Microsoft\Windows\CurrentVersion\Run""#)
        );
        let expected_product_name = if cfg!(debug_assertions) {
            let dev_conf_raw = fs::read_to_string(crate_dir.join("tauri.dev.conf.json")).unwrap();
            let dev_conf: serde_json::Value = serde_json::from_str(&dev_conf_raw).unwrap();
            dev_conf["productName"].as_str().unwrap().to_string()
        } else {
            base_conf["productName"].as_str().unwrap().to_string()
        };
        assert_eq!(crate::AUTOSTART_APP_NAME, expected_product_name);
        assert_eq!(base_conf["productName"], "Pamu");
        assert!(!hooks.contains("$APPDATA\\pamu"));
        assert!(!hooks.contains("win.buktal.pamu"));
        assert!(!hooks.contains("Delete \"$LOCALAPPDATA\\Pamu"));
        assert!(!hooks.contains("PAMU_REMOVE_DIR_SAFE \"$LOCALAPPDATA\\Pamu"));
        assert!(!hooks.contains("PAMU_REJECT_DIR_OVERLAP \"$R0\" \"$LOCALAPPDATA\\Pamu\""));
        assert!(!hooks.contains("Delete \"$PROFILE\\.pamu\\worktrees"));
        assert!(!hooks.contains("Delete \"$PROFILE\\.pamu\\dev"));
        assert!(!hooks.contains("PAMU_REMOVE_DIR_SAFE \"$PROFILE\\.pamu\\worktrees"));
        assert!(!hooks.contains("PAMU_REMOVE_DIR_SAFE \"$PROFILE\\.pamu\\dev"));
        // Must NEVER use NSIS `RMDir /r` (which traverses NTFS junctions and would wipe external targets or `worktrees\`).
        assert!(!hooks.contains("RMDir /r"));
        // Must NEVER touch external CLI directories.
        assert!(!hooks.contains("\\.claude"));
        assert!(!hooks.contains("\\.codex"));
    }

    /// Verifies Windows NSIS full uninstall (`$UpdateMode <> 1`) cleans ONLY Pamu's own recorded
    /// user `PATH` entry matching `$INSTDIR`, preserving `REG_SZ`/`REG_EXPAND_SZ`, unrelated entries,
    /// zero `.cmd` wrappers, and broadcasting `WM_SETTINGCHANGE`.
    #[test]
    fn windows_nsis_hooks_clean_owned_user_path_on_full_uninstall() {
        let crate_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
        let hooks = fs::read_to_string(crate_dir.join("windows/hooks.nsi")).unwrap();
        let post_uninstall = hooks
            .split("!macro NSIS_HOOK_POSTUNINSTALL")
            .nth(1)
            .expect("NSIS_HOOK_POSTUNINSTALL body");

        let path_cleanup_pos = post_uninstall
            .find("!insertmacro PAMU_CLEAN_OWNED_USER_PATH")
            .expect("NSIS_HOOK_POSTUNINSTALL must invoke PAMU_CLEAN_OWNED_USER_PATH");
        let update_guard_pos = post_uninstall
            .find("${If} $UpdateMode <> 1")
            .expect("NSIS_HOOK_POSTUNINSTALL must guard with $UpdateMode <> 1");
        let data_cleanup_pos = post_uninstall
            .find("$PamuShouldCleanData = 1")
            .expect("NSIS_HOOK_POSTUNINSTALL must guard app data cleanup");
        assert!(
            update_guard_pos < path_cleanup_pos && path_cleanup_pos < data_cleanup_pos,
            "owned user PATH cleanup must run on every non-upgrade full uninstall, not only when DeleteAppData is checked"
        );

        assert!(hooks.contains("!macro PAMU_CLEAN_OWNED_USER_PATH"));
        assert!(hooks.contains(pamu_platform::cli_path::WINDOWS_CLI_PATH_OWNER_VALUE));
        assert!(hooks.contains("DoNotExpandEnvironmentNames"));
        assert!(hooks.contains("GetValueKind('Path')"));
        assert!(hooks.contains("SendMessageTimeoutW"));
        assert!(hooks.contains(r#"w "Environment""#));
        assert!(!hooks.contains("pamu.cmd"));
        assert!(!hooks.contains("pamu.bat"));
        assert!(!hooks.contains(r#"DeleteRegKey HKCU "Environment""#));
        assert!(!hooks.contains(r#"DeleteRegValue HKCU "Environment" "Path""#));
    }
}

mod app_directories_tests {
    use std::{fs, path::PathBuf};

    use tauri::utils::config::AppDirectoriesOverride;

    /// Loads base, platform, and dev Tauri config JSON files from the crate directory.
    fn load_tauri_configs() -> (
        serde_json::Value,
        serde_json::Value,
        serde_json::Value,
        serde_json::Value,
    ) {
        let crate_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
        let read_json = |name: &str| -> serde_json::Value {
            serde_json::from_str(&fs::read_to_string(crate_dir.join(name)).unwrap()).unwrap()
        };
        (
            read_json("tauri.conf.json"),
            read_json("tauri.macos.conf.json"),
            read_json("tauri.linux.conf.json"),
            read_json("tauri.dev.conf.json"),
        )
    }

    /// Merges base and active-platform `appDirectoriesOverride` declarations.
    fn load_merged_app_directories_override() -> AppDirectoriesOverride {
        let (base_conf, macos_conf, linux_conf, _dev_conf) = load_tauri_configs();
        let _ = (&macos_conf, &linux_conf);
        let mut merged_override = base_conf["app"]["appDirectoriesOverride"].clone();
        #[cfg(target_os = "macos")]
        let platform_override = &macos_conf["app"]["appDirectoriesOverride"];
        #[cfg(target_os = "linux")]
        let platform_override = &linux_conf["app"]["appDirectoriesOverride"];
        #[cfg(windows)]
        let platform_override = &serde_json::Value::Null;
        if let (Some(base_map), Some(plat_map)) = (
            merged_override.as_object_mut(),
            platform_override.as_object(),
        ) {
            for (k, v) in plat_map {
                base_map.insert(k.clone(), v.clone());
            }
        }
        serde_json::from_value(merged_override).unwrap()
    }

    /// Verifies base, platform, and dev Tauri configs isolate business data under `~/.pamu/{data,dev}`
    /// and WebView caches under `$LOCALDATA/pamu-webview{,-dev}` without colliding with install paths.
    #[test]
    fn tauri_configs_declare_pamu_app_directories_override() {
        let (base_conf, macos_conf, linux_conf, dev_conf) = load_tauri_configs();
        assert_eq!(base_conf["identifier"], "win.buktal.pamu");
        assert_eq!(
            base_conf["app"]["appDirectoriesOverride"]["config"],
            "$HOME/.pamu/data"
        );
        assert_eq!(
            base_conf["app"]["appDirectoriesOverride"]["data"],
            "$HOME/.pamu/data"
        );
        assert_eq!(
            base_conf["app"]["appDirectoriesOverride"]["localData"],
            "$LOCALDATA/pamu-webview"
        );
        assert_eq!(
            base_conf["app"]["appDirectoriesOverride"]["cache"],
            "$LOCALDATA/pamu-webview/cache"
        );
        assert_eq!(
            base_conf["app"]["appDirectoriesOverride"]["log"],
            "$HOME/.pamu/data/logs"
        );
        assert_eq!(base_conf["app"]["windows"][0]["minWidth"], 600);
        assert_eq!(base_conf["app"]["windows"][0]["minHeight"], 480);
        assert_eq!(
            macos_conf["app"]["appDirectoriesOverride"]["localData"],
            "$LOCALDATA/pamu"
        );
        assert_eq!(
            macos_conf["app"]["appDirectoriesOverride"]["cache"],
            "$CACHE/pamu"
        );
        assert!(macos_conf["app"]["appDirectoriesOverride"]["log"].is_null());
        assert_eq!(
            linux_conf["app"]["appDirectoriesOverride"]["localData"],
            "$LOCALDATA/pamu"
        );
        assert_eq!(
            linux_conf["app"]["appDirectoriesOverride"]["cache"],
            "$CACHE/pamu"
        );
        assert_eq!(dev_conf["productName"], "Pamu Dev");
        assert_eq!(dev_conf["identifier"], "win.buktal.pamu.dev");
        assert_eq!(
            dev_conf["app"]["appDirectoriesOverride"]["config"],
            "$HOME/.pamu/dev"
        );
        assert_eq!(
            dev_conf["app"]["appDirectoriesOverride"]["data"],
            "$HOME/.pamu/dev"
        );
        assert_eq!(
            dev_conf["app"]["appDirectoriesOverride"]["localData"],
            "$LOCALDATA/pamu-webview-dev"
        );
        assert_eq!(
            dev_conf["app"]["appDirectoriesOverride"]["cache"],
            "$LOCALDATA/pamu-webview-dev/cache"
        );
        assert_eq!(
            dev_conf["app"]["appDirectoriesOverride"]["log"],
            "$HOME/.pamu/dev/logs"
        );
        assert!(
            dev_conf["app"]["windows"].is_null(),
            "tauri.dev.conf.json must not replace the base windows array"
        );
    }

    /// Verifies resolved Tauri app directories place business data under `.pamu/data` without
    /// colliding with the Windows default NSIS install folder.
    #[test]
    fn resolved_app_directories_use_pamu_without_install_dir_collision() {
        use tauri::Manager;
        use tauri::test::{mock_builder, mock_context, noop_assets};

        let parsed_override = load_merged_app_directories_override();
        let mut context = mock_context(noop_assets());
        context.config_mut().identifier = "win.buktal.pamu".to_string();
        context.config_mut().app.app_directories_override = Some(parsed_override);
        let app = mock_builder().build(context).unwrap();
        let path = app.path();

        let config_dir = path.app_config_dir().unwrap();
        let data_dir = path.app_data_dir().unwrap();
        let local_data_dir = path.app_local_data_dir().unwrap();
        let cache_dir = path.app_cache_dir().unwrap();
        let log_dir = path.app_log_dir().unwrap();

        for dir in [
            &config_dir,
            &data_dir,
            &local_data_dir,
            &cache_dir,
            &log_dir,
        ] {
            let rendered = dir.to_string_lossy();
            assert!(
                !rendered.contains("win.buktal.pamu"),
                "resolved directory must not contain bundle identifier: {rendered}"
            );
        }
        assert!(config_dir.ends_with(".pamu/data"));
        assert!(data_dir.ends_with(".pamu/data"));
        assert!(log_dir.ends_with(".pamu/data/logs"));
        #[cfg(windows)]
        {
            assert!(local_data_dir.ends_with("pamu-webview"));
            assert!(cache_dir.ends_with("pamu-webview/cache"));
        }
        #[cfg(not(windows))]
        {
            assert_eq!(
                local_data_dir.file_name().and_then(|s| s.to_str()),
                Some("pamu")
            );
            assert_eq!(cache_dir.file_name().and_then(|s| s.to_str()), Some("pamu"));
        }
        #[cfg(windows)]
        if let Ok(local_app_data) = std::env::var("LOCALAPPDATA") {
            let default_install_dir = PathBuf::from(local_app_data)
                .join("Pamu")
                .to_string_lossy()
                .to_lowercase();
            for dir in [&local_data_dir, &config_dir, &cache_dir] {
                assert_ne!(
                    dir.to_string_lossy().to_lowercase(),
                    default_install_dir,
                    "app directory must not collide with Windows default NSIS install folder: {}",
                    dir.display()
                );
            }
        }
    }
}

mod security_and_ipc_permissions_tests {
    use std::{collections::HashSet, fs, path::PathBuf};

    use crate::commands::shell::system_ops::validate_external_url;

    /// Verifies `tauri.conf.json` enforces a strict Content Security Policy without `unsafe-eval`,
    /// wildcard origins, or remote script sources.
    #[test]
    fn tauri_csp_remains_strict_and_forbids_unsafe_eval_or_remote_scripts() {
        let crate_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
        let conf_raw = fs::read_to_string(crate_dir.join("tauri.conf.json")).unwrap();
        let conf: serde_json::Value = serde_json::from_str(&conf_raw).unwrap();
        let csp = conf["app"]["security"]["csp"]
            .as_str()
            .expect("tauri.conf.json must define app.security.csp");

        let directives: Vec<&str> = csp
            .split(';')
            .map(str::trim)
            .filter(|part| !part.is_empty())
            .collect();
        assert!(
            directives.contains(&"default-src 'self'"),
            "CSP must enforce default-src 'self', got: {csp}"
        );
        assert!(
            directives.contains(&"script-src 'self' 'wasm-unsafe-eval'"),
            "CSP must restrict script-src strictly to 'self' and 'wasm-unsafe-eval', got: {csp}"
        );
        assert!(
            !csp.contains("'unsafe-eval'"),
            "CSP must forbid unsafe-eval"
        );
        assert!(
            !csp.split_whitespace().any(|token| token == "*"),
            "CSP must not allow wildcard sources: {csp}"
        );
        assert!(
            directives.contains(&"img-src 'self' data: blob: https:"),
            "CSP must allow HTTPS inline images without localhost SSRF origins, got: {csp}"
        );
        let img_src = directives
            .iter()
            .find(|d| d.starts_with("img-src "))
            .copied()
            .unwrap_or("");
        assert!(!img_src.contains("localhost") && !img_src.contains("127.0.0.1"));
    }

    /// Verifies `capabilities/default.json` grants least-privilege window permissions exclusively to
    /// the primary `main` window and never exposes raw shell, filesystem, dialog, or opener plugin permissions.
    #[test]
    fn tauri_capabilities_enforce_least_privilege_for_main_window() {
        let crate_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
        let cap_dir = crate_dir.join("capabilities");
        let cap_files: Vec<String> = fs::read_dir(&cap_dir)
            .unwrap()
            .filter_map(Result::ok)
            .filter(|entry| entry.path().extension().and_then(|e| e.to_str()) == Some("json"))
            .map(|entry| entry.file_name().to_string_lossy().into_owned())
            .collect();
        assert_eq!(
            cap_files,
            vec!["default.json"],
            "unexpected extra capability files found: {cap_files:?}"
        );

        let cap_raw = fs::read_to_string(cap_dir.join("default.json")).unwrap();
        let cap: serde_json::Value = serde_json::from_str(&cap_raw).unwrap();
        let windows: Vec<&str> = cap["windows"]
            .as_array()
            .expect("capabilities.windows array")
            .iter()
            .filter_map(serde_json::Value::as_str)
            .collect();
        assert_eq!(windows, vec!["main"]);

        let permissions: HashSet<&str> = cap["permissions"]
            .as_array()
            .expect("capabilities.permissions array")
            .iter()
            .filter_map(serde_json::Value::as_str)
            .collect();
        let expected: HashSet<&str> = HashSet::from([
            "core:default",
            "core:window:allow-close",
            "core:window:allow-minimize",
            "core:window:allow-toggle-maximize",
            "core:window:allow-start-dragging",
        ]);
        assert_eq!(
            permissions, expected,
            "capabilities/default.json drifted from least-privilege allowlist"
        );
        for forbidden_prefix in [
            "autostart:",
            "deep-link:",
            "shell:",
            "fs:",
            "opener:",
            "dialog:",
            "process:",
            "http:",
            "updater:",
            "notification:",
        ] {
            assert!(
                !permissions.iter().any(|p| p.starts_with(forbidden_prefix)),
                "WebView capability must not grant direct {forbidden_prefix} plugin permission"
            );
        }
    }

    /// Verifies `validate_external_url` allows only well-formed `http`, `https`, and `mailto` URLs
    /// and rejects dangerous schemes, hostless URLs, and control characters.
    #[test]
    fn validate_external_url_enforces_strict_scheme_and_format_allowlist() {
        assert_eq!(
            validate_external_url("https://github.com/Buktal/pamu/blob/main/LICENSE").unwrap(),
            "https://github.com/Buktal/pamu/blob/main/LICENSE"
        );
        assert_eq!(
            validate_external_url("  http://localhost:3000/docs  ").unwrap(),
            "http://localhost:3000/docs"
        );
        assert_eq!(
            validate_external_url("mailto:support@example.com").unwrap(),
            "mailto:support@example.com"
        );

        for rejected in [
            "",
            "   ",
            "javascript:alert(1)",
            "file:///etc/passwd",
            "file:///C:/Windows/System32/cmd.exe",
            "data:text/html,<script>alert(1)</script>",
            "vbscript:msgbox(1)",
            "ftp://example.com/archive.tar.gz",
            "https://",
            "http://",
            "mailto:",
            "https://example.com/\nnewline",
            "https://example.com/\u{0000}nul",
        ] {
            assert!(
                validate_external_url(rejected).is_err(),
                "external URL must be rejected: {rejected:?}"
            );
        }
    }

    /// Verifies `tauri.conf.json` (release `pamu`) and `tauri.dev.conf.json` (dev `pamu-dev`)
    /// isolate OS deep-link schemes and debug builds skip runtime OS handler registration.
    #[test]
    fn tauri_deep_link_configs_isolate_release_and_dev_schemes() {
        let crate_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
        let release_conf: serde_json::Value =
            serde_json::from_str(&fs::read_to_string(crate_dir.join("tauri.conf.json")).unwrap())
                .unwrap();
        let dev_conf: serde_json::Value = serde_json::from_str(
            &fs::read_to_string(crate_dir.join("tauri.dev.conf.json")).unwrap(),
        )
        .unwrap();

        assert_eq!(
            release_conf["plugins"]["deep-link"]["desktop"]["schemes"],
            serde_json::json!(["pamu"])
        );
        assert_eq!(
            dev_conf["plugins"]["deep-link"]["desktop"]["schemes"],
            serde_json::json!(["pamu-dev"])
        );
        assert!(!crate::should_register_runtime_deep_link_scheme(true));
        assert!(crate::should_register_runtime_deep_link_scheme(false));
    }
}

mod desktop_host_container_invariants_tests {
    use std::{
        fs,
        path::{Path, PathBuf},
    };

    use pamu_agent_runtime::CommandFailureCode;
    use uuid::Uuid;

    use crate::{host::DesktopHost, lifecycle::local_logs::LocalLogs};

    /// Recursively collects all production `.rs` files under `dir`, skipping `tests.rs` modules.
    fn collect_production_rs_files(dir: &Path, out: &mut Vec<PathBuf>) {
        for entry in fs::read_dir(dir).unwrap() {
            let path = entry.unwrap().path();
            if path.is_dir() {
                collect_production_rs_files(&path, out);
            } else if path.extension().and_then(|e| e.to_str()) == Some("rs")
                && path.file_name().and_then(|n| n.to_str()) != Some("tests.rs")
            {
                out.push(path);
            }
        }
    }

    /// Verifies the single `DesktopHost` container invariants across all production `src-tauri/src/`
    /// files: strictly 1 `.manage(` call, 0 `OnceLock<Arc<SettingsStore>>`, and every `State<'_, T>`
    /// / `state::<T>()` / `try_state::<T>()` extracts strictly `DesktopHost`.
    #[test]
    fn every_command_state_extractor_is_managed_by_host() {
        let src_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("src");
        let mut files = Vec::new();
        collect_production_rs_files(&src_dir, &mut files);
        files.sort();

        let mut manage_calls = Vec::new();
        for path in &files {
            let content = fs::read_to_string(path).unwrap();
            let rel = path.strip_prefix(&src_dir).unwrap().display().to_string();

            assert!(
                !content.contains("OnceLock<Arc<SettingsStore>>"),
                "{rel} must not use deferred OnceLock<Arc<SettingsStore>> adapters"
            );

            for (idx, line) in content.lines().enumerate() {
                let trimmed = line.trim();
                if trimmed.starts_with("//") {
                    continue;
                }
                if trimmed.contains(".manage(") {
                    manage_calls.push(format!("{rel}:{}: {trimmed}", idx + 1));
                }
                for marker in ["State<'_, ", "state::<", "try_state::<"] {
                    let mut rest = trimmed;
                    while let Some(pos) = rest.find(marker) {
                        let after = &rest[pos + marker.len()..];
                        let extracted = after.split(['>', ',', ')']).next().unwrap_or("").trim();
                        assert_eq!(
                            extracted,
                            "DesktopHost",
                            "{rel}:{} extracts unmanaged Tauri state `{extracted}` instead of `DesktopHost`",
                            idx + 1
                        );
                        rest = after;
                    }
                }
            }
        }

        assert_eq!(
            manage_calls.len(),
            1,
            "production src-tauri/src/ must have strictly 1 .manage() call, found: {manage_calls:?}"
        );
        assert!(
            manage_calls[0].contains("lib.rs")
                && manage_calls[0].contains("DesktopHost::default()"),
            "the sole .manage() call must register DesktopHost::default() in lib.rs, got: {}",
            manage_calls[0]
        );
    }

    /// Verifies two-phase `DesktopHost` returns controlled `HostCommandFailed` errors prior to
    /// async setup completion and exposes `LocalLogs` cleanly once registered.
    #[test]
    fn desktop_host_fails_gracefully_before_async_services_are_installed() {
        let host = DesktopHost::default();
        assert!(host.services().is_none());
        assert!(host.local_logs().is_none());
        assert!(host.updater().is_none());

        let services_err = host
            .require_services()
            .err()
            .expect("services must not be ready before install_services");
        assert_eq!(
            services_err.envelope().code,
            CommandFailureCode::HostCommandFailed
        );

        let logs_err = host
            .require_local_logs()
            .err()
            .expect("local logs must not be ready before set_local_logs");
        assert_eq!(
            logs_err.envelope().code,
            CommandFailureCode::HostCommandFailed
        );

        let run_id = Uuid::new_v4();
        host.set_local_logs(LocalLogs {
            run_id,
            directory: None,
            log_failure_id: None,
        });
        assert_eq!(host.require_local_logs().unwrap().run_id, run_id);
    }

    /// Verifies every production `#[tauri::command]` across `src-tauri/src/` resides strictly
    /// under `src/commands/`, has exact count 244, uses strictly `shell_*` or `agent_*` prefixes,
    /// requires the `MainWindow` extractor, and never reintroduces retired command names.
    #[test]
    fn all_tauri_commands_live_in_commands_with_dual_prefix_and_main_window() {
        let src_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("src");
        let mut files = Vec::new();
        collect_production_rs_files(&src_dir, &mut files);
        files.sort();

        let mut command_names = Vec::new();
        for path in &files {
            let content = fs::read_to_string(path).unwrap();
            let rel = path
                .strip_prefix(&src_dir)
                .unwrap()
                .display()
                .to_string()
                .replace('\\', "/");
            let lines: Vec<&str> = content.lines().collect();

            for (idx, line) in lines.iter().enumerate() {
                if line.trim() != "#[tauri::command]" {
                    continue;
                }
                assert!(
                    rel.starts_with("commands/"),
                    "#[tauri::command] found outside src/commands/: {rel}:{}",
                    idx + 1
                );
                let signature: String = lines
                    .iter()
                    .skip(idx + 1)
                    .take(12)
                    .copied()
                    .collect::<Vec<_>>()
                    .join(" ");
                assert!(
                    signature.contains(": MainWindow"),
                    "#[tauri::command] at {rel}:{} must require `MainWindow` extractor",
                    idx + 1
                );
                let name = lines
                    .iter()
                    .skip(idx + 1)
                    .take(6)
                    .find_map(|candidate| {
                        let trimmed = candidate.trim();
                        trimmed
                            .strip_prefix("pub async fn ")
                            .or_else(|| trimmed.strip_prefix("pub fn "))
                            .or_else(|| trimmed.strip_prefix("pub(crate) async fn "))
                            .or_else(|| trimmed.strip_prefix("pub(crate) fn "))
                            .and_then(|rest| rest.split(['(', '<']).next())
                            .map(str::trim)
                    })
                    .unwrap_or_else(|| panic!("could not parse command name at {rel}:{}", idx + 1));
                assert!(
                    name.starts_with("shell_") || name.starts_with("agent_"),
                    "command `{name}` at {rel}:{} must start with `shell_` or `agent_`",
                    idx + 1
                );
                command_names.push(name.to_string());
            }
        }

        assert_eq!(
            command_names.len(),
            244,
            "expected exact 244 production #[tauri::command] handlers under src/commands/"
        );

        for retired in [
            "agent_list_instance_catalog",
            "agent_set_thread_permission_mode",
            "shell_pick_worktrees_directory",
            "main_window_ready",
            "report_ui_failure",
            "git_preview_push",
            "git_push_branch",
            "git_cancel_push",
            "pr_get_branch_status",
            "pr_prepare_create",
            "pr_create",
            "pr_list_thread_links",
            "pr_list_linked_threads",
            "antigravity_start_login",
            "antigravity_cancel_login",
            "antigravity_logout",
            "antigravity_refresh_models",
            "marketplace_list_catalog",
            "marketplace_refresh_agent",
            "marketplace_get_command_guidance",
            "acp_authenticate_instance",
            "acp_prepare_terminal_auth",
        ] {
            assert!(
                !command_names.iter().any(|name| name == retired),
                "retired command name must not exist: {retired}"
            );
        }
    }
}
