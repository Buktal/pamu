//! Orchestrates two-phase desktop startup (`install_host_services` + lazy `ensure_main_window`),
//! foreground activation, headless dialog suppression, UI readiness verification, and run events.

use std::{path::PathBuf, sync::Arc, time::Duration};

use pamu_agent_runtime::{
    CommandFailureCode,
    diagnostics::{self, stage},
    host_contracts::{DeepLinkRoute, NotificationClickedEvent, UiFailure},
};
use tauri::{AppHandle, Manager, RunEvent};
use tauri_specta::Event;
use uuid::Uuid;

use crate::{
    commands::{HostCommandError, HostResult},
    host::{DesktopHost, OpenedHostServices},
    host_store::settings::resolve_is_english,
    ipc::events::{
        DeepLinkReceivedPushEvent, NotificationClickedPushEvent, WorkspaceLaunchRequestedPushEvent,
    },
    lifecycle::{
        auto_archive,
        autostart::{self, InitialWindowAction},
        cli::{DeepLinkArg, DesktopLaunchMode},
        crash, deep_link, exit, idle_exit, keep_awake, local_logs,
        native_failure::{
            FailureNotice, IssueSeverity, LocalizedText, TITLE_LOGS_UNAVAILABLE,
            TITLE_STARTUP_FAILURE, TITLE_UI_ERROR, format_native_numbered_message,
            handle_storage_open_failure, show_issue,
        },
        scheduled_tasks,
        subscriptions::{
            TerminalSubscriptions, ThreadSubscriptions, spawn_runtime_event_forwarders,
        },
        tray, wake_monitor,
        window::{
            MAIN_WINDOW, attach_window_state_listener, available_monitor_work_areas,
            build_main_window, resolve_monitor_work_area_placement,
        },
    },
    providers::codex_auth_watcher::CodexAuthWatcher,
};

use super::{
    state::{DeferredNativeFailure, FALLBACK, HostStartupError, READY, WAITING},
    storage::{DATABASE_FILE_NAME, OpenedStorageBundle, StartupStorageError, open_storage},
};

const UI_TIMEOUT: Duration = Duration::from_secs(20);
/// Notification `extra` payload key identifying the clicked thread UUID.
pub(crate) const NOTIFICATION_THREAD_ID_KEY: &str = "threadId";
/// Notification `extra` payload key identifying the optional workspace UUID of the clicked thread.
pub(crate) const NOTIFICATION_WORKSPACE_ID_KEY: &str = "workspaceId";

/// Initializes diagnostics, launch mode, and any cold-start CLI workspace or deep link, then opens storage.
pub fn initialize(
    app: &AppHandle,
    mode: DesktopLaunchMode,
    initial_workspace: Option<PathBuf>,
    initial_deep_link: Option<DeepLinkArg>,
) {
    let run_id = Uuid::new_v4();
    let logs = local_logs::start(app, run_id);
    crash::install(
        app.path().app_log_dir().ok(),
        app.package_info().version.to_string(),
        run_id,
    );
    let host = app.state::<DesktopHost>();
    host.startup.configure_launch_mode(mode);
    if let Some(workspace_path) = initial_workspace {
        host.startup
            .queue_cold_workspace_launch(workspace_path.to_string_lossy().into_owned());
    }
    if let Some(arg) = initial_deep_link {
        match arg {
            DeepLinkArg::Raw(raw_url) => {
                if let Some(route) = deep_link::validate_incoming_deep_link_url(&raw_url) {
                    host.startup.enqueue_deep_link(route);
                }
            }
            DeepLinkArg::RejectedArgv { redacted } => {
                deep_link::log_rejected_deep_link_argv(&redacted);
            }
        }
    }
    idle_exit::sync_macos_dock_policy(app, mode, false);
    host.set_local_logs(logs);
    #[cfg(unix)]
    if pamu_platform::host::raise_file_descriptor_limit().is_err() {
        diagnostics::failure(stage::HOST, "无法提高可用文件描述符上限");
    }
    #[cfg(unix)]
    host.exit.track_background_task(async {
        let msg = if pamu_platform::login_shell_env::hydrate_login_shell_env()
            .await
            .is_some()
        {
            "已完成登录 Shell 环境变量快照采集"
        } else {
            "登录 Shell 环境变量采集超时或未命中，沿用默认环境"
        };
        diagnostics::info(stage::HOST, msg);
    });
    host.set_updater(crate::updater::UpdateManager::new(app.clone()));
    diagnostics::info(
        stage::STARTUP,
        match mode {
            DesktopLaunchMode::Foreground => "开始启动 Pamu",
            DesktopLaunchMode::Autostart => "开始以开机自启模式启动 Pamu",
            DesktopLaunchMode::BackgroundMcp => "开始以后台模式启动 Pamu",
        },
    );

    let app = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let result = open_storage(&app, run_id);
        let host = app.clone();
        let _ = app.run_on_main_thread(move || finish_storage_phase(&host, result));
    });
}

