//! OS login autostart integration (`tauri-plugin-autostart`) and cross-platform
//! anti-zombie-process startup reachability decisions for silent `--autostart` launches.

use tauri::{AppHandle, plugin::TauriPlugin};

use super::{
    cli::{AUTOSTART_FLAG, DesktopLaunchMode},
    idle_exit::MacOsDockPolicy,
};

/// Stable OS login-item identifier matching `productName` in `tauri.conf.json` / `tauri.dev.conf.json`
/// and the Windows NSIS uninstaller cleanup value under `HKCU\Software\Microsoft\Windows\CurrentVersion\Run`.
pub const AUTOSTART_APP_NAME: &str = if cfg!(debug_assertions) {
    "Pamu Dev"
} else {
    "Pamu"
};

/// Initial window and residency action executed immediately after Phase-1 host service installation.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum InitialWindowAction {
    /// Create and focus the primary desktop window immediately.
    CreateMainWindow,
    /// Remain silently resident via tray (Win/Linux) or Dock (macOS) with 15-minute idle exit disabled.
    StaySilentResident,
    /// Remain headless for an on-demand MCP `--background` wakeup with 15-minute idle exit enabled.
    StayHeadlessMcpWithIdleExit,
}

/// Builds the official `tauri-plugin-autostart` plugin configured exclusively with `--autostart`
/// and `MacosLauncher::LaunchAgent` on macOS so login launch never opens a terminal window.
pub(crate) fn build_autostart_plugin() -> TauriPlugin<tauri::Wry> {
    let builder = tauri_plugin_autostart::Builder::new()
        .app_name(AUTOSTART_APP_NAME)
        .args([AUTOSTART_FLAG]);
    #[cfg(target_os = "macos")]
    let builder = builder.macos_launcher(tauri_plugin_autostart::MacosLauncher::LaunchAgent);
    builder.build()
}

/// Synchronizes the operating system login-item registration with `enabled` from the Rust host.
pub(crate) fn sync_os_autostart(app: &AppHandle, enabled: bool) -> Result<(), String> {
    use tauri_plugin_autostart::ManagerExt;
    let manager = app.autolaunch();
    if enabled {
        manager.enable().map_err(|err| err.to_string())
    } else {
        manager.disable().map_err(|err| err.to_string())
    }
}

/// Reports whether Phase-1 startup must mount the Windows/Linux system tray icon.
/// Unconditionally mounts the tray for silent `--autostart` launches even when `close_to_tray == false`.
pub const fn should_mount_startup_tray(
    is_macos: bool,
    launch_mode: DesktopLaunchMode,
    close_to_tray: bool,
    start_minimized_to_tray: bool,
    pending_activation: bool,
) -> bool {
    if is_macos {
        return false;
    }
    if close_to_tray {
        return true;
    }
    matches!(launch_mode, DesktopLaunchMode::Autostart)
        && start_minimized_to_tray
        && !pending_activation
}

/// Resolves whether Phase-1 startup shows the main window, stays silently resident (`--autostart`),
/// or enters 15-minute idle-guarded headless MCP mode (`--background`), enforcing the cross-platform
/// anti-zombie reachability invariant (never hiding Dock, tray, and main window simultaneously).
pub const fn resolve_initial_window_action(
    is_macos: bool,
    launch_mode: DesktopLaunchMode,
    start_minimized_to_tray: bool,
    pending_activation: bool,
    tray_available: bool,
    macos_dock_policy: MacOsDockPolicy,
) -> InitialWindowAction {
    if pending_activation {
        return InitialWindowAction::CreateMainWindow;
    }
    match launch_mode {
        DesktopLaunchMode::Foreground => InitialWindowAction::CreateMainWindow,
        DesktopLaunchMode::BackgroundMcp => InitialWindowAction::StayHeadlessMcpWithIdleExit,
        DesktopLaunchMode::Autostart => {
            if !start_minimized_to_tray {
                return InitialWindowAction::CreateMainWindow;
            }
            if is_macos {
                if matches!(macos_dock_policy, MacOsDockPolicy::Regular) || tray_available {
                    InitialWindowAction::StaySilentResident
                } else {
                    InitialWindowAction::CreateMainWindow
                }
            } else if tray_available {
                InitialWindowAction::StaySilentResident
            } else {
                InitialWindowAction::CreateMainWindow
            }
        }
    }
}
