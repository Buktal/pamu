//! Localized native macOS application menu bar assembly, dynamic shortcut accelerator
//! synchronization, and live language switching.

use std::collections::BTreeMap;

use pamu_agent_runtime::host_contracts::ShortcutBindingOverride;
use tauri::AppHandle;

/// Resolved native macOS menu accelerators for `open-settings`, `quit-app`, and `toggle-sidebar`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct MacOsMenuAccelerators {
    pub settings: Option<String>,
    pub quit: Option<String>,
    pub toggle_sidebar: Option<String>,
}

/// Maps a canonical DOM key token stored in `ShortcutBindingOverride` to a Tauri/muda accelerator key.
fn format_accelerator_key(key: &str) -> Option<String> {
    if key.len() == 1 {
        let ch = key.chars().next()?;
        if ch.is_ascii_alphabetic() {
            return Some(ch.to_ascii_uppercase().to_string());
        }
        if ch.is_ascii_digit() {
            return Some(ch.to_string());
        }
        return match ch {
            ',' | '.' | '/' | '=' | '-' | '[' | ']' | '\\' | ';' | '\'' | '`' => {
                Some(ch.to_string())
            }
            ' ' => Some("Space".to_string()),
            _ => None,
        };
    }
    if key
        .strip_prefix('F')
        .and_then(|rest| rest.parse::<u8>().ok())
        .is_some_and(|num| (1..=12).contains(&num))
    {
        return Some(key.to_string());
    }
    match key {
        "ArrowUp" => Some("Up".to_string()),
        "ArrowDown" => Some("Down".to_string()),
        "ArrowLeft" => Some("Left".to_string()),
        "ArrowRight" => Some("Right".to_string()),
        "Enter" | "Backspace" | "Delete" | "Tab" | "Space" | "Home" | "End" | "PageUp"
        | "PageDown" => Some(key.to_string()),
        _ => None,
    }
}

/// Formats one `ShortcutBindingOverride` into a Tauri/muda accelerator string.
pub fn format_macos_menu_accelerator(binding: &ShortcutBindingOverride) -> Option<String> {
    let key = format_accelerator_key(&binding.key)?;
    let mut parts: Vec<&str> = Vec::with_capacity(4);
    if binding.requires_mod {
        parts.push("CmdOrCtrl");
    }
    if binding.requires_alt {
        parts.push("Alt");
    }
    if binding.requires_shift {
        parts.push("Shift");
    }
    parts.push(&key);
    Some(parts.join("+"))
}

/// Resolves active native macOS menu accelerators from persisted overrides and recording pause state.
pub fn resolve_macos_menu_accelerators(
    overrides: &BTreeMap<String, ShortcutBindingOverride>,
    paused: bool,
) -> MacOsMenuAccelerators {
    if paused {
        return MacOsMenuAccelerators {
            settings: None,
            quit: None,
            toggle_sidebar: None,
        };
    }
    let resolve_item = |id: &str, default_accel: &str| match overrides.get(id) {
        Some(binding) => format_macos_menu_accelerator(binding),
        None => Some(default_accel.to_string()),
    };
    MacOsMenuAccelerators {
        settings: resolve_item("open-settings", "CmdOrCtrl+,"),
        quit: resolve_item("quit-app", "CmdOrCtrl+Q"),
        toggle_sidebar: resolve_item("toggle-sidebar", "CmdOrCtrl+B"),
    }
}

/// Localized labels for the native macOS application menu bar.
#[cfg(target_os = "macos")]
struct MacOsMenuLabels {
    about: &'static str,
    settings: &'static str,
    quit: &'static str,
    edit: &'static str,
    view: &'static str,
    toggle_sidebar: &'static str,
    window: &'static str,
}

/// Selects English or Chinese labels for the native macOS menu bar.
#[cfg(target_os = "macos")]
fn macos_menu_labels(english: bool) -> MacOsMenuLabels {
    if english {
        MacOsMenuLabels {
            about: "About Pamu",
            settings: "Settings…",
            quit: "Quit Pamu",
            edit: "Edit",
            view: "View",
            toggle_sidebar: "Toggle Sidebar",
            window: "Window",
        }
    } else {
        MacOsMenuLabels {
            about: "关于 Pamu",
            settings: "设置…",
            quit: "退出 Pamu",
            edit: "编辑",
            view: "视图",
            toggle_sidebar: "切换侧栏",
            window: "窗口",
        }
    }
}

/// Builds the top-level Pamu application submenu on macOS.
#[cfg(target_os = "macos")]
fn build_macos_app_submenu(
    app: &AppHandle,
    labels: &MacOsMenuLabels,
    accelerators: &MacOsMenuAccelerators,
    quit_action_id: &str,
) -> tauri::Result<tauri::menu::Submenu<tauri::Wry>> {
    use pamu_agent_runtime::host_contracts::MenuAction;
    use tauri::menu::{MenuItem, PredefinedMenuItem, Submenu};

    let about = MenuItem::with_id(
        app,
        MenuAction::OpenAbout.as_str(),
        labels.about,
        true,
        None::<&str>,
    )?;
    let settings = MenuItem::with_id(
        app,
        MenuAction::OpenSettings.as_str(),
        labels.settings,
        true,
        accelerators.settings.as_deref(),
    )?;
    let quit = MenuItem::with_id(
        app,
        quit_action_id,
        labels.quit,
        true,
        accelerators.quit.as_deref(),
    )?;
    let sep1 = PredefinedMenuItem::separator(app)?;
    let sep2 = PredefinedMenuItem::separator(app)?;
    let hide = PredefinedMenuItem::hide(app, None)?;
    Submenu::with_items(
        app,
        "Pamu",
        true,
        &[&about, &sep1, &settings, &sep2, &hide, &quit],
    )
}

