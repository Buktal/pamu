//! Native system tray residency for Windows and Linux.
//! Provides show/focus and quit menu actions and tracks tray availability so `closeToTray`
//! falls back cleanly to normal exit when the desktop environment lacks a system tray.

use std::sync::atomic::{AtomicBool, Ordering};

use pamu_agent_runtime::{diagnostics, diagnostics::stage};
use tauri::{AppHandle, Manager};

/// Tracks whether a native system tray icon was successfully installed for this process.
#[derive(Default)]
pub struct TrayState {
    available: AtomicBool,
}

impl TrayState {
    /// Reports whether the system tray icon is mounted and reachable by the user.
    pub fn is_available(&self) -> bool {
        self.available.load(Ordering::Acquire)
    }

    fn set_available(&self, value: bool) {
        self.available.store(value, Ordering::Release);
    }
}

/// Installs the native system tray icon on Windows/Linux and records availability in `TrayState`.
#[cfg(not(target_os = "macos"))]
pub(super) fn install_system_tray(app: &AppHandle) {
    use tauri::{
        menu::{Menu, MenuItem},
        tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    };

    const TRAY_ID: &str = "pamu-tray";
    const ACTION_SHOW: &str = "tray-show";
    const ACTION_QUIT: &str = "tray-quit";
    const TRAY_ICON: tauri::image::Image<'_> = tauri::include_image!("icons/32x32.png");

    let build = || -> tauri::Result<()> {
        let show = MenuItem::with_id(app, ACTION_SHOW, "Show Pamu", true, None::<&str>)?;
        let quit = MenuItem::with_id(app, ACTION_QUIT, "Quit Pamu", true, None::<&str>)?;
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
        Ok(())
    };

    if let Some(state) = app.try_state::<TrayState>() {
        match build() {
            Ok(()) => {
                state.set_available(true);
                diagnostics::info(stage::WINDOW, "已挂载系统托盘图标");
            }
            Err(_) => {
                state.set_available(false);
                diagnostics::info(stage::WINDOW, "系统托盘不可用，关闭窗口将按常规退出处理");
            }
        }
    }
}

/// macOS uses Dock residency rather than a separate tray icon.
#[cfg(target_os = "macos")]
pub(super) fn install_system_tray(_app: &AppHandle) {}
