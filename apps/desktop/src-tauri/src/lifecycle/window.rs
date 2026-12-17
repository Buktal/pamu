//! Primary window construction, pre-paint theme injection, navigation guard, native macOS menu,
//! and multi-monitor window bounds restoration and debounced persistence.

use std::{
    sync::{
        Arc,
        atomic::{AtomicU64, Ordering},
    },
    time::Duration,
};

use tauri::{
    AppHandle, Manager, Theme, WebviewWindow, WebviewWindowBuilder, WindowEvent, window::Color,
};

use super::exit::{ExitCoordinator, WindowCloseBehavior, classify_window_close, request_exit};
use crate::host_store::settings::{
    DesktopSettings, LanguagePreference, SettingsStore, ThemePreference, WindowState,
};

/// Resolves whether native host chrome (tray menu, macOS menu bar) should render in English.
pub(crate) fn resolve_is_english(preference: LanguagePreference) -> bool {
    resolve_is_english_with_locale(preference, sys_locale::get_locale().as_deref())
}

/// Pure locale resolver parameterized for cross-platform unit tests.
pub(crate) fn resolve_is_english_with_locale(
    preference: LanguagePreference,
    system_locale: Option<&str>,
) -> bool {
    match preference {
        LanguagePreference::EnUs => true,
        LanguagePreference::ZhCn => false,
        LanguagePreference::System => !system_locale
            .map(|locale| locale.trim().to_ascii_lowercase().starts_with("zh"))
            .unwrap_or(false),
    }
}

/// Label identifying the desktop host's primary WebView window.
pub(crate) const MAIN_WINDOW: &str = "main";
/// Default window width in logical pixels on first launch.
pub const DEFAULT_WIDTH: u32 = 1200;
/// Default window height in logical pixels on first launch.
pub const DEFAULT_HEIGHT: u32 = 800;
/// Minimum allowed window width in logical pixels.
pub const MIN_WIDTH: u32 = 800;
/// Minimum allowed window height in logical pixels.
pub const MIN_HEIGHT: u32 = 560;

const SAVE_DEBOUNCE: Duration = Duration::from_millis(300);
// Require a reachable titlebar strip inside an available monitor before reusing saved coordinates.
const TITLEBAR_PROBE_WIDTH: i32 = 100;
const TITLEBAR_PROBE_HEIGHT: i32 = 24;
// Matches --sidebar tokens in apps/desktop/ui/App.css (#ececee light / #2b2b2b dark) for zero-flash window creation.
const LIGHT_SHELL_BG: Color = Color(236, 236, 238, 255);
const DARK_SHELL_BG: Color = Color(43, 43, 43, 255);
// Overrides Tauri's default Windows window icon, which decodes entry 0 (16x16) of icon.ico and blurs on HiDPI taskbars.
#[cfg(not(target_os = "macos"))]
const WINDOW_ICON: tauri::image::Image<'_> = tauri::include_image!("icons/128x128.png");

/// Logical work area rectangle of one connected display monitor.
/// Used to verify saved window coordinates remain reachable after display changes.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct MonitorRect {
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
}

/// Physical work area rectangle paired with its display DPI scale factor for mixed-DPI Windows placement.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct PhysicalMonitorRect {
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
    pub scale_factor: f64,
}

/// Platform-appropriate monitor work areas collected from the desktop windowing layer.
pub(super) enum MonitorWorkAreas {
    Logical(Vec<MonitorRect>),
    Physical(Vec<PhysicalMonitorRect>),
}

/// Validated window placement applied when constructing the primary desktop window.
/// A `None` position instructs the builder to center the window on the active monitor.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct WindowPlacement {
    pub width: u32,
    pub height: u32,
    pub position: Option<(i32, i32)>,
    pub maximized: bool,
}

