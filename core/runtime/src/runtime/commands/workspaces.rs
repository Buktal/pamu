//! Provider availability probing and local workspace registration, listing, relocation, and removal.

use std::path::PathBuf;

use pamu_provider_api::{ProviderAdapter, ProviderCapabilities, ProviderUnavailableKind};
use uuid::Uuid;

use crate::{
    RuntimeCoreError, RuntimeError, diagnostics,
    model::{
        MAX_PROVIDER_INSTANCES, PermissionMode, ProviderAuthStatus, ProviderSettings,
        ProviderStatus, Workspace,
    },
    storage::StoredWorkspace,
    support::now_epoch_millis,
    workspace::{canonicalize_local_workspace, inspect_workspace},
};

use super::super::{
    AgentRuntime, catalog::effective_config_fingerprint, state::RuntimeInner, state::State,
};

impl AgentRuntime {
    /// Resolves `instance_id` via the runtime instance resolver and probes its availability, auth, and capabilities.
    pub async fn probe_instance(&self, instance_id: &str) -> Result<ProviderStatus, RuntimeError> {
        let resolved = self.inner.instance_resolver.resolve_instance(instance_id)?;
        self.probe_resolved(resolved.runtime_settings).await
    }

    /// Preserves the probe result and attaches a diagnostic identifier to an unavailable provider.
    pub async fn probe(&self, settings: ProviderSettings) -> Result<ProviderStatus, RuntimeError> {
        let effective = self.hydrate_settings_if_resolved(settings)?;
        self.probe_resolved(effective).await
    }

    /// Executes an adapter-native authentication flow (e.g. ACP `authenticate(methodId)`) for
    /// `instance_id`, holding the foreground preemption guard and invalidating catalog cache on success.
    pub async fn authenticate_provider_instance(
        &self,
        instance_id: &str,
        method_id: &str,
    ) -> Result<ProviderAuthStatus, RuntimeError> {
        let resolved = self.inner.instance_resolver.resolve_instance(instance_id)?;
        let secret_values = resolved.runtime_settings.runtime.secret_values.clone();
        let adapter = self.provider(&resolved.runtime_settings.provider)?;
        let _fg = self
            .inner
            .probe_coordinator
            .begin_foreground(resolved.runtime_settings.effective_instance_id());
        match adapter
            .authenticate(method_id.trim().to_string(), resolved.runtime_settings)
            .await
        {
            Ok(auth) => {
                self.invalidate_provider_catalog(Some(instance_id)).await;
                Ok(auth)
            }
            Err(err) => {
                let scrubbed = crate::redaction::redact_secrets_with_values(&err, &secret_values);
                Err(RuntimeError::Core(RuntimeCoreError::ProviderAuthFailed(
                    scrubbed,
                )))
            }
        }
    }

    /// Probes an adapter using already-hydrated runtime settings, respecting foreground startup
    /// preemption and scrubbing any active secret values from errors.
    async fn probe_resolved(
        &self,
        settings: ProviderSettings,
    ) -> Result<ProviderStatus, RuntimeError> {
        let instance_key = settings.effective_instance_id().to_string();
        let fingerprint = effective_config_fingerprint(&settings);
        let Some(mut ticket) = self
            .inner
            .probe_coordinator
            .try_begin_background_probe(&instance_key)
        else {
            return Ok(ProviderStatus::unavailable_kind(
                ProviderUnavailableKind::Other,
                "前台会话正在启动，已暂停同实例后台探活",
            ));
        };

        let secret_values = settings.runtime.secret_values.clone();
        let settings_for_quota = settings.clone();
        let provider = self.provider(&settings.provider)?;
        let probe_fut = provider.probe(settings);
        let mut was_preempted = false;
        let mut status = tokio::select! {
            biased;
            _ = ticket.preempted() => {
                was_preempted = true;
                ProviderStatus::unavailable_kind(
                    ProviderUnavailableKind::Other,
                    "前台会话已优先启动，后台探活已自动让路",
                )
            }
            result = probe_fut => result,
        };
        if matches!(status, ProviderStatus::Available { .. }) {
            let quota_fut = provider.refresh_quota_windows(settings_for_quota);
            let refreshed = tokio::select! {
                biased;
                _ = ticket.preempted() => None,
                result = quota_fut => result,
            };
            if let Some(windows) = refreshed
                && !windows.is_empty()
            {
                self.inner
                    .record_instance_quota_windows(&instance_key, windows, true);
            }
        }
        if let ProviderStatus::Unavailable { reason, .. } = &mut status {
            let scrubbed = crate::redaction::redact_secrets_with_values(reason, &secret_values);
            let id = diagnostics::failure(diagnostics::stage::PROVIDER, "Provider 探测不可用");
            *reason = diagnostics::numbered_message(scrubbed, id);
        }
        let mut probes = self.inner.instance_probes.write().expect("lock poisoned");
        let existing = probes.get(&instance_key);
        let (capabilities, config_fingerprint) = if was_preempted {
            (
                existing.and_then(|entry| entry.capabilities),
                existing.and_then(|entry| entry.config_fingerprint.clone()),
            )
        } else {
            match &status {
                ProviderStatus::Available { capabilities, .. } => (*capabilities, fingerprint),
                ProviderStatus::Unavailable { .. } => (None, fingerprint),
            }
        };
        let cached_probe = match &status {
            ProviderStatus::Available { .. } => super::super::state::CachedInstanceProbe {
                available: true,
                unavailable_kind: None,
                status_message: None,
                capabilities,
                config_fingerprint,
                probed_at_ms: now_epoch_millis(),
            },
            ProviderStatus::Unavailable { kind, reason, .. } => {
                super::super::state::CachedInstanceProbe {
                    available: false,
                    unavailable_kind: Some(*kind),
                    status_message: Some(reason.clone()),
                    capabilities,
                    config_fingerprint,
                    probed_at_ms: now_epoch_millis(),
                }
            }
        };
        insert_bounded_instance_probe(&mut probes, instance_key, cached_probe);
        Ok(status)
    }

