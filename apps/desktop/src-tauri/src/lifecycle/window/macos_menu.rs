//! Localized native macOS application menu bar assembly and live language switching.

use tauri::AppHandle;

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
        Some("CmdOrCtrl+,"),
    )?;
    let quit = MenuItem::with_id(app, quit_action_id, labels.quit, true, Some("CmdOrCtrl+Q"))?;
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
) -> tauri::Result<tauri::menu::Submenu<tauri::Wry>> {
    use pamu_agent_runtime::host_contracts::MenuAction;
    use tauri::menu::{MenuItem, Submenu};

    let toggle = MenuItem::with_id(
        app,
        MenuAction::ToggleSidebar.as_str(),
        labels.toggle_sidebar,
        true,
        Some("CmdOrCtrl+B"),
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

/// Builds the localized native macOS application menu bar.
#[cfg(target_os = "macos")]
fn build_macos_menu(
    app: &AppHandle,
    english: bool,
) -> tauri::Result<tauri::menu::Menu<tauri::Wry>> {
    use tauri::menu::Menu;
    const ACTION_QUIT: &str = "quit-app";

    let labels = macos_menu_labels(english);
    let app_menu = build_macos_app_submenu(app, &labels, ACTION_QUIT)?;
    let edit_menu = build_macos_edit_submenu(app, labels.edit)?;
    let view_menu = build_macos_view_submenu(app, &labels)?;
    let window_menu = build_macos_window_submenu(app, labels.window)?;
    Menu::with_items(app, &[&app_menu, &edit_menu, &view_menu, &window_menu])
}

/// Installs the native macOS menu bar (including standard Edit shortcuts) and forwards actions to the main window.
#[cfg(target_os = "macos")]
pub(in crate::lifecycle) fn install_macos_menu(app: &AppHandle) {
    use pamu_agent_runtime::host_contracts::MenuAction;
    use tauri::Manager;
    use tauri_specta::Event;

    use crate::{
        host::DesktopHost, host_store::settings::resolve_is_english, ipc::events::MenuActionEvent,
        lifecycle::exit,
    };

    use super::builder::MAIN_WINDOW;

    let language = app
        .state::<DesktopHost>()
        .services()
        .map(|services| services.settings.current().language)
        .unwrap_or_default();
    let english = resolve_is_english(language);
    let Ok(menu) = build_macos_menu(app, english) else {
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

/// Replaces the native macOS menu bar labels in place after a user language preference change.
#[cfg(target_os = "macos")]
pub(crate) fn refresh_macos_menu_language(app: &AppHandle, english: bool) {
    if let Ok(menu) = build_macos_menu(app, english) {
        let _ = app.set_menu(menu);
    }
}

/// No-op on non-macOS hosts that do not install a global top menu bar.
#[cfg(not(target_os = "macos"))]
pub(crate) fn refresh_macos_menu_language(_app: &AppHandle, _english: bool) {}
