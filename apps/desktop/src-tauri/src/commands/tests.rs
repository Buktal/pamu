//! Unit tests for desktop host IPC commands (`entry`, `shell`, `dialogs`, and `terminal`).

mod entry_tests {
    use std::{
        io,
        sync::{Mutex, OnceLock},
    };

    use log::{Level, LevelFilter, Log, Metadata, Record};
    use pamu_agent_runtime::{
        CommandFailureCode, CommandFailureEnvelope, DiagnosticBundleError, GitError,
        RuntimeCoreError, RuntimeError, TerminalError,
        diagnostics::{LOG_TARGET, stage},
    };

    use uuid::Uuid;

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
            assert_eq!(error.code(), CommandFailureCode::MainWindowRequired);
            let wire = serde_json::to_value(&error).unwrap();
            assert_eq!(wire["code"], "main_window_required");
            assert_eq!(wire["errorId"], error.error_id().to_string());
            assert_eq!(wire["message"], MAIN_WINDOW_REQUIRED_MESSAGE);

            let decoded: CommandFailureEnvelope = serde_json::from_value(wire).unwrap();
            assert_eq!(decoded.code, CommandFailureCode::MainWindowRequired);
            assert_eq!(decoded.error_id, error.error_id().to_string());
            assert_eq!(decoded.message, MAIN_WINDOW_REQUIRED_MESSAGE);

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
        assert_eq!(wire["message"], TerminalError::NotFound.summary());
        assert!(!wire["message"].as_str().unwrap().contains("[PAMU_"));
        let logged_terminal = find_logged_failure(terminal_err.error_id()).expect("logged");
        assert_eq!(logged_terminal.stage.as_deref(), Some(stage::RUNTIME));
        assert_eq!(logged_terminal.summary, TerminalError::NotFound.summary());

        let busy = HostCommandError::from(RuntimeError::Git(GitError::WriteLeaseBusy));
        assert_eq!(busy.code(), CommandFailureCode::GitWriteLeaseBusy);
        assert_eq!(
            serde_json::to_value(&busy).unwrap()["code"],
            "git_write_lease_busy"
        );

        let secret_path = r"C:\Users\Alice\.ssh\id_rsa_sk-ant-api03-secretvalue1234567890";
        let io_err = HostCommandError::from(RuntimeError::from(io::Error::new(
            io::ErrorKind::PermissionDenied,
            secret_path,
        )));
        let io_wire = serde_json::to_value(&io_err).unwrap();
        assert_eq!(io_wire["code"], "io_error");
        assert_eq!(io_wire["errorId"], io_err.error_id().to_string());
        assert!(!io_wire["message"].as_str().unwrap().contains("Alice"));
        assert!(!io_wire["message"].as_str().unwrap().contains("sk-ant-"));
        let logged_io = find_logged_failure(io_err.error_id()).expect("io logged");
        assert!(!logged_io.summary.contains("Alice"));
        assert!(!logged_io.summary.contains("sk-ant-"));

        let missing_provider = HostCommandError::from(RuntimeError::Core(
            RuntimeCoreError::ProviderInstanceNotFound("secret-id-123".into()),
        ));
        let provider_wire = serde_json::to_value(&missing_provider).unwrap();
        assert_eq!(provider_wire["code"], "provider_instance_not_found");
        assert!(
            !provider_wire["message"]
                .as_str()
                .unwrap()
                .contains("secret-id-123")
        );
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

