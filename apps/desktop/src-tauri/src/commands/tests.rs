//! Unit tests for desktop host IPC commands (`entry`, `shell`, `dialogs`, `terminal`, and `ipc_glue_and_state_injection_tests`).

#![expect(
    clippy::too_many_lines,
    reason = "test suites and Tauri IPC builder assemble long declarative fixtures or registrations"
)]

mod entry_tests {
    use std::{
        io,
        sync::{Mutex, OnceLock},
    };

    use log::{Level, LevelFilter, Log, Metadata, Record};
    use pamu_agent_runtime::{
        CommandFailureCode, CommandFailureEnvelope, DiagnosticBundleError, RuntimeCoreError,
        RuntimeError, TerminalError,
        diagnostics::{LOG_TARGET, stage},
    };

    use uuid::Uuid;

    use super::super::entry::{MAIN_WINDOW_REQUIRED_MESSAGE, ensure_main_window_label};
    use super::super::*;
    use crate::host_store::settings::SettingsError;

    /// Captured diagnostic log record emitted to `pamu::diagnostics`.
    #[derive(Clone, Debug, PartialEq, Eq)]
    struct CapturedDiagnostic {
        level: Level,
        stage: Option<String>,
        error_id: Option<String>,
        summary: String,
    }

    /// Process-wide test logger capturing structured `pamu::diagnostics` records.
    struct DiagnosticLogCapture {
        records: Mutex<Vec<CapturedDiagnostic>>,
    }

    impl Log for DiagnosticLogCapture {
        /// Accepts only records targeting Pamu's diagnostic log stream.
        fn enabled(&self, metadata: &Metadata<'_>) -> bool {
            metadata.target() == LOG_TARGET
        }

        /// Extracts `stage`, `error_id`, and rendered message from each diagnostic record.
        fn log(&self, record: &Record<'_>) {
            if !self.enabled(record.metadata()) {
                return;
            }
            let kvs = record.key_values();
            let stage = kvs.get(log::kv::Key::from("stage")).map(|v| v.to_string());
            let error_id = kvs
                .get(log::kv::Key::from("error_id"))
                .map(|v| v.to_string());
            let mut guard = self.records.lock().expect("lock poisoned");
            guard.push(CapturedDiagnostic {
                level: record.level(),
                stage,
                error_id,
                summary: record.args().to_string(),
            });
        }

        /// No-op flush for the in-memory test capture buffer.
        fn flush(&self) {}
    }

    /// Installs the shared diagnostic capture logger once and returns its static handle.
    fn diagnostic_capture() -> &'static DiagnosticLogCapture {
        static CAPTURE: OnceLock<DiagnosticLogCapture> = OnceLock::new();
        let capture = CAPTURE.get_or_init(|| DiagnosticLogCapture {
            records: Mutex::new(Vec::new()),
        });
        let _ = log::set_logger(capture);
        log::set_max_level(LevelFilter::Info);
        capture
    }

    /// Finds the captured `pamu::diagnostics` log entry matching `error_id`.
    fn find_logged_failure(error_id: Uuid) -> Option<CapturedDiagnostic> {
        let needle = error_id.to_string();
        let guard = diagnostic_capture().records.lock().expect("lock poisoned");
        guard
            .iter()
            .rev()
            .find(|entry| entry.error_id.as_deref() == Some(needle.as_str()))
            .cloned()
    }

    /// Verifies only the exact `"main"` label passes and non-main labels serialize a structured
    /// `CommandFailureEnvelope` with `main_window_required` and a correlated logged Error ID.
    #[test]
    fn rejects_non_main_window_labels_with_structured_envelope_and_logged_error_id() {
        let _ = diagnostic_capture();
        assert!(ensure_main_window_label("main").is_ok());

        for rejected in ["", "popup", "settings", "MAIN", "main-2"] {
            let error = ensure_main_window_label(rejected)
                .expect_err(&format!("expected label {rejected:?} to be rejected"));
            assert_eq!(
                error.envelope().code,
                CommandFailureCode::MainWindowRequired
            );
            let wire = serde_json::to_value(&error).unwrap();
            assert_eq!(wire["code"], "main_window_required");
            assert_eq!(wire["errorId"], error.error_id().to_string());
            assert!(wire["detail"].is_null());

            let decoded: CommandFailureEnvelope = serde_json::from_value(wire).unwrap();
            assert_eq!(decoded.code, CommandFailureCode::MainWindowRequired);
            assert_eq!(decoded.error_id, error.error_id().to_string());
            assert_eq!(decoded.detail, None);

            let logged = find_logged_failure(error.error_id())
                .expect("main-window rejection must emit a correlated diagnostic log");
            assert_eq!(logged.level, Level::Error);
            assert_eq!(logged.stage.as_deref(), Some(stage::WINDOW));
            assert_eq!(logged.summary, MAIN_WINDOW_REQUIRED_MESSAGE);
        }
    }

    /// Verifies `HostCommandError::from(RuntimeError)` serializes a structured envelope with exact
    /// `CommandFailureCode`, correlated `errorId`, and zero dynamic path or secret leakage.
    #[test]
    fn runtime_error_serializes_structured_envelope_without_leaking_paths_or_secrets() {
        let _ = diagnostic_capture();

        let terminal_err = HostCommandError::from(RuntimeError::Terminal(TerminalError::NotFound));
        let wire = serde_json::to_value(&terminal_err).unwrap();
        assert_eq!(wire["code"], "terminal_not_found");
        assert_eq!(wire["errorId"], terminal_err.error_id().to_string());
        assert!(wire["detail"].is_null());
        let logged_terminal = find_logged_failure(terminal_err.error_id()).expect("logged");
        assert_eq!(logged_terminal.stage.as_deref(), Some(stage::RUNTIME));
        assert_eq!(logged_terminal.summary, TerminalError::NotFound.summary());

        let secret_path = pamu_platform::paths::user_home_dir()
            .map(|p| {
                p.join(".ssh")
                    .join("id_rsa_sk-ant-api03-secretvalue1234567890")
                    .to_string_lossy()
                    .into_owned()
            })
            .unwrap_or_else(|| {
                r"C:\Users\Alice\.ssh\id_rsa_sk-ant-api03-secretvalue1234567890".into()
            });
        let io_err = HostCommandError::from(RuntimeError::from(io::Error::new(
            io::ErrorKind::PermissionDenied,
            secret_path,
        )));
        let io_wire = serde_json::to_value(&io_err).unwrap();
        assert_eq!(io_wire["code"], "io_error");
        assert_eq!(io_wire["errorId"], io_err.error_id().to_string());
        let io_detail = io_wire["detail"].as_str().unwrap_or_default();
        if let Some(home) = pamu_platform::paths::user_home_dir() {
            let trimmed_home = home
                .to_string_lossy()
                .trim_end_matches(['\\', '/'])
                .to_string();
            assert!(!io_detail.contains(&trimmed_home));
            assert!(io_detail.contains('~'));
        }
        assert!(!io_detail.contains("sk-ant-"));
        let logged_io = find_logged_failure(io_err.error_id()).expect("io logged");
        assert!(!logged_io.summary.contains("sk-ant-"));

        let missing_provider = HostCommandError::from(RuntimeError::Core(
            RuntimeCoreError::ProviderInstanceNotFound("secret-id-123".into()),
        ));
        let provider_wire = serde_json::to_value(&missing_provider).unwrap();
        assert_eq!(provider_wire["code"], "provider_instance_not_found");
        assert!(provider_wire["detail"].as_str().is_some());
        let logged_provider =
            find_logged_failure(missing_provider.error_id()).expect("provider logged");
        assert!(!logged_provider.summary.contains("secret-id-123"));
    }

    /// Verifies `SettingsError`, `DiagnosticBundleError`, and `HostCommandError::host_with_message`
    /// emit structured envelopes, correlate Error IDs, and scrub secrets from dynamic messages.
    #[test]
    fn host_and_settings_errors_serialize_structured_envelopes_and_scrub_secrets() {
        let _ = diagnostic_capture();

        let settings_err = HostCommandError::from(SettingsError::InstanceLimitReached);
        let settings_wire = serde_json::to_value(&settings_err).unwrap();
        assert_eq!(settings_wire["code"], "provider_instance_limit_reached");
        assert_eq!(
            settings_wire["errorId"],
            settings_err.error_id().to_string()
        );
        let logged_settings =
            find_logged_failure(settings_err.error_id()).expect("settings logged");
        assert_eq!(logged_settings.stage.as_deref(), Some(stage::STORAGE));

        let diag_err = HostCommandError::from(DiagnosticBundleError::BudgetTooSmall);
        let diag_wire = serde_json::to_value(&diag_err).unwrap();
        assert_eq!(diag_wire["code"], "diagnostic_bundle_budget_too_small");
        let logged_diag = find_logged_failure(diag_err.error_id()).expect("diag logged");
        assert_eq!(logged_diag.stage.as_deref(), Some(stage::DIAGNOSTICS));

        let contextual = HostCommandError::host_with_detail(
            CommandFailureCode::ProviderAuthFailed,
            stage::PROVIDER,
            "Provider 认证失败",
            "请求被拒绝：Authorization: Bearer sk-live-supersecret9876543210",
        );
        let ctx_wire = serde_json::to_value(&contextual).unwrap();
        assert_eq!(ctx_wire["code"], "provider_auth_failed");
        assert_eq!(ctx_wire["errorId"], contextual.error_id().to_string());
        assert!(
            !ctx_wire["detail"]
                .as_str()
                .unwrap()
                .contains("sk-live-supersecret9876543210")
        );
        let logged_ctx = find_logged_failure(contextual.error_id()).expect("contextual logged");
        assert_eq!(logged_ctx.stage.as_deref(), Some(stage::PROVIDER));
        assert_eq!(logged_ctx.summary, "Provider 认证失败");
    }

    /// Verifies `host_with_detail` redacts secrets, folds the user's home directory prefix to `~`,
    /// and caps `detail` at `MAX_IPC_ERROR_DETAIL_BYTES`.
    #[test]
    fn dynamic_host_messages_never_leak_raw_paths_or_credentials() {
        let _ = diagnostic_capture();

        let home_sample = pamu_platform::paths::user_home_dir()
            .map(|p| {
                p.join("bin")
                    .join("claude.exe")
                    .to_string_lossy()
                    .into_owned()
            })
            .unwrap_or_default();
        if !home_sample.is_empty() {
            let home_err = HostCommandError::host_with_detail(
                CommandFailureCode::HostCommandFailed,
                stage::PROVIDER,
                "探测 Provider 状态失败",
                format!("无法启动程序 {home_sample}"),
            );
            let home_wire = serde_json::to_value(&home_err).unwrap();
            let home_detail = home_wire["detail"].as_str().unwrap();
            assert!(
                home_detail.contains('~'),
                "home directory prefix must fold to ~: {home_detail}"
            );
        }

        // Auth rejection carrying both a bearer credential and a request URL that must stay readable.
        let auth_err = HostCommandError::host_with_detail(
            CommandFailureCode::ProviderAuthFailed,
            stage::PROVIDER,
            "Provider 认证失败",
            "请求被拒绝：Authorization: Bearer sk-live-supersecret9876543210 at https://api.example.com/v1/chat",
        );
        let auth_wire = serde_json::to_value(&auth_err).unwrap();
        let auth_detail = auth_wire["detail"].as_str().unwrap();
        assert!(!auth_detail.contains("sk-live-supersecret9876543210"));
        assert!(
            auth_detail.contains("https://api.example.com/v1/chat"),
            "URL must stay readable: {auth_detail}"
        );

        // Overlong detail is truncated cleanly within MAX_IPC_ERROR_DETAIL_BYTES.
        let long_input = "中".repeat(600);
        let long_err = HostCommandError::host_with_detail(
            CommandFailureCode::HostCommandFailed,
            stage::PROVIDER,
            "超长诊断详情",
            long_input,
        );
        let long_wire = serde_json::to_value(&long_err).unwrap();
        let long_detail = long_wire["detail"].as_str().unwrap();
        assert!(
            long_detail.len() <= pamu_agent_runtime::host_contracts::MAX_IPC_ERROR_DETAIL_BYTES
        );
    }
}

