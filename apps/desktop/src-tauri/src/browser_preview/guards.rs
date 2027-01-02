//! RAII lifecycle guards and bounded LRU eviction helpers for browser preview WebView creation.

use std::sync::{Arc, Mutex};

use super::{BrowserPreviewState, BrowserTabEntry};

/// Evicts least-recently-used tabs other than `keep_tab_id` until `guard.tabs.len() <= max_tabs`,
/// returning `(tab_id, entry)` pairs so callers can dispose WebViews and notify the frontend.
pub(super) fn pop_excess_lru_tabs_to(
    guard: &mut BrowserPreviewState,
    keep_tab_id: &str,
    max_tabs: usize,
) -> Vec<(String, BrowserTabEntry)> {
    let mut evicted = Vec::new();
    while guard.tabs.len() > max_tabs {
        let Some(victim_key) = guard
            .tabs
            .iter()
            .filter(|(id, _)| id.as_str() != keep_tab_id)
            .min_by_key(|(_, entry)| entry.last_used_seq)
            .map(|(id, _)| id.clone())
        else {
            break;
        };
        if let Some(entry) = guard.tabs.remove(&victim_key) {
            evicted.push((victim_key, entry));
        }
    }
    evicted
}

/// Releases `in_flight_labels` only after creation installs or any cancellation/stale close finishes.
pub(super) struct InFlightLabelGuard {
    pub(super) state: Arc<Mutex<BrowserPreviewState>>,
    pub(super) label: String,
    pub(super) armed: bool,
}

impl Drop for InFlightLabelGuard {
    fn drop(&mut self) {
        if !self.armed {
            return;
        }
        let mut guard = self.state.lock().expect("browser preview lock poisoned");
        guard.in_flight_labels.remove(&self.label);
    }
}

/// RAII guard releasing a reserved `creating` slot if `navigate` drops mid-await.
pub(super) struct CreationSlotGuard {
    pub(super) state: Arc<Mutex<BrowserPreviewState>>,
    pub(super) tab_id: String,
    pub(super) create_gen: u64,
    pub(super) armed: bool,
}

impl Drop for CreationSlotGuard {
    fn drop(&mut self) {
        if !self.armed {
            return;
        }
        let mut guard = self.state.lock().expect("browser preview lock poisoned");
        if guard.creating.get(&self.tab_id) == Some(&self.create_gen) {
            guard.creating.remove(&self.tab_id);
            guard.pending_creation_bounds.remove(&self.tab_id);
        }
    }
}
