//! Single-flight desktop auto-updater coordinator owning state transitions, verified payload
//! retention, secret-redacted diagnostic error recording, and safe-exit install handoff.

use std::{
    future::Future,
    pin::Pin,
    sync::{Arc, Mutex},
    time::{SystemTime, UNIX_EPOCH},
};

use pamu_agent_runtime::{
    diagnostics::{self, stage},
    format_utc_iso8601_timestamp,
    model::RuntimeExitSummary,
    updater::{
        DesktopUpdateDownloadProgress, DesktopUpdateErrorContext, DesktopUpdateInstallOutcome,
        DesktopUpdateState, DesktopUpdateStatus,
    },
};
use tokio::sync::Mutex as AsyncMutex;

use super::{
    endpoint::ResolvedEndpoint,
    packaging::PackagingCapabilities,
    state::{
        DiscoveredReleaseMeta, compute_download_progress, initial_state, on_check_failure,
        on_check_start, on_download_complete, on_download_failure, on_download_progress,
        on_download_start, on_install_failure, on_installing, on_no_update, on_prepare_install,
        on_update_available, sanitize_updater_error, should_emit_progress,
    },
};

/// Upper bound on an update artifact downloaded into memory before Ed25519 verification (512 MiB).
pub const MAX_UPDATE_PAYLOAD_BYTES: u64 = 512 * 1024 * 1024;

/// Boxed `Send` future alias used by updater transport and host hook traits.
pub type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

/// Streaming byte progress callback invoked during artifact download.
pub type DownloadProgressCallback = Arc<dyn Fn(u64, Option<u64>) + Send + Sync>;

/// Categorized backend failure separating check, download, Ed25519 verify, and install errors.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum UpdaterBackendError {
    Check(String),
    Download(String),
    Verify(String),
    Install(String),
}

impl UpdaterBackendError {
    /// Returns the matching UI error context for this backend failure variant.
    pub fn context(&self) -> DesktopUpdateErrorContext {
        match self {
            Self::Check(_) => DesktopUpdateErrorContext::Check,
            Self::Download(_) => DesktopUpdateErrorContext::Download,
            Self::Verify(_) => DesktopUpdateErrorContext::Verify,
            Self::Install(_) => DesktopUpdateErrorContext::Install,
        }
    }

    /// Returns the raw underlying error text prior to secret redaction.
    pub fn raw_message(&self) -> &str {
        match self {
            Self::Check(msg) | Self::Download(msg) | Self::Verify(msg) | Self::Install(msg) => msg,
        }
    }
}

/// Update release candidate discovered from a validated manifest endpoint.
#[derive(Clone)]
pub struct DiscoveredUpdate {
    pub meta: DiscoveredReleaseMeta,
    #[cfg_attr(not(test), allow(dead_code))]
    pub signature: String,
    pub tauri_update: Option<Arc<tauri_plugin_updater::Update>>,
}

/// Backend transport abstraction allowing production `tauri-plugin-updater` and headless loopback HTTP tests.
pub trait UpdateTransport: Send + Sync {
    /// Checks the configured endpoint and returns a newer release if available.
    fn check<'a>(
        &'a self,
        endpoint: &'a ResolvedEndpoint,
    ) -> BoxFuture<'a, Result<Option<DiscoveredUpdate>, UpdaterBackendError>>;

    /// Downloads the announced update artifact and verifies its Ed25519 signature before returning bytes.
    /// Enforces `max_payload_bytes` during streaming so oversized payloads abort before full buffering.
    fn download_and_verify<'a>(
        &'a self,
        update: &'a DiscoveredUpdate,
        allow_loopback_http: bool,
        max_payload_bytes: u64,
        on_progress: DownloadProgressCallback,
    ) -> BoxFuture<'a, Result<Vec<u8>, UpdaterBackendError>>;

    /// Applies an already-verified update payload and triggers application restart.
    fn install_and_restart<'a>(
        &'a self,
        update: &'a DiscoveredUpdate,
        verified_bytes: &'a [u8],
    ) -> BoxFuture<'a, Result<(), UpdaterBackendError>>;
}