/// Completes phase-1 startup on the main thread, installing services and enforcing reachability guards.
fn finish_storage_phase(app: &AppHandle, result: Result<OpenedStorageBundle, StartupStorageError>) {
    match result {
        Ok(bundle) => {
            install_host_services(app, bundle);
            let desktop = app.state::<DesktopHost>();
            let start_minimized_to_tray = desktop
                .services()
                .is_some_and(|services| services.settings.current().start_minimized_to_tray);
            let launch_mode = desktop.startup.launch_mode();
            let pending_activation = desktop.startup.has_pending_activation();
            let tray_available = desktop.tray.is_available();
            let dock_policy = idle_exit::desired_macos_dock_policy(
                launch_mode,
                desktop.startup.has_opened_main_window(),
            );
            match autostart::resolve_initial_window_action(
                cfg!(target_os = "macos"),
                launch_mode,
                start_minimized_to_tray,
                pending_activation,
                tray_available,
                dock_policy,
            ) {
                InitialWindowAction::CreateMainWindow => {
                    if launch_mode == DesktopLaunchMode::Autostart
                        && start_minimized_to_tray
                        && !pending_activation
                        && !cfg!(target_os = "macos")
                        && !tray_available
                    {
                        diagnostics::info(
                            stage::WINDOW,
                            "静默开机自启未检测到可用系统托盘，已自动回退显示主窗口",
                        );
                    }
                    let _ = desktop.startup.take_pending_activation();
                    ensure_main_window(app);
                }
                InitialWindowAction::StaySilentResident => {
                    diagnostics::info(
                        stage::STARTUP,
                        "已完成静默开机自启驻留（已禁用 15 分钟无窗空闲自动退出）",
                    );
                }
                InitialWindowAction::StayHeadlessMcpWithIdleExit => {
                    idle_exit::spawn_headless_idle_monitor(app);
                }
            }
        }
        Err(StartupStorageError::Storage { data_dir, failure }) => {
            handle_background_or_foreground_storage_failure(
                app,
                data_dir.join(DATABASE_FILE_NAME),
                *failure,
            );
        }
        Err(StartupStorageError::Fatal(summary)) => {
            let notice = FailureNotice {
                stage: stage::STORAGE,
                phase: LocalizedText::new("用户数据", "User Data"),
                summary,
            };
            handle_background_or_foreground_fatal_failure(app, notice);
        }
    }
}

