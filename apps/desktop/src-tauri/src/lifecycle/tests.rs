//! Unit tests for desktop host lifecycle (`startup`, `window`, `exit`, and `local_logs`).

/// Enforces one prepared data action, immediate overflow rejection, and shutdown admission closure.
#[test]
fn data_actions_are_single_flight_and_stop_during_shutdown() {
    let coordinator = super::exit::ExitCoordinator::default();
    let first = coordinator.try_begin_data_action().unwrap();
    assert!(!coordinator.is_shutting_down());
    assert!(coordinator.try_begin_data_action().is_none());
    drop(first);
    let next = coordinator.try_begin_data_action().unwrap();
    drop(next);
    assert!(coordinator.begin_shutdown());
    assert!(coordinator.try_begin_data_action().is_none());
}

mod native_storage_failure_tests {
    use std::path::Path;

    use pamu_agent_runtime::{CommandFailureCode, StorageFailureKind, diagnostics::stage};
    use tauri_plugin_dialog::MessageDialogResult;
    use uuid::Uuid;

    use super::super::native_failure::copy::{
        FailureNotice, LocalizedText, StartupStorageFailure, StorageFailureAction,
        classify_runtime_open_failure, format_cold_data_failure_message, format_issue_message,
        format_storage_open_failure_message, storage_failure_action,
    };
    use crate::host_store::settings::{
        LanguagePreference, SETTINGS_FILE_NAME, peek_persisted_language,
    };

    /// Requires explicit native confirmation before quarantining a corrupt database; only
    /// `CorruptDatabase` permits rebuild (`DatabaseLocked` must never mutate or quarantine files).
    #[test]
    fn database_quarantine_requires_an_explicit_native_choice() {
        let corrupt = StartupStorageFailure::Database {
            kind: StorageFailureKind::CorruptDatabase,
            summary: "数据库已损坏".into(),
            summary_en: "Database corrupted".into(),
        };
        assert!(corrupt.supports_rebuild());
        assert_eq!(
            storage_failure_action(&corrupt, MessageDialogResult::Cancel),
            StorageFailureAction::Exit,
        );
        for result in [
            MessageDialogResult::No,
            MessageDialogResult::Custom("隔离数据库并重启".into()),
            MessageDialogResult::Custom("Quarantine Database & Restart".into()),
        ] {
            assert_eq!(
                storage_failure_action(&corrupt, result),
                StorageFailureAction::Rebuild,
            );
        }
    }

    /// Prevents host failures, newer databases, and `DatabaseLocked` from selecting quarantine.
    #[test]
    fn host_locked_and_newer_database_failures_cannot_quarantine_data() {
        for failure in [
            StartupStorageFailure::Host {
                summary: "设置不可用".into(),
                summary_en: "Settings unavailable".into(),
            },
            StartupStorageFailure::Database {
                kind: StorageFailureKind::HigherSchemaVersion,
                summary: "更高版本数据库".into(),
                summary_en: "Newer database".into(),
            },
            StartupStorageFailure::Database {
                kind: StorageFailureKind::DatabaseLocked,
                summary: "线程数据库已被占用".into(),
                summary_en: "Database is locked".into(),
            },
        ] {
            assert!(!failure.supports_rebuild());
            for result in [
                MessageDialogResult::No,
                MessageDialogResult::Custom("隔离数据库并重启".into()),
                MessageDialogResult::Custom("Quarantine Database & Restart".into()),
                MessageDialogResult::Cancel,
            ] {
                assert_eq!(
                    storage_failure_action(&failure, result),
                    StorageFailureAction::Exit,
                );
            }
            for open_label in ["打开数据目录并退出", "Open Data Folder & Quit"] {
                assert_eq!(
                    storage_failure_action(
                        &failure,
                        MessageDialogResult::Custom(open_label.into()),
                    ),
                    StorageFailureAction::OpenDirectory,
                );
            }
        }
    }

    /// Verifies native failure dialogs emit pure English (zero CJK) in English mode and pure Chinese in Chinese mode.
    #[test]
    fn native_failure_dialog_formatting_is_cleanly_bilingual() {
        let id = Uuid::nil();
        let data_dir = Path::new("/tmp/pamu-data");
        let log_dir = Path::new("/tmp/pamu-logs");
        let failure = StartupStorageFailure::Database {
            kind: StorageFailureKind::CorruptDatabase,
            summary: "线程数据库已损坏或无法读取".into(),
            summary_en: "The thread database is corrupted or unreadable.".into(),
        };
        let notice = FailureNotice {
            stage: stage::UI,
            phase: LocalizedText::new("界面渲染", "UI Rendering"),
            summary: LocalizedText::new(
                "Pamu 界面渲染失败",
                "Pamu failed to render its user interface.",
            ),
        };

        let storage_en =
            format_storage_open_failure_message(&failure, data_dir, Some(log_dir), id, true);
        let cold_en = format_cold_data_failure_message(
            CommandFailureCode::InvalidBackup,
            "快照无效",
            data_dir,
            id,
            true,
        );
        let issue_en = format_issue_message(&notice, id, true, true, Some(log_dir), true);

        for msg in [&storage_en, &cold_en, &issue_en] {
            assert!(msg.contains("Error ID: 00000000-0000-0000-0000-000000000000"));
            assert!(
                !msg.chars()
                    .any(|ch| ('\u{4e00}'..='\u{9fff}').contains(&ch)),
                "unexpected CJK characters in English native dialog: {msg}"
            );
        }

        let storage_zh =
            format_storage_open_failure_message(&failure, data_dir, Some(log_dir), id, false);
        let cold_zh = format_cold_data_failure_message(
            CommandFailureCode::InvalidBackup,
            "快照无效",
            data_dir,
            id,
            false,
        );
        let issue_zh = format_issue_message(&notice, id, true, true, Some(log_dir), false);
        for msg in [&storage_zh, &cold_zh, &issue_zh] {
            assert!(msg.contains("错误编号：00000000-0000-0000-0000-000000000000"));
        }
    }

