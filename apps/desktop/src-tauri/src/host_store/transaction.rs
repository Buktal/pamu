//! Atomic two-store mutation helpers pairing `SettingsStore` and `InstanceSecretStore`
//! under encapsulated `mutation_lock` ordering, plus unified post-commit `HostConfigEffects`.

use std::sync::Arc;

use pamu_agent_runtime::CommandFailureCode;

use crate::{
    commands::{HostResult, entry::run_blocking_command},
    host::OpenedHostServices,
};

use super::{
    secrets::{InstanceSecretStore, SecretBatchCommit, SecretBatchPatch, SecretStoreError},
    settings::{DesktopSettings, SettingsError, SettingsStore},
};

/// Serializes one host settings/vault mutation asynchronously on `settings.async_mutation_lock()`
/// before dispatching blocking disk and keyring work to Tokio's blocking pool so concurrent async
/// IPC writes queue as lightweight futures instead of parking multiple blocking worker threads.
pub(crate) async fn run_serialized_host_mutation<T, F>(
    settings: &Arc<SettingsStore>,
    code: CommandFailureCode,
    log_stage: &'static str,
    join_summary: &'static str,
    task: F,
) -> HostResult<T>
where
    T: Send + 'static,
    F: FnOnce() -> HostResult<T> + Send + 'static,
{
    let _async_guard = settings.async_mutation_lock().lock_owned().await;
    run_blocking_command(code, log_stage, join_summary, task).await
}

/// Post-commit runtime invalidations and watcher refreshes produced by host config mutations.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct HostConfigEffects {
    pub refresh_codex_auth_watcher: bool,
    pub catalog_invalidations: Vec<Option<String>>,
    pub changed_external_mcp_ids: Vec<String>,
    pub disconnect_local_mcp_and_oauth: bool,
}

impl HostConfigEffects {
    /// Marks that `CodexAuthWatcher` targets must be refreshed after commit.
    pub fn with_codex_watcher(mut self) -> Self {
        self.refresh_codex_auth_watcher = true;
        self
    }

    /// Requests catalog cache invalidation for a specific provider instance ID.
    pub fn invalidate_instance(mut self, instance_id: impl Into<String>) -> Self {
        let trimmed = instance_id.into().trim().to_string();
        if !trimmed.is_empty() && !self.catalog_invalidations.iter().any(Option::is_none) {
            let entry = Some(trimmed);
            if !self.catalog_invalidations.contains(&entry) {
                self.catalog_invalidations.push(entry);
            }
        }
        self
    }

    /// Requests full provider catalog cache invalidation, subsuming instance-specific entries.
    pub fn invalidate_all_catalogs(mut self) -> Self {
        self.catalog_invalidations.clear();
        self.catalog_invalidations.push(None);
        self
    }

    /// Records one user-level external MCP server ID whose live router sessions must refresh.
    pub fn notify_external_mcp(mut self, server_id: impl Into<String>) -> Self {
        let trimmed = server_id.into().trim().to_string();
        if !trimmed.is_empty() && !self.changed_external_mcp_ids.contains(&trimmed) {
            self.changed_external_mcp_ids.push(trimmed);
        }
        self
    }

    /// Marks that live external local MCP listeners/sessions and outbound OAuth streams must disconnect.
    pub fn disconnect_local_mcp_and_oauth(mut self) -> Self {
        self.disconnect_local_mcp_and_oauth = true;
        self
    }