/// Records controlled storage errors silently in headless mode or shows the native recovery dialog.
fn handle_background_or_foreground_storage_failure(
    app: &AppHandle,
    database_path: PathBuf,
    failure: crate::lifecycle::native_failure::StartupStorageFailure,
) {
    let host = app.state::<DesktopHost>();
    if host.startup.should_suppress_native_dialogs() {
        let error_id = diagnostics::failure(stage::STORAGE, "后台模式无法打开 Pamu 用户数据");
        let controlled = HostStartupError::from_storage_failure(&failure, error_id);
        host.startup.record_startup_error(controlled.clone());
        start_degraded_local_mcp_pipe(app, controlled);
        host.startup
            .set_deferred_native_failure(DeferredNativeFailure::Storage {
                database_path,
                failure: Box::new(failure),
            });
        idle_exit::spawn_headless_idle_monitor(app);
        return;
    }
    handle_storage_open_failure(app, database_path, failure);
}

/// Records controlled fatal startup errors silently in headless mode or displays the fatal prompt.
fn handle_background_or_foreground_fatal_failure(app: &AppHandle, notice: FailureNotice) {
    let host = app.state::<DesktopHost>();
    if host.startup.should_suppress_native_dialogs() {
        let error_id = diagnostics::failure(notice.stage, notice.summary.zh);
        let controlled = HostStartupError::from_fatal_notice(&notice, error_id);
        host.startup.record_startup_error(controlled.clone());
        start_degraded_local_mcp_pipe(app, controlled);
        host.startup
            .set_deferred_native_failure(DeferredNativeFailure::Fatal { notice, error_id });
        idle_exit::spawn_headless_idle_monitor(app);
        return;
    }
    fail_startup(app, notice);
}

/// Phase 1: Installs storage, runtime services, background workers, menu, tray, and notifications
/// without creating a WebView or arming the 20-second UI readiness timeout.
fn install_host_services(app: &AppHandle, bundle: OpenedStorageBundle) {
    let host = app.state::<DesktopHost>();
    let initial = bundle.settings.current();
    spawn_runtime_event_forwarders(app, &host.exit, &bundle.services);
    let mcp_host = initialize_local_mcp_host(app, &host, &bundle);
    let OpenedStorageBundle {
        settings,
        secrets,
        resolver,
        services,
        run_marker,
        vault_error,
        ..
    } = bundle;
    host.startup.set_vault_error(vault_error);
    attach_vault_healthy_hook(app, &secrets);
    let codex_auth_watcher =
        CodexAuthWatcher::start(app.clone(), settings.clone(), services.runtime.clone());
    let auto_archive = auto_archive::AutoArchiveScheduler::start(
        app.clone(),
        settings.clone(),
        services.runtime.clone(),
    );
    let (update_settings, runtime, scheduled, worktrees) = (
        settings.clone(),
        services.runtime.clone(),
        services.scheduled_tasks.clone(),
        services.worktrees.clone(),
    );

    if !host.install_services(OpenedHostServices {
        settings,
        secrets,
        resolver,
        runtime: services.runtime,
        terminals: services.terminals,
        git: services.git,
        pull_requests: services.pull_requests,
        text_generation: services.text_generation,
        workspace_files: services.workspace_files,
        attachments: services.attachments,
        worktrees: services.worktrees,
        checkpoints: services.checkpoints,
        scheduled_tasks: services.scheduled_tasks,
        thread_subscriptions: ThreadSubscriptions::for_threads(),
        terminal_subscriptions: TerminalSubscriptions::for_terminals(),
        worktree_probes: crate::commands::worktrees::WorktreeProbeCoordinator::default(),
        codex_auth_watcher,
        auto_archive,
        mcp_host: mcp_host.clone(),
        run_marker,
    }) {
        diagnostics::failure(stage::STARTUP, "桌面宿主服务重复初始化");
    }
    host.startup.mark_services_installed();
    if initial.local_mcp.enabled && initial.local_mcp.http_enabled {
        host.exit.track_background_task(async move {
            if mcp_host.sync_external_http().await.is_err() {
                diagnostics::failure(stage::HOST, "启动本地 MCP 外部 HTTP 监听失败");
            }
        });
    }

    let host_wake_monitor = wake_monitor::HostWakeMonitor::for_app(app.clone());
    if let Some(updater) = host.updater() {
        updater.start_background_checks(update_settings, host_wake_monitor.subscribe());
    }
    keep_awake::spawn_keep_awake_monitor(app, runtime.clone(), scheduled.clone());
    scheduled_tasks::spawn_scheduled_task_runner(app, scheduled, host_wake_monitor.clone());
    host_wake_monitor.spawn(app);
    spawn_ctrl_c_shutdown_listener(app, &host.exit);
    host.exit.track_background_task(async move {
        tokio::join!(
            runtime.hydrate_cached_provider_catalogs(),
            worktrees.sweep_stale_trash_dirs(),
        );
    });

    #[cfg(target_os = "macos")]
    crate::lifecycle::window::install_macos_menu(app);
    if autostart::should_mount_startup_tray(
        cfg!(target_os = "macos"),
        host.startup.launch_mode(),
        initial.close_to_tray,
        initial.start_minimized_to_tray,
        host.startup.has_pending_activation(),
    ) {
        install_startup_tray(app, &host);
    }
    install_notification_action_listener(app);
}

