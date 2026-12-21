//! Top-level desktop host assembly tests (native command handler registry and diagnostic bundle service).

#![allow(clippy::too_many_lines)]

mod command_registry_tests {
    use std::{
        collections::HashSet,
        fs,
        path::{Path, PathBuf},
    };

    /// Parses all registered command names from `tauri::generate_handler![...]` in `src/lib.rs`.
    fn parse_registered_commands(lib_rs: &str) -> Vec<String> {
        let marker = ".invoke_handler(tauri::generate_handler![";
        let start = lib_rs
            .find(marker)
            .expect("lib.rs must register commands via native tauri::generate_handler![]")
            + marker.len();
        let end = lib_rs[start..]
            .find("])")
            .expect("tauri::generate_handler![] block must close with `])`");
        lib_rs[start..start + end]
            .lines()
            .filter_map(|line| {
                let code = line.split("//").next()?.trim().trim_end_matches(',');
                if code.is_empty() {
                    return None;
                }
                let name = code.rsplit("::").next()?.trim();
                Some(name.to_string())
            })
            .collect()
    }

    /// Recursively collects `.rs` source paths under `dir`, optionally skipping `tests.rs` files.
    fn walk_rs_files(dir: &Path, skip_tests_rs: bool, out: &mut Vec<PathBuf>) {
        for entry in fs::read_dir(dir).unwrap() {
            let path = entry.unwrap().path();
            if path.is_dir() {
                walk_rs_files(&path, skip_tests_rs, out);
                continue;
            }
            if path.extension().and_then(|ext| ext.to_str()) != Some("rs") {
                continue;
            }
            if skip_tests_rs && path.file_name().and_then(|n| n.to_str()) == Some("tests.rs") {
                continue;
            }
            out.push(path);
        }
    }

    /// Recursively collects all `#[tauri::command]` declarations and verifies each accepts `MainWindow`.
    fn collect_declared_commands(dir: &Path, out: &mut Vec<(String, bool)>) {
        let mut files = Vec::new();
        walk_rs_files(dir, false, &mut files);
        for path in files {
            let src = fs::read_to_string(&path).unwrap();
            let lines: Vec<&str> = src.lines().collect();
            for (idx, line) in lines.iter().enumerate() {
                if line.trim() != "#[tauri::command]" {
                    continue;
                }
                let mut sig = String::new();
                for next in lines.iter().skip(idx + 1).take(25) {
                    sig.push_str(next);
                    sig.push('\n');
                    if next.contains('{') {
                        break;
                    }
                }
                let fn_pos = sig
                    .find("fn ")
                    .expect("#[tauri::command] must precede a fn declaration");
                let name: String = sig[fn_pos + 3..]
                    .chars()
                    .take_while(|ch| ch.is_ascii_alphanumeric() || *ch == '_')
                    .collect();
                out.push((name, sig.contains("MainWindow")));
            }
        }
    }

    /// Verifies native `tauri::generate_handler![]` registers every `#[tauri::command]` without duplicates,
    /// enforces `MainWindow` on every command, and excludes retired commands.
    #[test]
    fn native_generate_handler_registers_every_main_window_guarded_command_without_retired_entries()
    {
        let src_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("src");
        let lib_rs = fs::read_to_string(src_dir.join("lib.rs")).unwrap();
        let registered = parse_registered_commands(&lib_rs);

        let mut seen = HashSet::new();
        for name in &registered {
            assert!(
                seen.insert(name.clone()),
                "duplicate command registered in tauri::generate_handler![]: {name}"
            );
        }

        let mut declared = Vec::new();
        collect_declared_commands(&src_dir, &mut declared);
        assert_eq!(registered.len(), 157);
        assert_eq!(declared.len(), registered.len());

        for (name, has_main_window) in &declared {
            assert!(
                *has_main_window,
                "command `{name}` must accept the `MainWindow` extractor"
            );
            assert!(
                seen.contains(name),
                "command `{name}` is declared with #[tauri::command] but missing from lib.rs"
            );
        }

        for retired in [
            "shell_get_startup_recovery_state",
            "shell_recovery_quarantine_and_fresh_start",
            "shell_recovery_retry_restart",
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
            "agent_probe",
            "agent_list_instance_catalog",
            "shell_list_provider_instances",
            "shell_open_workspace_path",
            "agent_list_thread_context_handoffs",
            "agent_create_managed_worktree",
        ] {
            assert!(
                !seen.contains(retired),
                "retired command must not be registered: {retired}"
            );
        }
    }