        let contextual = HostCommandError::host_with_message(
            CommandFailureCode::ProviderAuthFailed,
            stage::PROVIDER,
            "Provider 认证失败",
            "请求被拒绝：Authorization: Bearer sk-live-supersecret9876543210",
        );
        let ctx_wire = serde_json::to_value(&contextual).unwrap();
        assert_eq!(ctx_wire["code"], "provider_auth_failed");
        assert_eq!(ctx_wire["errorId"], contextual.error_id().to_string());
        assert!(
            !ctx_wire["message"]
                .as_str()
                .unwrap()
                .contains("sk-live-supersecret9876543210")
        );
        let logged_ctx = find_logged_failure(contextual.error_id()).expect("contextual logged");
        assert_eq!(logged_ctx.stage.as_deref(), Some(stage::PROVIDER));
        assert_eq!(logged_ctx.summary, "Provider 认证失败");
    }

    /// Verifies `host_with_message` scrubbing of realistic installer and Antigravity resolver
    /// messages proves no unredacted dynamic filesystem paths or credentials reach the envelope,
    /// while static log summaries and non-path identifiers stay readable.
    #[test]
    fn dynamic_host_messages_never_leak_raw_paths_or_credentials() {
        let _ = diagnostic_capture();

        // Provider probe failure carrying a spaced Windows executable path.
        let probe_err = HostCommandError::host_with_message(
            CommandFailureCode::HostCommandFailed,
            stage::PROVIDER,
            "探测 Provider 状态失败",
            format!(
                "探测状态失败：无法启动程序 \"{}\"（os error 2）",
                r"C:\Users\Alice\AppData\Local\Programs\Vendor App\claude.exe"
            ),
        );
        let probe_wire = serde_json::to_value(&probe_err).unwrap();
        let probe_message = probe_wire["message"].as_str().unwrap();
        assert!(probe_message.contains("探测状态失败"));
        assert!(!probe_message.contains("Alice"));
        assert!(!probe_message.contains("C:\\"));
        assert!(!probe_message.contains("claude.exe"));
        assert!(!probe_message.contains("Vendor App"));

        // Antigravity resolver / adapter message carrying a POSIX configured executable path.
        let posix_err = HostCommandError::host_with_message(
            CommandFailureCode::ProviderAuthFailed,
            stage::PROVIDER,
            "Antigravity 实例解析失败",
            "找不到可执行的 agy：/Users/alice/.local/bin/agy（权限不足）",
        );
        let posix_wire = serde_json::to_value(&posix_err).unwrap();
        let posix_message = posix_wire["message"].as_str().unwrap();
        assert!(posix_message.contains("[PATH]"));
        assert!(!posix_message.contains("alice"));
        assert!(!posix_message.contains(".local/bin"));

        // Auth rejection carrying both a bearer credential and a request URL that must stay readable.
        let auth_err = HostCommandError::host_with_message(
            CommandFailureCode::ProviderAuthFailed,
            stage::PROVIDER,
            "Provider 认证失败",
            "请求被拒绝：Authorization: Bearer sk-live-supersecret9876543210 at https://api.example.com/v1/chat",
        );
        let auth_wire = serde_json::to_value(&auth_err).unwrap();
        let auth_message = auth_wire["message"].as_str().unwrap();
        assert!(!auth_message.contains("sk-live-supersecret9876543210"));
        assert!(
            auth_message.contains("https://api.example.com/v1/chat"),
            "URL must stay readable: {auth_message}"
        );

        // Non-path instance identifiers stay readable in resolver failures.
        let resolver_err = HostCommandError::host_with_message(
            CommandFailureCode::ProviderInstanceNotFound,
            stage::PROVIDER,
            "Antigravity 实例解析失败",
            "找不到 Provider 实例：claude-work",
        );
        let resolver_wire = serde_json::to_value(&resolver_err).unwrap();
        assert_eq!(
            resolver_wire["message"].as_str().unwrap(),
            "找不到 Provider 实例：claude-work"
        );
    }
}

mod shell_tests {
    use pamu_agent_runtime::model::PermissionMode;

    use super::super::shell::*;
    use crate::host_store::settings::DesktopSettings;