/// Registers the secret-vault healthy callback clearing any startup `vault_error` banner automatically.
fn attach_vault_healthy_hook(
    app: &AppHandle,
    secrets: &crate::host_store::secrets::InstanceSecretStore,
) {
    let app_for_vault_healthy = app.clone();
    secrets.attach_on_healthy_hook(Arc::new(move || {
        if let Some(desktop) = app_for_vault_healthy.try_state::<DesktopHost>() {
            desktop.startup.clear_vault_error();
        }
    }));
}

/// Installs the native system tray during startup, offloading Linux D-Bus probing off the main thread.
fn install_startup_tray(app: &AppHandle, host: &DesktopHost) {
    #[cfg(target_os = "linux")]
    {
        let tray_app = app.clone();
        host.exit.track_background_task(async move {
            let _ = tray::ensure_system_tray_async(tray_app).await;
        });
    }
    #[cfg(not(target_os = "linux"))]
    {
        let _ = host;
        tray::install_system_tray(app);
    }
}

/// Constructs `LocalMcpHost`, attaches external MCP OAuth hooks, and binds its local IPC listener.
fn initialize_local_mcp_host(
    app: &AppHandle,
    host: &DesktopHost,
    bundle: &OpenedStorageBundle,
) -> Arc<crate::mcp_host::LocalMcpHost> {
    let tauri::async_runtime::RuntimeHandle::Tokio(rt_handle) = tauri::async_runtime::handle();
    let _enter = rt_handle.enter();
    let data_dir = bundle.settings.data_directory();
    let host_toolkit =
        crate::browser_preview::DesktopHostToolkitProvider::new(host.browser_preview.clone());
    let mcp_host = crate::mcp_host::LocalMcpHost::new_with_toolkit(
        bundle.services.clone(),
        data_dir.clone(),
        Arc::clone(&bundle.settings),
        Arc::clone(&bundle.secrets),
        host_toolkit,
        Some(host.startup.local_ipc_tracker()),
        host.exit.shutdown_token(),
    );
    let oauth_for_status = Arc::clone(mcp_host.oauth_manager());
    bundle
        .external_mcp_resolver
        .attach_oauth_status_hook(Arc::new(move |server_id| {
            oauth_for_status.oauth_status(server_id)
        }));
    let mcp_host_for_secrets = Arc::clone(&mcp_host);
    bundle
        .external_mcp_resolver
        .attach_extra_secrets_hook(Arc::new(move || {
            mcp_host_for_secrets.collect_active_oauth_gateway_secrets()
        }));
    let _ = bundle
        .services
        .runtime
        .attach_internal_mcp_bridge(mcp_host.weak_internal_bridge());
    if crate::mcp_host::resolve_local_ipc_endpoint(&app.config().identifier, &data_dir)
        .and_then(|endpoint| mcp_host.start_local_pipe(endpoint))
        .is_ok()
    {
        diagnostics::info(stage::HOST, "已启动本地 MCP 安全管道监听");
    } else {
        diagnostics::failure(stage::HOST, "无法绑定本地 MCP 安全管道");
    }
    mcp_host
}