mod shell_tests {
    use pamu_agent_runtime::host_contracts::DesktopSettingsPatch;
    use pamu_provider_api::PermissionMode;

    #[cfg(windows)]
    use super::super::shell::external_editor::{
        build_external_editor_command, external_editor_entry,
    };
    use super::super::shell::{
        external_editor::{
            build_external_editor_args, is_macos_app_bundle,
            resolve_allowlisted_user_extension_path_with_roots, resolve_external_editor,
            resolve_macos_app_bundle_cli,
        },
        system_ops::{allowlisted_provider_docs_url, validate_external_url},
    };
    use crate::{
        commands::HostCommandError,
        host_store::{
            settings::DesktopSettings,
            settings_patch::{apply_desktop_settings_patch, apply_provider_defaults_patch},
        },
    };

    /// Verifies saving model/effort defaults and resetting them to `null` (Default) persists `None` across JSON patches.
    #[test]
    fn saves_preserves_and_clears_provider_defaults_via_json_null() {
        let mut settings = DesktopSettings::default();

        // 1. Persist permission mode, model, and effort seed.
        let save_patch: DesktopSettingsPatch = serde_json::from_str(
            r#"{"providerDefaults":{"instanceId":"codex","lastPermissionMode":"auto_edit","lastModelId":"o3","lastReasoningEffort":"high"}}"#,
        )
        .unwrap();
        apply_provider_defaults_patch(&mut settings, save_patch.provider_defaults.unwrap())
            .unwrap();
        let saved = settings.provider_instances.get("codex").unwrap();
        assert_eq!(saved.last_permission_mode, Some(PermissionMode::AutoEdit));
        assert_eq!(saved.last_model_id.as_deref(), Some("o3"));
        assert_eq!(saved.last_reasoning_effort.as_deref(), Some("high"));

        // 2. Omitting model/effort fields preserves existing saved values.
        let partial_patch: DesktopSettingsPatch = serde_json::from_str(
            r#"{"providerDefaults":{"instanceId":"codex","lastPermissionMode":"ask"}}"#,
        )
        .unwrap();
        apply_provider_defaults_patch(&mut settings, partial_patch.provider_defaults.unwrap())
            .unwrap();
        let preserved = settings.provider_instances.get("codex").unwrap();
        assert_eq!(preserved.last_permission_mode, Some(PermissionMode::Ask));
        assert_eq!(preserved.last_model_id.as_deref(), Some("o3"));
        assert_eq!(preserved.last_reasoning_effort.as_deref(), Some("high"));

        // 3. Explicit JSON `null` clears model/effort back to `None` (Default) without requiring `clear*` flags.
        let reset_patch: DesktopSettingsPatch = serde_json::from_str(
            r#"{"providerDefaults":{"instanceId":"codex","lastPermissionMode":"ask","lastModelId":null,"lastReasoningEffort":null}}"#,
        )
        .unwrap();
        apply_provider_defaults_patch(&mut settings, reset_patch.provider_defaults.unwrap())
            .unwrap();
        let cleared = settings.provider_instances.get("codex").unwrap();
        assert_eq!(cleared.last_permission_mode, Some(PermissionMode::Ask));
        assert_eq!(cleared.last_model_id, None);
        assert_eq!(cleared.last_reasoning_effort, None);
    }

    /// Verifies editor-specific file/line/column CLI handoff arguments across VSCode, Zed, JetBrains, and generic editors.
    #[test]
    fn builds_external_editor_line_handoff_args() {
        let path = std::path::Path::new("/repo/src/main.rs");
        assert_eq!(
            build_external_editor_args("code", path, Some(42), None),
            vec!["--goto", "/repo/src/main.rs:42"]
        );
        assert_eq!(
            build_external_editor_args("code", path, Some(42), Some(7)),
            vec!["--goto", "/repo/src/main.rs:42:7"]
        );
        assert_eq!(
            build_external_editor_args(r"C:\Tools\Cursor.exe", path, Some(12), None),
            vec!["--goto", "/repo/src/main.rs:12"]
        );
        assert_eq!(
            build_external_editor_args("zed", path, Some(7), None),
            vec!["/repo/src/main.rs:7"]
        );
        assert_eq!(
            build_external_editor_args("zed", path, Some(7), Some(3)),
            vec!["/repo/src/main.rs:7:3"]
        );
        assert_eq!(
            build_external_editor_args("rustrover", path, Some(9), None),
            vec!["--line", "9", "/repo/src/main.rs"]
        );
        assert_eq!(
            build_external_editor_args("rustrover", path, Some(9), Some(4)),
            vec!["--line", "9", "--column", "4", "/repo/src/main.rs"]
        );
        assert_eq!(
            build_external_editor_args("code", path, None, Some(5)),
            vec!["/repo/src/main.rs"]
        );
        assert_eq!(
            build_external_editor_args("notepad", path, Some(5), Some(2)),
            vec!["/repo/src/main.rs"]
        );
        assert_eq!(
            build_external_editor_args(r"C:\Apps\Code - Insiders.exe", path, Some(88), None),
            vec!["--goto", "/repo/src/main.rs:88"]
        );
        assert_eq!(
            build_external_editor_args(r"C:\Apps\VSCodium.exe", path, Some(15), None),
            vec!["--goto", "/repo/src/main.rs:15"]
        );
        assert_eq!(
            build_external_editor_args(r"C:\JetBrains\idea64.exe", path, Some(19), None),
            vec!["--line", "19", "/repo/src/main.rs"]
        );
        assert_eq!(
            build_external_editor_args(r"C:\JetBrains\rustrover64.exe", path, Some(21), None),
            vec!["--line", "21", "/repo/src/main.rs"]
        );
        assert_eq!(
            build_external_editor_args(
                "/Applications/Visual Studio Code.app",
                path,
                Some(33),
                None
            ),
            vec!["--goto", "/repo/src/main.rs:33"]
        );
        assert_eq!(
            build_external_editor_args("/Applications/Sublime Text.app", path, Some(44), None),
            vec!["/repo/src/main.rs:44"]
        );
        assert_eq!(
            build_external_editor_args("/Applications/IntelliJ IDEA.app", path, Some(55), None),
            vec!["--line", "55", "/repo/src/main.rs"]
        );

        let dir = tempfile::tempdir().unwrap();
        let vscode_app = dir.path().join("Visual Studio Code.app");
        let bundled_code = vscode_app
            .join("Contents")
            .join("Resources")
            .join("app")
            .join("bin")
            .join("code");
        std::fs::create_dir_all(bundled_code.parent().unwrap()).unwrap();
        std::fs::write(&bundled_code, "#!/bin/sh\n").unwrap();
        assert!(is_macos_app_bundle(&vscode_app));
        assert_eq!(
            resolve_macos_app_bundle_cli(&vscode_app).as_deref(),
            Some(bundled_code.as_path())
        );

        let zed_app = dir.path().join("Zed.app");
        let bundled_zed = zed_app.join("Contents").join("MacOS").join("zed");
        std::fs::create_dir_all(bundled_zed.parent().unwrap()).unwrap();
        std::fs::write(&bundled_zed, "#!/bin/sh\n").unwrap();
        assert_eq!(
            resolve_macos_app_bundle_cli(&zed_app).as_deref(),
            Some(bundled_zed.as_path())
        );
    }

    /// Verifies external editor resolution fails honestly on missing custom overrides and accepts Windows `.cmd` shims.
    #[test]
    fn resolves_external_editor_honestly_and_accepts_windows_cmd_shims() {
        assert!(resolve_external_editor(Some("definitely-nonexistent-pamu-editor-xyz")).is_err());

        let dir = tempfile::tempdir().unwrap();
        #[cfg(windows)]
        {
            let bin_dir = dir.path().join("bin");
            std::fs::create_dir_all(&bin_dir).unwrap();
            let native_exe = dir.path().join("Code.exe");
            std::fs::write(&native_exe, b"MZ").unwrap();
            let shim = bin_dir.join("code.cmd");
            std::fs::write(&shim, "@echo off\r\n").unwrap();
            assert!(external_editor_entry(&shim).is_some());
            assert_eq!(
                resolve_external_editor(Some(&shim.to_string_lossy())).unwrap(),
                Some(shim.clone())
            );
            // `.cmd` shims resolve to native `Code.exe` directly — never wrapping through `cmd.exe`.
            let cmd =
                build_external_editor_command(&shim, &["--goto".into(), "a & calc.exe:1".into()])
                    .expect("code.cmd resolves to sibling Code.exe");
            assert_eq!(cmd.get_program(), native_exe.as_os_str());

            // Unresolvable batch scripts refuse to spawn `cmd.exe`.
            let orphan_shim = dir.path().join("unknown-tool.cmd");
            std::fs::write(&orphan_shim, "@echo off\r\n").unwrap();
            assert!(build_external_editor_command(&orphan_shim, &[]).is_err());

            // Unknown `.cmd` invoking `.exe` with a trailing `.js` entrypoint resolves the `.exe`.
            let custom_dir = dir.path().join("custom-ide");
            std::fs::create_dir_all(&custom_dir).unwrap();
            let custom_exe = custom_dir.join("CustomIde.exe");
            let custom_cli = custom_dir.join("cli.js");
            std::fs::write(&custom_exe, b"MZ").unwrap();
            std::fs::write(&custom_cli, b"// js").unwrap();
            let custom_shim = custom_dir.join("custom-ide.cmd");
            std::fs::write(
                &custom_shim,
                "@echo off\r\n\"%~dp0\\CustomIde.exe\" \"%~dp0\\cli.js\" %*\r\n",
            )
            .unwrap();
            let custom_cmd = build_external_editor_command(&custom_shim, &[])
                .expect("custom-ide.cmd must resolve CustomIde.exe instead of cli.js");
            assert_eq!(
                custom_cmd.get_program(),
                std::path::absolute(&custom_exe).unwrap().as_os_str()
            );

            // Node-only `.cmd` shim with no native `.exe` refuses direct spawn.
            let node_shim = custom_dir.join("node-ide.cmd");
            std::fs::write(
                &node_shim,
                "@echo off\r\n\"%~dp0\\node.exe\" \"%~dp0\\cli.js\" %*\r\n",
            )
            .unwrap();
            assert!(build_external_editor_command(&node_shim, &[]).is_err());
        }
        #[cfg(not(windows))]
        {
            let bin = dir.path().join("code");
            std::fs::write(&bin, "#!/bin/sh\n").unwrap();
            assert_eq!(
                resolve_external_editor(Some(&bin.to_string_lossy())).unwrap(),
                Some(bin)
            );
        }
    }

