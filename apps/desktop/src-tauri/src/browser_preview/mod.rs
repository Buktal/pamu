//! Manages right-pane native child WebViews (bounded at `MAX_OPEN_BROWSER_TABS` LRU slots),
//! read-only loopback HTML previews, and cancellable cross-origin DOM element-picker polling.

mod bounds;
mod local_server;
mod more_menu;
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
    BrowserMoreMenuItem, BrowserPreviewEventPayload, BrowserViewportBounds, MAX_OPEN_BROWSER_TABS,
};
use tauri::{
    AppHandle, LogicalPosition, LogicalSize, PhysicalPosition, PhysicalSize, Url, Webview, Window,
    webview::{NewWindowResponse, PageLoadEvent, WebviewBuilder},
};
use tauri_specta::Event;
use tokio::{sync::oneshot, task::AbortHandle};

use self::{
    bounds::{
        AppliedWebviewState, BoundsDrainWork, PhysicalBoundsRect, apply_bounds_ops,
        effective_physical_bounds, plan_webview_bounds_ops,
    },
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

struct BrowserTabEntry {
    webview: Webview,
    last_used_seq: u64,
    last_bounds: BrowserViewportBounds,
    last_scale_factor: f64,
    bounds_version: u64,
    applied_state: AppliedWebviewState,
    force_reapply: bool,
    applying_bounds: bool,
    picker_gen: u64,
    picker_poll_abort: Option<AbortHandle>,
}

#[derive(Default)]
struct BrowserPreviewState {
    seq: u64,
    picker_seq: u64,
    window_hidden: bool,
    creating: HashSet<String>,
    pending_creation_bounds: HashMap<String, (BrowserViewportBounds, f64)>,
    tabs: HashMap<String, BrowserTabEntry>,
}

/// Ensures `applying_bounds` is cleared even if a blocking bounds-apply task panics or aborts.
struct ApplyingBoundsGuard {
    state: Arc<Mutex<BrowserPreviewState>>,
    tab_id: String,
    active: bool,
}

impl Drop for ApplyingBoundsGuard {
    fn drop(&mut self) {
        if !self.active {
            return;
        }
        let mut guard = self.state.lock().expect("browser preview lock poisoned");
        if let Some(entry) = guard.tabs.get_mut(&self.tab_id) {
            entry.applying_bounds = false;
        }
    }
}

/// Host-owned coordinator for unprivileged child WebViews rendered in the right side pane.
#[derive(Clone, Default)]
pub struct BrowserPreviewManager {
    state: Arc<Mutex<BrowserPreviewState>>,
    local_server: LocalPreviewServer,
    more_menu: more_menu::BrowserMoreMenuController,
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
        window_hidden: bool,
    ) -> Result<String, &'static str> {
        let label = tab_id_to_webview_label(&tab_id)?;
        let parsed_url = validate_browser_preview_url(&raw_url)?;
        let normalized = parsed_url.to_string();
        let scale_factor = window.scale_factor().unwrap_or(1.0);

        if let Some(existing) =
            self.existing_webview_and_abort_picker(&tab_id, Some((&bounds, scale_factor)))
        {
            self.reconcile_window_hidden(window_hidden);
            existing
                .navigate(parsed_url)
                .map_err(|_| "Failed to navigate browser preview")?;
            self.drain_bounds_apply(&tab_id).await;
            return Ok(normalized);
        }

        let evicted = self.reserve_creation_slot(&tab_id);
        for victim in evicted {
            dispose_tab_entry(victim);
        }

        let tab_id_for_create = tab_id.clone();
        let initial_phys = effective_physical_bounds(&bounds, scale_factor, window_hidden);
        let created_res = tokio::task::spawn_blocking(move || {
            create_child_webview(
                &window,
                &app_handle,
                &tab_id_for_create,
                &label,
                parsed_url,
                initial_phys,
            )
        })
        .await
        .map_err(|_| "Browser preview creation task failed")?;

        let (created, applied_state) = match created_res {
            Ok(pair) => pair,
            Err(err) => {
                let mut guard = self.state.lock().expect("browser preview lock poisoned");
                guard.creating.remove(&tab_id);
                guard.pending_creation_bounds.remove(&tab_id);
                return Err(err);
            }
        };

        let replaced = {
            let mut guard = self.state.lock().expect("browser preview lock poisoned");
            guard.creating.remove(&tab_id);
            let pending = guard.pending_creation_bounds.remove(&tab_id);
            guard.seq += 1;
            let seq = guard.seq;
            let (last_bounds, last_scale_factor, bounds_version) = match pending {
                Some((latest_bounds, latest_scale)) => (latest_bounds, latest_scale, 1),
                None => (bounds, scale_factor, 0),
            };
            guard.tabs.insert(
                tab_id.clone(),
                BrowserTabEntry {
                    webview: created,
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
            )
        };
        if let Some(old) = replaced {
            dispose_tab_entry(old);
        }
        self.drain_bounds_apply(&tab_id).await;
        Ok(normalized)
    }

    /// Reconciles child WebView native visibility when the main window minimizes, hides, or restores.
    pub(crate) fn sync_window_visibility(&self, hidden: bool, scale_factor: f64) {
        let pending = {
            let mut guard = self.state.lock().expect("browser preview lock poisoned");
            if guard.window_hidden == hidden {
                return;
            }
            guard.window_hidden = hidden;
            let valid_scale = scale_factor.is_finite() && scale_factor > 0.0;
            let mut work_items = Vec::new();
            for (tab_id, entry) in &mut guard.tabs {
                if !hidden {
                    entry.force_reapply = true;
                    if valid_scale {
                        entry.last_scale_factor = scale_factor;
                    }
                }
                entry.bounds_version = entry.bounds_version.wrapping_add(1);
                if entry.applying_bounds {
                    continue;
                }
                let desired =
                    effective_physical_bounds(&entry.last_bounds, entry.last_scale_factor, hidden);
                let effective_applied = if entry.force_reapply {
                    AppliedWebviewState::default()
                } else {
                    entry.applied_state
                };
                let ops = plan_webview_bounds_ops(effective_applied, desired);
                if ops.set_bounds.is_none() && !ops.show && !ops.hide {
                    entry.force_reapply = false;
                    continue;
                }
                entry.applying_bounds = true;
                let force_reapply = std::mem::take(&mut entry.force_reapply);
                work_items.push((
                    tab_id.clone(),
                    BoundsDrainWork {
                        webview: entry.webview.clone(),
                        applied_ver: entry.bounds_version,
                        bounds: entry.last_bounds.clone(),
                        scale: entry.last_scale_factor,
                        window_hidden: hidden,
                        force_reapply,
                        applied_state: entry.applied_state,
                    },
                ));
            }
            work_items
        };
        for (tab_id, work) in pending {
            let manager = self.clone();
            tauri::async_runtime::spawn(async move {
                manager.run_bounds_drain_loop(tab_id, work).await;
            });
        }
    }

    /// Updates a child WebView's bounds asynchronously using single-flight latest-wins coalescing.
    pub(crate) async fn sync_bounds(
        &self,
        tab_id: &str,
        bounds: BrowserViewportBounds,
        scale_factor: f64,
        window_hidden: bool,
    ) -> Result<(), &'static str> {
        let _ = tab_id_to_webview_label(tab_id)?;
        let work = {
            let mut guard = self.state.lock().expect("browser preview lock poisoned");
            let restored = guard.window_hidden && !window_hidden;
            guard.window_hidden = window_hidden;
            if restored {
                for entry in guard.tabs.values_mut() {
                    entry.force_reapply = true;
                }
            }
            if guard.creating.contains(tab_id) {
                guard
                    .pending_creation_bounds
                    .insert(tab_id.to_string(), (bounds, scale_factor));
                return Ok(());
            }
            if !guard.tabs.contains_key(tab_id) {
                return Ok(());
            }
            if bounds.visible {
                guard.seq += 1;
            }
            let next_seq = guard.seq;
            let Some(entry) = guard.tabs.get_mut(tab_id) else {
                return Ok(());
            };
            if bounds.visible {
                entry.last_used_seq = next_seq;
            }
            entry.last_bounds = bounds;
            entry.last_scale_factor = scale_factor;
            entry.bounds_version = entry.bounds_version.wrapping_add(1);
            if entry.applying_bounds {
                return Ok(());
            }
            entry.applying_bounds = true;
            let force_reapply = std::mem::take(&mut entry.force_reapply);
            BoundsDrainWork {
                webview: entry.webview.clone(),
                applied_ver: entry.bounds_version,
                bounds: entry.last_bounds.clone(),
                scale: entry.last_scale_factor,
                window_hidden,
                force_reapply,
                applied_state: entry.applied_state,
            }
        };
        self.run_bounds_drain_loop(tab_id.to_string(), work).await;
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
        let removed = {
            let mut guard = self.state.lock().expect("browser preview lock poisoned");
            guard.pending_creation_bounds.remove(tab_id);
            guard.tabs.remove(tab_id)
        };
        if let Some(entry) = removed {
            dispose_tab_entry(entry);
        }
        Ok(())
    }

    /// Displays an OS-native popup menu anchored below the browser toolbar's "more actions" button.
    pub(crate) async fn popup_more_menu(
        &self,
        window: Window,
        app_handle: AppHandle,
        tab_id: String,
        x: f64,
        y: f64,
        items: Vec<BrowserMoreMenuItem>,
    ) -> Result<(), &'static str> {
        self.more_menu
            .popup(window, app_handle, tab_id, x, y, items)
            .await
    }

    /// Aborts active picker polls, shuts down the loopback server, and optionally closes WebViews.
    pub(crate) fn shutdown(&self, close_child_webviews: bool) {
        self.more_menu.clear_active();
        let entries: Vec<BrowserTabEntry> = {
            let mut guard = self.state.lock().expect("browser preview lock poisoned");
            guard.creating.clear();
            guard.pending_creation_bounds.clear();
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

    /// Reconciles tracked window-hidden state and marks tabs for forced reapply on restore.
    fn reconcile_window_hidden(&self, window_hidden: bool) {
        let mut guard = self.state.lock().expect("browser preview lock poisoned");
        let restored = guard.window_hidden && !window_hidden;
        guard.window_hidden = window_hidden;
        if restored {
            for entry in guard.tabs.values_mut() {
                entry.force_reapply = true;
            }
        }
    }

    /// Returns the existing child WebView for `tab_id`, updating LRU order and aborting its picker.
    fn existing_webview_and_abort_picker(
        &self,
        tab_id: &str,
        next_bounds: Option<(&BrowserViewportBounds, f64)>,
    ) -> Option<Webview> {
        let mut guard = self.state.lock().expect("browser preview lock poisoned");
        if !guard.tabs.contains_key(tab_id) {
            return None;
        }
        guard.seq += 1;
        let next_seq = guard.seq;
        let entry = guard.tabs.get_mut(tab_id)?;
        entry.last_used_seq = next_seq;
        if let Some((bounds, scale_factor)) = next_bounds {
            entry.last_bounds = bounds.clone();
            entry.last_scale_factor = scale_factor;
            entry.bounds_version = entry.bounds_version.wrapping_add(1);
        }
        entry.picker_gen = entry.picker_gen.wrapping_add(1);
        if let Some(abort) = entry.picker_poll_abort.take() {
            abort.abort();
        }
        Some(entry.webview.clone())
    }

    /// Claims the bounds-applier slot if idle and applies any pending bounds for `tab_id`.
    async fn drain_bounds_apply(&self, tab_id: &str) {
        let work = {
            let mut guard = self.state.lock().expect("browser preview lock poisoned");
            let window_hidden = guard.window_hidden;
            let Some(entry) = guard.tabs.get_mut(tab_id) else {
                return;
            };
            if entry.applying_bounds {
                return;
            }
            let desired = effective_physical_bounds(
                &entry.last_bounds,
                entry.last_scale_factor,
                window_hidden,
            );
            let effective_applied = if entry.force_reapply {
                AppliedWebviewState::default()
            } else {
                entry.applied_state
            };
            let ops = plan_webview_bounds_ops(effective_applied, desired);
            if ops.set_bounds.is_none() && !ops.show && !ops.hide {
                entry.force_reapply = false;
                return;
            }
            entry.applying_bounds = true;
            let force_reapply = std::mem::take(&mut entry.force_reapply);
            BoundsDrainWork {
                webview: entry.webview.clone(),
                applied_ver: entry.bounds_version,
                bounds: entry.last_bounds.clone(),
                scale: entry.last_scale_factor,
                window_hidden,
                force_reapply,
                applied_state: entry.applied_state,
            }
        };
        self.run_bounds_drain_loop(tab_id.to_string(), work).await;
    }

    /// Applies queued bounds updates off-lock in a coalesced loop until `bounds_version` stabilizes.
    async fn run_bounds_drain_loop(&self, tab_id: String, initial: BoundsDrainWork) {
        let mut guard_drop = ApplyingBoundsGuard {
            state: Arc::clone(&self.state),
            tab_id: tab_id.clone(),
            active: true,
        };
        let BoundsDrainWork {
            webview,
            mut applied_ver,
            mut bounds,
            mut scale,
            mut window_hidden,
            mut force_reapply,
            mut applied_state,
        } = initial;
        loop {
            let desired = effective_physical_bounds(&bounds, scale, window_hidden);
            let effective_applied = if force_reapply {
                AppliedWebviewState::default()
            } else {
                applied_state
            };
            let ops = plan_webview_bounds_ops(effective_applied, desired);
            let next_applied = if ops.hide || ops.set_bounds.is_some() || ops.show {
                let wv = webview.clone();
                let prev = effective_applied;
                match tokio::task::spawn_blocking(move || apply_bounds_ops(&wv, prev, ops)).await {
                    Ok(updated) => updated,
                    Err(_) => applied_state,
                }
            } else {
                ops.next_state
            };
            let mut state_guard = self.state.lock().expect("browser preview lock poisoned");
            let next_window_hidden = state_guard.window_hidden;
            let Some(entry) = state_guard.tabs.get_mut(&tab_id) else {
                guard_drop.active = false;
                return;
            };
            entry.applied_state = next_applied;
            if entry.bounds_version == applied_ver && !entry.force_reapply {
                entry.applying_bounds = false;
                guard_drop.active = false;
                return;
            }
            applied_ver = entry.bounds_version;
            bounds = entry.last_bounds.clone();
            scale = entry.last_scale_factor;
            window_hidden = next_window_hidden;
            force_reapply = std::mem::take(&mut entry.force_reapply);
            applied_state = entry.applied_state;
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
    initial_phys: Option<PhysicalBoundsRect>,
) -> Result<(Webview, AppliedWebviewState), &'static str> {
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
