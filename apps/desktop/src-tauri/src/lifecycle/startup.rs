//! Starts storage and the main WebView in order, handles activation, and verifies UI readiness.
//! All startup failures use controlled summaries before any user-facing native prompt.

use std::{
    fs,
    path::PathBuf,
    sync::{
        Arc, OnceLock,
        atomic::{AtomicBool, AtomicU8, Ordering},
    },
    time::Duration,
};

use pamu_adapters::builtin_adapters;
use pamu_agent_runtime::diagnostics::stage;
pub use pamu_agent_runtime::host_contracts::UiFailure;
use pamu_agent_runtime::host_contracts::{
    GIT_CHANGED_EVENT, NOTIFICATION_CLICKED_EVENT, NotificationClickedEvent,
    RUNTIME_QUOTA_UPDATED_EVENT, RUNTIME_THREAD_ACTIVITY_EVENT, WORKSPACE_DIRS_CHANGED_EVENT,
    WORKTREE_CREATION_PROGRESS_EVENT,
};
use pamu_agent_runtime::{
    CommandFailureCode, GitService, ManagedWorktreeRootsProvider, ManagedWorktreeService,
    RuntimeServices, WorkspaceFilesService, default_worktrees_directory, diagnostics,
};
use tauri::{AppHandle, Emitter, Manager, RunEvent, path::BaseDirectory};
use uuid::Uuid;

#[cfg(not(windows))]
use super::window::{available_monitor_rects, resolve_window_placement};
use super::{
    exit::{self, ExitCoordinator},
    local_logs::{self, LocalLogs},
    native_failure::{
        FailureNotice, IssueSeverity, LocalizedText, StartupStorageFailure, TITLE_LOGS_UNAVAILABLE,
        TITLE_STARTUP_FAILURE, TITLE_UI_ERROR, classify_host_io_open_failure,
        classify_runtime_open_failure, classify_settings_open_failure,
        format_native_numbered_message, handle_storage_open_failure, show_issue,
    },
    run_marker::RunMarker,
    window::{MAIN_WINDOW, attach_window_state_listener, build_main_window, resolve_is_english},
};
use crate::{
    commands::{
        HostCommandError, HostResult, runtime::IpcSubscriptions, terminal::TerminalSubscriptions,
    },
    host_store::{
        external_mcp::DesktopExternalMcpResolver,
        secrets::InstanceSecretStore,
        settings::{PendingSettings, SettingsStore},
    },
    providers::{
        antigravity_auth, codex_auth_watcher::CodexAuthWatcher, instances::DesktopInstanceResolver,
    },
};

pub(crate) const DATABASE_FILE_NAME: &str = "agent.sqlite3";
const UI_TIMEOUT: Duration = Duration::from_secs(20);
const WAITING: u8 = 0;
pub(super) const READY: u8 = 1;
const FAILED: u8 = 2;

/// Shares readiness and activation state between the host and main WebView commands.
#[derive(Default)]
pub struct Startup {
    phase: AtomicU8,
    pending_activation: AtomicBool,
}