    /// Returns previously probe-negotiated or live-session capabilities for `settings` when config matches.
    pub(in crate::runtime) fn cached_probe_capabilities(
        &self,
        settings: &ProviderSettings,
    ) -> Option<ProviderCapabilities> {
        let instance_key = settings.effective_instance_id();
        let expected_fingerprint = effective_config_fingerprint(settings);
        let probes = self.inner.instance_probes.read().expect("lock poisoned");
        let entry = probes.get(instance_key)?;
        if entry.config_fingerprint != expected_fingerprint {
            return None;
        }
        entry.capabilities
    }

    /// Resolves effective capabilities for `thread_id` preferring active connection state, then
    /// matching probe cache, then the adapter's static baseline.
    pub(in crate::runtime) fn effective_thread_capabilities(
        &self,
        state: &State,
        thread_id: Uuid,
        runtime_settings: &ProviderSettings,
        provider: &dyn ProviderAdapter,
    ) -> ProviderCapabilities {
        state
            .connections
            .get(&thread_id)
            .and_then(|conn| conn.negotiated_capabilities)
            .or_else(|| self.cached_probe_capabilities(runtime_settings))
            .unwrap_or_else(|| provider.description().capabilities)
    }

    /// Lists all registered local workspaces enriched with live availability and Git branch metadata.
    pub async fn workspaces(&self) -> Result<Vec<Workspace>, RuntimeError> {
        let stored = self
            .inner
            .store
            .read(|store| store.list_workspaces())
            .await?;
        Ok(stored.into_iter().map(hydrate_workspace).collect())
    }

    /// Canonicalizes and registers a local workspace directory, deduplicating physical aliases.
    pub async fn register_workspace(&self, path: PathBuf) -> Result<Workspace, RuntimeError> {
        let canonical = canonicalize_local_workspace(&path)?;
        let now_ms = now_epoch_millis();
        let stored = self
            .inner
            .store
            .write(move |store| store.upsert_workspace(&canonical, now_ms))
            .await?;
        Ok(hydrate_workspace(stored))
    }

    /// Relocates a registered workspace and all of its threads to a new canonical local directory.
    pub async fn relocate_workspace(
        &self,
        workspace_id: Uuid,
        path: PathBuf,
    ) -> Result<Workspace, RuntimeError> {
        let canonical = canonicalize_local_workspace(&path)?;
        let now_ms = now_epoch_millis();
        let stored = self
            .inner
            .store
            .write(move |store| store.relocate_workspace(workspace_id, &canonical, now_ms))
            .await?;
        Ok(hydrate_workspace(stored))
    }

