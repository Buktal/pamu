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
        ThemePreference, WindowState, resolve_is_english_with_locale,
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

    /// Verifies each theme preference and font size generates a deterministic pre-paint initialization script.
    #[test]
    fn builds_first_frame_theme_script_for_each_mode() {
        assert!(
            first_frame_appearance_script(ThemePreference::Dark, 14, 13).contains("var m='dark'")
        );
        assert!(
            first_frame_appearance_script(ThemePreference::Light, 16, 14)
                .contains("--ui-font-size','16px'")
        );
        let system_script = first_frame_appearance_script(ThemePreference::System, 14, 15);
        assert!(system_script.contains("--code-font-size','15px'"));
        assert!(system_script.contains("--terminal-font-size','15px'"));
        assert!(system_script.contains("--terminal-line-height','22px'"));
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
        cli::{
            BACKGROUND_FLAG, LaunchCommand, MCP_SUBCOMMAND, SingleInstanceAction,
            classify_single_instance_args, parse_launch_args,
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

    /// Verifies early single-binary CLI parsing dispatches `mcp` before desktop flags and honors `--background` and `--`.
    #[test]
    fn early_cli_dispatch_separates_mcp_subcommand_and_background_flag() {
        assert_eq!(
            parse_launch_args(["pamu"]),
            LaunchCommand::Desktop { background: false }
        );
        assert_eq!(
            parse_launch_args(["pamu", BACKGROUND_FLAG]),
            LaunchCommand::Desktop { background: true }
        );
        assert_eq!(
            parse_launch_args(["pamu", "-psn_0_12345", BACKGROUND_FLAG]),
            LaunchCommand::Desktop { background: true }
        );
        assert_eq!(
            parse_launch_args(["pamu", "--", BACKGROUND_FLAG]),
            LaunchCommand::Desktop { background: false }
        );
        assert_eq!(
            parse_launch_args(["pamu", MCP_SUBCOMMAND]),
            LaunchCommand::McpBridge { args: Vec::new() }
        );
        assert_eq!(
            parse_launch_args(["pamu", MCP_SUBCOMMAND, "--stdio", BACKGROUND_FLAG]),
            LaunchCommand::McpBridge {
                args: vec!["--stdio".into(), BACKGROUND_FLAG.into()],
            }
        );
    }

    /// Verifies secondary single-instance invocations ignore `--background` and `mcp` silently
    /// while plain foreground launches activate or lazily create the main window.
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
            classify_single_instance_args(&to_vec(&["pamu", "--flag", BACKGROUND_FLAG])),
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
            classify_single_instance_args(&to_vec(&["pamu", "--", BACKGROUND_FLAG])),
            SingleInstanceAction::ActivateMainWindow
        );
    }

    /// Verifies `--background` startup skips initial window creation, suppresses native dialogs,
    /// leaves the 20s UI watchdog unarmed, and transitions cleanly when lazily activated.
    #[test]
    fn background_startup_skips_initial_window_and_disarms_watchdog_until_lazy_creation() {
        let startup = Startup::default();
        startup.configure_launch_mode(true);

        assert!(startup.is_background_launch());
        assert!(!startup.should_create_initial_window());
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

    /// Verifies a foreground activation arriving while `--background` storage is still opening
    /// promotes the initial startup pass to create the main window immediately after service install.
    #[test]
    fn pending_foreground_activation_promotes_background_startup_to_create_window() {
        let startup = Startup::default();
        startup.configure_launch_mode(true);
        assert!(!startup.should_create_initial_window());

        startup.request_pending_activation();
        assert!(startup.should_create_initial_window());
        assert!(startup.take_pending_activation());
        assert!(!startup.take_pending_activation());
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
        startup.configure_launch_mode(true);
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
        startup.configure_launch_mode(true);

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

        // Foreground launches are always disarmed.
        let fg = HeadlessIdleSnapshot {
            background_launch: false,
            main_window_ever_opened: false,
            local_ipc_connections: 0,
            has_active_tasks: false,
            external_http_enabled: false,
        };
        assert_eq!(tracker.evaluate(fg, t0), HeadlessIdleDecision::Disarmed);

        // Background launch starts counting from t0 when completely idle.
        let idle = HeadlessIdleSnapshot {
            background_launch: true,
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

    /// Verifies macOS Dock activation policy stays `Accessory` while headless in `--background`
    /// and promotes permanently to `Regular` once the main window opens or in foreground launch.
    #[test]
    fn macos_dock_policy_tracks_headless_background_and_main_window_promotion() {
        assert_eq!(
            desired_macos_dock_policy(true, false),
            MacOsDockPolicy::Accessory
        );
        assert_eq!(
            desired_macos_dock_policy(true, true),
            MacOsDockPolicy::Regular
        );
        assert_eq!(
            desired_macos_dock_policy(false, false),
            MacOsDockPolicy::Regular
        );
        assert_eq!(
            desired_macos_dock_policy(false, true),
            MacOsDockPolicy::Regular
        );
    }

    /// Verifies the async headless idle monitor waits while local IPC connections or external HTTP
    /// remain active, triggers shutdown once continuously idle, and disarms if main window opens.
    #[tokio::test]
    async fn headless_idle_loop_waits_for_ipc_disconnect_and_disarms_on_window_open() {
        let startup = Arc::new(Startup::default());
        startup.configure_launch_mode(true);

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
        startup_disarm.configure_launch_mode(true);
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
        startup.configure_launch_mode(true);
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

    use super::super::scheduled_tasks::{
        LoopFuture, ScheduledTaskLoopDriver, compute_error_backoff, run_scheduled_task_loop,
    };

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
                shutdown,
                Duration::from_millis(20),
                Duration::from_millis(200),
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
                shutdown,
                Duration::from_millis(30),
                Duration::from_millis(250),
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