    /// Recursively collects every Tauri managed state type extracted via `State<'_, T>` or
    /// `.state::<T>()` across `src/commands/` and `src/providers/` to catch unmanaged state panics.
    fn collect_extracted_state_types(dir: &Path, out: &mut HashSet<String>) {
        let mut files = Vec::new();
        walk_rs_files(dir, true, &mut files);
        for path in files {
            let src = fs::read_to_string(&path).unwrap();
            for marker in ["State<'_, ", ".state::<", ".try_state::<"] {
                let mut rest = src.as_str();
                while let Some(pos) = rest.find(marker) {
                    rest = &rest[pos + marker.len()..];
                    let mut depth = 1usize;
                    let mut end = 0usize;
                    for (idx, ch) in rest.char_indices() {
                        match ch {
                            '<' => depth += 1,
                            '>' => {
                                depth -= 1;
                                if depth == 0 {
                                    end = idx;
                                    break;
                                }
                            }
                            _ => {}
                        }
                    }
                    if end > 0 {
                        let raw = rest[..end].trim();
                        // Strip module qualification (`crate::updater::UpdateManager` -> `UpdateManager`).
                        let normalized = if let Some(inner) =
                            raw.strip_prefix("Arc<").and_then(|s| s.strip_suffix('>'))
                        {
                            format!("Arc<{}>", inner.rsplit("::").next().unwrap_or(inner).trim())
                        } else {
                            raw.rsplit("::").next().unwrap_or(raw).trim().to_string()
                        };
                        out.insert(normalized);
                    }
                }
            }
        }
    }

    /// Verifies every Tauri managed state type injected by any IPC command in `commands/` or `providers/`
    /// is explicitly registered via `.manage(...)` in `lib.rs` or `lifecycle/startup.rs`.
    #[test]
    fn every_command_state_extractor_is_managed_by_host() {
        let src_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("src");
        let mut extracted = HashSet::new();
        collect_extracted_state_types(&src_dir.join("commands"), &mut extracted);
        collect_extracted_state_types(&src_dir.join("providers"), &mut extracted);
        assert!(
            extracted.len() >= 15,
            "expected at least 15 managed state types, found: {extracted:?}"
        );

        let bootstrap_sources = format!(
            "{}\n{}",
            fs::read_to_string(src_dir.join("lib.rs")).unwrap(),
            fs::read_to_string(src_dir.join("lifecycle/startup.rs")).unwrap()
        );

        // Map each extracted managed state type to the exact `.manage(...)` registration expression in host bootstrap.
        let managed_registrations: &[(&str, &str)] = &[
            ("Startup", ".manage(lifecycle::startup::Startup::default())"),
            (
                "ExitCoordinator",
                ".manage(lifecycle::exit::ExitCoordinator::default())",
            ),
            (
                "TrayState",
                ".manage(lifecycle::tray::TrayState::default())",
            ),
            (
                "AntigravityAuthManager",
                ".manage(providers::antigravity_auth::AntigravityAuthManager::default())",
            ),
            (
                "MarketplaceManager",
                ".manage(providers::marketplace::MarketplaceManager::default())",
            ),
            ("LocalLogs", "app.manage(logs)"),
            (
                "UpdateManager",
                "app.manage(crate::updater::UpdateManager::new(",
            ),
            ("Arc<SettingsStore>", "app.manage(settings)"),
            ("Arc<InstanceSecretStore>", "app.manage(secrets)"),
            ("Arc<DesktopInstanceResolver>", "app.manage(resolver)"),
            ("AgentRuntime", "app.manage(services.runtime)"),
            ("TerminalManager", "app.manage(services.terminals)"),
            ("GitService", "app.manage(services.git)"),
            ("PullRequestService", "app.manage(services.pull_requests)"),
            (
                "WorkspaceFilesService",
                "app.manage(services.workspace_files)",
            ),
            ("AttachmentService", "app.manage(services.attachments)"),
            ("ManagedWorktreeService", "app.manage(services.worktrees)"),
            ("CheckpointService", "app.manage(services.checkpoints)"),
            (
                "IpcSubscriptions",
                "app.manage(IpcSubscriptions::default())",
            ),
            (
                "TerminalSubscriptions",
                "app.manage(TerminalSubscriptions::default())",
            ),
        ];

        let registry: std::collections::HashMap<&str, &str> =
            managed_registrations.iter().copied().collect();

        for state_ty in &extracted {
            let needle = registry.get(state_ty.as_str()).unwrap_or_else(|| {
                panic!(
                    "IPC command extracts unmanaged state `{state_ty}`; register it in lib.rs/startup.rs and this table"
                )
            });
            assert!(
                bootstrap_sources.contains(needle),
                "expected host bootstrap to register `{state_ty}` via `{needle}`"
            );
        }
    }
}

