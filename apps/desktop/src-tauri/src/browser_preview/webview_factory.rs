//! Child WebView construction for right-pane browser previews with navigation allowlists,
//! validated `on_new_window` routing, title/page-load push events, and console-error capture.

use std::sync::{Arc, Mutex};

use pamu_agent_runtime::host_contracts::BrowserPreviewEventPayload;
use tauri::{
    AppHandle, LogicalPosition, LogicalSize, PhysicalPosition, PhysicalSize, Url, Webview, Window,
    webview::{NewWindowResponse, PageLoadEvent, WebviewBuilder},
};

use super::{
    BrowserPreviewState,
    bounds::{AppliedWebviewState, PhysicalBoundsRect},
    perception,
    picker_poll::emit_browser_event,
    url_policy::{is_allowed_child_navigation, validate_new_window_url},
};

/// Builds and attaches an unprivileged child WebView to `window` with navigation, validated
/// new-window routing, and lightweight console-error capture guards.
pub(super) fn create_child_webview(
    window: &Window,
    app_handle: &AppHandle,
    state: &Arc<Mutex<BrowserPreviewState>>,
    tab_id: &str,
    label: &str,
    parsed_url: Url,
    initial_phys: Option<PhysicalBoundsRect>,
) -> Result<(Webview, AppliedWebviewState), &'static str> {
    let new_window_app = app_handle.clone();
    let new_window_tab_id = tab_id.to_string();
    let title_app = app_handle.clone();
    let title_state = Arc::clone(state);
    let title_tab_id = tab_id.to_string();
    let load_app = app_handle.clone();
    let load_state = Arc::clone(state);
    let load_tab_id = tab_id.to_string();

    let builder = WebviewBuilder::new(label, tauri::WebviewUrl::External(parsed_url))
        .focused(false)
        .initialization_script(perception::INSTALL_CONSOLE_ERROR_CAPTURE_SCRIPT)
        .on_navigation(is_allowed_child_navigation)
        .on_new_window(move |url, _features| {
            if let Some(safe_url) = validate_new_window_url(&url) {
                emit_browser_event(
                    &new_window_app,
                    BrowserPreviewEventPayload::NewWindowRequested {
                        tab_id: new_window_tab_id.clone(),
                        url: safe_url,
                    },
                );
            }
            NewWindowResponse::Deny
        })
        .on_document_title_changed(move |_, title| {
            if let Some(entry) = title_state
                .lock()
                .expect("browser preview lock poisoned")
                .tabs
                .get_mut(&title_tab_id)
            {
                entry.last_title = Some(title.clone());
            }
            emit_browser_event(
                &title_app,
                BrowserPreviewEventPayload::TitleChanged {
                    tab_id: title_tab_id.clone(),
                    title,
                },
            );
        })
        .on_page_load(move |_, payload| {
            let is_loading = matches!(payload.event(), PageLoadEvent::Started);
            let url = payload.url().to_string();
            if let Some(entry) = load_state
                .lock()
                .expect("browser preview lock poisoned")
                .tabs
                .get_mut(&load_tab_id)
            {
                entry.last_url = url.clone();
            }
            emit_browser_event(
                &load_app,
                BrowserPreviewEventPayload::Navigated {
                    tab_id: load_tab_id.clone(),
                    url,
                    is_loading,
                },
            );
        });

    let webview = match initial_phys {
        Some(rect) => window.add_child(
            builder,
            PhysicalPosition::new(rect.x, rect.y),
            PhysicalSize::new(rect.width, rect.height),
        ),
        None => window.add_child(
            builder,
            LogicalPosition::new(0.0, 0.0),
            LogicalSize::new(1.0, 1.0),
        ),
    }
    .map_err(|_| "Failed to create native browser preview WebView")?;
    let applied_state = match initial_phys {
        Some(rect) => {
            let _ = webview.show();
            AppliedWebviewState {
                rect: Some(rect),
                visible: true,
            }
        }
        None => {
            let _ = webview.hide();
            AppliedWebviewState {
                rect: None,
                visible: false,
            }
        }
    };
    Ok((webview, applied_state))
}
