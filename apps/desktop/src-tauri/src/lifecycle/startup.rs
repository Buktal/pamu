//! Starts storage and the main WebView in order, handles activation, and verifies UI readiness.
//! All startup failures use controlled summaries before any user-facing native prompt.

use std::{
    fs,
    path::PathBuf,
    sync::{
        Arc,
        atomic::{AtomicBool, AtomicU8, Ordering},
    },
    time::Duration,
};

use pamu_adapters::builtin_adapters;
use pamu_agent_runtime::diagnostics::stage;
use pamu_agent_runtime::host_contracts::NotificationClickedEvent;
pub use pamu_agent_runtime::host_contracts::UiFailure;
use pamu_agent_runtime::{
    CommandFailureCode, ManagedWorktreeRootsProvider, RuntimeBuilder, RuntimeServices, diagnostics,
};
use tauri::{AppHandle, Manager, RunEvent, path::BaseDirectory};
use tauri_specta::Event;
use uuid::Uuid;

use super::subscriptions::{
    TerminalSubscriptions, ThreadSubscriptions, spawn_runtime_event_forwarders,
};
use super::window::{available_monitor_work_areas, resolve_monitor_work_area_placement};
use super::{
    exit, local_logs,
    native_failure::{
        FailureNotice, IssueSeverity, LocalizedText, StartupStorageFailure, TITLE_LOGS_UNAVAILABLE,
        TITLE_STARTUP_FAILURE, TITLE_UI_ERROR, classify_host_io_open_failure,
        classify_runtime_open_failure, classify_settings_open_failure,
        format_native_numbered_message, handle_storage_open_failure, show_issue,
    },
    run_marker::RunMarker,
    window::{MAIN_WINDOW, attach_window_state_listener, build_main_window},
};
use crate::{
    commands::{HostCommandError, HostResult},
    host::{DesktopHost, OpenedHostServices},
    host_store::{
        external_mcp::DesktopExternalMcpResolver,
        secrets::InstanceSecretStore,
        settings::{PendingSettings, SettingsStore, resolve_is_english},
    },
    ipc::events::NotificationClickedPushEvent,
    providers::{
        antigravity_auth, codex_auth_watcher::CodexAuthWatcher, instances::DesktopInstanceResolver,
    },
};

pub(crate) const DATABASE_FILE_NAME: &str = "agent.sqlite3";
const UI_TIMEOUT: Duration = Duration::from_secs(20);
const WAITING: u8 = 0;
pub(super) const READY: u8 = 1;
const FALLBACK: u8 = 2;
const FAILED: u8 = 3;

/// Shares reversible UI health, page-load state, fullscreen hide intent, and activation state
/// between the host and main WebView commands.
#[derive(Default)]
pub struct Startup {
    phase: AtomicU8,
    pending_activation: AtomicBool,
    page_load_finished: AtomicBool,
    pending_fullscreen_hide: AtomicBool,
}

