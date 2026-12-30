//! Async Tauri IPC commands controlling right-pane native child WebView previews,
//! isolated workspace `.html`/`.htm` loopback hosting, and cross-origin DOM element picking.

use std::path::Path;

use pamu_agent_runtime::{
    CommandFailureCode, ExecutionRoot,
    diagnostics::stage,
    host_contracts::{BrowserMoreMenuItem, BrowserViewportBounds, MAX_BROWSER_LOCAL_ASSET_BYTES},
};
use tauri::State;
use uuid::Uuid;

use crate::{
    commands::{HostCommandError, HostResult, MainWindow},
    host::DesktopHost,
    lifecycle::window::is_window_minimized_or_hidden,
};

/// Maps a browser-preview validation or runtime error string to a structured host failure.
fn browser_err(code: CommandFailureCode, message: &'static str) -> HostCommandError {
    HostCommandError::host(code, stage::WINDOW, message)
}

/// Navigates or creates the child WebView for `tab_id` and returns the normalized URL.
#[tauri::command]
pub async fn shell_browser_navigate(
    main: MainWindow,
    host: State<'_, DesktopHost>,
    tab_id: String,
    url: String,
    bounds: BrowserViewportBounds,
) -> HostResult<String> {
    let window_hidden = is_window_minimized_or_hidden(main.window());
    host.browser_preview
        .navigate(
            main.window().clone(),
            main.app_handle().clone(),
            tab_id,
            url,
            bounds,
            window_hidden,
        )
        .await
        .map_err(|msg| browser_err(CommandFailureCode::InvalidExternalUrl, msg))
}

/// Synchronizes physical-pixel position, size, and visibility for a right-pane child WebView.
#[tauri::command]
pub async fn shell_browser_sync_bounds(
    main: MainWindow,
    host: State<'_, DesktopHost>,
    tab_id: String,
    bounds: BrowserViewportBounds,
) -> HostResult<()> {
    let scale_factor = main.window().scale_factor().unwrap_or(1.0);
    let window_hidden = is_window_minimized_or_hidden(main.window());
    host.browser_preview
        .sync_bounds(&tab_id, bounds, scale_factor, window_hidden)
        .await
        .map_err(|msg| browser_err(CommandFailureCode::HostCommandFailed, msg))
}

/// Reloads the current page inside the browser preview child WebView for `tab_id`.
#[tauri::command]
pub async fn shell_browser_reload(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    tab_id: String,
) -> HostResult<()> {
    host.browser_preview
        .reload(&tab_id)
        .map_err(|msg| browser_err(CommandFailureCode::HostCommandFailed, msg))
}

/// Navigates back one history entry inside the browser preview child WebView for `tab_id`.
#[tauri::command]
pub async fn shell_browser_go_back(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    tab_id: String,
) -> HostResult<()> {
    host.browser_preview
        .go_back(&tab_id)
        .map_err(|msg| browser_err(CommandFailureCode::HostCommandFailed, msg))
}

/// Navigates forward one history entry inside the browser preview child WebView for `tab_id`.
#[tauri::command]
pub async fn shell_browser_go_forward(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    tab_id: String,
) -> HostResult<()> {
    host.browser_preview
        .go_forward(&tab_id)
        .map_err(|msg| browser_err(CommandFailureCode::HostCommandFailed, msg))
}

/// Starts the cross-origin DOM element picker overlay inside `tab_id`.
#[tauri::command]
pub async fn shell_browser_start_element_picker(
    main: MainWindow,
    host: State<'_, DesktopHost>,
    tab_id: String,
) -> HostResult<()> {
    host.browser_preview
        .start_element_picker(main.app_handle().clone(), tab_id)
        .map_err(|msg| browser_err(CommandFailureCode::HostCommandFailed, msg))
}

/// Cancels any active DOM element picker overlay inside `tab_id`.
#[tauri::command]
pub async fn shell_browser_cancel_element_picker(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    tab_id: String,
) -> HostResult<()> {
    host.browser_preview
        .cancel_element_picker(&tab_id)
        .map_err(|msg| browser_err(CommandFailureCode::HostCommandFailed, msg))
}

/// Closes and disposes the native child WebView associated with `tab_id`.
#[tauri::command]
pub async fn shell_browser_close(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    tab_id: String,
) -> HostResult<()> {
    host.browser_preview
        .close_tab(&tab_id)
        .map_err(|msg| browser_err(CommandFailureCode::HostCommandFailed, msg))
}

/// Displays an OS-native popup menu for the right-pane browser toolbar without hiding the child WebView.
#[tauri::command]
pub async fn shell_browser_popup_more_menu(
    main: MainWindow,
    host: State<'_, DesktopHost>,
    tab_id: String,
    x: f64,
    y: f64,
    items: Vec<BrowserMoreMenuItem>,
) -> HostResult<()> {
    host.browser_preview
        .popup_more_menu(
            main.window().clone(),
            main.app_handle().clone(),
            tab_id,
            x,
            y,
            items,
        )
        .await
        .map_err(|msg| browser_err(CommandFailureCode::HostCommandFailed, msg))
}

/// Registers a workspace `.html`/`.htm` entry on the loopback preview server and returns its URL.
#[tauri::command]
pub async fn shell_browser_prepare_workspace_file(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    workspace_id: Uuid,
    relative_path: String,
    worktree_path: Option<String>,
) -> HostResult<String> {
    let ext = Path::new(&relative_path)
        .extension()
        .and_then(|e| e.to_str())
        .map(str::to_ascii_lowercase);
    if !matches!(ext.as_deref(), Some("html" | "htm")) {
        return Err(browser_err(
            CommandFailureCode::InvalidPath,
            "Only HTML files can be previewed in the built-in browser",
        ));
    }
    let services = host.require_services()?;
    let canonical_root = services
        .workspace_files
        .resolve_entry_path(
            ExecutionRoot::new(workspace_id, worktree_path.clone()),
            String::new(),
        )
        .await
        .map_err(HostCommandError::from)?;
    let canonical_file = services
        .workspace_files
        .resolve_entry_path(
            ExecutionRoot::new(workspace_id, worktree_path),
            relative_path,
        )
        .await
        .map_err(HostCommandError::from)?;
    let metadata = tokio::fs::metadata(&canonical_file).await.map_err(|_| {
        browser_err(
            CommandFailureCode::WorkspaceEntryNotFound,
            "HTML preview target file could not be read",
        )
    })?;
    if !metadata.is_file() {
        return Err(browser_err(
            CommandFailureCode::WorkspacePathNotFile,
            "HTML preview target must be a file",
        ));
    }
    if metadata.len() > MAX_BROWSER_LOCAL_ASSET_BYTES {
        return Err(browser_err(
            CommandFailureCode::InvalidPath,
            "HTML preview file exceeds the 32 MiB limit",
        ));
    }
    let rel_inside_root = canonical_file
        .strip_prefix(&canonical_root)
        .map_err(|_| {
            browser_err(
                CommandFailureCode::InvalidPath,
                "HTML preview target escapes the workspace root",
            )
        })?
        .to_path_buf();
    host.browser_preview
        .prepare_workspace_file(canonical_root, &rel_inside_root)
        .await
        .map_err(|msg| browser_err(CommandFailureCode::HostCommandFailed, msg))
}
