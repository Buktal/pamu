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
    menu_items: Mutex<Option<TrayMenuItems>>,
}

impl TrayState {
    /// Reports whether the system tray icon is mounted and reachable by the user.
    pub fn is_available(&self) -> bool {
        self.available.load(Ordering::Acquire)
    }

    #[cfg(not(target_os = "macos"))]
    fn set_available(&self, value: bool) {
        self.available.store(value, Ordering::Release);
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

/// Idempotently mounts the native system tray icon on Windows/Linux when not already mounted.
#[cfg(not(target_os = "macos"))]
pub(crate) fn ensure_system_tray(app: &AppHandle) -> bool {
    let Some(host) = app.try_state::<DesktopHost>() else {
        return false;
    };
    if host.tray.is_available() && app.tray_by_id(TRAY_ID).is_some() {
        return true;
    }
    install_system_tray(app);
    host.tray.is_available()
}

/// Installs the native system tray icon on Windows/Linux and records availability in `TrayState`.
#[cfg(not(target_os = "macos"))]
pub(super) fn install_system_tray(app: &AppHandle) {
    use tauri::{
        menu::{Menu, MenuItem},
        tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    };

    const ACTION_SHOW: &str = "tray-show";
    const ACTION_QUIT: &str = "tray-quit";
    const TRAY_ICON: tauri::image::Image<'_> = tauri::include_image!("icons/32x32.png");

    let Some(host) = app.try_state::<DesktopHost>() else {
        return;
    };
    let state = &host.tray;

    #[cfg(target_os = "linux")]
    if !linux_status_notifier_watcher_available() {
        state.set_available(false);
        diagnostics::info(
            stage::WINDOW,
            "未检测到 StatusNotifierWatcher 托盘宿主，关闭窗口将按常规退出处理",
        );
        return;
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
                ACTION_SHOW => super::startup::focus_main_window(host),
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
                    super::startup::focus_main_window(tray.app_handle());
                }
            })
            .build(app)?;
        Ok(TrayMenuItems { show, quit })
    };

    match build() {
        Ok(items) => {
            *state.menu_items.lock().expect("tray menu lock poisoned") = Some(items);
            state.set_available(true);
            diagnostics::info(stage::WINDOW, "已挂载系统托盘图标");
        }
        Err(_) => {
            state.set_available(false);
            diagnostics::info(stage::WINDOW, "系统托盘不可用，关闭窗口将按常规退出处理");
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

/// macOS uses Dock residency rather than a separate tray icon.
#[cfg(target_os = "macos")]
pub(crate) fn ensure_system_tray(_app: &AppHandle) -> bool {
    false
}

/// macOS uses Dock residency rather than a separate tray icon.
#[cfg(target_os = "macos")]
pub(super) fn install_system_tray(_app: &AppHandle) {}

/// No-op on macOS where native language updates target the top menu bar instead.
#[cfg(target_os = "macos")]
pub(crate) fn refresh_tray_menu_language(_app: &AppHandle, _english: bool) {}
