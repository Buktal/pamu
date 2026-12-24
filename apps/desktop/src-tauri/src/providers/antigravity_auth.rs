//! Desktop host service supervising Google Antigravity in-app OAuth login, cancellation,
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
use pamu_agent_runtime::{
    CommandFailureCode, diagnostics::stage, host_contracts::AntigravityLoginStartResult,
};
use pamu_provider_api::{
    InstanceResolveError, MAX_PROVIDER_INSTANCES, ProviderAuthStatus, ProviderCatalogSnapshot,
    ProviderInstanceResolver, ResolvedProviderLaunch,
};
use tauri::{AppHandle, Manager};
use tauri_plugin_opener::OpenerExt;
use tauri_specta::Event;

use crate::{
    commands::{HostCommandError, HostResult},
    host::DesktopHost,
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

/// Hydrates and validates that `instance_id` refers to a configured Google Antigravity instance.
pub(super) fn resolve_antigravity_launch(
    resolver: &dyn ProviderInstanceResolver,
    instance_id: &str,
) -> Result<ResolvedProviderLaunch, InstanceResolveError> {
    let resolved = resolver.resolve(instance_id)?;
    if resolved.runtime_launch.spec.provider != "antigravity" {
        return Err(InstanceResolveError::Invalid(format!(
            "实例 {instance_id} 不是 Google Antigravity 实例"
        )));
    }
    Ok(resolved.runtime_launch)
}

/// Maps `resolve_antigravity_launch` failures exhaustively without masking missing credentials as not-found.
pub(super) fn map_antigravity_resolve_error(error: InstanceResolveError) -> HostCommandError {
    let code = match &error {
        InstanceResolveError::NotFound(_) => CommandFailureCode::ProviderInstanceNotFound,
        InstanceResolveError::Disabled(_) => CommandFailureCode::ProviderInstanceDisabled,
        InstanceResolveError::Invalid(_) => CommandFailureCode::ProviderAuthFailed,
    };
    HostCommandError::host_with_message(
        code,
        stage::PROVIDER,
        "Antigravity 实例解析失败",
        error.to_string(),
    )
}

/// Resolves `instance_id` as an Antigravity launch off the Tokio async worker thread.
async fn resolve_antigravity_launch_async<R: ProviderInstanceResolver + 'static>(
    resolver: Arc<R>,
    instance_id: String,
) -> HostResult<ResolvedProviderLaunch> {
    tokio::task::spawn_blocking(move || resolve_antigravity_launch(resolver.as_ref(), &instance_id))
        .await
        .map_err(|err| {
            HostCommandError::host_with_message(
                CommandFailureCode::ProviderAuthFailed,
                stage::PROVIDER,
                "Antigravity 实例解析失败",
                err.to_string(),
            )
        })?
        .map_err(map_antigravity_resolve_error)
}

impl AntigravityAuthManager {
    /// Starts an in-app Antigravity OAuth login flow, opens validated Google OAuth URLs in the OS
    /// browser, and forwards live lifecycle events to the main window via `pamu://antigravity-auth-event`.
    pub(crate) async fn start_login(
        &self,
        app: AppHandle,
        host: &DesktopHost,
        instance_id: String,
    ) -> HostResult<AntigravityLoginStartResult> {
        let services = host.require_services()?;
        let launch =
            resolve_antigravity_launch_async(Arc::clone(&services.resolver), instance_id.clone())
                .await?;

        self.abort_post_login_refresh(&instance_id);
        let controller = self.controller.clone();
        let launch_for_login = launch.clone();
        let mut rx = tokio::task::spawn_blocking(move || {
            controller.start_login(launch_for_login, AntigravityLoginTimeouts::default())
        })
        .await
        .map_err(|err| {
            HostCommandError::host_with_message(
                CommandFailureCode::ProviderAuthFailed,
                stage::PROVIDER,
                "启动 Antigravity 登录失败",
                err.to_string(),
            )
        })?
        .map_err(|msg| {
            HostCommandError::host_with_message(
                CommandFailureCode::ProviderAuthFailed,
                stage::PROVIDER,
                "启动 Antigravity 登录失败",
                msg,
            )
        })?;

        let target_instance_id = instance_id.clone();
        let refresh_manager = self.clone();
        let shutdown = host.exit.shutdown_token();
        host.exit.track_background_task(async move {
            loop {
                let event = tokio::select! {
                    _ = shutdown.cancelled() => break,
                    event = rx.recv() => match event {
                        Some(event) => event,
                        None => break,
                    }
                };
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
                let _ = AntigravityAuthPushEvent(event).emit_to(&app, MAIN_WINDOW);
                if completed_authed && !shutdown.is_cancelled() {
                    refresh_manager.spawn_post_login_refresh(
                        app.clone(),
                        launch.clone(),
                        target_instance_id.clone(),
                        shutdown.clone(),
                    );
                }
            }
        });

        Ok(AntigravityLoginStartResult {
            instance_id,
            started: true,
        })
    }

