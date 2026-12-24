//! MainWindow-guarded `shell_antigravity_*` Tauri IPC commands for Google Antigravity in-app
//! OAuth login, cancellation, logout, and explicit per-model catalog refresh.

use std::path::PathBuf;

use pamu_agent_runtime::host_contracts::AntigravityLoginStartResult;
use pamu_provider_api::{ProviderAuthStatus, ProviderCatalogSnapshot};
use tauri::State;

use crate::{
    commands::{HostResult, MainWindow},
    host::DesktopHost,
};

/// Starts an in-app Antigravity OAuth login flow, opens validated Google OAuth URLs in the OS browser,
/// and forwards live lifecycle events to the main window via `pamu://antigravity-auth-event`.
#[tauri::command]
pub async fn shell_antigravity_start_login(
    main: MainWindow,
    host: State<'_, DesktopHost>,
    instance_id: String,
) -> HostResult<AntigravityLoginStartResult> {
    host.antigravity_auth
        .start_login(main.app_handle().clone(), &host, instance_id)
        .await
}

/// Cancels an active Antigravity login flow for `instance_id` and terminates its subprocess tree.
#[tauri::command]
pub fn shell_antigravity_cancel_login(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    instance_id: String,
) -> HostResult<bool> {
    Ok(host.antigravity_auth.cancel_login(&instance_id))
}

/// Logs out an Antigravity instance by clearing its isolated OAuth credentials and invalidating caches.
#[tauri::command]
pub async fn shell_antigravity_logout(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    instance_id: String,
) -> HostResult<ProviderAuthStatus> {
    host.antigravity_auth.logout(&host, instance_id).await
}

/// Explicitly refreshes an Antigravity instance's model catalog (including per-model thought levels)
/// by forcing a live runtime catalog probe while preserving prior disk cache if refresh fails.
#[tauri::command]
pub async fn shell_antigravity_refresh_models(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    instance_id: String,
    workspace_path: PathBuf,
) -> HostResult<ProviderCatalogSnapshot> {
    host.antigravity_auth
        .refresh_models(&host, instance_id, workspace_path)
        .await
}
