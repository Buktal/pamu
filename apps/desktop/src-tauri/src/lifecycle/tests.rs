//! Unit tests for desktop host lifecycle (`startup`, `window`, `exit`, and `local_logs`).

mod startup_tests {
    use std::fs;

    use super::super::{startup::*, window::is_allowed_webview_navigation};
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
        assert_eq!(error.kind, StorageFailureKind::HigherSchemaVersion);
        assert_eq!(error.summary, UNSUPPORTED_DATA_VERSION_SUMMARY);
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
        assert_eq!(error.kind, StorageFailureKind::HigherSchemaVersion);
        assert_eq!(error.summary, UNSUPPORTED_DATA_VERSION_SUMMARY);
        assert_eq!(fs::read(&db_path).unwrap(), db_before);
        assert_eq!(fs::read_to_string(&settings_path).unwrap(), raw_settings);
    }

    // Confirms a corrupt database header is classified as CorruptDatabase for Startup Recovery Mode.
    #[test]
    fn corrupt_database_classified_for_startup_recovery() {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join(DATABASE_FILE_NAME);
        fs::write(&db_path, b"not a valid sqlite database header!!").unwrap();

        let error = match open_storage_at(dir.path(), dir.path().join("claude-bridge.mjs")) {
            Ok(_) => panic!("expected startup storage to classify corrupt database"),
            Err(failure) => failure,
        };
        assert_eq!(error.kind, StorageFailureKind::CorruptDatabase);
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
        assert_eq!(placement.position, None);
    }

    /// Verifies each theme preference generates a deterministic pre-paint initialization script.
    #[test]
    fn builds_first_frame_theme_script_for_each_mode() {
        assert!(first_frame_theme_script(ThemePreference::Dark).contains("var m='dark'"));
        assert!(first_frame_theme_script(ThemePreference::Light).contains("var m='light'"));
        assert!(first_frame_theme_script(ThemePreference::System).contains("var m='system'"));
    }
}

mod exit_tests {
    use pamu_agent_runtime::{
        MAX_UNSAVED_EXIT_BUFFERS,
        model::{RuntimeExitSummary, UnsavedFileBufferSummary},
    };

    use super::super::exit::*;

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

        // Normal shutdown cannot be clobbered by an update install failure rollback.
        assert!(!coordinator.abort_shutdown_on_install_failure());
        assert!(coordinator.is_shutting_down());

        // Update handoff enters INSTALLING_UPDATE: still blocks ExitRequested while allowing rollback on failure.
        assert!(coordinator.enter_update_install());
        assert!(coordinator.is_shutting_down());
        assert!(!coordinator.is_ready_to_exit());
        coordinator.mark_host_settled();
        assert!(coordinator.is_host_settled());

        assert!(coordinator.abort_shutdown_on_install_failure());
        assert!(!coordinator.is_shutting_down());
        assert!(!coordinator.is_ready_to_exit());
        assert!(coordinator.is_host_settled());

