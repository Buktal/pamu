//! Event-driven credential change watcher for configured Codex instances (`auth.json`).
//! Uses `notify-debouncer-full` and `CancellationToken` (zero polling sleeps, zero full
//! `DesktopSettings` clones) to watch each enabled Codex instance's resolved `CODEX_HOME` /
//! `shadowHomePath`, invalidate cached runtime catalogs on changes, and emit
//! `pamu://provider-auth-changed`.

use std::{
    collections::{HashMap, HashSet},
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};

use notify_debouncer_full::{
    DebounceEventResult, new_debouncer,
    notify::{self, RecursiveMode},
};
use pamu_adapters::{
    CodexAuthFileFingerprint, fingerprint_codex_auth_file, resolve_codex_auth_file_path,
};
pub use pamu_agent_runtime::host_contracts::ProviderAuthChangedEvent as ProviderAuthChangedPayload;
use pamu_agent_runtime::{
    AgentRuntime,
    diagnostics::{self, stage},
};
use pamu_provider_api::{ProviderKind, ProviderLaunchSpec};
use tauri::{AppHandle, Manager};
use tauri_specta::Event;
use tokio::sync::Notify;
use tokio_util::sync::CancellationToken;

use crate::{
    host::DesktopHost, host_store::settings::SettingsStore,
    ipc::events::ProviderAuthChangedPushEvent, lifecycle::MAIN_WINDOW,
};

/// Debounce quiet window for native filesystem notifications on Codex credential directories.
const AUTH_WATCH_DEBOUNCE: Duration = Duration::from_millis(300);

/// Pure metadata-fingerprint tracker comparing each Codex instance's `auth.json` across events.
#[derive(Default)]
pub struct CodexAuthTracker {
    fingerprints: HashMap<String, (PathBuf, CodexAuthFileFingerprint)>,
}

impl CodexAuthTracker {
    /// Scans all provided `(instance_id, auth_json_path)` pairs and returns instance IDs whose
    /// `auth.json` file was created, modified, or deleted since the previous scan.
    pub fn poll_changes(&mut self, targets: &[(String, PathBuf)]) -> Vec<String> {
        let mut changed = Vec::new();
        let active_ids: HashSet<&str> = targets.iter().map(|(id, _)| id.as_str()).collect();
        self.fingerprints
            .retain(|id, _| active_ids.contains(id.as_str()));

        for (instance_id, auth_path) in targets {
            let current = fingerprint_codex_auth_file(auth_path);
            match self.fingerprints.get_mut(instance_id) {
                Some((prev_path, prev_fp)) => {
                    if prev_path != auth_path {
                        *prev_path = auth_path.clone();
                        *prev_fp = current;
                    } else if *prev_fp != current {
                        *prev_fp = current;
                        changed.push(instance_id.clone());
                    }
                }
                None => {
                    self.fingerprints
                        .insert(instance_id.clone(), (auth_path.clone(), current));
                }
            }
        }
        changed
    }
}

/// Projects `(instance_id, auth_json_path)` targets for enabled Codex instances without cloning `DesktopSettings`.
fn collect_codex_targets(settings: &SettingsStore) -> Vec<(String, PathBuf)> {
    settings.with_current(|current| {
        current
            .provider_instances
            .values()
            .filter(|inst| inst.enabled && inst.provider_kind == ProviderKind::Codex)
            .filter_map(|inst| {
                let launch_spec = ProviderLaunchSpec {
                    provider: "codex".into(),
                    instance_id: Some(inst.id.clone()),
                    provider_config: Some(inst.config.clone()),
                    ..ProviderLaunchSpec::default()
                };
                let env_pairs: Vec<(String, String)> = inst
                    .environment
                    .iter()
                    .filter_map(|entry| Some((entry.name.clone(), entry.value.clone()?)))
                    .collect();
                let auth_path = resolve_codex_auth_file_path(&launch_spec, &env_pairs)?;
                Some((inst.id.clone(), auth_path))
            })
            .collect()
    })
}

/// Resolves the deepest existing directory ancestor for `auth_path` so watches work even before
/// a configured `CODEX_HOME` directory is created on disk.
fn resolve_watch_dir(auth_path: &Path) -> Option<PathBuf> {
    let mut candidate = auth_path.parent()?;
    while !candidate.exists() {
        candidate = candidate.parent()?;
    }
    Some(candidate.to_path_buf())
}

