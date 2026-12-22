//! Desktop Tauri IPC controller for Google Antigravity in-app OAuth login, cancellation,
//! logout, and explicit per-model catalog refresh.
//! Emits validated OAuth URLs and lifecycle events on `pamu://antigravity-auth-event`.

use std::{
    collections::HashMap,
    path::PathBuf,
    sync::{
        Arc, Mutex,
        atomic::{AtomicU64, Ordering},
    },
};

use pamu_adapters::antigravity::{
    self, AntigravityAuthController, AntigravityAuthEvent, AntigravityLoginTimeouts,
};
pub use pamu_agent_runtime::host_contracts::{
    AntigravityAuthEventPayload, AntigravityLoginStartResult,
};
use pamu_agent_runtime::{
    AgentRuntime, CommandFailureCode,
    diagnostics::stage,
    model::{
        MAX_PROVIDER_INSTANCES, ProviderAuthStatus, ProviderCatalogSnapshot,
        ProviderInstanceResolver, ProviderSettings,
    },
};
use tauri::{Manager, State};
use tauri_plugin_opener::OpenerExt;
use tauri_specta::Event;

use super::instances::DesktopInstanceResolver;
use crate::{
    commands::{HostCommandError, HostResult, MainWindow},
    ipc::events::AntigravityAuthPushEvent,
    lifecycle::MAIN_WINDOW,
};

/// Tracked per-instance post-login catalog refresh tasks keyed by instance ID and monotonic sequence.
type PostLoginRefreshMap = HashMap<String, (u64, tauri::async_runtime::JoinHandle<()>)>;

/// Managed host state supervising active Antigravity OAuth login subprocesses and refresh tasks.
#[derive(Clone, Default)]
pub struct AntigravityAuthManager {
    controller: AntigravityAuthController,
    next_refresh_seq: Arc<AtomicU64>,
    post_login_refreshes: Arc<Mutex<PostLoginRefreshMap>>,
}

impl AntigravityAuthManager {
    /// Cancels all active Antigravity login flows and post-login refreshes during host shutdown.
    pub fn cancel_all(&self) {
        self.controller.cancel_all();
        let mut refreshes = self
            .post_login_refreshes
            .lock()
            .expect("post-login refreshes lock poisoned");
        for (_, (_, handle)) in refreshes.drain() {
            handle.abort();
        }
    }

    /// Aborts any queued post-login model catalog refresh for `instance_id`.
    fn abort_post_login_refresh(&self, instance_id: &str) {
        let mut refreshes = self
            .post_login_refreshes
            .lock()
            .expect("post-login refreshes lock poisoned");
        if let Some((_, handle)) = refreshes.remove(instance_id) {
            handle.abort();
        }
    }

    /// Registers a bounded abortable post-login refresh task handle keyed by `instance_id`.
    fn register_post_login_refresh(
        &self,
        instance_id: &str,
        seq: u64,
        handle: tauri::async_runtime::JoinHandle<()>,
    ) {
        let mut refreshes = self
            .post_login_refreshes
            .lock()
            .expect("post-login refreshes lock poisoned");
        if let Some((_, previous)) = refreshes.remove(instance_id) {
            previous.abort();
        }
        if refreshes.len() >= MAX_PROVIDER_INSTANCES
            && let Some(oldest_key) = refreshes
                .iter()
                .min_by_key(|(_, (entry_seq, _))| *entry_seq)
                .map(|(k, _)| k.clone())
            && let Some((_, oldest_handle)) = refreshes.remove(&oldest_key)
        {
            oldest_handle.abort();
        }
        refreshes.insert(instance_id.to_string(), (seq, handle));
    }

    /// Removes the tracked post-login refresh entry only if its sequence matches `seq`.
    fn clear_post_login_refresh(&self, instance_id: &str, seq: u64) {
        let mut refreshes = self
            .post_login_refreshes
            .lock()
            .expect("post-login refreshes lock poisoned");
        if refreshes
            .get(instance_id)
            .is_some_and(|(entry_seq, _)| *entry_seq == seq)
        {
            refreshes.remove(instance_id);
        }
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

/// Maps `resolve_antigravity_settings` failures without masking missing credentials as not-found.
pub(super) fn map_antigravity_resolve_error(
    resolver: &dyn ProviderInstanceResolver,
    instance_id: &str,
    msg: String,
) -> HostCommandError {
    let code = if resolver.exists(instance_id) {
        CommandFailureCode::ProviderAuthFailed
    } else {
        CommandFailureCode::ProviderInstanceNotFound
    };
    HostCommandError::host_with_message(code, stage::PROVIDER, "Antigravity 实例解析失败", msg)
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
            map_antigravity_resolve_error(resolver.inner().as_ref(), &instance_id, msg)
        })?;