    /// Persists workspace-scoped default provider instance, model, and permission mode presets.
    pub async fn update_workspace_defaults(
        &self,
        workspace_id: Uuid,
        default_instance_id: Option<String>,
        default_model_id: Option<String>,
        default_permission_mode: Option<PermissionMode>,
    ) -> Result<Workspace, RuntimeError> {
        let normalized_instance = default_instance_id.and_then(|value| {
            let trimmed = value.trim();
            (!trimmed.is_empty()).then(|| trimmed.to_string())
        });
        let normalized_model = default_model_id.and_then(|value| {
            let trimmed = value.trim();
            (!trimmed.is_empty()).then(|| trimmed.to_string())
        });
        let stored = self
            .inner
            .store
            .write(move |store| {
                store.update_workspace_defaults(
                    workspace_id,
                    normalized_instance.as_deref(),
                    normalized_model.as_deref(),
                    default_permission_mode,
                )
            })
            .await?;
        Ok(hydrate_workspace(stored))
    }

    /// Removes a registered workspace from the recent list when it has no bound threads.
    pub async fn remove_workspace(&self, workspace_id: Uuid) -> Result<(), RuntimeError> {
        let (workspace_path, collected_refs) = self
            .inner
            .store
            .write(move |store| {
                let ws_path = store.workspace(workspace_id).ok().map(|ws| ws.path);
                let refs = store
                    .collect_workspace_checkpoint_refs(workspace_id)
                    .unwrap_or_default();
                store.remove_workspace(workspace_id)?;
                Ok((ws_path, refs))
            })
            .await?;
        if let Some(hook) = self.checkpoint_lifecycle_hook()
            && let Some(path) = workspace_path
        {
            hook.cleanup_workspace(path, collected_refs).await;
        }
        self.run_workspace_removed_hooks(workspace_id).await;
        Ok(())
    }
}

/// Inserts or updates a bounded entry in `probes`, evicting the oldest record at `MAX_PROVIDER_INSTANCES`.
fn insert_bounded_instance_probe(
    probes: &mut std::collections::HashMap<String, super::super::state::CachedInstanceProbe>,
    instance_key: String,
    entry: super::super::state::CachedInstanceProbe,
) {
    if !probes.contains_key(&instance_key)
        && probes.len() >= MAX_PROVIDER_INSTANCES
        && let Some(oldest_key) = probes
            .iter()
            .min_by_key(|(_, existing)| existing.probed_at_ms)
            .map(|(k, _)| k.clone())
    {
        probes.remove(&oldest_key);
    }
    probes.insert(instance_key, entry);
}

impl RuntimeInner {
    /// Updates cached negotiated capabilities when a live connection completes handshake or refinement.
    pub(in crate::runtime) fn record_negotiated_probe_capabilities(
        &self,
        settings: &ProviderSettings,
        capabilities: ProviderCapabilities,
    ) {
        let instance_key = settings.effective_instance_id().to_string();
        let fingerprint = effective_config_fingerprint(settings);
        let mut probes = self.instance_probes.write().expect("lock poisoned");
        if let Some(existing) = probes.get_mut(&instance_key) {
            existing.capabilities = Some(capabilities);
            existing.config_fingerprint = fingerprint;
            existing.probed_at_ms = now_epoch_millis();
            return;
        }
        insert_bounded_instance_probe(
            &mut probes,
            instance_key,
            super::super::state::CachedInstanceProbe {
                available: true,
                unavailable_kind: None,
                status_message: None,
                capabilities: Some(capabilities),
                config_fingerprint: fingerprint,
                probed_at_ms: now_epoch_millis(),
            },
        );
    }

    /// Clears cached negotiated capabilities for one instance ID (or all) when configuration changes.
    pub(in crate::runtime) fn invalidate_probe_capabilities(&self, instance_id: Option<&str>) {
        let mut probes = self.instance_probes.write().expect("lock poisoned");
        match instance_id.map(str::trim).filter(|id| !id.is_empty()) {
            Some(target) => {
                if let Some(entry) = probes.get_mut(target) {
                    entry.capabilities = None;
                    entry.config_fingerprint = None;
                }
            }
            None => {
                for entry in probes.values_mut() {
                    entry.capabilities = None;
                    entry.config_fingerprint = None;
                }
            }
        }
    }
}

/// Combines a persisted workspace record with live directory availability and Git metadata.
fn hydrate_workspace(stored: StoredWorkspace) -> Workspace {
    let probe = inspect_workspace(&stored.path);
    Workspace {
        id: stored.id,
        path: stored.path,
        name: stored.name,
        available: probe.available,
        is_git_repo: probe.is_git_repo,
        git_branch: probe.git_branch,
        last_opened_at: stored.last_opened_at,
        default_instance_id: stored.default_instance_id,
        default_model_id: stored.default_model_id,
        default_permission_mode: stored.default_permission_mode,
    }
}