/// Synchronizes native filesystem watches to match the exact set of Codex credential directories.
fn sync_watch_dirs<T: notify::Watcher, C: notify_debouncer_full::FileIdCache>(
    debouncer: &mut notify_debouncer_full::Debouncer<T, C>,
    watched: &mut HashSet<PathBuf>,
    targets: &[(String, PathBuf)],
) {
    let desired: HashSet<PathBuf> = targets
        .iter()
        .filter_map(|(_, auth_path)| resolve_watch_dir(auth_path))
        .collect();
    for stale in watched.difference(&desired).cloned().collect::<Vec<_>>() {
        let _ = debouncer.unwatch(&stale);
        watched.remove(&stale);
    }
    for dir in desired.difference(watched).cloned().collect::<Vec<_>>() {
        if debouncer.watch(&dir, RecursiveMode::NonRecursive).is_ok() {
            watched.insert(dir);
        }
    }
}

/// Managed desktop host handle owning the event-driven Codex credential watcher lifecycle.
pub struct CodexAuthWatcher {
    shutdown: CancellationToken,
    refresh: Arc<Notify>,
}

impl CodexAuthWatcher {
    /// Starts the `notify-debouncer-full` Codex credential watcher tracked by `ExitCoordinator`.
    pub fn start(app: AppHandle, settings: Arc<SettingsStore>, runtime: AgentRuntime) -> Self {
        let host = app.state::<DesktopHost>();
        let shutdown = host.exit.shutdown_token().child_token();
        let refresh = Arc::new(Notify::new());
        let task_shutdown = shutdown.clone();
        let task_refresh = Arc::clone(&refresh);
        let task_app = app.clone();

        host.exit.track_background_task(async move {
            run_codex_auth_watch_loop(task_app, settings, runtime, task_shutdown, task_refresh)
                .await;
        });

        Self { shutdown, refresh }
    }

    /// Re-synchronizes watched `CODEX_HOME` directories after provider instance configuration changes.
    pub fn refresh_targets(&self) {
        self.refresh.notify_one();
    }

    /// Cancels the background Codex credential watcher task cleanly during host shutdown.
    pub fn stop(&self) {
        self.shutdown.cancel();
    }
}

/// Runs the native `notify-debouncer-full` event loop until cancelled.
async fn run_codex_auth_watch_loop(
    app: AppHandle,
    settings: Arc<SettingsStore>,
    runtime: AgentRuntime,
    shutdown: CancellationToken,
    refresh: Arc<Notify>,
) {
    let fs_wake = Arc::new(Notify::new());
    let callback_wake = Arc::clone(&fs_wake);
    let Ok(mut debouncer) = new_debouncer(
        AUTH_WATCH_DEBOUNCE,
        None,
        move |result: DebounceEventResult| {
            if result.is_ok() {
                callback_wake.notify_one();
            }
        },
    ) else {
        diagnostics::failure(stage::PROVIDER, "无法启动 Codex 认证文件监听服务");
        return;
    };

    let mut tracker = CodexAuthTracker::default();
    let mut watched_dirs = HashSet::new();
    let initial_targets = collect_codex_targets(&settings);
    let _ = tracker.poll_changes(&initial_targets);
    sync_watch_dirs(&mut debouncer, &mut watched_dirs, &initial_targets);

    loop {
        tokio::select! {
            _ = shutdown.cancelled() => break,
            _ = refresh.notified() => {
                let targets = collect_codex_targets(&settings);
                sync_watch_dirs(&mut debouncer, &mut watched_dirs, &targets);
                let _ = tracker.poll_changes(&targets);
            }
            _ = fs_wake.notified() => {
                let targets = collect_codex_targets(&settings);
                sync_watch_dirs(&mut debouncer, &mut watched_dirs, &targets);
                let changed_ids = tracker.poll_changes(&targets);
                for instance_id in changed_ids {
                    runtime.invalidate_provider_catalog(Some(&instance_id)).await;
                    let _ = ProviderAuthChangedPushEvent(ProviderAuthChangedPayload {
                        instance_id,
                        provider_kind: "codex".into(),
                    })
                    .emit_to(&app, MAIN_WINDOW);
                }
            }
        }
    }
}