    manager.abort_post_login_refresh(&instance_id);
    let mut rx = manager
        .controller
        .start_login(settings.clone(), AntigravityLoginTimeouts::default())
        .map_err(|msg| {
            HostCommandError::host_with_message(
                CommandFailureCode::ProviderAuthFailed,
                stage::PROVIDER,
                "启动 Antigravity 登录失败",
                msg,
            )
        })?;

    let target_instance_id = instance_id.clone();
    let refresh_manager = manager.inner().clone();
    tauri::async_runtime::spawn(async move {
        while let Some(event) = rx.recv().await {
            if let AntigravityAuthEvent::AuthUrl { ref url, .. } = event {
                let _ = app.opener().open_url(url, None::<&str>);
            }
            let completed_authed = matches!(
                event,
                AntigravityAuthEvent::Completed {
                    auth: ProviderAuthStatus::Authenticated { .. },
                    ..
                }
            );
            let payload = map_antigravity_auth_event(event);
            let _ = AntigravityAuthPushEvent(payload).emit_to(&app, MAIN_WINDOW);
            if completed_authed {
                let seq = refresh_manager
                    .next_refresh_seq
                    .fetch_add(1, Ordering::Relaxed)
                    .wrapping_add(1);
                let refresh_app = app.clone();
                let refresh_settings = settings.clone();
                let refresh_instance = target_instance_id.clone();
                let cleanup_manager = refresh_manager.clone();
                let join_handle = tauri::async_runtime::spawn(async move {
                    let profile_dir = antigravity::resolve_profile_dir(&refresh_settings);
                    let still_authed = matches!(
                        antigravity::auth::inspect_auth_status(&refresh_settings, &profile_dir),
                        ProviderAuthStatus::Authenticated { .. }
                    );
                    if still_authed && let Some(runtime) = refresh_app.try_state::<AgentRuntime>() {
                        runtime
                            .invalidate_provider_catalog(Some(&refresh_instance))
                            .await;
                        if profile_dir.is_dir() {
                            let _ = runtime
                                .list_instance_catalog(&refresh_instance, profile_dir, true)
                                .await;
                        }
                    }
                    cleanup_manager.clear_post_login_refresh(&refresh_instance, seq);
                });
                refresh_manager.register_post_login_refresh(&target_instance_id, seq, join_handle);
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
    manager.abort_post_login_refresh(&instance_id);
    Ok(manager.controller.cancel_login(&instance_id))
}

/// Logs out an Antigravity instance by clearing its isolated OAuth credentials and invalidating caches.
#[tauri::command]
pub async fn antigravity_logout(
    main: MainWindow,
    manager: State<'_, AntigravityAuthManager>,
    instance_id: String,
) -> HostResult<ProviderAuthStatus> {
    manager.abort_post_login_refresh(&instance_id);
    let app = main.app_handle();
    let resolver = app.state::<Arc<DesktopInstanceResolver>>();
    let settings =
        resolve_antigravity_settings(resolver.inner().as_ref(), &instance_id).map_err(|msg| {
            map_antigravity_resolve_error(resolver.inner().as_ref(), &instance_id, msg)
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
/// by forcing a live runtime catalog probe while preserving prior disk cache if refresh fails.
#[tauri::command]
pub async fn antigravity_refresh_models(
    main: MainWindow,
    runtime: State<'_, AgentRuntime>,
    instance_id: String,
    workspace_path: PathBuf,
) -> HostResult<ProviderCatalogSnapshot> {
    let app = main.app_handle();
    let resolver = app.state::<Arc<DesktopInstanceResolver>>();
    let _ =
        resolve_antigravity_settings(resolver.inner().as_ref(), &instance_id).map_err(|msg| {
            map_antigravity_resolve_error(resolver.inner().as_ref(), &instance_id, msg)
        })?;
    runtime
        .list_instance_catalog(&instance_id, workspace_path, true)
        .await
        .map_err(HostCommandError::from)
}

/// Helper invoked at startup to clean orphaned Antigravity per-run temp directories.
pub fn sweep_startup_temp_dirs(data_dir: &std::path::Path) {
    let _ = antigravity::sweep_stale_run_temp_dirs(data_dir);
}
