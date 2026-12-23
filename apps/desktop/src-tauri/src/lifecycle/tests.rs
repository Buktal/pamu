//! Unit tests for desktop host lifecycle (`startup`, `window`, `exit`, and `local_logs`).

#![allow(clippy::too_many_lines)]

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

    use super::super::native_failure::{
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
        native_failure::StartupStorageFailure, startup::*, window::is_allowed_webview_navigation,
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

        let error = match open_storage_at(dir.path(), dir.path().join("claude-bridge.mjs")) {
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
            let (_settings, _secrets, _resolver, runtime) =
                open_storage_at(dir.path(), bridge.clone()).unwrap();
            drop(runtime);
        }
        let db_path = dir.path().join(DATABASE_FILE_NAME);
        write_sqlite_user_version(&db_path, 99);
        let db_before = fs::read(&db_path).unwrap();

        // Plant corrupt settings to prove inspection does not quarantine before SQLite passes version checks.
        let settings_path = dir.path().join(SETTINGS_FILE_NAME);
        let raw_settings = "{ corrupt before version gate";
        fs::write(&settings_path, raw_settings).unwrap();

        let error = match open_storage_at(dir.path(), bridge) {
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

        let error = match open_storage_at(dir.path(), dir.path().join("claude-bridge.mjs")) {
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

        let (settings, _secrets, _resolver, _runtime) =
            open_storage_at(dir.path(), dir.path().join("claude-bridge.mjs")).unwrap();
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

#[cfg(windows)]
#[allow(unsafe_code)]
mod session_end_tests {
    use std::sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    };
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        CreateWindowExW, DestroyWindow, HWND_MESSAGE, SendMessageW, WM_ENDSESSION,
        WM_QUERYENDSESSION,
    };

    /// Defers cleanup until confirmation and releases callback ownership when the native window is destroyed.
    #[test]
    fn native_session_end_defers_cancelled_cleanup_and_releases_its_context() {
        let class: Vec<u16> = "STATIC\0".encode_utf16().collect();
        let window = unsafe {
            CreateWindowExW(
                0,
                class.as_ptr(),
                std::ptr::null(),
                0,
                0,
                0,
                1,
                1,
                HWND_MESSAGE,
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                std::ptr::null(),
            )
        };
        assert!(!window.is_null());
        let calls = Arc::new(AtomicUsize::new(0));
        let handler_calls = calls.clone();
        super::super::session_end::attach(window, move || {
            handler_calls.fetch_add(1, Ordering::SeqCst);
        })
        .unwrap();
        assert_eq!(unsafe { SendMessageW(window, WM_QUERYENDSESSION, 0, 0) }, 1);
        assert_eq!(calls.load(Ordering::SeqCst), 0);
        unsafe {
            SendMessageW(window, WM_ENDSESSION, 0, 0);
        }
        assert_eq!(calls.load(Ordering::SeqCst), 0);
        unsafe {
            SendMessageW(window, WM_ENDSESSION, 1, 0);
        }
        assert_eq!(calls.load(Ordering::SeqCst), 1);
        assert_ne!(unsafe { DestroyWindow(window) }, 0);
        assert_eq!(Arc::strong_count(&calls), 1);
    }

    /// Keeps the callback alive when confirmed session termination destroys its native window.
    #[test]
    fn native_session_end_callback_survives_reentrant_window_destruction() {
        let class: Vec<u16> = "STATIC\0".encode_utf16().collect();
        let window = unsafe {
            CreateWindowExW(
                0,
                class.as_ptr(),
                std::ptr::null(),
                0,
                0,
                0,
                1,
                1,
                HWND_MESSAGE,
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                std::ptr::null(),
            )
        };
        assert!(!window.is_null());
        let calls = Arc::new(AtomicUsize::new(0));
        let handler_calls = calls.clone();
        let window_id = window as usize;
        super::super::session_end::attach(window, move || {
            assert_ne!(unsafe { DestroyWindow(window_id as _) }, 0);
            handler_calls.fetch_add(1, Ordering::SeqCst);
        })
        .unwrap();
        unsafe {
            SendMessageW(window, WM_ENDSESSION, 1, 0);
        }
        assert_eq!(calls.load(Ordering::SeqCst), 1);
        assert_eq!(Arc::strong_count(&calls), 1);
    }
}

#[cfg(unix)]
#[allow(unsafe_code)]
mod file_limit_tests {
    use super::super::startup::{file_descriptor_target, raise_file_descriptor_limit};

    /// Enforces the exact target, hard ceiling, and preservation of already higher soft limits.
    #[test]
    fn file_descriptor_policy_respects_the_hard_ceiling_and_existing_capacity() {
        assert_eq!(file_descriptor_target(256, 65_536), 10_240);
        assert_eq!(file_descriptor_target(10_240, 65_536), 10_240);
        assert_eq!(file_descriptor_target(20_480, 65_536), 20_480);
        assert_eq!(file_descriptor_target(128, 512), 512);
    }

    /// Raises a lowered soft limit through the real OS interface and restores the original process limit.
    #[test]
    fn startup_raises_the_soft_limit_without_changing_the_os_hard_limit() {
        let mut original = std::mem::MaybeUninit::<libc::rlimit>::uninit();
        assert_eq!(
            unsafe { libc::getrlimit(libc::RLIMIT_NOFILE, original.as_mut_ptr()) },
            0
        );
        let original = unsafe { original.assume_init() };
        let lowered = libc::rlimit {
            rlim_cur: original.rlim_cur.min(256),
            rlim_max: original.rlim_max,
        };
        assert_eq!(unsafe { libc::setrlimit(libc::RLIMIT_NOFILE, &lowered) }, 0);
        let outcome = raise_file_descriptor_limit();
        let mut observed = std::mem::MaybeUninit::<libc::rlimit>::uninit();
        let read = unsafe { libc::getrlimit(libc::RLIMIT_NOFILE, observed.as_mut_ptr()) };
        assert_eq!(
            unsafe { libc::setrlimit(libc::RLIMIT_NOFILE, &original) },
            0
        );
        outcome.unwrap();
        assert_eq!(read, 0);
        let observed = unsafe { observed.assume_init() };
        assert_eq!(
            observed.rlim_cur,
            original.rlim_max.min(10_240).max(lowered.rlim_cur)
        );
        assert_eq!(observed.rlim_max, original.rlim_max);
    }
}

mod window_tests {
    use crate::host_store::settings::{ThemePreference, WindowState};

    use super::super::window::*;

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
        assert!(
            first_frame_appearance_script(ThemePreference::System, 14, 15)
                .contains("--code-font-size','15px'")
        );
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
}

mod exit_tests {
    use pamu_agent_runtime::model::RuntimeExitSummary;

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

        assert!(coordinator.begin_prompt());
        assert!(!coordinator.begin_prompt());
        assert!(coordinator.cancel_prompt());
        assert!(!coordinator.cancel_prompt());

        assert!(coordinator.begin_prompt());
        assert!(coordinator.begin_shutdown());
        assert!(coordinator.is_shutting_down());
        assert!(!coordinator.cancel_prompt());
        assert!(!coordinator.begin_shutdown());

        // Update handoff enters INSTALLING_UPDATE and never rolls back to IDLE after settlement.
        assert!(coordinator.enter_update_install());
        assert!(coordinator.is_shutting_down());
        assert!(!coordinator.is_ready_to_exit());
        coordinator.mark_host_settled();
        assert!(coordinator.is_host_settled());
        assert!(!coordinator.begin_shutdown());
        assert!(!coordinator.cancel_prompt());

        // Final exit or restart marks READY_TO_EXIT cleanly.
        coordinator.mark_ready_to_exit();
        assert!(coordinator.is_ready_to_exit());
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

        let mut guard = OsSleepGuard::default();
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
                ..RuntimeExitSummary::default()
            },
            true,
        );
        match decision {
            ExitRequestDecision::Prompt(summary) => {
                assert!(summary.active_turns.is_empty());
                assert!(summary.pending_interactions.is_empty());
                assert_eq!(summary.active_worktree_creations, vec![creation]);
            }
            other => {
                panic!("expected Prompt for active worktree creation, got {other:?}")
            }
        }

        coordinator.cancel_prompt();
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
                ..RuntimeExitSummary::default()
            },
            true,
        );
        match decision {
            ExitRequestDecision::Prompt(summary) => {
                assert!(summary.active_turns.is_empty());
                assert!(summary.pending_interactions.is_empty());
                assert!(summary.active_worktree_creations.is_empty());
                assert_eq!(summary.active_checkpoint_restores, vec![restore]);
            }
            other => {
                panic!("expected Prompt for active checkpoint restore, got {other:?}")
            }
        }

        coordinator.cancel_prompt();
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
                ..RuntimeExitSummary::default()
            },
            true,
        );
        match decision {
            ExitRequestDecision::Prompt(summary) => {
                assert!(summary.active_turns.is_empty());
                assert!(summary.pending_interactions.is_empty());
                assert!(summary.active_worktree_creations.is_empty());
                assert!(summary.active_checkpoint_restores.is_empty());
                assert_eq!(summary.active_git_deliveries, vec![delivery]);
            }
            other => {
                panic!("expected Prompt for active git delivery, got {other:?}")
            }
        }

        coordinator.cancel_prompt();
        assert_eq!(
            coordinator.evaluate_exit_request(RuntimeExitSummary::default(), true),
            ExitRequestDecision::ShutdownImmediately
        );
    }

    // Verifies complete exit barrier prompts on active terminals and local Git writes, while
    // exiting immediately when no active blockers are present.
    #[test]
    fn exit_coordinator_handles_complete_blockers_and_allows_idle_exit() {
        use pamu_agent_runtime::model::{
            ActiveLocalGitWriteSummary, ActiveTerminalSummary, LocalGitWriteKind,
        };

        let coordinator = ExitCoordinator::default();

        // Empty exit summary MUST NOT trigger confirmation.
        assert_eq!(
            coordinator.evaluate_exit_request(RuntimeExitSummary::default(), true),
            ExitRequestDecision::ShutdownImmediately
        );

        let terminal = ActiveTerminalSummary {
            terminal_id: uuid::Uuid::new_v4(),
            workspace_id: uuid::Uuid::new_v4(),
            workspace_name: Some("Pamu".into()),
            title: "pwsh".into(),
            shell: "pwsh.exe".into(),
        };
        assert!(matches!(
            coordinator.evaluate_exit_request(
                RuntimeExitSummary {
                    active_terminals: vec![terminal],
                    ..RuntimeExitSummary::default()
                },
                true,
            ),
            ExitRequestDecision::Prompt(summary) if summary.active_terminals.len() == 1
        ));
        coordinator.cancel_prompt();

        let local_git = ActiveLocalGitWriteSummary {
            operation_id: "git-1".into(),
            workspace_id: uuid::Uuid::new_v4(),
            workspace_name: Some("Pamu".into()),
            kind: LocalGitWriteKind::Commit,
            detail: None,
        };
        assert!(matches!(
            coordinator.evaluate_exit_request(
                RuntimeExitSummary {
                    active_local_git_writes: vec![local_git],
                    ..RuntimeExitSummary::default()
                },
                true,
            ),
            ExitRequestDecision::Prompt(summary) if summary.active_local_git_writes.len() == 1
        ));
        coordinator.cancel_prompt();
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
        extract_notification_click_target,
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
        let first = Uuid::new_v4();
        tracker.mark_running(first, Some(ws));
        let mut last = first;
        for _ in 0..MAX_TRACKED_ACTIVE_THREADS {
            last = Uuid::new_v4();
            tracker.mark_running(last, Some(ws));
        }
        assert_eq!(tracker.workspace_id(&first), None);
        assert_eq!(tracker.workspace_id(&last), Some(ws));
        let stale = tracker.drain_stale(&HashSet::new());
        assert_eq!(stale.len(), MAX_TRACKED_ACTIVE_THREADS);
    }
}
