//! Unit tests for desktop host IPC commands (`entry`, `shell`, `dialogs`, and `terminal`).

mod entry_tests {
    use std::{
        io,
        sync::{Mutex, OnceLock},
    };

    use log::{Level, LevelFilter, Log, Metadata, Record};
    use pamu_agent_runtime::{
        CommandFailureCode, CommandFailureEnvelope, DiagnosticBundleError, GitError,
        RuntimeCoreError, RuntimeError, TerminalError, WorkspaceFileError,
        diagnostics::{LOG_TARGET, stage},
    };

    use tauri::{Wry, ipc::Invoke};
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
            let mut guard = self
                .records
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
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
        let guard = diagnostic_capture()
            .records
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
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

        let oversized = HostCommandError::from(RuntimeError::WorkspaceFile(
            WorkspaceFileError::FileTooLarge,
        ));
        assert_eq!(
            serde_json::to_value(&oversized).unwrap()["code"],
            "workspace_file_too_large"
        );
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

        // Installer status probe failure carrying a spaced Windows executable path.
        let installer_err = HostCommandError::host_with_message(
            CommandFailureCode::ProviderInstallFailed,
            stage::PROVIDER,
            "探测 Provider 安装状态失败",
            format!(
                "探测安装状态失败：无法启动安装进程：程序 \"{}\" 无法启动（os error 2）",
                r"C:\Users\Alice\AppData\Local\Programs\Vendor App\claude.exe"
            ),
        );
        let installer_wire = serde_json::to_value(&installer_err).unwrap();
        let installer_message = installer_wire["message"].as_str().unwrap();
        assert!(installer_message.contains("探测安装状态失败"));
        assert!(!installer_message.contains("Alice"));
        assert!(!installer_message.contains("C:\\"));
        assert!(!installer_message.contains("claude.exe"));
        assert!(!installer_message.contains("Vendor App"));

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