/// Starts a degraded local IPC responder so headless `pamu mcp` clients receive controlled startup errors.
fn start_degraded_local_mcp_pipe(app: &AppHandle, error: HostStartupError) {
    let Ok(data_dir) = app.path().app_data_dir() else {
        return;
    };
    let host = app.state::<DesktopHost>();
    let tauri::async_runtime::RuntimeHandle::Tokio(rt_handle) = tauri::async_runtime::handle();
    let _enter = rt_handle.enter();
    if let Ok(endpoint) =
        crate::mcp_host::resolve_local_ipc_endpoint(&app.config().identifier, &data_dir)
        && let Ok(server) = crate::mcp_host::DegradedLocalPipeServer::start(
            endpoint,
            error,
            host.exit.shutdown_token(),
        )
    {
        host.set_degraded_mcp_pipe(server);
    }
}

/// Phase 2: Lazily constructs and focuses the primary WebView window once host services are ready,
/// promoting macOS Dock policy to `Regular`, disarming headless idle auto-exit, and arming `UI_TIMEOUT`.
pub fn ensure_main_window(app: &AppHandle) -> bool {
    let host = app.state::<DesktopHost>();
    if app.get_window(MAIN_WINDOW).is_some() {
        focus_main_window(app);
        return true;
    }
    let Some(services) = host.services() else {
        host.startup.request_pending_activation();
        return false;
    };
    if !host.startup.try_claim_main_window_creation() {
        focus_main_window(app);
        return true;
    }

    idle_exit::sync_macos_dock_policy(app, host.startup.launch_mode(), true);

    let initial = services.settings.current();
    let monitors = available_monitor_work_areas(app);
    let placement = resolve_monitor_work_area_placement(initial.window, &monitors);
    let config = app
        .config()
        .app
        .windows
        .iter()
        .find(|config| config.label == MAIN_WINDOW);
    let window = config.and_then(|config| build_main_window(app, config, &initial, placement));
    let Some(window) = window else {
        host.startup.mark_foreground_activated();
        fail_startup(
            app,
            FailureNotice {
                stage: stage::WINDOW,
                phase: LocalizedText::new("创建主窗口", "Main Window"),
                summary: LocalizedText::new(
                    "无法创建 Pamu 主窗口",
                    "Could not create the main Pamu window.",
                ),
            },
        );
        return false;
    };
    if placement.maximized {
        let _ = window.maximize();
    }
    attach_window_state_listener(&window);
    host.startup.mark_main_window_opened();
    diagnostics::info(stage::WINDOW, "已创建主窗口");
    focus_main_window(app);
    arm_ui_ready_timeout(app);
    true
}

/// Attaches the OS notification activation listener lazily creating or focusing `MAIN_WINDOW`.
fn install_notification_action_listener(app: &AppHandle) {
    use tauri_plugin_notification::NotificationExt;
    let host = app.clone();
    let _ = app.notification().on_action(move |performed| {
        let target = extract_notification_click_target(performed);
        let focus_host = host.clone();
        let _ = host.run_on_main_thread(move || {
            let desktop = focus_host.state::<DesktopHost>();
            if desktop.startup.is_ready() && focus_host.get_window(MAIN_WINDOW).is_some() {
                focus_main_window(&focus_host);
                if let Some(payload) = target {
                    let _ = NotificationClickedPushEvent(payload).emit_to(&focus_host, MAIN_WINDOW);
                }
            } else {
                if let Some(payload) = target {
                    desktop.startup.set_pending_notification_click(payload);
                }
                activate_on_main_thread(&focus_host);
            }
        });
    });
}