    /// Verifies persisted `language` is readable without mutating disk before `SettingsStore` commits.
    #[test]
    fn peeks_persisted_language_read_only_for_early_startup_dialogs() {
        let dir = tempfile::tempdir().unwrap();
        assert_eq!(peek_persisted_language(dir.path()), None);

        let settings_path = dir.path().join(SETTINGS_FILE_NAME);
        std::fs::write(&settings_path, r#"{"version": 99, "language": "en-us"}"#).unwrap();
        assert_eq!(
            peek_persisted_language(dir.path()),
            Some(LanguagePreference::EnUs)
        );

        std::fs::write(&settings_path, r#"{"version": 1, "language": "zh-cn"}"#).unwrap();
        assert_eq!(
            peek_persisted_language(dir.path()),
            Some(LanguagePreference::ZhCn)
        );

        std::fs::write(&settings_path, "{corrupt json").unwrap();
        assert_eq!(peek_persisted_language(dir.path()), None);
    }

    /// Verifies `local_logs::format_log_record_json` serializes all structured `record.key_values()`
    /// including `keyring_op` and `keyring_kind` instead of silently discarding unknown fields.
    #[test]
    fn local_logs_formatter_serializes_all_structured_kv_fields() {
        let run_id = Uuid::new_v4();
        let kvs = [
            ("stage", "storage"),
            ("error_id", "err-123"),
            ("keyring_op", "load"),
            ("keyring_kind", "no_storage_access"),
        ];
        let args = format_args!("读取系统凭据库主密钥失败");
        let record = log::Record::builder()
            .level(log::Level::Warn)
            .target(pamu_agent_runtime::diagnostics::LOG_TARGET)
            .key_values(&kvs)
            .args(args)
            .build();
        let entry = super::super::local_logs::format_log_record_json(
            "0.1.0",
            run_id,
            1_700_000_000_000,
            &record,
            &args,
        );
        assert_eq!(entry["stage"], "storage");
        assert_eq!(entry["error_id"], "err-123");
        assert_eq!(entry["keyring_op"], "load");
        assert_eq!(entry["keyring_kind"], "no_storage_access");
        assert_eq!(entry["summary"], "读取系统凭据库主密钥失败");
    }

    /// Verifies `RunMarker::start` detects a leftover marker and surfaces `UncleanExitInfo`.
    #[test]
    fn run_marker_surfaces_previous_run_id_when_leftover_exists() {
        use super::super::run_marker::RunMarker;

        let dir = tempfile::tempdir().unwrap();
        let first_id = Uuid::new_v4();
        let first_marker = RunMarker::start(dir.path(), first_id).unwrap();
        assert_eq!(first_marker.unclean_exit(), None);
        // Drop without calling `finish()` to simulate a crash / unclean exit.
        drop(first_marker);

        let second_id = Uuid::new_v4();
        let second_marker = RunMarker::start(dir.path(), second_id).unwrap();
        assert_eq!(
            second_marker.unclean_exit(),
            Some(pamu_agent_runtime::host_contracts::UncleanExitInfo {
                previous_run_id: first_id.to_string(),
            })
        );
        second_marker.finish().unwrap();

        let third_marker = RunMarker::start(dir.path(), Uuid::new_v4()).unwrap();
        assert_eq!(third_marker.unclean_exit(), None);
        third_marker.finish().unwrap();
    }

    /// Verifies `classify_runtime_open_failure` emits pure Chinese in Chinese mode and pure English
    /// using "thread database" (never "session database") in English mode.
    #[test]
    fn classify_runtime_open_failure_preserves_bilingual_thread_database_copy() {
        use pamu_agent_runtime::{RuntimeError, StorageError, StorageOpenFailure};
        let cases = [
            RuntimeError::Storage(StorageError::CorruptDatabase),
            RuntimeError::Storage(StorageError::UnsupportedDatabaseVersion),
            RuntimeError::Storage(StorageError::OpenFailed(Box::new(StorageOpenFailure {
                kind: StorageFailureKind::DatabaseLocked,
                summary: "线程数据库被占用".into(),
                found_version: None,
                supported_version: 1,
            }))),
            RuntimeError::Storage(StorageError::DiskFull),
        ];
        let id = Uuid::nil();
        let data_dir = Path::new("/tmp/pamu-data");
        for error in cases {
            let classified = classify_runtime_open_failure(error);
            let zh = format_storage_open_failure_message(&classified, data_dir, None, id, false);
            let en = format_storage_open_failure_message(&classified, data_dir, None, id, true);
            assert!(
                zh.chars().any(|ch| ('\u{4e00}'..='\u{9fff}').contains(&ch)),
                "expected Chinese summary in zh dialog: {zh}"
            );
            assert!(
                !zh.contains("Thread database") && !zh.contains("Local data was created"),
                "English summary leaked into zh dialog: {zh}"
            );
            assert!(
                !en.chars().any(|ch| ('\u{4e00}'..='\u{9fff}').contains(&ch)),
                "CJK leaked into en dialog: {en}"
            );
            assert!(
                !en.to_ascii_lowercase().contains("session database"),
                "deprecated 'session database' leaked into en dialog: {en}"
            );
        }
    }
}

mod crash_tests {
    use std::{fs, panic, sync::Mutex};

    // Serializes tests that touch the process-global panic hook or crash file write lock under `cargo test`.
    static CRASH_TEST_LOCK: Mutex<()> = Mutex::new(());

    type PanicHook = Box<dyn Fn(&panic::PanicHookInfo<'_>) + Sync + Send + 'static>;

    /// RAII guard restoring the previous process-wide panic hook even if a test assertion panics.
    struct PanicHookRestore(Option<PanicHook>);

    impl Drop for PanicHookRestore {
        fn drop(&mut self) {
            if let Some(previous) = self.0.take() {
                panic::set_hook(previous);
            }
        }
    }

    /// Records a caught host panic through the installed hook without persisting the secret payload.
    #[test]
    fn panic_hook_records_location_and_stack_without_payload() {
        let _guard = CRASH_TEST_LOCK.lock().expect("crash test lock poisoned");
        let directory = tempfile::tempdir().unwrap();
        // A blocked ordinary sink must not prevent independent crash output.
        fs::create_dir(directory.path().join("pamu.log")).unwrap();
        let run_id = uuid::Uuid::new_v4();
        let _restore = PanicHookRestore(Some(panic::take_hook()));
        super::super::crash::install(Some(directory.path().to_path_buf()), "0.1.0".into(), run_id);
        let outcome = panic::catch_unwind(|| panic!("api_key=private-panic-payload"));
        drop(_restore);
        assert!(outcome.is_err());
        let raw = fs::read_to_string(directory.path().join("crash.log")).unwrap();
        let record: serde_json::Value = serde_json::from_str(&raw).unwrap();
        assert_eq!(record["run_id"], run_id.to_string());
        assert_eq!(record["version"], "0.1.0");
        assert_eq!(record["stage"], "host");
        uuid::Uuid::parse_str(record["error_id"].as_str().unwrap()).unwrap();
        assert!(record["location"].as_str().unwrap().contains("tests.rs:"));
        assert!(!record["backtrace"].as_str().unwrap().is_empty());
        assert!(!raw.contains("private-panic-payload"));
    }

    /// Rotates on the first byte beyond five MiB and retains only the active and preceding files.
    #[test]
    fn crash_output_rotates_at_the_exact_file_budget_and_keeps_two_files() {
        use super::super::crash::append;
        let _guard = CRASH_TEST_LOCK.lock().expect("crash test lock poisoned");
        let directory = tempfile::tempdir().unwrap();
        let active = directory.path().join("crash.log");
        let previous = directory.path().join("crash.previous.log");
        let exact = vec![b'a'; 5 * 1024 * 1024];
        append(directory.path(), &exact).unwrap();
        assert_eq!(fs::metadata(&active).unwrap().len(), 5 * 1024 * 1024);
        assert!(!previous.exists());
        append(directory.path(), b"b").unwrap();
        assert_eq!(fs::read(&previous).unwrap(), exact);
        assert_eq!(fs::read(&active).unwrap(), b"b");
        append(directory.path(), &vec![b'c'; 5 * 1024 * 1024]).unwrap();
        assert_eq!(fs::read(&previous).unwrap(), b"b");
        assert_eq!(fs::metadata(&active).unwrap().len(), 5 * 1024 * 1024);
        assert_eq!(fs::read_dir(directory.path()).unwrap().count(), 2);
    }

    /// Stops stack formatting at 64 KiB and preserves UTF-8 when the next character cannot fit.
    #[test]
    fn crash_stack_capture_has_an_exact_utf8_byte_budget() {
        use super::super::crash::render_trace;
        let exact = "a".repeat(64 * 1024);
        let (text, truncated) = render_trace(&exact);
        assert!(!truncated);
        assert_eq!(text.len(), 64 * 1024);
        assert!(text == exact);
        let prefix = "a".repeat(64 * 1024 - 1);
        let (text, truncated) = render_trace(format_args!("{prefix}界"));
        assert!(truncated);
        assert_eq!(text.len(), 64 * 1024 - 1);
        assert!(text == prefix);
    }

    /// Refuses an individually oversized record before modifying any existing crash file.
    #[test]
    fn oversized_crash_record_preserves_the_existing_output() {
        use super::super::crash::append;
        let _guard = CRASH_TEST_LOCK.lock().expect("crash test lock poisoned");
        let directory = tempfile::tempdir().unwrap();
        append(directory.path(), b"retained").unwrap();
        let error = append(directory.path(), &vec![b'x'; 5 * 1024 * 1024 + 1]).unwrap_err();
        assert_eq!(error.kind(), std::io::ErrorKind::InvalidInput);
        assert_eq!(
            fs::read(directory.path().join("crash.log")).unwrap(),
            b"retained"
        );
        assert_eq!(fs::read_dir(directory.path()).unwrap().count(), 1);
    }

    /// Creates a missing log directory independently when the ordinary logger did not prepare it.
    #[test]
    fn append_creates_missing_crash_directory_independently() {
        use super::super::crash::append;
        let _guard = CRASH_TEST_LOCK.lock().expect("crash test lock poisoned");
        let directory = tempfile::tempdir().unwrap();
        let nested = directory.path().join("missing-logs").join("nested");
        append(&nested, b"{\"stage\":\"host\"}\n").unwrap();
        assert_eq!(
            fs::read(nested.join("crash.log")).unwrap(),
            b"{\"stage\":\"host\"}\n"
        );
    }

    /// Verifies the non-poisoning `CrashWriteGuard` rejects concurrent re-entry and always releases on drop/unwind.
    #[test]
    fn crash_write_guard_rejects_reentry_and_releases_after_unwind() {
        use super::super::crash::{CrashWriteGuard, append};
        let _guard = CRASH_TEST_LOCK.lock().expect("crash test lock poisoned");
        let directory = tempfile::tempdir().unwrap();

        let active = CrashWriteGuard::try_acquire().expect("first acquire must succeed");
        assert!(CrashWriteGuard::try_acquire().is_none());
        let busy_err = append(directory.path(), b"blocked").unwrap_err();
        assert_eq!(busy_err.kind(), std::io::ErrorKind::Other);
        drop(active);

        let panicked = panic::catch_unwind(|| {
            let _held = CrashWriteGuard::try_acquire().expect("acquire before unwind must succeed");
            panic!("simulated panic while holding crash write guard");
        });
        assert!(panicked.is_err());

        // Guard must be cleanly released after unwind without poisoning subsequent crash writes.
        append(directory.path(), b"after-unwind\n").unwrap();
        assert_eq!(
            fs::read(directory.path().join("crash.log")).unwrap(),
            b"after-unwind\n"
        );
    }
}

mod startup_tests {
    use std::fs;

    use super::super::{
        native_failure::StartupStorageFailure,
        startup::{state::READY, storage::open_storage_at, *},
        window::builder::is_allowed_webview_navigation,
    };
    use crate::host_store::settings::{DesktopSettings, SETTINGS_FILE_NAME};
    use pamu_agent_runtime::{StorageFailureKind, diagnostics::UNSUPPORTED_DATA_VERSION_SUMMARY};

    // Patches SQLite's documented 4-byte big-endian user_version field at header offset 60.
    fn write_sqlite_user_version(path: &std::path::Path, version: u32) {
        let mut bytes = fs::read(path).unwrap();
        assert!(bytes.len() >= 64);
        bytes[60..64].copy_from_slice(&version.to_be_bytes());
        fs::write(path, bytes).unwrap();
    }

    // Confirms duplicates are harmless and a startup timeout cannot follow readiness.
    #[test]
    fn readiness_disarms_timeout() {
        let state = Startup::default();
        assert_eq!(state.mark_ready(), Ok(true));
        assert_eq!(state.mark_ready(), Ok(false));
        assert_eq!(state.mark_failed(true), None);
        assert_eq!(state.mark_failed(false), Some(READY));
        assert_eq!(state.mark_failed(false), None);
    }

    // Confirms an unsupported settings version aborts startup before touching SQLite.
    #[test]
    fn newer_settings_abort_before_opening_database() {
        let dir = tempfile::tempdir().unwrap();
        let settings_path = dir.path().join(SETTINGS_FILE_NAME);
        let raw = r#"{"version": 99}"#;
        fs::write(&settings_path, raw).unwrap();

        let error = match open_storage_at(
            dir.path(),
            dir.path().join("claude-bridge.mjs"),
            "win.buktal.pamu.test",
        ) {
            Ok(_) => panic!("expected startup storage to reject newer settings version"),
            Err(failure) => failure,
        };
        assert!(matches!(
            error,
            StartupStorageFailure::Host { ref summary, .. }
                if summary == UNSUPPORTED_DATA_VERSION_SUMMARY
        ));
        assert!(!dir.path().join(DATABASE_FILE_NAME).exists());
        assert_eq!(fs::read_to_string(&settings_path).unwrap(), raw);
    }

    // Confirms a newer SQLite version aborts startup without quarantining or mutating settings.json.
    #[test]
    fn newer_database_aborts_without_modifying_either_file() {
        let dir = tempfile::tempdir().unwrap();
        let bridge = dir.path().join("claude-bridge.mjs");
        {
            let ((_settings, _secrets, _resolver, _ext_mcp, runtime), _vault_error) =
                open_storage_at(dir.path(), bridge.clone(), "win.buktal.pamu.test").unwrap();
            drop(runtime);
        }
        let db_path = dir.path().join(DATABASE_FILE_NAME);
        write_sqlite_user_version(&db_path, 99);
        let db_before = fs::read(&db_path).unwrap();

        // Plant corrupt settings to prove inspection does not quarantine before SQLite passes version checks.
        let settings_path = dir.path().join(SETTINGS_FILE_NAME);
        let raw_settings = "{ corrupt before version gate";
        fs::write(&settings_path, raw_settings).unwrap();

        let error = match open_storage_at(dir.path(), bridge, "win.buktal.pamu.test") {
            Ok(_) => panic!("expected startup storage to reject newer database version"),
            Err(failure) => failure,
        };
        assert!(matches!(
            error,
            StartupStorageFailure::Database {
                kind: StorageFailureKind::HigherSchemaVersion,
                ref summary,
                ..
            } if summary == UNSUPPORTED_DATA_VERSION_SUMMARY
        ));
        assert_eq!(fs::read(&db_path).unwrap(), db_before);
        assert_eq!(fs::read_to_string(&settings_path).unwrap(), raw_settings);
    }

    // Confirms a corrupt database is rejected before native actions without changing its contents.
    #[test]
    fn corrupt_database_is_rejected_without_modifying_original() {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join(DATABASE_FILE_NAME);
        let original = b"not a valid sqlite database header!!";
        fs::write(&db_path, original).unwrap();

        let error = match open_storage_at(
            dir.path(),
            dir.path().join("claude-bridge.mjs"),
            "win.buktal.pamu.test",
        ) {
            Ok(_) => panic!("expected startup storage to classify corrupt database"),
            Err(failure) => failure,
        };
        assert!(matches!(
            error,
            StartupStorageFailure::Database {
                kind: StorageFailureKind::CorruptDatabase,
                ..
            }
        ));
        assert_eq!(fs::read(&db_path).unwrap(), original);
    }

    // Confirms corrupt settings are isolated while startup still opens the session database.
    #[test]
    fn corrupt_settings_still_allow_opening_storage() {
        let dir = tempfile::tempdir().unwrap();
        fs::write(dir.path().join(SETTINGS_FILE_NAME), "not-json").unwrap();

        let ((settings, _secrets, _resolver, _ext_mcp, _runtime), _vault_error) = open_storage_at(
            dir.path(),
            dir.path().join("claude-bridge.mjs"),
            "win.buktal.pamu.test",
        )
        .unwrap();
        assert_eq!(settings.current(), DesktopSettings::default());
        assert!(dir.path().join(DATABASE_FILE_NAME).exists());
    }

    // Verifies the WebView navigation guard allows only same-origin app URLs and blocks external top-level jumps.
    #[test]
    fn webview_navigation_guard_blocks_cross_origin_and_unsafe_targets() {
        let parse = |raw: &str| tauri::Url::parse(raw).unwrap();

        assert!(is_allowed_webview_navigation(&parse("about:blank"), false));
        assert!(is_allowed_webview_navigation(
            &parse("tauri://localhost/index.html"),
            false
        ));
        assert!(is_allowed_webview_navigation(
            &parse("http://tauri.localhost/"),
            false
        ));
        assert!(is_allowed_webview_navigation(
            &parse("https://tauri.localhost/thread"),
            false
        ));
        assert!(is_allowed_webview_navigation(
            &parse("http://localhost:1420/"),
            true
        ));
        assert!(is_allowed_webview_navigation(
            &parse("http://127.0.0.1:1420/"),
            true
        ));
        assert!(is_allowed_webview_navigation(
            &parse("http://[::1]:1420/"),
            true
        ));
        assert!(!is_allowed_webview_navigation(&parse("about:srcdoc"), true));

        assert!(!is_allowed_webview_navigation(
            &parse("http://localhost:1420/"),
            false
        ));
        assert!(!is_allowed_webview_navigation(
            &parse("http://localhost:9999/"),
            true
        ));
        assert!(!is_allowed_webview_navigation(
            &parse("https://example.com/"),
            true
        ));
        assert!(!is_allowed_webview_navigation(
            &parse("https://tauri.localhost.evil.com/"),
            true
        ));
        assert!(!is_allowed_webview_navigation(
            &parse("file:///etc/passwd"),
            true
        ));
        assert!(!is_allowed_webview_navigation(
            &parse("javascript:alert(1)"),
            true
        ));
        assert!(!is_allowed_webview_navigation(
            &parse("data:text/html,hi"),
            true
        ));
        assert!(!is_allowed_webview_navigation(
            &parse("mailto:user@example.com"),
            true
        ));
    }
}

mod window_tests {
    use crate::host_store::settings::{
        DesktopSettings, ThemePreference, WindowState, resolve_is_english_with_locale,
    };

    use super::super::window::{builder::*, placement::*};

    /// Verifies first launch uses default dimensions and centered placement.
    #[test]
    fn defaults_when_no_window_state_is_saved() {
        let placement = resolve_window_placement(None, &[]);
        assert_eq!(placement.width, DEFAULT_WIDTH);
        assert_eq!(placement.height, DEFAULT_HEIGHT);
        assert_eq!(placement.position, None);
        assert!(!placement.maximized);
    }

    /// Verifies saved coordinates restore when reachable and clamp dimensions to minimum bounds.
    #[test]
    fn restores_reachable_window_and_clamps_small_dimensions() {
        let monitors = [MonitorRect {
            x: 0,
            y: 0,
            width: 1920,
            height: 1080,
        }];
        let saved = WindowState {
            width: 400,
            height: 300,
            x: 160,
            y: 90,
            maximized: true,
        };
        let placement = resolve_window_placement(Some(saved), &monitors);
        assert_eq!(placement.width, MIN_WIDTH);
        assert_eq!(placement.height, MIN_HEIGHT);
        assert_eq!(placement.position, Some((160, 90)));
        assert!(placement.maximized);
    }

    /// Keeps the full restored window inside the selected work area when the titlebar is reachable.
    #[test]
    fn clamps_large_restored_window_to_the_monitor_work_area() {
        let monitors = [MonitorRect {
            x: 0,
            y: 24,
            width: 1920,
            height: 1016,
        }];
        let saved = WindowState {
            width: 2560,
            height: 1440,
            x: 1880,
            y: 1000,
            maximized: false,
        };
        let placement = resolve_window_placement(Some(saved), &monitors);
        assert_eq!(
            placement,
            WindowPlacement {
                width: 1920,
                height: 1016,
                position: Some((0, 24)),
                maximized: false
            }
        );
    }

    /// Allows a work area smaller than the normal minimum to contain the first-launch window.
    #[test]
    fn fits_first_launch_to_a_work_area_smaller_than_the_minimum() {
        let monitors = [MonitorRect {
            x: -640,
            y: 24,
            width: 640,
            height: 480,
        }];
        assert_eq!(
            resolve_window_placement(None, &monitors),
            WindowPlacement {
                width: 640,
                height: 480,
                position: Some((-640, 24)),
                maximized: false
            }
        );
    }

    /// Keeps a reachable secondary-display window within negative-coordinate work-area bounds.
    #[test]
    fn clamps_position_on_the_reachable_secondary_display() {
        let monitors = [
            MonitorRect {
                x: 0,
                y: 0,
                width: 1920,
                height: 1040,
            },
            MonitorRect {
                x: -1280,
                y: 40,
                width: 1280,
                height: 984,
            },
        ];
        let saved = WindowState {
            width: 800,
            height: 560,
            x: -760,
            y: 480,
            maximized: false,
        };
        assert_eq!(
            resolve_window_placement(Some(saved), &monitors).position,
            Some((-800, 464))
        );
    }

    /// Verifies off-screen coordinates from a disconnected monitor fall back to centered placement.
    #[test]
    fn centers_window_when_saved_monitor_is_disconnected() {
        let monitors = [MonitorRect {
            x: 0,
            y: 0,
            width: 1920,
            height: 1080,
        }];
        let saved = WindowState {
            width: 1200,
            height: 760,
            x: 2400,
            y: 200,
            maximized: false,
        };
        let placement = resolve_window_placement(Some(saved), &monitors);
        assert_eq!(placement.width, 1200);
        assert_eq!(placement.height, 760);
        assert_eq!(placement.position, Some((360, 160)));
    }

    /// Verifies pre-paint script injects independent UI/code/terminal font sizes and validated JSON-escaped font families.
    #[test]
    fn builds_first_frame_theme_script_for_each_mode() {
        let dark_script = first_frame_appearance_script(&DesktopSettings {
            theme: ThemePreference::Dark,
            ui_font_size: 14,
            code_font_size: 13,
            terminal_font_size: 13,
            ..DesktopSettings::default()
        });
        assert!(dark_script.contains(r#""mode":"dark""#));

        let light_script = first_frame_appearance_script(&DesktopSettings {
            theme: ThemePreference::Light,
            ui_font_size: 16,
            ui_font_family: Some("Inter, 微软雅黑".to_string()),
            code_font_size: 14,
            code_font_family: Some("Fira Code".to_string()),
            terminal_font_size: 18,
            terminal_font_family: Some("JetBrainsMono Nerd Font".to_string()),
            ..DesktopSettings::default()
        });
        assert!(light_script.contains(r#""uiFontSize":"16px""#));
        assert!(light_script.contains(r#""codeFontSize":"14px""#));
        assert!(light_script.contains(r#""codeLineHeight":"21px""#));
        assert!(light_script.contains(r#""terminalFontSize":"18px""#));
        assert!(light_script.contains(r#""terminalLineHeight":"25px""#));
        assert!(light_script.contains(r#"\"Inter\", \"微软雅黑\""#));
        assert!(light_script.contains(r#"\"Fira Code\""#));
        assert!(light_script.contains(r#"\"JetBrainsMono Nerd Font\""#));

        // System mode with decoupled code vs terminal sizes and unset font families omits font-family overrides.
        let system_script = first_frame_appearance_script(&DesktopSettings {
            theme: ThemePreference::System,
            ui_font_size: 14,
            code_font_size: 15,
            terminal_font_size: 12,
            ..DesktopSettings::default()
        });
        assert!(system_script.contains(r#""mode":"system""#));
        assert!(system_script.contains(r#""codeFontSize":"15px""#));
        assert!(system_script.contains(r#""codeLineHeight":"22px""#));
        assert!(system_script.contains(r#""terminalFontSize":"12px""#));
        assert!(system_script.contains(r#""terminalLineHeight":"19px""#));
        assert!(system_script.contains(r#""uiFontFamily":null"#));
        assert!(system_script.contains(r#""codeFontFamily":null"#));
        assert!(system_script.contains(r#""terminalFontFamily":null"#));
    }

    /// Verifies malicious font-family inputs with quotes, semicolons, newlines, or script tags are stripped from pre-paint output.
    #[test]
    fn first_frame_appearance_script_rejects_malicious_font_family_injections() {
        let hostile = DesktopSettings {
            theme: ThemePreference::Dark,
            ui_font_family: Some("Inter'; alert(1); //".to_string()),
            code_font_family: Some("Mono\"; background:red}</script><script>alert(1)".to_string()),
            terminal_font_family: Some("Nerd\nwindow.pwned=1".to_string()),
            ..DesktopSettings::default()
        };
        let script = first_frame_appearance_script(&hostile);
        assert!(!script.contains("alert(1)"));
        assert!(!script.contains("</script>"));
        assert!(!script.contains("window.pwned"));
        assert!(script.contains(r#""uiFontFamily":null"#));
        assert!(script.contains(r#""codeFontFamily":null"#));
        assert!(script.contains(r#""terminalFontFamily":null"#));
    }

    /// Ignores zero-sized monitor entries and avoids signed clamp overflow on extreme dimensions.
    #[test]
    fn ignores_zero_sized_monitors_and_handles_huge_dimensions_without_panicking() {
        let degenerate = [MonitorRect {
            x: 0,
            y: 0,
            width: 0,
            height: 0,
        }];
        let fallback = resolve_window_placement(None, &degenerate);
        assert_eq!(fallback.width, DEFAULT_WIDTH);
        assert_eq!(fallback.height, DEFAULT_HEIGHT);
        assert_eq!(fallback.position, None);

        let extreme = [MonitorRect {
            x: 0,
            y: 0,
            width: u32::MAX,
            height: u32::MAX,
        }];
        let placed = resolve_window_placement(
            Some(WindowState {
                width: 1200,
                height: 800,
                x: 200,
                y: 120,
                maximized: false,
            }),
            &extreme,
        );
        assert_eq!(placed.position, Some((200, 120)));
    }

    /// Places the primary monitor first for fallback centering without duplicating its entry.
    #[test]
    fn orders_primary_monitor_first_without_duplicating_entries() {
        let secondary = MonitorRect {
            x: -1280,
            y: 0,
            width: 1280,
            height: 1024,
        };
        let primary = MonitorRect {
            x: 0,
            y: 0,
            width: 1920,
            height: 1040,
        };
        assert_eq!(
            order_monitor_rects(Some(primary), vec![secondary, primary]),
            vec![primary, secondary]
        );
        assert_eq!(
            order_monitor_rects(None, vec![secondary, primary]),
            vec![secondary, primary]
        );
    }

    /// Keeps mixed-DPI Windows secondary monitor placements distinct without logical coordinate overlap.
    #[test]
    fn resolves_mixed_dpi_physical_monitors_without_overlap() {
        let monitors = [
            PhysicalMonitorRect {
                x: 0,
                y: 0,
                width: 1920,
                height: 1040,
                scale_factor: 1.0,
            },
            PhysicalMonitorRect {
                x: 1920,
                y: 0,
                width: 3840,
                height: 2080,
                scale_factor: 2.0,
            },
        ];
        let saved = WindowState {
            width: 1200,
            height: 800,
            x: 2200,
            y: 120,
            maximized: false,
        };
        let placed = resolve_physical_window_placement(Some(saved), &monitors);
        assert_eq!(placed.position, Some((2200, 120)));
        assert_eq!(placed.width, 1200);
        assert_eq!(placed.height, 800);
    }

    /// Resolves native menu/tray language honestly under `System` locale instead of always defaulting to Chinese.
    #[test]
    fn resolves_native_chrome_language_for_system_and_explicit_preferences() {
        use crate::host_store::settings::LanguagePreference;
        assert!(resolve_is_english_with_locale(
            LanguagePreference::EnUs,
            Some("zh-CN")
        ));
        assert!(!resolve_is_english_with_locale(
            LanguagePreference::ZhCn,
            Some("en-US")
        ));
        assert!(resolve_is_english_with_locale(
            LanguagePreference::System,
            Some("en-US")
        ));
        assert!(!resolve_is_english_with_locale(
            LanguagePreference::System,
            Some("zh-Hans-CN")
        ));
        assert!(resolve_is_english_with_locale(
            LanguagePreference::System,
            Some("ja-JP")
        ));
        assert!(resolve_is_english_with_locale(
            LanguagePreference::System,
            Some("")
        ));
        assert!(resolve_is_english_with_locale(
            LanguagePreference::System,
            None
        ));
    }
    /// Verifies Windows session-end subclass registration failures degrade to a non-blocking
    /// diagnostic warning instead of aborting main-window startup.
    #[test]
    fn windows_session_end_subclass_failure_degrades_without_aborting_startup() {
        let mut invoked = false;
        assert!(!attach_windows_session_end_hook(None, |_| {
            invoked = true;
            Ok(())
        }));
        assert!(!invoked);

        assert!(!attach_windows_session_end_hook(Some(42), |hwnd| {
            assert_eq!(hwnd, 42);
            Err(std::io::Error::from_raw_os_error(5))
        }));

        assert!(attach_windows_session_end_hook(Some(99), |hwnd| {
            assert_eq!(hwnd, 99);
            Ok(())
        }));
    }
}

mod exit_tests {
    use pamu_agent_runtime::model::RuntimeExitSummary;

    use super::super::exit::coordinator::ExitRequestDecision;
    use super::super::exit::*;

    /// Gives racing normal-exit and system-session-end callers one completed host cleanup.
    #[tokio::test]
    async fn racing_exit_entry_points_settle_host_resources_once() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        let coordinator = ExitCoordinator::default();
        let completed = AtomicUsize::new(0);
        tokio::join!(
            coordinator.settle_host_once(async {
                completed.fetch_add(1, Ordering::SeqCst);
                tokio::task::yield_now().await;
            }),
            coordinator.settle_host_once(async {
                completed.fetch_add(1, Ordering::SeqCst);
            }),
        );
        assert!(coordinator.is_host_settled());
        assert_eq!(completed.load(Ordering::SeqCst), 1);
    }

    /// Releases cleanup ownership on cancellation so a subsequent exit can finish settlement.
    #[tokio::test]
    async fn cancelled_host_settlement_releases_the_single_cleanup_admission() {
        let coordinator = ExitCoordinator::default();
        assert!(
            tokio::time::timeout(
                std::time::Duration::ZERO,
                coordinator.settle_host_once(std::future::pending())
            )
            .await
            .is_err()
        );
        assert!(!coordinator.is_host_settled());
        coordinator.settle_host_once(async {}).await;
        assert!(coordinator.is_host_settled());
    }

    // Verifies ExitCoordinator handles prompt/cancel, idempotent shutdown, and prevents cancel after shutdown starts.
    #[test]
    fn coordinator_enforces_single_shutdown_transition() {
        let coordinator = ExitCoordinator::default();
        assert!(!coordinator.is_shutting_down());
        assert!(!coordinator.is_ready_to_exit());

        let first_id = coordinator.begin_prompt().expect("first prompt ID");
        assert_eq!(first_id, 1);
        assert!(coordinator.begin_prompt().is_none());
        assert!(coordinator.cancel_prompt_for(first_id));
        assert!(!coordinator.cancel_prompt_for(first_id));

        let second_id = coordinator.begin_prompt().expect("second prompt ID");
        assert_eq!(second_id, 2);
        assert!(coordinator.begin_shutdown());
        assert!(coordinator.is_shutting_down());
        assert!(!coordinator.cancel_prompt_for(second_id));
        assert!(!coordinator.begin_shutdown());

        // Update handoff enters INSTALLING_UPDATE and never rolls back to IDLE after settlement.
        assert!(coordinator.enter_update_install());
        assert!(coordinator.is_shutting_down());
        assert!(!coordinator.is_ready_to_exit());
        coordinator.mark_host_settled();
        assert!(coordinator.is_host_settled());
        assert!(!coordinator.begin_shutdown());
        assert!(!coordinator.cancel_prompt_for(second_id));

        // Final exit or restart marks READY_TO_EXIT cleanly.
        coordinator.mark_ready_to_exit();
        assert!(coordinator.is_ready_to_exit());
    }

    /// Verifies external exit requests are intercepted while a `data_action` guard is active
    /// without blocking the holder's own internal cold-restart `begin_shutdown()` handoff.
    #[test]
    fn active_data_action_intercepts_external_exit_without_blocking_internal_cold_restart_handoff()
    {
        let coordinator = ExitCoordinator::default();
        let active_summary = RuntimeExitSummary {
            shutting_down: false,
            active_turns: vec![pamu_agent_runtime::model::ActiveTurnSummary {
                thread_id: uuid::Uuid::new_v4(),
                turn_id: uuid::Uuid::new_v4(),
                thread_title: Some("Running".into()),
                provider: "claude".into(),
                workspace_id: None,
                side_chat_parent_thread_id: None,
                status: pamu_provider_api::TurnStatus::Running,
                pending_requests: 0,
            }],
            ..RuntimeExitSummary::default()
        };

        // 1. Hold a data_action guard (e.g. snapshot export or restore prep).
        let guard = coordinator
            .try_begin_data_action()
            .expect("initial data action must be admitted");
        assert!(coordinator.is_data_action_active());
        assert_eq!(
            coordinator.evaluate_exit_request(RuntimeExitSummary::default(), true),
            ExitRequestDecision::DataActionInProgress
        );
        assert_eq!(
            coordinator.evaluate_exit_request(active_summary.clone(), true),
            ExitRequestDecision::DataActionInProgress
        );
        assert!(coordinator.begin_prompt().is_none());
        assert!(!coordinator.begin_external_shutdown());
        assert!(!coordinator.is_shutting_down());

        // 2. Dropping the guard restores normal external exit admission immediately.
        drop(guard);
        assert!(!coordinator.is_data_action_active());
        assert_eq!(
            coordinator.evaluate_exit_request(RuntimeExitSummary::default(), true),
            ExitRequestDecision::ShutdownImmediately
        );

        // 3. While an exit prompt is active, new data actions are rejected cleanly.
        let prompt_id = coordinator.begin_prompt().expect("prompt admitted");
        assert!(coordinator.try_begin_data_action().is_none());
        assert!(coordinator.cancel_prompt_for(prompt_id));

        // 4. Internal cold-restart/update handoff holds DataActionGuard and MUST still succeed in begin_shutdown().
        let restore_guard = coordinator
            .try_begin_data_action()
            .expect("restore data action admitted");
        assert!(!coordinator.begin_external_shutdown());
        assert!(
            coordinator.begin_shutdown(),
            "internal cold-restart handoff must not be blocked by its own data_action guard"
        );
        assert!(coordinator.is_shutting_down());
        assert_eq!(
            coordinator.evaluate_exit_request(RuntimeExitSummary::default(), true),
            ExitRequestDecision::AlreadyShuttingDown
        );
        drop(restore_guard);
    }

    // Verifies platform window close classification across macOS Dock hide and Windows/Linux closeToTray fallback.
    #[test]
    fn classifies_window_close_behavior_by_platform_and_fullscreen() {
        assert_eq!(
            classify_window_close(true, true, false, false),
            WindowCloseBehavior::LeaveFullScreen
        );
        assert_eq!(
            classify_window_close(true, false, false, false),
            WindowCloseBehavior::HideWindow
        );
        assert_eq!(
            classify_window_close(false, false, false, true),
            WindowCloseBehavior::RequestExit
        );
        assert_eq!(
            classify_window_close(false, true, false, true),
            WindowCloseBehavior::RequestExit
        );
        assert_eq!(
            classify_window_close(false, false, true, true),
            WindowCloseBehavior::HideWindow
        );
        // Tray-missing fallback: even with close_to_tray enabled, exit cleanly if tray failed to mount.
        assert_eq!(
            classify_window_close(false, false, true, false),
            WindowCloseBehavior::RequestExit
        );
    }

    // Verifies KeepAwakeTracker holds while turns are active, preserves the 60s grace window, and releases afterward.
    #[test]
    fn keep_awake_tracker_holds_during_active_turns_and_sixty_second_grace() {
        use std::time::{Duration, Instant};

        use super::super::keep_awake::{KEEP_AWAKE_GRACE_PERIOD, KeepAwakeTracker};

        let mut tracker = KeepAwakeTracker::default();
        let t0 = Instant::now();
        assert!(!tracker.evaluate(0, t0));
        assert!(tracker.evaluate(2, t0 + Duration::from_secs(1)));
        // Transitions to 0 active turns -> enters 60s grace window.
        let t_idle = t0 + Duration::from_secs(10);
        assert!(tracker.evaluate(0, t_idle));
        assert!(tracker.evaluate(0, t_idle + KEEP_AWAKE_GRACE_PERIOD - Duration::from_secs(1)));
        // A new active turn resets the grace window cleanly.
        assert!(tracker.evaluate(1, t_idle + Duration::from_secs(30)));
        let t_idle_2 = t_idle + Duration::from_secs(40);
        assert!(tracker.evaluate(0, t_idle_2));
        // Releases once the 60s grace deadline is reached.
        assert!(!tracker.evaluate(0, t_idle_2 + KEEP_AWAKE_GRACE_PERIOD));
        assert!(!tracker.evaluate(
            0,
            t_idle_2 + KEEP_AWAKE_GRACE_PERIOD + Duration::from_secs(5)
        ));
    }

    // Exercises OsSleepGuard active/release/shutdown transitions cleanly on the dedicated worker thread.
    #[tokio::test]
    async fn os_sleep_guard_transitions_and_shuts_down_cleanly() {
        use super::super::keep_awake::OsSleepGuard;

        let mut guard = OsSleepGuard::new("Pamu".to_string(), "win.buktal.pamu.test".to_string());
        guard.set_active(true).await;
        guard.set_active(false).await;
        guard.shutdown().await;
    }

    // Verifies ExitCoordinator gates exit with Prompt while only worktree creations are in flight.
    #[test]
    fn exit_coordinator_blocks_exit_while_worktree_creation_in_flight() {
        let coordinator = ExitCoordinator::default();
        let creation = pamu_agent_runtime::worktrees::ActiveWorktreeCreationSummary {
            operation_id: uuid::Uuid::new_v4(),
            workspace_id: uuid::Uuid::new_v4(),
            workspace_name: Some("Pamu".into()),
            branch_name: Some("pamu/deadbeef".into()),
            worktree_path: Some(r"D:\Worktrees\deadbeef\Pamu".into()),
        };

        let decision = coordinator.evaluate_exit_request(
            RuntimeExitSummary {
                shutting_down: false,
                active_turns: Vec::new(),
                pending_interactions: Vec::new(),
                active_worktree_creations: vec![creation.clone()],
                active_checkpoint_restores: Vec::new(),
                active_git_deliveries: Vec::new(),
                active_compactions: Vec::new(),
            },
            true,
        );
        let prompt_id = match decision {
            ExitRequestDecision::Prompt { prompt_id, summary } => {
                assert!(prompt_id >= 1);
                assert!(summary.active_turns.is_empty());
                assert!(summary.pending_interactions.is_empty());
                assert_eq!(summary.active_worktree_creations, vec![creation]);
                prompt_id
            }
            other => {
                panic!("expected Prompt for active worktree creation, got {other:?}")
            }
        };

        assert!(coordinator.cancel_prompt_for(prompt_id));
        assert_eq!(
            coordinator.evaluate_exit_request(RuntimeExitSummary::default(), true),
            ExitRequestDecision::ShutdownImmediately
        );
    }

    // Verifies ExitCoordinator gates exit with Prompt while only checkpoint restores are in flight.
    #[test]
    fn exit_coordinator_blocks_exit_while_checkpoint_restore_in_flight() {
        let coordinator = ExitCoordinator::default();
        let restore = pamu_agent_runtime::checkpoints::ActiveCheckpointRestoreSummary {
            tx_id: uuid::Uuid::new_v4(),
            thread_id: uuid::Uuid::new_v4(),
            thread_title: Some("Fix parser".into()),
            target_turn_id: uuid::Uuid::new_v4(),
            execution_root: r"C:\Users\dev\Projects\demo".into(),
            selected_file_count: 3,
        };

        let decision = coordinator.evaluate_exit_request(
            RuntimeExitSummary {
                shutting_down: false,
                active_turns: Vec::new(),
                pending_interactions: Vec::new(),
                active_worktree_creations: Vec::new(),
                active_checkpoint_restores: vec![restore.clone()],
                active_git_deliveries: Vec::new(),
                active_compactions: Vec::new(),
            },
            true,
        );
        let prompt_id = match decision {
            ExitRequestDecision::Prompt { prompt_id, summary } => {
                assert!(prompt_id >= 1);
                assert!(summary.active_turns.is_empty());
                assert!(summary.pending_interactions.is_empty());
                assert!(summary.active_worktree_creations.is_empty());
                assert_eq!(summary.active_checkpoint_restores, vec![restore]);
                prompt_id
            }
            other => {
                panic!("expected Prompt for active checkpoint restore, got {other:?}")
            }
        };

        assert!(coordinator.cancel_prompt_for(prompt_id));
        assert_eq!(
            coordinator.evaluate_exit_request(RuntimeExitSummary::default(), true),
            ExitRequestDecision::ShutdownImmediately
        );
    }

    // Verifies ExitCoordinator gates exit with Prompt while only remote Git deliveries are in flight.
    #[test]
    fn exit_coordinator_blocks_exit_while_git_delivery_in_flight() {
        let coordinator = ExitCoordinator::default();
        let delivery = pamu_agent_runtime::pull_requests::ActiveGitDeliverySummary {
            operation_id: "push-op-1".into(),
            kind: pamu_agent_runtime::pull_requests::GitDeliveryKind::Push,
            workspace_id: uuid::Uuid::new_v4(),
            workspace_name: Some("Pamu".into()),
            execution_root: r"C:\Users\dev\Projects\demo".into(),
            branch_name: Some("feat/remote-delivery".into()),
            remote_name: Some("origin".into()),
        };

        let decision = coordinator.evaluate_exit_request(
            RuntimeExitSummary {
                shutting_down: false,
                active_turns: Vec::new(),
                pending_interactions: Vec::new(),
                active_worktree_creations: Vec::new(),
                active_checkpoint_restores: Vec::new(),
                active_git_deliveries: vec![delivery.clone()],
                active_compactions: Vec::new(),
            },
            true,
        );
        let prompt_id = match decision {
            ExitRequestDecision::Prompt { prompt_id, summary } => {
                assert!(prompt_id >= 1);
                assert!(summary.active_turns.is_empty());
                assert!(summary.pending_interactions.is_empty());
                assert!(summary.active_worktree_creations.is_empty());
                assert!(summary.active_checkpoint_restores.is_empty());
                assert_eq!(summary.active_git_deliveries, vec![delivery]);
                prompt_id
            }
            other => {
                panic!("expected Prompt for active git delivery, got {other:?}")
            }
        };

        assert!(coordinator.cancel_prompt_for(prompt_id));
        assert_eq!(
            coordinator.evaluate_exit_request(RuntimeExitSummary::default(), true),
            ExitRequestDecision::ShutdownImmediately
        );
    }

    // Verifies idle exit summary allows immediate exit without confirmation prompts.
    #[test]
    fn exit_coordinator_handles_complete_blockers_and_allows_idle_exit() {
        let coordinator = ExitCoordinator::default();

        // Empty exit summary MUST NOT trigger confirmation.
        assert_eq!(
            coordinator.evaluate_exit_request(RuntimeExitSummary::default(), true),
            ExitRequestDecision::ShutdownImmediately
        );
    }

    // Verifies tracked lifecycle background tasks cancel cleanly via shutdown_token and drain before timeout.
    #[test]
    fn exit_coordinator_cancels_and_drains_tracked_background_tasks() {
        use std::sync::{
            Arc,
            atomic::{AtomicBool, Ordering},
        };

        let coordinator = ExitCoordinator::default();
        let token = coordinator.shutdown_token();
        let cancelled = Arc::new(AtomicBool::new(false));
        let cancelled_flag = Arc::clone(&cancelled);
        let (started_tx, started_rx) = std::sync::mpsc::channel();

        coordinator.track_background_task(async move {
            let _ = started_tx.send(());
            token.cancelled().await;
            cancelled_flag.store(true, Ordering::Release);
        });

        started_rx
            .recv_timeout(std::time::Duration::from_secs(2))
            .expect("tracked background task should start");
        assert!(!cancelled.load(Ordering::Acquire));

        tauri::async_runtime::block_on(
            coordinator.cancel_and_drain_background_tasks(std::time::Duration::from_secs(2)),
        );
        assert!(cancelled.load(Ordering::Acquire));
    }

    // Verifies `StreamSubscriptionRegistry<T>` rejects registrations after shutdown starts
    // without invoking `on_before_insert`, and drains tracked stream tasks cleanly on shutdown.
    #[test]
    fn stream_subscription_registry_rejects_shutdown_and_drains_tracked_tasks() {
        use std::sync::{
            Arc,
            atomic::{AtomicBool, Ordering},
        };
        use std::time::Duration;

        use pamu_agent_runtime::CommandFailureCode;
        use uuid::Uuid;

        use super::super::subscriptions::{
            TerminalSubscriptionMeta, TerminalSubscriptions, ThreadSubscriptions,
        };

        let exit = ExitCoordinator::default();
        let threads = ThreadSubscriptions::for_threads();
        let terminals = TerminalSubscriptions::for_terminals();

        let sub_id = Uuid::new_v4();
        let mut cancelled = threads.try_register(&exit, sub_id, (), || Ok(())).unwrap();

        let drained = Arc::new(AtomicBool::new(false));
        let drained_flag = Arc::clone(&drained);
        let threads_clone = threads.clone();
        let shutdown_token = exit.shutdown_token();
        let (started_tx, started_rx) = std::sync::mpsc::channel();
        exit.track_background_task(async move {
            let _ = started_tx.send(());
            tokio::select! {
                _ = &mut cancelled => {}
                _ = shutdown_token.cancelled() => {}
            }
            threads_clone.finish(sub_id);
            drained_flag.store(true, Ordering::Release);
        });
        started_rx
            .recv_timeout(Duration::from_secs(2))
            .expect("tracked subscription forwarder should start");

        assert!(exit.begin_shutdown());

        // Reject both thread and terminal registrations during shutdown without running callbacks.
        let callback_ran = Arc::new(AtomicBool::new(false));
        let cb_flag = Arc::clone(&callback_ran);
        let err = threads
            .try_register(&exit, Uuid::new_v4(), (), move || {
                cb_flag.store(true, Ordering::Release);
                Ok(())
            })
            .expect_err("thread subscription must fail once shutdown begins");
        assert_eq!(err.envelope().code, CommandFailureCode::HostCommandFailed);
        assert!(!callback_ran.load(Ordering::Acquire));

        let term_err = terminals
            .try_register(
                &exit,
                Uuid::new_v4(),
                TerminalSubscriptionMeta {
                    terminal_id: Uuid::new_v4(),
                    hub_subscription_id: Uuid::new_v4(),
                },
                || Ok(()),
            )
            .expect_err("terminal subscription must fail once shutdown begins");
        assert_eq!(
            term_err.envelope().code,
            CommandFailureCode::HostCommandFailed
        );

        threads.cancel_all();
        tauri::async_runtime::block_on(
            exit.cancel_and_drain_background_tasks(Duration::from_secs(2)),
        );
        assert!(drained.load(Ordering::Acquire));
        assert!(threads.cancel(sub_id).unwrap().is_none());
    }

    /// Verifies `StreamSubscriptionRegistry::try_register` drops its internal mutex BEFORE
    /// invoking `on_reserved` (so concurrent `try_register`/`cancel` never deadlock on slow
    /// `Channel::send` IPC) and rolls back only its own reserved slot token on failure.
    #[test]
    fn subscription_try_register_runs_snapshot_callback_lock_free_and_rolls_back_on_error() {
        use pamu_agent_runtime::CommandFailureCode;
        use uuid::Uuid;

        use crate::lifecycle::subscriptions::ThreadSubscriptions;

        let exit = ExitCoordinator::default();
        let threads = ThreadSubscriptions::for_threads();
        let primary_id = Uuid::new_v4();
        let sibling_id = Uuid::new_v4();

        // 1. Inside `on_reserved`, the registry mutex must NOT be held: registering a sibling ID
        //    and rejecting a duplicate of the reserved `primary_id` must succeed without deadlock.
        let threads_inside = threads.clone();
        let exit_inside = ExitCoordinator::default();
        let err = threads
            .try_register(&exit, primary_id, (), move || {
                // Sibling registration must acquire the lock immediately without blocking.
                let _sibling_rx = threads_inside
                    .try_register(&exit_inside, sibling_id, (), || Ok(()))
                    .expect("sibling try_register must not deadlock while snapshot sends");
                // Reserved primary_id is already visible so duplicate registration fails fast.
                let dup_err = threads_inside
                    .try_register(&exit_inside, primary_id, (), || Ok(()))
                    .expect_err("duplicate registration of reserved slot must fail");
                assert_eq!(
                    dup_err.envelope().code,
                    CommandFailureCode::SubscriptionConflict
                );
                // Return error to trigger slot rollback.
                Err(crate::commands::HostCommandError::host(
                    CommandFailureCode::HostCommandFailed,
                    pamu_agent_runtime::diagnostics::stage::HOST,
                    "simulated channel send failure",
                ))
            })
            .expect_err("failed snapshot send must return error");
        assert_eq!(err.envelope().code, CommandFailureCode::HostCommandFailed);

        // After rollback, `primary_id` is freed while `sibling_id` remains active.
        assert!(threads.cancel(primary_id).unwrap().is_none());
        assert!(threads.cancel(sibling_id).unwrap().is_some());

        // 2. If `primary_id` was cancelled and re-registered while a failing `on_reserved` ran,
        //    rolling back the old failed slot must NOT remove the newer re-registered slot.
        let re_id = Uuid::new_v4();
        let threads_re = threads.clone();
        let exit_re = ExitCoordinator::default();
        let _ = threads.try_register(&exit, re_id, (), move || {
            assert!(threads_re.cancel(re_id).unwrap().is_some());
            let _replacement = threads_re
                .try_register(&exit_re, re_id, (), || Ok(()))
                .expect("re-registering cancelled slot must succeed");
            Err(crate::commands::HostCommandError::host(
                CommandFailureCode::HostCommandFailed,
                pamu_agent_runtime::diagnostics::stage::HOST,
                "stale send failed after replacement",
            ))
        });
        assert!(
            threads.cancel(re_id).unwrap().is_some(),
            "rollback of stale token must preserve the newer re-registered slot"
        );
    }

    // Verifies `forward_broadcast_stream` invokes the resync callback on `RecvError::Lagged(skipped)`
    // instead of silently dropping, continues forwarding subsequent events, and exits cleanly on shutdown.
    #[tokio::test]
    async fn forward_broadcast_stream_triggers_resync_on_lag_and_continues() {
        use std::sync::{Arc, Mutex};
        use std::time::Duration;

        use tokio::sync::broadcast;
        use tokio_util::sync::CancellationToken;

        use super::super::subscriptions::forward_broadcast_stream;

        let (tx, rx) = broadcast::channel::<u32>(2);
        let shutdown = CancellationToken::new();
        let emitted = Arc::new(Mutex::new(Vec::<u32>::new()));
        let lagged_counts = Arc::new(Mutex::new(Vec::<u64>::new()));

        // Overflow the capacity-2 buffer before the forwarder polls to force `RecvError::Lagged(3)`.
        for value in 1..=5 {
            let _ = tx.send(value);
        }

        let emitted_clone = Arc::clone(&emitted);
        let lagged_clone = Arc::clone(&lagged_counts);
        let shutdown_clone = shutdown.clone();
        let handle = tokio::spawn(async move {
            forward_broadcast_stream(
                "test-broadcast",
                rx,
                shutdown_clone,
                move |item| {
                    emitted_clone.lock().unwrap().push(item);
                },
                move |skipped| {
                    let lagged = Arc::clone(&lagged_clone);
                    async move {
                        lagged.lock().unwrap().push(skipped);
                    }
                },
            )
            .await;
        });

        let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
        while tokio::time::Instant::now() < deadline {
            if !lagged_counts.lock().unwrap().is_empty() && emitted.lock().unwrap().contains(&5) {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        assert_eq!(*lagged_counts.lock().unwrap(), vec![3]);
        assert!(emitted.lock().unwrap().contains(&5));

        // Live events after lag recovery continue flowing normally.
        let _ = tx.send(6);
        let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
        while tokio::time::Instant::now() < deadline {
            if emitted.lock().unwrap().contains(&6) {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        assert!(emitted.lock().unwrap().contains(&6));

        shutdown.cancel();
        tokio::time::timeout(Duration::from_secs(2), handle)
            .await
            .expect("broadcast forwarder must stop promptly on shutdown")
            .unwrap();
    }
}

mod local_logs_tests {
    use std::{
        fs::File,
        time::{Duration, SystemTime},
    };

    use super::super::local_logs::*;

    /// Removes expired logs while keeping fresh archives (including slightly-over-5MiB rotations) and unrelated files.
    #[test]
    fn startup_sweep_expires_owned_logs_and_preserves_unrelated_files() {
        let directory = tempfile::tempdir().unwrap();
        let now = SystemTime::now();
        let old = now - RETENTION - Duration::from_secs(1);
        for name in ["pamu.log", "pamu_old.log", "unrelated.log"] {
            File::create(directory.path().join(name))
                .unwrap()
                .set_modified(old)
                .unwrap();
        }
        let fresh_rotated = File::create(directory.path().join("pamu_fresh.log")).unwrap();
        fresh_rotated.set_len(MAX_FILE_BYTES + 256).unwrap();
        fresh_rotated.set_modified(now).unwrap();

        sweep(directory.path(), now).unwrap();
        assert!(!directory.path().join("pamu.log").exists());
        assert!(directory.path().join("unrelated.log").exists());
        assert!(directory.path().join("pamu_fresh.log").exists());
        assert!(!directory.path().join("pamu_old.log").exists());
    }

    /// Retains archives right at the ~50 MiB budget and prunes the oldest archive once exceeded.
    #[test]
    fn trims_oldest_archives_when_total_exceeds_budget() {
        let directory = tempfile::tempdir().unwrap();
        let now = SystemTime::now();
        let chunk = MAX_TOTAL_BYTES / 5;
        for index in 0..5 {
            let file = File::create(directory.path().join(format!("pamu_{index}.log"))).unwrap();
            file.set_len(chunk).unwrap();
            file.set_modified(now - Duration::from_secs((10 - index) as u64))
                .unwrap();
        }

        // At exact budget: all 5 archives remain.
        sweep(directory.path(), now).unwrap();
        assert!(directory.path().join("pamu_0.log").exists());

        // Pushing over the budget trims the oldest archive (`pamu_0.log`) while keeping newer ones.
        let active = File::create(directory.path().join("pamu.log")).unwrap();
        active.set_len(1024).unwrap();
        active.set_modified(now).unwrap();

        sweep(directory.path(), now).unwrap();
        assert!(!directory.path().join("pamu_0.log").exists());
        assert!(directory.path().join("pamu_4.log").exists());
        assert!(directory.path().join("pamu.log").exists());
    }
}

mod notification_click_tests {
    use uuid::Uuid;

    use super::super::startup::{
        NOTIFICATION_THREAD_ID_KEY, NOTIFICATION_WORKSPACE_ID_KEY,
        orchestration::extract_notification_click_target,
    };

    #[test]
    fn extracts_valid_thread_and_workspace_uuids_from_notification_action_payload() {
        let tid = Uuid::new_v4();
        let wid = Uuid::new_v4();
        let full: tauri_plugin_notification::ActionPerformed =
            serde_json::from_value(serde_json::json!({
                "actionId": "tap",
                "notification": {
                    "id": 1,
                    "extra": {
                        NOTIFICATION_THREAD_ID_KEY: tid.to_string(),
                        NOTIFICATION_WORKSPACE_ID_KEY: wid.to_string()
                    }
                }
            }))
            .unwrap();
        let target = extract_notification_click_target(&full).unwrap();
        assert_eq!(target.thread_id, tid);
        assert_eq!(target.workspace_id, Some(wid));

        let thread_only: tauri_plugin_notification::ActionPerformed =
            serde_json::from_value(serde_json::json!({
                "actionId": "tap",
                "notification": {
                    "id": 2,
                    "extra": {
                        NOTIFICATION_THREAD_ID_KEY: tid.to_string(),
                        NOTIFICATION_WORKSPACE_ID_KEY: "not-a-uuid"
                    }
                }
            }))
            .unwrap();
        let partial = extract_notification_click_target(&thread_only).unwrap();
        assert_eq!(partial.thread_id, tid);
        assert_eq!(partial.workspace_id, None);

        let missing: tauri_plugin_notification::ActionPerformed =
            serde_json::from_value(serde_json::json!({
                "actionId": "tap",
                "notification": { "id": 3 }
            }))
            .unwrap();
        assert!(extract_notification_click_target(&missing).is_none());

        let invalid_tid: tauri_plugin_notification::ActionPerformed =
            serde_json::from_value(serde_json::json!({
                "actionId": "tap",
                "notification": {
                    "id": 4,
                    "extra": { NOTIFICATION_THREAD_ID_KEY: "invalid" }
                }
            }))
            .unwrap();
        assert!(extract_notification_click_target(&invalid_tid).is_none());
    }

    /// Verifies `BoundedResyncCache` replays every active key on broadcast lag, increments
    /// revisions across repeated lags, and evicts least-recently-used keys past `MAX_CACHED_RESYNC_KEYS`.
    #[tokio::test]
    async fn bounded_resync_cache_preserves_multi_key_lag_resync_and_enforces_lru_cap() {
        use std::sync::{Arc, Mutex};
        use tokio::sync::broadcast;
        use tokio_util::sync::CancellationToken;

        use super::super::subscriptions::{
            BoundedResyncCache, MAX_CACHED_RESYNC_KEYS, forward_broadcast_stream,
        };

        let mut cache = BoundedResyncCache::new(MAX_CACHED_RESYNC_KEYS);
        for idx in 0..(MAX_CACHED_RESYNC_KEYS + 5) {
            cache.record(format!("root-{idx}"), idx as u64);
        }
        let retained = cache.collect_resync_events(|v| v);
        assert_eq!(retained.len(), MAX_CACHED_RESYNC_KEYS);
        assert!(!retained.contains(&0));
        assert!(!retained.contains(&4));
        assert!(retained.contains(&5));
        assert!(retained.contains(&(MAX_CACHED_RESYNC_KEYS as u64 + 4)));

        // Exercise `forward_broadcast_stream` with a tiny broadcast queue so `RecvError::Lagged` fires.
        let (tx, rx) = broadcast::channel::<(String, u64)>(2);
        let shutdown = CancellationToken::new();
        let cache = Arc::new(Mutex::new(BoundedResyncCache::new(MAX_CACHED_RESYNC_KEYS)));
        let resynced = Arc::new(Mutex::new(Vec::<(String, u64)>::new()));
        {
            let mut guard = cache.lock().unwrap();
            guard.record("ws-a".into(), ("ws-a".into(), 10));
            guard.record("ws-b".into(), ("ws-b".into(), 20));
        }
        // Overflow capacity=2 channel before forwarder polls so receiver gets `Lagged`.
        for rev in 1..=5 {
            let _ = tx.send(("ws-c".into(), rev));
        }
        drop(tx);

        let cache_for_emit = Arc::clone(&cache);
        let cache_for_lag = Arc::clone(&cache);
        let resynced_for_lag = Arc::clone(&resynced);
        forward_broadcast_stream(
            "test-multi-key",
            rx,
            shutdown,
            move |(key, rev)| {
                cache_for_emit
                    .lock()
                    .unwrap()
                    .record(key.clone(), (key, rev));
            },
            move |_skipped| {
                let events = cache_for_lag
                    .lock()
                    .unwrap()
                    .collect_resync_events(|(key, rev)| (key, rev.saturating_add(1)));
                resynced_for_lag.lock().unwrap().extend(events);
                async {}
            },
        )
        .await;

        let replayed = resynced.lock().unwrap().clone();
        assert!(
            replayed.contains(&("ws-a".into(), 11)),
            "ws-a must be resynced with incremented revision; got {replayed:?}"
        );
        assert!(
            replayed.contains(&("ws-b".into(), 21)),
            "ws-b must be resynced with incremented revision; got {replayed:?}"
        );
        // Second lag cycle increments from the updated snapshots (11 -> 12, 21 -> 22).
        let second = cache
            .lock()
            .unwrap()
            .collect_resync_events(|(key, rev)| (key, rev.saturating_add(1)));
        assert!(second.contains(&("ws-a".into(), 12)));
        assert!(second.contains(&("ws-b".into(), 22)));
    }

    /// Verifies `BoundedActiveThreadTracker` enforces `MAX_TRACKED_ACTIVE_THREADS` by evicting oldest entries.
    #[test]
    fn active_thread_tracker_evicts_oldest_beyond_cap() {
        use super::super::subscriptions::{BoundedActiveThreadTracker, MAX_TRACKED_ACTIVE_THREADS};
        use std::collections::HashSet;

        let mut tracker = BoundedActiveThreadTracker::new(MAX_TRACKED_ACTIVE_THREADS);
        let ws = Uuid::new_v4();
        let parent = Uuid::new_v4();
        let first = Uuid::new_v4();
        tracker.mark_running(first, Some(ws), Some(parent));
        let mut last = first;
        for _ in 0..MAX_TRACKED_ACTIVE_THREADS {
            last = Uuid::new_v4();
            tracker.mark_running(last, Some(ws), None);
        }
        assert_eq!(tracker.context(&first).workspace_id, None);
        assert_eq!(tracker.context(&first).side_chat_parent_thread_id, None);
        assert_eq!(tracker.context(&last).workspace_id, Some(ws));
        assert_eq!(tracker.context(&last).side_chat_parent_thread_id, None);
        let stale = tracker.drain_stale(&HashSet::new());
        assert_eq!(stale.len(), MAX_TRACKED_ACTIVE_THREADS);
    }
}

mod auto_archive_scheduler_tests {
    use pamu_agent_runtime::RuntimeBuilder;

    use super::super::auto_archive::run_auto_archive_pass;
    use crate::host_store::settings::SettingsStore;

    /// Verifies `run_auto_archive_pass` skips sweeping while disabled and executes cleanly when enabled.
    #[tokio::test]
    async fn skips_when_disabled_and_runs_when_enabled() {
        let dir = tempfile::tempdir().unwrap();
        let settings = SettingsStore::load(dir.path()).unwrap();
        let runtime = RuntimeBuilder::new(dir.path().join("agent.sqlite3"), [])
            .build()
            .unwrap();

        let now_ms = 1_800_000_000_000_i64;
        assert!(!settings.current().auto_archive_enabled);
        let disabled_ids = run_auto_archive_pass(&settings, &runtime, now_ms)
            .await
            .unwrap();
        assert!(disabled_ids.is_empty());

        settings
            .update(|s| {
                s.auto_archive_enabled = true;
                s.auto_archive_after_days = 7;
            })
            .unwrap();
        let enabled_ids = run_auto_archive_pass(&settings, &runtime, now_ms)
            .await
            .unwrap();
        assert!(enabled_ids.is_empty());
    }
}

mod lifecycle_health_and_exit_tests {
    use std::time::Duration;

    use pamu_agent_runtime::model::RuntimeExitSummary;

    use super::super::exit::ExitCoordinator;
    use super::super::exit::coordinator::ExitRequestDecision;
    use super::super::startup::Startup;

    /// Verifies reversible UI health transitions: Waiting -> Fallback -> Ready -> Fallback -> Ready.
    #[test]
    fn startup_ui_health_transitions_reversibly_between_ready_and_fallback() {
        let initial_crash = Startup::default();
        assert!(initial_crash.mark_fallback());
        assert!(!initial_crash.is_ready());
        assert!(!initial_crash.mark_fallback());
        assert_eq!(initial_crash.mark_ready(), Ok(false));
        assert!(initial_crash.is_ready());

        let startup = Startup::default();
        assert!(!startup.is_ready());
        assert_eq!(startup.mark_ready(), Ok(true));
        assert!(startup.is_ready());
        assert!(startup.mark_fallback());
        assert!(!startup.is_ready());
        assert!(!startup.mark_fallback());
        assert_eq!(startup.mark_ready(), Ok(false));
        assert!(startup.is_ready());
        assert!(startup.mark_failed(false).is_some());
        assert!(startup.mark_ready().is_err());
    }

    /// Verifies ExitCoordinator routes pending work with unready UI to NativePrompt and honors ACKs.
    #[tokio::test]
    async fn exit_coordinator_handles_native_fallback_and_async_acks() {
        let coordinator = ExitCoordinator::default();
        let mut summary = RuntimeExitSummary::default();
        summary.active_worktree_creations.push(
            pamu_agent_runtime::worktrees::ActiveWorktreeCreationSummary {
                operation_id: uuid::Uuid::new_v4(),
                workspace_id: uuid::Uuid::new_v4(),
                workspace_name: Some("Pamu".into()),
                branch_name: Some("pamu/deadbeef".into()),
                worktree_path: Some(r"D:\Worktrees\deadbeef\Pamu".into()),
            },
        );
        let prompt_id = match coordinator.evaluate_exit_request(summary.clone(), false) {
            ExitRequestDecision::NativePrompt { prompt_id, .. } => prompt_id,
            other => panic!("expected NativePrompt, got {other:?}"),
        };
        assert_eq!(prompt_id, 1);
        assert!(coordinator.is_prompting());
        assert!(coordinator.is_prompting_id(prompt_id));
        assert!(matches!(
            coordinator.evaluate_exit_request(summary, false),
            ExitRequestDecision::AlreadyPrompting
        ));

        // Stale prompt ID ACK must be ignored while the active prompt ID ACKs cleanly.
        assert!(!coordinator.ack_exit_prompt(prompt_id + 99));
        assert!(
            !coordinator
                .wait_for_exit_prompt_ack(Duration::from_millis(20))
                .await
        );
        assert!(coordinator.ack_exit_prompt(prompt_id));
        assert!(
            coordinator
                .wait_for_exit_prompt_ack(Duration::from_millis(50))
                .await
        );

        coordinator.reset_draft_flush_ack();
        assert!(
            !coordinator
                .wait_for_draft_flush(Duration::from_millis(20))
                .await
        );
        coordinator.ack_draft_flush();
        assert!(
            coordinator
                .wait_for_draft_flush(Duration::from_millis(50))
                .await
        );
    }

    /// Verifies monotonic exit `prompt_id` guards stale ACK/cancel/confirm/handoff races and
    /// rejects unsolicited confirmations when no prompt is active.
    #[tokio::test]
    async fn exit_prompt_monotonic_id_prevents_stale_confirm_cancel_and_handoff_races() {
        use super::super::exit::coordinator::{
            EXIT_PROMPT_ACK_BUDGET, EXIT_PROMPT_HIDDEN_WAKE_ACK_BUDGET, exit_prompt_ack_budget,
        };

        // Hidden-window wakeup widens ACK budget beyond the normal visible budget.
        assert_eq!(exit_prompt_ack_budget(false), EXIT_PROMPT_ACK_BUDGET);
        assert_eq!(
            exit_prompt_ack_budget(true),
            EXIT_PROMPT_HIDDEN_WAKE_ACK_BUDGET
        );
        assert!(exit_prompt_ack_budget(true) > exit_prompt_ack_budget(false));

        let coordinator = ExitCoordinator::default();
        // Unsolicited confirm while IDLE must be rejected without starting shutdown.
        assert!(!coordinator.is_prompting());
        assert!(!coordinator.try_confirm_prompt(1));
        assert!(!coordinator.is_shutting_down());

        // Start prompt #1 and simulate ACK timeout handoff to native dialog (#2).
        let webview_id = coordinator.begin_prompt().expect("prompt 1");
        assert_eq!(webview_id, 1);
        let native_id = coordinator
            .handoff_prompt_to_native(webview_id)
            .expect("native handoff allocates prompt 2");
        assert_eq!(native_id, 2);
        assert!(!coordinator.is_prompting_id(webview_id));
        assert!(coordinator.is_prompting_id(native_id));

        // Late WebView ACK, cancel, or confirm carrying prompt #1 must all be rejected.
        assert!(!coordinator.ack_exit_prompt(webview_id));
        assert!(!coordinator.cancel_prompt_for(webview_id));
        assert!(!coordinator.try_confirm_prompt(webview_id));
        assert!(coordinator.is_prompting_id(native_id));
        assert!(!coordinator.is_shutting_down());

        // Native Stay cancels prompt #2; next prompt allocates monotonic ID #3.
        assert!(coordinator.cancel_prompt_for(native_id));
        assert!(!coordinator.is_prompting());
        assert!(!coordinator.try_confirm_prompt(native_id));

        let third_id = coordinator.begin_prompt().expect("prompt 3");
        assert_eq!(third_id, 3);
        assert!(!coordinator.try_confirm_prompt(webview_id));
        assert!(!coordinator.try_confirm_prompt(native_id));
        assert!(coordinator.try_confirm_prompt(third_id));
        assert!(coordinator.is_shutting_down());
        assert!(!coordinator.is_prompting());
        assert!(!coordinator.try_confirm_prompt(third_id));
    }

    /// Verifies platform tray availability classification across macOS, Windows, and Linux watcher states.
    #[test]
    fn tray_availability_classifies_macos_windows_and_linux_watcher_states() {
        use super::super::tray::resolve_tray_availability;

        // macOS relies on Dock residency rather than a tray icon.
        assert!(!resolve_tray_availability(true, false, false, false, false));
        // Windows supports system tray unless mounting actually failed.
        assert!(resolve_tray_availability(false, false, false, false, false));
        assert!(resolve_tray_availability(false, false, true, false, false));
        assert!(!resolve_tray_availability(false, false, false, true, false));
        // Linux requires an active StatusNotifierWatcher host (or an already-mounted tray).
        assert!(!resolve_tray_availability(false, true, false, false, false));
        assert!(resolve_tray_availability(false, true, false, false, true));
        assert!(resolve_tray_availability(false, true, true, false, false));
    }

    /// Verifies macOS menu accelerators follow shortcut overrides, validate against Tauri's
    /// Accelerator parser, and clear to `None` while shortcut recording is paused.
    #[test]
    fn macos_menu_accelerators_follow_overrides_and_pause_during_recording() {
        use std::collections::BTreeMap;

        use pamu_agent_runtime::host_contracts::ShortcutBindingOverride;

        use super::super::window::{
            MacOsMenuAccelerators, format_macos_menu_accelerator, resolve_macos_menu_accelerators,
        };

        let empty = BTreeMap::new();
        assert_eq!(
            resolve_macos_menu_accelerators(&empty, false),
            MacOsMenuAccelerators {
                settings: Some("CmdOrCtrl+,".into()),
                quit: Some("CmdOrCtrl+Q".into()),
                toggle_sidebar: Some("CmdOrCtrl+B".into()),
            }
        );

        let mut overrides = BTreeMap::new();
        overrides.insert(
            "open-settings".into(),
            ShortcutBindingOverride {
                key: ";".into(),
                requires_mod: true,
                requires_alt: true,
                requires_shift: false,
            },
        );
        overrides.insert(
            "toggle-sidebar".into(),
            ShortcutBindingOverride {
                key: "b".into(),
                requires_mod: true,
                requires_alt: false,
                requires_shift: true,
            },
        );
        overrides.insert(
            "quit-app".into(),
            ShortcutBindingOverride {
                key: "F10".into(),
                requires_mod: false,
                requires_alt: false,
                requires_shift: false,
            },
        );
        let resolved = resolve_macos_menu_accelerators(&overrides, false);
        assert_eq!(
            resolved,
            MacOsMenuAccelerators {
                settings: Some("CmdOrCtrl+Alt+;".into()),
                quit: Some("F10".into()),
                toggle_sidebar: Some("CmdOrCtrl+Shift+B".into()),
            }
        );
        for (idx, accel) in [&resolved.settings, &resolved.quit, &resolved.toggle_sidebar]
            .into_iter()
            .enumerate()
        {
            let text = accel.as_deref().expect("expected valid accelerator");
            let app = tauri::test::mock_builder()
                .build(tauri::test::mock_context(tauri::test::noop_assets()))
                .expect("build mock app");
            assert!(
                tauri::menu::MenuItem::with_id(
                    &app,
                    format!("item-{idx}"),
                    "Label",
                    true,
                    Some(text)
                )
                .is_ok(),
                "generated accelerator must be accepted by Tauri MenuItem: {text}"
            );
        }

        // Recording mode pauses all custom native menu accelerators.
        assert_eq!(
            resolve_macos_menu_accelerators(&overrides, true),
            MacOsMenuAccelerators {
                settings: None,
                quit: None,
                toggle_sidebar: None,
            }
        );

        // Unsupported/unrepresentable keys gracefully omit the accelerator instead of failing menu construction.
        assert_eq!(
            format_macos_menu_accelerator(&ShortcutBindingOverride {
                key: "UnsupportedKey".into(),
                requires_mod: true,
                requires_alt: false,
                requires_shift: false,
            }),
            None
        );
    }
}

mod background_and_cli_lifecycle_tests {
    use std::{
        sync::{
            Arc,
            atomic::{AtomicBool, Ordering},
        },
        time::{Duration, Instant},
    };

    use pamu_agent_runtime::{CommandFailureCode, StorageFailureKind};
    use tokio_util::sync::CancellationToken;
    use uuid::Uuid;

    use super::super::{
        autostart::{
            InitialWindowAction, resolve_initial_window_action, should_mount_startup_tray,
        },
        cli::{
            AUTOSTART_FLAG, BACKGROUND_FLAG, CliWorkspacePathError, DeepLinkArg, DesktopLaunchMode,
            LaunchCommand, MCP_SUBCOMMAND, SingleInstanceAction, classify_single_instance_args,
            classify_single_instance_args_for_scheme, is_cli_network_path, parse_launch_args,
            parse_launch_args_for_scheme, resolve_cli_workspace_path,
        },
        idle_exit::{
            HEADLESS_IDLE_EXIT_TIMEOUT, HeadlessIdleDecision, HeadlessIdleSnapshot,
            HeadlessIdleTracker, MacOsDockPolicy, desired_macos_dock_policy,
            run_headless_idle_loop,
        },
        native_failure::StartupStorageFailure,
        startup::{
            HostStartupError, HostStartupErrorKind, Startup, storage::open_storage_at_with_secrets,
        },
    };
    use crate::host_store::secrets::{InstanceSecretStore, MasterKeyProvider, SecretStoreError};

    /// Master key provider stub returning a deterministic `SecretStoreError` for background fault tests.
    struct FailingKeyProvider {
        error: fn() -> SecretStoreError,
    }

    impl MasterKeyProvider for FailingKeyProvider {
        fn load_key(&self) -> Result<Option<[u8; 32]>, SecretStoreError> {
            Err((self.error)())
        }

        fn store_key(&self, _key: &[u8; 32]) -> Result<(), SecretStoreError> {
            Err((self.error)())
        }

        fn delete_key(&self) -> Result<(), SecretStoreError> {
            Err((self.error)())
        }
    }

    /// Verifies early single-binary CLI parsing dispatches `mcp` before desktop flags and
    /// strictly separates `Foreground`, `--autostart`, `--background`, positional paths, and post-`--` arguments.
    #[test]
    fn early_cli_dispatch_separates_mcp_subcommand_and_background_flag() {
        let desktop = |mode, workspace: Option<&str>| LaunchCommand::Desktop {
            mode,
            workspace_arg: workspace.map(String::from),
            deep_link: None,
        };
        assert_eq!(
            parse_launch_args(["pamu"]),
            desktop(DesktopLaunchMode::Foreground, None)
        );
        assert_eq!(
            parse_launch_args(["pamu", "."]),
            desktop(DesktopLaunchMode::Foreground, Some("."))
        );
        assert_eq!(
            parse_launch_args(["pamu", "-psn_0_12345", "/tmp/project"]),
            desktop(DesktopLaunchMode::Foreground, Some("/tmp/project"))
        );
        assert_eq!(
            parse_launch_args(["pamu", AUTOSTART_FLAG]),
            desktop(DesktopLaunchMode::Autostart, None)
        );
        // Explicit positional directory overrides silent `--autostart` mode to foreground.
        assert_eq!(
            parse_launch_args(["pamu", AUTOSTART_FLAG, "."]),
            desktop(DesktopLaunchMode::Foreground, Some("."))
        );
        assert_eq!(
            parse_launch_args(["pamu", "-psn_0_12345", AUTOSTART_FLAG]),
            desktop(DesktopLaunchMode::Autostart, None)
        );
        assert_eq!(
            parse_launch_args(["pamu", "--", AUTOSTART_FLAG]),
            desktop(DesktopLaunchMode::Foreground, Some(AUTOSTART_FLAG))
        );
        assert_eq!(
            parse_launch_args(["pamu", BACKGROUND_FLAG]),
            desktop(DesktopLaunchMode::BackgroundMcp, None)
        );
        assert_eq!(
            parse_launch_args(["pamu", "-psn_0_12345", BACKGROUND_FLAG]),
            desktop(DesktopLaunchMode::BackgroundMcp, None)
        );
        assert_eq!(
            parse_launch_args(["pamu", "--", BACKGROUND_FLAG]),
            desktop(DesktopLaunchMode::Foreground, Some(BACKGROUND_FLAG))
        );
        assert_eq!(
            parse_launch_args(["pamu", MCP_SUBCOMMAND]),
            LaunchCommand::McpBridge { args: Vec::new() }
        );
        assert_eq!(
            parse_launch_args([
                "pamu",
                MCP_SUBCOMMAND,
                "--http-proxy",
                "http://127.0.0.1:41234/mcp"
            ]),
            LaunchCommand::McpBridge {
                args: vec!["--http-proxy".into(), "http://127.0.0.1:41234/mcp".into()],
            }
        );
        assert_eq!(
            parse_launch_args(["pamu", MCP_SUBCOMMAND, "--stdio", BACKGROUND_FLAG]),
            LaunchCommand::McpBridge {
                args: vec!["--stdio".into(), BACKGROUND_FLAG.into()],
            }
        );
    }

    /// Verifies protocol argv parsing enforces single-URL scheme matching and blocks argv injection
    /// (extra CLI flags, secondary paths, duplicate URLs, or cross-build schemes) while redacting queries.
    #[test]
    fn deep_link_argv_parsing_blocks_flag_injection_and_enforces_scheme_isolation() {
        let tid = Uuid::new_v4();
        let release_url = format!("pamu://thread/{tid}");
        let dev_url = format!("pamu-dev://thread/{tid}");
        let sensitive_url = "pamu://new-thread?workspace=/secret/repo&prompt=top-secret-token#frag";

        assert_eq!(
            parse_launch_args_for_scheme(["pamu", &release_url], "pamu"),
            LaunchCommand::Desktop {
                mode: DesktopLaunchMode::Foreground,
                workspace_arg: None,
                deep_link: Some(DeepLinkArg::Raw(release_url.clone())),
            }
        );
        assert_eq!(
            parse_launch_args_for_scheme(["pamu", &dev_url], "pamu-dev"),
            LaunchCommand::Desktop {
                mode: DesktopLaunchMode::Foreground,
                workspace_arg: None,
                deep_link: Some(DeepLinkArg::Raw(dev_url.clone())),
            }
        );

        // Cross-build scheme mismatch is rejected.
        assert_eq!(
            parse_launch_args_for_scheme(["pamu", &dev_url], "pamu"),
            LaunchCommand::Desktop {
                mode: DesktopLaunchMode::Foreground,
                workspace_arg: None,
                deep_link: Some(DeepLinkArg::RejectedArgv {
                    redacted: dev_url.clone(),
                }),
            }
        );
        assert_eq!(
            parse_launch_args_for_scheme(["pamu", &release_url], "pamu-dev"),
            LaunchCommand::Desktop {
                mode: DesktopLaunchMode::Foreground,
                workspace_arg: None,
                deep_link: Some(DeepLinkArg::RejectedArgv {
                    redacted: release_url.clone(),
                }),
            }
        );

        // Extra flags or secondary arguments alongside a deep link are blocked as argv injection,
        // and redacted diagnostics never retain query strings or fragments.
        for injected in [
            vec!["pamu", sensitive_url, "--background"],
            vec!["pamu", "--autostart", sensitive_url],
            vec!["pamu", sensitive_url, "/tmp/other"],
            vec!["pamu", sensitive_url, &release_url],
            vec!["pamu", "--", sensitive_url],
        ] {
            let parsed = parse_launch_args_for_scheme(injected.clone(), "pamu");
            match parsed {
                LaunchCommand::Desktop {
                    mode: DesktopLaunchMode::Foreground,
                    workspace_arg: None,
                    deep_link: Some(DeepLinkArg::RejectedArgv { redacted }),
                } => {
                    assert_eq!(redacted, "pamu://new-thread");
                    assert!(!redacted.contains("top-secret-token"));
                    assert!(!redacted.contains("/secret/repo"));
                    assert!(!redacted.contains("frag"));
                }
                other => panic!("expected RejectedArgv for {injected:?}, got {other:?}"),
            }

            let forwarded: Vec<String> = injected.into_iter().map(String::from).collect();
            assert_eq!(
                classify_single_instance_args_for_scheme(&forwarded, "pamu"),
                SingleInstanceAction::RejectDeepLink {
                    redacted: "pamu://new-thread".into(),
                }
            );
        }

        // Single valid deep link forwarded through single-instance opens cleanly.
        assert_eq!(
            classify_single_instance_args_for_scheme(&["pamu".into(), release_url.clone()], "pamu"),
            SingleInstanceAction::OpenDeepLink {
                raw_url: release_url.clone(),
            }
        );
        assert_eq!(
            classify_single_instance_args_for_scheme(std::slice::from_ref(&release_url), "pamu"),
            SingleInstanceAction::OpenDeepLink {
                raw_url: release_url,
            }
        );
    }

    /// Verifies non-ASCII malformed URI tokens never panic on UTF-8 byte boundaries during scheme matching.
    #[test]
    fn deep_link_argv_parsing_handles_non_ascii_uri_tokens_without_panicking() {
        for scheme in ["pamu", "pamu-dev"] {
            for malformed in ["pamu:中文", "ab://中文"] {
                let parsed = parse_launch_args_for_scheme(["pamu", malformed], scheme);
                assert!(
                    matches!(
                        parsed,
                        LaunchCommand::Desktop {
                            mode: DesktopLaunchMode::Foreground,
                            workspace_arg: None,
                            deep_link: Some(DeepLinkArg::RejectedArgv { .. }),
                        }
                    ),
                    "expected RejectedArgv for {malformed:?} under scheme {scheme}, got {parsed:?}"
                );
                let forwarded = vec!["pamu".to_string(), malformed.to_string()];
                assert!(matches!(
                    classify_single_instance_args_for_scheme(&forwarded, scheme),
                    SingleInstanceAction::RejectDeepLink { .. }
                ));
            }
        }

        // Valid prefix with non-ASCII path passes scheme check for `"pamu"`, and rejects cleanly for `"pamu-dev"`.
        assert_eq!(
            parse_launch_args_for_scheme(["pamu", "pamu://中文"], "pamu"),
            LaunchCommand::Desktop {
                mode: DesktopLaunchMode::Foreground,
                workspace_arg: None,
                deep_link: Some(DeepLinkArg::Raw("pamu://中文".into())),
            }
        );
        assert_eq!(
            classify_single_instance_args_for_scheme(
                &["pamu".into(), "pamu://中文".into()],
                "pamu"
            ),
            SingleInstanceAction::OpenDeepLink {
                raw_url: "pamu://中文".into(),
            }
        );
        assert!(matches!(
            parse_launch_args_for_scheme(["pamu", "pamu://中文"], "pamu-dev"),
            LaunchCommand::Desktop {
                mode: DesktopLaunchMode::Foreground,
                workspace_arg: None,
                deep_link: Some(DeepLinkArg::RejectedArgv { .. }),
            }
        ));
        assert!(matches!(
            classify_single_instance_args_for_scheme(
                &["pamu".into(), "pamu://中文".into()],
                "pamu-dev"
            ),
            SingleInstanceAction::RejectDeepLink { .. }
        ));
    }

    /// Verifies monotonic `peek`/`ack` deep-link queue survives StrictMode double-peeks, enforces
    /// `MAX_PENDING_DEEP_LINKS` drop-oldest bounds, and bypasses silent autostart on cold start.
    #[test]
    fn startup_deep_link_queue_supports_monotonic_peek_ack_bounds_and_silent_bypass() {
        use pamu_agent_runtime::{DeepLinkRoute, MAX_PENDING_DEEP_LINKS};

        let startup = Startup::default();
        startup.configure_launch_mode(DesktopLaunchMode::Autostart);
        let first_id = Uuid::new_v4();
        let second_id = Uuid::new_v4();

        let ev1 = startup.enqueue_deep_link(DeepLinkRoute::Thread {
            thread_id: first_id,
        });
        assert_eq!(ev1.seq, 1);
        assert!(startup.has_pending_activation());
        assert_eq!(
            resolve_initial_window_action(
                false,
                startup.launch_mode(),
                true,
                startup.has_pending_activation(),
                true,
                MacOsDockPolicy::Regular,
            ),
            InitialWindowAction::CreateMainWindow
        );

        let ev2 = startup.enqueue_deep_link(DeepLinkRoute::Thread {
            thread_id: second_id,
        });
        assert_eq!(ev2.seq, 2);

        // Repeated peeks never lose head (StrictMode double-effect safe).
        assert_eq!(startup.peek_pending_deep_link(), Some(ev1.clone()));
        assert_eq!(startup.peek_pending_deep_link(), Some(ev1.clone()));

        // Monotonic ack(1) advances to ev2; duplicate ack(1) is idempotent and preserves ev2.
        assert_eq!(startup.ack_pending_deep_link(1), Some(ev2.clone()));
        assert_eq!(startup.ack_pending_deep_link(1), Some(ev2.clone()));
        assert_eq!(startup.ack_pending_deep_link(2), None);
        assert_eq!(startup.peek_pending_deep_link(), None);

        // Overflow past MAX_PENDING_DEEP_LINKS drops oldest entries while preserving monotonic seq.
        let mut last_seq = 0u64;
        for idx in 0..(MAX_PENDING_DEEP_LINKS + 5) {
            let ev = startup.enqueue_deep_link(DeepLinkRoute::WorkspaceOpen {
                path: format!("/repo/item-{idx}"),
            });
            last_seq = ev.seq;
        }
        let oldest_retained = startup
            .peek_pending_deep_link()
            .expect("queue must retain newest MAX_PENDING_DEEP_LINKS items");
        assert_eq!(
            oldest_retained.seq,
            last_seq - (MAX_PENDING_DEEP_LINKS as u64) + 1
        );
        assert_eq!(startup.ack_pending_deep_link(last_seq), None);
    }

    /// Verifies deep-link diagnostic JSONL formatting strips `?query` and `#fragment` completely.
    #[test]
    fn deep_link_diagnostic_log_entry_never_records_query_or_fragment() {
        let run_id = Uuid::new_v4();
        let redacted = pamu_agent_runtime::redact_deep_link_for_log(
            "pamu://new-thread?workspace=C:\\Users\\secret\\repo&prompt=super-secret-prompt#anchor",
        );
        let kvs = [("stage", "activation"), ("deep_link", redacted.as_str())];
        let args = format_args!("已接收安全深链请求");
        let record = log::Record::builder()
            .level(log::Level::Info)
            .target(pamu_agent_runtime::diagnostics::LOG_TARGET)
            .key_values(&kvs)
            .args(args)
            .build();
        let entry = super::super::local_logs::format_log_record_json(
            "0.6.0",
            run_id,
            1_700_000_000_000,
            &record,
            &args,
        );
        let serialized = serde_json::to_string(&entry).unwrap();
        assert_eq!(entry["deep_link"], "pamu://new-thread");
        assert!(!serialized.contains("super-secret-prompt"));
        assert!(!serialized.contains("Users"));
        assert!(!serialized.contains("anchor"));
        assert!(!serialized.contains('?'));
        assert!(!serialized.contains('#'));
    }

    /// Verifies secondary single-instance invocations ignore `--background`, `--autostart`, and `mcp`
    /// while plain launches activate the window and `pamu .` / `<dir>` opens the workspace.
    #[test]
    fn single_instance_callback_ignores_background_and_activates_foreground() {
        let to_vec = |items: &[&str]| items.iter().map(|s| (*s).to_string()).collect::<Vec<_>>();

        assert_eq!(
            classify_single_instance_args(&to_vec(&["pamu", BACKGROUND_FLAG])),
            SingleInstanceAction::Ignore
        );
        assert_eq!(
            classify_single_instance_args(&to_vec(&[BACKGROUND_FLAG])),
            SingleInstanceAction::Ignore
        );
        assert_eq!(
            classify_single_instance_args(&to_vec(&["pamu", AUTOSTART_FLAG])),
            SingleInstanceAction::Ignore
        );
        assert_eq!(
            classify_single_instance_args(&to_vec(&[AUTOSTART_FLAG])),
            SingleInstanceAction::Ignore
        );
        assert_eq!(
            classify_single_instance_args(&to_vec(&["pamu", "--flag", BACKGROUND_FLAG])),
            SingleInstanceAction::Ignore
        );
        assert_eq!(
            classify_single_instance_args(&to_vec(&["pamu", "--flag", AUTOSTART_FLAG])),
            SingleInstanceAction::Ignore
        );
        assert_eq!(
            classify_single_instance_args(&to_vec(&["pamu", MCP_SUBCOMMAND])),
            SingleInstanceAction::Ignore
        );
        assert_eq!(
            classify_single_instance_args(&to_vec(&["pamu"])),
            SingleInstanceAction::ActivateMainWindow
        );
        assert_eq!(
            classify_single_instance_args(&[]),
            SingleInstanceAction::ActivateMainWindow
        );
        assert_eq!(
            classify_single_instance_args(&to_vec(&["pamu", "."])),
            SingleInstanceAction::OpenWorkspace {
                raw_path: ".".into(),
            }
        );
        assert_eq!(
            classify_single_instance_args(&to_vec(&["pamu", "./nested"])),
            SingleInstanceAction::OpenWorkspace {
                raw_path: "./nested".into(),
            }
        );
        assert_eq!(
            classify_single_instance_args(&to_vec(&["pamu", "--", "-dash-dir"])),
            SingleInstanceAction::OpenWorkspace {
                raw_path: "-dash-dir".into(),
            }
        );
        assert_eq!(
            classify_single_instance_args(&to_vec(&["pamu", "--", BACKGROUND_FLAG])),
            SingleInstanceAction::OpenWorkspace {
                raw_path: BACKGROUND_FLAG.into(),
            }
        );
        assert_eq!(
            classify_single_instance_args(&to_vec(&["pamu", "--", AUTOSTART_FLAG])),
            SingleInstanceAction::OpenWorkspace {
                raw_path: AUTOSTART_FLAG.into(),
            }
        );
    }

    /// Verifies CLI workspace path resolution handles `.` and relative directories against caller `cwd`,
    /// strictly rejects UNC/SMB/automounter network paths before `stat`, and rejects missing or file paths.
    #[test]
    fn cli_workspace_path_resolution_accepts_local_dirs_and_rejects_network_missing_and_files() {
        let dir = tempfile::tempdir().unwrap();
        let nested = dir.path().join("project-a");
        std::fs::create_dir_all(&nested).unwrap();
        let file = nested.join("README.md");
        std::fs::write(&file, "hello").unwrap();

        let canonical_root = dunce::canonicalize(dir.path()).unwrap();
        let canonical_nested = dunce::canonicalize(&nested).unwrap();

        // `.` resolves against forwarded caller `cwd`.
        assert_eq!(
            resolve_cli_workspace_path(".", Some(dir.path())).unwrap(),
            canonical_root
        );
        assert_eq!(
            resolve_cli_workspace_path("project-a", Some(dir.path())).unwrap(),
            canonical_nested
        );
        assert_eq!(
            resolve_cli_workspace_path("./project-a", Some(dir.path())).unwrap(),
            canonical_nested
        );
        assert_eq!(
            resolve_cli_workspace_path(&nested.to_string_lossy(), None).unwrap(),
            canonical_nested
        );

        // UNC, SMB, Windows device namespace, and Unix `/net/...` network paths are rejected before stat.
        for network in [
            r"\\server\share",
            r"\\server\share\repo",
            "//server/share",
            "//server/share/repo",
            r"\\?\UNC\server\share",
            r"\\.\GLOBALROOT\Device\LanmanRedirector\server\share",
            "/net",
            "/Net",
            "/NET",
            "/net/fileserver/repo",
            "/Net/attacker/share",
            "/NET/share",
            r"/net\share",
        ] {
            assert!(is_cli_network_path(network), "expected network: {network}");
            assert_eq!(
                resolve_cli_workspace_path(network, Some(dir.path())),
                Err(CliWorkspacePathError::NetworkPath),
                "network path must be rejected: {network}"
            );
        }
        assert!(!is_cli_network_path("/network/repo"));
        assert!(!is_cli_network_path("/Network/repo"));

        // Relative `.` invoked from a UNC or `/net/...` caller `cwd` is also rejected before stat.
        assert_eq!(
            resolve_cli_workspace_path(".", Some(std::path::Path::new(r"\\server\share\repo"))),
            Err(CliWorkspacePathError::NetworkPath)
        );
        assert_eq!(
            resolve_cli_workspace_path(".", Some(std::path::Path::new("/net/host/repo"))),
            Err(CliWorkspacePathError::NetworkPath)
        );

        // Empty, control characters, non-existent directories, and regular files are cleanly rejected.
        assert_eq!(
            resolve_cli_workspace_path("", Some(dir.path())),
            Err(CliWorkspacePathError::Empty)
        );
        assert_eq!(
            resolve_cli_workspace_path("bad\0dir", Some(dir.path())),
            Err(CliWorkspacePathError::InvalidCharacters)
        );
        assert_eq!(
            resolve_cli_workspace_path("bad\ndir", Some(dir.path())),
            Err(CliWorkspacePathError::InvalidCharacters)
        );
        assert_eq!(
            resolve_cli_workspace_path("definitely-missing-dir", Some(dir.path())),
            Err(CliWorkspacePathError::NotFound)
        );
        assert_eq!(
            resolve_cli_workspace_path(&file.to_string_lossy(), Some(dir.path())),
            Err(CliWorkspacePathError::NotDirectory)
        );
    }

    /// Verifies cold-start workspace buffering bypasses silent autostart/background residency and
    /// hands off exact-once to the frontend listener for both cold and warm launches.
    #[test]
    fn startup_workspace_launch_bypasses_silent_mode_and_delivers_exact_once() {
        let startup = Startup::default();
        startup.configure_launch_mode(DesktopLaunchMode::Autostart);
        startup.queue_cold_workspace_launch("/repo/cold".into());

        // Queuing a cold workspace launch activates foreground window creation even in silent autostart.
        assert!(startup.has_pending_activation());
        assert_eq!(
            resolve_initial_window_action(
                false,
                startup.launch_mode(),
                true,
                startup.has_pending_activation(),
                true,
                MacOsDockPolicy::Regular,
            ),
            InitialWindowAction::CreateMainWindow
        );

        // Warm launch arriving before frontend listener attaches replaces buffer rather than emitting early.
        assert_eq!(
            startup.route_workspace_launch("/repo/cold-2".into(), true),
            None
        );

        // Frontend attaches listener and consumes pending launch atomically once.
        let consumed = startup
            .mark_workspace_launch_ready_and_take()
            .expect("buffered launch must be delivered once");
        assert_eq!(consumed.path, "/repo/cold-2");
        assert_eq!(startup.mark_workspace_launch_ready_and_take(), None);

        // Subsequent warm launch with main window open routes directly for live event emission.
        let live = startup
            .route_workspace_launch("/repo/warm".into(), true)
            .expect("ready main window receives live warm launch");
        assert_eq!(live.path, "/repo/warm");

        // Warm launch when window is not yet open (e.g. silent resident) buffers until next handshake.
        assert_eq!(
            startup.route_workspace_launch("/repo/after-tray".into(), false),
            None
        );
        assert_eq!(
            startup
                .mark_workspace_launch_ready_and_take()
                .map(|ev| ev.path)
                .as_deref(),
            Some("/repo/after-tray")
        );
    }

    /// Verifies `--background` startup skips initial window creation, suppresses native dialogs,
    /// leaves the 20s UI watchdog unarmed, and transitions cleanly when lazily activated.
    #[test]
    fn background_startup_skips_initial_window_and_disarms_watchdog_until_lazy_creation() {
        let startup = Startup::default();
        startup.configure_launch_mode(DesktopLaunchMode::BackgroundMcp);

        assert!(startup.is_background_mcp_launch());
        assert_eq!(
            resolve_initial_window_action(
                false,
                startup.launch_mode(),
                false,
                startup.has_pending_activation(),
                false,
                MacOsDockPolicy::Regular,
            ),
            InitialWindowAction::StayHeadlessMcpWithIdleExit
        );
        assert!(startup.should_suppress_native_dialogs());
        assert!(!startup.has_opened_main_window());
        assert!(!startup.is_ui_timeout_armed());

        startup.mark_services_installed();
        assert!(startup.are_services_installed());
        assert!(!startup.has_opened_main_window());
        assert!(!startup.is_ui_timeout_armed());

        // Lazy main-window creation is claimed strictly once and permanently lifts headless mode.
        assert!(startup.try_claim_main_window_creation());
        assert!(!startup.try_claim_main_window_creation());
        startup.mark_main_window_opened();
        startup.mark_ui_timeout_armed();

        assert!(startup.has_opened_main_window());
        assert!(!startup.should_suppress_native_dialogs());
        assert!(startup.is_ui_timeout_armed());
        assert_eq!(startup.mark_ready(), Ok(true));
        assert!(startup.is_ready());
    }

    /// Verifies a foreground activation arriving while `--background` or `--autostart` storage is
    /// still opening promotes the initial startup pass to create the main window immediately.
    #[test]
    fn pending_foreground_activation_promotes_background_startup_to_create_window() {
        for mode in [
            DesktopLaunchMode::BackgroundMcp,
            DesktopLaunchMode::Autostart,
        ] {
            let startup = Startup::default();
            startup.configure_launch_mode(mode);
            assert!(!startup.has_pending_activation());

            startup.request_pending_activation();
            assert!(startup.has_pending_activation());
            assert_eq!(
                resolve_initial_window_action(
                    false,
                    startup.launch_mode(),
                    true,
                    startup.has_pending_activation(),
                    true,
                    MacOsDockPolicy::Regular,
                ),
                InitialWindowAction::CreateMainWindow
            );
            assert!(startup.take_pending_activation());
            assert!(!startup.take_pending_activation());
        }
    }

    /// Verifies background startup records controlled keyring/vault errors without popping dialogs
    /// when `secrets.enc` exists and the OS keyring is locked or unavailable.
    #[test]
    fn background_startup_exposes_controlled_keyring_vault_error_without_blocking_storage() {
        let dir = tempfile::tempdir().unwrap();
        let bridge = dir.path().join("claude-bridge.mjs");

        // Seed an encrypted `secrets.enc` file using a healthy in-memory master key first.
        let healthy_keyring = crate::host_store::tests::InMemoryMasterKeyProvider::new_arc();
        let seeder = InstanceSecretStore::with_key_provider(dir.path(), healthy_keyring);
        let mut batch = crate::host_store::secrets::SecretBatchPatch::default();
        let _ = batch.stage_put("demo-secret-value").unwrap();
        seeder.apply_batch(batch).unwrap();

        // Re-open storage against a locked/unavailable keyring seam: SQLite still opens and a
        // controlled bilingual vault error is returned without any modal dialog.
        let locked_keyring: Arc<dyn MasterKeyProvider> = Arc::new(FailingKeyProvider {
            error: || SecretStoreError::KeyringUnavailable,
        });
        let locked_secrets = Arc::new(InstanceSecretStore::with_key_provider(
            dir.path(),
            locked_keyring,
        ));
        let ((_settings, _secrets, _resolver, _ext_mcp, _services), vault_error) =
            open_storage_at_with_secrets(dir.path(), bridge, locked_secrets).unwrap();
        let vault_error =
            vault_error.expect("locked keyring with existing vault must report error");
        assert_eq!(vault_error.kind, HostStartupErrorKind::KeyringUnavailable);
        assert_eq!(vault_error.code, CommandFailureCode::KeyringUnavailable);
        assert!(!vault_error.summary_zh.is_empty());
        assert!(
            !vault_error
                .summary_en
                .chars()
                .any(|ch| ('\u{4e00}'..='\u{9fff}').contains(&ch)),
            "English vault error summary must not contain CJK: {}",
            vault_error.summary_en
        );

        let startup = Startup::default();
        startup.configure_launch_mode(DesktopLaunchMode::BackgroundMcp);
        startup.set_vault_error(Some(vault_error.clone()));
        assert_eq!(startup.vault_error(), Some(vault_error.clone()));
        assert_eq!(startup.controlled_error(), Some(vault_error));
        assert!(startup.should_suppress_native_dialogs());

        startup.clear_vault_error();
        assert_eq!(startup.vault_error(), None);
        assert_eq!(startup.controlled_error(), None);

        // Missing master key on an existing vault must classify as `CredentialVaultUnreadable`.
        let empty_keyring = crate::host_store::tests::InMemoryMasterKeyProvider::new_arc();
        let empty_secrets = Arc::new(InstanceSecretStore::with_key_provider(
            dir.path(),
            empty_keyring,
        ));
        let (_, missing_key_err) = open_storage_at_with_secrets(
            dir.path(),
            dir.path().join("claude-bridge.mjs"),
            empty_secrets,
        )
        .unwrap();
        let missing_key_err = missing_key_err.expect("missing master key must report vault error");
        assert_eq!(
            missing_key_err.kind,
            HostStartupErrorKind::CredentialVaultUnreadable
        );
        assert_eq!(
            missing_key_err.code,
            CommandFailureCode::CredentialVaultUnreadable
        );
    }

    /// Verifies storage open failure recorded in background mode exposes stable `CommandFailureCode`
    /// and takes precedence over vault errors until cleared or foreground-activated.
    #[test]
    fn background_storage_failure_exposes_controlled_error_and_suppresses_dialogs() {
        let startup = Startup::default();
        startup.configure_launch_mode(DesktopLaunchMode::BackgroundMcp);

        let db_failure = StartupStorageFailure::Database {
            kind: StorageFailureKind::CorruptDatabase,
            summary: "对话数据库已损坏或无法读取。".into(),
            summary_en: "The chat database is corrupted or unreadable.".into(),
        };
        let error_id = Uuid::new_v4();
        let recorded = HostStartupError::from_storage_failure(&db_failure, error_id);
        assert_eq!(recorded.kind, HostStartupErrorKind::StorageOpenFailed);
        assert_eq!(recorded.code, CommandFailureCode::CorruptDatabase);
        assert_eq!(recorded.error_id, error_id);

        startup.record_startup_error(recorded.clone());
        assert!(startup.should_suppress_native_dialogs());
        assert_eq!(startup.startup_error(), Some(recorded.clone()));
        assert_eq!(startup.controlled_error(), Some(recorded));
    }

    /// Verifies the 15-minute headless idle state machine across IPC connections, active tasks,
    /// external HTTP exposure, foreground launch, and permanent disarm after opening main window.
    #[test]
    fn headless_idle_tracker_enforces_fifteen_minute_timeout_and_resets_on_activity() {
        assert_eq!(HEADLESS_IDLE_EXIT_TIMEOUT, Duration::from_secs(15 * 60));

        let mut tracker = HeadlessIdleTracker::default();
        let t0 = Instant::now();

        // Foreground and `--autostart` launches are always disarmed (never trigger 15-min idle exit).
        for disarmed_mode in [DesktopLaunchMode::Foreground, DesktopLaunchMode::Autostart] {
            let snap = HeadlessIdleSnapshot {
                launch_mode: disarmed_mode,
                main_window_ever_opened: false,
                local_ipc_connections: 0,
                has_active_tasks: false,
                external_http_enabled: false,
            };
            assert_eq!(tracker.evaluate(snap, t0), HeadlessIdleDecision::Disarmed);
            assert_eq!(
                tracker.evaluate(snap, t0 + HEADLESS_IDLE_EXIT_TIMEOUT * 4),
                HeadlessIdleDecision::Disarmed
            );
        }

        // Background MCP launch starts counting from t0 when completely idle.
        let idle = HeadlessIdleSnapshot {
            launch_mode: DesktopLaunchMode::BackgroundMcp,
            main_window_ever_opened: false,
            local_ipc_connections: 0,
            has_active_tasks: false,
            external_http_enabled: false,
        };
        assert_eq!(
            tracker.evaluate(idle, t0),
            HeadlessIdleDecision::Waiting {
                deadline: t0 + HEADLESS_IDLE_EXIT_TIMEOUT,
            }
        );
        assert_eq!(
            tracker.evaluate(
                idle,
                t0 + HEADLESS_IDLE_EXIT_TIMEOUT - Duration::from_secs(1)
            ),
            HeadlessIdleDecision::Waiting {
                deadline: t0 + HEADLESS_IDLE_EXIT_TIMEOUT,
            }
        );

        // Any local IPC connection, active task, or external HTTP resets the 15-minute clock.
        let t_ipc = t0 + Duration::from_secs(600);
        assert_eq!(
            tracker.evaluate(
                HeadlessIdleSnapshot {
                    local_ipc_connections: 1,
                    ..idle
                },
                t_ipc,
            ),
            HeadlessIdleDecision::Active
        );
        let t_after_ipc = t_ipc + Duration::from_secs(60);
        assert_eq!(
            tracker.evaluate(idle, t_after_ipc),
            HeadlessIdleDecision::Waiting {
                deadline: t_after_ipc + HEADLESS_IDLE_EXIT_TIMEOUT,
            }
        );

        let t_task = t_after_ipc + Duration::from_secs(300);
        assert_eq!(
            tracker.evaluate(
                HeadlessIdleSnapshot {
                    has_active_tasks: true,
                    ..idle
                },
                t_task,
            ),
            HeadlessIdleDecision::Active
        );

        let t_http = t_task + Duration::from_secs(60);
        assert_eq!(
            tracker.evaluate(
                HeadlessIdleSnapshot {
                    external_http_enabled: true,
                    ..idle
                },
                t_http,
            ),
            HeadlessIdleDecision::Active
        );

        // Once completely idle for the full 15 minutes, tracker requests graceful exit.
        let t_idle_final = t_http + Duration::from_secs(30);
        assert_eq!(
            tracker.evaluate(idle, t_idle_final),
            HeadlessIdleDecision::Waiting {
                deadline: t_idle_final + HEADLESS_IDLE_EXIT_TIMEOUT,
            }
        );
        assert_eq!(
            tracker.evaluate(idle, t_idle_final + HEADLESS_IDLE_EXIT_TIMEOUT),
            HeadlessIdleDecision::ShouldExit
        );

        // Once the main window has ever been opened, headless idle exit is permanently disarmed.
        assert_eq!(
            tracker.evaluate(
                HeadlessIdleSnapshot {
                    main_window_ever_opened: true,
                    ..idle
                },
                t_idle_final + HEADLESS_IDLE_EXIT_TIMEOUT + Duration::from_secs(60),
            ),
            HeadlessIdleDecision::Disarmed
        );
    }

    /// Verifies macOS Dock activation policy stays `Accessory` strictly for headless `--background`
    /// MCP wakeups while `--autostart` and foreground launches preserve `Regular` Dock reachability.
    #[test]
    fn macos_dock_policy_tracks_headless_background_and_main_window_promotion() {
        assert_eq!(
            desired_macos_dock_policy(DesktopLaunchMode::BackgroundMcp, false),
            MacOsDockPolicy::Accessory
        );
        assert_eq!(
            desired_macos_dock_policy(DesktopLaunchMode::BackgroundMcp, true),
            MacOsDockPolicy::Regular
        );
        assert_eq!(
            desired_macos_dock_policy(DesktopLaunchMode::Autostart, false),
            MacOsDockPolicy::Regular
        );
        assert_eq!(
            desired_macos_dock_policy(DesktopLaunchMode::Autostart, true),
            MacOsDockPolicy::Regular
        );
        assert_eq!(
            desired_macos_dock_policy(DesktopLaunchMode::Foreground, false),
            MacOsDockPolicy::Regular
        );
        assert_eq!(
            desired_macos_dock_policy(DesktopLaunchMode::Foreground, true),
            MacOsDockPolicy::Regular
        );
    }

    /// Verifies Windows/Linux silent `--autostart` mounts the system tray even when `close_to_tray`
    /// is disabled, while pending activation, `--background` MCP wakeups, and macOS follow platform rules.
    #[test]
    fn silent_autostart_mounts_tray_even_when_close_to_tray_is_false() {
        assert!(should_mount_startup_tray(
            false,
            DesktopLaunchMode::Autostart,
            false,
            true,
            false
        ));
        assert!(!should_mount_startup_tray(
            false,
            DesktopLaunchMode::Autostart,
            false,
            true,
            true
        ));
        assert!(!should_mount_startup_tray(
            false,
            DesktopLaunchMode::Autostart,
            false,
            false,
            false
        ));
        assert!(!should_mount_startup_tray(
            false,
            DesktopLaunchMode::BackgroundMcp,
            false,
            true,
            false
        ));
        assert!(should_mount_startup_tray(
            false,
            DesktopLaunchMode::Foreground,
            true,
            false,
            false
        ));
        assert!(!should_mount_startup_tray(
            true,
            DesktopLaunchMode::Autostart,
            true,
            true,
            false
        ));
    }

    /// Verifies anti-zombie reachability across platforms: Win/Linux tray-unavailable autostart falls
    /// back to showing the main window, macOS keeps Dock/tray reachability, and manual foreground bypasses silent mode.
    #[test]
    fn silent_autostart_enforces_anti_zombie_reachability_and_foreground_bypass() {
        assert_eq!(
            resolve_initial_window_action(
                false,
                DesktopLaunchMode::Autostart,
                true,
                false,
                true,
                MacOsDockPolicy::Regular,
            ),
            InitialWindowAction::StaySilentResident
        );
        assert_eq!(
            resolve_initial_window_action(
                false,
                DesktopLaunchMode::Autostart,
                true,
                false,
                false,
                MacOsDockPolicy::Regular,
            ),
            InitialWindowAction::CreateMainWindow
        );
        assert_eq!(
            resolve_initial_window_action(
                false,
                DesktopLaunchMode::Autostart,
                false,
                false,
                true,
                MacOsDockPolicy::Regular,
            ),
            InitialWindowAction::CreateMainWindow
        );
        assert_eq!(
            resolve_initial_window_action(
                true,
                DesktopLaunchMode::Autostart,
                true,
                false,
                false,
                MacOsDockPolicy::Regular,
            ),
            InitialWindowAction::StaySilentResident
        );
        assert_eq!(
            resolve_initial_window_action(
                true,
                DesktopLaunchMode::Autostart,
                true,
                false,
                false,
                MacOsDockPolicy::Accessory,
            ),
            InitialWindowAction::CreateMainWindow
        );
        assert_eq!(
            resolve_initial_window_action(
                true,
                DesktopLaunchMode::Autostart,
                true,
                false,
                true,
                MacOsDockPolicy::Accessory,
            ),
            InitialWindowAction::StaySilentResident
        );
        assert_eq!(
            resolve_initial_window_action(
                false,
                DesktopLaunchMode::Foreground,
                true,
                false,
                true,
                MacOsDockPolicy::Regular,
            ),
            InitialWindowAction::CreateMainWindow
        );
        assert_eq!(
            resolve_initial_window_action(
                true,
                DesktopLaunchMode::Foreground,
                true,
                false,
                true,
                MacOsDockPolicy::Regular,
            ),
            InitialWindowAction::CreateMainWindow
        );
    }

    /// Verifies the async headless idle loop exits immediately without firing shutdown in `--autostart`
    /// mode while still waiting and auto-exiting in `--background` MCP mode.
    #[tokio::test]
    async fn autostart_mode_never_triggers_headless_idle_auto_exit() {
        let startup = Arc::new(Startup::default());
        startup.configure_launch_mode(DesktopLaunchMode::Autostart);
        let triggered = Arc::new(AtomicBool::new(false));
        let triggered_clone = Arc::clone(&triggered);

        run_headless_idle_loop(
            &startup,
            CancellationToken::new(),
            Duration::from_millis(10),
            Duration::from_millis(5),
            || async { (false, false) },
            move || {
                triggered_clone.store(true, Ordering::Release);
            },
        )
        .await;

        assert!(!triggered.load(Ordering::Acquire));
    }

    /// Verifies the async headless idle monitor waits while local IPC connections or external HTTP
    /// remain active, triggers shutdown once continuously idle, and disarms if main window opens.
    #[tokio::test]
    async fn headless_idle_loop_waits_for_ipc_disconnect_and_disarms_on_window_open() {
        let startup = Arc::new(Startup::default());
        startup.configure_launch_mode(DesktopLaunchMode::BackgroundMcp);

        let guard = startup.acquire_local_ipc_connection();
        assert_eq!(startup.local_ipc_connection_count(), 1);

        let triggered = Arc::new(AtomicBool::new(false));
        let triggered_clone = Arc::clone(&triggered);
        let shutdown = CancellationToken::new();
        let startup_for_loop = Arc::clone(&startup);
        let shutdown_for_loop = shutdown.clone();
        let task = tokio::spawn(async move {
            run_headless_idle_loop(
                &startup_for_loop,
                shutdown_for_loop,
                Duration::from_millis(60),
                Duration::from_millis(20),
                || async { (false, false) },
                move || {
                    triggered_clone.store(true, Ordering::Release);
                },
            )
            .await;
        });

        // While the local IPC connection guard is held past the timeout, auto-exit must not fire.
        tokio::time::sleep(Duration::from_millis(120)).await;
        assert!(!triggered.load(Ordering::Acquire));

        // Keeping external HTTP active after IPC disconnects must continue deferring auto-exit.
        startup.set_external_http_active(true);
        drop(guard);
        assert_eq!(startup.local_ipc_connection_count(), 0);
        tokio::time::sleep(Duration::from_millis(100)).await;
        assert!(!triggered.load(Ordering::Acquire));

        // Disabling external HTTP starts the idle countdown and triggers auto-exit promptly.
        startup.set_external_http_active(false);
        tokio::time::timeout(Duration::from_secs(2), task)
            .await
            .expect("idle loop must complete once auto-exit fires")
            .unwrap();
        assert!(triggered.load(Ordering::Acquire));

        // Opening the main window must disarm the loop cleanly without triggering auto-exit.
        let startup_disarm = Arc::new(Startup::default());
        startup_disarm.configure_launch_mode(DesktopLaunchMode::BackgroundMcp);
        let disarmed_trigger = Arc::new(AtomicBool::new(false));
        let disarmed_clone = Arc::clone(&disarmed_trigger);
        let startup_for_disarm = Arc::clone(&startup_disarm);
        let disarm_task = tokio::spawn(async move {
            run_headless_idle_loop(
                &startup_for_disarm,
                CancellationToken::new(),
                Duration::from_millis(200),
                Duration::from_millis(20),
                || async { (false, false) },
                move || {
                    disarmed_clone.store(true, Ordering::Release);
                },
            )
            .await;
        });
        tokio::time::sleep(Duration::from_millis(30)).await;
        startup_disarm.mark_main_window_opened();
        tokio::time::timeout(Duration::from_secs(2), disarm_task)
            .await
            .expect("idle loop must exit promptly when main window opens")
            .unwrap();
        assert!(!disarmed_trigger.load(Ordering::Acquire));
    }

    /// Verifies headless idle auto-exit checks `local_mcp.enabled && local_mcp.http_enabled` so
    /// disabling the master switch while `http_enabled` remains `true` still allows auto-exit.
    #[tokio::test]
    async fn headless_idle_exit_requires_master_enabled_for_external_http() {
        use super::super::idle_exit::is_external_http_enabled_in_settings;
        use pamu_agent_runtime::host_contracts::LocalMcpSettings;

        let disabled_master = LocalMcpSettings {
            enabled: false,
            http_enabled: true,
            ..LocalMcpSettings::default()
        };
        assert!(!is_external_http_enabled_in_settings(&disabled_master));

        let enabled_both = LocalMcpSettings {
            enabled: true,
            http_enabled: true,
            ..LocalMcpSettings::default()
        };
        assert!(is_external_http_enabled_in_settings(&enabled_both));

        let enabled_master_only = LocalMcpSettings {
            enabled: true,
            http_enabled: false,
            ..LocalMcpSettings::default()
        };
        assert!(!is_external_http_enabled_in_settings(&enabled_master_only));

        let startup = Arc::new(Startup::default());
        startup.configure_launch_mode(DesktopLaunchMode::BackgroundMcp);
        let triggered = Arc::new(AtomicBool::new(false));
        let triggered_clone = Arc::clone(&triggered);
        let sample_settings = disabled_master.clone();
        let startup_for_loop = Arc::clone(&startup);
        let task = tokio::spawn(async move {
            run_headless_idle_loop(
                &startup_for_loop,
                CancellationToken::new(),
                Duration::from_millis(50),
                Duration::from_millis(15),
                move || {
                    let active = is_external_http_enabled_in_settings(&sample_settings);
                    async move { (false, active) }
                },
                move || {
                    triggered_clone.store(true, Ordering::Release);
                },
            )
            .await;
        });

        tokio::time::timeout(Duration::from_secs(2), task)
            .await
            .expect("headless host with enabled=false & http_enabled=true must auto-exit")
            .unwrap();
        assert!(triggered.load(Ordering::Acquire));
    }
}

mod wake_monitor_tests {
    use std::{
        sync::{
            Arc, Mutex,
            atomic::{AtomicBool, AtomicI64, AtomicUsize, Ordering},
        },
        time::{Duration, Instant},
    };

    use pamu_agent_runtime::{
        AUTO_UPDATE_CHECK_INTERVAL_MS, HostWakeEvent, RuntimeBuilder,
        scheduled_tasks::{
            CreateScheduledTaskInput, ScheduledTaskDestinationMode, ScheduledTaskWorktreeConfig,
            TaskSchedule,
        },
    };
    use pamu_provider_api::{
        PermissionMode, ProviderAdapter, ProviderAuthStatus, ProviderCapabilities,
        ProviderDescription, ProviderError, ProviderFuture, ProviderSession, ProviderStatus,
        ResolvedProviderLaunch, SessionContext,
    };
    use tokio_util::sync::CancellationToken;

    use super::super::{
        scheduled_tasks::{ScheduledTaskLoopConfig, run_scheduled_task_loop},
        wake_monitor::{HostWakeMonitor, WAKE_JUMP_THRESHOLD_MS, detect_wake_jump_ms},
    };
    use crate::updater::{
        policy::is_periodic_update_check_overdue, service::run_periodic_check_loop,
    };

    /// Stub provider adapter counting probe invocations so tests assert zero wake quota polling.
    struct ZeroProbeStubAdapter {
        probe_calls: Arc<AtomicUsize>,
    }

    impl ProviderAdapter for ZeroProbeStubAdapter {
        fn description(&self) -> ProviderDescription {
            ProviderDescription {
                id: "claude",
                name: "Claude Stub",
                supports_server_url: false,
                capabilities: ProviderCapabilities::default(),
            }
        }

        fn probe(&self, _settings: ResolvedProviderLaunch) -> ProviderFuture<ProviderStatus> {
            self.probe_calls.fetch_add(1, Ordering::SeqCst);
            Box::pin(async {
                ProviderStatus::available(
                    "1.0.0",
                    None,
                    ProviderAuthStatus::Unknown { detail: None },
                )
            })
        }

        fn connect(
            &self,
            _context: SessionContext,
        ) -> ProviderFuture<Result<ProviderSession, ProviderError>> {
            Box::pin(async {
                Err(ProviderError::ConnectionFailed(
                    "stub adapter does not spawn".into(),
                ))
            })
        }
    }

    /// Verifies exact boundary conditions for monotonic-vs-wall-clock sleep/wake jump detection.
    #[test]
    fn detect_wake_jump_ms_enforces_exact_threshold_and_ignores_normal_or_backward_steps() {
        assert_eq!(detect_wake_jump_ms(30_000, 30_000), None);
        assert_eq!(detect_wake_jump_ms(60_000, 30_000), None);
        assert_eq!(
            detect_wake_jump_ms(30_000 + WAKE_JUMP_THRESHOLD_MS + 1, 30_000),
            Some(WAKE_JUMP_THRESHOLD_MS + 1)
        );
        assert_eq!(detect_wake_jump_ms(-60_000, 30_000), None);
        assert_eq!(detect_wake_jump_ms(3_600_000, 30_000), Some(3_570_000));
    }

    /// Shared test fixture bundling deterministic wall/monotonic clocks, monitor, and services.
    struct WakeMonitorFixture {
        _temp: tempfile::TempDir,
        services: pamu_agent_runtime::RuntimeServices,
        probe_calls: Arc<AtomicUsize>,
        wall_ms: Arc<AtomicI64>,
        mono_offset_ms: Arc<AtomicI64>,
        monitor: HostWakeMonitor,
        emitted_events: Arc<Mutex<Vec<HostWakeEvent>>>,
        task_id: uuid::Uuid,
        base_wall_ms: i64,
        task_due_ms: i64,
    }

    /// Builds a deterministic runtime + scheduled task + `HostWakeMonitor` fixture.
    async fn build_wake_monitor_fixture() -> WakeMonitorFixture {
        let temp = tempfile::tempdir().unwrap();
        let workspace_dir = temp.path().join("workspace");
        std::fs::create_dir_all(&workspace_dir).unwrap();
        let db_path = temp.path().join("agent.sqlite3");

        let probe_calls = Arc::new(AtomicUsize::new(0));
        let services = RuntimeBuilder::new(
            &db_path,
            vec![Arc::new(ZeroProbeStubAdapter {
                probe_calls: Arc::clone(&probe_calls),
            }) as Arc<dyn ProviderAdapter>],
        )
        .build_services()
        .unwrap();
        let workspace = services
            .runtime
            .register_workspace(workspace_dir)
            .await
            .unwrap();

        let base_wall_ms = pamu_agent_runtime::now_epoch_millis();
        let base_mono = Instant::now();
        let wall_ms = Arc::new(AtomicI64::new(base_wall_ms));
        let mono_offset_ms = Arc::new(AtomicI64::new(0));
        let task_due_ms = base_wall_ms + 2 * 60 * 60 * 1000;
        let task = services
            .scheduled_tasks
            .create(CreateScheduledTaskInput {
                workspace_id: workspace.id,
                title: "Post-wake check".into(),
                prompt: "Run smoke check".into(),
                rich_prompt_json: None,
                references: Vec::new(),
                schedule: TaskSchedule::Once {
                    run_at_ms: task_due_ms,
                },
                destination_mode: ScheduledTaskDestinationMode::FreshSession,
                worktree_config: ScheduledTaskWorktreeConfig::WorkspaceRoot,
                instance_id: "claude".into(),
                model_id: None,
                reasoning_effort: None,
                permission_mode: PermissionMode::ReadOnly,
                gate_command: None,
                enabled: true,
            })
            .await
            .unwrap();

        let emitted_events = Arc::new(Mutex::new(Vec::new()));
        let (clock_wall, clock_mono) = (Arc::clone(&wall_ms), Arc::clone(&mono_offset_ms));
        let observer_events = Arc::clone(&emitted_events);
        let monitor = HostWakeMonitor::with_clock(
            Arc::new(move || {
                let w = clock_wall.load(Ordering::SeqCst);
                let m = base_mono
                    + Duration::from_millis(clock_mono.load(Ordering::SeqCst).max(0) as u64);
                (w, m)
            }),
            Arc::new(move |ev| observer_events.lock().expect("lock").push(ev)),
        );

        WakeMonitorFixture {
            _temp: temp,
            services,
            probe_calls,
            wall_ms,
            mono_offset_ms,
            monitor,
            emitted_events,
            task_id: task.id,
            base_wall_ms,
            task_due_ms,
        }
    }

    /// Spawns a test updater periodic+wake consumer tracking check invocations.
    fn spawn_test_updater_consumer(
        monitor: &HostWakeMonitor,
        shutdown: CancellationToken,
        base_wall_ms: i64,
    ) -> (
        tokio::task::JoinHandle<()>,
        Arc<AtomicUsize>,
        Arc<tokio::sync::Notify>,
    ) {
        let updater_interval_ms = AUTO_UPDATE_CHECK_INTERVAL_MS as i64;
        let auto_check = Arc::new(AtomicBool::new(true));
        let last_check = Arc::new(AtomicI64::new(base_wall_ms));
        let checks = Arc::new(AtomicUsize::new(0));
        let notify = Arc::new(tokio::sync::Notify::new());
        let handle = tokio::spawn({
            let (checks, notify) = (Arc::clone(&checks), Arc::clone(&notify));
            let wake_rx = monitor.subscribe();
            run_periodic_check_loop(
                Duration::from_millis(5),
                Duration::from_secs(3600),
                shutdown,
                wake_rx,
                || false,
                || false,
                move |wake_wall_ms| {
                    is_periodic_update_check_overdue(
                        auto_check.load(Ordering::SeqCst),
                        Some(last_check.load(Ordering::SeqCst)),
                        wake_wall_ms,
                        updater_interval_ms,
                    )
                },
                move || {
                    let (checks, notify) = (Arc::clone(&checks), Arc::clone(&notify));
                    async move {
                        checks.fetch_add(1, Ordering::SeqCst);
                        notify.notify_one();
                    }
                },
            )
        });
        (handle, checks, notify)
    }

    /// Verifies one shared `HostWakeMonitor` coordinates scheduled-task wake settlement, stale
    /// (>6h) updater checks, and frontend `HostWakeEvent` emission with zero background quota probes.
    #[tokio::test]
    async fn shared_wake_monitor_notifies_scheduled_tasks_stale_updater_and_frontend_without_quota_probes()
     {
        let fx = build_wake_monitor_fixture().await;
        let shutdown = CancellationToken::new();
        let sched_task = tokio::spawn({
            let (scheduled_tasks, monitor, shutdown, wall_ms) = (
                fx.services.scheduled_tasks.clone(),
                fx.monitor.clone(),
                shutdown.clone(),
                Arc::clone(&fx.wall_ms),
            );
            async move {
                run_scheduled_task_loop(
                    &scheduled_tasks,
                    monitor,
                    shutdown,
                    ScheduledTaskLoopConfig {
                        settle_duration: Duration::from_millis(15),
                        tz_check_interval: Duration::from_secs(3600),
                        error_backoff_base: Duration::from_millis(10),
                        error_backoff_max: Duration::from_millis(100),
                    },
                    move || wall_ms.load(Ordering::SeqCst),
                )
                .await;
            }
        });
        let (updater_task, updater_checks, updater_notify) =
            spawn_test_updater_consumer(&fx.monitor, shutdown.clone(), fx.base_wall_ms);

        tokio::time::sleep(Duration::from_millis(25)).await;

        // Normal 30s tick must NOT emit any wake signal or trigger consumers.
        fx.wall_ms.fetch_add(30_000, Ordering::SeqCst);
        fx.mono_offset_ms.fetch_add(30_000, Ordering::SeqCst);
        assert!(fx.monitor.check_now().is_none());
        assert!(fx.emitted_events.lock().unwrap().is_empty());
        assert_eq!(updater_checks.load(Ordering::SeqCst), 0);

        // 2-hour sleep (< 6h updater interval): settles due task + emits wake, skips updater check.
        let wake1_wall = fx.task_due_ms + 5_000;
        fx.wall_ms.store(wake1_wall, Ordering::SeqCst);
        fx.mono_offset_ms.fetch_add(30_000, Ordering::SeqCst);
        let sig1 = fx
            .monitor
            .check_now()
            .expect("2-hour wall jump must emit wake signal");
        assert_eq!(sig1.seq, 1);
        assert_eq!(sig1.event.wall_time_ms, wake1_wall);

        let mut runs = Vec::new();
        for _ in 0..40 {
            runs = fx
                .services
                .scheduled_tasks
                .list_runs(fx.task_id)
                .await
                .unwrap();
            if !runs.is_empty() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        assert_eq!(
            runs.len(),
            1,
            "due scheduled task must run after wake settle"
        );
        assert_eq!(updater_checks.load(Ordering::SeqCst), 0);

        // Stale >= 6h sleep jump triggers overdue updater check + second frontend wake event.
        let wake2_wall = fx.base_wall_ms + AUTO_UPDATE_CHECK_INTERVAL_MS as i64 + 60_000;
        fx.wall_ms.store(wake2_wall, Ordering::SeqCst);
        fx.mono_offset_ms.fetch_add(30_000, Ordering::SeqCst);
        assert_eq!(fx.monitor.check_now().expect("stale wake signal").seq, 2);

        tokio::time::timeout(Duration::from_secs(2), updater_notify.notified())
            .await
            .expect("stale >=6h wake must trigger overdue updater check");
        assert_eq!(updater_checks.load(Ordering::SeqCst), 1);

        let events = fx.emitted_events.lock().unwrap().clone();
        assert_eq!(events.len(), 2);
        assert_eq!(events[0].wall_time_ms, wake1_wall);
        assert_eq!(events[1].wall_time_ms, wake2_wall);
        assert!(events[0].sleep_delta_ms > WAKE_JUMP_THRESHOLD_MS);
        assert!(events[1].sleep_delta_ms > WAKE_JUMP_THRESHOLD_MS);
        assert_eq!(
            fx.probe_calls.load(Ordering::SeqCst),
            0,
            "host wake must never spawn provider probes or background quota polling"
        );

        shutdown.cancel();
        let _ = tokio::time::timeout(Duration::from_secs(2), sched_task).await;
        let _ = tokio::time::timeout(Duration::from_secs(2), updater_task).await;
        fx.services.runtime.shutdown().await;
    }
}

mod scheduled_task_loop_tests {
    use std::{
        sync::{
            Arc,
            atomic::{AtomicBool, AtomicUsize, Ordering},
        },
        time::{Duration, Instant},
    };

    use tokio::sync::Notify;
    use tokio_util::sync::CancellationToken;

    use super::super::{
        scheduled_tasks::{
            LoopFuture, ScheduledTaskLoopConfig, ScheduledTaskLoopDriver, compute_error_backoff,
            run_scheduled_task_loop,
        },
        wake_monitor::HostWakeMonitor,
    };

    /// Builds a silent `HostWakeMonitor` backed by real clocks for scheduler loop unit tests.
    fn idle_test_wake_monitor() -> HostWakeMonitor {
        HostWakeMonitor::with_clock(
            Arc::new(|| (pamu_agent_runtime::now_epoch_millis(), Instant::now())),
            Arc::new(|_| {}),
        )
    }

    struct FakeSchedulerDriver {
        due_always_overdue: AtomicBool,
        fail_ticks_remaining: AtomicUsize,
        fail_due_queries_remaining: AtomicUsize,
        tick_calls: AtomicUsize,
        due_calls: AtomicUsize,
        cancel_on_tick: Option<(usize, CancellationToken)>,
        notify: Notify,
    }

    impl ScheduledTaskLoopDriver for FakeSchedulerDriver {
        fn earliest_due_at(&self) -> LoopFuture<'_, Result<Option<i64>, &'static str>> {
            Box::pin(async move {
                self.due_calls.fetch_add(1, Ordering::AcqRel);
                let remaining = self.fail_due_queries_remaining.load(Ordering::Acquire);
                if remaining > 0 {
                    self.fail_due_queries_remaining
                        .fetch_sub(1, Ordering::AcqRel);
                    return Err("simulated storage read failure");
                }
                if self.due_always_overdue.load(Ordering::Acquire) {
                    Ok(Some(1))
                } else {
                    Ok(None)
                }
            })
        }

        fn tick_with_grace_credit(
            &self,
            _now_ms: i64,
            _grace_credit_ms: i64,
        ) -> LoopFuture<'_, Result<(), &'static str>> {
            Box::pin(async move {
                let count = self.tick_calls.fetch_add(1, Ordering::AcqRel) + 1;
                if let Some((target, token)) = &self.cancel_on_tick
                    && count >= *target
                {
                    token.cancel();
                }
                let remaining = self.fail_ticks_remaining.load(Ordering::Acquire);
                if remaining > 0 {
                    self.fail_ticks_remaining.fetch_sub(1, Ordering::AcqRel);
                    return Err("simulated storage write failure");
                }
                Ok(())
            })
        }

        fn recompute_local_timezone_schedules(
            &self,
            _now_ms: i64,
        ) -> LoopFuture<'_, Result<(), &'static str>> {
            Box::pin(async { Ok(()) })
        }

        fn notified(&self) -> LoopFuture<'_, ()> {
            Box::pin(async move { self.notify.notified().await })
        }
    }

    /// Verifies exponential error backoff doubles per failure and clamps at the configured cap.
    #[test]
    fn persistence_error_backoff_grows_exponentially_and_caps() {
        let base = Duration::from_secs(1);
        let max = Duration::from_secs(30);
        assert_eq!(compute_error_backoff(1, base, max), Duration::from_secs(1));
        assert_eq!(compute_error_backoff(2, base, max), Duration::from_secs(2));
        assert_eq!(compute_error_backoff(3, base, max), Duration::from_secs(4));
        assert_eq!(compute_error_backoff(4, base, max), Duration::from_secs(8));
        assert_eq!(compute_error_backoff(5, base, max), Duration::from_secs(16));
        assert_eq!(compute_error_backoff(6, base, max), Duration::from_secs(30));
        assert_eq!(
            compute_error_backoff(100, base, max),
            Duration::from_secs(30)
        );
    }

    /// Verifies the host scheduler loop exits immediately on shutdown cancellation even when a
    /// task remains overdue (preventing 100% CPU shutdown spin).
    #[tokio::test]
    async fn scheduler_loop_exits_promptly_on_shutdown_while_task_is_due() {
        let shutdown = CancellationToken::new();
        let driver = Arc::new(FakeSchedulerDriver {
            due_always_overdue: AtomicBool::new(true),
            fail_ticks_remaining: AtomicUsize::new(0),
            fail_due_queries_remaining: AtomicUsize::new(0),
            tick_calls: AtomicUsize::new(0),
            due_calls: AtomicUsize::new(0),
            // Call 1 is startup tick; call 2 is first loop tick -> triggers shutdown cancellation.
            cancel_on_tick: Some((2, shutdown.clone())),
            notify: Notify::new(),
        });

        let driver_for_loop = Arc::clone(&driver);
        tokio::time::timeout(
            Duration::from_secs(2),
            run_scheduled_task_loop(
                driver_for_loop.as_ref(),
                idle_test_wake_monitor(),
                shutdown,
                ScheduledTaskLoopConfig {
                    settle_duration: Duration::from_millis(15),
                    tz_check_interval: Duration::from_secs(30),
                    error_backoff_base: Duration::from_millis(20),
                    error_backoff_max: Duration::from_millis(200),
                },
                pamu_agent_runtime::now_epoch_millis,
            ),
        )
        .await
        .expect("scheduler loop must exit promptly when shutdown cancels during overdue ticks");

        assert_eq!(driver.tick_calls.load(Ordering::Acquire), 2);
    }

    /// Verifies repeated storage persistence failures apply exponential backoff instead of spinning
    /// tightly, and still exit immediately when shutdown fires during backoff.
    #[tokio::test]
    async fn scheduler_loop_backs_off_exponentially_on_persistence_errors() {
        let shutdown = CancellationToken::new();
        let driver = Arc::new(FakeSchedulerDriver {
            due_always_overdue: AtomicBool::new(true),
            // Startup tick succeeds (0), then 2 due query errors + 2 tick errors before cancel.
            fail_ticks_remaining: AtomicUsize::new(3),
            fail_due_queries_remaining: AtomicUsize::new(0),
            tick_calls: AtomicUsize::new(0),
            due_calls: AtomicUsize::new(0),
            // Cancel on 4th tick attempt (after 3 failures backed off by 30ms + 60ms + 120ms = 210ms).
            cancel_on_tick: Some((4, shutdown.clone())),
            notify: Notify::new(),
        });

        let started = Instant::now();
        let driver_for_loop = Arc::clone(&driver);
        tokio::time::timeout(
            Duration::from_secs(3),
            run_scheduled_task_loop(
                driver_for_loop.as_ref(),
                idle_test_wake_monitor(),
                shutdown,
                ScheduledTaskLoopConfig {
                    settle_duration: Duration::from_millis(15),
                    tz_check_interval: Duration::from_secs(30),
                    error_backoff_base: Duration::from_millis(30),
                    error_backoff_max: Duration::from_millis(250),
                },
                pamu_agent_runtime::now_epoch_millis,
            ),
        )
        .await
        .expect("scheduler loop must finish after bounded exponential backoff");
        let elapsed = started.elapsed();

        assert_eq!(driver.tick_calls.load(Ordering::Acquire), 4);
        assert!(
            elapsed >= Duration::from_millis(180),
            "expected exponential backoff >= 180ms across 3 failures, got {elapsed:?}"
        );
    }
}