impl Startup {
    /// Returns whether this command performed the first successful readiness transition.
    pub(super) fn mark_ready(&self) -> Result<bool, &'static str> {
        match self
            .phase
            .compare_exchange(WAITING, READY, Ordering::AcqRel, Ordering::Acquire)
        {
            Ok(_) => Ok(true),
            Err(READY) => Ok(false),
            Err(_) => Err("Pamu 启动失败"),
        }
    }

    /// Reports whether the main WebView has completed its first render readiness handshake.
    pub fn is_ready(&self) -> bool {
        self.phase.load(Ordering::Acquire) == READY
    }

    /// Claims a fatal failure once, optionally restricting it to startup.
    pub(super) fn mark_failed(&self, startup_only: bool) -> Option<u8> {
        let mut current = self.phase.load(Ordering::Acquire);
        loop {
            if !(current == WAITING || (current == READY && !startup_only)) {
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
    app.manage(logs);
    #[cfg(unix)]
    if raise_file_descriptor_limit().is_err() {
        diagnostics::failure(stage::HOST, "无法提高可用文件描述符上限");
    }
    app.manage(crate::updater::UpdateManager::new(app.clone()));
    diagnostics::info(stage::STARTUP, "开始启动 Pamu");

    let app = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let result = open_storage(&app, run_id);
        let host = app.clone();
        let _ = app.run_on_main_thread(move || match result {
            Ok((settings, secrets, resolver, services)) => {
                create_main_window(&host, settings, secrets, resolver, services)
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

/// Raises the Unix soft descriptor limit without changing the OS hard limit or lowering an existing limit.
#[cfg(unix)]
pub(super) fn raise_file_descriptor_limit() -> std::io::Result<()> {
    let mut limit = std::mem::MaybeUninit::<libc::rlimit>::uninit();
    if unsafe { libc::getrlimit(libc::RLIMIT_NOFILE, limit.as_mut_ptr()) } != 0 {
        return Err(std::io::Error::last_os_error());
    }
    // getrlimit initializes both integer fields on success.
    let mut limit = unsafe { limit.assume_init() };
    let target = file_descriptor_target(limit.rlim_cur, limit.rlim_max);
    if target == limit.rlim_cur {
        return Ok(());
    }
    limit.rlim_cur = target;
    if unsafe { libc::setrlimit(libc::RLIMIT_NOFILE, &limit) } != 0 {
        return Err(std::io::Error::last_os_error());
    }
    Ok(())
}

/// Chooses the descriptor target within the hard ceiling while preserving an already higher soft limit.
#[cfg(unix)]
pub(super) fn file_descriptor_target(current: libc::rlim_t, hard: libc::rlim_t) -> libc::rlim_t {
    current.max(hard.min(10_240))
}

/// Separates native storage failures from fatal host-path initialization failures.
enum StartupStorageError {
    Storage {
        data_dir: PathBuf,
        failure: Box<StartupStorageFailure>,
    },
    Fatal(LocalizedText),
}

/// Opens desktop settings, restricted secret store, and session database, then writes the run marker while locked.
fn open_storage(app: &AppHandle, run_id: Uuid) -> Result<OpenedStorage, StartupStorageError> {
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
        open_storage_at(&data, bridge).map_err(|failure| StartupStorageError::Storage {
            data_dir: data.clone(),
            failure: Box::new(failure),
        })?;
    antigravity_auth::sweep_startup_temp_dirs(&data);

    match RunMarker::start(&data, run_id) {
        Ok(marker) => {
            app.manage(marker);
        }
        Err(_) => {
            diagnostics::failure(stage::STARTUP, "无法记录本次运行状态");
        }
    }
    diagnostics::info(stage::STORAGE, "已打开用户设置与会话数据库");
    Ok((settings, secrets, resolver, services))
}

/// Dynamic `ManagedWorktreeRootsProvider` backed by the desktop host's live `SettingsStore`.
/// Falls back to `<data_dir>/worktrees` until settings commit completes during startup.
struct DesktopManagedWorktreeRootsProvider {
    data_dir: std::path::PathBuf,
    settings: Arc<OnceLock<Arc<SettingsStore>>>,
}

impl ManagedWorktreeRootsProvider for DesktopManagedWorktreeRootsProvider {
    /// Returns the live deduplicated managed worktree roots (`[default, active?, ...previous]`).
    fn managed_worktree_roots(&self) -> Vec<std::path::PathBuf> {
        if let Some(store) = self.settings.get() {
            return store.managed_worktree_roots();
        }
        vec![default_worktrees_directory(&self.data_dir)]
    }

    /// Returns the active root directory where newly created managed worktrees are placed.
    fn active_worktree_root(&self) -> Option<std::path::PathBuf> {
        if let Some(store) = self.settings.get() {
            return Some(std::path::PathBuf::from(
                store.managed_worktree_roots_info().effective_directory,
            ));
        }
        Some(default_worktrees_directory(&self.data_dir))
    }
}

/// Inspects settings read-only, opens SQLite with a deferred instance resolver, and commits settings
/// only after both version gates pass so higher-version files are never modified on disk.
pub(super) fn open_storage_at(
    data: &std::path::Path,
    bridge: std::path::PathBuf,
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
    let settings_slot = Arc::new(OnceLock::new());
    let secrets = Arc::new(InstanceSecretStore::new(data));
    let resolver = Arc::new(DesktopInstanceResolver::new_deferred(
        data.to_path_buf(),
        settings_slot.clone(),
        secrets.clone(),
    ));
    let external_mcp_resolver = Arc::new(DesktopExternalMcpResolver::new_deferred(
        settings_slot.clone(),
        secrets.clone(),
    ));
    let services = RuntimeServices::open_with_resolver(
        &data.join(DATABASE_FILE_NAME),
        builtin_adapters(bridge),
        resolver.clone(),
    )
    .map_err(classify_runtime_open_failure)?;
    services
        .runtime
        .set_external_mcp_resolver(external_mcp_resolver);
    services
        .runtime
        .set_worktree_roots_provider(Arc::new(DesktopManagedWorktreeRootsProvider {
            data_dir: data.to_path_buf(),
            settings: settings_slot.clone(),
        }));
    let settings = Arc::new(
        pending_settings
            .commit()
            .map_err(|error| classify_settings_open_failure(&error))?,
    );
    if pamu_adapter_support::http::configure_outbound_proxy(
        settings.current().outbound_proxy.into(),
    )
    .is_err()
    {
        diagnostics::failure(stage::HOST, "应用全局出站代理配置失败");
    }
    let _ = settings_slot.set(settings.clone());
    Ok((settings, secrets, resolver, services))
}

/// Registers runtime services and constructs the primary desktop window with restored bounds and event forwarders.
fn create_main_window(
    app: &AppHandle,
    settings: Arc<SettingsStore>,
    secrets: Arc<InstanceSecretStore>,
    resolver: Arc<DesktopInstanceResolver>,
    services: RuntimeServices,
) {
    let initial = settings.current();
    #[cfg(windows)]
    let placement = {
        let monitors = super::window::available_physical_monitor_rects(app);
        super::window::resolve_physical_window_placement(initial.window, &monitors)
    };
    #[cfg(not(windows))]
    let placement = {
        let monitors = available_monitor_rects(app);
        resolve_window_placement(initial.window, &monitors)
    };
    spawn_workspace_dirs_forwarder(app.clone(), services.workspace_files.clone());
    spawn_git_changed_forwarder(app.clone(), services.git.clone());
    spawn_worktree_creation_progress_forwarder(app.clone(), services.worktrees.clone());
    spawn_broadcast_forwarder(
        app,
        RUNTIME_QUOTA_UPDATED_EVENT,
        services.runtime.subscribe_quota_updates(),
    );
    spawn_broadcast_forwarder(
        app,
        RUNTIME_THREAD_ACTIVITY_EVENT,
        services.runtime.subscribe_thread_activity(),
    );
    let update_settings = settings.clone();
    app.manage(CodexAuthWatcher::start(
        app.clone(),
        settings.clone(),
        services.runtime.clone(),
    ));
    app.manage(settings);
    app.state::<crate::updater::UpdateManager>()
        .start_background_checks(update_settings);
    app.manage(secrets);
    app.manage(resolver);
    super::keep_awake::spawn_keep_awake_monitor(app, services.runtime.clone());
    {
        let coordinator = app.state::<ExitCoordinator>();
        let runtime_for_hydration = services.runtime.clone();
        coordinator.track_background_task(async move {
            runtime_for_hydration
                .hydrate_cached_provider_catalogs()
                .await;
        });
    }
    app.manage(services.runtime);
    app.manage(services.terminals);
    app.manage(services.git);
    app.manage(services.pull_requests);
    app.manage(services.workspace_files);
    app.manage(services.attachments);
    app.manage(services.worktrees);
    app.manage(services.checkpoints);
    app.manage(IpcSubscriptions::default());
    app.manage(TerminalSubscriptions::default());
    #[cfg(target_os = "macos")]
    super::window::install_macos_menu(app);
    super::tray::install_system_tray(app);
    {
        use tauri_plugin_notification::NotificationExt;
        let host = app.clone();
        let _ = app.notification().on_action(move |performed| {
            let target = extract_notification_click_target(performed);
            let focus_host = host.clone();
            let _ = host.run_on_main_thread(move || {
                focus_main_window(&focus_host);
                if let Some(payload) = target {
                    let _ = focus_host.emit_to(MAIN_WINDOW, NOTIFICATION_CLICKED_EVENT, &payload);
                }
            });
        });
    }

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

/// Arms the 20-second first-render timeout that falls back to a native error dialog if the WebView stalls.
pub(super) fn arm_ui_ready_timeout(app: &AppHandle) {
    let coordinator = app.state::<ExitCoordinator>();
    let shutdown = coordinator.shutdown_token();
    let app_handle = app.clone();
    coordinator.track_background_task(async move {
        tokio::select! {
            _ = shutdown.cancelled() => return,
            _ = tokio::time::sleep(UI_TIMEOUT) => {}
        }
        let host = app_handle.clone();
        let _ = app_handle.run_on_main_thread(move || {
            fail_startup(
                &host,
                FailureNotice {
                    stage: stage::UI,
                    phase: LocalizedText::new("首屏就绪", "UI Readiness"),
                    summary: LocalizedText::new(
                        "等待 Pamu 首屏就绪超时",
                        "Timed out waiting for the Pamu UI to become ready.",
                    ),
                },
            );
        });
    });
}

/// Spawns a cancellable forwarder relaying broadcast events onto `event_name` for `MAIN_WINDOW`.
fn spawn_broadcast_forwarder<T: serde::Serialize + Clone + Send + 'static>(
    app: &AppHandle,
    event_name: &'static str,
    mut receiver: tokio::sync::broadcast::Receiver<T>,
) {
    let coordinator = app.state::<ExitCoordinator>();
    let shutdown = coordinator.shutdown_token();
    let host = app.clone();
    coordinator.track_background_task(async move {
        loop {
            tokio::select! {
                _ = shutdown.cancelled() => break,
                next = receiver.recv() => match next {
                    Ok(event) => {
                        let _ = host.emit_to(MAIN_WINDOW, event_name, event);
                    }
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => continue,
                    Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
                }
            }
        }
    });
}

/// Forwards debounced expanded-directory filesystem change events to the primary WebView.
fn spawn_workspace_dirs_forwarder(app: AppHandle, workspace_files: WorkspaceFilesService) {
    spawn_broadcast_forwarder(
        &app,
        WORKSPACE_DIRS_CHANGED_EVENT,
        workspace_files.subscribe_directories_changed(),
    );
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

/// Forwards debounced Git metadata change notifications to the primary WebView.
fn spawn_git_changed_forwarder(app: AppHandle, git: GitService) {
    spawn_broadcast_forwarder(&app, GIT_CHANGED_EVENT, git.subscribe_changed());
}

/// Forwards live managed worktree creation progress and terminal outcomes to the primary WebView.
fn spawn_worktree_creation_progress_forwarder(app: AppHandle, worktrees: ManagedWorktreeService) {
    spawn_broadcast_forwarder(
        &app,
        WORKTREE_CREATION_PROGRESS_EVENT,
        worktrees.subscribe_creation_progress(),
    );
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
    {
        use windows_sys::Win32::UI::WindowsAndMessaging::{MB_ICONERROR, MB_OK, MessageBoxW};

        let title: Vec<u16> = TITLE_STARTUP_FAILURE
            .get(english)
            .encode_utf16()
            .chain(std::iter::once(0))
            .collect();
        let body: Vec<u16> = message.encode_utf16().chain(std::iter::once(0)).collect();
        // SAFETY: Both pointers reference valid null-terminated UTF-16 buffers for the call duration.
        unsafe {
            MessageBoxW(
                std::ptr::null_mut(),
                body.as_ptr(),
                title.as_ptr(),
                MB_OK | MB_ICONERROR,
            );
        }
    }
    std::process::exit(1);
}

/// Restores and focuses the primary window or coalesces requests during startup.
pub fn activate(app: &AppHandle) {
    let host = app.clone();
    let _ = app.run_on_main_thread(move || {
        let startup = host.state::<Startup>();
        match startup.phase.load(Ordering::Acquire) {
            WAITING => startup.pending_activation.store(true, Ordering::Release),
            READY => focus_main_window(&host),
            _ => {}
        }
    });
}

/// Restores and focuses the primary window using official Tauri window operations.
pub(crate) fn focus_main_window(app: &AppHandle) {
    if let Some(window) = app.get_webview_window(MAIN_WINDOW) {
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
    let startup = app.state::<Startup>();
    if startup.mark_ready().map_err(|summary| {
        HostCommandError::host(
            CommandFailureCode::HostCommandFailed,
            stage::STARTUP,
            summary,
        )
    })? {
        diagnostics::info(stage::READY, "首屏已就绪");
        if startup.pending_activation.swap(false, Ordering::AcqRel) {
            focus_main_window(app);
        }
        if let Some(id) = app.state::<LocalLogs>().log_failure_id {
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
    if matches!(kind, UiFailure::Render) {
        let notice = FailureNotice {
            stage: stage::UI,
            phase: LocalizedText::new("界面渲染", "UI Rendering"),
            summary: LocalizedText::new(summary, "Pamu failed to render its user interface."),
        };
        return fail_after_ready(app, notice).ok_or_else(|| {
            HostCommandError::host(
                CommandFailureCode::HostCommandFailed,
                stage::UI,
                "Pamu 已报告界面失败",
            )
        });
    }
    Ok(diagnostics::failure(stage::UI, summary))
}

/// Makes a startup-phase failure fatal and visible once.
pub(super) fn fail_startup(app: &AppHandle, notice: FailureNotice) -> Option<Uuid> {
    fail_once(app, notice, true)
}

/// Reports a UI failure that may arrive after the first screen became ready.
fn fail_after_ready(app: &AppHandle, notice: FailureNotice) -> Option<Uuid> {
    fail_once(app, notice, false)
}

/// Makes the first fatal failure visible even when no WebView or log file is available.
fn fail_once(app: &AppHandle, notice: FailureNotice, startup_only: bool) -> Option<Uuid> {
    let previous = app.state::<Startup>().mark_failed(startup_only)?;
    let id = diagnostics::failure(notice.stage, notice.summary.zh);
    if let Some(window) = app.get_webview_window(MAIN_WINDOW) {
        let _ = window.hide();
    }
    let title = if previous == READY {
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
            if !app.state::<exit::ExitCoordinator>().is_ready_to_exit() {
                api.prevent_exit();
                exit::request_exit(app);
            }
        }
        RunEvent::Exit => exit::finalize_on_host_exit(app),
        _ => {}
    }
}
