//! Provider availability probing and local workspace registration, listing, relocation, and removal.

use std::{path::PathBuf, sync::Arc};

use pamu_provider_api::{
    PermissionMode, ProviderAdapter, ProviderAuthStatus, ProviderCapabilities, ProviderDescription,
    ProviderLaunchSpec, ProviderStatus, ProviderUnavailableKind, ResolvedProviderLaunch,
};
use uuid::Uuid;

use crate::{
    RuntimeCoreError, RuntimeError, diagnostics,
    host_contracts::ThreadActivityStatus,
    model::{ThreadChange, Workspace, WorkspaceRemovePreview},
    storage::StoredWorkspace,
    support::now_epoch_millis,
    workspace::{canonicalize_local_workspace, identity_key_for_stored_path, inspect_workspace},
};

use crate::runtime::{
    AgentRuntime,
    catalog::effective_config_fingerprint,
    commands::thread_delete::{
        DeletingThreadsGuard, clear_transient_thread_state_for_delete,
        delete_attachment_dirs_off_lock, finalize_deleted_threads_in_state,
    },
    connection::teardown_provider_connection,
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

    /// Persists an explicit user-arranged workspace order and returns the hydrated list.
    pub async fn reorder_workspaces(
        &self,
        workspace_ids: Vec<Uuid>,
    ) -> Result<Vec<Workspace>, RuntimeError> {
        self.ensure_not_shutting_down().await?;
        let stored = self
            .inner
            .store
            .write(move |store| store.reorder_workspaces(&workspace_ids))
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
            let matching_ids: Vec<Uuid> = state
                .connections
                .iter()
                .filter(|(_, conn)| {
                    identity_key_for_stored_path(&conn.workspace.to_string_lossy()).1 == old_key
                })
                .map(|(&thread_id, _)| thread_id)
                .collect();
            matching_ids
                .into_iter()
                .map(|thread_id| state.detach_connection(thread_id))
                .collect::<Vec<_>>()
        };
        let now_ms = now_epoch_millis();
        for detached in stale_connections {
            detached
                .settle_and_teardown(&self.inner, now_ms, true)
                .await;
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

    /// Persists the workspace-level preference controlling automatic worktree setup script execution.
    pub async fn set_workspace_auto_run_worktree_setup(
        &self,
        workspace_id: Uuid,
        auto_run_worktree_setup: bool,
    ) -> Result<Workspace, RuntimeError> {
        self.ensure_not_shutting_down().await?;
        let stored = self
            .inner
            .store
            .write(move |store| {
                store
                    .update_workspace_auto_run_worktree_setup(workspace_id, auto_run_worktree_setup)
            })
            .await?;
        Ok(hydrate_workspace(stored))
    }

    /// Reads whether automatic worktree setup execution is enabled for `workspace_id` without probing Git.
    pub(crate) async fn workspace_auto_run_worktree_setup(&self, workspace_id: Uuid) -> bool {
        self.inner
            .store
            .read(move |store| Ok(store.workspace(workspace_id)?.auto_run_worktree_setup))
            .await
            .unwrap_or(false)
    }

    /// Reads persisted local workspace script overrides and repo script trust flag without probing Git.
    pub(crate) async fn workspace_script_prefs(
        &self,
        workspace_id: Uuid,
    ) -> Result<(Vec<crate::worktrees::WorkspaceScriptDefinition>, bool), RuntimeError> {
        self.inner
            .store
            .read(move |store| {
                let ws = store.workspace(workspace_id)?;
                Ok((
                    ws.local_scripts,
                    ws.trusted_repo_scripts || ws.auto_run_worktree_setup,
                ))
            })
            .await
    }

    /// Validates and persists local workspace script overrides in SQLite without touching Git files.
    pub async fn save_workspace_local_scripts(
        &self,
        workspace_id: Uuid,
        scripts: Vec<crate::worktrees::WorkspaceScriptDefinition>,
    ) -> Result<Workspace, RuntimeError> {
        self.ensure_not_shutting_down().await?;
        let validated = crate::worktrees::validate_workspace_scripts(&scripts).map_err(|diag| {
            RuntimeError::Worktree(crate::WorktreeError::SetupHookUnavailable(diag.message))
        })?;
        let stored = self
            .inner
            .store
            .write(move |store| store.update_workspace_local_scripts(workspace_id, &validated))
            .await?;
        Ok(hydrate_workspace(stored))
    }

    /// Updates whether repository-defined workspace scripts are trusted for `workspace_id`.
    pub async fn set_workspace_trusted_repo_scripts(
        &self,
        workspace_id: Uuid,
        trusted: bool,
    ) -> Result<Workspace, RuntimeError> {
        self.ensure_not_shutting_down().await?;
        let stored = self
            .inner
            .store
            .write(move |store| store.update_workspace_trusted_repo_scripts(workspace_id, trusted))
            .await?;
        Ok(hydrate_workspace(stored))
    }

    /// Returns affected active thread, archived thread, and scheduled task counts before removal.
    pub async fn preview_workspace_remove(
        &self,
        workspace_id: Uuid,
    ) -> Result<WorkspaceRemovePreview, RuntimeError> {
        self.inner
            .store
            .read(move |store| store.preview_workspace_remove(workspace_id))
            .await
    }

    /// Removes a workspace by stopping active scheduled tasks, terminals, turns, and provider
    /// sessions, atomically cascading SQLite records (preserving usage tables), and cleaning
    /// collected attachment directories and hidden checkpoint refs without touching source files
    /// or managed worktree directories.
    pub async fn remove_workspace(&self, workspace_id: Uuid) -> Result<(), RuntimeError> {
        self.ensure_not_shutting_down().await?;
        let _ = self
            .inner
            .store
            .read(move |store| store.workspace(workspace_id))
            .await?;

        self.run_workspace_removing_hooks(workspace_id).await;

        let candidate_thread_ids = self
            .inner
            .store
            .read(move |store| store.list_workspace_cascade_thread_ids(workspace_id))
            .await?;
        let (reserved_ids, detached_connections) = {
            let mut state = self.inner.state.lock().await;
            let mut reserved = candidate_thread_ids;
            for (&thread_id, meta) in state.thread_meta.iter() {
                if meta.workspace_id == Some(workspace_id) && !reserved.contains(&thread_id) {
                    reserved.push(thread_id);
                }
            }
            let mut connections = Vec::new();
            for &id in &reserved {
                state.deleting_threads.insert(id);
                state.live_turns.remove(&id);
                state.pre_dispatch_turns.remove(&id);
                clear_transient_thread_state_for_delete(&mut state, id);
                state.emit_thread_activity(
                    id,
                    crate::runtime::activity::WorkspaceHint::Known(Some(workspace_id)),
                    None,
                    ThreadActivityStatus::Idle,
                    None,
                );
                if let Some(connection) = state.connections.remove(&id) {
                    for request in &connection.requests {
                        state.broadcast_change(
                            id,
                            ThreadChange::InteractionClosed {
                                request_id: request.id,
                            },
                        );
                    }
                    connections.push((connection.turn, connection.commands, connection.closed));
                }
            }
            (reserved, connections)
        };
        let mut delete_guard =
            DeletingThreadsGuard::new(Arc::downgrade(&self.inner), reserved_ids.clone());
        for (active_turn, commands, closed) in detached_connections {
            teardown_provider_connection(active_turn, commands, closed).await;
        }

        let removed = self
            .inner
            .store
            .write(move |store| store.remove_workspace(workspace_id))
            .await?;
        let mut all_deleted_ids = removed.deleted_thread_ids;
        for id in reserved_ids {
            if !all_deleted_ids.contains(&id) {
                all_deleted_ids.push(id);
            }
        }

        delete_attachment_dirs_off_lock(&self.inner, all_deleted_ids.clone()).await;

        let persist = {
            let mut state = self.inner.state.lock().await;
            delete_guard.disarm();
            finalize_deleted_threads_in_state(&mut state, &all_deleted_ids);
            state.take_persist_batch()
        };
        let _ = persist.finish(&self.inner).await;

        self.inner
            .catalog_cache
            .lock()
            .expect("lock poisoned")
            .invalidate_workspace(&removed.workspace_path);
        self.inner.extensions.invalidate_discovery_cache();

        if let Some(hook) = self.checkpoint_lifecycle_hook() {
            hook.cleanup_workspace(removed.workspace_path, removed.checkpoint_refs)
                .await;
        }
        if let Some(bindings) = self.inner.sibling_bindings.get() {
            bindings.lifecycle_hooks.notify_threads_inactivated();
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
        auto_run_worktree_setup: stored.auto_run_worktree_setup,
        local_scripts: stored.local_scripts,
        trusted_repo_scripts: stored.trusted_repo_scripts,
    }
}
