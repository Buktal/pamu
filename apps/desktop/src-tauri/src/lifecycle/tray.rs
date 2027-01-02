//! Native system tray residency for Windows and Linux.
//! Provides localized show/focus and quit menu actions, updates labels in place on language change,
//! and tracks tray availability so `closeToTray` falls back cleanly when no tray host is present.

#[cfg(not(target_os = "macos"))]
use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, Ordering};

#[cfg(not(target_os = "macos"))]
use pamu_agent_runtime::{diagnostics, diagnostics::stage};
use tauri::AppHandle;
#[cfg(not(target_os = "macos"))]
use tauri::Manager;

#[cfg(not(target_os = "macos"))]
use crate::host::DesktopHost;

/// Stable Tauri tray icon identifier used across install and explicit exit teardown.
pub(crate) const TRAY_ID: &str = "pamu-tray";

/// Localized tray menu labels for Show and Quit actions.
#[cfg(not(target_os = "macos"))]
fn tray_menu_labels(english: bool) -> (&'static str, &'static str) {
    if english {
        ("Show Pamu", "Quit Pamu")
    } else {
        ("显示 Pamu", "退出 Pamu")
    }
}

/// Holds live references to localized tray menu items for in-place language updates.
#[cfg(not(target_os = "macos"))]
struct TrayMenuItems {
    show: tauri::menu::MenuItem<tauri::Wry>,
    quit: tauri::menu::MenuItem<tauri::Wry>,
}

/// Tracks whether a native system tray icon was successfully installed for this process.
#[derive(Default)]
pub struct TrayState {
    available: AtomicBool,
    #[cfg(not(target_os = "macos"))]
    mount_failed: AtomicBool,
    #[cfg(not(target_os = "macos"))]
    menu_items: Mutex<Option<TrayMenuItems>>,
}

impl TrayState {
    /// Reports whether the system tray icon is mounted and reachable by the user.
    pub fn is_available(&self) -> bool {
        self.available.load(Ordering::Acquire)
    }

    /// Reports whether the last attempt to mount the system tray icon failed.
    #[cfg(not(target_os = "macos"))]
    pub(crate) fn is_mount_failed(&self) -> bool {
        self.mount_failed.load(Ordering::Acquire)
    }

    #[cfg(not(target_os = "macos"))]
    fn set_available(&self, value: bool) {
        self.available.store(value, Ordering::Release);
    }

    #[cfg(not(target_os = "macos"))]
    fn set_mount_failed(&self, value: bool) {
        self.mount_failed.store(value, Ordering::Release);
    }
}

/// Classifies whether system tray residency is available on the running platform.
pub(crate) const fn resolve_tray_availability(
    is_macos: bool,
    is_linux: bool,
    mounted: bool,
    mount_failed: bool,
    linux_watcher_available: bool,
) -> bool {
    if is_macos {
        return false;
    }
    if is_linux {
        return mounted || linux_watcher_available;
    }
    mounted || !mount_failed
}

/// Probes whether the current desktop environment provides a usable system tray host
/// without blocking the Tokio async runtime or main UI thread.
pub(crate) async fn probe_tray_availability(app: &AppHandle) -> bool {
    #[cfg(target_os = "macos")]
    {
        let _ = app;
        resolve_tray_availability(true, false, false, false, false)
    }
    #[cfg(target_os = "linux")]
    {
        let Some(host) = app.try_state::<DesktopHost>() else {
            return false;
        };
        if host.tray.is_available() {
            return resolve_tray_availability(false, true, true, false, true);
        }
        let watcher = tokio::time::timeout(
            std::time::Duration::from_secs(2),
            tokio::task::spawn_blocking(linux_status_notifier_watcher_available),
        )
        .await
        .ok()
        .and_then(Result::ok)
        .unwrap_or(false);
        resolve_tray_availability(false, true, false, host.tray.is_mount_failed(), watcher)
    }
    #[cfg(all(not(target_os = "macos"), not(target_os = "linux")))]
    {
        let Some(host) = app.try_state::<DesktopHost>() else {
            return false;
        };
        resolve_tray_availability(
            false,
            false,
            host.tray.is_available(),
            host.tray.is_mount_failed(),
            false,
        )
    }
}

