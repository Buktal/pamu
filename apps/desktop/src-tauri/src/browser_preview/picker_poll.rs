//! Asynchronous polling loop for the injected cross-origin DOM element picker and IPC event dispatch.

use std::{
    sync::{Arc, Mutex},
    time::Duration,
};

use pamu_agent_runtime::host_contracts::BrowserPreviewEventPayload;
use tauri::{AppHandle, Webview};
use tauri_specta::Event;
use tokio::sync::oneshot;

use super::{
    BrowserPreviewState,
    picker_script::{
        CANCEL_ELEMENT_PICKER_SCRIPT, POLL_ELEMENT_PICKER_SCRIPT, PickerPollStatus,
        parse_picker_poll_output,
    },
};
use crate::{ipc::events::BrowserPreviewPushEvent, lifecycle::MAIN_WINDOW};

const PICKER_POLL_INTERVAL: Duration = Duration::from_millis(75);
const PICKER_MAX_POLL_TICKS: usize = 4_000;

/// Polls the injected element picker via `eval_with_callback` until picked, cancelled, or timed out.
pub(super) async fn poll_element_picker(
    state: Arc<Mutex<BrowserPreviewState>>,
    app_handle: AppHandle,
    tab_id: String,
    webview: Webview,
    picker_gen: u64,
) {
    for _ in 0..PICKER_MAX_POLL_TICKS {
        tokio::time::sleep(PICKER_POLL_INTERVAL).await;
        if !is_picker_gen_active(&state, &tab_id, picker_gen) {
            return;
        }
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
                if claim_active_picker_completion(&state, &tab_id, picker_gen) {
                    emit_browser_event(
                        &app_handle,
                        BrowserPreviewEventPayload::ElementPicked { tab_id, element },
                    );
                }
                return;
            }
            Some(PickerPollStatus::Cancelled) | None => {
                if claim_active_picker_completion(&state, &tab_id, picker_gen) {
                    let _ = webview.eval(CANCEL_ELEMENT_PICKER_SCRIPT);
                    emit_browser_event(
                        &app_handle,
                        BrowserPreviewEventPayload::PickerCancelled { tab_id },
                    );
                }
                return;
            }
        }
    }
    if claim_active_picker_completion(&state, &tab_id, picker_gen) {
        let _ = webview.eval(CANCEL_ELEMENT_PICKER_SCRIPT);
        emit_browser_event(
            &app_handle,
            BrowserPreviewEventPayload::PickerCancelled { tab_id },
        );
    }
}

/// Returns true only while `picker_gen` still owns the active element-picker session for `tab_id`.
fn is_picker_gen_active(state: &Mutex<BrowserPreviewState>, tab_id: &str, picker_gen: u64) -> bool {
    let guard = state.lock().expect("browser preview lock poisoned");
    guard
        .tabs
        .get(tab_id)
        .is_some_and(|entry| entry.picker_gen == picker_gen)
}

/// Atomically claims completion and clears the poll abort handle only if `picker_gen` is still active.
fn claim_active_picker_completion(
    state: &Mutex<BrowserPreviewState>,
    tab_id: &str,
    picker_gen: u64,
) -> bool {
    let mut guard = state.lock().expect("browser preview lock poisoned");
    if let Some(entry) = guard.tabs.get_mut(tab_id)
        && entry.picker_gen == picker_gen
    {
        entry.picker_poll_abort = None;
        return true;
    }
    false
}

/// Emits a typed `BrowserPreviewPushEvent` solely to the primary `"main"` window.
pub(super) fn emit_browser_event(app_handle: &AppHandle, payload: BrowserPreviewEventPayload) {
    let _ = BrowserPreviewPushEvent(payload).emit_to(app_handle, MAIN_WINDOW);
}