    /// Applies all queued watcher refreshes, catalog invalidations, and MCP notifications post-commit.
    pub async fn apply(self, services: &OpenedHostServices) {
        if self.refresh_codex_auth_watcher {
            services.codex_auth_watcher.refresh_targets();
        }
        if self.catalog_invalidations.iter().any(Option::is_none) {
            services.runtime.invalidate_provider_catalog(None).await;
        } else {
            for target in self.catalog_invalidations.into_iter().flatten() {
                services
                    .runtime
                    .invalidate_provider_catalog(Some(&target))
                    .await;
            }
        }
        if self.disconnect_local_mcp_and_oauth {
            // `reset_credentials_vault_with_hook` already executed `on_vault_reset()` synchronously
            // under `settings.lock_mutation()`; only drain the async Listener B handle here so a
            // newly started post-reset OAuth flow is never aborted by a second revocation.
            services.mcp_host.stop_external_http().await;
        }
        for server_id in self.changed_external_mcp_ids {
            services
                .runtime
                .notify_user_external_mcp_changed(&server_id)
                .await;
        }
    }
}

/// Private witness token proving `settings.lock_mutation()` was acquired via `host_store::transaction`.
pub(super) struct MutationLockGuard<'a> {
    _guard: std::sync::MutexGuard<'a, ()>,
}

/// Acquires `settings.lock_mutation()` and passes a typed witness token to compose intra-`host_store`
/// multi-step operations without exposing the underlying mutex lock to callers.
pub(super) fn run_locked_host_mutation<R>(
    settings: &SettingsStore,
    mutate: impl FnOnce(&MutationLockGuard<'_>) -> R,
) -> R {
    let guard = MutationLockGuard {
        _guard: settings.lock_mutation(),
    };
    mutate(&guard)
}

/// Runs a settings-first, delete, reset, or patch mutation under `settings.lock_mutation()`.
pub(crate) fn execute_locked_settings_mutation<R, E>(
    settings: &SettingsStore,
    mutate: impl FnOnce() -> Result<R, E>,
) -> Result<R, E> {
    let _mutation_guard = settings.lock_mutation();
    mutate()
}

/// Runs a two-store mutation when the caller inside `host_store` already holds a `MutationLockGuard`.
pub(super) fn execute_two_store_mutation_locked<P, R, E>(
    _mutation_guard: &MutationLockGuard<'_>,
    settings: &SettingsStore,
    secrets: &InstanceSecretStore,
    prepare: impl FnOnce(DesktopSettings) -> Result<(SecretBatchPatch, Vec<String>, P), E>,
    mutate_settings: impl FnOnce(&mut DesktopSettings, &SecretBatchCommit, P) -> Result<R, E>,
) -> Result<(DesktopSettings, R), E>
where
    E: From<SettingsError> + From<SecretStoreError>,
{
    let (batch, obsolete_refs, prepared) = prepare(settings.current())?;
    let commit = secrets.apply_batch(batch)?;
    match settings.try_update::<R, E>(|current| mutate_settings(current, &commit, prepared)) {
        Ok((saved_settings, output)) => {
            if !obsolete_refs.is_empty() {
                let _ = secrets.delete_many(&obsolete_refs);
            }
            Ok((saved_settings, output))
        }
        Err(error) => {
            let _ = secrets.rollback_minted(&commit);
            Err(error)
        }
    }
}

/// Acquires `settings.lock_mutation()`, prepares secret patches from a consistent snapshot,
/// writes the vault batch, and commits `settings.try_update` — rolling back minted secrets on
/// failure and deleting `obsolete_refs` only after settings commit cleanly.
pub(crate) fn execute_two_store_mutation<P, R, E>(
    settings: &SettingsStore,
    secrets: &InstanceSecretStore,
    prepare: impl FnOnce(DesktopSettings) -> Result<(SecretBatchPatch, Vec<String>, P), E>,
    mutate_settings: impl FnOnce(&mut DesktopSettings, &SecretBatchCommit, P) -> Result<R, E>,
) -> Result<(DesktopSettings, R), E>
where
    E: From<SettingsError> + From<SecretStoreError>,
{
    run_locked_host_mutation(settings, |mutation_guard| {
        execute_two_store_mutation_locked(
            mutation_guard,
            settings,
            secrets,
            prepare,
            mutate_settings,
        )
    })
}