/// Probes the Linux D-Bus session bus to verify a real StatusNotifierWatcher tray host is active.
#[cfg(target_os = "linux")]
fn linux_status_notifier_watcher_available() -> bool {
    let Ok(conn) = zbus::blocking::Connection::session() else {
        return false;
    };
    let Ok(reply) = conn.call_method(
        Some("org.freedesktop.DBus"),
        "/org/freedesktop/DBus",
        Some("org.freedesktop.DBus"),
        "NameHasOwner",
        &("org.kde.StatusNotifierWatcher",),
    ) else {
        return false;
    };
    reply.body().deserialize::<bool>().unwrap_or(false)
}

/// Idempotently mounts the native system tray icon on Windows/Linux asynchronously without
/// blocking the main GUI thread or Tokio workers on Linux D-Bus `StatusNotifierWatcher` probes.
pub(crate) async fn ensure_system_tray_async(app: AppHandle) -> bool {
    #[cfg(target_os = "macos")]
    {
        let _ = app;
        false
    }
    #[cfg(target_os = "linux")]
    {
        let Some(host) = app.try_state::<DesktopHost>() else {
            return false;
        };
        if host.tray.is_available() && app.tray_by_id(TRAY_ID).is_some() {
            return true;
        }
        let watcher = tokio::time::timeout(
            std::time::Duration::from_secs(2),
            tokio::task::spawn_blocking(linux_status_notifier_watcher_available),
        )
        .await
        .ok()
        .and_then(Result::ok)
        .unwrap_or(false);
        if !watcher {
            host.tray.set_mount_failed(true);
            host.tray.set_available(false);
            diagnostics::info(
                stage::WINDOW,
                "未检测到 StatusNotifierWatcher 托盘宿主，关闭窗口将按常规退出处理",
            );
            return false;
        }
        let (tx, rx) = tokio::sync::oneshot::channel();
        let mount_app = app.clone();
        if app
            .run_on_main_thread(move || {
                let mounted = mount_system_tray(&mount_app);
                let _ = tx.send(mounted);
            })
            .is_err()
        {
            return false;
        }
        rx.await.unwrap_or(false)
    }
    #[cfg(all(not(target_os = "macos"), not(target_os = "linux")))]
    {
        ensure_system_tray(&app)
    }
}

/// Idempotently mounts the native system tray icon on Windows when not already mounted.
#[cfg(all(not(target_os = "macos"), not(target_os = "linux")))]
pub(crate) fn ensure_system_tray(app: &AppHandle) -> bool {
    let Some(host) = app.try_state::<DesktopHost>() else {
        return false;
    };
    if host.tray.is_available() && app.tray_by_id(TRAY_ID).is_some() {
        return true;
    }
    mount_system_tray(app)
}

/// Installs the native system tray icon on Windows synchronously on startup (no D-Bus probe).
#[cfg(all(not(target_os = "macos"), not(target_os = "linux")))]
pub(super) fn install_system_tray(app: &AppHandle) {
    let _ = mount_system_tray(app);
}

