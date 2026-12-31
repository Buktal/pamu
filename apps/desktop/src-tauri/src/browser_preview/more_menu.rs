//! Native OS popup menu controller for the right-pane browser toolbar's "more actions" button.
//! Floating in the OS native popup layer guarantees z-order above native child WebViews across
//! Windows, macOS, and Linux without hiding or blanking the active WebView surface.

use std::sync::{Arc, Mutex};

use pamu_agent_runtime::host_contracts::{
    BrowserMoreMenuAction, BrowserMoreMenuItem, BrowserPreviewEventPayload,
};
use tauri::{
    AppHandle, LogicalPosition, Position, Window,
    menu::{Menu, MenuItem, PredefinedMenuItem},
};

use super::{emit_browser_event, url_policy::tab_id_to_webview_label};

const MORE_MENU_ID_PREFIX: &str = "browser-more:";
const MAX_MORE_MENU_ITEMS: usize = 16;
const MAX_MORE_MENU_LABEL_CHARS: usize = 128;

#[derive(Default)]
struct MoreMenuState {
    seq: u64,
    listener_attached: bool,
    shutting_down: bool,
    active_menu: Option<(u64, String)>,
}

/// Manages one-shot native popup menu invocations and menu-event routing for browser toolbars.
#[derive(Clone, Default)]
pub(super) struct BrowserMoreMenuController {
    state: Arc<Mutex<MoreMenuState>>,
    attach_lock: Arc<Mutex<()>>,
}

/// Formats a unique native menu item ID encoding both the monotonic sequence and action variant.
pub(super) fn format_more_menu_item_id(seq: u64, action: BrowserMoreMenuAction) -> String {
    format!("{MORE_MENU_ID_PREFIX}{seq}:{}", action.as_str())
}

/// Parses a native menu event ID back into `(seq, action)` when it belongs to this controller.
pub(super) fn parse_more_menu_item_id(raw: &str) -> Option<(u64, BrowserMoreMenuAction)> {
    let rest = raw.strip_prefix(MORE_MENU_ID_PREFIX)?;
    let (seq_raw, action_raw) = rest.split_once(':')?;
    let seq = seq_raw.parse::<u64>().ok()?;
    let action = BrowserMoreMenuAction::from_str_id(action_raw)?;
    Some((seq, action))
}

/// Validates bounded menu item count, non-empty labels, and finite anchor coordinates.
pub(super) fn validate_more_menu_request(
    x: f64,
    y: f64,
    items: &[BrowserMoreMenuItem],
) -> Result<(), &'static str> {
    if !x.is_finite() || !y.is_finite() {
        return Err("Browser menu coordinates must be finite");
    }
    if items.is_empty() || items.len() > MAX_MORE_MENU_ITEMS {
        return Err("Browser menu item count is out of bounds");
    }
    for item in items {
        let trimmed = item.label.trim();
        if trimmed.is_empty() || trimmed.chars().count() > MAX_MORE_MENU_LABEL_CHARS {
            return Err("Browser menu item label is invalid");
        }
    }
    Ok(())
}

