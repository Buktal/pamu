//! MainWindow-guarded `shell_*` Tauri IPC commands for provider instance CRUD and default selection.

use std::sync::Arc;

use pamu_agent_runtime::{CommandFailureCode, diagnostics::stage, host_contracts::DesktopSettings};
use pamu_provider_api::{
    CreateProviderInstanceInput, ProviderInstanceConfig, UpdateProviderInstanceInput,
};
use tauri::State;

use crate::{
    commands::{HostCommandError, HostResult, MainWindow, entry::run_blocking_command},
    host::DesktopHost,
    providers::instances::{
        ProviderInstanceStoreError, create_instance, delete_instance, set_default_instance,
        update_instance,
    },
};

/// Runs a blocking provider store operation on Tokio's blocking pool and maps failures uniformly.
async fn run_blocking_provider_op<T: Send + 'static>(
    summary: &'static str,
    op: impl FnOnce() -> Result<T, ProviderInstanceStoreError> + Send + 'static,
) -> HostResult<T> {
    run_blocking_command(
        CommandFailureCode::IoError,
        stage::PROVIDER,
        summary,
        move || {
            op().map_err(|err| {
                HostCommandError::host_with_message(err.code, stage::PROVIDER, summary, err.message)
            })
        },
    )
    .await
}

/// Creates a new provider instance, storing sensitive fields in `InstanceSecretStore`.
#[tauri::command]
pub async fn shell_create_provider_instance(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    input: CreateProviderInstanceInput,
) -> HostResult<ProviderInstanceConfig> {
    let services = host.require_services()?;
    let settings = Arc::clone(&services.settings);
    let secrets = Arc::clone(&services.secrets);
    let created = run_blocking_provider_op("创建 Provider 实例失败", move || {
        create_instance(&settings, &secrets, input)
    })
    .await?;
    services.codex_auth_watcher.refresh_targets();
    services
        .runtime
        .invalidate_provider_catalog(Some(&created.id))
        .await;
    Ok(created)
}

/// Updates an existing provider instance with 3-state secret handling and invalidates its catalog cache.
#[tauri::command]
pub async fn shell_update_provider_instance(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    input: UpdateProviderInstanceInput,
) -> HostResult<ProviderInstanceConfig> {
    let services = host.require_services()?;
    let settings = Arc::clone(&services.settings);
    let secrets = Arc::clone(&services.secrets);
    let updated = run_blocking_provider_op("更新 Provider 实例失败", move || {
        update_instance(&settings, &secrets, input)
    })
    .await?;
    services.codex_auth_watcher.refresh_targets();
    services
        .runtime
        .invalidate_provider_catalog(Some(&updated.id))
        .await;
    Ok(updated)
}

/// Deletes a custom provider instance, removes its owned vault entries, and invalidates its catalog cache.
#[tauri::command]
pub async fn shell_delete_provider_instance(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    instance_id: String,
) -> HostResult<()> {
    let services = host.require_services()?;
    let settings = Arc::clone(&services.settings);
    let secrets = Arc::clone(&services.secrets);
    let target_id = instance_id.clone();
    run_blocking_provider_op("删除 Provider 实例失败", move || {
        delete_instance(&settings, &secrets, &target_id)
    })
    .await?;
    services.codex_auth_watcher.refresh_targets();
    services
        .runtime
        .invalidate_provider_catalog(Some(&instance_id))
        .await;
    Ok(())
}

/// Sets or clears the default active provider instance identifier in desktop settings.
#[tauri::command]
pub async fn shell_set_default_provider_instance(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    instance_id: Option<String>,
) -> HostResult<DesktopSettings> {
    let services = host.require_services()?;
    let settings = Arc::clone(&services.settings);
    run_blocking_provider_op("设置默认 Provider 实例失败", move || {
        set_default_instance(&settings, instance_id)
    })
    .await
}
