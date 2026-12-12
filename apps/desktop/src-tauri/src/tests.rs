//! Top-level desktop host assembly tests (IPC command fragment registry and diagnostic bundle service).

mod command_registry_tests {
    use std::collections::HashSet;

    use crate::{COMMAND_FRAGMENTS, commands, providers};

    /// Verifies startup storage failures are handled natively without recovery WebView commands.
    #[test]
    fn startup_storage_failures_have_no_recovery_webview_commands() {
        for name in [
            "shell_get_startup_recovery_state",
            "shell_recovery_quarantine_and_fresh_start",
            "shell_recovery_retry_restart",
        ] {
            assert!(
                commands::resolve_fragment(COMMAND_FRAGMENTS, name).is_none(),
                "startup recovery command remains registered: {name}"
            );
        }
    }

    /// Verifies all domain command fragments are non-empty, conflict-free, and cover every IPC command.
    #[test]
    fn modular_command_fragments_cover_all_desktop_commands_without_duplicates() {
        let mut seen_commands = HashSet::new();

        assert_eq!(COMMAND_FRAGMENTS.len(), 23);
        for (index, fragment) in COMMAND_FRAGMENTS.iter().enumerate() {
            assert!(
                !fragment.names.is_empty(),
                "command fragment #{index} must not be empty"
            );
            for &name in fragment.names {
                assert!(
                    seen_commands.insert(name),
                    "duplicate command registered across fragments: {name}"
                );
                let owner = commands::resolve_fragment(COMMAND_FRAGMENTS, name);
                assert!(
                    owner.is_some_and(|owner| std::ptr::eq(owner, *fragment)),
                    "command {name} must resolve to its registering fragment"
                );
            }
        }

        assert_eq!(seen_commands.len(), 148);
        for retired in [
            "agent_terminal_ack",
            "shell_preview_diagnostic_bundle",
            "inspect_provider_install_plan",
            "start_provider_install",
            "start_provider_upgrade",
            "cancel_provider_install",
            "get_provider_install_status",
            "marketplace_start_install",
            "marketplace_start_upgrade",
            "marketplace_start_uninstall",
        ] {
            assert!(
                commands::resolve_fragment(COMMAND_FRAGMENTS, retired).is_none(),
                "retired command must not be registered: {retired}"
            );
        }
        let data_recovery_owner =
            commands::resolve_fragment(COMMAND_FRAGMENTS, "shell_restore_database_snapshot")
                .expect("shell_restore_database_snapshot must be registered");
        assert!(std::ptr::eq(
            data_recovery_owner,
            &commands::data_recovery::COMMAND_FRAGMENT
        ));
        let exit_summary_owner =
            commands::resolve_fragment(COMMAND_FRAGMENTS, "shell_get_pending_exit_summary")
                .expect("shell_get_pending_exit_summary must be registered");
        assert!(std::ptr::eq(
            exit_summary_owner,
            &commands::data_recovery::COMMAND_FRAGMENT
        ));
        let extensions_shell_owner =
            commands::resolve_fragment(COMMAND_FRAGMENTS, "shell_create_external_mcp_server")
                .expect("shell_create_external_mcp_server must be registered");
        assert!(std::ptr::eq(
            extensions_shell_owner,
            &commands::extensions::COMMAND_FRAGMENT
        ));
        let extensions_runtime_owner =
            commands::resolve_fragment(COMMAND_FRAGMENTS, "agent_get_workspace_extensions")
                .expect("agent_get_workspace_extensions must be registered");
        assert!(std::ptr::eq(
            extensions_runtime_owner,
            &commands::extensions::COMMAND_FRAGMENT
        ));
        let marketplace_owner =
            commands::resolve_fragment(COMMAND_FRAGMENTS, "marketplace_list_catalog")
                .expect("marketplace_list_catalog must be registered");
        assert!(std::ptr::eq(
            marketplace_owner,
            &providers::marketplace::COMMAND_FRAGMENT
        ));
        let acp_auth_owner =
            commands::resolve_fragment(COMMAND_FRAGMENTS, "acp_authenticate_instance")
                .expect("acp_authenticate_instance must be registered");
        assert!(std::ptr::eq(
            acp_auth_owner,
            &providers::marketplace::COMMAND_FRAGMENT
        ));
        let session_ops_owner =
            commands::resolve_fragment(COMMAND_FRAGMENTS, "agent_compact_thread")
                .expect("agent_compact_thread must be registered");
        assert!(std::ptr::eq(
            session_ops_owner,
            &commands::runtime::session_ops::COMMAND_FRAGMENT
        ));
        let handoff_owner =
            commands::resolve_fragment(COMMAND_FRAGMENTS, "agent_commit_provider_switch")
                .expect("agent_commit_provider_switch must be registered");
        assert!(std::ptr::eq(
            handoff_owner,
            &commands::runtime::session_ops::COMMAND_FRAGMENT
        ));
        let git_push_owner = commands::resolve_fragment(COMMAND_FRAGMENTS, "git_preview_push")
            .expect("git_preview_push must be registered");
        assert!(std::ptr::eq(
            git_push_owner,
            &commands::git::COMMAND_FRAGMENT
        ));
        let pr_owner = commands::resolve_fragment(COMMAND_FRAGMENTS, "pr_get_branch_status")
            .expect("pr_get_branch_status must be registered");
        assert!(std::ptr::eq(
            pr_owner,
            &commands::pull_requests::COMMAND_FRAGMENT
        ));
        let checkpoints_owner =
            commands::resolve_fragment(COMMAND_FRAGMENTS, "agent_get_checkpoint_diff")
                .expect("agent_get_checkpoint_diff must be registered");
        assert!(std::ptr::eq(
            checkpoints_owner,
            &commands::checkpoints::COMMAND_FRAGMENT
        ));
        let shell_owner =
            commands::resolve_fragment(COMMAND_FRAGMENTS, "shell_get_worktrees_directory_info")
                .expect("shell_get_worktrees_directory_info must be registered");
        assert!(std::ptr::eq(
            shell_owner,
            &commands::shell::COMMAND_FRAGMENT
        ));
        let dialogs_owner =
            commands::resolve_fragment(COMMAND_FRAGMENTS, "shell_pick_worktrees_directory")
                .expect("shell_pick_worktrees_directory must be registered");
        assert!(std::ptr::eq(
            dialogs_owner,
            &commands::dialogs::COMMAND_FRAGMENT
        ));
        let worktrees_owner =
            commands::resolve_fragment(COMMAND_FRAGMENTS, "agent_list_managed_worktrees")
                .expect("agent_list_managed_worktrees must be registered");
        assert!(std::ptr::eq(
            worktrees_owner,
            &commands::worktrees::COMMAND_FRAGMENT
        ));
        let terminal_owner = commands::resolve_fragment(COMMAND_FRAGMENTS, "agent_terminal_attach")
            .expect("agent_terminal_attach must be registered");
        assert!(std::ptr::eq(
            terminal_owner,
            &commands::terminal::COMMAND_FRAGMENT
        ));
    }
}

