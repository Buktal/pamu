//! Primary WebView window construction, pre-paint appearance injection, navigation allowlist,
//! debounced window geometry persistence, and close-to-tray / exit routing.

use std::{sync::Arc, time::Duration};

use tauri::{
    AppHandle, Manager, Theme, WebviewWindow, WebviewWindowBuilder, WindowEvent, window::Color,
};
use tokio::sync::Notify;

use crate::{
    host::DesktopHost,
    host_store::settings::{DesktopSettings, SettingsStore, ThemePreference, WindowState},
    lifecycle::exit::{WindowCloseBehavior, classify_window_close, request_exit},
};

use super::placement::{DEFAULT_HEIGHT, DEFAULT_WIDTH, MIN_HEIGHT, MIN_WIDTH, WindowPlacement};

/// Label identifying the desktop host's primary WebView window.
pub(crate) const MAIN_WINDOW: &str = "main";

const SAVE_DEBOUNCE: Duration = Duration::from_millis(300);
// Matches --sidebar tokens in apps/desktop/ui/App.css (#ececee light / #2b2b2b dark) for zero-flash window creation.
const LIGHT_SHELL_BG: Color = Color(236, 236, 238, 255);
const DARK_SHELL_BG: Color = Color(43, 43, 43, 255);
// Overrides Tauri's default Windows window icon, which decodes entry 0 (16x16) of icon.ico and blurs on HiDPI taskbars.
#[cfg(not(target_os = "macos"))]
const WINDOW_ICON: tauri::image::Image<'_> = tauri::include_image!("icons/128x128.png");

/// Applies platform titlebar chrome, pre-paint theme injection, navigation guard, and validated bounds before show.
pub(in crate::lifecycle) fn build_main_window(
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
        .on_page_load(|window, payload| {
            let finished = matches!(payload.event(), tauri::webview::PageLoadEvent::Finished);
            if let Some(host) = window.app_handle().try_state::<DesktopHost>() {
                host.startup.set_page_load_finished(finished);
            }
        })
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
        let _ = attach_windows_session_end_hook(
            window.hwnd().ok().map(|hwnd| hwnd.0 as isize),
            move |hwnd| {
                pamu_platform::host::attach_window_session_end(hwnd, move || {
                    crate::lifecycle::exit::settle_system_session_end(&host);
                })
            },
        );
    }
    Some(window)
}

/// Attaches the Windows session-end window subclass, degrading to a non-blocking diagnostic
/// warning instead of aborting main-window startup when `hwnd` or `SetWindowSubclass` fails.
pub fn attach_windows_session_end_hook<F>(hwnd: Option<isize>, attach: F) -> bool
where
    F: FnOnce(isize) -> std::io::Result<()>,
{
    let Some(handle) = hwnd else {
        log::warn!(
            target: pamu_agent_runtime::diagnostics::LOG_TARGET,
            stage = pamu_agent_runtime::diagnostics::stage::WINDOW;
            "无法获取主窗口句柄，已跳过 Windows 会话结束子类化挂接"
        );
        return false;
    };
    if let Err(error) = attach(handle) {
        let os_error = error.raw_os_error().unwrap_or(0);
        log::warn!(
            target: pamu_agent_runtime::diagnostics::LOG_TARGET,
            stage = pamu_agent_runtime::diagnostics::stage::WINDOW,
            os_error = os_error;
            "Windows 窗口子类化注册失败，已降级启动"
        );
        return false;
    }
    true
}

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
        "(function(){{var m='{mode}';function a(){{var r=document.documentElement;if(!r)return false;var d=m==='dark'||(m==='system'&&window.matchMedia('(prefers-color-scheme: dark)').matches);r.classList.toggle('dark',d);r.style.colorScheme=d?'dark':'light';r.style.setProperty('--ui-font-size','{ui_font_size}px');r.style.setProperty('--code-font-size','{code_font_size}px');r.style.setProperty('--code-line-height','{code_lh}px');r.style.setProperty('--terminal-font-size','{code_font_size}px');r.style.setProperty('--terminal-line-height','{code_lh}px');return true;}}if(!a()){{document.addEventListener('DOMContentLoaded',a,{{once:true}});}}}})();"
    )
}

/// Returns whether the primary window is currently minimized, hidden, or collapsed to zero size.
pub(crate) fn is_window_minimized_or_hidden(window: &tauri::Window) -> bool {
    if window.is_minimized().unwrap_or(false) || !window.is_visible().unwrap_or(true) {
        return true;
    }
    window
        .inner_size()
        .is_ok_and(|size| size.width == 0 || size.height == 0)
}

/// Synchronizes child browser preview WebViews with the primary window's minimized/hidden state.
fn sync_browser_preview_window_visibility(window: &WebviewWindow, host: &DesktopHost) {
    let hidden = is_window_minimized_or_hidden(&window.as_ref().window());
    let scale_factor = window.scale_factor().unwrap_or(1.0);
    host.browser_preview
        .sync_window_visibility(hidden, scale_factor);
}