impl Startup {
    /// Transitions `WAITING -> READY` (returning `Ok(true)`) or `FALLBACK -> READY` (returning `Ok(false)`).
    pub(super) fn mark_ready(&self) -> Result<bool, &'static str> {
        let mut current = self.phase.load(Ordering::Acquire);
        loop {
            match current {
                WAITING => match self.phase.compare_exchange_weak(
                    WAITING,
                    READY,
                    Ordering::AcqRel,
                    Ordering::Acquire,
                ) {
                    Ok(_) => return Ok(true),
                    Err(observed) => current = observed,
                },
                FALLBACK => match self.phase.compare_exchange_weak(
                    FALLBACK,
                    READY,
                    Ordering::AcqRel,
                    Ordering::Acquire,
                ) {
                    Ok(_) => return Ok(false),
                    Err(observed) => current = observed,
                },
                READY => return Ok(false),
                _ => return Err("Pamu failed to start"),
            }
        }
    }

    /// Transitions `WAITING | READY -> FALLBACK` when the React error boundary renders a fallback.
    pub(super) fn mark_fallback(&self) -> bool {
        let mut current = self.phase.load(Ordering::Acquire);
        loop {
            match current {
                WAITING | READY => match self.phase.compare_exchange_weak(
                    current,
                    FALLBACK,
                    Ordering::AcqRel,
                    Ordering::Acquire,
                ) {
                    Ok(_) => return true,
                    Err(observed) => current = observed,
                },
                _ => return false,
            }
        }
    }

    /// Reports whether the main WebView is currently in the healthy `READY` state.
    pub fn is_ready(&self) -> bool {
        self.phase.load(Ordering::Acquire) == READY
    }

    /// Records whether the latest main-window navigation finished loading.
    pub(super) fn set_page_load_finished(&self, finished: bool) {
        self.page_load_finished.store(finished, Ordering::Release);
    }

    /// Returns whether the latest main-window navigation finished loading.
    pub(super) fn page_load_finished(&self) -> bool {
        self.page_load_finished.load(Ordering::Acquire)
    }

    /// Marks or clears a pending macOS hide-after-exiting-fullscreen transition.
    pub(super) fn set_pending_fullscreen_hide(&self, pending: bool) {
        self.pending_fullscreen_hide
            .store(pending, Ordering::Release);
    }

    /// Peeks whether a macOS hide-after-exiting-fullscreen transition is pending.
    pub(super) fn has_pending_fullscreen_hide(&self) -> bool {
        self.pending_fullscreen_hide.load(Ordering::Acquire)
    }

    /// Atomically consumes a pending macOS hide-after-exiting-fullscreen transition.
    pub(super) fn take_pending_fullscreen_hide(&self) -> bool {
        self.pending_fullscreen_hide.swap(false, Ordering::AcqRel)
    }

    /// Claims a fatal failure once, optionally restricting it to startup.
    pub(super) fn mark_failed(&self, startup_only: bool) -> Option<u8> {
        let mut current = self.phase.load(Ordering::Acquire);
        loop {
            let allowed =
                current == WAITING || (!startup_only && matches!(current, READY | FALLBACK));
            if !allowed {
                return None;
            }
            match self.phase.compare_exchange_weak(
                current,
                FAILED,
                Ordering::AcqRel,
                Ordering::Acquire,
            ) {
                Ok(previous) => return Some(previous),
                Err(observed) => current = observed,
            }
        }
    }
}

/// Initializes diagnostics, then opens storage on a background worker.
pub fn initialize(app: &AppHandle) {
    let run_id = Uuid::new_v4();
    let logs = local_logs::start(app, run_id);
    super::crash::install(
        app.path().app_log_dir().ok(),
        app.package_info().version.to_string(),
        run_id,
    );
    let host = app.state::<DesktopHost>();
    host.set_local_logs(logs);
    #[cfg(unix)]
    if pamu_platform::host::raise_file_descriptor_limit().is_err() {
        diagnostics::failure(stage::HOST, "无法提高可用文件描述符上限");
    }
    host.set_updater(crate::updater::UpdateManager::new(app.clone()));
    diagnostics::info(stage::STARTUP, "开始启动 Pamu");

    let app = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let result = open_storage(&app, run_id);
        let host = app.clone();
        let _ = app.run_on_main_thread(move || match result {
            Ok((settings, secrets, resolver, services, run_marker)) => {
                create_main_window(&host, settings, secrets, resolver, services, run_marker)
            }
            Err(StartupStorageError::Storage { data_dir, failure }) => {
                handle_storage_open_failure(&host, data_dir.join(DATABASE_FILE_NAME), *failure);
            }
            Err(StartupStorageError::Fatal(summary)) => {
                fail_startup(
                    &host,
                    FailureNotice {
                        stage: stage::STORAGE,
                        phase: LocalizedText::new("用户数据", "User Data"),
                        summary,
                    },
                );
            }
        });
    });
}

type OpenedStorage = (
    Arc<SettingsStore>,
    Arc<InstanceSecretStore>,
    Arc<DesktopInstanceResolver>,
    RuntimeServices,
);

type OpenedStorageWithMarker = (
    Arc<SettingsStore>,
    Arc<InstanceSecretStore>,
    Arc<DesktopInstanceResolver>,
    RuntimeServices,
    Option<RunMarker>,
);

/// Separates native storage failures from fatal host-path initialization failures.
enum StartupStorageError {
    Storage {
        data_dir: PathBuf,
        failure: Box<StartupStorageFailure>,
    },
    Fatal(LocalizedText),
}