    /// Verifies provider path patches strip quotes, persist non-empty paths, and clear paths on the instance.
    #[test]
    fn normalizes_and_clears_provider_path_patches() {
        let mut settings = DesktopSettings::default();
        apply_provider_path_patch(
            &mut settings,
            ProviderPathPatch {
                provider: " codex ".into(),
                executable_path: Some(r#"  "C:\Tools\codex.exe"  "#.into()),
            },
        );
        assert_eq!(
            settings
                .provider_instances
                .get("codex")
                .and_then(|instance| instance.config.binary_or_command_path()),
            Some(r"C:\Tools\codex.exe")
        );

        apply_provider_path_patch(
            &mut settings,
            ProviderPathPatch {
                provider: "codex".into(),
                executable_path: Some("   ".into()),
            },
        );
        assert_eq!(
            settings
                .provider_instances
                .get("codex")
                .and_then(|instance| instance.config.binary_or_command_path()),
            None
        );
    }

    /// Verifies saving model/effort defaults and resetting them to `null` (Default) persists `None` across JSON patches.
    #[test]
    fn saves_preserves_and_clears_provider_defaults_via_json_null() {
        let mut settings = DesktopSettings::default();

        // 1. Persist permission mode, model, and effort seed.
        let save_patch: DesktopSettingsPatch = serde_json::from_str(
            r#"{"providerDefaults":{"provider":"codex","lastPermissionMode":"auto_edit","lastModelId":"o3","lastReasoningEffort":"high"}}"#,
        )
        .unwrap();
        apply_provider_defaults_patch(&mut settings, save_patch.provider_defaults.unwrap());
        let saved = settings.provider_instances.get("codex").unwrap();
        assert_eq!(saved.last_permission_mode, Some(PermissionMode::AutoEdit));
        assert_eq!(saved.last_model_id.as_deref(), Some("o3"));
        assert_eq!(saved.last_reasoning_effort.as_deref(), Some("high"));

        // 2. Omitting model/effort fields preserves existing saved values.
        let partial_patch: DesktopSettingsPatch = serde_json::from_str(
            r#"{"providerDefaults":{"provider":"codex","lastPermissionMode":"ask"}}"#,
        )
        .unwrap();
        apply_provider_defaults_patch(&mut settings, partial_patch.provider_defaults.unwrap());
        let preserved = settings.provider_instances.get("codex").unwrap();
        assert_eq!(preserved.last_permission_mode, Some(PermissionMode::Ask));
        assert_eq!(preserved.last_model_id.as_deref(), Some("o3"));
        assert_eq!(preserved.last_reasoning_effort.as_deref(), Some("high"));

        // 3. Explicit JSON `null` clears model/effort back to `None` (Default) without requiring `clear*` flags.
        let reset_patch: DesktopSettingsPatch = serde_json::from_str(
            r#"{"providerDefaults":{"provider":"codex","lastPermissionMode":"ask","lastModelId":null,"lastReasoningEffort":null}}"#,
        )
        .unwrap();
        apply_provider_defaults_patch(&mut settings, reset_patch.provider_defaults.unwrap());
        let cleared = settings.provider_instances.get("codex").unwrap();
        assert_eq!(cleared.last_permission_mode, Some(PermissionMode::Ask));
        assert_eq!(cleared.last_model_id, None);
        assert_eq!(cleared.last_reasoning_effort, None);
    }

    /// Verifies editor-specific file/line CLI handoff arguments across VSCode, Zed, JetBrains, and generic editors.
    #[test]
    fn builds_external_editor_line_handoff_args() {
        let path = std::path::Path::new("/repo/src/main.rs");
        assert_eq!(
            build_external_editor_args("code", path, Some(42)),
            vec!["--goto", "/repo/src/main.rs:42"]
        );
        assert_eq!(
            build_external_editor_args(r"C:\Tools\Cursor.exe", path, Some(12)),
            vec!["--goto", "/repo/src/main.rs:12"]
        );
        assert_eq!(
            build_external_editor_args("zed", path, Some(7)),
            vec!["/repo/src/main.rs:7"]
        );
        assert_eq!(
            build_external_editor_args("rustrover", path, Some(9)),
            vec!["--line", "9", "/repo/src/main.rs"]
        );
        assert_eq!(
            build_external_editor_args("code", path, None),
            vec!["/repo/src/main.rs"]
        );
        assert_eq!(
            build_external_editor_args("notepad", path, Some(5)),
            vec!["/repo/src/main.rs"]
        );
        assert_eq!(
            build_external_editor_args(r"C:\Apps\Code - Insiders.exe", path, Some(88)),
            vec!["--goto", "/repo/src/main.rs:88"]
        );
        assert_eq!(
            build_external_editor_args(r"C:\Apps\VSCodium.exe", path, Some(15)),
            vec!["--goto", "/repo/src/main.rs:15"]
        );
        assert_eq!(
            build_external_editor_args(r"C:\JetBrains\idea64.exe", path, Some(19)),
            vec!["--line", "19", "/repo/src/main.rs"]
        );
        assert_eq!(
            build_external_editor_args(r"C:\JetBrains\rustrover64.exe", path, Some(21)),
            vec!["--line", "21", "/repo/src/main.rs"]
        );
        assert_eq!(
            build_external_editor_args("/Applications/Visual Studio Code.app", path, Some(33)),
            vec!["--goto", "/repo/src/main.rs:33"]
        );
        assert_eq!(
            build_external_editor_args("/Applications/Sublime Text.app", path, Some(44)),
            vec!["/repo/src/main.rs:44"]
        );
        assert_eq!(
            build_external_editor_args("/Applications/IntelliJ IDEA.app", path, Some(55)),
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

    /// Verifies user-global external editor opening strictly allowlists known rule files and skill roots.
    #[test]
    fn allowlists_only_known_user_global_rule_and_skill_paths() {
        let home = tempfile::tempdir().unwrap();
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
            resolve_allowlisted_user_extension_path(home.path(), "~/.claude/CLAUDE.md").is_ok()
        );
        assert!(
            resolve_allowlisted_user_extension_path(
                home.path(),
                "~/.claude/skills/refactor/SKILL.md"
            )
            .is_ok()
        );
        assert!(
            resolve_allowlisted_user_extension_path(
                home.path(),
                "~/.claude/skills/refactor/secret.sh"
            )
            .is_err()
        );
        assert!(resolve_allowlisted_user_extension_path(home.path(), "~/.ssh/id_rsa").is_err());
        assert!(
            resolve_allowlisted_user_extension_path(
                home.path(),
                "~/.claude/skills/../../.ssh/id_rsa"
            )
            .is_err()
        );
        assert!(resolve_allowlisted_user_extension_path(home.path(), "/etc/passwd").is_err());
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
        apply_desktop_settings_patch(&mut settings, set_patch).unwrap();
        assert_eq!(
            settings.terminal_shell.as_deref(),
            Some(r"C:\Tools\pwsh.exe")
        );

        // Omitting `terminalShell` preserves saved value.
        let omit_patch: DesktopSettingsPatch = serde_json::from_str(r#"{"theme":"dark"}"#).unwrap();
        apply_desktop_settings_patch(&mut settings, omit_patch).unwrap();
        assert_eq!(
            settings.terminal_shell.as_deref(),
            Some(r"C:\Tools\pwsh.exe")
        );

        // Explicit JSON `null` clears back to auto-detect (`None`).
        let clear_patch: DesktopSettingsPatch =
            serde_json::from_str(r#"{"terminalShell":null}"#).unwrap();
        apply_desktop_settings_patch(&mut settings, clear_patch).unwrap();
        assert_eq!(settings.terminal_shell, None);

        // Newline or NUL characters are rejected cleanly.
        let bad_patch: DesktopSettingsPatch =
            serde_json::from_str(r#"{"terminalShell":"pwsh\n--bad"}"#).unwrap();
        assert!(apply_desktop_settings_patch(&mut settings, bad_patch).is_err());
    }

    /// Verifies `autoCheckUpdates` JSON patch toggles cleanly and stays untouched when omitted.
    #[test]
    fn patches_auto_check_updates_flag() {
        let mut settings = DesktopSettings::default();
        assert!(settings.auto_check_updates);

        let disable_patch: DesktopSettingsPatch =
            serde_json::from_str(r#"{"autoCheckUpdates":false}"#).unwrap();
        apply_desktop_settings_patch(&mut settings, disable_patch).unwrap();
        assert!(!settings.auto_check_updates);

        let omit_patch: DesktopSettingsPatch = serde_json::from_str(r#"{"theme":"dark"}"#).unwrap();
        apply_desktop_settings_patch(&mut settings, omit_patch).unwrap();
        assert!(!settings.auto_check_updates);

        let enable_patch: DesktopSettingsPatch =
            serde_json::from_str(r#"{"autoCheckUpdates":true}"#).unwrap();
        apply_desktop_settings_patch(&mut settings, enable_patch).unwrap();
        assert!(settings.auto_check_updates);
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
    use tokio::sync::{mpsc, oneshot};
    use uuid::Uuid;

    use super::super::terminal::*;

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
        let registry = TerminalSubscriptions::default();
        let sub_a = Uuid::new_v4();
        let sub_b = Uuid::new_v4();
        let term_id = Uuid::new_v4();
        let hub_a = Uuid::new_v4();
        let hub_b = Uuid::new_v4();

        let (cancel_a_tx, mut cancel_a_rx) = oneshot::channel();
        let (cancel_b_tx, mut cancel_b_rx) = oneshot::channel();
        registry.insert(sub_a, cancel_a_tx, term_id, hub_a).unwrap();
        registry.insert(sub_b, cancel_b_tx, term_id, hub_b).unwrap();

        // Duplicate client subscription ID must fail with a numbered `HostCommandError`.
        let (dup_tx, _dup_rx) = oneshot::channel();
        let dup_err = registry
            .insert(sub_a, dup_tx, term_id, Uuid::new_v4())
            .expect_err("duplicate subscription ID must fail");
        assert_eq!(dup_err.code(), CommandFailureCode::SubscriptionConflict);
        assert!(!dup_err.envelope().error_id.is_empty());

        // Shutdown cancels every remaining terminal stream subscription.
        registry.cancel_all();
        assert!(cancel_a_rx.try_recv().is_ok());
        assert!(cancel_b_rx.try_recv().is_ok());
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

        let subscriptions = TerminalSubscriptions::default();
        let (cancel_tx, mut cancel_rx) = oneshot::channel();
        subscriptions
            .insert(
                client_subscription_id,
                cancel_tx,
                session.terminal_id,
                hub_subscription_id,
            )
            .unwrap();

        detach_registered_terminal(
            &terminals,
            &subscriptions,
            session.terminal_id,
            client_subscription_id,
        )
        .unwrap();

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
        let (cancel_tx, cancel_rx) = oneshot::channel();
        let (frame_tx, mut frame_rx) = mpsc::unbounded_channel();

        let forward_task = tokio::spawn(forward_terminal_stream(
            subscription,
            cancel_rx,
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
