//! Background scheduler that periodically archives inactive, unpinned, idle threads
//! when `autoArchiveEnabled` is turned on in desktop settings. Never triggered by UI reads or clicks.

use std::{sync::Arc, time::Duration};

use pamu_agent_runtime::{
    AgentRuntime, RuntimeError,
    diagnostics::{self, stage},
    host_contracts::{
        AUTO_ARCHIVE_SCAN_INTERVAL_MS, AUTO_ARCHIVE_STARTUP_DELAY_MS, ThreadsAutoArchivedEvent,
    },
    now_epoch_millis,
};
use tauri::{AppHandle, Manager};
use tauri_specta::Event;
use tokio::{sync::Notify, time::MissedTickBehavior};
use uuid::Uuid;

use crate::{
    host::DesktopHost, host_store::settings::SettingsStore,
    ipc::events::ThreadsAutoArchivedPushEvent, lifecycle::MAIN_WINDOW,
};

const MILLIS_PER_DAY: i64 = 86_400_000;

/// Host-owned background handle allowing settings updates to wake an immediate rescan.
#[derive(Clone)]
pub struct AutoArchiveScheduler {
    trigger: Arc<Notify>,
}

/// Executes one auto-archive sweep using the latest persisted settings snapshot.
pub(super) async fn run_auto_archive_pass(
    settings: &SettingsStore,
    runtime: &AgentRuntime,
    now_ms: i64,
) -> Result<Vec<Uuid>, RuntimeError> {
    let current = settings.current();
    if !current.auto_archive_enabled {
        return Ok(Vec::new());
    }
    let retention_ms = i64::from(current.auto_archive_after_days).saturating_mul(MILLIS_PER_DAY);
    let cutoff_ms = now_ms.saturating_sub(retention_ms);
    let archived = runtime.auto_archive_inactive_threads(cutoff_ms).await?;
    Ok(archived.into_iter().map(|thread| thread.id).collect())
}

impl AutoArchiveScheduler {
    /// Starts the tracked periodic auto-archive background loop and returns its trigger handle.
    pub fn start(app: AppHandle, settings: Arc<SettingsStore>, runtime: AgentRuntime) -> Self {
        let trigger = Arc::new(Notify::new());
        let loop_trigger = Arc::clone(&trigger);
        let task_app = app.clone();
        let host = app.state::<DesktopHost>();
        let shutdown = host.exit.shutdown_token();

        host.exit.track_background_task(async move {
            tokio::select! {
                _ = shutdown.cancelled() => return,
                _ = tokio::time::sleep(Duration::from_millis(AUTO_ARCHIVE_STARTUP_DELAY_MS)) => {}
                _ = loop_trigger.notified() => {}
            }
            Self::run_and_emit(&task_app, &settings, &runtime).await;

            let mut interval =
                tokio::time::interval(Duration::from_millis(AUTO_ARCHIVE_SCAN_INTERVAL_MS));
            interval.set_missed_tick_behavior(MissedTickBehavior::Delay);
            // Consume the immediate first tick since the startup pass already ran above.
            interval.tick().await;

            loop {
                tokio::select! {
                    _ = shutdown.cancelled() => break,
                    _ = interval.tick() => {}
                    _ = loop_trigger.notified() => {}
                }
                Self::run_and_emit(&task_app, &settings, &runtime).await;
            }
        });

        Self { trigger }
    }

    /// Wakes the background loop to execute a fresh sweep after settings change.
    pub fn trigger_scan(&self) {
        self.trigger.notify_one();
    }

    /// Runs one sweep pass, logging failures without stopping the loop, and notifies the main window.
    async fn run_and_emit(app: &AppHandle, settings: &SettingsStore, runtime: &AgentRuntime) {
        match run_auto_archive_pass(settings, runtime, now_epoch_millis()).await {
            Ok(thread_ids) if !thread_ids.is_empty() => {
                let _ = ThreadsAutoArchivedPushEvent(ThreadsAutoArchivedEvent { thread_ids })
                    .emit_to(app, MAIN_WINDOW);
            }
            Ok(_) => {}
            Err(_) => {
                diagnostics::failure(stage::STORAGE, "后台自动归档扫描失败");
            }
        }
    }
}