    /// Verifies user-global external editor opening allows default roots, safe local symlinked
    /// skills/rules, and custom `ProviderConfigRoots` while blocking traversal and non-allowlisted files.
    #[test]
    fn allowlists_only_known_user_global_rule_and_skill_paths() {
        use pamu_agent_runtime::extensions::ProviderConfigRoots;

        let home = tempfile::tempdir().unwrap();
        let home_roots = [ProviderConfigRoots {
            home_dir: Some(home.path().to_path_buf()),
            ..Default::default()
        }];
        let claude_rule = home.path().join(".claude").join("CLAUDE.md");
        std::fs::create_dir_all(claude_rule.parent().unwrap()).unwrap();
        std::fs::write(&claude_rule, "# Global rule\n").unwrap();

        let skill_file = home
            .path()
            .join(".claude")
            .join("skills")
            .join("refactor")
            .join("SKILL.md");
        std::fs::create_dir_all(skill_file.parent().unwrap()).unwrap();
        std::fs::write(&skill_file, "---\nname: refactor\n---\n").unwrap();

        let ssh_key = home.path().join(".ssh").join("id_rsa");
        std::fs::create_dir_all(ssh_key.parent().unwrap()).unwrap();
        std::fs::write(&ssh_key, "SECRET").unwrap();

        let non_skill_file = home
            .path()
            .join(".claude")
            .join("skills")
            .join("refactor")
            .join("secret.sh");
        std::fs::write(&non_skill_file, "#!/bin/sh\necho secret\n").unwrap();

        assert!(
            resolve_allowlisted_user_extension_path_with_roots(&home_roots, "~/.claude/CLAUDE.md")
                .is_ok()
        );
        assert!(
            resolve_allowlisted_user_extension_path_with_roots(
                &home_roots,
                "~/.claude/skills/refactor/SKILL.md"
            )
            .is_ok()
        );
        assert!(
            resolve_allowlisted_user_extension_path_with_roots(
                &home_roots,
                "~/.claude/skills/refactor/secret.sh"
            )
            .is_err()
        );
        assert!(
            resolve_allowlisted_user_extension_path_with_roots(&home_roots, "~/.ssh/id_rsa")
                .is_err()
        );
        assert!(
            resolve_allowlisted_user_extension_path_with_roots(
                &home_roots,
                "~/.claude/skills/../../.ssh/id_rsa"
            )
            .is_err()
        );
        assert!(
            resolve_allowlisted_user_extension_path_with_roots(&home_roots, "/etc/passwd").is_err()
        );

        // Safe local symlinked/junctioned skill directory under `~/.claude/skills` is permitted.
        let external_skill_dir = tempfile::tempdir().unwrap();
        std::fs::write(
            external_skill_dir.path().join("SKILL.md"),
            "---\nname: linked\n---\n",
        )
        .unwrap();
        let linked_skill = home.path().join(".claude").join("skills").join("linked");
        #[cfg(windows)]
        let linked_ok = std::os::windows::fs::symlink_dir(external_skill_dir.path(), &linked_skill)
            .is_ok()
            || pamu_platform::process::create_windows_junction(
                &linked_skill,
                external_skill_dir.path(),
            )
            .is_ok();
        #[cfg(unix)]
        let linked_ok =
            std::os::unix::fs::symlink(external_skill_dir.path(), &linked_skill).is_ok();
        if linked_ok {
            assert!(
                resolve_allowlisted_user_extension_path_with_roots(
                    &home_roots,
                    "~/.claude/skills/linked/SKILL.md",
                )
                .is_ok(),
                "local symlinked/junctioned skill directory must be allowed"
            );
        }

        // Custom `ProviderConfigRoots` (`CLAUDE_CONFIG_DIR`) rule and skill absolute paths are allowed.
        let custom_claude = tempfile::tempdir().unwrap();
        let custom_rule = custom_claude.path().join("CLAUDE.md");
        std::fs::write(&custom_rule, "# Custom Claude rule\n").unwrap();
        let custom_skill = custom_claude
            .path()
            .join("skills")
            .join("custom-s")
            .join("SKILL.md");
        std::fs::create_dir_all(custom_skill.parent().unwrap()).unwrap();
        std::fs::write(&custom_skill, "---\nname: custom-s\n---\n").unwrap();

        let custom_roots = [ProviderConfigRoots {
            home_dir: Some(home.path().to_path_buf()),
            claude_config_dir: Some(custom_claude.path().to_path_buf()),
            ..Default::default()
        }];
        assert!(
            resolve_allowlisted_user_extension_path_with_roots(
                &custom_roots,
                &custom_rule.to_string_lossy(),
            )
            .is_ok()
        );
        assert!(
            resolve_allowlisted_user_extension_path_with_roots(
                &custom_roots,
                &custom_skill.to_string_lossy(),
            )
            .is_ok()
        );
        assert!(
            resolve_allowlisted_user_extension_path_with_roots(
                &custom_roots,
                &ssh_key.to_string_lossy(),
            )
            .is_err()
        );
    }

    /// Verifies external provider documentation lookup allows only static official URLs.
    #[test]
    fn allowlists_only_known_provider_docs_urls() {
        assert_eq!(
            allowlisted_provider_docs_url("codex"),
            Some("https://developers.openai.com/codex/cli")
        );
        assert_eq!(
            allowlisted_provider_docs_url("claude"),
            Some("https://docs.anthropic.com/en/docs/claude-code/overview")
        );
        assert_eq!(
            allowlisted_provider_docs_url("antigravity"),
            Some("https://antigravity.google/docs/cli/acp")
        );
        assert_eq!(allowlisted_provider_docs_url("https://evil.example"), None);
        assert_eq!(allowlisted_provider_docs_url(""), None);
    }

    /// Verifies controlled external URL validation accepts only http, https, and mailto URLs.
    #[test]
    fn validates_external_url_allowlist_and_rejects_unsafe_schemes() {
        assert_eq!(
            validate_external_url("https://example.com/docs?q=1#top"),
            Ok("https://example.com/docs?q=1#top".into())
        );
        assert_eq!(
            validate_external_url("  HTTP://Example.COM/path  "),
            Ok("http://example.com/path".into())
        );
        assert_eq!(
            validate_external_url("mailto:support@example.com?subject=Pamu"),
            Ok("mailto:support@example.com?subject=Pamu".into())
        );

        for rejected in [
            "javascript:alert(1)",
            "JAVASCRIPT:void(0)",
            "file:///C:/Windows/win.ini",
            "file:///etc/passwd",
            "data:text/html,<script>alert(1)</script>",
            "vbscript:msgbox(1)",
            "blob:https://example.com/123",
            "about:blank",
            "https://",
            "mailto:",
            "mailto:   ",
            "not-a-url",
            "",
            "   ",
            "https://example.com/\nnewline",
        ] {
            assert!(
                validate_external_url(rejected).is_err(),
                "expected external URL validator to reject {rejected:?}"
            );
        }
    }