    /// Verifies modular command fragment lookup routes known commands to their owning domain and rejects unknown names.
    #[test]
    fn resolves_command_fragments_by_command_name() {
        fn noop_dispatch(_invoke: Invoke<Wry>) -> bool {
            false
        }

        const ALPHA: CommandFragment = CommandFragment {
            names: &["alpha_one", "alpha_two"],
            dispatch: noop_dispatch,
        };
        const BETA: CommandFragment = CommandFragment {
            names: &["beta_one"],
            dispatch: noop_dispatch,
        };
        let fragments = [&ALPHA, &BETA];

        assert!(std::ptr::eq(
            resolve_fragment(&fragments, "alpha_two").unwrap(),
            &ALPHA
        ));
        assert!(std::ptr::eq(
            resolve_fragment(&fragments, "beta_one").unwrap(),
            &BETA
        ));
        assert!(resolve_fragment(&fragments, "unknown_cmd").is_none());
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

    use pamu_agent_runtime::{TerminalPolicy, WorkspaceRoots};
    use tokio::sync::mpsc;

    use std::sync::Arc;

    use pamu_agent_runtime::{
        CommandFailureCode, TerminalManager,
        terminal::{CreateTerminalInput, TerminalStreamEvent},
    };
    use tokio::sync::oneshot;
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

    /// Verifies `TerminalAckCredit` enforces its byte cap, saturates over-acks, resets cleanly, and wakes waiters.
    #[tokio::test]
    async fn credit_window_pauses_at_limit_saturates_acks_and_wakes_waiter() {
        let credit = Arc::new(TerminalAckCredit::default());
        let limit = 1024usize;

        assert_eq!(credit.unacked(), 0);
        assert!(!credit.is_paused(limit));

        assert_eq!(credit.record_sent(600), 600);
        assert!(!credit.is_paused(limit));

        assert_eq!(credit.record_sent(424), 1024);
        assert!(credit.is_paused(limit));

        // Zero-byte ack must not unblock a paused credit window.
        credit.ack(0);
        assert!(credit.is_paused(limit));

        let waiter_credit = Arc::clone(&credit);
        let waiter = tokio::spawn(async move {
            waiter_credit.wait_below_limit(limit).await;
        });

        // Yield so waiter registers on `Notify`, then release partial credit to wake it.
        tokio::task::yield_now().await;
        credit.ack(256);
        tokio::time::timeout(Duration::from_secs(2), waiter)
            .await
            .expect("credit release must wake paused waiter")
            .unwrap();
        assert_eq!(credit.unacked(), 768);
        assert!(!credit.is_paused(limit));

        // Over-acking must saturate cleanly at zero without underflowing.
        credit.ack(10_000);
        assert_eq!(credit.unacked(), 0);

        // Reset clears a saturated window immediately.
        credit.record_sent(2048);
        assert!(credit.is_paused(limit));
        credit.reset();
        assert_eq!(credit.unacked(), 0);
        assert!(!credit.is_paused(limit));
    }

    /// Verifies `TerminalSubscriptions` rejects duplicate IDs, routes acks to the matching credit, and cancels all on shutdown.
    #[test]
    fn terminal_subscriptions_rejects_duplicates_routes_acks_and_cancels_all() {
        let registry = TerminalSubscriptions::default();
        let sub_a = Uuid::new_v4();
        let sub_b = Uuid::new_v4();
        let term_id = Uuid::new_v4();
        let hub_a = Uuid::new_v4();
        let hub_b = Uuid::new_v4();
        let credit_a = Arc::new(TerminalAckCredit::default());
        let credit_b = Arc::new(TerminalAckCredit::default());
        credit_a.record_sent(512);
        credit_b.record_sent(512);

        let (cancel_a_tx, mut cancel_a_rx) = oneshot::channel();
        let (cancel_b_tx, mut cancel_b_rx) = oneshot::channel();
        registry
            .insert(sub_a, cancel_a_tx, term_id, hub_a, Arc::clone(&credit_a))
            .unwrap();
        registry
            .insert(sub_b, cancel_b_tx, term_id, hub_b, Arc::clone(&credit_b))
            .unwrap();

        // Duplicate client subscription ID must fail with a numbered `HostCommandError`.
        let (dup_tx, _dup_rx) = oneshot::channel();
        let dup_err = registry
            .insert(
                sub_a,
                dup_tx,
                term_id,
                Uuid::new_v4(),
                Arc::new(TerminalAckCredit::default()),
            )
            .expect_err("duplicate subscription ID must fail");
        assert_eq!(dup_err.code(), CommandFailureCode::SubscriptionConflict);
        assert!(!dup_err.envelope().error_id.is_empty());

        // Ack routes exclusively to `sub_a`, leaving `sub_b` untouched.
        registry.ack(sub_a, 200);
        assert_eq!(credit_a.unacked(), 312);
        assert_eq!(credit_b.unacked(), 512);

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
                Arc::new(TerminalAckCredit::default()),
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

    /// Verifies the IPC credit gate pauses `Output` forwarding at the unacked ceiling, resumes on ack,
    /// and forwards `ResyncRequired` immediately (resetting unacked credit) when a stalled WebView overflows the hub.
    #[tokio::test]
    async fn credit_gate_pauses_output_wakes_on_ack_and_forwards_resync_without_deadlock() {
        let ws_dir = tempfile::tempdir().unwrap();
        let workspace_id = Uuid::new_v4();
        let credit_limit = 512usize;
        let terminals = TerminalManager::new(
            TerminalPolicy {
                subscriber_max_pending_bytes: credit_limit,
                ..TerminalPolicy::default()
            },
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
        let credit = Arc::new(TerminalAckCredit::default());
        let (cancel_tx, cancel_rx) = oneshot::channel();
        let (frame_tx, mut frame_rx) = mpsc::unbounded_channel();

        let forward_task = tokio::spawn(forward_terminal_stream(
            subscription,
            cancel_rx,
            Arc::clone(&credit),
            credit_limit,
            move |frame| frame_tx.send(frame).map_err(|_| ()),
        ));

        // 1. Pre-fill credit to exact cap so `Output` forwarding is paused while the renderer is stalled.
        credit.record_sent(credit_limit);
        assert!(credit.is_paused(credit_limit));

        // Emit output larger than `credit_limit`: because `Output` is paused, the hub overflows -> `ResyncRequired`!
        let payload = "X".repeat(credit_limit + 256);
        terminals
            .write(session.terminal_id, format!("echo {payload}{}", nl()))
            .await
            .unwrap();

        let mut saw_resync = false;
        let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
        while tokio::time::Instant::now() < deadline {
            let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
            match tokio::time::timeout(remaining, frame_rx.recv()).await {
                Ok(Some(TerminalStreamEvent::ResyncRequired { dropped_bytes, .. })) => {
                    assert!(dropped_bytes > credit_limit);
                    saw_resync = true;
                    break;
                }
                Ok(Some(_)) => {}
                Ok(None) | Err(_) => break,
            }
        }
        assert!(
            saw_resync,
            "stalled IPC credit gate must immediately forward ResyncRequired without deadlocking"
        );
        // ResyncRequired must reset unacked credit back to 0 so normal streaming can continue.
        assert_eq!(credit.unacked(), 0);

        // 2. Verify pause -> ack -> wake resumes normal `Output` forwarding cleanly.
        credit.record_sent(credit_limit);
        assert!(credit.is_paused(credit_limit));
        terminals
            .write(session.terminal_id, format!("echo ACK_WAKE_OK{}", nl()))
            .await
            .unwrap();
        credit.ack(credit_limit);
        assert!(!credit.is_paused(credit_limit));

        let mut saw_marker = false;
        let wake_deadline = tokio::time::Instant::now() + Duration::from_secs(10);
        while tokio::time::Instant::now() < wake_deadline {
            let remaining = wake_deadline.saturating_duration_since(tokio::time::Instant::now());
            match tokio::time::timeout(remaining, frame_rx.recv()).await {
                Ok(Some(TerminalStreamEvent::Output { data, .. })) => {
                    if data.contains("ACK_WAKE_OK") {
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
            "acking unacked bytes must wake the forwarder and deliver subsequent Output frames"
        );

        let _ = cancel_tx.send(());
        let _ = forward_task.await;
        terminals.shutdown_all().await;
    }
}