        // Subsequent retry or normal shutdown succeeds and marks READY_TO_EXIT cleanly.
        assert!(coordinator.begin_shutdown());
        coordinator.mark_ready_to_exit();
        assert!(coordinator.is_ready_to_exit());
        assert!(!coordinator.abort_shutdown_on_install_failure());
        assert!(coordinator.is_ready_to_exit());
    }

    // Verifies platform window close classification mirrors macOS Dock hide and Windows/Linux exit barrier semantics.
    #[test]
    fn classifies_window_close_behavior_by_platform_and_fullscreen() {
        assert_eq!(
            classify_window_close(true, true),
            WindowCloseBehavior::LeaveFullScreen
        );
        assert_eq!(
            classify_window_close(true, false),
            WindowCloseBehavior::HideWindow
        );
        assert_eq!(
            classify_window_close(false, false),
            WindowCloseBehavior::RequestExit
        );
        assert_eq!(
            classify_window_close(false, true),
            WindowCloseBehavior::RequestExit
        );
    }

    // Verifies zero active turns + unsaved editor buffers still enter exit confirmation,
    // support cancelling back to idle or confirming shutdown, and enforce the bounded buffer cap.
    #[test]
    fn exit_barrier_gates_on_unsaved_buffers_with_zero_active_turns_and_enforces_bound() {
        let coordinator = ExitCoordinator::default();
        let ws_id = uuid::Uuid::new_v4();

        // Idle runtime with no unsaved buffers exits immediately.
        assert_eq!(
            coordinator.evaluate_exit_request(RuntimeExitSummary::default(), true),
            ExitRequestDecision::ShutdownImmediately
        );

        // Registering unsaved buffers with zero active turns and zero pending interactions MUST gate exit.
        coordinator.set_unsaved_files(vec![
            UnsavedFileBufferSummary {
                workspace_id: ws_id,
                worktree_path: None,
                execution_root_key: None,
                workspace_name: Some("Pamu".into()),
                relative_path: "src/main.rs".into(),
                has_conflict: false,
                missing_on_disk: false,
            },
            // Duplicate path in the same execution root must be deduplicated cleanly.
            UnsavedFileBufferSummary {
                workspace_id: ws_id,
                worktree_path: None,
                execution_root_key: None,
                workspace_name: Some("Pamu".into()),
                relative_path: "src\\main.rs".into(),
                has_conflict: true,
                missing_on_disk: false,
            },
        ]);

        let decision = coordinator.evaluate_exit_request(RuntimeExitSummary::default(), true);
        match decision {
            ExitRequestDecision::Prompt(summary) => {
                assert!(summary.active_turns.is_empty());
                assert!(summary.pending_interactions.is_empty());
                assert_eq!(summary.unsaved_files.len(), 1);
                assert_eq!(summary.unsaved_files[0].relative_path, "src/main.rs");
            }
            other => panic!("expected Prompt with unsaved buffer, got {other:?}"),
        }

        // User can cancel the prompt and return to editing.
        assert!(coordinator.cancel_prompt());
        assert!(!coordinator.is_shutting_down());

        // Re-triggering prompt and confirming shutdown works cleanly.
        assert!(matches!(
            coordinator.evaluate_exit_request(RuntimeExitSummary::default(), true),
            ExitRequestDecision::Prompt(_)
        ));
        assert!(coordinator.begin_shutdown());
        assert_eq!(
            coordinator.evaluate_exit_request(RuntimeExitSummary::default(), true),
            ExitRequestDecision::AlreadyShuttingDown
        );

        // Verify upper bound cap at MAX_UNSAVED_EXIT_BUFFERS.
        let fresh = ExitCoordinator::default();
        let overflow: Vec<UnsavedFileBufferSummary> = (0..(MAX_UNSAVED_EXIT_BUFFERS + 20))
            .map(|idx| UnsavedFileBufferSummary {
                workspace_id: ws_id,
                worktree_path: None,
                execution_root_key: None,
                workspace_name: Some("Pamu".into()),
                relative_path: format!("file-{idx}.txt"),
                has_conflict: false,
                missing_on_disk: false,
            })
            .collect();
        fresh.set_unsaved_files(overflow);
        assert_eq!(fresh.unsaved_files().len(), MAX_UNSAVED_EXIT_BUFFERS);

        // Clearing unsaved buffers allows immediate exit again.
        fresh.set_unsaved_files(Vec::new());
        assert_eq!(
            fresh.evaluate_exit_request(RuntimeExitSummary::default(), true),
            ExitRequestDecision::ShutdownImmediately
        );
    }

    // Verifies ExitCoordinator deduplicates unsaved buffers by `(workspace_id, execution_root_key, relative_path)`
    // so identical relative paths across main workspace and distinct worktrees stay isolated.
    #[test]
    fn exit_coordinator_isolates_unsaved_buffers_by_execution_root_key() {
        let coordinator = ExitCoordinator::default();
        let ws_id = uuid::Uuid::new_v4();
        let wt_a = r"D:\Worktrees\1111aaaa\repo";
        let wt_b = r"D:\Worktrees\2222bbbb\repo";

        coordinator.set_unsaved_files(vec![
            UnsavedFileBufferSummary {
                workspace_id: ws_id,
                worktree_path: None,
                execution_root_key: None,
                workspace_name: Some("repo".into()),
                relative_path: "src/lib.rs".into(),
                has_conflict: false,
                missing_on_disk: false,
            },
            UnsavedFileBufferSummary {
                workspace_id: ws_id,
                worktree_path: Some(wt_a.into()),
                execution_root_key: None,
                workspace_name: Some("repo".into()),
                relative_path: "src/lib.rs".into(),
                has_conflict: false,
                missing_on_disk: false,
            },
            // Duplicate within wt_a using alternate slash/trailing separator must deduplicate.
            UnsavedFileBufferSummary {
                workspace_id: ws_id,
                worktree_path: Some("D:/Worktrees/1111aaaa/repo/".into()),
                execution_root_key: None,
                workspace_name: Some("repo".into()),
                relative_path: "src\\lib.rs".into(),
                has_conflict: true,
                missing_on_disk: false,
            },
            UnsavedFileBufferSummary {
                workspace_id: ws_id,
                worktree_path: Some(wt_b.into()),
                execution_root_key: None,
                workspace_name: Some("repo".into()),
                relative_path: "src/lib.rs".into(),
                has_conflict: false,
                missing_on_disk: false,
            },
        ]);

        let all = coordinator.unsaved_files();
        assert_eq!(all.len(), 3);
        assert_eq!(
            coordinator
                .unsaved_files_for_execution_root(ws_id, "")
                .len(),
            1
        );
        assert!(coordinator.has_unsaved_files_for_execution_root(ws_id, wt_a));
        assert!(coordinator.has_unsaved_files_for_execution_root(ws_id, wt_b));
        assert!(
            !coordinator.has_unsaved_files_for_execution_root(ws_id, r"D:\Worktrees\3333cccc\repo")
        );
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
                unsaved_files: Vec::new(),
                active_worktree_creations: vec![creation.clone()],
                active_checkpoint_restores: Vec::new(),
                active_git_deliveries: Vec::new(),
                active_compactions: Vec::new(),
                active_mcp_servers: 0,
                ..RuntimeExitSummary::default()
            },
            true,
        );
        match decision {
            ExitRequestDecision::Prompt(summary) => {
                assert!(summary.active_turns.is_empty());
                assert!(summary.pending_interactions.is_empty());
                assert!(summary.unsaved_files.is_empty());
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
            execution_root: r"D:\Project\Pamu".into(),
            selected_file_count: 3,
        };

        let decision = coordinator.evaluate_exit_request(
            RuntimeExitSummary {
                shutting_down: false,
                active_turns: Vec::new(),
                pending_interactions: Vec::new(),
                unsaved_files: Vec::new(),
                active_worktree_creations: Vec::new(),
                active_checkpoint_restores: vec![restore.clone()],
                active_git_deliveries: Vec::new(),
                active_compactions: Vec::new(),
                active_mcp_servers: 0,
                ..RuntimeExitSummary::default()
            },
            true,
        );
        match decision {
            ExitRequestDecision::Prompt(summary) => {
                assert!(summary.active_turns.is_empty());
                assert!(summary.pending_interactions.is_empty());
                assert!(summary.unsaved_files.is_empty());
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
            execution_root: r"D:\Project\Pamu".into(),
            branch_name: Some("feat/remote-delivery".into()),
            remote_name: Some("origin".into()),
        };

        let decision = coordinator.evaluate_exit_request(
            RuntimeExitSummary {
                shutting_down: false,
                active_turns: Vec::new(),
                pending_interactions: Vec::new(),
                unsaved_files: Vec::new(),
                active_worktree_creations: Vec::new(),
                active_checkpoint_restores: Vec::new(),
                active_git_deliveries: vec![delivery.clone()],
                active_compactions: Vec::new(),
                active_mcp_servers: 0,
                ..RuntimeExitSummary::default()
            },
            true,
        );
        match decision {
            ExitRequestDecision::Prompt(summary) => {
                assert!(summary.active_turns.is_empty());
                assert!(summary.pending_interactions.is_empty());
                assert!(summary.unsaved_files.is_empty());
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

    // Verifies complete exit barrier prompts on active terminals, local Git writes, in-flight MCP
    // tool calls, and installer tasks, while exiting immediately when only idle MCP servers exist.
    #[test]
    fn exit_coordinator_handles_complete_blockers_and_ignores_idle_mcp_servers() {
        use pamu_agent_runtime::{
            host_contracts::{InstallAction, InstallStage},
            model::{
                ActiveInstallerTaskSummary, ActiveLocalGitWriteSummary, ActiveMcpToolCallSummary,
                ActiveTerminalSummary, LocalGitWriteKind,
            },
        };

        let coordinator = ExitCoordinator::default();

        // Idle connected MCP servers alone MUST NOT trigger confirmation.
        assert_eq!(
            coordinator.evaluate_exit_request(
                RuntimeExitSummary {
                    active_mcp_servers: 4,
                    ..RuntimeExitSummary::default()
                },
                true,
            ),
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

        let mcp_call = ActiveMcpToolCallSummary {
            call_id: "call-1".into(),
            server_id: "srv-1".into(),
            server_name: "github".into(),
            tool_name: "search".into(),
        };
        assert!(matches!(
            coordinator.evaluate_exit_request(
                RuntimeExitSummary {
                    active_mcp_servers: 1,
                    active_mcp_tool_calls: vec![mcp_call],
                    ..RuntimeExitSummary::default()
                },
                true,
            ),
            ExitRequestDecision::Prompt(summary) if summary.active_mcp_tool_calls.len() == 1
        ));
        coordinator.cancel_prompt();

        let installer_task = ActiveInstallerTaskSummary {
            task_id: "task-1".into(),
            target_id: "claude".into(),
            display_name: "Claude Code".into(),
            action: InstallAction::Upgrade,
            stage: InstallStage::Running,
        };
        let merged = coordinator
            .merge_host_exit_summary(RuntimeExitSummary::default(), vec![installer_task.clone()]);
        assert_eq!(merged.active_installer_tasks, vec![installer_task]);
        assert!(matches!(
            coordinator.evaluate_exit_request(merged, true),
            ExitRequestDecision::Prompt(summary) if summary.active_installer_tasks.len() == 1
        ));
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
}

mod local_logs_tests {
    use std::{
        fs::File,
        time::{Duration, SystemTime},
    };

    use super::super::local_logs::*;

    /// Removes expired logs while keeping fresh archives (including slightly-over-5MiB rotations) and unrelated files.
    #[test]
    fn sweeps_only_owned_closed_logs() {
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

        sweep(directory.path(), now, false).unwrap();
        assert!(directory.path().join("pamu.log").exists());
        assert!(directory.path().join("unrelated.log").exists());
        assert!(directory.path().join("pamu_fresh.log").exists());
        assert!(!directory.path().join("pamu_old.log").exists());

        sweep(directory.path(), now, true).unwrap();
        assert!(!directory.path().join("pamu.log").exists());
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
        sweep(directory.path(), now, false).unwrap();
        assert!(directory.path().join("pamu_0.log").exists());

        // Pushing over the budget trims the oldest archive (`pamu_0.log`) while keeping newer ones.
        let active = File::create(directory.path().join("pamu.log")).unwrap();
        active.set_len(1024).unwrap();
        active.set_modified(now).unwrap();

        sweep(directory.path(), now, false).unwrap();
        assert!(!directory.path().join("pamu_0.log").exists());
        assert!(directory.path().join("pamu_4.log").exists());
        assert!(directory.path().join("pamu.log").exists());
    }
}