/// Builds and mounts the Tauri system tray icon on Windows/Linux after platform readiness checks.
#[cfg(not(target_os = "macos"))]
fn mount_system_tray(app: &AppHandle) -> bool {
    use tauri::{
        menu::{Menu, MenuItem},
        tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    };

    const ACTION_SHOW: &str = "tray-show";
    const ACTION_QUIT: &str = "tray-quit";
    const TRAY_ICON: tauri::image::Image<'_> = tauri::include_image!("icons/32x32.png");

    let Some(host) = app.try_state::<DesktopHost>() else {
        return false;
    };
    let state = &host.tray;
    if state.is_available() && app.tray_by_id(TRAY_ID).is_some() {
        return true;
    }

    let language = host
        .services()
        .map(|services| services.settings.current().language)
        .unwrap_or_default();
    let english = crate::host_store::settings::resolve_is_english(language);
    let (show_label, quit_label) = tray_menu_labels(english);

    let build = || -> tauri::Result<TrayMenuItems> {
        let show = MenuItem::with_id(app, ACTION_SHOW, show_label, true, None::<&str>)?;
        let quit = MenuItem::with_id(app, ACTION_QUIT, quit_label, true, None::<&str>)?;
        let menu = Menu::with_items(app, &[&show, &quit])?;
        TrayIconBuilder::with_id(TRAY_ID)
            .icon(TRAY_ICON)
            .tooltip("Pamu")
            .menu(&menu)
            .show_menu_on_left_click(false)
            .on_menu_event(|host, event| match event.id().as_ref() {
                ACTION_SHOW => super::startup::activate(host),
                ACTION_QUIT => super::exit::request_exit(host),
                _ => {}
            })
            .on_tray_icon_event(|tray, event| {
                if let TrayIconEvent::Click {
                    button: MouseButton::Left,
                    button_state: MouseButtonState::Up,
                    ..
                } = event
                {
                    super::startup::activate(tray.app_handle());
                }
            })
            .build(app)?;
        Ok(TrayMenuItems { show, quit })
    };

    match build() {
        Ok(items) => {
            *state.menu_items.lock().expect("tray menu lock poisoned") = Some(items);
            state.set_mount_failed(false);
            state.set_available(true);
            diagnostics::info(stage::WINDOW, "已挂载系统托盘图标");
            true
        }
        Err(_) => {
            state.set_mount_failed(true);
            state.set_available(false);
            diagnostics::info(stage::WINDOW, "系统托盘不可用，关闭窗口将按常规退出处理");
            false
        }
    }
}

/// Updates mounted tray menu labels in place after a user language preference change.
#[cfg(not(target_os = "macos"))]
pub(crate) fn refresh_tray_menu_language(app: &AppHandle, english: bool) {
    let Some(host) = app.try_state::<DesktopHost>() else {
        return;
    };
    let (show_label, quit_label) = tray_menu_labels(english);
    let guard = host
        .tray
        .menu_items
        .lock()
        .expect("tray menu lock poisoned");
    if let Some(items) = guard.as_ref() {
        let _ = items.show.set_text(show_label);
        let _ = items.quit.set_text(quit_label);
    }
}

/// Explicitly removes the mounted system tray icon before process exit or installer handoff
/// so Windows and Linux notification areas never retain a ghost icon.
pub(crate) fn remove_system_tray(app: &AppHandle) {
    let _ = app.remove_tray_by_id(TRAY_ID);
    #[cfg(not(target_os = "macos"))]
    if let Some(host) = app.try_state::<DesktopHost>() {
        host.tray.set_available(false);
        *host
            .tray
            .menu_items
            .lock()
            .expect("tray menu lock poisoned") = None;
    }
}

/// macOS and Linux avoid synchronous tray installation on the main thread; Linux uses `ensure_system_tray_async`.
#[cfg(any(target_os = "macos", target_os = "linux"))]
pub(crate) fn ensure_system_tray(_app: &AppHandle) -> bool {
    #[cfg(target_os = "linux")]
    {
        _app.try_state::<DesktopHost>()
            .is_some_and(|host| host.tray.is_available())
    }
    #[cfg(target_os = "macos")]
    {
        false
    }
}

/// macOS uses Dock residency rather than a separate tray icon.
#[cfg(target_os = "macos")]
pub(super) fn install_system_tray(_app: &AppHandle) {}

/// No-op on macOS where native language updates target the top menu bar instead.
#[cfg(target_os = "macos")]
pub(crate) fn refresh_tray_menu_language(_app: &AppHandle, _english: bool) {}
