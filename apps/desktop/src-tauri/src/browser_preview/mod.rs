//! Manages right-pane native child WebViews (bounded at `MAX_OPEN_BROWSER_TABS` LRU slots),
//! read-only loopback HTML previews, and cancellable cross-origin DOM element-picker polling.

mod bounds;
mod guards;
mod local_server;
mod more_menu;
mod perception;
mod picker_poll;
mod picker_script;
mod url_policy;
mod webview_factory;

#[cfg(test)]
mod tests;

pub use self::perception::DesktopHostToolkitProvider;

use std::{
    collections::{HashMap, HashSet},
    path::Path,
    sync::{Arc, Mutex},
};

use pamu_agent_runtime::host_contracts::{
    BrowserMoreMenuItem, BrowserPreviewEventPayload, BrowserViewportBounds, MAX_OPEN_BROWSER_TABS,
};
use tauri::{AppHandle, Webview, Window};
use tokio::task::AbortHandle;

use self::{
    bounds::{
        AppliedWebviewState, BoundsDrainWork, apply_bounds_ops, effective_physical_bounds,
        plan_effective_bounds_ops,
    },
    guards::{CreationSlotGuard, InFlightLabelGuard, pop_excess_lru_tabs_to},
    local_server::LocalPreviewServer,
    picker_poll::{emit_browser_event, poll_element_picker},
    picker_script::{CANCEL_ELEMENT_PICKER_SCRIPT, INSTALL_ELEMENT_PICKER_SCRIPT},
    url_policy::{tab_id_to_webview_label, validate_browser_preview_url},
    webview_factory::create_child_webview,
};

pub(super) struct BrowserTabEntry {
    pub(super) webview: Webview,
    pub(super) last_used_seq: u64,
    pub(super) last_url: String,
    pub(super) last_title: Option<String>,
    last_bounds: BrowserViewportBounds,
    last_scale_factor: f64,
    bounds_version: u64,
    applied_state: AppliedWebviewState,
    force_reapply: bool,
    applying_bounds: bool,
    pub(super) picker_gen: u64,
    pub(super) picker_poll_abort: Option<AbortHandle>,
}

