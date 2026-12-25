//! Provider availability probing and local workspace registration, listing, relocation, and removal.

use std::{path::PathBuf, sync::Arc};

use pamu_provider_api::{
    PermissionMode, ProviderAdapter, ProviderAuthStatus, ProviderCapabilities, ProviderDescription,
    ProviderLaunchSpec, ProviderStatus, ProviderUnavailableKind, ResolvedProviderLaunch,
};
use uuid::Uuid;

use crate::{
    RuntimeCoreError, RuntimeError, diagnostics,
    model::Workspace,
    storage::StoredWorkspace,
    support::now_epoch_millis,
    workspace::{canonicalize_local_workspace, identity_key_for_stored_path, inspect_workspace},
};

use crate::runtime::{
    AgentRuntime,
    catalog::effective_config_fingerprint,
    connection::{settle_drained_connection_subagents, teardown_provider_connection},
    state::State,
};

impl AgentRuntime {
    /// Lists all registered provider descriptions.
    pub fn providers(&self) -> Vec<ProviderDescription> {
        self.inner
            .providers
            .values()
            .map(|provider| provider.description())
            .collect()
    }

    /// Hydrates runtime secrets and `data_dir` via `instance_resolver` whenever an instance ID is present.
    pub(in crate::runtime) fn hydrate_launch_if_resolved(
        &self,
        spec: ProviderLaunchSpec,
    ) -> Result<ResolvedProviderLaunch, RuntimeError> {
        self.inner.instance_resolver.hydrate_launch(spec)
    }

    /// Resolves a registered provider adapter by identifier.
    pub(in crate::runtime) fn provider(
        &self,
        id: &str,
    ) -> Result<Arc<dyn ProviderAdapter>, RuntimeError> {
        self.inner.providers.get(id).cloned().ok_or_else(|| {
            RuntimeError::Core(crate::error::RuntimeCoreError::UnknownProvider(id.into()))
        })
    }

    /// Resolves `instance_id` via the runtime instance resolver and probes its availability, auth, and capabilities.
    pub async fn probe_instance(&self, instance_id: &str) -> Result<ProviderStatus, RuntimeError> {
        let resolved = self.inner.instance_resolver.resolve_instance(instance_id)?;
        self.probe_resolved(resolved.runtime_launch).await
    }

    /// Preserves the probe result and attaches a diagnostic identifier to an unavailable provider.
    pub async fn probe(&self, spec: ProviderLaunchSpec) -> Result<ProviderStatus, RuntimeError> {
        let effective = self.hydrate_launch_if_resolved(spec)?;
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
        let secret_values = resolved.runtime_launch.runtime.secret_values.clone();
        let adapter = self.provider(&resolved.runtime_launch.spec.provider)?;
        let _fg = self
            .inner
            .probe_coordinator
            .begin_foreground(resolved.runtime_launch.effective_instance_id());
        match adapter
            .authenticate(method_id.trim().to_string(), resolved.runtime_launch)
            .await
        {
            Ok(auth) => {
                self.invalidate_provider_catalog(Some(instance_id)).await;
                Ok(auth)
            }
            Err(err) => {
                let scrubbed =
                    crate::redaction::redact_secrets_with_values(&err.to_string(), &secret_values);
                Err(RuntimeError::Core(RuntimeCoreError::ProviderAuthFailed(
                    scrubbed,
                )))
            }
        }
    }

    /// Probes an adapter using an already-hydrated `ResolvedProviderLaunch`, respecting foreground
    /// startup preemption and scrubbing any active secret values from errors.
    async fn probe_resolved(
        &self,
        launch: ResolvedProviderLaunch,
    ) -> Result<ProviderStatus, RuntimeError> {
        let instance_key = launch.effective_instance_id().to_string();
        let fingerprint = effective_config_fingerprint(&launch);
        let Some(mut ticket) = self
            .inner
            .probe_coordinator
            .try_begin_background_probe(&instance_key)
        else {
            return Ok(ProviderStatus::unavailable_kind(
                ProviderUnavailableKind::Other,
                "前台线程正在启动，已暂停同实例后台探活",
            ));
        };

        let secret_values = launch.runtime.secret_values.clone();
        let launch_for_quota = launch.clone();
        let provider = self.provider(&launch.spec.provider)?;
        let probe_fut = provider.probe(launch);
        let mut was_preempted = false;
        let mut status = tokio::select! {
            biased;
            _ = ticket.preempted() => {
                was_preempted = true;
                ProviderStatus::unavailable_kind(
                    ProviderUnavailableKind::Other,
                    "前台线程已优先启动，后台探活已自动让路",
                )
            }
            result = probe_fut => result,
        };
        if was_preempted {
            return Ok(status);
        }
        if matches!(status, ProviderStatus::Available { .. }) {
            let quota_fut = provider.refresh_quota_windows(launch_for_quota);
            let refreshed = tokio::select! {
                biased;
                _ = ticket.preempted() => None,
                result = quota_fut => result,
            };
            if let Some(windows) = refreshed
                && !windows.is_empty()
            {
                self.inner
                    .usage
                    .record_instance_quota_windows(&instance_key, windows, true);
            }
        }
        if let ProviderStatus::Unavailable { reason, .. } = &mut status {
            let scrubbed = crate::redaction::redact_secrets_with_values(reason, &secret_values);
            let id = diagnostics::failure(diagnostics::stage::PROVIDER, "Provider 探测不可用");
            *reason = diagnostics::numbered_message(scrubbed, id);
        }
        self.inner
            .usage
            .record_probe_result(instance_key, &status, fingerprint);
        Ok(status)
    }

