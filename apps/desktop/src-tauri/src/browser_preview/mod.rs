//! Manages right-pane native child WebViews (bounded at `MAX_OPEN_BROWSER_TABS` LRU slots),
//! read-only loopback HTML previews, and cancellable cross-origin DOM element-picker polling.

mod local_server;
mod picker_script;
mod url_policy;

#[cfg(test)]
mod tests;

use std::{
    collections::{HashMap, HashSet},
    path::Path,
    sync::{Arc, Mutex},
    time::Duration,
};

use pamu_agent_runtime::host_contracts::{
    BrowserPreviewEventPayload, BrowserViewportBounds, MAX_OPEN_BROWSER_TABS,
};
use tauri::{
    AppHandle, LogicalPosition, LogicalSize, Rect, Url, Webview, Window,
    webview::{NewWindowResponse, PageLoadEvent, WebviewBuilder},
};
use tauri_specta::Event;
use tokio::{sync::oneshot, task::AbortHandle};

use self::{
    local_server::LocalPreviewServer,
    picker_script::{
        CANCEL_ELEMENT_PICKER_SCRIPT, INSTALL_ELEMENT_PICKER_SCRIPT, POLL_ELEMENT_PICKER_SCRIPT,
        PickerPollStatus, parse_picker_poll_output,
    },
    url_policy::{
        is_allowed_child_navigation, tab_id_to_webview_label, validate_browser_preview_url,
    },
};
use crate::{ipc::events::BrowserPreviewPushEvent, lifecycle::MAIN_WINDOW};

const PICKER_POLL_INTERVAL: Duration = Duration::from_millis(75);
const PICKER_MAX_POLL_TICKS: usize = 4_000;
const MIN_VISIBLE_DIMENSION: f64 = 2.0;

struct BrowserTabEntry {
    webview: Webview,
    last_used_seq: u64,
    last_bounds: BrowserViewportBounds,
    picker_gen: u64,
    picker_poll_abort: Option<AbortHandle>,
}

#[derive(Default)]
struct BrowserPreviewState {
    seq: u64,
    picker_seq: u64,
    creating: HashSet<String>,
    tabs: HashMap<String, BrowserTabEntry>,
}

/// Host-owned coordinator for unprivileged child WebViews rendered in the right side pane.
#[derive(Clone, Default)]
pub struct BrowserPreviewManager {
    state: Arc<Mutex<BrowserPreviewState>>,
    local_server: LocalPreviewServer,
}

