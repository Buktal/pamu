//! Host desktop auto-updater subsystem: endpoint validation, packaging detection, deterministic
//! state machine, single-flight orchestration, Ed25519 verification, and safe-exit barrier handoff.

pub mod endpoint;
pub mod packaging;
pub mod service;
pub mod state;
mod tauri_backend;

#[cfg(test)]
mod tests;

use std::sync::Arc;

use pamu_agent_runtime::{
    diagnostics::{self, stage},
    updater::{DesktopUpdateInstallOutcome, DesktopUpdateState},
};
use tauri::AppHandle;

use self::{
    endpoint::{is_auto_update_disabled_by_env, resolve_endpoint},
    packaging::detect_packaging,
    service::UpdateService,
    tauri_backend::{TauriUpdateHostHooks, TauriUpdateTransport},
};

/// Managed Tauri host wrapper exposing the desktop auto-updater service to IPC commands.
pub struct UpdateManager {
    service: UpdateService,
}

impl UpdateManager {
    /// Initializes the host updater manager from the running package version, packaging kind, and env overrides.
    pub fn new(app: AppHandle) -> Self {
        let current_version = app.package_info().version.to_string();
        let (endpoint, disabled_reason, disabled_error_id) = if is_auto_update_disabled_by_env() {
            (
                None,
                Some("已通过 PAMU_DISABLE_AUTO_UPDATE 禁用自动更新".to_string()),
                None,
            )
        } else {
            match resolve_endpoint() {
                Ok(resolved) => (Some(resolved), None, None),
                Err(error) => {
                    let error_id =
                        diagnostics::failure(stage::UPDATER, "PAMU_UPDATE_ENDPOINT 配置无效")
                            .to_string();
                    (None, Some(error.summary().to_string()), Some(error_id))
                }
            }
        };

        let packaging = detect_packaging(endpoint.as_ref().is_some_and(|e| e.overridden));
        let transport = Arc::new(TauriUpdateTransport::new(app.clone()));
        let hooks = Arc::new(TauriUpdateHostHooks::new(app));

        Self {
            service: UpdateService::new(
                current_version,
                packaging,
                endpoint,
                disabled_reason,
                disabled_error_id,
                transport,
                hooks,
            ),
        }
    }

    /// Returns the latest updater state snapshot.
    pub fn get_state(&self) -> DesktopUpdateState {
        self.service.get_state()
    }

    /// Runs a serialized update manifest check against the configured endpoint.
    pub async fn check_for_updates(&self) -> DesktopUpdateState {
        self.service.check_for_updates().await
    }

    /// Runs a serialized artifact download and Ed25519 signature verification.
    pub async fn download_update(&self) -> DesktopUpdateState {
        self.service.download_update().await
    }

    /// Gates installation behind safe-exit confirmation/settlement and launches the verified update.
    pub async fn install_update_and_restart(&self, confirmed: bool) -> DesktopUpdateInstallOutcome {
        self.service.install_update_and_restart(confirmed).await
    }
}