mod diagnostics_bundle_tests {
    use pamu_agent_runtime::model::{
        OpenCodeInstanceConfig, ProviderDriverConfig, ProviderDriverKind, ProviderEnvVarEntry,
        ProviderInstanceConfig,
    };

    use crate::diagnostics_bundle::build_provider_snapshot;

    /// Verifies `build_provider_snapshot` strips secret references and sensitive environment values.
    #[test]
    fn provider_snapshot_never_exposes_secret_refs_or_sensitive_env_values() {
        let instance = ProviderInstanceConfig {
            id: "opencode-custom".to_string(),
            driver: ProviderDriverKind::OpenCode,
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
            config: ProviderDriverConfig::OpenCode(OpenCodeInstanceConfig {
                binary_path: None,
                server_url: Some("https://opencode.local:4096".to_string()),
                server_password_secret_ref: Some("sec_fedcba9876543210".to_string()),
                custom_models: vec![],
            }),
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
        assert!(hooks.contains("$APPDATA\\win.buktal.pamu"));
        assert!(hooks.contains("RMDir /r \"$APPDATA\\win.buktal.pamu\\providers\""));
        assert!(hooks.contains("$LOCALAPPDATA\\win.buktal.pamu"));
        // Must NEVER blindly recursively wipe the entire AppData root (which would destroy `worktrees\`).
        assert!(!hooks.contains("RMDir /r \"$APPDATA\\win.buktal.pamu\""));
        assert!(!hooks.contains("RMDir /r \"$LOCALAPPDATA\\win.buktal.pamu\""));
        // Must NEVER touch external CLI directories.
        assert!(!hooks.contains("\\.claude"));
        assert!(!hooks.contains("\\.codex"));
    }
}

mod security_and_ipc_permissions_tests {
    use std::{collections::HashSet, fs, path::PathBuf};

    use crate::commands::shell::validate_external_url;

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
            directives.contains(&"script-src 'self'"),
            "CSP must restrict script-src strictly to 'self', got: {csp}"
        );
        assert!(
            !csp.contains("'unsafe-eval'"),
            "CSP must forbid unsafe-eval"
        );
        assert!(
            !csp.split_whitespace().any(|token| token == "*"),
            "CSP must not allow wildcard sources: {csp}"
        );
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
            "core:window:allow-is-maximized",
        ]);
        assert_eq!(
            permissions, expected,
            "capabilities/default.json drifted from least-privilege allowlist"
        );
        for forbidden_prefix in [
            "shell:", "fs:", "opener:", "dialog:", "process:", "http:", "updater:",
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
            validate_external_url("https://github.com/Buktal/pamu/blob/main/PRIVACY.md").unwrap(),
            "https://github.com/Buktal/pamu/blob/main/PRIVACY.md"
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
}