/// Opens desktop settings, restricted secret store, and session database, then writes the run marker while locked.
fn open_storage(
    app: &AppHandle,
    run_id: Uuid,
) -> Result<OpenedStorageWithMarker, StartupStorageError> {
    let data = app.path().app_data_dir().map_err(|_| {
        StartupStorageError::Fatal(LocalizedText::new(
            "无法确定 Pamu 用户数据目录",
            "Could not resolve the Pamu user data directory.",
        ))
    })?;
    let bridge = app
        .path()
        .resolve("providers/claude-bridge.mjs", BaseDirectory::Resource)
        .map_err(|_| {
            StartupStorageError::Fatal(LocalizedText::new(
                "无法定位随安装包提供的 Provider 资源",
                "Could not locate bundled Provider resources.",
            ))
        })?;
    let (settings, secrets, resolver, services) =
        open_storage_at(&data, bridge, &app.config().identifier).map_err(|failure| {
            StartupStorageError::Storage {
                data_dir: data.clone(),
                failure: Box::new(failure),
            }
        })?;
    antigravity_auth::sweep_startup_temp_dirs(&data);

    let run_marker = match RunMarker::start(&data, run_id) {
        Ok(marker) => Some(marker),
        Err(_) => {
            diagnostics::failure(stage::STARTUP, "无法记录本次运行状态");
            None
        }
    };
    diagnostics::info(stage::STORAGE, "已打开用户设置与线程数据库");
    Ok((settings, secrets, resolver, services, run_marker))
}

/// Dynamic `DisabledUserSkillsProvider` backed directly by the desktop host's live `SettingsStore`.
struct DesktopDisabledUserSkillsProvider {
    settings: Arc<SettingsStore>,
}

impl pamu_agent_runtime::DisabledUserSkillsProvider for DesktopDisabledUserSkillsProvider {
    /// Returns the currently disabled user-level skill names from live desktop settings.
    fn disabled_user_skills(&self) -> Vec<String> {
        self.settings.current().disabled_user_skills
    }
}

/// Dynamic `WorkspaceCommandRulesProvider` backed directly by the desktop host's live `SettingsStore`.
struct DesktopWorkspaceCommandRulesProvider {
    settings: Arc<SettingsStore>,
}

impl pamu_agent_runtime::WorkspaceCommandRulesProvider for DesktopWorkspaceCommandRulesProvider {
    /// Returns the active persisted allow/deny command rules for `repo_root_key` without locking disk.
    fn command_rules_for_repo(
        &self,
        repo_root_key: &str,
    ) -> Vec<pamu_agent_runtime::host_contracts::WorkspaceCommandRule> {
        self.settings.with_current(|settings| {
            settings
                .workspace_command_rules
                .get(repo_root_key)
                .cloned()
                .unwrap_or_default()
        })
    }
}

/// Dynamic `ManagedWorktreeRootsProvider` backed directly by the desktop host's live `SettingsStore`.
struct DesktopManagedWorktreeRootsProvider {
    settings: Arc<SettingsStore>,
}

impl ManagedWorktreeRootsProvider for DesktopManagedWorktreeRootsProvider {
    /// Returns the live deduplicated managed worktree roots (`[default, active?, ...previous]`).
    fn managed_worktree_roots(&self) -> Vec<std::path::PathBuf> {
        self.settings.managed_worktree_roots()
    }

    /// Returns the active root directory where newly created managed worktrees are placed.
    fn active_worktree_root(&self) -> Option<std::path::PathBuf> {
        Some(std::path::PathBuf::from(
            self.settings
                .managed_worktree_roots_info()
                .effective_directory,
        ))
    }
}