    /// Returns previously probe-negotiated or live-session capabilities for `launch` when config matches.
    pub(in crate::runtime) fn cached_probe_capabilities(
        &self,
        launch: &ResolvedProviderLaunch,
    ) -> Option<ProviderCapabilities> {
        let instance_key = launch.effective_instance_id();
        let expected_fingerprint = effective_config_fingerprint(launch);
        self.inner
            .usage
            .cached_probe_capabilities(instance_key, expected_fingerprint.as_deref())
    }

    /// Resolves effective capabilities for `thread_id` preferring active connection state, then
    /// matching probe cache, then the adapter's static baseline.
    pub(in crate::runtime) fn effective_thread_capabilities(
        &self,
        state: &State,
        thread_id: Uuid,
        runtime_launch: &ResolvedProviderLaunch,
        provider: &dyn ProviderAdapter,
    ) -> ProviderCapabilities {
        state
            .connections
            .get(&thread_id)
            .and_then(|conn| conn.negotiated_capabilities)
            .or_else(|| self.cached_probe_capabilities(runtime_launch))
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
        self.ensure_not_shutting_down().await?;
        let canonical = canonicalize_local_workspace(&path)?;
        let now_ms = now_epoch_millis();
        let stored = self
            .inner
            .store
            .write(move |store| store.upsert_workspace(&canonical, now_ms))
            .await?;
        Ok(hydrate_workspace(stored))
    }

    /// Relocates a registered workspace and all of its threads to a new canonical local directory,
    /// invalidating stale watchers, file/catalog/extension caches, and idle old-path connections.
    pub async fn relocate_workspace(
        &self,
        workspace_id: Uuid,
        path: PathBuf,
    ) -> Result<Workspace, RuntimeError> {
        self.ensure_not_shutting_down().await?;
        let canonical = canonicalize_local_workspace(&path)?;
        let now_ms = now_epoch_millis();
        let (old_path, stored) = self
            .inner
            .store
            .write(move |store| {
                let previous = store.workspace(workspace_id)?.path;
                let updated = store.relocate_workspace(workspace_id, &canonical, now_ms)?;
                Ok((previous, updated))
            })
            .await?;
        self.cleanup_after_workspace_relocate(workspace_id, stored.id, &old_path)
            .await;
        Ok(hydrate_workspace(stored))
    }

    /// Tears down stale watchers, caches, and idle provider connections bound to `old_path`.
    async fn cleanup_after_workspace_relocate(
        &self,
        source_workspace_id: Uuid,
        surviving_workspace_id: Uuid,
        old_path: &std::path::Path,
    ) {
        self.run_workspace_removed_hooks(source_workspace_id).await;
        if surviving_workspace_id != source_workspace_id {
            self.run_workspace_removed_hooks(surviving_workspace_id)
                .await;
        }
        self.inner
            .catalog_cache
            .lock()
            .expect("lock poisoned")
            .invalidate_workspace(old_path);
        self.inner.extensions.invalidate_discovery_cache();

        let (_, old_key, _) = identity_key_for_stored_path(&old_path.to_string_lossy());
        let stale_connections = {
            let mut state = self.inner.state.lock().await;
            if surviving_workspace_id != source_workspace_id {
                for (_, meta) in state.thread_meta.iter_mut() {
                    if meta.workspace_id == Some(source_workspace_id) {
                        meta.workspace_id = Some(surviving_workspace_id);
                    }
                }
            }
            let matching_ids: Vec<(Uuid, bool)> = state
                .connections
                .iter()
                .filter(|(_, conn)| {
                    identity_key_for_stored_path(&conn.workspace.to_string_lossy()).1 == old_key
                })
                .map(|(&thread_id, _)| (thread_id, state.is_connection_idle(thread_id)))
                .collect();
            let mut removed = Vec::new();
            for (thread_id, is_idle) in matching_ids {
                if is_idle {
                    let drained = state.drain_connection_subagents(thread_id);
                    if let Some(conn) = state.connections.remove(&thread_id) {
                        removed.push((thread_id, conn.commands, conn.closed, drained));
                    }
                } else if let Some(conn) = state.connections.get_mut(&thread_id) {
                    conn.needs_restart = true;
                }
            }
            removed
        };
        let now_ms = now_epoch_millis();
        for (thread_id, commands, closed, drained) in stale_connections {
            settle_drained_connection_subagents(&self.inner, thread_id, drained, now_ms).await;
            self.inner
                .task_tracker
                .spawn(teardown_provider_connection(None, commands, closed));
        }
    }

    /// Persists workspace-scoped default provider instance, model, and permission mode presets.
    pub async fn update_workspace_defaults(
        &self,
        workspace_id: Uuid,
        default_instance_id: Option<String>,
        default_model_id: Option<String>,
        default_permission_mode: Option<PermissionMode>,
    ) -> Result<Workspace, RuntimeError> {
        self.ensure_not_shutting_down().await?;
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
        self.ensure_not_shutting_down().await?;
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
