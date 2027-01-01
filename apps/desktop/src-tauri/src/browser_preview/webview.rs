//! Native child WebView construction, state installation, and disposal helpers for browser preview tabs.

use std::sync::{Arc, Mutex};

use pamu_agent_runtime::host_contracts::{
    BrowserPreviewEventPayload, BrowserViewportBounds, MAX_OPEN_BROWSER_TABS,
};
use tauri::{
    AppHandle, LogicalPosition, LogicalSize, PhysicalPosition, PhysicalSize, Url, Webview, Window,
    webview::{NewWindowResponse, PageLoadEvent, WebviewBuilder},
};

use super::{
    BrowserPreviewState, BrowserTabEntry,
    bounds::{AppliedWebviewState, PhysicalBoundsRect},
    guards::{InFlightLabelGuard, pop_excess_lru_tabs_to},
    history::BrowserHistoryStack,
    picker_poll::emit_browser_event,
    url_policy::is_allowed_child_navigation,
};

/// Commits a newly created child WebView if its reservation is still current, or closes it.
pub(super) fn install_created_webview(
    state: &Arc<Mutex<BrowserPreviewState>>,
    tab_id: &str,
    create_gen: u64,
    created_tab: (Webview, Arc<Mutex<BrowserHistoryStack>>),
    applied_state: AppliedWebviewState,
    viewport: (BrowserViewportBounds, f64),
    mut label_guard: InFlightLabelGuard,
) -> Result<(), &'static str> {
    let (created, history) = created_tab;
    let (bounds, scale_factor) = viewport;
    let outcome = {
        let mut guard = state.lock().expect("browser preview lock poisoned");
        if guard.shutting_down || guard.creating.get(tab_id) != Some(&create_gen) {
            Err(created)
        } else {
            guard.in_flight_labels.remove(&label_guard.label);
            label_guard.armed = false;
            guard.creating.remove(tab_id);
            let pending = guard.pending_creation_bounds.remove(tab_id);
            guard.seq += 1;
            let seq = guard.seq;
            let (last_bounds, last_scale_factor, bounds_version) = match pending {
                Some((latest_bounds, latest_scale)) => (latest_bounds, latest_scale, 1),
                None => (bounds, scale_factor, 0),
            };
            let replaced = guard.tabs.insert(
                tab_id.to_string(),
                BrowserTabEntry {
                    webview: created,
                    history,
                    last_used_seq: seq,
                    last_bounds,
                    last_scale_factor,
                    bounds_version,
                    applied_state,
                    force_reapply: false,
                    applying_bounds: false,
                    picker_gen: 0,
                    picker_poll_abort: None,
                },
            );
            let mut evicted = Vec::new();
            if let Some(old) = replaced {
                evicted.push(old);
            }
            evicted.extend(pop_excess_lru_tabs_to(
                &mut guard,
                tab_id,
                MAX_OPEN_BROWSER_TABS,
            ));
            Ok(evicted)
        }
    };
    match outcome {
        Ok(evicted) => {
            for old in evicted {
                dispose_tab_entry(old);
            }
        }
        Err(stale_webview) => {
            let _ = stale_webview.close();
            drop(label_guard);
            return Err("Browser preview tab closed during creation");
        }
    }
    Ok(())
}

/// Aborts any active picker task and closes a removed child WebView.
pub(super) fn dispose_tab_entry(entry: BrowserTabEntry) {
    if let Some(abort) = entry.picker_poll_abort {
        abort.abort();
    }
    let _ = entry.webview.close();
}

/// Builds and attaches an unprivileged child WebView to `window` with navigation & popup guards.
pub(super) fn create_child_webview(
    window: &Window,
    app_handle: &AppHandle,
    tab_id: &str,
    label: &str,
    parsed_url: Url,
    initial_phys: Option<PhysicalBoundsRect>,
    history: Arc<Mutex<BrowserHistoryStack>>,
) -> Result<(Webview, AppliedWebviewState), &'static str> {
    let title_app = app_handle.clone();
    let title_tab_id = tab_id.to_string();
    let load_app = app_handle.clone();
    let load_tab_id = tab_id.to_string();
    let load_history = history;

    let builder = WebviewBuilder::new(label, tauri::WebviewUrl::External(parsed_url))
        .focused(false)
        .on_navigation(is_allowed_child_navigation)
        .on_new_window(|_, _| NewWindowResponse::Deny)
        .on_document_title_changed(move |_, title| {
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
            let flags = load_history
                .lock()
                .expect("browser history lock poisoned")
                .record_page_load(is_loading, url.clone());
            emit_browser_event(
                &load_app,
                BrowserPreviewEventPayload::Navigated {
                    tab_id: load_tab_id.clone(),
                    url,
                    is_loading,
                    can_go_back: flags.can_go_back,
                    can_go_forward: flags.can_go_forward,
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
