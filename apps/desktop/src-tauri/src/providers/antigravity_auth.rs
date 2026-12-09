//! Desktop Tauri IPC controller for Google Antigravity in-app OAuth login, cancellation,
//! logout, and explicit per-model catalog refresh.
//! Emits validated OAuth URLs and lifecycle events on `pamu://antigravity-auth-event`.

use std::{path::PathBuf, sync::Arc};

use pamu_adapters::antigravity::{
    self, AntigravityAuthController, AntigravityAuthEvent, AntigravityLoginTimeouts,
};
pub use pamu_agent_runtime::host_contracts::{
    ANTIGRAVITY_AUTH_EVENT, AntigravityAuthEventPayload, AntigravityLoginStartResult,
};
use pamu_agent_runtime::{
    AgentRuntime, CommandFailureCode,
    diagnostics::stage,
    model::{
        ProviderAuthStatus, ProviderCatalogSnapshot, ProviderInstanceResolver, ProviderSettings,
    },
};
use tauri::{Emitter, Manager, State};
use tauri_plugin_opener::OpenerExt;

use super::instances::DesktopInstanceResolver;
use crate::{
    commands::{HostCommandError, HostResult, MainWindow},
    lifecycle::MAIN_WINDOW,
};

/// Managed host state supervising active Antigravity OAuth login subprocesses.
#[derive(Clone, Default)]
pub struct AntigravityAuthManager {
    controller: AntigravityAuthController,
}

impl AntigravityAuthManager {
    /// Cancels all active Antigravity login flows during desktop host shutdown.
    pub fn cancel_all(&self) {
        self.controller.cancel_all();
    }
}

/// Converts an adapter-level Antigravity OAuth lifecycle event into the IPC wire payload.
pub(super) fn map_antigravity_auth_event(
    event: AntigravityAuthEvent,
) -> AntigravityAuthEventPayload {
    match event {
        AntigravityAuthEvent::Started { instance_id } => {
            AntigravityAuthEventPayload::Started { instance_id }
        }
        AntigravityAuthEvent::AuthUrl { instance_id, url } => {
            AntigravityAuthEventPayload::AuthUrl { instance_id, url }
        }
        AntigravityAuthEvent::Hint {
            instance_id,
            code,
            message,
        } => AntigravityAuthEventPayload::Hint {
            instance_id,
            code,
            message,
        },
        AntigravityAuthEvent::Completed { instance_id, auth } => {
            AntigravityAuthEventPayload::Completed { instance_id, auth }
        }
        AntigravityAuthEvent::Cancelled { instance_id } => {
            AntigravityAuthEventPayload::Cancelled { instance_id }
        }
        AntigravityAuthEvent::Failed {
            instance_id,
            reason,
        } => AntigravityAuthEventPayload::Failed {
            instance_id,
            reason,
        },
    }
}

/// Hydrates and validates that `instance_id` refers to a configured Google Antigravity instance.
pub(super) fn resolve_antigravity_settings(
    resolver: &dyn ProviderInstanceResolver,
    instance_id: &str,
) -> Result<ProviderSettings, String> {
    let resolved = resolver.resolve(instance_id)?;
    if resolved.runtime_settings.provider != "antigravity" {
        return Err(format!("实例 {instance_id} 不是 Google Antigravity 实例"));
    }
    Ok(resolved.runtime_settings)
}

