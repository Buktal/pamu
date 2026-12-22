//! Lightweight credential change watcher for configured Codex instances (`auth.json`).
//! Tracks metadata-only fingerprints (`exists`, `size`, `modified_nanos`) across each instance's
//! resolved `CODEX_HOME` / `shadowHomePath`, invalidates cached runtime catalogs on changes,
//! and emits `pamu://provider-auth-changed` to prompt frontend re-probing with clean exit shutdown.

use std::{
    collections::{HashMap, HashSet},
    path::PathBuf,
    sync::{Arc, Mutex},
    time::Duration,
};

use pamu_adapters::{
    CodexAuthFileFingerprint, fingerprint_codex_auth_file, resolve_codex_auth_file_path,
};
use pamu_agent_runtime::AgentRuntime;
pub use pamu_agent_runtime::host_contracts::{
    PROVIDER_AUTH_CHANGED_EVENT, ProviderAuthChangedEvent as ProviderAuthChangedPayload,
};
use pamu_provider_api::{ProviderDriverKind, ProviderLaunchSpec};
use tauri::{AppHandle, Emitter};
use tokio::sync::watch;

use crate::{host_store::settings::SettingsStore, lifecycle::MAIN_WINDOW};

/// Interval between lightweight metadata-only fingerprint checks (zero busy-polling).
const WATCH_POLL_INTERVAL: Duration = Duration::from_secs(3);

/// Pure metadata-fingerprint tracker comparing each Codex instance's `auth.json` across ticks.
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

/// Collects `(instance_id, auth_json_path)` targets for all enabled Codex instances in settings.
fn collect_codex_targets(settings: &SettingsStore) -> Vec<(String, PathBuf)> {
    settings
        .current()
        .provider_instances
        .into_values()
        .filter(|inst| inst.enabled && inst.driver == ProviderDriverKind::Codex)
        .filter_map(|inst| {
            let launch_spec = ProviderLaunchSpec {
                provider: "codex".into(),
                instance_id: Some(inst.id.clone()),
                driver_config: Some(inst.config),
                ..ProviderLaunchSpec::default()
            };
            let env_pairs: Vec<(String, String)> = inst
                .environment
                .into_iter()
                .filter_map(|entry| Some((entry.name, entry.value?)))
                .collect();
            let auth_path = resolve_codex_auth_file_path(&launch_spec, &env_pairs)?;
            Some((inst.id, auth_path))
        })
        .collect()
}

/// Managed desktop host handle owning the background Codex credential watcher lifecycle.
pub struct CodexAuthWatcher {
    shutdown: Mutex<Option<watch::Sender<bool>>>,
}

impl CodexAuthWatcher {
    /// Starts the background Codex credential watcher tied to `settings` and `runtime`.
    pub fn start(app: AppHandle, settings: Arc<SettingsStore>, runtime: AgentRuntime) -> Self {
        let (tx, mut rx) = watch::channel(false);
        tauri::async_runtime::spawn(async move {
            let mut tracker = CodexAuthTracker::default();
            // Seed initial fingerprints so startup does not emit spurious change events.
            let initial_targets = collect_codex_targets(&settings);
            let _ = tracker.poll_changes(&initial_targets);

            let mut ticker = tokio::time::interval(WATCH_POLL_INTERVAL);
            ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
            ticker.tick().await;

            loop {
                tokio::select! {
                    changed = rx.changed() => {
                        if changed.is_err() || *rx.borrow() {
                            break;
                        }
                    }
                    _ = ticker.tick() => {
                        let targets = collect_codex_targets(&settings);
                        let changed_ids = tracker.poll_changes(&targets);
                        for instance_id in changed_ids {
                            runtime.invalidate_provider_catalog(Some(&instance_id)).await;
                            let _ = app.emit_to(
                                MAIN_WINDOW,
                                PROVIDER_AUTH_CHANGED_EVENT,
                                ProviderAuthChangedPayload {
                                    instance_id,
                                    driver: "codex".into(),
                                },
                            );
                        }
                    }
                }
            }
        });
        Self {
            shutdown: Mutex::new(Some(tx)),
        }
    }

    /// Signals the background Codex credential watcher task to exit cleanly during host shutdown.
    pub fn stop(&self) {
        if let Some(tx) = self.shutdown.lock().expect("lock poisoned").take() {
            let _ = tx.send(true);
        }
    }
}