/// Host integration hooks for broadcasting state snapshots and executing Pamu's safe-exit barrier.
pub trait UpdateHostHooks: Send + Sync {
    /// Pushes the latest updater snapshot to the main desktop WebView.
    fn emit_state(&self, state: &DesktopUpdateState);

    /// Reads active turns and pending interactions from the runtime before installing an update.
    fn exit_summary(&self) -> BoxFuture<'_, RuntimeExitSummary>;

    /// Executes Pamu's safe-exit settlement and child process reclamation prior to installer handoff.
    fn prepare_safe_exit(&self) -> BoxFuture<'_, Result<(), String>>;

    /// Re-opens the exit coordinator if installer handoff fails before process termination.
    fn abort_safe_exit_on_install_failure(&self);
}

/// Verified artifact bytes cached in memory strictly after Ed25519 signature verification passes.
struct VerifiedPayload {
    version: String,
    bytes: Vec<u8>,
}

/// Mutable state synchronized inside `UpdateService`.
struct UpdateRuntimeData {
    state: DesktopUpdateState,
    discovered: Option<DiscoveredUpdate>,
    verified: Option<VerifiedPayload>,
}

/// Serialized desktop auto-updater service coordinating check, download/verify, and safe-exit install.
pub struct UpdateService {
    endpoint: Option<ResolvedEndpoint>,
    max_payload_bytes: u64,
    transport: Arc<dyn UpdateTransport>,
    hooks: Arc<dyn UpdateHostHooks>,
    action_lock: AsyncMutex<()>,
    inner: Arc<Mutex<UpdateRuntimeData>>,
}

impl UpdateService {
    /// Constructs a new updater service with validated endpoint resolution and detected packaging capabilities.
    pub fn new(
        current_version: String,
        packaging: PackagingCapabilities,
        endpoint: Option<ResolvedEndpoint>,
        disabled_reason: Option<String>,
        disabled_error_id: Option<String>,
        transport: Arc<dyn UpdateTransport>,
        hooks: Arc<dyn UpdateHostHooks>,
    ) -> Self {
        let overridden = endpoint
            .as_ref()
            .is_some_and(|resolved| resolved.overridden);
        let state = initial_state(
            current_version,
            packaging,
            overridden,
            disabled_reason,
            disabled_error_id,
        );
        Self {
            endpoint,
            max_payload_bytes: MAX_UPDATE_PAYLOAD_BYTES,
            transport,
            hooks,
            action_lock: AsyncMutex::new(()),
            inner: Arc::new(Mutex::new(UpdateRuntimeData {
                state,
                discovered: None,
                verified: None,
            })),
        }
    }

    /// Overrides the in-memory payload size bound in unit/integration tests without allocating 512 MiB.
    #[cfg(test)]
    pub(crate) fn with_max_payload_bytes(mut self, max_payload_bytes: u64) -> Self {
        self.max_payload_bytes = max_payload_bytes;
        self
    }

    /// Returns a cloned snapshot of the current desktop updater state.
    pub fn get_state(&self) -> DesktopUpdateState {
        self.lock_inner().state.clone()
    }

    /// Serializes and executes a manifest check against the active update endpoint.
    pub async fn check_for_updates(&self) -> DesktopUpdateState {
        let _guard = self.action_lock.lock().await;
        let Some(endpoint) = self.endpoint.clone() else {
            return self.get_state();
        };

        let current = self.get_state();
        if matches!(
            current.status,
            DesktopUpdateStatus::Disabled
                | DesktopUpdateStatus::Downloading
                | DesktopUpdateStatus::Preparing
                | DesktopUpdateStatus::Installing
        ) {
            return current;
        }

        let started_at = now_utc_iso8601();
        self.commit_state(|data| {
            data.state = on_check_start(&data.state, started_at.clone());
        });
        diagnostics::info(stage::UPDATER, "开始检查应用更新");

        match self.transport.check(&endpoint).await {
            Ok(Some(discovered)) => {
                let checked_at = now_utc_iso8601();
                diagnostics::info(stage::UPDATER, "发现可用的新版本更新");
                self.commit_state(|data| {
                    let same_verified = data
                        .verified
                        .as_ref()
                        .is_some_and(|payload| payload.version == discovered.meta.version);
                    if !same_verified {
                        data.verified = None;
                    }
                    let meta = discovered.meta.clone();
                    data.discovered = Some(discovered);
                    data.state = on_update_available(&data.state, meta, checked_at);
                })
            }
            Ok(None) => {
                let checked_at = now_utc_iso8601();
                diagnostics::info(stage::UPDATER, "当前已是最新版本");
                self.commit_state(|data| {
                    if data.verified.is_none() {
                        data.discovered = None;
                    }
                    data.state = on_no_update(&data.state, checked_at);
                })
            }
            Err(error) => {
                let checked_at = now_utc_iso8601();
                let error_id = diagnostics::failure(stage::UPDATER, "检查更新失败").to_string();
                let message = sanitize_updater_error(error.raw_message());
                self.commit_state(|data| {
                    data.state = on_check_failure(&data.state, checked_at, message, error_id);
                })
            }
        }
    }

