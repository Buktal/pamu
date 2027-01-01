//! Bounded per-tab navigation history stack tracking `can_go_back` and `can_go_forward`
//! availability across WebView page loads, redirects, reloads, and stop-loading transitions.

/// Maximum number of navigation entries retained per browser preview tab (oldest evicted first).
pub(super) const MAX_BROWSER_HISTORY_ENTRIES: usize = 128;

/// Explicit history traversal direction requested by the host toolbar before `on_page_load` fires.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum HistoryDirection {
    Back,
    Forward,
}

/// Snapshot of browser history boundary availability emitted on `Navigated` events.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(super) struct NavigationFlags {
    pub(super) can_go_back: bool,
    pub(super) can_go_forward: bool,
}

/// Host-maintained navigation stack fallback synchronized with WebView `on_page_load` events.
#[derive(Debug, Default)]
pub(super) struct BrowserHistoryStack {
    entries: Vec<String>,
    current_index: Option<usize>,
    in_flight_load: bool,
    pending_direction: Option<HistoryDirection>,
}

impl BrowserHistoryStack {
    /// Records an upcoming toolbar-initiated back or forward traversal before WebView evaluation.
    pub(super) fn set_pending_direction(&mut self, direction: HistoryDirection) {
        self.pending_direction = Some(direction);
    }

    /// Clears any unconsumed back/forward traversal hint (e.g. on eval error, reload, or explicit navigate).
    pub(super) fn clear_pending_direction(&mut self) {
        self.pending_direction = None;
    }

    /// Returns the current history boundary flags without mutating the stack.
    pub(super) fn flags(&self) -> NavigationFlags {
        let Some(index) = self.current_index else {
            return NavigationFlags::default();
        };
        NavigationFlags {
            can_go_back: index > 0,
            can_go_forward: index + 1 < self.entries.len(),
        }
    }

    /// Returns the current URL (if any) together with history boundary flags.
    pub(super) fn current_url_and_flags(&self) -> (Option<String>, NavigationFlags) {
        let url = self
            .current_index
            .and_then(|idx| self.entries.get(idx))
            .cloned();
        (url, self.flags())
    }

    /// Records a `PageLoadEvent::Started` (`is_loading = true`) or `Finished` (`is_loading = false`).
    pub(super) fn record_page_load(&mut self, is_loading: bool, url: String) -> NavigationFlags {
        if is_loading {
            self.record_load_started(url);
        } else {
            self.record_load_finished(url);
        }
        self.flags()
    }

    /// Marks any in-flight page load as aborted after `window.stop()` and returns current URL + flags.
    pub(super) fn record_stop(&mut self) -> (Option<String>, NavigationFlags) {
        self.in_flight_load = false;
        self.pending_direction = None;
        self.current_url_and_flags()
    }

    /// Updates the stack on `PageLoadEvent::Started` for fresh loads, redirects, reloads, and back/forward.
    fn record_load_started(&mut self, url: String) {
        let direction = self.pending_direction.take();
        match (self.current_index, direction) {
            (Some(idx), Some(HistoryDirection::Back)) if idx > 0 => {
                let next_idx = idx - 1;
                self.current_index = Some(next_idx);
                self.entries[next_idx] = url;
            }
            (Some(idx), Some(HistoryDirection::Forward)) if idx + 1 < self.entries.len() => {
                let next_idx = idx + 1;
                self.current_index = Some(next_idx);
                self.entries[next_idx] = url;
            }
            (Some(idx), _) if self.in_flight_load => {
                // Server/client redirect chain while already loading replaces the active entry in place.
                self.entries[idx] = url;
            }
            (Some(idx), _) if self.entries.get(idx).is_some_and(|cur| cur == &url) => {
                // Reloading the active URL preserves both back and forward history.
            }
            (Some(idx), _) => {
                self.entries.truncate(idx + 1);
                self.push_bounded(url);
            }
            (None, _) => {
                self.push_bounded(url);
            }
        }
        self.in_flight_load = true;
    }

    /// Finalizes the active entry URL on `PageLoadEvent::Finished` without duplicating history.
    fn record_load_finished(&mut self, url: String) {
        self.pending_direction = None;
        self.in_flight_load = false;
        match self.current_index {
            Some(idx) if idx < self.entries.len() => {
                self.entries[idx] = url;
            }
            _ => {
                self.push_bounded(url);
            }
        }
    }

    /// Appends one entry while enforcing `MAX_BROWSER_HISTORY_ENTRIES` by evicting the oldest entry.
    fn push_bounded(&mut self, url: String) {
        if self.entries.len() >= MAX_BROWSER_HISTORY_ENTRIES {
            let overflow = self.entries.len() + 1 - MAX_BROWSER_HISTORY_ENTRIES;
            self.entries.drain(0..overflow);
        }
        self.entries.push(url);
        self.current_index = Some(self.entries.len() - 1);
    }
}