/// Inspects settings read-only, wires live in-memory `SettingsStore` directly into all resolvers,
/// opens SQLite, and commits any pending settings quarantine only after both version gates pass.
pub(super) fn open_storage_at(
    data: &std::path::Path,
    bridge: std::path::PathBuf,
    app_identifier: &str,
) -> Result<OpenedStorage, StartupStorageFailure> {
    fs::create_dir_all(data).map_err(|err| {
        classify_host_io_open_failure(
            &err,
            LocalizedText::new(
                "无法创建 Pamu 用户数据目录",
                "Could not create the Pamu user data directory.",
            ),
        )
    })?;
    let pending_settings =
        PendingSettings::inspect(data).map_err(|error| classify_settings_open_failure(&error))?;
    let (settings, pending_commit) = pending_settings.into_uncommitted_store();
    let settings = Arc::new(settings);
    let secrets = Arc::new(InstanceSecretStore::new(data, app_identifier));
    let resolver = Arc::new(DesktopInstanceResolver::new(
        data.to_path_buf(),
        settings.clone(),
        secrets.clone(),
    ));
    let external_mcp_resolver = Arc::new(DesktopExternalMcpResolver::new(
        settings.clone(),
        secrets.clone(),
    ));
    let services = RuntimeBuilder::new(data.join(DATABASE_FILE_NAME), builtin_adapters(bridge))
        .instance_resolver(resolver.clone())
        .external_mcp_resolver(external_mcp_resolver)
        .disabled_user_skills_provider(Arc::new(DesktopDisabledUserSkillsProvider {
            settings: settings.clone(),
        }))
        .workspace_command_rules_provider(Arc::new(DesktopWorkspaceCommandRulesProvider {
            settings: settings.clone(),
        }))
        .worktree_roots_provider(Arc::new(DesktopManagedWorktreeRootsProvider {
            settings: settings.clone(),
        }))
        .build_services()
        .map_err(classify_runtime_open_failure)?;
    pending_commit
        .commit()
        .map_err(|error| classify_settings_open_failure(&error))?;
    let proxy_settings = settings.current().outbound_proxy;
    let proxy_creds = match crate::host_store::settings_patch::hydrate_outbound_proxy_credentials(
        &proxy_settings,
        &secrets,
    ) {
        Ok(creds) => creds,
        Err(_) => {
            diagnostics::failure(stage::HOST, "读取出站代理凭据失败，暂以无密码模式启动");
            None
        }
    };
    if pamu_platform::http::configure_outbound_proxy_with_credentials(
        proxy_settings.into(),
        proxy_creds,
    )
    .is_err()
    {
        diagnostics::failure(stage::HOST, "应用全局出站代理配置失败");
    }
    Ok((settings, secrets, resolver, services))
}

/// Registers runtime services atomically in `DesktopHost` and constructs the primary desktop window.
fn create_main_window(
    app: &AppHandle,
    settings: Arc<SettingsStore>,
    secrets: Arc<InstanceSecretStore>,
    resolver: Arc<DesktopInstanceResolver>,
    services: RuntimeServices,
    run_marker: Option<RunMarker>,
) {
    let initial = settings.current();
    let monitors = available_monitor_work_areas(app);
    let placement = resolve_monitor_work_area_placement(initial.window, &monitors);
    let host = app.state::<DesktopHost>();

    spawn_runtime_event_forwarders(app, &host.exit, &services);
    let codex_auth_watcher =
        CodexAuthWatcher::start(app.clone(), settings.clone(), services.runtime.clone());
    let auto_archive = super::auto_archive::AutoArchiveScheduler::start(
        app.clone(),
        settings.clone(),
        services.runtime.clone(),
    );
    let update_settings = settings.clone();
    let runtime_for_keep_awake = services.runtime.clone();
    let scheduled_for_keep_awake = services.scheduled_tasks.clone();
    let scheduled_for_runner = services.scheduled_tasks.clone();
    let runtime_for_hydration = services.runtime.clone();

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
        codex_auth_watcher,
        auto_archive,
        run_marker,
    }) {
        diagnostics::failure(stage::STARTUP, "桌面宿主服务重复初始化");
    }

    if let Some(updater) = host.updater() {
        updater.start_background_checks(update_settings);
    }
    super::keep_awake::spawn_keep_awake_monitor(
        app,
        runtime_for_keep_awake,
        scheduled_for_keep_awake,
    );
    super::scheduled_tasks::spawn_scheduled_task_runner(app, scheduled_for_runner);
    spawn_ctrl_c_shutdown_listener(app, &host.exit);
    host.exit.track_background_task(async move {
        runtime_for_hydration
            .hydrate_cached_provider_catalogs()
            .await;
    });

    #[cfg(target_os = "macos")]
    super::window::install_macos_menu(app);
    if initial.close_to_tray {
        super::tray::install_system_tray(app);
    }
    install_notification_action_listener(app);

    let config = app
        .config()
        .app
        .windows
        .iter()
        .find(|config| config.label == MAIN_WINDOW);
    let window = config.and_then(|config| build_main_window(app, config, &initial, placement));
    let Some(window) = window else {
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
        return;
    };
    if placement.maximized {
        let _ = window.maximize();
    }
    attach_window_state_listener(&window);

    diagnostics::info(stage::WINDOW, "已创建主窗口");
    arm_ui_ready_timeout(app);
}