    /// Downloads the currently discovered update and verifies its Ed25519 signature before marking `downloaded`.
    pub async fn download_update(&self) -> DesktopUpdateState {
        let _guard = self.action_lock.lock().await;
        let Some(endpoint) = self.endpoint.clone() else {
            return self.get_state();
        };

        let discovered = {
            let guard = self.lock_inner();
            if guard.state.status == DesktopUpdateStatus::Disabled
                || !guard.state.in_app_update_supported
            {
                return guard.state.clone();
            }
            if guard.state.status == DesktopUpdateStatus::Downloaded && guard.verified.is_some() {
                return guard.state.clone();
            }
            if guard.state.status != DesktopUpdateStatus::Available {
                return guard.state.clone();
            }
            guard.discovered.clone()
        };

        let Some(discovered) = discovered else {
            return self.get_state();
        };

        self.commit_state(|data| {
            data.verified = None;
            data.state = on_download_start(&data.state);
        });
        diagnostics::info(stage::UPDATER, "开始下载并校验更新包");

        let progress_state = Arc::new(Mutex::new(None::<DesktopUpdateDownloadProgress>));
        let hooks = self.hooks.clone();
        let inner = Arc::clone(&self.inner);
        let on_progress: DownloadProgressCallback = Arc::new(move |downloaded, total| {
            let next = compute_download_progress(downloaded, total);
            let mut last = progress_state
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if should_emit_progress(*last, next) {
                *last = Some(next);
                let snapshot = {
                    let mut guard = inner
                        .lock()
                        .unwrap_or_else(|poisoned| poisoned.into_inner());
                    guard.state = on_download_progress(&guard.state, next);
                    guard.state.clone()
                };
                hooks.emit_state(&snapshot);
            }
        });

        match self
            .transport
            .download_and_verify(
                &discovered,
                endpoint.is_loopback,
                self.max_payload_bytes,
                on_progress,
            )
            .await
        {
            Ok(bytes) => {
                let byte_len = bytes.len() as u64;
                if byte_len > self.max_payload_bytes {
                    let error_id =
                        diagnostics::failure(stage::UPDATER, "更新包体积超过安全上限").to_string();
                    return self.commit_state(|data| {
                        data.verified = None;
                        data.state = on_download_failure(
                            &data.state,
                            DesktopUpdateErrorContext::Download,
                            "更新包体积超过允许上限".into(),
                            error_id,
                        );
                    });
                }

                let version = discovered.meta.version.clone();
                diagnostics::info(stage::UPDATER, "更新包下载并完成 Ed25519 验签");
                self.commit_state(|data| {
                    data.verified = Some(VerifiedPayload {
                        version: version.clone(),
                        bytes,
                    });
                    data.state = on_download_complete(&data.state, version, byte_len);
                })
            }
            Err(error) => {
                let context = error.context();
                let summary = if context == DesktopUpdateErrorContext::Verify {
                    "更新包 Ed25519 验签失败，已拒收"
                } else {
                    "下载更新包失败"
                };
                let error_id = diagnostics::failure(stage::UPDATER, summary).to_string();
                let message = sanitize_updater_error(error.raw_message());
                self.commit_state(|data| {
                    // Fail closed: never retain unverified bytes or enter `downloaded`.
                    data.verified = None;
                    data.state = on_download_failure(&data.state, context, message, error_id);
                })
            }
        }
    }