mod diagnostics_bundle_tests {
    use pamu_agent_runtime::{
        host_contracts::{OutboundProxyMode, OutboundProxySettings},
        model::{
            OpenCodeInstanceConfig, ProviderDriverConfig, ProviderDriverKind, ProviderEnvVarEntry,
            ProviderInstanceConfig,
        },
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

        let pi_instance = ProviderInstanceConfig {
            id: "pi-custom".to_string(),
            driver: ProviderDriverKind::Pi,
            display_name: "Pi".to_string(),
            accent_color: None,
            enabled: true,
            builtin_default: false,
            environment: vec![],
            config: ProviderDriverConfig::Pi(pamu_provider_api::PiInstanceConfig {
                binary_path: None,
                launch_args: Some(
                    "--api-key custom-secret-val --model=m --token=t-val".to_string(),
                ),
                custom_models: vec![],
            }),
            last_permission_mode: None,
            last_model_id: None,
            last_reasoning_effort: None,
        };
        let pi_snap = serde_json::to_string(&build_provider_snapshot(&pi_instance)).unwrap();
        assert!(!pi_snap.contains("custom-secret-val"));
        assert!(!pi_snap.contains("t-val"));
        assert!(pi_snap.contains("[REDACTED]"));
    }

    /// Verifies `build_settings_snapshot` captures every non-sensitive `settings.json` v5 field
    /// without exposing any `sec_*` references or provider secrets.
    #[test]
    fn settings_snapshot_includes_all_v5_fields_without_secret_refs() {
        let settings = DesktopSettings {
            close_to_tray: true,
            ui_zoom_percent: 120,
            preferred_external_editor: Some("code".to_string()),
            worktrees_directory: Some(r"D:\PamuWorktrees".to_string()),
            previous_worktrees_directories: vec![r"D:\OldWorktrees".to_string()],
            outbound_proxy: OutboundProxySettings {
                mode: OutboundProxyMode::Custom,
                custom_url: Some("http://127.0.0.1:7890".to_string()),
                no_proxy: Some("localhost".to_string()),
            },
            disabled_user_skills: vec!["demo-skill".to_string()],
            ..DesktopSettings::default()
        };

        let snap = build_settings_snapshot(&settings);
        assert_eq!(snap.version, 5);
        assert!(snap.close_to_tray);
        assert_eq!(snap.ui_zoom_percent, 120);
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
        assert!(hooks.contains("$APPDATA\\win.buktal.pamu\\providers"));
        assert!(hooks.contains("$APPDATA\\win.buktal.pamu\\antigravity-tmp"));
        assert!(hooks.contains("$LOCALAPPDATA\\win.buktal.pamu"));
        // Must NEVER use NSIS `RMDir /r` (which traverses NTFS junctions and would wipe external targets or `worktrees\`).
        assert!(!hooks.contains("RMDir /r"));
        // Must NEVER touch external CLI directories.
        assert!(!hooks.contains("\\.claude"));
        assert!(!hooks.contains("\\.codex"));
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
}