/// Attaches the OS notification activation listener forwarding click targets to `MAIN_WINDOW`.
fn install_notification_action_listener(app: &AppHandle) {
    use tauri_plugin_notification::NotificationExt;
    let host = app.clone();
    let _ = app.notification().on_action(move |performed| {
        let target = extract_notification_click_target(performed);
        let focus_host = host.clone();
        let _ = host.run_on_main_thread(move || {
            focus_main_window(&focus_host);
            if let Some(payload) = target {
                let _ = NotificationClickedPushEvent(payload).emit_to(&focus_host, MAIN_WINDOW);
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
pub(super) fn arm_ui_ready_timeout(app: &AppHandle) {
    let host = app.state::<DesktopHost>();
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
            if startup.phase.load(Ordering::Acquire) != WAITING {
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
            super::native_failure::show_ui_ready_timeout_dialog(&host, page_load_finished);
        });
    });
}

/// Notification `extra` payload key identifying the clicked thread UUID.
pub(crate) const NOTIFICATION_THREAD_ID_KEY: &str = "threadId";
/// Notification `extra` payload key identifying the optional workspace UUID of the clicked thread.
pub(crate) const NOTIFICATION_WORKSPACE_ID_KEY: &str = "workspaceId";

/// Extracts typed thread navigation metadata from an OS notification activation payload.
pub(super) fn extract_notification_click_target(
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

/// Presents a last-resort native failure summary when an `AppHandle` could not be constructed.
pub fn show_host_initialization_failure() -> ! {
    let id = Uuid::new_v4();
    let english = resolve_is_english(crate::host_store::settings::LanguagePreference::System);
    let body_text = if english {
        "Stage: Desktop host initialization\nCould not initialize the Pamu desktop host."
    } else {
        "阶段：初始化桌面宿主\n无法初始化 Pamu 桌面宿主"
    };
    let message = format_native_numbered_message(body_text, id, english);
    eprintln!("{message}");
    #[cfg(windows)]
    pamu_platform::host::show_fatal_error_dialog(TITLE_STARTUP_FAILURE.get(english), &message);
    std::process::exit(1);
}

/// Restores and focuses the primary window or coalesces requests during startup.
pub fn activate(app: &AppHandle) {
    let host = app.clone();
    let _ = app.run_on_main_thread(move || {
        let desktop = host.state::<DesktopHost>();
        desktop.startup.set_pending_fullscreen_hide(false);
        match desktop.startup.phase.load(Ordering::Acquire) {
            WAITING => desktop
                .startup
                .pending_activation
                .store(true, Ordering::Release),
            READY | FALLBACK => focus_main_window(&host),
            _ => {}
        }
    });
}

/// Restores and focuses the primary window using official Tauri window operations.
pub(crate) fn focus_main_window(app: &AppHandle) {
    if let Some(desktop) = app.try_state::<DesktopHost>() {
        desktop.startup.set_pending_fullscreen_hide(false);
    }
    if let Some(window) = app.get_window(MAIN_WINDOW) {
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
}

/// Completes the first-render readiness handshake, flushes pending activation, and warns if file logs degraded.
pub(crate) fn handle_main_window_ready(app: &AppHandle) -> HostResult<()> {
    let host = app.state::<DesktopHost>();
    if host.startup.mark_ready().map_err(|summary| {
        HostCommandError::host(
            CommandFailureCode::HostCommandFailed,
            stage::STARTUP,
            summary,
        )
    })? {
        diagnostics::info(stage::READY, "首屏已就绪");
        if host
            .startup
            .pending_activation
            .swap(false, Ordering::AcqRel)
        {
            focus_main_window(app);
        }
        if let Some(id) = host.local_logs().and_then(|logs| logs.log_failure_id) {
            show_issue(
                app,
                TITLE_LOGS_UNAVAILABLE,
                &FailureNotice {
                    stage: stage::LOGGING,
                    phase: LocalizedText::new("本地日志", "Local Logs"),
                    summary: LocalizedText::new(
                        "无法写入本地日志",
                        "Could not write to local diagnostic log files.",
                    ),
                },
                id,
                IssueSeverity::Warning,
            );
        }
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
    if matches!(kind, UiFailure::Render | UiFailure::Recoverable) {
        let phase = app
            .state::<DesktopHost>()
            .startup
            .phase
            .load(Ordering::Acquire);
        if matches!(kind, UiFailure::Render) && phase == WAITING {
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
        let _ = app.state::<DesktopHost>().startup.mark_fallback();
        return Ok(diagnostics::failure(stage::UI, summary));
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