    /// Gates installation behind active-work confirmation, settles host resources, and invokes the installer.
    pub async fn install_update_and_restart(&self, confirmed: bool) -> DesktopUpdateInstallOutcome {
        let _guard = self.action_lock.lock().await;
        let (discovered, verified_bytes) = {
            let guard = self.lock_inner();
            if guard.state.status != DesktopUpdateStatus::Downloaded
                || !guard.state.in_app_update_supported
            {
                return DesktopUpdateInstallOutcome::Failed {
                    state: guard.state.clone(),
                };
            }
            let Some(discovered) = guard.discovered.clone() else {
                return DesktopUpdateInstallOutcome::Failed {
                    state: guard.state.clone(),
                };
            };
            let Some(verified) = guard.verified.as_ref() else {
                return DesktopUpdateInstallOutcome::Failed {
                    state: guard.state.clone(),
                };
            };
            if verified.version != discovered.meta.version {
                return DesktopUpdateInstallOutcome::Failed {
                    state: guard.state.clone(),
                };
            }
            (discovered, verified.bytes.clone())
        };

        // Check active turns, pending interactions, and unsaved editor buffers BEFORE mutating updater or exit state.
        let summary = self.hooks.exit_summary().await;
        if !confirmed && summary.has_pending_work() {
            return DesktopUpdateInstallOutcome::NeedsConfirmation {
                active_turns: summary.active_turns.len(),
                pending_approvals: summary.pending_interactions.len(),
                unsaved_files: summary.unsaved_files.len(),
                summary,
            };
        }

        self.commit_state(|data| {
            data.state = on_prepare_install(&data.state);
        });
        diagnostics::info(stage::UPDATER, "开始执行更新前安全退出结算");

        if let Err(reason) = self.hooks.prepare_safe_exit().await {
            // Do not call `abort_safe_exit_on_install_failure` here: `prepare_safe_exit` either never
            // claimed shutdown ownership (another shutdown is already running) or cleaned up on its own.
            let error_id =
                diagnostics::failure(stage::UPDATER, "更新前安全退出结算失败").to_string();
            let message = sanitize_updater_error(&reason);
            let state = self.commit_state(|data| {
                data.state = on_install_failure(&data.state, message, error_id);
            });
            return DesktopUpdateInstallOutcome::Failed { state };
        }

        let installing_state = self.commit_state(|data| {
            data.state = on_installing(&data.state);
        });
        diagnostics::info(stage::UPDATER, "安全退出结算完成，开始交接安装更新");
        log::logger().flush();

        match self
            .transport
            .install_and_restart(&discovered, &verified_bytes)
            .await
        {
            Ok(()) => DesktopUpdateInstallOutcome::Started {
                state: installing_state,
            },
            Err(error) => {
                self.hooks.abort_safe_exit_on_install_failure();
                let error_id =
                    diagnostics::failure(stage::UPDATER, "安装更新并重启失败").to_string();
                let base_message = sanitize_updater_error(error.raw_message());
                let message = if base_message.is_empty() {
                    "安装更新失败，后台会话已安全结算，请重试安装或重启 Pamu".to_string()
                } else {
                    format!("{base_message}（后台会话已安全结算，请重试安装或重启 Pamu）")
                };
                let state = self.commit_state(|data| {
                    data.state = on_install_failure(&data.state, message, error_id);
                });
                DesktopUpdateInstallOutcome::Failed { state }
            }
        }
    }

    /// Acquires the internal runtime mutex, recovering cleanly from poison if another thread panicked.
    fn lock_inner(&self) -> std::sync::MutexGuard<'_, UpdateRuntimeData> {
        self.inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// Mutates runtime state atomically, broadcasts the updated snapshot, and returns it.
    fn commit_state(&self, mutate: impl FnOnce(&mut UpdateRuntimeData)) -> DesktopUpdateState {
        let next = {
            let mut guard = self.lock_inner();
            mutate(&mut guard);
            guard.state.clone()
        };
        self.hooks.emit_state(&next);
        next
    }
}

/// Formats the current wall-clock UTC timestamp as an RFC 3339 string (`YYYY-MM-DDTHH:MM:SSZ`).
pub(crate) fn now_utc_iso8601() -> String {
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |duration| duration.as_secs());
    format_utc_iso8601_timestamp(secs)
}