/// Applies platform titlebar chrome, pre-paint theme injection, navigation guard, and validated bounds before show.
pub(super) fn build_main_window(
    app: &AppHandle,
    config: &tauri::utils::config::WindowConfig,
    initial: &DesktopSettings,
    placement: WindowPlacement,
) -> Option<WebviewWindow> {
    let mut builder = WebviewWindowBuilder::from_config(app, config)
        .ok()?
        .initialization_script(first_frame_appearance_script(
            initial.theme,
            initial.ui_font_size,
            initial.code_font_size,
        ))
        .on_navigation(|url| is_allowed_webview_navigation(url, cfg!(debug_assertions)))
        .theme(to_tauri_theme(initial.theme))
        .inner_size(placement.width as f64, placement.height as f64)
        .min_inner_size(
            MIN_WIDTH.min(placement.width) as f64,
            MIN_HEIGHT.min(placement.height) as f64,
        );
    if let Some((x, y)) = placement.position {
        #[cfg(not(windows))]
        {
            builder = builder.position(x as f64, y as f64);
        }
        #[cfg(windows)]
        {
            let _ = (x, y);
        }
    } else {
        builder = builder.center();
    }
    if let Some(background) = window_background_color(initial.theme) {
        builder = builder.background_color(background);
    }
    #[cfg(target_os = "macos")]
    {
        builder = builder
            .title_bar_style(tauri::TitleBarStyle::Overlay)
            .hidden_title(true);
    }
    #[cfg(not(target_os = "macos"))]
    {
        builder = builder.decorations(false).icon(WINDOW_ICON).ok()?;
    }
    let window = builder.build().ok()?;
    #[cfg(windows)]
    if let Some((phys_x, phys_y)) = placement.position {
        let _ = window.set_position(tauri::Position::Physical(tauri::PhysicalPosition::new(
            phys_x, phys_y,
        )));
        let _ = window.set_size(tauri::Size::Logical(tauri::LogicalSize::new(
            placement.width as f64,
            placement.height as f64,
        )));
    }
    if initial.ui_zoom_percent != crate::host_store::settings::DEFAULT_UI_ZOOM_PERCENT {
        let _ = window.set_zoom(f64::from(initial.ui_zoom_percent) / 100.0);
    }
    #[cfg(windows)]
    {
        let host = app.clone();
        let attached = window.hwnd().ok().and_then(|hwnd| {
            super::session_end::attach(hwnd.0 as _, move || {
                super::exit::settle_system_session_end(&host);
            })
            .ok()
        });
        if attached.is_none() {
            let _ = window.destroy();
            return None;
        }
    }
    Some(window)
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
pub(super) fn install_macos_menu(app: &AppHandle) {
    use pamu_agent_runtime::host_contracts::{MENU_ACTION_EVENT, MenuAction};
    use tauri::Emitter;
    const ACTION_ABOUT: &str = MenuAction::OpenAbout.as_str();
    const ACTION_SETTINGS: &str = MenuAction::OpenSettings.as_str();
    const ACTION_TOGGLE_SIDEBAR: &str = MenuAction::ToggleSidebar.as_str();
    const ACTION_QUIT: &str = "quit-app";

    let english = resolve_is_english(app.state::<Arc<SettingsStore>>().current().language);
    let Ok(menu) = build_macos_menu(app, english) else {
        return;
    };
    if app.set_menu(menu).is_ok() {
        app.on_menu_event(|host, event| {
            let id = event.id().as_ref();
            if id == ACTION_QUIT {
                super::exit::request_exit(host);
            } else if matches!(id, ACTION_ABOUT | ACTION_SETTINGS | ACTION_TOGGLE_SIDEBAR) {
                let _ = host.emit_to(MAIN_WINDOW, MENU_ACTION_EVENT, id);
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

/// Permits only same-origin Tauri bundle navigations (plus the configured Vite dev server in debug builds).
pub(crate) fn is_allowed_webview_navigation(url: &tauri::Url, is_dev: bool) -> bool {
    const DEV_SERVER_PORT: u16 = 1420;
    match url.scheme() {
        "about" => url.as_str() == "about:blank",
        "tauri" => url.host_str() == Some("localhost") && url.port().is_none(),
        "http" | "https" if url.host_str() == Some("tauri.localhost") && url.port().is_none() => {
            true
        }
        "http" if is_dev => {
            matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"))
                && url.port() == Some(DEV_SERVER_PORT)
        }
        _ => false,
    }
}

/// Converts a Pamu theme preference to Tauri's optional native window theme override.
pub fn to_tauri_theme(preference: ThemePreference) -> Option<Theme> {
    match preference {
        ThemePreference::System => None,
        ThemePreference::Light => Some(Theme::Light),
        ThemePreference::Dark => Some(Theme::Dark),
    }
}

/// Selects a matching pre-paint window background color when the theme is explicitly fixed.
pub fn window_background_color(preference: ThemePreference) -> Option<Color> {
    match preference {
        ThemePreference::System => None,
        ThemePreference::Light => Some(LIGHT_SHELL_BG),
        ThemePreference::Dark => Some(DARK_SHELL_BG),
    }
}

/// Builds a pre-paint initialization script applying `.dark` and persisted typography CSS variables.
pub fn first_frame_appearance_script(
    preference: ThemePreference,
    ui_font_size: u16,
    code_font_size: u16,
) -> String {
    let mode = match preference {
        ThemePreference::System => "system",
        ThemePreference::Light => "light",
        ThemePreference::Dark => "dark",
    };
    let code_lh = code_font_size.saturating_add(7);
    format!(
        "(function(){{var m='{mode}';function a(){{var r=document.documentElement;if(!r)return false;var d=m==='dark'||(m==='system'&&window.matchMedia('(prefers-color-scheme: dark)').matches);r.classList.toggle('dark',d);r.style.colorScheme=d?'dark':'light';r.style.setProperty('--ui-font-size','{ui_font_size}px');r.style.setProperty('--code-font-size','{code_font_size}px');r.style.setProperty('--code-line-height','{code_lh}px');return true;}}if(!a()){{document.addEventListener('DOMContentLoaded',a,{{once:true}});}}}})();"
    )
}

/// Builds a pre-paint initialization script using default typography sizes.
pub fn first_frame_theme_script(preference: ThemePreference) -> String {
    use crate::host_store::settings::{DEFAULT_CODE_FONT_SIZE, DEFAULT_UI_FONT_SIZE};
    first_frame_appearance_script(preference, DEFAULT_UI_FONT_SIZE, DEFAULT_CODE_FONT_SIZE)
}

/// Fits the full window inside a connected work area, centering when its saved display is unavailable.
pub fn resolve_window_placement(
    saved: Option<WindowState>,
    monitors: &[MonitorRect],
) -> WindowPlacement {
    let mut placement = match saved {
        Some(state) => WindowPlacement {
            width: state.width.max(MIN_WIDTH),
            height: state.height.max(MIN_HEIGHT),
            position: Some((state.x, state.y)),
            maximized: state.maximized,
        },
        None => WindowPlacement {
            width: DEFAULT_WIDTH,
            height: DEFAULT_HEIGHT,
            position: None,
            maximized: false,
        },
    };
    let saved_monitor = placement.position.and_then(|(x, y)| {
        monitors
            .iter()
            .filter(|monitor| monitor.width > 0 && monitor.height > 0)
            .find(|monitor| is_titlebar_reachable(x, y, monitor))
    });
    let Some(monitor) = saved_monitor.or_else(|| {
        monitors
            .iter()
            .find(|monitor| monitor.width > 0 && monitor.height > 0)
    }) else {
        placement.position = None;
        return placement;
    };
    placement.width = placement.width.min(monitor.width);
    placement.height = placement.height.min(monitor.height);
    let free_width = i32::try_from(monitor.width - placement.width).unwrap_or(i32::MAX);
    let free_height = i32::try_from(monitor.height - placement.height).unwrap_or(i32::MAX);
    placement.position = Some(match (saved_monitor, placement.position) {
        (Some(_), Some((x, y))) => (
            x.clamp(monitor.x, monitor.x.saturating_add(free_width)),
            y.clamp(monitor.y, monitor.y.saturating_add(free_height)),
        ),
        _ => (
            monitor.x.saturating_add(free_width / 2),
            monitor.y.saturating_add(free_height / 2),
        ),
    });
    placement
}

/// Fits the full window inside a mixed-DPI physical work area on Windows without cross-monitor overlap,
/// returning physical virtual-screen position and logical dimensions clamped to the matched monitor.
pub fn resolve_physical_window_placement(
    saved: Option<WindowState>,
    monitors: &[PhysicalMonitorRect],
) -> WindowPlacement {
    let mut placement = match saved {
        Some(state) => WindowPlacement {
            width: state.width.max(MIN_WIDTH),
            height: state.height.max(MIN_HEIGHT),
            position: Some((state.x, state.y)),
            maximized: state.maximized,
        },
        None => WindowPlacement {
            width: DEFAULT_WIDTH,
            height: DEFAULT_HEIGHT,
            position: None,
            maximized: false,
        },
    };
    let saved_monitor = placement.position.and_then(|(x, y)| {
        monitors
            .iter()
            .filter(|monitor| monitor.width > 0 && monitor.height > 0)
            .find(|monitor| is_physical_titlebar_reachable(x, y, monitor))
    });
    let Some(monitor) = saved_monitor.or_else(|| {
        monitors
            .iter()
            .find(|monitor| monitor.width > 0 && monitor.height > 0)
    }) else {
        placement.position = None;
        return placement;
    };
    let scale = monitor.scale_factor.max(1.0);
    let phys_width =
        ((f64::from(placement.width) * scale).round().max(1.0) as u32).min(monitor.width);
    let phys_height =
        ((f64::from(placement.height) * scale).round().max(1.0) as u32).min(monitor.height);
    placement.width = (f64::from(phys_width) / scale).round().max(1.0) as u32;
    placement.height = (f64::from(phys_height) / scale).round().max(1.0) as u32;
    let free_width = i32::try_from(monitor.width - phys_width).unwrap_or(i32::MAX);
    let free_height = i32::try_from(monitor.height - phys_height).unwrap_or(i32::MAX);
    placement.position = Some(match (saved_monitor, placement.position) {
        (Some(_), Some((x, y))) => (
            x.clamp(monitor.x, monitor.x.saturating_add(free_width)),
            y.clamp(monitor.y, monitor.y.saturating_add(free_height)),
        ),
        _ => (
            monitor.x.saturating_add(free_width / 2),
            monitor.y.saturating_add(free_height / 2),
        ),
    });
    placement
}

/// Resolves window placement against either logical (macOS/Linux) or mixed-DPI physical (Windows) work areas.
pub(super) fn resolve_monitor_work_area_placement(
    saved: Option<WindowState>,
    areas: &MonitorWorkAreas,
) -> WindowPlacement {
    match areas {
        MonitorWorkAreas::Logical(monitors) => resolve_window_placement(saved, monitors),
        MonitorWorkAreas::Physical(monitors) => resolve_physical_window_placement(saved, monitors),
    }
}

/// Collects monitor work areas in the coordinate space used by the active OS.
pub(super) fn available_monitor_work_areas(app: &AppHandle) -> MonitorWorkAreas {
    if cfg!(windows) {
        MonitorWorkAreas::Physical(available_physical_monitor_rects(app))
    } else {
        MonitorWorkAreas::Logical(available_monitor_rects(app))
    }
}

/// Converts a Tauri `Monitor` into its physical work-area rectangle plus scale factor.
fn monitor_to_physical_rect(monitor: &tauri::Monitor) -> PhysicalMonitorRect {
    let area = monitor.work_area();
    PhysicalMonitorRect {
        x: area.position.x,
        y: area.position.y,
        width: area.size.width.max(1),
        height: area.size.height.max(1),
        scale_factor: monitor.scale_factor().max(1.0),
    }
}

/// Collects physical work areas for all monitors on Windows, placing the primary monitor first.
pub fn available_physical_monitor_rects(app: &AppHandle) -> Vec<PhysicalMonitorRect> {
    let primary = app
        .primary_monitor()
        .ok()
        .flatten()
        .map(|monitor| monitor_to_physical_rect(&monitor));
    let available: Vec<PhysicalMonitorRect> = app
        .available_monitors()
        .map(|monitors| monitors.iter().map(monitor_to_physical_rect).collect())
        .unwrap_or_default();
    order_monitor_rects_by(primary, available, |a, b| {
        a.x == b.x && a.y == b.y && a.width == b.width && a.height == b.height
    })
}

/// Converts a Tauri `Monitor` into its logical work-area rectangle.
fn monitor_to_rect(monitor: &tauri::Monitor) -> MonitorRect {
    let scale = monitor.scale_factor().max(1.0);
    let area = monitor.work_area();
    MonitorRect {
        x: (area.position.x as f64 / scale).round() as i32,
        y: (area.position.y as f64 / scale).round() as i32,
        width: (area.size.width as f64 / scale).round().max(1.0) as u32,
        height: (area.size.height as f64 / scale).round().max(1.0) as u32,
    }
}

/// Orders connected work areas so the primary monitor leads fallback centering without duplicates,
/// comparing monitor identity with `same_monitor` and pushing `primary` upfront in O(1).
fn order_monitor_rects_by<T>(
    primary: Option<T>,
    available: Vec<T>,
    same_monitor: impl Fn(&T, &T) -> bool,
) -> Vec<T> {
    let Some(primary) = primary else {
        return available;
    };
    let mut ordered = Vec::with_capacity(available.len() + 1);
    ordered.push(primary);
    let mut skipped_primary = false;
    for rect in available {
        if !skipped_primary && same_monitor(&rect, &ordered[0]) {
            skipped_primary = true;
            continue;
        }
        ordered.push(rect);
    }
    ordered
}

/// Orders connected logical work areas so the primary monitor leads fallback centering without duplicates.
pub(super) fn order_monitor_rects(
    primary: Option<MonitorRect>,
    available: Vec<MonitorRect>,
) -> Vec<MonitorRect> {
    order_monitor_rects_by(primary, available, |a, b| a == b)
}

/// Collects logical work areas for all monitors currently reported by the host windowing layer,
/// placing the primary monitor first so first launch and disconnected-display fallback center on it.
pub fn available_monitor_rects(app: &AppHandle) -> Vec<MonitorRect> {
    let primary = app
        .primary_monitor()
        .ok()
        .flatten()
        .map(|monitor| monitor_to_rect(&monitor));
    let available = app
        .available_monitors()
        .map(|monitors| monitors.iter().map(monitor_to_rect).collect())
        .unwrap_or_default();
    order_monitor_rects(primary, available)
}

/// Persists debounced window geometry on move/resize and routes close requests through the exit barrier.
pub fn attach_window_state_listener(window: &WebviewWindow) {
    let generation = Arc::new(AtomicU64::new(0));
    let handle = window.clone();
    window.on_window_event(move |event| match event {
        WindowEvent::CloseRequested { api, .. } => {
            generation.fetch_add(1, Ordering::AcqRel);
            persist_current_window_state(&handle);
            let app = handle.app_handle();
            if app.state::<ExitCoordinator>().is_ready_to_exit() {
                return;
            }
            api.prevent_close();
            let is_fullscreen = handle.is_fullscreen().unwrap_or(false);
            let close_to_tray = app.state::<Arc<SettingsStore>>().current().close_to_tray;
            let tray_available = app.state::<super::tray::TrayState>().is_available();
            match classify_window_close(
                cfg!(target_os = "macos"),
                is_fullscreen,
                close_to_tray,
                tray_available,
            ) {
                WindowCloseBehavior::LeaveFullScreen => {
                    let _ = handle.set_fullscreen(false);
                    // Track fullscreen-exit completion via ExitCoordinator instead of an untracked fixed sleep.
                    let coordinator = app.state::<ExitCoordinator>();
                    let shutdown = coordinator.shutdown_token();
                    let win = handle.clone();
                    coordinator.track_background_task(async move {
                        for _ in 0..24 {
                            if !win.is_fullscreen().unwrap_or(false) {
                                let _ = win.hide();
                                return;
                            }
                            tokio::select! {
                                _ = shutdown.cancelled() => return,
                                _ = tokio::time::sleep(Duration::from_millis(50)) => {}
                            }
                        }
                        if !win.is_fullscreen().unwrap_or(false) {
                            let _ = win.hide();
                        }
                    });
                }
                WindowCloseBehavior::HideWindow => {
                    let _ = handle.hide();
                }
                WindowCloseBehavior::RequestExit => {
                    request_exit(app);
                }
            }
        }
        WindowEvent::Moved(_) | WindowEvent::Resized(_) => {
            let next = generation.fetch_add(1, Ordering::AcqRel) + 1;
            let current_gen = Arc::clone(&generation);
            let win = handle.clone();
            let coordinator = handle.app_handle().state::<ExitCoordinator>();
            let shutdown = coordinator.shutdown_token();
            coordinator.track_background_task(async move {
                tokio::select! {
                    _ = shutdown.cancelled() => return,
                    _ = tokio::time::sleep(SAVE_DEBOUNCE) => {}
                }
                if current_gen.load(Ordering::Acquire) != next {
                    return;
                }
                if let Some(snapshot) = capture_window_state_snapshot(&win) {
                    let store = win
                        .app_handle()
                        .state::<Arc<SettingsStore>>()
                        .inner()
                        .clone();
                    let _ = tokio::task::spawn_blocking(move || {
                        persist_window_state_snapshot(&store, snapshot);
                    })
                    .await;
                }
            });
        }
        _ => {}
    });
}

/// Captures the live window bounds without blocking on disk I/O.
fn capture_window_state_snapshot(window: &WebviewWindow) -> Option<WindowState> {
    if window.is_minimized().unwrap_or(false) {
        return None;
    }
    let maximized = window.is_maximized().unwrap_or(false);
    let scale = window.scale_factor().unwrap_or(1.0).max(1.0);
    let size = window.inner_size().ok()?;
    let pos = window.outer_position().ok()?;
    let width = (size.width as f64 / scale).round() as u32;
    let height = (size.height as f64 / scale).round() as u32;
    if !maximized && (width == 0 || height == 0) {
        return None;
    }
    #[cfg(windows)]
    let (x, y) = (pos.x, pos.y);
    #[cfg(not(windows))]
    let (x, y) = (
        (pos.x as f64 / scale).round() as i32,
        (pos.y as f64 / scale).round() as i32,
    );
    Some(WindowState {
        width,
        height,
        x,
        y,
        maximized,
    })
}

/// Persists a captured window geometry snapshot into `SettingsStore`.
fn persist_window_state_snapshot(store: &SettingsStore, snapshot: WindowState) {
    let _ = store.update(|settings| {
        if snapshot.maximized {
            // Preserve the last non-maximized size and position so restoring returns cleanly.
            let previous = settings.window.unwrap_or(WindowState {
                width: DEFAULT_WIDTH,
                height: DEFAULT_HEIGHT,
                x: snapshot.x,
                y: snapshot.y,
                maximized: true,
            });
            settings.window = Some(WindowState {
                maximized: true,
                ..previous
            });
        } else {
            settings.window = Some(snapshot);
        }
    });
}

/// Snapshots the window's bounds and maximized state into `SettingsStore` synchronously during exit.
pub(crate) fn persist_current_window_state(window: &WebviewWindow) {
    if let Some(snapshot) = capture_window_state_snapshot(window) {
        let store = window.app_handle().state::<Arc<SettingsStore>>();
        persist_window_state_snapshot(&store, snapshot);
    }
}

/// Checks whether a scaled draggable strip near the top-left of the saved window sits on a physical monitor.
fn is_physical_titlebar_reachable(x: i32, y: i32, monitor: &PhysicalMonitorRect) -> bool {
    let scale = monitor.scale_factor.max(1.0);
    let probe_w = (f64::from(TITLEBAR_PROBE_WIDTH) * scale).round() as i64;
    let probe_h = (f64::from(TITLEBAR_PROBE_HEIGHT) * scale).round() as i64;
    let x = i64::from(x);
    let y = i64::from(y);
    let right = x + probe_w;
    let bottom = y + probe_h;
    let mon_x = i64::from(monitor.x);
    let mon_y = i64::from(monitor.y);
    let mon_right = mon_x + i64::from(monitor.width);
    let mon_bottom = mon_y + i64::from(monitor.height);
    x < mon_right && right > mon_x && y < mon_bottom && bottom > mon_y
}

/// Checks whether a draggable strip near the top-left of the saved window sits on any monitor.
fn is_titlebar_reachable(x: i32, y: i32, monitor: &MonitorRect) -> bool {
    let x = i64::from(x);
    let y = i64::from(y);
    let right = x + i64::from(TITLEBAR_PROBE_WIDTH);
    let bottom = y + i64::from(TITLEBAR_PROBE_HEIGHT);
    let mon_x = i64::from(monitor.x);
    let mon_y = i64::from(monitor.y);
    let mon_right = mon_x + i64::from(monitor.width);
    let mon_bottom = mon_y + i64::from(monitor.height);
    x < mon_right && right > mon_x && y < mon_bottom && bottom > mon_y
}
