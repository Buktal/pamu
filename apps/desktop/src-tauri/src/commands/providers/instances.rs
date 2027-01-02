//! MainWindow-guarded `shell_*` Tauri IPC commands for provider instance CRUD and default selection.

use std::sync::Arc;

use pamu_agent_runtime::{CommandFailureCode, diagnostics::stage, host_contracts::DesktopSettings};
use pamu_provider_api::{
    CreateProviderInstanceInput, ProviderInstanceConfig, TestProviderConnectionInput,
    TestProviderConnectionResult, UpdateProviderInstanceInput,
};
use tauri::State;

use crate::{
    commands::{HostCommandError, HostResult, MainWindow},
    host::DesktopHost,
    host_store::{settings::SettingsStore, transaction::run_serialized_host_mutation},
    providers::{
        connection_test::test_provider_connection,
        instances::{
            ProviderInstanceStoreError, create_instance, delete_instance, set_default_instance,
            update_instance,
        },
    },
};

/// Runs a serialized blocking provider store mutation on Tokio's blocking pool and maps failures uniformly.
async fn run_blocking_provider_op<T: Send + 'static>(
    settings: &Arc<SettingsStore>,
    summary: &'static str,
    op: impl FnOnce() -> Result<T, ProviderInstanceStoreError> + Send + 'static,
) -> HostResult<T> {
    run_serialized_host_mutation(
        settings,
        CommandFailureCode::IoError,
        stage::PROVIDER,
        summary,
        move || {
            op().map_err(|err| {
                HostCommandError::host_with_detail(err.code, stage::PROVIDER, summary, err.message)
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
    let (created, effects) = run_blocking_provider_op(
        &services.settings,
        "创建 Provider 实例失败",
        move || create_instance(&settings, &secrets, input),
    )
    .await?;
    effects.apply(services).await;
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
    let (updated, effects) = run_blocking_provider_op(
        &services.settings,
        "更新 Provider 实例失败",
        move || update_instance(&settings, &secrets, input),
    )
    .await?;
    effects.apply(services).await;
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
    let effects = run_blocking_provider_op(
        &services.settings,
        "删除 Provider 实例失败",
        move || delete_instance(&settings, &secrets, &instance_id),
    )
    .await?;
    effects.apply(services).await;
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
    let (updated, effects) = run_blocking_provider_op(
        &services.settings,
        "设置默认 Provider 实例失败",
        move || set_default_instance(&settings, instance_id),
    )
    .await?;
    effects.apply(services).await;
    Ok(updated)
}

/// Executes a dry-run zero-token API connection probe against an unsaved draft without mutating
/// `settings.json` or `secrets.enc`, returning structured status and TTFB `latencyMs`.
#[tauri::command]
pub async fn shell_test_provider_connection(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    input: TestProviderConnectionInput,
) -> HostResult<TestProviderConnectionResult> {
    let services = host.require_services()?;
    test_provider_connection(
        Arc::clone(&services.settings),
        Arc::clone(&services.secrets),
        input,
    )
    .await
    .map_err(|err| {
        HostCommandError::host_with_detail(err.code, stage::PROVIDER, "测试连接失败", err.message)
    })
}