/// Arms a tracked OS `Ctrl+C` listener so console interrupts settle gracefully and clear `running`.
fn spawn_ctrl_c_shutdown_listener(app: &AppHandle, exit: &exit::ExitCoordinator) {
    let shutdown = exit.shutdown_token();
    let app_handle = app.clone();
    exit.track_background_task(async move {
        tokio::select! {
            _ = shutdown.cancelled() => {},
            result = tokio::signal::ctrl_c() => {
                if result.is_ok() {
                    exit::execute_shutdown(app_handle);
                }
            }
        }
    });
}

/// Arms the 20-second first-render timeout: logs only in debug builds, and shows a non-destructive
/// reload/keep-waiting native prompt in release builds without hiding the window or exiting.
pub(crate) fn arm_ui_ready_timeout(app: &AppHandle) {
    let host = app.state::<DesktopHost>();
    host.startup.mark_ui_timeout_armed();
    let shutdown = host.exit.shutdown_token();
    let app_handle = app.clone();
    host.exit.track_background_task(async move {
        tokio::select! {
            _ = shutdown.cancelled() => return,
            _ = tokio::time::sleep(UI_TIMEOUT) => {}
        }
        let host = app_handle.clone();
        let _ = app_handle.run_on_main_thread(move || {
            let startup = &host.state::<DesktopHost>().startup;
            if startup.phase() != WAITING || !startup.has_opened_main_window() {
                return;
            }
            let page_load_finished = startup.page_load_finished();
            diagnostics::failure(
                stage::UI,
                if page_load_finished {
                    "等待 Pamu 首屏就绪超时（页面已加载完成）"
                } else {
                    "等待 Pamu 首屏就绪超时（页面仍在加载）"
                },
            );
            #[cfg(not(debug_assertions))]
            crate::lifecycle::native_failure::show_ui_ready_timeout_dialog(
                &host,
                page_load_finished,
            );
        });
    });
}

/// Extracts typed thread navigation metadata from an OS notification activation payload.
pub(in crate::lifecycle) fn extract_notification_click_target(
    performed: &tauri_plugin_notification::ActionPerformed,
) -> Option<NotificationClickedEvent> {
    let extra = performed.notification()?.extra();
    let thread_id = extra
        .get(NOTIFICATION_THREAD_ID_KEY)
        .and_then(|value| value.as_str())
        .and_then(|raw| Uuid::parse_str(raw).ok())?;
    let workspace_id = extra
        .get(NOTIFICATION_WORKSPACE_ID_KEY)
        .and_then(|value| value.as_str())
        .and_then(|raw| Uuid::parse_str(raw).ok());
    Some(NotificationClickedEvent {
        thread_id,
        workspace_id,
    })
}

/// Presents a last-resort failure summary when `AppHandle` could not be constructed,
/// suppressing blocking native dialogs when launched with MCP `--background`.
pub fn show_host_initialization_failure(mode: DesktopLaunchMode) -> ! {
    let id = Uuid::new_v4();
    let english = resolve_is_english(crate::host_store::settings::LanguagePreference::System);
    let body_text = if english {
        "Stage: Desktop host initialization\nCould not initialize the Pamu desktop host."
    } else {
        "阶段：初始化桌面宿主\n无法初始化 Pamu 桌面宿主"
    };
    let message = format_native_numbered_message(body_text, id, english);
    eprintln!("{message}");
    let suppress_dialog = matches!(mode, DesktopLaunchMode::BackgroundMcp);
    #[cfg(windows)]
    if !suppress_dialog {
        pamu_platform::host::show_fatal_error_dialog(TITLE_STARTUP_FAILURE.get(english), &message);
    }
    #[cfg(not(windows))]
    let _ = suppress_dialog;
    std::process::exit(1);
}

/// Restores and focuses the primary window, lazily creating it if running headless,
/// or coalescing activation requests while storage is still initializing.
pub fn activate(app: &AppHandle) {
    let host = app.clone();
    let _ = app.run_on_main_thread(move || activate_on_main_thread(&host));
}