    /// Verifies `terminalShell` JSON patch distinguishes omitted, explicit `null`, trimmed value, and invalid input.
    #[test]
    fn patches_terminal_shell_with_three_state_json_semantics() {
        let mut settings = DesktopSettings::default();

        // Set trimmed/unquoted path.
        let set_patch: DesktopSettingsPatch =
            serde_json::from_str(r#"{"terminalShell":"  \"C:\\Tools\\pwsh.exe\"  "}"#).unwrap();
        apply_desktop_settings_patch(&mut settings, set_patch, None, None).unwrap();
        assert_eq!(
            settings.terminal_shell.as_deref(),
            Some(r"C:\Tools\pwsh.exe")
        );

        // Omitting `terminalShell` preserves saved value.
        let omit_patch: DesktopSettingsPatch = serde_json::from_str(r#"{"theme":"dark"}"#).unwrap();
        apply_desktop_settings_patch(&mut settings, omit_patch, None, None).unwrap();
        assert_eq!(
            settings.terminal_shell.as_deref(),
            Some(r"C:\Tools\pwsh.exe")
        );

        // Explicit JSON `null` clears back to auto-detect (`None`).
        let clear_patch: DesktopSettingsPatch =
            serde_json::from_str(r#"{"terminalShell":null}"#).unwrap();
        apply_desktop_settings_patch(&mut settings, clear_patch, None, None).unwrap();
        assert_eq!(settings.terminal_shell, None);

        // Newline or NUL characters are rejected cleanly.
        let bad_patch: DesktopSettingsPatch =
            serde_json::from_str(r#"{"terminalShell":"pwsh\n--bad"}"#).unwrap();
        assert!(apply_desktop_settings_patch(&mut settings, bad_patch, None, None).is_err());
    }

    /// Verifies `autoCheckUpdates` JSON patch toggles cleanly and stays untouched when omitted.
    #[test]
    fn patches_auto_check_updates_flag() {
        let mut settings = DesktopSettings::default();
        assert!(settings.auto_check_updates);

        let disable_patch: DesktopSettingsPatch =
            serde_json::from_str(r#"{"autoCheckUpdates":false}"#).unwrap();
        apply_desktop_settings_patch(&mut settings, disable_patch, None, None).unwrap();
        assert!(!settings.auto_check_updates);

        let omit_patch: DesktopSettingsPatch = serde_json::from_str(r#"{"theme":"dark"}"#).unwrap();
        apply_desktop_settings_patch(&mut settings, omit_patch, None, None).unwrap();
        assert!(!settings.auto_check_updates);

        let enable_patch: DesktopSettingsPatch =
            serde_json::from_str(r#"{"autoCheckUpdates":true}"#).unwrap();
        apply_desktop_settings_patch(&mut settings, enable_patch, None, None).unwrap();
        assert!(settings.auto_check_updates);
        assert!(!settings.auto_download_updates);

        let enable_download_patch: DesktopSettingsPatch =
            serde_json::from_str(r#"{"autoDownloadUpdates":true}"#).unwrap();
        apply_desktop_settings_patch(&mut settings, enable_download_patch, None, None).unwrap();
        assert!(settings.auto_download_updates);

        let omit_download_patch: DesktopSettingsPatch =
            serde_json::from_str(r#"{"theme":"light"}"#).unwrap();
        apply_desktop_settings_patch(&mut settings, omit_download_patch, None, None).unwrap();
        assert!(settings.auto_download_updates);
        assert!(!settings.auto_archive_enabled);
        assert_eq!(settings.auto_archive_after_days, 30);

        let auto_archive_days_patch: DesktopSettingsPatch =
            serde_json::from_str(r#"{"autoArchiveAfterDays":7}"#).unwrap();
        apply_desktop_settings_patch(&mut settings, auto_archive_days_patch, None, None).unwrap();
        assert!(!settings.auto_archive_enabled);
        assert_eq!(settings.auto_archive_after_days, 7);

        let auto_archive_enable_patch: DesktopSettingsPatch =
            serde_json::from_str(r#"{"autoArchiveEnabled":true}"#).unwrap();
        apply_desktop_settings_patch(&mut settings, auto_archive_enable_patch, None, None).unwrap();
        assert!(settings.auto_archive_enabled);
        assert_eq!(settings.auto_archive_after_days, 7);
    }

    /// Verifies `commit_desktop_settings_patch_with_proxy` validates and builds any outbound proxy
    /// BEFORE touching `settings.json`, never echoing raw proxy URLs on failure.
    #[test]
    fn commit_settings_patch_aborts_before_disk_write_when_proxy_build_fails() {
        use std::fs;

        use pamu_agent_runtime::{
            CommandFailureCode,
            host_contracts::{OutboundProxyMode, OutboundProxySettingsPatch},
        };

        use crate::host_store::{
            secrets::InstanceSecretStore,
            settings::{SETTINGS_FILE_NAME, SettingsStore},
            settings_patch::{
                commit_desktop_settings_patch, commit_desktop_settings_patch_with_proxy,
            },
        };

        let dir = tempfile::tempdir().unwrap();
        let store = SettingsStore::load(dir.path()).unwrap();
        let secrets = InstanceSecretStore::new(dir.path(), "win.buktal.pamu.test");
        store
            .update(|s| s.theme = crate::host_store::settings::ThemePreference::Light)
            .unwrap();
        let settings_path = dir.path().join(SETTINGS_FILE_NAME);
        let original_bytes = fs::read(&settings_path).unwrap();

        // 1. Embedded credentials in proxy URL are rejected before disk write and never echoed.
        let cred_url = "http://alice:supersecret@127.0.0.1:8080";
        let cred_err: HostCommandError = commit_desktop_settings_patch(
            &store,
            &secrets,
            DesktopSettingsPatch {
                theme: Some(crate::host_store::settings::ThemePreference::Dark),
                outbound_proxy: Some(OutboundProxySettingsPatch {
                    mode: OutboundProxyMode::Custom,
                    custom_url: Some(cred_url.into()),
                    no_proxy: None,
                    username: None,
                    password: None,
                    custom_ca_cert_path: None,
                }),
                ..DesktopSettingsPatch::default()
            },
        )
        .err()
        .expect("credential-embedded proxy URL must fail")
        .into();
        assert_eq!(
            cred_err.envelope().code,
            CommandFailureCode::InvalidSettings
        );
        let cred_detail = cred_err.envelope().detail.unwrap_or_default();
        assert!(
            !cred_detail.contains("alice")
                && !cred_detail.contains("supersecret")
                && !cred_detail.contains(cred_url),
            "proxy error detail must never echo embedded credentials: {cred_detail}"
        );
        assert_eq!(fs::read(&settings_path).unwrap(), original_bytes);
        assert_eq!(
            store.current().theme,
            crate::host_store::settings::ThemePreference::Light
        );

        // 1b. Invalid NO_PROXY entry surfaces concrete validation detail without modifying settings.
        let bad_no_proxy_err: HostCommandError = commit_desktop_settings_patch(
            &store,
            &secrets,
            DesktopSettingsPatch {
                outbound_proxy: Some(OutboundProxySettingsPatch {
                    mode: OutboundProxyMode::Custom,
                    custom_url: Some("http://127.0.0.1:7890".into()),
                    no_proxy: Some("corp.local;http://bad.example".into()),
                    username: None,
                    password: None,
                    custom_ca_cert_path: None,
                }),
                ..DesktopSettingsPatch::default()
            },
        )
        .err()
        .expect("invalid NO_PROXY scheme must fail")
        .into();
        assert_eq!(
            bad_no_proxy_err.envelope().code,
            CommandFailureCode::InvalidSettings
        );
        assert!(
            bad_no_proxy_err
                .envelope()
                .detail
                .as_deref()
                .is_some_and(|d| d.contains("NO_PROXY")),
            "invalid NO_PROXY must surface concrete validation detail: {:?}",
            bad_no_proxy_err.envelope().detail
        );
        assert_eq!(fs::read(&settings_path).unwrap(), original_bytes);

        // 2. Simulated HTTP client builder failure aborts BEFORE modifying settings.json or memory.
        let build_err: HostCommandError = commit_desktop_settings_patch_with_proxy(
            &store,
            &secrets,
            DesktopSettingsPatch {
                theme: Some(crate::host_store::settings::ThemePreference::Dark),
                outbound_proxy: Some(OutboundProxySettingsPatch {
                    mode: OutboundProxyMode::Custom,
                    custom_url: Some("http://127.0.0.1:7890".into()),
                    no_proxy: Some("localhost".into()),
                    username: None,
                    password: None,
                    custom_ca_cert_path: None,
                }),
                ..DesktopSettingsPatch::default()
            },
            |_, _| Err("simulated reqwest proxy client build failure".into()),
        )
        .err()
        .expect("proxy build failure must abort settings commit")
        .into();
        assert_eq!(
            build_err.envelope().code,
            CommandFailureCode::InvalidSettings
        );
        assert_eq!(fs::read(&settings_path).unwrap(), original_bytes);
        assert_eq!(
            store.current().outbound_proxy.mode,
            OutboundProxyMode::System
        );
        assert_eq!(
            store.current().theme,
            crate::host_store::settings::ThemePreference::Light
        );
    }

    /// Verifies custom `.pem` root CA settings validate strictly, write and clear `<data_dir>/cache/ca-bundle.pem`,
    /// return `InvalidSettings` with detail on corrupt/missing PEM, and never disrupt the existing HTTP pool.
    #[test]
    fn commit_settings_patch_validates_custom_ca_cert_and_preserves_working_pool_on_error() {
        use std::fs;

        use pamu_agent_runtime::{
            CommandFailureCode,
            host_contracts::{DesktopSettingsPatch, OutboundProxyMode, OutboundProxySettingsPatch},
        };

        use crate::host_store::{
            secrets::InstanceSecretStore,
            settings::{SETTINGS_FILE_NAME, SettingsStore},
            settings_patch::commit_desktop_settings_patch,
        };

        const VALID_PEM: &str = "\
-----BEGIN CERTIFICATE-----\n\
MIIC5jCCAc6gAwIBAgIJAMMRD8R0j8YNMA0GCSqGSIb3DQEBCwUAMCcxJTAjBgNVBAMTHFBhbXUg\n\
VGVzdCBFbnRlcnByaXNlIFJvb3QgQ0EwIBcNMjAwMTAxMDAwMDAwWhgPMjA5OTAxMDEwMDAwMDBa\n\
MCcxJTAjBgNVBAMTHFBhbXUgVGVzdCBFbnRlcnByaXNlIFJvb3QgQ0EwggEiMA0GCSqGSIb3DQEB\n\
AQUAA4IBDwAwggEKAoIBAQDQn19xkHr04Z0j/6X9GgWsGBbdce+VIaoRRRdWzyHd7tEmCzaMSEwR\n\
aoD8iCHZCs9DkjgQJl43zOtFMFripl6o4RBgPmqpDKQPoar70B9fWxQ6Fkc7y3vcupotPd/iHoaL\n\
7YQbRkm7RJDgxD5zLg4biY4fUxz5bsWWQXbsXIKtpc3pIW/el+4wyw1XUqIlxMd3Ljec3u4TdCBn\n\
sadJksdzzTIb9uVU5FVrZFi8eIbfOGp2jPQ5+oIdsoP+uXIg7o0EtSCyDAKwVxwRjdS/MF/x+HVF\n\
DYvFAH1LKUsbIni8j/GukF/P2dk7ymkLAfWt0520f4aFRV6pPgK6hshiqfIJAgMBAAGjEzARMA8G\n\
A1UdEwEB/wQFMAMBAf8wDQYJKoZIhvcNAQELBQADggEBABuktZbOigQ7GjFYQaJD6+QIR1wmqV3A\n\
dhoY90Al+NcZmpLTA0Vv1ivQYUOMmOkH78oGWqDUMJW7lzOguQ6+Xka5zVvc69JgLpXON1bOLoZ/\n\
EpWL5rCDaRO0KIyYLMNJXiV4qKEj4360YO2AWMrlbzwZB1/ZiwWquxEJ3b4vmHIMBoxkWq/3DfM2\n\
sgSUl8gHzCj3qSfJ4a6soapFJhfgifNa1JO6FAjHj7ur7Q5b6ndGJyy5J5nPklfAnMbZf4QNdC/7\n\
277GJmgwzC/HX2qTp/ObiHrEUc3WvLckc1hj+qHWAoP/IFb6qeKd+2VXOZ9Kdf/6pE1CIFa1apOt\n\
w7iyKU0=\n\
-----END CERTIFICATE-----\n";

        let dir = tempfile::tempdir().unwrap();
        let store = SettingsStore::load(dir.path()).unwrap();
        let secrets = InstanceSecretStore::new(dir.path(), "win.buktal.pamu.test");
        let valid_pem_path = dir.path().join("corp-root.pem");
        let corrupt_pem_path = dir.path().join("corrupt.pem");
        fs::write(&valid_pem_path, VALID_PEM).unwrap();
        fs::write(&corrupt_pem_path, b"corrupt-not-pem").unwrap();

        let valid_pem_str = valid_pem_path.to_string_lossy().into_owned();
        let saved = commit_desktop_settings_patch(
            &store,
            &secrets,
            DesktopSettingsPatch {
                outbound_proxy: Some(OutboundProxySettingsPatch {
                    mode: OutboundProxyMode::System,
                    custom_url: None,
                    no_proxy: None,
                    username: None,
                    password: None,
                    custom_ca_cert_path: Some(Some(valid_pem_str.clone())),
                }),
                ..DesktopSettingsPatch::default()
            },
        )
        .expect("valid custom .pem must commit");
        assert_eq!(
            saved.updated.outbound_proxy.custom_ca_cert_path.as_deref(),
            Some(valid_pem_str.as_str())
        );
        let merged_bundle = dir.path().join("cache").join("ca-bundle.pem");
        assert!(merged_bundle.is_file());
        let saved_settings_bytes = fs::read(dir.path().join(SETTINGS_FILE_NAME)).unwrap();

        // Corrupt PEM must reject with InvalidSettings + detail and preserve settings + pool + ca-bundle.pem.
        let corrupt_err: HostCommandError = commit_desktop_settings_patch(
            &store,
            &secrets,
            DesktopSettingsPatch {
                outbound_proxy: Some(OutboundProxySettingsPatch {
                    mode: OutboundProxyMode::System,
                    custom_url: None,
                    no_proxy: None,
                    username: None,
                    password: None,
                    custom_ca_cert_path: Some(Some(
                        corrupt_pem_path.to_string_lossy().into_owned(),
                    )),
                }),
                ..DesktopSettingsPatch::default()
            },
        )
        .err()
        .expect("corrupt PEM must fail")
        .into();
        assert_eq!(
            corrupt_err.envelope().code,
            CommandFailureCode::InvalidSettings
        );
        assert!(corrupt_err.envelope().detail.is_some());
        assert_eq!(
            fs::read(dir.path().join(SETTINGS_FILE_NAME)).unwrap(),
            saved_settings_bytes
        );
        assert_eq!(
            store
                .current()
                .outbound_proxy
                .custom_ca_cert_path
                .as_deref(),
            Some(valid_pem_str.as_str())
        );
        assert!(merged_bundle.is_file());

        // Clearing customCaCertPath persists None and removes cache/ca-bundle.pem.
        let cleared = commit_desktop_settings_patch(
            &store,
            &secrets,
            DesktopSettingsPatch {
                outbound_proxy: Some(OutboundProxySettingsPatch {
                    mode: OutboundProxyMode::System,
                    custom_url: None,
                    no_proxy: None,
                    username: None,
                    password: None,
                    custom_ca_cert_path: Some(None),
                }),
                ..DesktopSettingsPatch::default()
            },
        )
        .expect("clearing custom CA must succeed");
        assert!(cleared.updated.outbound_proxy.custom_ca_cert_path.is_none());
        assert!(!merged_bundle.exists());
    }

    /// Verifies `commit_desktop_settings_patch` rejects unknown `defaultProviderInstanceId` and
    /// `providerDefaults` targets under the host transaction lock and reports catalog invalidation scope.
    #[test]
    fn commit_settings_patch_validates_provider_targets_and_reports_invalidation() {
        use std::fs;

        use pamu_agent_runtime::CommandFailureCode;

        use crate::host_store::{
            secrets::InstanceSecretStore,
            settings::{SETTINGS_FILE_NAME, SettingsStore},
            settings_patch::commit_desktop_settings_patch,
        };

        let dir = tempfile::tempdir().unwrap();
        let store = SettingsStore::load(dir.path()).unwrap();
        let secrets = InstanceSecretStore::new(dir.path(), "win.buktal.pamu.test");
        store.update(|_| {}).unwrap();
        let settings_path = dir.path().join(SETTINGS_FILE_NAME);
        let original_bytes = fs::read(&settings_path).unwrap();

        let unknown_default: HostCommandError = commit_desktop_settings_patch(
            &store,
            &secrets,
            DesktopSettingsPatch {
                default_provider_instance_id: Some("does-not-exist".into()),
                ..DesktopSettingsPatch::default()
            },
        )
        .err()
        .expect("unknown default provider instance must be rejected")
        .into();
        assert_eq!(
            unknown_default.envelope().code,
            CommandFailureCode::ProviderInstanceNotFound
        );
        assert_eq!(fs::read(&settings_path).unwrap(), original_bytes);

        let unknown_defaults_patch: DesktopSettingsPatch = serde_json::from_str(
            r#"{"providerDefaults":{"instanceId":"missing-instance","lastModelId":"o3"}}"#,
        )
        .unwrap();
        let unknown_defaults: HostCommandError =
            commit_desktop_settings_patch(&store, &secrets, unknown_defaults_patch)
                .err()
                .expect("unknown providerDefaults target must be rejected")
                .into();
        assert_eq!(
            unknown_defaults.envelope().code,
            CommandFailureCode::ProviderInstanceNotFound
        );
        assert_eq!(fs::read(&settings_path).unwrap(), original_bytes);

        let ok_commit = commit_desktop_settings_patch(
            &store,
            &secrets,
            DesktopSettingsPatch {
                default_provider_instance_id: Some("codex".into()),
                ..DesktopSettingsPatch::default()
            },
        )
        .unwrap();
        assert_eq!(
            ok_commit.updated.default_provider_instance_id.as_deref(),
            Some("codex")
        );
        assert_eq!(
            ok_commit.effects,
            crate::host_store::transaction::HostConfigEffects::default()
                .invalidate_instance("codex")
        );
    }
}

mod dialogs_tests {
    use std::path::PathBuf;

    use tauri_plugin_dialog::FilePath;

    use super::super::dialogs::*;

    /// Verifies local filesystem selections convert to strings while non-path URLs are ignored.
    #[test]
    fn converts_local_file_paths_and_ignores_url_selections() {
        let local = FilePath::Path(PathBuf::from("pamu-demo.exe"));
        assert_eq!(file_path_to_string(local), Some("pamu-demo.exe".into()));

        let url = FilePath::Url(tauri::Url::parse("https://example.com/file.txt").unwrap());
        assert_eq!(file_path_to_string(url), None);
    }
}

mod terminal_tests {
    use std::time::Duration;

    use pamu_agent_runtime::{
        CommandFailureCode, TerminalManager, TerminalPolicy, WorkspaceRoots,
        terminal::{CreateTerminalInput, TerminalStreamEvent},
    };
    use tokio::sync::mpsc;
    use tokio_util::sync::CancellationToken;
    use uuid::Uuid;

    use super::super::terminal::*;
    use crate::lifecycle::{
        exit::ExitCoordinator,
        subscriptions::{TerminalSubscriptionMeta, TerminalSubscriptions, ThreadSubscriptions},
    };

    /// Returns a fast deterministic local shell for terminal IPC unit tests.
    fn test_shell() -> String {
        if cfg!(windows) {
            "cmd.exe".to_string()
        } else {
            "/bin/sh".to_string()
        }
    }

    /// Returns the native line ending for sending commands to the test shell.
    fn nl() -> &'static str {
        if cfg!(windows) { "\r\n" } else { "\n" }
    }

    /// Verifies `TerminalSubscriptions` rejects duplicate IDs and cancels all active streams on shutdown.
    #[test]
    fn terminal_subscriptions_rejects_duplicates_and_cancels_all() {
        let exit = ExitCoordinator::default();
        let registry = TerminalSubscriptions::for_terminals();
        let sub_a = Uuid::new_v4();
        let sub_b = Uuid::new_v4();
        let term_id = Uuid::new_v4();
        let hub_a = Uuid::new_v4();
        let hub_b = Uuid::new_v4();

        let mut cancel_a_rx = registry
            .try_register(
                &exit,
                sub_a,
                TerminalSubscriptionMeta {
                    terminal_id: term_id,
                    hub_subscription_id: hub_a,
                },
                || Ok(()),
            )
            .unwrap();
        let mut cancel_b_rx = registry
            .try_register(
                &exit,
                sub_b,
                TerminalSubscriptionMeta {
                    terminal_id: term_id,
                    hub_subscription_id: hub_b,
                },
                || Ok(()),
            )
            .unwrap();

        // Duplicate client subscription ID must fail with a numbered `HostCommandError`.
        let dup_err = registry
            .try_register(
                &exit,
                sub_a,
                TerminalSubscriptionMeta {
                    terminal_id: term_id,
                    hub_subscription_id: Uuid::new_v4(),
                },
                || Ok(()),
            )
            .expect_err("duplicate subscription ID must fail");
        assert_eq!(
            dup_err.envelope().code,
            CommandFailureCode::SubscriptionConflict
        );
        assert!(!dup_err.envelope().error_id.is_empty());

        // Shutdown cancels every remaining terminal stream subscription.
        registry.cancel_all();
        assert!(cancel_a_rx.try_recv().is_ok());
        assert!(cancel_b_rx.try_recv().is_ok());
    }

    /// Verifies both thread and terminal registries enforce the 128 cap while still surfacing
    /// `SubscriptionConflict` for duplicate IDs registered at capacity.
    #[test]
    fn subscription_registries_enforce_128_cap_and_prioritize_duplicate_conflict() {
        let exit = ExitCoordinator::default();
        let terminal_registry = TerminalSubscriptions::for_terminals();
        let ipc_registry = ThreadSubscriptions::for_threads();
        let term_id = Uuid::new_v4();
        let mut first_id = None;

        for idx in 0..128 {
            let id = Uuid::new_v4();
            if idx == 0 {
                first_id = Some(id);
            }
            let _t_rx = terminal_registry
                .try_register(
                    &exit,
                    id,
                    TerminalSubscriptionMeta {
                        terminal_id: term_id,
                        hub_subscription_id: Uuid::new_v4(),
                    },
                    || Ok(()),
                )
                .expect("terminal registration within 128 cap must succeed");
            let _i_rx = ipc_registry
                .try_register(&exit, id, (), || Ok(()))
                .expect("ipc registration within 128 cap must succeed");
        }

        let dup_id = first_id.unwrap();
        assert_eq!(
            terminal_registry
                .try_register(
                    &exit,
                    dup_id,
                    TerminalSubscriptionMeta {
                        terminal_id: term_id,
                        hub_subscription_id: Uuid::new_v4(),
                    },
                    || Ok(()),
                )
                .unwrap_err()
                .envelope()
                .code,
            CommandFailureCode::SubscriptionConflict
        );
        assert_eq!(
            ipc_registry
                .try_register(&exit, dup_id, (), || Ok(()))
                .unwrap_err()
                .envelope()
                .code,
            CommandFailureCode::SubscriptionConflict
        );

        assert_eq!(
            terminal_registry
                .try_register(
                    &exit,
                    Uuid::new_v4(),
                    TerminalSubscriptionMeta {
                        terminal_id: term_id,
                        hub_subscription_id: Uuid::new_v4(),
                    },
                    || Ok(()),
                )
                .unwrap_err()
                .envelope()
                .code,
            CommandFailureCode::HostCommandFailed
        );
        assert_eq!(
            ipc_registry
                .try_register(&exit, Uuid::new_v4(), (), || Ok(()))
                .unwrap_err()
                .envelope()
                .code,
            CommandFailureCode::HostCommandFailed
        );

        terminal_registry.cancel_all();
        ipc_registry.cancel_all();
    }

    /// Verifies explicit client detach resolves and detaches the real `SubscriberHub` subscription ID.
    #[tokio::test]
    async fn detach_uses_mapped_hub_subscription_id_rather_than_client_id() {
        let ws_dir = tempfile::tempdir().unwrap();
        let workspace_id = Uuid::new_v4();
        let terminals = TerminalManager::new(
            TerminalPolicy::default(),
            WorkspaceRoots::in_memory([(workspace_id, ws_dir.path().to_path_buf())]),
        );
        let session = terminals
            .create(
                CreateTerminalInput {
                    workspace_id,
                    worktree_path: None,
                    cwd: None,
                    shell: Some(test_shell()),
                    label: None,
                    cols: Some(80),
                    rows: Some(24),
                },
                None,
            )
            .await
            .unwrap();

        let mut subscription = terminals.attach(session.terminal_id).unwrap();
        let hub_subscription_id = subscription.subscription_id;
        let client_subscription_id = Uuid::new_v4();
        assert_ne!(client_subscription_id, hub_subscription_id);

        let exit = ExitCoordinator::default();
        let subscriptions = TerminalSubscriptions::for_terminals();
        let mut cancel_rx = subscriptions
            .try_register(
                &exit,
                client_subscription_id,
                TerminalSubscriptionMeta {
                    terminal_id: session.terminal_id,
                    hub_subscription_id,
                },
                || Ok(()),
            )
            .unwrap();

        detach_registered_terminal(&terminals, &subscriptions, client_subscription_id).unwrap();

        // Cancellation fires AND the underlying `SubscriberHub` queue is removed immediately.
        assert!(cancel_rx.try_recv().is_ok());
        let next = tokio::time::timeout(Duration::from_secs(2), subscription.recv())
            .await
            .expect("detached subscription must terminate immediately");
        assert!(next.is_none());

        terminals.shutdown_all().await;
    }

    /// Verifies `forward_terminal_stream` streams live output directly and stops cleanly on cancellation.
    #[tokio::test]
    async fn forward_terminal_stream_delivers_live_output_and_stops_on_cancel() {
        let ws_dir = tempfile::tempdir().unwrap();
        let workspace_id = Uuid::new_v4();
        let terminals = TerminalManager::new(
            TerminalPolicy::default(),
            WorkspaceRoots::in_memory([(workspace_id, ws_dir.path().to_path_buf())]),
        );
        let session = terminals
            .create(
                CreateTerminalInput {
                    workspace_id,
                    worktree_path: None,
                    cwd: None,
                    shell: Some(test_shell()),
                    label: None,
                    cols: Some(120),
                    rows: Some(30),
                },
                None,
            )
            .await
            .unwrap();

        let subscription = terminals.attach(session.terminal_id).unwrap();
        let (cancel_tx, cancel_rx) = tokio::sync::oneshot::channel();
        let (frame_tx, mut frame_rx) = mpsc::unbounded_channel();

        let forward_task = tokio::spawn(forward_terminal_stream(
            subscription,
            cancel_rx,
            CancellationToken::new(),
            move |frame| frame_tx.send(frame).map_err(|_| ()),
        ));

        terminals
            .write(
                session.terminal_id,
                format!("echo DIRECT_STREAM_OK{}", nl()),
            )
            .await
            .unwrap();

        let mut saw_marker = false;
        let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
        while tokio::time::Instant::now() < deadline {
            let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
            match tokio::time::timeout(remaining, frame_rx.recv()).await {
                Ok(Some(TerminalStreamEvent::Output { data, .. })) => {
                    if data.contains("DIRECT_STREAM_OK") {
                        saw_marker = true;
                        break;
                    }
                }
                Ok(Some(_)) => {}
                Ok(None) | Err(_) => break,
            }
        }
        assert!(
            saw_marker,
            "forward_terminal_stream must deliver live Output frames without credit acks"
        );

        let _ = cancel_tx.send(());
        tokio::time::timeout(Duration::from_secs(2), forward_task)
            .await
            .expect("cancelled forward_terminal_stream must exit promptly")
            .unwrap();
        terminals.shutdown_all().await;
    }
}

#[expect(
    clippy::disallowed_methods,
    reason = "test fixtures and platform command wrappers invoke std::process::Command directly"
)]
mod ipc_glue_and_state_injection_tests {
    use std::{fs, future::Future, path::Path, sync::Arc};

    use pamu_agent_runtime::{
        CommandFailureCode, ExecutionRoot,
        attachments::StageAttachmentInput,
        export::{ThreadExportFormat, ThreadExportResult},
        model::{CreateThread, ReconciledTurn},
        pull_requests::ThreadPullRequestLink,
        worktrees::WorktreeStartRefsResult,
    };
    use pamu_provider_api::{
        ProviderAdapter, ProviderAuthStatus, ProviderCapabilities, ProviderDescription,
        ProviderError, ProviderFuture, ProviderLaunchSpec, ProviderSession, ProviderStatus,
        ResolvedProviderLaunch, SessionContext, TurnAttachmentSource,
    };
    use tauri::State;
    use uuid::Uuid;

    use super::super::{
        HostCommandError, HostResult, MainWindow,
        dialogs::shell_pick_provider_executable,
        lifecycle::{
            shell_cancel_exit, shell_confirm_exit, shell_request_exit, shell_startup_recovery,
        },
        providers::instances::shell_set_default_provider_instance,
        pull_requests::agent_pr_list_thread_links,
        runtime::{attachments::agent_get_attachment_preview, threads::agent_export_thread},
        shell::{
            settings_ops::{resolve_openable_log_dir, shell_open_log_dir},
            system_ops::{
                allowlisted_provider_docs_url, shell_open_provider_docs,
                shell_request_unfocused_attention, shell_reveal_workspace_path,
            },
            window_attention::{
                UNREAD_OVERLAY_ICON_SIZE, format_main_window_title, render_unread_dot_rgba,
                shell_set_unread_badge, shell_set_window_title,
            },
        },
        worktrees::agent_list_worktree_start_refs,
    };
    use crate::{
        host_store::settings::{DesktopSettings, SettingsStore},
        lifecycle::{exit::ExitCoordinator, local_logs::LocalLogs},
        providers::instances::set_default_instance,
    };

    /// Minimal stub adapter for host IPC glue tests that optionally hangs on `connect` to test crash recovery.
    struct StubAdapter {
        hang_connect: bool,
    }

    impl StubAdapter {
        /// Builds a non-spawning stub adapter that immediately returns a connect error.
        const fn failing() -> Self {
            Self {
                hang_connect: false,
            }
        }

        /// Builds a stub adapter whose `connect` stays pending so an in-flight turn survives until reopen.
        const fn hanging() -> Self {
            Self { hang_connect: true }
        }
    }

    impl ProviderAdapter for StubAdapter {
        /// Returns static stub provider metadata matching the `claude` driver ID.
        fn description(&self) -> ProviderDescription {
            ProviderDescription {
                id: "claude",
                name: "Claude Stub",
                supports_server_url: false,
                capabilities: ProviderCapabilities::default(),
            }
        }

        /// Reports the stub provider as immediately available with unknown auth status.
        fn probe(&self, _settings: ResolvedProviderLaunch) -> ProviderFuture<ProviderStatus> {
            Box::pin(async {
                ProviderStatus::available(
                    "1.0.0",
                    None,
                    ProviderAuthStatus::Unknown { detail: None },
                )
            })
        }

        /// Either stays pending (for cold-start recovery tests) or rejects spawning immediately.
        fn connect(
            &self,
            _context: SessionContext,
        ) -> ProviderFuture<Result<ProviderSession, ProviderError>> {
            if self.hang_connect {
                Box::pin(std::future::pending())
            } else {
                Box::pin(async {
                    Err(ProviderError::ConnectionFailed(
                        "stub adapter does not spawn".into(),
                    ))
                })
            }
        }
    }

    /// Compiles exact handler signatures for the 14 host IPC commands covering exit lifecycle,
    /// startup recovery, external path/docs/dialog actions, thread export, attachment preview,
    /// PR thread links, and managed worktree start refs.
    #[test]
    fn ipc_glue_command_signatures_match_expected_extractors_and_contracts() {
        use crate::host::DesktopHost;

        fn check_sync<Args, F: Fn(MainWindow) -> HostResult<Args>>(_f: F) {}
        fn check_sync_state_1<
            'a,
            S: Send + Sync + 'static,
            A,
            R,
            F: Fn(MainWindow, State<'a, S>, A) -> HostResult<R>,
        >(
            _f: F,
        ) {
        }
        fn check_sync_1<A, R, F: Fn(MainWindow, A) -> HostResult<R>>(_f: F) {}
        fn check_sync_5<A, B, C, D, E, R, F: Fn(MainWindow, A, B, C, D, E) -> HostResult<R>>(
            _f: F,
        ) {
        }
        fn check_async_0<R, Fut: Future<Output = HostResult<R>>, F: Fn(MainWindow) -> Fut>(_f: F) {}
        fn check_async_1<A, R, Fut: Future<Output = HostResult<R>>, F: Fn(MainWindow, A) -> Fut>(
            _f: F,
        ) {
        }
        fn check_async_state_0<
            'a,
            S: Send + Sync + 'static,
            R,
            Fut: Future<Output = HostResult<R>>,
            F: Fn(MainWindow, State<'a, S>) -> Fut,
        >(
            _f: F,
        ) {
        }
        fn check_async_state_1<
            'a,
            S: Send + Sync + 'static,
            A,
            R,
            Fut: Future<Output = HostResult<R>>,
            F: Fn(MainWindow, State<'a, S>, A) -> Fut,
        >(
            _f: F,
        ) {
        }
        fn check_async_state_2<
            'a,
            S: Send + Sync + 'static,
            A,
            B,
            R,
            Fut: Future<Output = HostResult<R>>,
            F: Fn(MainWindow, State<'a, S>, A, B) -> Fut,
        >(
            _f: F,
        ) {
        }

        check_sync::<(), _>(shell_request_exit);
        check_sync_state_1::<DesktopHost, u64, (), _>(shell_cancel_exit);
        check_sync_state_1::<DesktopHost, u64, (), _>(shell_confirm_exit);
        check_async_state_0::<
            DesktopHost,
            pamu_agent_runtime::host_contracts::StartupRecoveryState,
            _,
            _,
        >(shell_startup_recovery);
        check_async_state_0::<DesktopHost, (), _, _>(shell_open_log_dir);
        check_async_1::<String, (), _, _>(shell_open_provider_docs);
        check_async_state_1::<DesktopHost, Option<String>, DesktopSettings, _, _>(
            shell_set_default_provider_instance,
        );
        check_sync_5::<bool, Option<String>, Option<String>, Option<Uuid>, Option<Uuid>, bool, _>(
            shell_request_unfocused_attention,
        );
        check_sync_1::<u32, (), _>(shell_set_unread_badge);
        check_sync_1::<Option<String>, (), _>(shell_set_window_title);
        check_async_0::<Option<String>, _, _>(shell_pick_provider_executable);
        check_async_state_2::<DesktopHost, Uuid, String, (), _, _>(|main, host, ws, rel| {
            shell_reveal_workspace_path(main, host, ws, rel, None)
        });
        check_async_state_2::<DesktopHost, Uuid, ThreadExportFormat, ThreadExportResult, _, _>(
            agent_export_thread,
        );
        check_async_state_2::<DesktopHost, Option<Uuid>, String, Option<String>, _, _>(
            agent_get_attachment_preview,
        );
        check_async_state_1::<DesktopHost, Uuid, Vec<ThreadPullRequestLink>, _, _>(
            agent_pr_list_thread_links,
        );
        check_async_state_1::<DesktopHost, Uuid, WorktreeStartRefsResult, _, _>(
            agent_list_worktree_start_refs,
        );
    }

    /// Verifies `shell_set_default_provider_instance` glue persists valid IDs, trims whitespace,
    /// clears on empty/`None`, and rejects unknown IDs with `ProviderInstanceNotFound`.
    #[test]
    fn set_default_provider_instance_persists_clears_and_rejects_unknown_ids() {
        let dir = tempfile::tempdir().unwrap();
        let settings = SettingsStore::load(dir.path()).unwrap();

        let (updated, _) = set_default_instance(&settings, Some("  codex  ".into())).unwrap();
        assert_eq!(
            updated.default_provider_instance_id.as_deref(),
            Some("codex")
        );

        let (cleared_blank, _) = set_default_instance(&settings, Some("   ".into())).unwrap();
        assert_eq!(cleared_blank.default_provider_instance_id, None);

        let (updated_agy, _) = set_default_instance(&settings, Some("antigravity".into())).unwrap();
        assert_eq!(
            updated_agy.default_provider_instance_id.as_deref(),
            Some("antigravity")
        );

        let (cleared_none, _) = set_default_instance(&settings, None).unwrap();
        assert_eq!(cleared_none.default_provider_instance_id, None);

        let err = set_default_instance(&settings, Some("nonexistent-instance".into())).unwrap_err();
        assert_eq!(err.code, CommandFailureCode::ProviderInstanceNotFound);
    }

    /// Verifies `shell_open_provider_docs`, `LocalLogs` availability, and `ExitCoordinator` prompt transitions.
    #[test]
    fn provider_docs_all_builtins_log_dir_state_and_exit_prompt_transitions() {
        for builtin in ["claude", "codex", "antigravity", "opencode", "pi"] {
            let url = allowlisted_provider_docs_url(builtin)
                .unwrap_or_else(|| panic!("expected docs URL for built-in {builtin}"));
            assert!(url.starts_with("https://"), "non-HTTPS docs URL: {url}");
        }
        assert_eq!(allowlisted_provider_docs_url("acp"), None);

        // `resolve_openable_log_dir` returns the active log path or `HostOpenFailed` when degraded.
        let log_temp = tempfile::tempdir().unwrap();
        let active_logs = LocalLogs {
            run_id: Uuid::new_v4(),
            directory: Some(log_temp.path().to_path_buf()),
            log_failure_id: None,
        };
        assert_eq!(
            resolve_openable_log_dir(&active_logs).unwrap(),
            log_temp.path()
        );
        let degraded_logs = LocalLogs {
            run_id: Uuid::new_v4(),
            directory: None,
            log_failure_id: Some(Uuid::new_v4()),
        };
        assert_eq!(
            resolve_openable_log_dir(&degraded_logs)
                .unwrap_err()
                .envelope()
                .code,
            CommandFailureCode::HostOpenFailed
        );

        // Exit prompt -> cancel -> re-prompt -> try_confirm_prompt matches `shell_{request,cancel,confirm}_exit`.
        let coordinator = ExitCoordinator::default();
        let first_id = coordinator.begin_prompt().expect("first prompt");
        assert!(coordinator.begin_prompt().is_none());
        assert!(coordinator.cancel_prompt_for(first_id));
        let second_id = coordinator.begin_prompt().expect("second prompt");
        assert_eq!(second_id, first_id + 1);
        assert!(!coordinator.try_confirm_prompt(first_id));
        assert!(coordinator.try_confirm_prompt(second_id));
        assert!(coordinator.is_shutting_down());
    }

    /// Initializes a minimal temporary Git repository with one commit for worktree start-ref tests.
    fn init_temp_git_repo(repo: &Path) {
        fs::create_dir_all(repo).unwrap();
        let run_git = |args: &[&str]| {
            let status = std::process::Command::new("git")
                .current_dir(repo)
                .args(args)
                .env("GIT_AUTHOR_NAME", "Pamu Test")
                .env("GIT_AUTHOR_EMAIL", "test@pamu.local")
                .env("GIT_COMMITTER_NAME", "Pamu Test")
                .env("GIT_COMMITTER_EMAIL", "test@pamu.local")
                .status()
                .expect("git executable required");
            assert!(status.success(), "git {:?} failed", args);
        };
        run_git(&["init", "-b", "main"]);
        fs::write(repo.join("README.md"), "# Pamu\n").unwrap();
        run_git(&["add", "README.md"]);
        run_git(&["commit", "-m", "init"]);
    }

    /// Verifies runtime/service glue backing `shell_startup_recovery`, `agent_export_thread`,
    /// `agent_get_attachment_preview`, `shell_reveal_workspace_path`, `pr_list_thread_links`,
    /// and `agent_list_worktree_start_refs` including structured `HostCommandError` conversions.
    #[tokio::test]
    async fn runtime_service_glue_covers_recovery_export_preview_reveal_pr_and_worktree_refs() {
        let dir = tempfile::tempdir().unwrap();
        let repo = dir.path().join("repo");
        init_temp_git_repo(&repo);
        let non_git = dir.path().join("plain-folder");
        fs::create_dir_all(&non_git).unwrap();
        fs::write(non_git.join("notes.txt"), "hello").unwrap();

        let db_path = dir.path().join("agent.sqlite3");

        // 1. `shell_startup_recovery`: cold-start reopen after an unclean exit reconciles unfinished turns.
        let (crashed_thread_id, crashed_turn_id) = {
            let crash_services = pamu_agent_runtime::RuntimeBuilder::new(
                &db_path,
                [Arc::new(StubAdapter::hanging()) as Arc<dyn ProviderAdapter>],
            )
            .build_services()
            .unwrap();
            assert!(crash_services.runtime.reconciled_turns().is_empty());
            let crashed_thread = crash_services
                .runtime
                .create_thread(CreateThread {
                    workspace: repo.clone(),
                    worktree_path: None,
                    worktree_branch: None,
                    worktree_strategy: None,
                    provider: ProviderLaunchSpec::new("claude"),
                    instance_id: None,
                    permission_mode: None,
                    model_id: None,
                    reasoning_effort: None,
                    side_chat_parent_thread_id: None,
                })
                .await
                .unwrap();
            let turn_id = Uuid::new_v4();
            crash_services
                .runtime
                .send(crashed_thread.id, turn_id, "unfinished before crash".into())
                .await
                .unwrap();
            // Drop without calling `shutdown()` to simulate an unclean desktop host exit.
            (crashed_thread.id, turn_id)
        };

        let services = pamu_agent_runtime::RuntimeBuilder::new(
            &db_path,
            [Arc::new(StubAdapter::failing()) as Arc<dyn ProviderAdapter>],
        )
        .build_services()
        .unwrap();
        assert_eq!(
            services.runtime.reconciled_turns(),
            vec![ReconciledTurn {
                thread_id: crashed_thread_id,
                turn_id: crashed_turn_id,
                previous_status: pamu_provider_api::TurnStatus::Starting,
                has_native_session: false,
            }]
        );

        let ws_git = services
            .runtime
            .register_workspace(repo.clone())
            .await
            .unwrap();
        let ws_plain = services
            .runtime
            .register_workspace(non_git.clone())
            .await
            .unwrap();

        let thread = services
            .runtime
            .create_thread(CreateThread {
                workspace: repo.clone(),
                worktree_path: None,
                worktree_branch: None,
                worktree_strategy: None,
                provider: ProviderLaunchSpec::new("claude"),
                instance_id: None,
                permission_mode: None,
                model_id: None,
                reasoning_effort: None,
                side_chat_parent_thread_id: None,
            })
            .await
            .unwrap();

        // 2. `agent_export_thread`: Markdown & JSON exports succeed; unknown thread maps to ThreadNotFound.
        let md = services
            .runtime
            .export_thread_content(thread.id, ThreadExportFormat::Markdown)
            .await
            .unwrap();
        assert!(md.suggested_file_name.ends_with(".md"));
        let json = services
            .runtime
            .export_thread_content(thread.id, ThreadExportFormat::Json)
            .await
            .unwrap();
        assert!(json.suggested_file_name.ends_with(".json"));
        let missing_export = services
            .runtime
            .export_thread_content(Uuid::new_v4(), ThreadExportFormat::Markdown)
            .await
            .unwrap_err();
        assert_eq!(
            HostCommandError::from(missing_export).envelope().code,
            CommandFailureCode::ThreadNotFound
        );

        // 3. `agent_get_attachment_preview`: staged 1x1 PNG returns base64 data URL; missing returns None.
        const TINY_PNG_B64: &str = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=";
        let staged = services
            .attachments
            .stage(
                thread.id.to_string(),
                None,
                StageAttachmentInput::InlineBytes {
                    file_name: "pixel.png".into(),
                    mime_type: Some("image/png".into()),
                    data_base64: TINY_PNG_B64.into(),
                    source: TurnAttachmentSource::Paste,
                },
            )
            .await
            .unwrap();
        let preview = services
            .attachments
            .read_preview(None, &staged.id)
            .await
            .unwrap();
        assert!(
            preview
                .as_deref()
                .is_some_and(|url| url.starts_with("data:image/png;base64,"))
        );
        assert_eq!(
            services
                .attachments
                .read_preview(None, "nonexistent-attachment")
                .await
                .unwrap(),
            None
        );

        // 4. `shell_reveal_workspace_path`: valid file resolves; path traversal maps to InvalidWorkspacePath.
        let resolved = services
            .workspace_files
            .resolve_entry_path(ExecutionRoot::new(ws_plain.id, None), "notes.txt".into())
            .await
            .unwrap();
        assert!(resolved.ends_with("notes.txt"));
        let escape_err = services
            .workspace_files
            .resolve_entry_path(
                ExecutionRoot::new(ws_plain.id, None),
                "../repo/README.md".into(),
            )
            .await
            .unwrap_err();
        assert_eq!(
            HostCommandError::from(escape_err).envelope().code,
            CommandFailureCode::InvalidWorkspacePath
        );

        // 5. `pr_list_thread_links`: empty on fresh thread, ThreadNotFound on unknown thread.
        assert!(
            services
                .pull_requests
                .list_thread_pull_requests(thread.id)
                .await
                .unwrap()
                .is_empty()
        );
        let pr_missing = services
            .pull_requests
            .list_thread_pull_requests(Uuid::new_v4())
            .await
            .unwrap_err();
        assert_eq!(
            HostCommandError::from(pr_missing).envelope().code,
            CommandFailureCode::ThreadNotFound
        );

        // 6. `agent_list_worktree_start_refs`: lists `main` on Git repo and reports non-Git honestly.
        let refs = services.worktrees.list_start_refs(ws_git.id).await.unwrap();
        assert!(refs.is_git_repo);
        assert!(refs.local_branches.iter().any(|branch| branch == "main"));
        assert_eq!(
            refs.head.as_ref().and_then(|h| h.branch.as_deref()),
            Some("main")
        );
        let plain_refs = services
            .worktrees
            .list_start_refs(ws_plain.id)
            .await
            .unwrap();
        assert!(!plain_refs.is_git_repo);

        services.runtime.shutdown().await;
    }

    /// Verifies `compute_database_bytes` sums `agent.sqlite3` plus optional WAL/SHM sidecars in O(1).
    #[test]
    fn compute_database_bytes_sums_main_db_and_sidecars_only() {
        let temp = tempfile::tempdir().expect("create temp dir");
        assert_eq!(
            super::super::host::data_recovery::compute_database_bytes(temp.path()),
            0
        );
        std::fs::write(temp.path().join("agent.sqlite3"), vec![0u8; 1024]).unwrap();
        std::fs::write(temp.path().join("agent.sqlite3-wal"), vec![0u8; 256]).unwrap();
        std::fs::write(temp.path().join("agent.sqlite3-shm"), vec![0u8; 64]).unwrap();
        std::fs::write(temp.path().join("unrelated.bin"), vec![0u8; 4096]).unwrap();
        assert_eq!(
            super::super::host::data_recovery::compute_database_bytes(temp.path()),
            1024 + 256 + 64
        );
    }

    /// Verifies `format_main_window_title` sanitizes control characters, bounds length, and falls back to `Pamu`.
    #[test]
    fn format_main_window_title_sanitizes_bounds_and_falls_back() {
        assert_eq!(format_main_window_title(None), "Pamu");
        assert_eq!(format_main_window_title(Some("")), "Pamu");
        assert_eq!(
            format_main_window_title(Some("   \r\n\t\u{0007}  ")),
            "Pamu"
        );
        assert_eq!(
            format_main_window_title(Some("Fix auth flow")),
            "Fix auth flow — Pamu"
        );
        assert_eq!(
            format_main_window_title(Some("  Line 1\n\tLine 2\u{0000}  ")),
            "Line 1 Line 2 — Pamu"
        );
        assert_eq!(
            format_main_window_title(Some("中文工作区 · Thread")),
            "中文工作区 · Thread — Pamu"
        );

        let long_title = "a".repeat(150);
        let formatted = format_main_window_title(Some(&long_title));
        assert!(formatted.ends_with("… — Pamu"));
        let prefix = formatted.strip_suffix("… — Pamu").unwrap();
        assert_eq!(prefix.chars().count(), 120);
    }

    /// Verifies the 16x16 Windows taskbar unread overlay draws a symmetric, anti-aliased red dot on transparent pixels.
    #[test]
    fn render_unread_dot_rgba_draws_antialiased_symmetric_red_circle() {
        let rgba = render_unread_dot_rgba();
        let size = UNREAD_OVERLAY_ICON_SIZE as usize;
        assert_eq!(size, 16);
        assert_eq!(rgba.len(), size * size * 4);

        let pixel = |x: usize, y: usize| -> [u8; 4] {
            let offset = (y * size + x) * 4;
            [
                rgba[offset],
                rgba[offset + 1],
                rgba[offset + 2],
                rgba[offset + 3],
            ]
        };

        // All four corners are fully transparent.
        for (cx, cy) in [(0, 0), (15, 0), (0, 15), (15, 15)] {
            assert_eq!(
                pixel(cx, cy),
                [0, 0, 0, 0],
                "corner ({cx},{cy}) must be clear"
            );
        }

        // Center pixels are opaque status red (#E03131).
        for (cx, cy) in [(7, 7), (8, 7), (7, 8), (8, 8)] {
            assert_eq!(
                pixel(cx, cy),
                [0xE0, 0x31, 0x31, 255],
                "center ({cx},{cy}) must be opaque status red"
            );
        }

        // Must contain partial-alpha anti-aliased edge pixels, exact 4-way symmetry, and only status-red RGB on non-clear pixels.
        let mut opaque_count = 0usize;
        let mut antialiased_edge_count = 0usize;
        let mut transparent_count = 0usize;
        for y in 0..size {
            for x in 0..size {
                let p = pixel(x, y);
                assert_eq!(
                    p,
                    pixel(size - 1 - x, y),
                    "horizontal symmetry at ({x},{y})"
                );
                assert_eq!(p, pixel(x, size - 1 - y), "vertical symmetry at ({x},{y})");
                match p[3] {
                    0 => {
                        assert_eq!(p, [0, 0, 0, 0]);
                        transparent_count += 1;
                    }
                    255 => {
                        assert_eq!(&p[0..3], &[0xE0, 0x31, 0x31]);
                        opaque_count += 1;
                    }
                    _ => {
                        assert_eq!(&p[0..3], &[0xE0, 0x31, 0x31]);
                        antialiased_edge_count += 1;
                    }
                }
            }
        }
        assert!(
            opaque_count > 60,
            "expected solid interior dot pixels, got {opaque_count}"
        );
        assert!(
            antialiased_edge_count >= 16,
            "expected smooth anti-aliased edge pixels, got {antialiased_edge_count}"
        );
        assert!(
            transparent_count > 60,
            "expected transparent margin, got {transparent_count}"
        );
    }

    /// Verifies `write_validated_thread_export` rejects targets inside `<data_dir>` (including
    /// nested paths and directories), rejects symlink targets, and atomically writes valid paths.
    #[test]
    fn thread_export_rejects_data_dir_and_writes_atomically_outside() {
        use super::super::runtime::threads::{
            validate_thread_export_target, write_validated_thread_export,
        };

        let root = tempfile::tempdir().unwrap();
        let data_dir = root.path().join("pamu-data");
        let export_dir = root.path().join("exports");
        std::fs::create_dir_all(data_dir.join("logs")).unwrap();
        std::fs::create_dir_all(&export_dir).unwrap();

        // Reject direct file inside `<data_dir>`, nested path inside `<data_dir>`, and directory target.
        for forbidden in [
            data_dir.join("thread.md"),
            data_dir.join("logs").join("nested.json"),
            data_dir.join("..").join("pamu-data").join("sneaky.md"),
            export_dir.clone(),
        ] {
            let err = validate_thread_export_target(&forbidden, &data_dir)
                .expect_err("target inside data_dir or directory must be rejected");
            assert_eq!(err.envelope().code, CommandFailureCode::InvalidPath);
        }

        // Valid path outside `<data_dir>` writes atomically and preserves exact payload.
        let ok_path = export_dir.join("chat-export.md");
        write_validated_thread_export(&ok_path, &data_dir, b"# Hello\n\nExported thread.\n")
            .unwrap();
        assert_eq!(
            std::fs::read_to_string(&ok_path).unwrap(),
            "# Hello\n\nExported thread.\n"
        );
    }

    /// Verifies `WorktreeProbeCoordinator` cancels superseded probes strictly for the same
    /// `workspace_id`, leaves sibling workspaces untouched, respects host shutdown, and guards
    /// `finish_probe` against clearing a newer probe generation.
    #[test]
    fn worktree_probe_coordinator_cancels_only_superseded_workspace_probes() {
        use super::super::workspace::worktrees::WorktreeProbeCoordinator;
        use tokio_util::sync::CancellationToken;

        let coordinator = WorktreeProbeCoordinator::default();
        let shutdown = CancellationToken::new();
        let ws_a = Uuid::new_v4();
        let ws_b = Uuid::new_v4();

        let (gen_a1, tok_a1) = coordinator.begin_probe(ws_a, &shutdown);
        let (gen_b1, tok_b1) = coordinator.begin_probe(ws_b, &shutdown);
        assert!(!tok_a1.is_cancelled());
        assert!(!tok_b1.is_cancelled());

        // Starting a newer probe for `ws_a` immediately cancels `tok_a1` without touching `ws_b`.
        let (gen_a2, tok_a2) = coordinator.begin_probe(ws_a, &shutdown);
        assert!(tok_a1.is_cancelled());
        assert!(!tok_a2.is_cancelled());
        assert!(!tok_b1.is_cancelled());

        // Finishing stale `gen_a1` must not evict `gen_a2`.
        coordinator.finish_probe(ws_a, gen_a1);
        coordinator.cancel_workspace(ws_a);
        assert!(tok_a2.is_cancelled());
        assert!(!tok_b1.is_cancelled());

        // Host shutdown cancels all remaining child probe tokens.
        shutdown.cancel();
        assert!(tok_b1.is_cancelled());
        coordinator.finish_probe(ws_a, gen_a2);
        coordinator.finish_probe(ws_b, gen_b1);
    }

    /// Verifies `collect_startup_recovery` exposes `StartupVaultError` with `KeyringUnavailable`
    /// and clears it automatically once `host.startup.clear_vault_error()` runs.
    #[test]
    fn collect_startup_recovery_exposes_and_clears_vault_error() {
        use crate::{
            commands::host::lifecycle::collect_startup_recovery, host::DesktopHost,
            host_store::secrets::SecretStoreError,
        };

        let host = DesktopHost::default();
        assert!(collect_startup_recovery(&host).vault_error.is_none());

        let err_id = Uuid::new_v4();
        host.startup
            .record_vault_error(&SecretStoreError::KeyringUnavailable, err_id);
        let recovery = collect_startup_recovery(&host);
        let vault_err = recovery
            .vault_error
            .expect("vault error must be surfaced in StartupRecoveryState");
        assert_eq!(vault_err.code, CommandFailureCode::KeyringUnavailable);
        assert_eq!(vault_err.error_id, err_id.to_string());

        host.startup.clear_vault_error();
        assert!(collect_startup_recovery(&host).vault_error.is_none());
    }
}