impl BrowserPreviewManager {
    /// Registers a validated workspace HTML file on the loopback preview server and returns its URL.
    pub(crate) async fn prepare_workspace_file(
        &self,
        canonical_root: std::path::PathBuf,
        relative_path: &Path,
    ) -> Result<String, &'static str> {
        self.local_server
            .register_workspace_file(canonical_root, relative_path)
            .await
    }

    /// Creates or navigates the child WebView for `tab_id` (enforcing `MAX_OPEN_BROWSER_TABS` LRU).
    pub(crate) async fn navigate(
        &self,
        window: Window,
        app_handle: AppHandle,
        tab_id: String,
        raw_url: String,
        bounds: BrowserViewportBounds,
    ) -> Result<String, &'static str> {
        let label = tab_id_to_webview_label(&tab_id)?;
        let parsed_url = validate_browser_preview_url(&raw_url)?;
        let normalized = parsed_url.to_string();

        if let Some(existing) = self.existing_webview_and_abort_picker(&tab_id, Some(&bounds)) {
            existing
                .navigate(parsed_url)
                .map_err(|_| "Failed to navigate browser preview")?;
            self.reapply_latest_bounds(&tab_id, &existing);
            return Ok(normalized);
        }

        let evicted = self.reserve_creation_slot(&tab_id);
        for victim in evicted {
            dispose_tab_entry(victim);
        }

        let tab_id_for_create = tab_id.clone();
        let initial_bounds = bounds.clone();
        let created_res = tokio::task::spawn_blocking(move || {
            create_child_webview(
                &window,
                &app_handle,
                &tab_id_for_create,
                &label,
                parsed_url,
                &initial_bounds,
            )
        })
        .await
        .map_err(|_| "Browser preview creation task failed")?;

        let created = match created_res {
            Ok(wv) => wv,
            Err(err) => {
                self.state
                    .lock()
                    .expect("browser preview lock poisoned")
                    .creating
                    .remove(&tab_id);
                return Err(err);
            }
        };

        let replaced = {
            let mut guard = self.state.lock().expect("browser preview lock poisoned");
            guard.creating.remove(&tab_id);
            guard.seq += 1;
            let seq = guard.seq;
            guard.tabs.insert(
                tab_id.clone(),
                BrowserTabEntry {
                    webview: created.clone(),
                    last_used_seq: seq,
                    last_bounds: bounds,
                    picker_gen: 0,
                    picker_poll_abort: None,
                },
            )
        };
        if let Some(old) = replaced {
            dispose_tab_entry(old);
        }
        self.reapply_latest_bounds(&tab_id, &created);
        Ok(normalized)
    }

    /// Updates a child WebView's position, size, and visibility without scrambling LRU on hide.
    pub(crate) fn sync_bounds(
        &self,
        tab_id: &str,
        bounds: &BrowserViewportBounds,
    ) -> Result<(), &'static str> {
        let _ = tab_id_to_webview_label(tab_id)?;
        let mut guard = self.state.lock().expect("browser preview lock poisoned");
        if !guard.tabs.contains_key(tab_id) {
            return Ok(());
        }
        if bounds.visible {
            guard.seq += 1;
        }
        let next_seq = guard.seq;
        if let Some(entry) = guard.tabs.get_mut(tab_id) {
            if bounds.visible {
                entry.last_used_seq = next_seq;
            }
            entry.last_bounds = bounds.clone();
            apply_webview_bounds(&entry.webview, bounds);
        }
        Ok(())
    }

    /// Reloads the active page for `tab_id` after aborting any running element picker.
    pub(crate) fn reload(&self, tab_id: &str) -> Result<(), &'static str> {
        let Some(webview) = self.existing_webview_and_abort_picker(tab_id, None) else {
            return Ok(());
        };
        webview
            .reload()
            .map_err(|_| "Failed to reload browser preview")
    }

    /// Navigates back one history entry inside `tab_id`.
    pub(crate) fn go_back(&self, tab_id: &str) -> Result<(), &'static str> {
        let Some(webview) = self.existing_webview_and_abort_picker(tab_id, None) else {
            return Ok(());
        };
        webview
            .eval("window.history.back();")
            .map_err(|_| "Failed to navigate back in browser preview")
    }

    /// Navigates forward one history entry inside `tab_id`.
    pub(crate) fn go_forward(&self, tab_id: &str) -> Result<(), &'static str> {
        let Some(webview) = self.existing_webview_and_abort_picker(tab_id, None) else {
            return Ok(());
        };
        webview
            .eval("window.history.forward();")
            .map_err(|_| "Failed to navigate forward in browser preview")
    }

    /// Installs the cross-origin element picker overlay and starts generation-guarded polling.
    pub(crate) fn start_element_picker(
        &self,
        app_handle: AppHandle,
        tab_id: String,
    ) -> Result<(), &'static str> {
        let Some(webview) = self.existing_webview_and_abort_picker(&tab_id, None) else {
            return Err("Browser preview tab is not loaded");
        };
        webview
            .eval(INSTALL_ELEMENT_PICKER_SCRIPT)
            .map_err(|_| "Failed to start DOM element picker")?;

        let picker_gen = {
            let mut guard = self.state.lock().expect("browser preview lock poisoned");
            guard.picker_seq += 1;
            let next_gen = guard.picker_seq;
            if let Some(entry) = guard.tabs.get_mut(&tab_id) {
                entry.picker_gen = next_gen;
                next_gen
            } else {
                return Err("Browser preview tab closed before picker started");
            }
        };

        let state = Arc::clone(&self.state);
        let poll_tab_id = tab_id.clone();
        let poll_webview = webview.clone();
        let handle = tokio::spawn(async move {
            poll_element_picker(state, app_handle, poll_tab_id, poll_webview, picker_gen).await;
        });
        let mut guard = self.state.lock().expect("browser preview lock poisoned");
        if let Some(entry) = guard.tabs.get_mut(&tab_id)
            && entry.picker_gen == picker_gen
        {
            entry.picker_poll_abort = Some(handle.abort_handle());
        } else {
            handle.abort();
        }
        Ok(())
    }

    /// Cancels an active element picker poll and removes its overlay from `tab_id`.
    pub(crate) fn cancel_element_picker(&self, tab_id: &str) -> Result<(), &'static str> {
        if let Some(webview) = self.existing_webview_and_abort_picker(tab_id, None) {
            let _ = webview.eval(CANCEL_ELEMENT_PICKER_SCRIPT);
        }
        Ok(())
    }

    /// Closes the child WebView and aborts any picker poll belonging to `tab_id`.
    pub(crate) fn close_tab(&self, tab_id: &str) -> Result<(), &'static str> {
        let _ = tab_id_to_webview_label(tab_id)?;
        let removed = self
            .state
            .lock()
            .expect("browser preview lock poisoned")
            .tabs
            .remove(tab_id);
        if let Some(entry) = removed {
            dispose_tab_entry(entry);
        }
        Ok(())
    }

    /// Aborts active picker polls, shuts down the loopback server, and optionally closes WebViews.
    pub(crate) fn shutdown(&self, close_child_webviews: bool) {
        let entries: Vec<BrowserTabEntry> = {
            let mut guard = self.state.lock().expect("browser preview lock poisoned");
            guard.creating.clear();
            guard.tabs.drain().map(|(_, entry)| entry).collect()
        };
        for entry in entries {
            if let Some(abort) = entry.picker_poll_abort {
                abort.abort();
            }
            if close_child_webviews {
                let _ = entry.webview.close();
            }
        }
        self.local_server.shutdown();
    }

    /// Returns the existing child WebView for `tab_id`, updating LRU order and aborting its picker.
    fn existing_webview_and_abort_picker(
        &self,
        tab_id: &str,
        next_bounds: Option<&BrowserViewportBounds>,
    ) -> Option<Webview> {
        let mut guard = self.state.lock().expect("browser preview lock poisoned");
        if !guard.tabs.contains_key(tab_id) {
            return None;
        }
        guard.seq += 1;
        let next_seq = guard.seq;
        let entry = guard.tabs.get_mut(tab_id)?;
        entry.last_used_seq = next_seq;
        if let Some(bounds) = next_bounds {
            entry.last_bounds = bounds.clone();
        }
        entry.picker_gen = entry.picker_gen.wrapping_add(1);
        if let Some(abort) = entry.picker_poll_abort.take() {
            abort.abort();
        }
        Some(entry.webview.clone())
    }

    /// Re-applies the latest recorded bounds for `tab_id` so concurrent hides always win.
    fn reapply_latest_bounds(&self, tab_id: &str, webview: &Webview) {
        let latest = self
            .state
            .lock()
            .expect("browser preview lock poisoned")
            .tabs
            .get(tab_id)
            .map(|entry| entry.last_bounds.clone());
        if let Some(bounds) = latest {
            apply_webview_bounds(webview, &bounds);
        }
    }

    /// Atomically reserves a creation slot and evicts LRU tabs so active + creating <= max.
    fn reserve_creation_slot(&self, incoming_tab_id: &str) -> Vec<BrowserTabEntry> {
        let mut victims = Vec::new();
        let mut guard = self.state.lock().expect("browser preview lock poisoned");
        guard.creating.insert(incoming_tab_id.to_string());
        while guard.tabs.len() + guard.creating.len() > MAX_OPEN_BROWSER_TABS {
            let Some(victim_key) = guard
                .tabs
                .iter()
                .filter(|(id, _)| id.as_str() != incoming_tab_id)
                .min_by_key(|(_, entry)| entry.last_used_seq)
                .map(|(id, _)| id.clone())
            else {
                break;
            };
            if let Some(entry) = guard.tabs.remove(&victim_key) {
                victims.push(entry);
            }
        }
        victims
    }
}