/// Persists debounced window geometry on move/resize via a single resettable timer task and
/// routes close requests through the unified exit barrier.
pub fn attach_window_state_listener(window: &WebviewWindow) {
    let debounce_notify = Arc::new(Notify::new());
    spawn_window_geometry_saver(window, Arc::clone(&debounce_notify));

    let handle = window.clone();
    window.on_window_event(move |event| match event {
        WindowEvent::CloseRequested { api, .. } => {
            handle_window_close_requested(&handle, api);
        }
        WindowEvent::Focused(focused) => {
            if let Some(host) = handle.app_handle().try_state::<DesktopHost>() {
                if *focused {
                    host.startup.set_pending_fullscreen_hide(false);
                    let uses_system_proxy = host.services().is_none_or(|services| {
                        services.settings.current().outbound_proxy.mode
                            == pamu_agent_runtime::host_contracts::OutboundProxyMode::System
                    });
                    if uses_system_proxy {
                        host.exit.track_background_task(async {
                            let _ = tokio::task::spawn_blocking(
                                pamu_platform::http::refresh_system_proxy_cache,
                            )
                            .await;
                        });
                    }
                }
                sync_browser_preview_window_visibility(&handle, &host);
            }
        }
        WindowEvent::Moved(_) | WindowEvent::Resized(_) => {
            if let Some(host) = handle.app_handle().try_state::<DesktopHost>() {
                if host.startup.has_pending_fullscreen_hide()
                    && !handle.is_fullscreen().unwrap_or(false)
                    && host.startup.take_pending_fullscreen_hide()
                {
                    let _ = handle.hide();
                }
                sync_browser_preview_window_visibility(&handle, &host);
            }
            debounce_notify.notify_one();
        }
        _ => {}
    });
}

/// Runs a single resettable debounce loop persisting window geometry after move/resize bursts.
fn spawn_window_geometry_saver(window: &WebviewWindow, worker_notify: Arc<Notify>) {
    let worker_win = window.clone();
    let host = window.app_handle().state::<DesktopHost>();
    let shutdown = host.exit.shutdown_token();
    host.exit.track_background_task(async move {
        loop {
            tokio::select! {
                _ = shutdown.cancelled() => return,
                _ = worker_notify.notified() => {}
            }
            // Coalesce rapid pixel-by-pixel move/resize bursts on a single resettable timer.
            let deadline = tokio::time::sleep(SAVE_DEBOUNCE);
            tokio::pin!(deadline);
            loop {
                tokio::select! {
                    _ = shutdown.cancelled() => return,
                    _ = worker_notify.notified() => {
                        deadline.as_mut().reset(tokio::time::Instant::now() + SAVE_DEBOUNCE);
                    }
                    _ = &mut deadline => break,
                }
            }
            let store = worker_win
                .app_handle()
                .state::<DesktopHost>()
                .services()
                .map(|services| services.settings.clone());
            if let (Some(snapshot), Some(store)) = (
                capture_window_state_snapshot(&worker_win.as_ref().window()),
                store,
            ) {
                let _async_guard = store.async_mutation_lock().lock_owned().await;
                let _ = tokio::task::spawn_blocking(move || {
                    persist_window_state_snapshot(&store, snapshot);
                })
                .await;
            }
        }
    });
}

/// Routes native window close requests to fullscreen exit, tray hide, or the exit barrier.
fn handle_window_close_requested(handle: &WebviewWindow, api: &tauri::CloseRequestApi) {
    let app = handle.app_handle();
    let host = app.state::<DesktopHost>();
    if host.exit.is_ready_to_exit() {
        return;
    }
    if !host.exit.is_shutting_down() {
        enqueue_window_state_save(handle);
    }
    api.prevent_close();
    let is_fullscreen = handle.is_fullscreen().unwrap_or(false);
    let close_to_tray = host
        .services()
        .is_some_and(|services| services.settings.current().close_to_tray);
    let tray_available = if close_to_tray && !host.tray.is_available() {
        crate::lifecycle::tray::ensure_system_tray(app)
    } else {
        host.tray.is_available()
    };
    match classify_window_close(
        cfg!(target_os = "macos"),
        is_fullscreen,
        close_to_tray,
        tray_available,
    ) {
        WindowCloseBehavior::LeaveFullScreen => {
            host.startup.set_pending_fullscreen_hide(true);
            let _ = handle.set_fullscreen(false);
            let shutdown = host.exit.shutdown_token();
            let win = handle.clone();
            host.exit.track_background_task(async move {
                tokio::select! {
                    _ = shutdown.cancelled() => return,
                    _ = tokio::time::sleep(Duration::from_secs(2)) => {}
                }
                if win
                    .app_handle()
                    .state::<DesktopHost>()
                    .startup
                    .take_pending_fullscreen_hide()
                    && !win.is_fullscreen().unwrap_or(false)
                {
                    let _ = win.hide();
                    let host = win.app_handle().state::<DesktopHost>();
                    sync_browser_preview_window_visibility(&win, &host);
                }
            });
        }
        WindowCloseBehavior::HideWindow => {
            let _ = handle.hide();
            sync_browser_preview_window_visibility(handle, &host);
        }
        WindowCloseBehavior::RequestExit => {
            request_exit(app);
        }
    }
}

/// Captures window geometry on the main thread and offloads disk persistence to a tracked blocking task.
fn enqueue_window_state_save(window: &WebviewWindow) {
    let host = window.app_handle().state::<DesktopHost>();
    if let (Some(snapshot), Some(store)) = (
        capture_window_state_snapshot(&window.as_ref().window()),
        host.services().map(|services| services.settings.clone()),
    ) {
        host.exit.track_background_task(async move {
            let _async_guard = store.async_mutation_lock().lock_owned().await;
            let _ = tokio::task::spawn_blocking(move || {
                persist_window_state_snapshot(&store, snapshot);
            })
            .await;
        });
    }
}

/// Captures the live window bounds without blocking on disk I/O.
fn capture_window_state_snapshot(window: &tauri::Window) -> Option<WindowState> {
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
pub(crate) fn persist_current_window_state(window: &tauri::Window) {
    if let Some(snapshot) = capture_window_state_snapshot(window)
        && let Some(services) = window.app_handle().state::<DesktopHost>().services()
    {
        persist_window_state_snapshot(&services.settings, snapshot);
    }
}