#[derive(Default)]
pub(super) struct BrowserPreviewState {
    seq: u64,
    picker_seq: u64,
    creation_seq: u64,
    shutting_down: bool,
    window_hidden: bool,
    creating: HashMap<String, u64>,
    in_flight_labels: HashSet<String>,
    pending_creation_bounds: HashMap<String, (BrowserViewportBounds, f64)>,
    pub(super) tabs: HashMap<String, BrowserTabEntry>,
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
    ) -> Result<String, &'static str> {
        let label = tab_id_to_webview_label(&tab_id)?;
        let parsed_url = validate_browser_preview_url(&raw_url)?;
        let normalized = parsed_url.to_string();
        let scale_factor = window.scale_factor().unwrap_or(1.0);
        let live_hidden = crate::lifecycle::window::is_window_minimized_or_hidden(&window);
        self.sync_window_visibility(live_hidden, scale_factor);

        if let Some(existing) =
            self.existing_webview_and_abort_picker(&tab_id, Some((&bounds, scale_factor)))
        {
            if let Some(entry) = self
                .state
                .lock()
                .expect("browser preview lock poisoned")
                .tabs
                .get_mut(&tab_id)
            {
                entry.last_url = normalized.clone();
            }
            existing
                .navigate(parsed_url)
                .map_err(|_| "Failed to navigate browser preview")?;
            self.drain_bounds_apply(&tab_id).await;
            return Ok(normalized);
        }

        let (create_gen, window_hidden, evicted) =
            match self.reserve_creation_slot(&tab_id, &label, (&bounds, scale_factor))? {
                CreationSlot::Existing(existing) => {
                    existing
                        .navigate(parsed_url)
                        .map_err(|_| "Failed to navigate browser preview")?;
                    self.drain_bounds_apply(&tab_id).await;
                    return Ok(normalized);
                }
                CreationSlot::Reserved(slot) => slot,
            };
        for (victim_id, victim) in evicted {
            dispose_tab_entry(victim);
            emit_browser_event(
                &app_handle,
                BrowserPreviewEventPayload::Evicted { tab_id: victim_id },
            );
        }

        let tab_id_for_create = tab_id.clone();
        let label_for_create = label.clone();
        let state_for_create = std::sync::Arc::clone(&self.state);
        let bounds_for_create = bounds.clone();
        let mut slot_guard = CreationSlotGuard {
            state: std::sync::Arc::clone(&self.state),
            tab_id: tab_id.clone(),
            create_gen,
            armed: true,
        };
        let initial_phys = effective_physical_bounds(&bounds, scale_factor, window_hidden);
        let initial_url_for_install = normalized.clone();
        tokio::task::spawn_blocking(move || {
            let label_guard = InFlightLabelGuard {
                state: std::sync::Arc::clone(&state_for_create),
                label: label_for_create.clone(),
                armed: true,
            };
            let (created, applied_state) = create_child_webview(
                &window,
                &app_handle,
                &state_for_create,
                &tab_id_for_create,
                &label_for_create,
                parsed_url,
                initial_phys,
            )?;
            // Commit inside the blocking task so caller cancellation can never orphan a live WebView.
            install_created_webview(
                &app_handle,
                &state_for_create,
                &tab_id_for_create,
                create_gen,
                created,
                initial_url_for_install,
                applied_state,
                (bounds_for_create, scale_factor),
                label_guard,
            )
        })
        .await
        .map_err(|_| "Browser preview creation task failed")??;
        slot_guard.armed = false;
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
            let tab_ids: Vec<String> = guard.tabs.keys().cloned().collect();
            for tab_id in tab_ids {
                if !hidden && let Some(entry) = guard.tabs.get_mut(&tab_id) {
                    entry.force_reapply = true;
                    if valid_scale {
                        entry.last_scale_factor = scale_factor;
                    }
                }
                if let Some(work) = claim_bounds_drain_work(&mut guard, &tab_id, true) {
                    work_items.push((tab_id, work));
                }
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

    /// Updates a child WebView's bounds asynchronously using single-flight latest-wins coalescing,
    /// returning `true` when the tab exists (or is creating) on the host and `false` if evicted/absent.
    pub(crate) async fn sync_bounds(
        &self,
        tab_id: &str,
        bounds: BrowserViewportBounds,
        scale_factor: f64,
    ) -> Result<bool, &'static str> {
        let _ = tab_id_to_webview_label(tab_id)?;
        let work = {
            let mut guard = self.state.lock().expect("browser preview lock poisoned");
            if guard.creating.contains_key(tab_id) {
                guard
                    .pending_creation_bounds
                    .insert(tab_id.to_string(), (bounds, scale_factor));
                return Ok(true);
            }
            if !guard.tabs.contains_key(tab_id) {
                return Ok(false);
            }
            if bounds.visible {
                guard.seq += 1;
            }
            let next_seq = guard.seq;
            if let Some(entry) = guard.tabs.get_mut(tab_id) {
                if bounds.visible {
                    entry.last_used_seq = next_seq;
                }
                entry.last_bounds = bounds;
                entry.last_scale_factor = scale_factor;
                entry.bounds_version = entry.bounds_version.wrapping_add(1);
            }
            let Some(work) = claim_bounds_drain_work(&mut guard, tab_id, false) else {
                return Ok(true);
            };
            work
        };
        self.run_bounds_drain_loop(tab_id.to_string(), work).await;
        Ok(true)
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
            guard.creating.remove(tab_id);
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
        self.more_menu.shutdown();
        let entries: Vec<BrowserTabEntry> = {
            let mut guard = self.state.lock().expect("browser preview lock poisoned");
            guard.shutting_down = true;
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

    /// Returns the existing child WebView for `tab_id`, updating LRU order and aborting its picker.
    fn existing_webview_and_abort_picker(
        &self,
        tab_id: &str,
        next_bounds: Option<(&BrowserViewportBounds, f64)>,
    ) -> Option<Webview> {
        let (webview, abort) = {
            let mut guard = self.state.lock().expect("browser preview lock poisoned");
            claim_existing_webview_locked(&mut guard, tab_id, next_bounds)?
        };
        if let Some(handle) = abort {
            handle.abort();
        }
        Some(webview)
    }

    /// Claims the bounds-applier slot if idle and applies any pending bounds for `tab_id`.
    async fn drain_bounds_apply(&self, tab_id: &str) {
        let Some(work) = ({
            let mut guard = self.state.lock().expect("browser preview lock poisoned");
            claim_bounds_drain_work(&mut guard, tab_id, false)
        }) else {
            return;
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
            let ops = plan_effective_bounds_ops(
                &bounds,
                scale,
                window_hidden,
                applied_state,
                force_reapply,
            );
            let next_applied = if ops.hide || ops.set_bounds.is_some() || ops.show {
                let wv = webview.clone();
                let prev = applied_state;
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

    /// Atomically reserves a generation-tagged creation slot and evicts LRU tabs so active + creating <= max.
    fn reserve_creation_slot(
        &self,
        incoming_tab_id: &str,
        label: &str,
        next_bounds: (&BrowserViewportBounds, f64),
    ) -> Result<CreationSlot, &'static str> {
        let mut victims = Vec::new();
        let mut existing_abort = None;
        let result = {
            let mut guard = self.state.lock().expect("browser preview lock poisoned");
            if guard.shutting_down {
                return Err("Browser preview is shutting down");
            }
            if let Some((existing, abort)) =
                claim_existing_webview_locked(&mut guard, incoming_tab_id, Some(next_bounds))
            {
                existing_abort = abort;
                Ok(CreationSlot::Existing(Box::new(existing)))
            } else if guard.creating.contains_key(incoming_tab_id)
                || guard.in_flight_labels.contains(label)
            {
                return Err("Browser preview tab creation is already in progress");
            } else if guard.creating.len() >= MAX_OPEN_BROWSER_TABS {
                return Err("Too many browser preview tabs are being created concurrently");
            } else {
                guard.creation_seq = guard.creation_seq.wrapping_add(1).max(1);
                let create_gen = guard.creation_seq;
                let window_hidden = guard.window_hidden;
                guard
                    .creating
                    .insert(incoming_tab_id.to_string(), create_gen);
                guard.in_flight_labels.insert(label.to_string());
                let max_tabs = MAX_OPEN_BROWSER_TABS.saturating_sub(guard.creating.len());
                victims.extend(pop_excess_lru_tabs_to(
                    &mut guard,
                    incoming_tab_id,
                    max_tabs,
                ));
                Ok(CreationSlot::Reserved((create_gen, window_hidden, victims)))
            }
        };
        if let Some(handle) = existing_abort {
            handle.abort();
        }
        result
    }
}

/// Commits a newly created child WebView if its reservation is still current, or closes it.
#[expect(
    clippy::too_many_arguments,
    reason = "installs newly created child WebView with its app handle, initial URL, geometry, and reservation guards"
)]
fn install_created_webview(
    app_handle: &AppHandle,
    state: &Arc<Mutex<BrowserPreviewState>>,
    tab_id: &str,
    create_gen: u64,
    created: Webview,
    initial_url: String,
    applied_state: AppliedWebviewState,
    viewport: (BrowserViewportBounds, f64),
    mut label_guard: InFlightLabelGuard,
) -> Result<(), &'static str> {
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
                    last_used_seq: seq,
                    last_url: initial_url,
                    last_title: None,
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
            let lru_evicted = pop_excess_lru_tabs_to(&mut guard, tab_id, MAX_OPEN_BROWSER_TABS);
            Ok((replaced, lru_evicted))
        }
    };
    match outcome {
        Ok((replaced, lru_evicted)) => {
            if let Some(old) = replaced {
                dispose_tab_entry(old);
            }
            for (victim_id, old) in lru_evicted {
                dispose_tab_entry(old);
                emit_browser_event(
                    app_handle,
                    BrowserPreviewEventPayload::Evicted { tab_id: victim_id },
                );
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

/// Touches LRU, updates optional geometry, bumps `picker_gen`, and takes any active picker abort handle.
fn claim_existing_webview_locked(
    guard: &mut BrowserPreviewState,
    tab_id: &str,
    next_bounds: Option<(&BrowserViewportBounds, f64)>,
) -> Option<(Webview, Option<AbortHandle>)> {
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
    let abort = entry.picker_poll_abort.take();
    Some((entry.webview.clone(), abort))
}

enum CreationSlot {
    Existing(Box<Webview>),
    Reserved((u64, bool, Vec<(String, BrowserTabEntry)>)),
}

/// Claims single-flight bounds-drain work for `tab_id` when idle and pending geometry/visibility changed.
fn claim_bounds_drain_work(
    guard: &mut BrowserPreviewState,
    tab_id: &str,
    bump_version: bool,
) -> Option<BoundsDrainWork> {
    let window_hidden = guard.window_hidden;
    let entry = guard.tabs.get_mut(tab_id)?;
    if bump_version {
        entry.bounds_version = entry.bounds_version.wrapping_add(1);
    }
    if entry.applying_bounds {
        return None;
    }
    let ops = plan_effective_bounds_ops(
        &entry.last_bounds,
        entry.last_scale_factor,
        window_hidden,
        entry.applied_state,
        entry.force_reapply,
    );
    if ops.set_bounds.is_none() && !ops.show && !ops.hide {
        entry.force_reapply = false;
        return None;
    }
    entry.applying_bounds = true;
    let force_reapply = std::mem::take(&mut entry.force_reapply);
    Some(BoundsDrainWork {
        webview: entry.webview.clone(),
        applied_ver: entry.bounds_version,
        bounds: entry.last_bounds.clone(),
        scale: entry.last_scale_factor,
        window_hidden,
        force_reapply,
        applied_state: entry.applied_state,
    })
}

/// Aborts any active picker task and closes a removed child WebView.
fn dispose_tab_entry(entry: BrowserTabEntry) {
    if let Some(abort) = entry.picker_poll_abort {
        abort.abort();
    }
    let _ = entry.webview.close();
}