    /// Spawns a shutdown-tracked post-login catalog refresh for `instance_id` off the async workers.
    fn spawn_post_login_refresh(
        &self,
        app: AppHandle,
        launch: ResolvedProviderLaunch,
        instance_id: String,
        shutdown: tokio_util::sync::CancellationToken,
    ) {
        let seq = self
            .next_refresh_seq
            .fetch_add(1, Ordering::Relaxed)
            .wrapping_add(1);
        let cleanup_manager = self.clone();
        let refresh_instance = instance_id.clone();
        let refresh_app = app.clone();
        let guarded = async move {
            let refresh_fut = async {
                let profile_dir = antigravity::resolve_profile_dir(&launch);
                let auth_launch = launch.clone();
                let auth_dir = profile_dir.clone();
                let still_authed = tokio::task::spawn_blocking(move || {
                    matches!(
                        antigravity::auth::inspect_auth_status(&auth_launch, &auth_dir),
                        ProviderAuthStatus::Authenticated { .. }
                    )
                })
                .await
                .unwrap_or(false);
                let runtime = refresh_app
                    .try_state::<DesktopHost>()
                    .and_then(|desktop| desktop.services().map(|s| s.runtime.clone()));
                if still_authed && let Some(runtime) = runtime {
                    runtime
                        .invalidate_provider_catalog(Some(&refresh_instance))
                        .await;
                    let dir_exists = tokio::task::spawn_blocking({
                        let dir = profile_dir.clone();
                        move || dir.is_dir()
                    })
                    .await
                    .unwrap_or(false);
                    if dir_exists {
                        let _ = runtime
                            .list_instance_catalog(&refresh_instance, profile_dir, true)
                            .await;
                    }
                }
            };
            tokio::select! {
                _ = shutdown.cancelled() => {}
                _ = refresh_fut => {}
            }
            cleanup_manager.clear_post_login_refresh(&refresh_instance, seq);
        };
        let mut refreshes = self
            .post_login_refreshes
            .lock()
            .expect("post-login refreshes lock poisoned");
        if let Some((_, previous)) = refreshes.remove(&instance_id) {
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
        // Spawn while holding the map lock so `clear_post_login_refresh` cannot race ahead of insertion.
        let handle = if let Some(desktop) = app.try_state::<DesktopHost>() {
            desktop.exit.track_background_task(guarded)
        } else {
            tauri::async_runtime::spawn(guarded)
        };
        refreshes.insert(instance_id, (seq, handle));
    }

    /// Cancels an active Antigravity login flow for `instance_id` and terminates its subprocess tree.
    pub(crate) fn cancel_login(&self, instance_id: &str) -> bool {
        self.abort_post_login_refresh(instance_id);
        self.controller.cancel_login(instance_id)
    }

    /// Logs out an Antigravity instance by clearing its isolated OAuth credentials and invalidating caches.
    pub(crate) async fn logout(
        &self,
        host: &DesktopHost,
        instance_id: String,
    ) -> HostResult<ProviderAuthStatus> {
        self.abort_post_login_refresh(&instance_id);
        let services = host.require_services()?;
        let launch =
            resolve_antigravity_launch_async(Arc::clone(&services.resolver), instance_id.clone())
                .await?;
        let controller = self.controller.clone();
        let status = tokio::task::spawn_blocking(move || controller.logout(&launch))
            .await
            .map_err(|err| {
                HostCommandError::host_with_message(
                    CommandFailureCode::ProviderAuthFailed,
                    stage::PROVIDER,
                    "退出 Antigravity 登录失败",
                    err.to_string(),
                )
            })?
            .map_err(|msg| {
                HostCommandError::host_with_message(
                    CommandFailureCode::ProviderAuthFailed,
                    stage::PROVIDER,
                    "退出 Antigravity 登录失败",
                    msg,
                )
            })?;
        services
            .runtime
            .invalidate_provider_catalog(Some(&instance_id))
            .await;
        Ok(status)
    }

    /// Explicitly refreshes an Antigravity instance's model catalog by forcing a live runtime probe.
    pub(crate) async fn refresh_models(
        &self,
        host: &DesktopHost,
        instance_id: String,
        workspace_path: PathBuf,
    ) -> HostResult<ProviderCatalogSnapshot> {
        let services = host.require_services()?;
        let _ =
            resolve_antigravity_launch_async(Arc::clone(&services.resolver), instance_id.clone())
                .await?;
        services
            .runtime
            .list_instance_catalog(&instance_id, workspace_path, true)
            .await
            .map_err(HostCommandError::from)
    }
}

/// Helper invoked at startup to clean orphaned Antigravity per-run temp directories.
pub fn sweep_startup_temp_dirs(data_dir: &std::path::Path) {
    let _ = antigravity::sweep_stale_run_temp_dirs(data_dir);
}