/// Focuses or lazily creates the primary window and delivers a validated CLI workspace launch
/// (`pamu .` / `pamu <dir>`) to the frontend once its listener is attached.
pub fn open_workspace_from_cli(app: &AppHandle, workspace_path: PathBuf) {
    let path = workspace_path.to_string_lossy().into_owned();
    let host = app.clone();
    let _ = app.run_on_main_thread(move || {
        let desktop = host.state::<DesktopHost>();
        let main_window_present = host.get_window(MAIN_WINDOW).is_some();
        if let Some(event) = desktop
            .startup
            .route_workspace_launch(path, main_window_present)
        {
            focus_main_window(&host);
            let _ = WorkspaceLaunchRequestedPushEvent(event).emit_to(&host, MAIN_WINDOW);
        } else {
            activate_on_main_thread(&host);
        }
    });
}

/// Enqueues a validated runtime deep link into the monotonic `peek`/`ack` slot, brings or creates
/// the primary window in foreground, and emits a push wakeup when the WebView is already ready.
pub fn deliver_deep_link(app: &AppHandle, route: DeepLinkRoute) {
    let host = app.clone();
    let _ = app.run_on_main_thread(move || {
        let desktop = host.state::<DesktopHost>();
        let event = desktop.startup.enqueue_deep_link(route);
        if desktop.startup.is_ready() && host.get_window(MAIN_WINDOW).is_some() {
            focus_main_window(&host);
            let _ = DeepLinkReceivedPushEvent(event).emit_to(&host, MAIN_WINDOW);
        } else {
            activate_on_main_thread(&host);
        }
    });
}

/// Executes main-thread activation logic, surfacing deferred startup failures or lazily building UI.
fn activate_on_main_thread(app: &AppHandle) {
    let desktop = app.state::<DesktopHost>();
    desktop.startup.set_pending_fullscreen_hide(false);
    if let Some(deferred) = desktop.startup.take_deferred_native_failure() {
        desktop.startup.mark_foreground_activated();
        idle_exit::sync_macos_dock_policy(app, desktop.startup.launch_mode(), true);
        match deferred {
            DeferredNativeFailure::Storage {
                database_path,
                failure,
            } => handle_storage_open_failure(app, database_path, *failure),
            DeferredNativeFailure::Fatal { notice, error_id } => {
                show_issue(
                    app,
                    TITLE_STARTUP_FAILURE,
                    &notice,
                    error_id,
                    IssueSeverity::Fatal,
                );
            }
        }
        return;
    }
    if !desktop.startup.are_services_installed() {
        desktop.startup.request_pending_activation();
        return;
    }
    if app.get_window(MAIN_WINDOW).is_none() {
        ensure_main_window(app);
        return;
    }
    match desktop.startup.phase() {
        WAITING => desktop.startup.request_pending_activation(),
        READY | FALLBACK => focus_main_window(app),
        _ => {}
    }
}

/// Restores and focuses an existing primary window using official Tauri window operations.
pub(crate) fn focus_main_window(app: &AppHandle) {
    if let Some(desktop) = app.try_state::<DesktopHost>() {
        desktop.startup.set_pending_fullscreen_hide(false);
    }
    let Some(window) = app.get_window(MAIN_WINDOW) else {
        return;
    };
    if window
        .unminimize()
        .and_then(|()| window.show())
        .and_then(|()| window.set_focus())
        .is_ok()
    {
        diagnostics::info(stage::ACTIVATION, "已唤起已有主窗口");
    } else {
        diagnostics::failure(stage::ACTIVATION, "无法唤起已有主窗口");
    }
}