/// Starts an in-app Antigravity OAuth login flow, opens validated Google OAuth URLs in the OS browser,
/// and forwards live lifecycle events to the main window via `pamu://antigravity-auth-event`.
#[tauri::command]
pub async fn antigravity_start_login(
    main: MainWindow,
    manager: State<'_, AntigravityAuthManager>,
    instance_id: String,
) -> HostResult<AntigravityLoginStartResult> {
    let app = main.app_handle().clone();
    let resolver = app.state::<Arc<DesktopInstanceResolver>>();
    let settings =
        resolve_antigravity_settings(resolver.inner().as_ref(), &instance_id).map_err(|msg| {
            HostCommandError::host_with_message(
                CommandFailureCode::ProviderInstanceNotFound,
                stage::PROVIDER,
                "Antigravity 实例解析失败",
                msg,
            )
        })?;

    let mut rx = manager
        .controller
        .start_login(settings, AntigravityLoginTimeouts::default())
        .map_err(|msg| {
            HostCommandError::host_with_message(
                CommandFailureCode::ProviderAuthFailed,
                stage::PROVIDER,
                "启动 Antigravity 登录失败",
                msg,
            )
        })?;

    let target_instance_id = instance_id.clone();
    tauri::async_runtime::spawn(async move {
        while let Some(event) = rx.recv().await {
            if let AntigravityAuthEvent::AuthUrl { ref url, .. } = event {
                let _ = app.opener().open_url(url, None::<&str>);
            }
            let completed = matches!(event, AntigravityAuthEvent::Completed { .. });
            let payload = map_antigravity_auth_event(event);
            let _ = app.emit_to(MAIN_WINDOW, ANTIGRAVITY_AUTH_EVENT, &payload);
            if completed && let Some(runtime) = app.try_state::<AgentRuntime>() {
                runtime
                    .invalidate_provider_catalog(Some(&target_instance_id))
                    .await;
            }
        }
    });

    Ok(AntigravityLoginStartResult {
        instance_id,
        started: true,
    })
}

/// Cancels an active Antigravity login flow for `instance_id` and terminates its subprocess tree.
#[tauri::command]
pub fn antigravity_cancel_login(
    _main: MainWindow,
    manager: State<'_, AntigravityAuthManager>,
    instance_id: String,
) -> HostResult<bool> {
    Ok(manager.controller.cancel_login(&instance_id))
}

/// Logs out an Antigravity instance by clearing its isolated OAuth credentials and invalidating caches.
#[tauri::command]
pub async fn antigravity_logout(
    main: MainWindow,
    manager: State<'_, AntigravityAuthManager>,
    instance_id: String,
) -> HostResult<ProviderAuthStatus> {
    let app = main.app_handle();
    let resolver = app.state::<Arc<DesktopInstanceResolver>>();
    let settings =
        resolve_antigravity_settings(resolver.inner().as_ref(), &instance_id).map_err(|msg| {
            HostCommandError::host_with_message(
                CommandFailureCode::ProviderInstanceNotFound,
                stage::PROVIDER,
                "Antigravity 实例解析失败",
                msg,
            )
        })?;
    let status = manager.controller.logout(&settings).map_err(|msg| {
        HostCommandError::host_with_message(
            CommandFailureCode::ProviderAuthFailed,
            stage::PROVIDER,
            "退出 Antigravity 登录失败",
            msg,
        )
    })?;
    if let Some(runtime) = app.try_state::<AgentRuntime>() {
        runtime
            .invalidate_provider_catalog(Some(&instance_id))
            .await;
    }
    Ok(status)
}

/// Explicitly refreshes an Antigravity instance's model catalog (including per-model thought levels)
/// by clearing its profile disk cache and forcing a live runtime catalog probe.
#[tauri::command]
pub async fn antigravity_refresh_models(
    main: MainWindow,
    runtime: State<'_, AgentRuntime>,
    instance_id: String,
    workspace_path: PathBuf,
) -> HostResult<ProviderCatalogSnapshot> {
    let app = main.app_handle();
    let resolver = app.state::<Arc<DesktopInstanceResolver>>();
    let settings =
        resolve_antigravity_settings(resolver.inner().as_ref(), &instance_id).map_err(|msg| {
            HostCommandError::host_with_message(
                CommandFailureCode::ProviderInstanceNotFound,
                stage::PROVIDER,
                "Antigravity 实例解析失败",
                msg,
            )
        })?;
    let profile_dir = antigravity::resolve_profile_dir(&settings);
    antigravity::invalidate_model_catalog_cache(&profile_dir);
    runtime
        .list_instance_catalog(&instance_id, workspace_path, true)
        .await
        .map_err(HostCommandError::from)
}

crate::define_command_fragment!(
    pub(crate) const COMMAND_FRAGMENT => [
        antigravity_start_login,
        antigravity_cancel_login,
        antigravity_logout,
        antigravity_refresh_models,
    ]
);

/// Helper invoked at startup to clean orphaned Antigravity per-run temp directories.
pub fn sweep_startup_temp_dirs(data_dir: &std::path::Path) {
    let _ = antigravity::sweep_stale_run_temp_dirs(data_dir);
}