/// Aborts any active picker task and closes a removed child WebView.
fn dispose_tab_entry(entry: BrowserTabEntry) {
    if let Some(abort) = entry.picker_poll_abort {
        abort.abort();
    }
    let _ = entry.webview.close();
}

/// Builds and attaches an unprivileged child WebView to `window` with navigation & popup guards.
fn create_child_webview(
    window: &Window,
    app_handle: &AppHandle,
    tab_id: &str,
    label: &str,
    parsed_url: Url,
    bounds: &BrowserViewportBounds,
) -> Result<Webview, &'static str> {
    let title_app = app_handle.clone();
    let title_tab_id = tab_id.to_string();
    let load_app = app_handle.clone();
    let load_tab_id = tab_id.to_string();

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
            emit_browser_event(
                &load_app,
                BrowserPreviewEventPayload::Navigated {
                    tab_id: load_tab_id.clone(),
                    url: payload.url().to_string(),
                    is_loading,
                },
            );
        });

    let webview = window
        .add_child(
            builder,
            LogicalPosition::new(bounds.x, bounds.y),
            LogicalSize::new(bounds.width.max(1.0), bounds.height.max(1.0)),
        )
        .map_err(|_| "Failed to create native browser preview WebView")?;
    apply_webview_bounds(&webview, bounds);
    Ok(webview)
}

