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

        assert_eq!(COMMAND_FRAGMENTS.len(), 24);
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

        assert_eq!(seen_commands.len(), 158);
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
        let terminal_owner = commands::resolve_fragment(COMMAND_FRAGMENTS, "agent_terminal_ack")
            .expect("agent_terminal_ack must be registered");
        assert!(std::ptr::eq(
            terminal_owner,
            &commands::terminal::COMMAND_FRAGMENT
        ));
    }
}

mod diagnostics_bundle_tests {
    use std::{fs, path::PathBuf};

    use pamu_agent_runtime::{
        DIAGNOSTIC_BUNDLE_MAX_BYTES, DiagnosticBundleBuilder, DiagnosticBundleInput,
        DiagnosticSettingsSnapshot,
        model::{ProviderDriverConfig, ProviderInstanceConfig},
    };
    use pamu_provider_api::{ProviderAuthStatus, ProviderStatus};

    use crate::diagnostics_bundle::*;
    use pamu_agent_runtime::model::{
        OpenCodeInstanceConfig, ProviderDriverKind, ProviderEnvVarEntry,
    };
    use pamu_provider_api::{ProviderDiagnosticItem, ProviderDiagnosticSeverity};

    /// Verifies atomic `.zip` write replaces existing files cleanly and leaves zero `.tmp` residue on success or failure.
    #[test]
    fn writes_zip_atomically_and_cleans_temp_file_on_error() {
        let dir = tempfile::tempdir().unwrap();
        let target = dir.path().join("pamu-diagnostics.zip");

        write_zip_atomically(&target, b"PK\x03\x04first").unwrap();
        assert_eq!(fs::read(&target).unwrap(), b"PK\x03\x04first");

        write_zip_atomically(&target, b"PK\x03\x04second").unwrap();
        assert_eq!(fs::read(&target).unwrap(), b"PK\x03\x04second");

        let blocking_dir = dir.path().join("cannot-overwrite-dir");
        fs::create_dir_all(&blocking_dir).unwrap();
        assert!(write_zip_atomically(&blocking_dir, b"PK\x03\x04fail").is_err());

        let missing_parent_target = dir.path().join("missing-dir").join("aborted.zip");
        assert!(write_zip_atomically(&missing_parent_target, b"PK\x03\x04aborted").is_err());
        assert!(!missing_parent_target.exists());
        assert_eq!(fs::read(&target).unwrap(), b"PK\x03\x04second");

        let leftovers: Vec<_> = fs::read_dir(dir.path())
            .unwrap()
            .filter_map(Result::ok)
            .filter(|entry| entry.file_name().to_string_lossy().ends_with(".tmp"))
            .collect();
        assert!(
            leftovers.is_empty(),
            "found leftover temp files: {leftovers:?}"
        );
    }

    /// Verifies `DiagnosticBundlePreviewCache` serves the exact previewed `.zip` bytes until cleared.
    #[test]
    fn preview_cache_preserves_exact_previewed_zip_bytes_across_log_mutations() {
        let dir = tempfile::tempdir().unwrap();
        let log_dir = dir.path().join("logs");
        fs::create_dir_all(&log_dir).unwrap();
        fs::write(
            log_dir.join("pamu.log"),
            r#"{"timestamp_ms":1764315000000,"level":"INFO","summary":"before preview"}"#,
        )
        .unwrap();

        let input = DiagnosticBundleInput {
            app_version: "0.1.0".to_string(),
            run_id: "run-1".to_string(),
            os: "windows".to_string(),
            arch: "x86_64".to_string(),
            packaging: "nsis".to_string(),
            generated_at_ms: 1_764_315_900_000,
            home_dir: None,
            log_dir: Some(log_dir.clone()),
            log_failure_id: None,
            workspace_roots: vec![],
            known_secrets: vec![],
            settings: DiagnosticSettingsSnapshot::default(),
            providers: vec![],
            external_mcp_servers: vec![],
            max_bytes: DIAGNOSTIC_BUNDLE_MAX_BYTES,
        };
        let built = DiagnosticBundleBuilder::build(input).unwrap();
        let expected_bytes = built.zip_bytes.clone();

        let cache = DiagnosticBundlePreviewCache::default();
        cache.store(built);

        // Mutate disk logs after preview; export snapshot must still return the exact previewed bytes.
        fs::write(
            log_dir.join("pamu.log"),
            r#"{"timestamp_ms":1764315999000,"level":"ERROR","summary":"after preview mutation"}"#,
        )
        .unwrap();

        let (preview, exported_bytes) = cache.snapshot().expect("cached preview present");
        assert_eq!(preview.included_events, 1);
        assert_eq!(exported_bytes, expected_bytes);

        cache.clear();
        assert!(cache.snapshot().is_none());
    }

    /// Verifies `build_provider_snapshot` and `ProviderProbeSummaryCache` strip secrets and personal account identifiers.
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

        let probe_cache = ProviderProbeSummaryCache::default();
        assert_eq!(probe_cache.get(&instance.id).status, "not_probed");
        probe_cache.record(
            &instance.id,
            &ProviderStatus::Available {
                version: "1.2.0".to_string(),
                executable_path: Some(PathBuf::from("/Users/secretuser/bin/opencode")),
                auth: ProviderAuthStatus::Authenticated {
                    label: Some("OAuth".to_string()),
                    account: Some("alice@private-corp.com".to_string()),
                },
                diagnostics: Some(vec![ProviderDiagnosticItem {
                    code: "cli_ready".to_string(),
                    severity: ProviderDiagnosticSeverity::Info,
                    summary: "ready".to_string(),
                    detail: None,
                }]),
                capabilities: None,
                auth_methods: None,
            },
        );

        let snap = build_provider_snapshot(&instance, probe_cache.get(&instance.id));
        assert!(snap.has_server_password);
        assert_eq!(snap.probe_summary.status, "available");
        assert_eq!(snap.probe_summary.version.as_deref(), Some("1.2.0"));
        assert_eq!(
            snap.probe_summary.auth_state.as_deref(),
            Some("authenticated")
        );
        assert_eq!(snap.probe_summary.diagnostic_codes, vec!["cli_ready"]);

        let serialized = serde_json::to_string(&snap).unwrap();
        assert!(!serialized.contains("should-never-appear"));
        assert!(!serialized.contains("sec_0123456789abcdef"));
        assert!(!serialized.contains("sec_fedcba9876543210"));
        assert!(!serialized.contains("alice@private-corp.com"));
        assert!(!serialized.contains("/Users/secretuser"));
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