/// Completes first-render readiness, flushes pending activation/notification clicks, and warns on degraded logs.
pub(crate) fn handle_main_window_ready(app: &AppHandle) -> HostResult<()> {
    let host = app.state::<DesktopHost>();
    let became_ready = host.startup.mark_ready().map_err(|s| {
        HostCommandError::host(CommandFailureCode::HostCommandFailed, stage::STARTUP, s)
    })?;
    if !became_ready {
        return Ok(());
    }
    diagnostics::info(stage::READY, "首屏已就绪");
    if host.startup.take_pending_activation() {
        focus_main_window(app);
    }
    if let Some(payload) = host.startup.take_pending_notification_click() {
        let _ = NotificationClickedPushEvent(payload).emit_to(app, MAIN_WINDOW);
    }
    if let Some(id) = host.local_logs().and_then(|logs| logs.log_failure_id) {
        let notice = FailureNotice {
            stage: stage::LOGGING,
            phase: LocalizedText::new("本地日志", "Local Logs"),
            summary: LocalizedText::new(
                "无法写入本地日志",
                "Could not write to local diagnostic log files.",
            ),
        };
        show_issue(
            app,
            TITLE_LOGS_UNAVAILABLE,
            &notice,
            id,
            IssueSeverity::Warning,
        );
    }
    Ok(())
}

/// Records a controlled UI failure summary without retaining raw script or React exception payloads.
pub(crate) fn handle_report_ui_failure(app: &AppHandle, kind: UiFailure) -> HostResult<Uuid> {
    let summary = match kind {
        UiFailure::Render => "Pamu 界面渲染失败",
        UiFailure::Recoverable => "Pamu 界面从渲染异常中恢复",
        UiFailure::Script => "Pamu 界面脚本发生异常",
        UiFailure::UnhandledRejection => "Pamu 界面异步操作发生异常",
    };
    let startup = &app.state::<DesktopHost>().startup;
    if matches!(kind, UiFailure::Render) && startup.phase() == WAITING {
        let notice = FailureNotice {
            stage: stage::UI,
            phase: LocalizedText::new("界面渲染", "UI Rendering"),
            summary: LocalizedText::new(summary, "Pamu failed to render its user interface."),
        };
        return fail_startup(app, notice).ok_or_else(|| {
            HostCommandError::host(
                CommandFailureCode::HostCommandFailed,
                stage::UI,
                "Pamu 已报告界面失败",
            )
        });
    }
    if matches!(kind, UiFailure::Render | UiFailure::Recoverable) {
        let _ = startup.mark_fallback();
    }
    Ok(diagnostics::failure(stage::UI, summary))
}

/// Makes a startup-phase failure fatal and visible once.
pub(super) fn fail_startup(app: &AppHandle, notice: FailureNotice) -> Option<Uuid> {
    fail_once(app, notice, true)
}

/// Makes the first fatal failure visible even when no WebView or log file is available.
fn fail_once(app: &AppHandle, notice: FailureNotice, startup_only: bool) -> Option<Uuid> {
    let previous = app
        .state::<DesktopHost>()
        .startup
        .mark_failed(startup_only)?;
    let id = diagnostics::failure(notice.stage, notice.summary.zh);
    if let Some(window) = app.get_window(MAIN_WINDOW) {
        let _ = window.hide();
    }
    let title = if matches!(previous, READY | FALLBACK) {
        TITLE_UI_ERROR
    } else {
        TITLE_STARTUP_FAILURE
    };
    show_issue(app, title, &notice, id, IssueSeverity::Fatal);
    Some(id)
}

/// Handles operating-system reopen events, guarded exit requests, and finalizes the run on normal exit.
pub fn on_event(app: &AppHandle, event: RunEvent) {
    match event {
        #[cfg(target_os = "macos")]
        RunEvent::Reopen { .. } => activate(app),
        RunEvent::ExitRequested { api, .. } => {
            if !app.state::<DesktopHost>().exit.is_ready_to_exit() {
                api.prevent_exit();
                exit::request_exit(app);
            }
        }
        RunEvent::Exit => exit::finalize_on_host_exit(app),
        _ => {}
    }
}