/// Positions and shows or hides `webview` based on logical viewport bounds and occlusion state.
fn apply_webview_bounds(webview: &Webview, bounds: &BrowserViewportBounds) {
    let should_show = bounds.visible
        && bounds.width >= MIN_VISIBLE_DIMENSION
        && bounds.height >= MIN_VISIBLE_DIMENSION;
    if !should_show {
        let _ = webview.hide();
        return;
    }
    let rect = Rect {
        position: LogicalPosition::new(bounds.x, bounds.y).into(),
        size: LogicalSize::new(bounds.width, bounds.height).into(),
    };
    let _ = webview.set_bounds(rect);
    let _ = webview.show();
}

/// Polls the injected element picker via `eval_with_callback` until picked, cancelled, or timed out.
async fn poll_element_picker(
    state: Arc<Mutex<BrowserPreviewState>>,
    app_handle: AppHandle,
    tab_id: String,
    webview: Webview,
    picker_gen: u64,
) {
    for _ in 0..PICKER_MAX_POLL_TICKS {
        tokio::time::sleep(PICKER_POLL_INTERVAL).await;
        let (tx, rx) = oneshot::channel::<String>();
        let callback_tx = Mutex::new(Some(tx));
        if webview
            .eval_with_callback(POLL_ELEMENT_PICKER_SCRIPT, move |result| {
                if let Some(sender) = callback_tx
                    .lock()
                    .expect("picker callback lock poisoned")
                    .take()
                {
                    let _ = sender.send(result);
                }
            })
            .is_err()
        {
            break;
        }
        let Ok(Ok(raw)) = tokio::time::timeout(Duration::from_secs(2), rx).await else {
            break;
        };
        match parse_picker_poll_output(&raw) {
            Some(PickerPollStatus::Active) => continue,
            Some(PickerPollStatus::Picked { element }) => {
                clear_picker_handle(&state, &tab_id, picker_gen);
                emit_browser_event(
                    &app_handle,
                    BrowserPreviewEventPayload::ElementPicked { tab_id, element },
                );
                return;
            }
            Some(PickerPollStatus::Cancelled) | None => {
                let _ = webview.eval(CANCEL_ELEMENT_PICKER_SCRIPT);
                clear_picker_handle(&state, &tab_id, picker_gen);
                emit_browser_event(
                    &app_handle,
                    BrowserPreviewEventPayload::PickerCancelled { tab_id },
                );
                return;
            }
        }
    }
    let _ = webview.eval(CANCEL_ELEMENT_PICKER_SCRIPT);
    clear_picker_handle(&state, &tab_id, picker_gen);
    emit_browser_event(
        &app_handle,
        BrowserPreviewEventPayload::PickerCancelled { tab_id },
    );
}

/// Clears the stored poll abort handle only when `picker_gen` still matches the active task.
fn clear_picker_handle(state: &Mutex<BrowserPreviewState>, tab_id: &str, picker_gen: u64) {
    let mut guard = state.lock().expect("browser preview lock poisoned");
    if let Some(entry) = guard.tabs.get_mut(tab_id)
        && entry.picker_gen == picker_gen
    {
        entry.picker_poll_abort = None;
    }
}

/// Emits a typed `BrowserPreviewPushEvent` solely to the primary `"main"` window.
fn emit_browser_event(app_handle: &AppHandle, payload: BrowserPreviewEventPayload) {
    let _ = BrowserPreviewPushEvent(payload).emit_to(app_handle, MAIN_WINDOW);
}
