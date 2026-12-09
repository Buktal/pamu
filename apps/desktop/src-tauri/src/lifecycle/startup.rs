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
    DISK_FULL_EVENT, GIT_CHANGED_EVENT, STORAGE_QUOTA_EVENT, WORKSPACE_DIRS_CHANGED_EVENT,
    WORKTREE_CREATION_PROGRESS_EVENT,
};
use pamu_agent_runtime::{
    AgentRuntime, CommandFailureCode, GitService, ManagedWorktreeRootsProvider,
    ManagedWorktreeService, RuntimeServices, StorageOpenFailure, WorkspaceFilesService,
    WorktreeUnsavedBuffersProvider, default_worktrees_directory, diagnostics,
    model::UnsavedFileBufferSummary,
};
use tauri::{AppHandle, Emitter, Manager, RunEvent, path::BaseDirectory};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
use tauri_plugin_opener::OpenerExt;
use uuid::Uuid;

pub use super::recovery::StartupRecoverySlot;
use super::{
    exit::{self, ExitCoordinator},
    local_logs::{self, LocalLogs},
    recovery::{
        classify_host_io_open_failure, classify_runtime_open_failure,
        classify_settings_open_failure, enter_startup_recovery,
    },
    run_marker::RunMarker,
    window::{
        MAIN_WINDOW, attach_window_state_listener, available_monitor_rects, build_main_window,
        resolve_window_placement,
    },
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

/// Describes one host failure for diagnostics records and native prompts.
pub(super) struct FailureNotice {
    pub(super) stage: &'static str,
    pub(super) phase: &'static str,
    pub(super) summary: &'static str,
}

/// Chooses whether a native prompt ends the run or lets the session continue.
enum IssueSeverity {
    Fatal,
    Warning,
}

/// Initializes diagnostics, then opens storage on a background worker.
pub fn initialize(app: &AppHandle) {
    let run_id = Uuid::new_v4();
    app.manage(local_logs::start(app, run_id));
    app.manage(crate::updater::UpdateManager::new(app.clone()));
    std::panic::set_hook(Box::new(|_| {
        diagnostics::failure(stage::HOST, "桌面宿主发生异常");
    }));
    diagnostics::info(stage::STARTUP, "开始启动 Pamu");

    let app = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let result = open_storage(&app, run_id);
        let host = app.clone();
        let _ = app.run_on_main_thread(move || match result {
            Ok((settings, secrets, resolver, services)) => {
                create_main_window(&host, settings, secrets, resolver, services)
            }
            Err(StartupStorageError::Recoverable { data_dir, failure }) => {
                enter_startup_recovery(&host, data_dir, *failure);
            }
            Err(StartupStorageError::Fatal(summary)) => {
                fail_startup(
                    &host,
                    FailureNotice {
                        stage: stage::STORAGE,
                        phase: "用户数据",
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

/// Classifies startup storage errors into WebView-recoverable vs fatal host-path failures.
enum StartupStorageError {
    Recoverable {
        data_dir: PathBuf,
        failure: Box<StorageOpenFailure>,
    },
    Fatal(&'static str),
}

/// Opens desktop settings, restricted secret store, and session database, then writes the run marker while locked.
fn open_storage(app: &AppHandle, run_id: Uuid) -> Result<OpenedStorage, StartupStorageError> {
    let data = app
        .path()
        .app_data_dir()
        .map_err(|_| StartupStorageError::Fatal("无法确定 Pamu 用户数据目录"))?;
    let bridge = app
        .path()
        .resolve("providers/claude-bridge.mjs", BaseDirectory::Resource)
        .map_err(|_| StartupStorageError::Fatal("无法定位随安装包提供的 Provider 资源"))?;
    let (settings, secrets, resolver, services) =
        open_storage_at(&data, bridge).map_err(|failure| StartupStorageError::Recoverable {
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

/// Host-side unsaved-buffer bridge allowing `ManagedWorktreeService`'s synchronous removal gate
/// to inspect registered unsaved editor buffers stored in Tauri's `ExitCoordinator`.
struct DesktopUnsavedBuffersProvider {
    app: AppHandle,
}

impl WorktreeUnsavedBuffersProvider for DesktopUnsavedBuffersProvider {
    /// Queries `ExitCoordinator` for unsaved buffers registered under `(workspace_id, execution_root_key)`.
    fn unsaved_files_for_execution_root(
        &self,
        workspace_id: Uuid,
        execution_root_key: &str,
    ) -> Vec<UnsavedFileBufferSummary> {
        self.app
            .state::<exit::ExitCoordinator>()
            .unsaved_files_for_execution_root(workspace_id, execution_root_key)
    }
}

/// Inspects settings read-only, opens SQLite with a deferred instance resolver, and commits settings
/// only after both version gates pass so higher-version files are never modified on disk.
pub(super) fn open_storage_at(
    data: &std::path::Path,
    bridge: std::path::PathBuf,
) -> Result<OpenedStorage, StorageOpenFailure> {
    fs::create_dir_all(data)
        .map_err(|err| classify_host_io_open_failure(&err, data, "无法创建 Pamu 用户数据目录"))?;
    let pending_settings = PendingSettings::inspect(data)
        .map_err(|error| classify_settings_open_failure(&error, data))?;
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
    .map_err(|error| classify_runtime_open_failure(error, data))?;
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
            .map_err(|error| classify_settings_open_failure(&error, data))?,
    );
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
    let monitors = available_monitor_rects(app);
    let placement = resolve_window_placement(initial.window, &monitors);
    spawn_storage_quota_forwarder(app.clone(), services.runtime.clone());
    spawn_disk_full_forwarder(app.clone(), services.runtime.clone());
    spawn_workspace_dirs_forwarder(app.clone(), services.workspace_files.clone());
    spawn_git_changed_forwarder(app.clone(), services.git.clone());
    spawn_worktree_creation_progress_forwarder(app.clone(), services.worktrees.clone());
    services
        .worktrees
        .set_unsaved_buffers_provider(Arc::new(DesktopUnsavedBuffersProvider { app: app.clone() }));
    app.manage(CodexAuthWatcher::start(
        app.clone(),
        settings.clone(),
        services.runtime.clone(),
    ));
    app.manage(settings);
    app.manage(secrets);
    app.manage(resolver);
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
                phase: "创建主窗口",
                summary: "无法创建 Pamu 主窗口",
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
                    phase: "首屏就绪",
                    summary: "等待 Pamu 首屏就绪超时",
                },
            );
        });
    });
}

/// Forwards runtime physical disk-full degradation status changes to the primary WebView.
fn spawn_disk_full_forwarder(app: AppHandle, runtime: AgentRuntime) {
    let mut receiver = runtime.subscribe_disk_full();
    let coordinator = app.state::<ExitCoordinator>();
    let shutdown = coordinator.shutdown_token();
    let host = app.clone();
    coordinator.track_background_task(async move {
        loop {
            tokio::select! {
                _ = shutdown.cancelled() => break,
                next = receiver.recv() => match next {
                    Ok(status) => {
                        let _ = host.emit_to(MAIN_WINDOW, DISK_FULL_EVENT, status);
                    }
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {
                        let status = runtime.disk_full_status();
                        let _ = host.emit_to(MAIN_WINDOW, DISK_FULL_EVENT, status);
                    }
                    Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
                }
            }
        }
    });
}

/// Forwards runtime storage quota status transitions to the primary WebView.
fn spawn_storage_quota_forwarder(app: AppHandle, runtime: AgentRuntime) {
    let mut receiver = runtime.subscribe_storage_quota();
    let coordinator = app.state::<ExitCoordinator>();
    let shutdown = coordinator.shutdown_token();
    let host = app.clone();
    coordinator.track_background_task(async move {
        loop {
            tokio::select! {
                _ = shutdown.cancelled() => break,
                next = receiver.recv() => match next {
                    Ok(status) => {
                        let _ = host.emit_to(MAIN_WINDOW, STORAGE_QUOTA_EVENT, status);
                    }
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {
                        if let Ok(status) = runtime.storage_quota_status().await {
                            let _ = host.emit_to(MAIN_WINDOW, STORAGE_QUOTA_EVENT, status);
                        }
                    }
                    Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
                }
            }
        }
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
    let message =
        diagnostics::numbered_message("阶段：初始化桌面宿主\n无法初始化 Pamu 桌面宿主", id);
    eprintln!("{message}");
    #[cfg(windows)]
    {
        use windows_sys::Win32::UI::WindowsAndMessaging::{MB_ICONERROR, MB_OK, MessageBoxW};

        let title: Vec<u16> = "Pamu 启动失败\0".encode_utf16().collect();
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
                "Pamu 日志不可用",
                &FailureNotice {
                    stage: stage::LOGGING,
                    phase: "本地日志",
                    summary: "无法写入本地日志",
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
            phase: "界面渲染",
            summary,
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
    let id = diagnostics::failure(notice.stage, notice.summary);
    if let Some(window) = app.get_webview_window(MAIN_WINDOW) {
        let _ = window.hide();
    }
    let title = if previous == READY {
        "Pamu 界面错误"
    } else {
        "Pamu 启动失败"
    };
    show_issue(app, title, &notice, id, IssueSeverity::Fatal);
    Some(id)
}

/// Shows a native prompt with the incident number and an available system log directory.
fn show_issue(
    app: &AppHandle,
    title: &str,
    notice: &FailureNotice,
    id: Uuid,
    severity: IssueSeverity,
) {
    let fatal = matches!(severity, IssueSeverity::Fatal);
    let logs = app.state::<LocalLogs>();
    let mut message = diagnostics::numbered_message(
        format_args!("阶段：{}\n{}", notice.phase, notice.summary),
        id,
    );
    if fatal && logs.log_failure_id.is_some() {
        message.push_str("\n本地日志不可写。");
    }
    let directory = logs.directory.clone();
    let dismiss = if fatal { "退出" } else { "继续" };
    let buttons = if let Some(path) = &directory {
        message.push_str(&format!("\n\n日志目录：\n{}", path.display()));
        MessageDialogButtons::OkCancelCustom("打开日志目录".into(), dismiss.into())
    } else {
        MessageDialogButtons::OkCustom(dismiss.into())
    };
    let kind = if fatal {
        MessageDialogKind::Error
    } else {
        MessageDialogKind::Warning
    };
    let host = app.clone();
    app.dialog()
        .message(message)
        .title(title)
        .kind(kind)
        .buttons(buttons)
        .show(move |open| {
            if open && let Some(path) = directory {
                let _ = host
                    .opener()
                    .open_path(path.to_string_lossy(), None::<&str>);
            }
            if fatal {
                exit::allow_immediate_exit(&host);
                host.exit(1);
            }
        });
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