/// Builds the standard macOS Edit submenu so native clipboard and undo shortcuts work in WebViews.
#[cfg(target_os = "macos")]
fn build_macos_edit_submenu(
    app: &AppHandle,
    edit_label: &str,
) -> tauri::Result<tauri::menu::Submenu<tauri::Wry>> {
    use tauri::menu::{PredefinedMenuItem, Submenu};

    let undo = PredefinedMenuItem::undo(app, None)?;
    let redo = PredefinedMenuItem::redo(app, None)?;
    let sep = PredefinedMenuItem::separator(app)?;
    let cut = PredefinedMenuItem::cut(app, None)?;
    let copy = PredefinedMenuItem::copy(app, None)?;
    let paste = PredefinedMenuItem::paste(app, None)?;
    let select_all = PredefinedMenuItem::select_all(app, None)?;
    Submenu::with_items(
        app,
        edit_label,
        true,
        &[&undo, &redo, &sep, &cut, &copy, &paste, &select_all],
    )
}

/// Builds the macOS View submenu containing the sidebar toggle action.
#[cfg(target_os = "macos")]
fn build_macos_view_submenu(
    app: &AppHandle,
    labels: &MacOsMenuLabels,
    accelerators: &MacOsMenuAccelerators,
) -> tauri::Result<tauri::menu::Submenu<tauri::Wry>> {
    use pamu_agent_runtime::host_contracts::MenuAction;
    use tauri::menu::{MenuItem, Submenu};

    let toggle = MenuItem::with_id(
        app,
        MenuAction::ToggleSidebar.as_str(),
        labels.toggle_sidebar,
        true,
        accelerators.toggle_sidebar.as_deref(),
    )?;
    Submenu::with_items(app, labels.view, true, &[&toggle])
}

/// Builds the standard macOS Window submenu with minimize and close-window items.
#[cfg(target_os = "macos")]
fn build_macos_window_submenu(
    app: &AppHandle,
    window_label: &str,
) -> tauri::Result<tauri::menu::Submenu<tauri::Wry>> {
    use tauri::menu::{PredefinedMenuItem, Submenu};

    let minimize = PredefinedMenuItem::minimize(app, None)?;
    let close_window = PredefinedMenuItem::close_window(app, None)?;
    Submenu::with_items(app, window_label, true, &[&minimize, &close_window])
}

/// Builds the localized native macOS application menu bar with resolved shortcut accelerators.
#[cfg(target_os = "macos")]
fn build_macos_menu(
    app: &AppHandle,
    english: bool,
    accelerators: &MacOsMenuAccelerators,
) -> tauri::Result<tauri::menu::Menu<tauri::Wry>> {
    use tauri::menu::Menu;
    const ACTION_QUIT: &str = "quit-app";

    let labels = macos_menu_labels(english);
    let app_menu = build_macos_app_submenu(app, &labels, accelerators, ACTION_QUIT)?;
    let edit_menu = build_macos_edit_submenu(app, labels.edit)?;
    let view_menu = build_macos_view_submenu(app, &labels, accelerators)?;
    let window_menu = build_macos_window_submenu(app, labels.window)?;
    Menu::with_items(app, &[&app_menu, &edit_menu, &view_menu, &window_menu])
}

/// Builds the native macOS menu reflecting current settings language, shortcut overrides, and recording state.
#[cfg(target_os = "macos")]
fn build_current_macos_menu(
    app: &AppHandle,
    paused: bool,
) -> tauri::Result<tauri::menu::Menu<tauri::Wry>> {
    use tauri::Manager;

    use crate::{host::DesktopHost, host_store::settings::resolve_is_english};

    let host = app.state::<DesktopHost>();
    let (language, overrides) = host
        .services()
        .map(|services| {
            let current = services.settings.current();
            (current.language, current.shortcut_overrides)
        })
        .unwrap_or_default();
    let english = resolve_is_english(language);
    let accelerators = resolve_macos_menu_accelerators(&overrides, paused);
    build_macos_menu(app, english, &accelerators)
}

/// Installs the native macOS menu bar (including standard Edit shortcuts) and forwards actions to the main window.
#[cfg(target_os = "macos")]
pub(in crate::lifecycle) fn install_macos_menu(app: &AppHandle) {
    use pamu_agent_runtime::host_contracts::MenuAction;
    use tauri::Manager;
    use tauri_specta::Event;

    use crate::{host::DesktopHost, ipc::events::MenuActionEvent, lifecycle::exit};

    use super::builder::MAIN_WINDOW;

    let paused = app.state::<DesktopHost>().is_shortcut_recording();
    let Ok(menu) = build_current_macos_menu(app, paused) else {
        return;
    };
    if app.set_menu(menu).is_ok() {
        app.on_menu_event(|host, event| match event.id().as_ref() {
            "quit-app" => exit::request_exit(host),
            id => {
                let action = [
                    MenuAction::OpenAbout,
                    MenuAction::OpenSettings,
                    MenuAction::ToggleSidebar,
                ]
                .into_iter()
                .find(|a| a.as_str() == id);
                if let Some(action) = action {
                    let _ = MenuActionEvent(action).emit_to(host, MAIN_WINDOW);
                }
            }
        });
    }
}

/// Rebuilds the native macOS menu bar in place after language, shortcut-override, or recording-state changes.
#[cfg(target_os = "macos")]
pub(crate) fn refresh_macos_menu(app: &AppHandle, paused: bool) {
    if let Ok(menu) = build_current_macos_menu(app, paused) {
        let _ = app.set_menu(menu);
    }
}

/// No-op on non-macOS hosts that do not install a global top menu bar.
#[cfg(not(target_os = "macos"))]
pub(crate) fn refresh_macos_menu(_app: &AppHandle, _paused: bool) {}