impl BrowserMoreMenuController {
    /// Displays an OS-native popup menu anchored at `(x, y)` in logical window coordinates.
    pub(super) async fn popup(
        &self,
        window: Window,
        app_handle: AppHandle,
        tab_id: String,
        x: f64,
        y: f64,
        items: Vec<BrowserMoreMenuItem>,
    ) -> Result<(), &'static str> {
        let _ = tab_id_to_webview_label(&tab_id)?;
        validate_more_menu_request(x, y, &items)?;
        self.ensure_listener_attached(&window, &app_handle);
        let seq = self.reserve_menu_slot(tab_id)?;
        let res = tokio::task::spawn_blocking(move || {
            show_native_menu(&window, &app_handle, seq, x, y, &items)
        })
        .await
        .map_err(|_| "Browser popup menu task failed")
        .and_then(|inner| inner);
        if res.is_err() {
            self.clear_active_if_seq(seq);
        }
        res
    }

    /// Ensures `window.on_menu_event` is fully registered before any popup can be shown.
    fn ensure_listener_attached(&self, window: &Window, app_handle: &AppHandle) {
        let _attach_guard = self
            .attach_lock
            .lock()
            .expect("browser menu attach lock poisoned");
        let already_attached = self
            .state
            .lock()
            .expect("browser more menu lock poisoned")
            .listener_attached;
        if already_attached {
            return;
        }
        let controller = self.clone();
        let event_app = app_handle.clone();
        window.on_menu_event(move |_win, event| {
            if let Some((tab_id, action)) = controller.consume_menu_event(event.id().as_ref()) {
                emit_browser_event(
                    &event_app,
                    BrowserPreviewEventPayload::MoreMenuAction { tab_id, action },
                );
            }
        });
        self.state
            .lock()
            .expect("browser more menu lock poisoned")
            .listener_attached = true;
    }

    /// Marks the controller shutting down and clears any pending active popup menu slot.
    pub(super) fn shutdown(&self) {
        let mut guard = self.state.lock().expect("browser more menu lock poisoned");
        guard.shutting_down = true;
        guard.active_menu = None;
    }

    /// Clears `active_menu` only if it still corresponds to sequence `seq`.
    pub(super) fn clear_active_if_seq(&self, seq: u64) {
        let mut guard = self.state.lock().expect("browser more menu lock poisoned");
        if guard
            .active_menu
            .as_ref()
            .is_some_and(|(active_seq, _)| *active_seq == seq)
        {
            guard.active_menu = None;
        }
    }

    /// Allocates a monotonic sequence number and replaces the active menu slot (latest wins).
    pub(super) fn reserve_menu_slot(&self, tab_id: String) -> Result<u64, &'static str> {
        let mut guard = self.state.lock().expect("browser more menu lock poisoned");
        if guard.shutting_down {
            return Err("Browser preview is shutting down");
        }
        guard.seq = guard.seq.wrapping_add(1).max(1);
        let seq = guard.seq;
        guard.active_menu = Some((seq, tab_id));
        Ok(seq)
    }

    /// Consumes a matching menu event ID once, rejecting stale sequences or foreign menu IDs.
    pub(super) fn consume_menu_event(
        &self,
        raw_id: &str,
    ) -> Option<(String, BrowserMoreMenuAction)> {
        let (seq, action) = parse_more_menu_item_id(raw_id)?;
        let mut guard = self.state.lock().expect("browser more menu lock poisoned");
        let (active_seq, _) = guard.active_menu.as_ref()?;
        if *active_seq != seq {
            return None;
        }
        let (_, tab_id) = guard.active_menu.take()?;
        Some((tab_id, action))
    }
}

/// Builds the Tauri native `Menu` and pops it up at the requested logical position.
fn show_native_menu(
    window: &Window,
    app_handle: &AppHandle,
    seq: u64,
    x: f64,
    y: f64,
    items: &[BrowserMoreMenuItem],
) -> Result<(), &'static str> {
    let menu = Menu::new(app_handle).map_err(|_| "Failed to create browser popup menu")?;
    for (idx, item) in items.iter().enumerate() {
        if item.separator_before && idx > 0 {
            let separator = PredefinedMenuItem::separator(app_handle)
                .map_err(|_| "Failed to create browser popup menu separator")?;
            menu.append(&separator)
                .map_err(|_| "Failed to append browser popup menu separator")?;
        }
        let menu_item = MenuItem::with_id(
            app_handle,
            format_more_menu_item_id(seq, item.action),
            item.label.trim(),
            item.enabled,
            None::<&str>,
        )
        .map_err(|_| "Failed to create browser popup menu item")?;
        menu.append(&menu_item)
            .map_err(|_| "Failed to append browser popup menu item")?;
    }
    window
        .popup_menu_at(&menu, Position::Logical(LogicalPosition::new(x, y)))
        .map_err(|_| "Failed to display browser popup menu")
}
