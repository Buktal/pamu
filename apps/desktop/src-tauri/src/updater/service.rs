//! Host desktop auto-updater service built directly on `tauri-plugin-updater`.
//! Enforces HTTPS-only endpoints, 512 MiB bounded streaming downloads, Ed25519 signature
//! verification, zero-copy install handoff, startup + 6-hour periodic checks, version
//! withdrawal invalidation, and Pamu's unified safe-exit barrier.

use std::{
    ffi::OsStr,
    future::Future,
    sync::{
        Arc, Mutex,
        atomic::{AtomicU64, Ordering},
    },
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use pamu_agent_runtime::{
    AUTO_UPDATE_CHECK_INTERVAL_MS, AUTO_UPDATE_STARTUP_DELAY_MS, AgentRuntime,
    DEFAULT_RELEASES_PAGE_URL, DEFAULT_UPDATE_ENDPOINT, UPDATER_STATE_EVENT,
    diagnostics::{self, stage},
    format_utc_iso8601_timestamp,
    model::RuntimeExitSummary,
    redact_secrets, truncate_utf8_head,
    updater::{
        DesktopUpdateDownloadProgress as Progress, DesktopUpdateErrorContext as ErrCtx,
        DesktopUpdateInstallOutcome as InstallOutcome, DesktopUpdatePackagingKind as Pkg,
        DesktopUpdateState, DesktopUpdateStatus as Status,
    },
};
use tauri::{AppHandle, Emitter, Manager, Url};
use tauri_plugin_updater::UpdaterExt;
use tokio::{
    sync::{Mutex as AsyncMutex, Notify},
    time::{Instant, MissedTickBehavior},
};
use tokio_util::sync::CancellationToken;

use crate::{
    host_store::settings::SettingsStore,
    lifecycle::{
        MAIN_WINDOW,
        exit::{self, EXIT_SETTLING_EVENT, EXIT_TOTAL_BUDGET, ExitCoordinator},
    },
};

/// Upper bound on an update artifact downloaded into memory before Ed25519 verification (512 MiB).
pub const MAX_UPDATE_PAYLOAD_BYTES: u64 = 512 * 1024 * 1024;
const UPDATE_ENDPOINT_ENV_VAR: &str = "PAMU_UPDATE_ENDPOINT";
const DISABLE_AUTO_UPDATE_ENV_VAR: &str = "PAMU_DISABLE_AUTO_UPDATE";
const UPDATE_CHECK_TIMEOUT: Duration = Duration::from_secs(60);
const MAX_UPDATER_ERROR_MESSAGE_BYTES: usize = 512;
const PROGRESS_EMIT_BYTE_STEP: u64 = 256 * 1024;

/// Resolved packaging classification and in-app updater capability for the running build.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct PackagingCapabilities {
    pub kind: Pkg,
    pub in_app_update_supported: bool,
}

/// Release metadata announced by a validated HTTPS update manifest.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct DiscoveredRelease {
    pub version: String,
    pub release_notes: Option<String>,
    pub release_date: Option<String>,
    pub download_url: String,
}

/// Streaming byte budget enforcing `max_bytes` before full payload buffering.
pub(crate) struct DownloadBudget {
    max_bytes: u64,
    downloaded: AtomicU64,
}

impl DownloadBudget {
    pub(crate) fn new(max_bytes: u64) -> Self {
        Self {
            max_bytes,
            downloaded: AtomicU64::new(0),
        }
    }

    pub(crate) fn record(&self, chunk_len: usize, content_length: Option<u64>) -> Result<u64, ()> {
        let total = self
            .downloaded
            .fetch_add(chunk_len as u64, Ordering::Relaxed)
            .saturating_add(chunk_len as u64);
        if content_length.is_some_and(|n| n > self.max_bytes) || total > self.max_bytes {
            self.downloaded.store(u64::MAX, Ordering::SeqCst);
            return Err(());
        }
        Ok(total)
    }

    pub(crate) fn is_exceeded(&self) -> bool {
        self.downloaded.load(Ordering::SeqCst) > self.max_bytes
    }
}

/// Synchronized updater state, discovered Tauri handle, and zero-copy verified bytes.
pub(crate) struct UpdaterData {
    pub state: DesktopUpdateState,
    pub discovered: Option<Arc<tauri_plugin_updater::Update>>,
    verified: Option<(String, Arc<Vec<u8>>)>,
}

impl UpdaterData {
    pub(crate) fn new(
        current_version: String,
        packaging: PackagingCapabilities,
        endpoint_overridden: bool,
        disabled_reason: Option<String>,
        disabled_error_id: Option<String>,
    ) -> Self {
        let status = if disabled_reason.is_some() {
            Status::Disabled
        } else {
            Status::Idle
        };
        Self {
            state: DesktopUpdateState {
                status,
                current_version,
                available_version: None,
                downloaded_version: None,
                release_notes: None,
                release_date: None,
                download_url: None,
                in_app_update_supported: packaging.in_app_update_supported,
                packaging_kind: packaging.kind,
                checked_at: None,
                download_progress: None,
                message: disabled_reason,
                error_context: None,
                error_id: disabled_error_id,
                can_retry: false,
                endpoint_overridden,
            },
            discovered: None,
            verified: None,
        }
    }

    pub(crate) fn apply_check_start(&mut self, checked_at: String) {
        self.state.status = Status::Checking;
        self.state.checked_at = Some(checked_at);
        if self.verified.is_none() {
            self.clear_release_fields(false);
        }
        self.clear_error(false);
    }

    /// Records a discovered release, keeping `downloaded` only when the verified version still matches.
    pub(crate) fn apply_check_available(
        &mut self,
        release: DiscoveredRelease,
        update: Option<Arc<tauri_plugin_updater::Update>>,
        checked_at: String,
    ) {
        let same = self
            .verified
            .as_ref()
            .is_some_and(|(v, _)| v == &release.version);
        if !same {
            self.verified = None;
            self.state.download_progress = None;
        }
        self.discovered = update;
        let url = if !self.state.in_app_update_supported && self.state.packaging_kind == Pkg::Deb {
            let trimmed = release.version.trim().trim_start_matches('v');
            if trimmed.is_empty() {
                DEFAULT_RELEASES_PAGE_URL.into()
            } else {
                let root = DEFAULT_RELEASES_PAGE_URL.trim_end_matches("/latest");
                format!("{root}/tag/v{trimmed}")
            }
        } else {
            release.download_url
        };
        let keep_notes = same
            && release
                .release_notes
                .as_deref()
                .is_none_or(|n| n.trim().is_empty());
        self.state.status = if same {
            Status::Downloaded
        } else {
            Status::Available
        };
        self.state.available_version = Some(release.version.clone());
        self.state.downloaded_version = same.then_some(release.version);
        if !keep_notes {
            self.state.release_notes = release.release_notes;
        }
        self.state.release_date = release
            .release_date
            .or_else(|| same.then(|| self.state.release_date.clone()).flatten());
        self.state.download_url = Some(url);
        self.state.checked_at = Some(checked_at);
        self.clear_error(same);
    }

    /// Invalidates any stale downloaded or available release when the endpoint reports no newer update.
    pub(crate) fn apply_check_no_update(&mut self, checked_at: String) {
        self.verified = None;
        self.discovered = None;
        self.state.status = Status::UpToDate;
        self.clear_release_fields(true);
        self.state.checked_at = Some(checked_at);
        self.clear_error(false);
    }

    pub(crate) fn apply_check_failure(&mut self, checked_at: String, msg: String, id: String) {
        self.state.checked_at = Some(checked_at);
        if self.verified.is_some() {
            self.state.status = Status::Downloaded;
            self.clear_error(true);
            return;
        }
        self.state.download_progress = None;
        self.set_error(Status::Error, ErrCtx::Check, msg, id, true);
    }

    pub(crate) fn apply_download_start(&mut self) {
        self.verified = None;
        self.state.status = Status::Downloading;
        self.state.download_progress = Some(Progress {
            downloaded_bytes: 0,
            total_bytes: None,
            percent: Some(0),
        });
        self.clear_error(false);
    }

    pub(crate) fn apply_download_complete(&mut self, version: String, bytes: Vec<u8>) {
        let total = bytes.len() as u64;
        self.verified = Some((version.clone(), Arc::new(bytes)));
        self.state.status = Status::Downloaded;
        self.state.available_version = Some(version.clone());
        self.state.downloaded_version = Some(version);
        self.state.download_progress = Some(Progress {
            downloaded_bytes: total,
            total_bytes: Some(total),
            percent: Some(100),
        });
        self.clear_error(true);
    }

    pub(crate) fn apply_download_failure(&mut self, ctx: ErrCtx, msg: String, id: String) {
        self.verified = None;
        self.state.downloaded_version = None;
        self.state.download_progress = None;
        let retry = self.state.available_version.is_some();
        let status = if retry {
            Status::Available
        } else {
            Status::Error
        };
        self.set_error(status, ctx, msg, id, retry);
    }

    pub(crate) fn apply_install_failure(&mut self, msg: String, id: String) {
        let retry = self.verified.is_some() && self.state.downloaded_version.is_some();
        let status = if retry {
            Status::Downloaded
        } else {
            Status::Error
        };
        self.set_error(status, ErrCtx::Install, msg, id, retry);
    }

    pub(crate) fn verified_bytes_for(&self, version: &str) -> Option<Arc<Vec<u8>>> {
        let (v, bytes) = self.verified.as_ref()?;
        (v == version).then(|| Arc::clone(bytes))
    }

    fn clear_release_fields(&mut self, clear_versions: bool) {
        if clear_versions {
            self.state.available_version = None;
            self.state.downloaded_version = None;
        }
        self.state.release_notes = None;
        self.state.release_date = None;
        self.state.download_url = None;
        self.state.download_progress = None;
    }

    fn clear_error(&mut self, can_retry: bool) {
        self.state.message = None;
        self.state.error_context = None;
        self.state.error_id = None;
        self.state.can_retry = can_retry;
    }

    fn set_error(&mut self, status: Status, ctx: ErrCtx, msg: String, id: String, can_retry: bool) {
        self.state.status = status;
        self.state.message = Some(msg);
        self.state.error_context = Some(ctx);
        self.state.error_id = Some(id);
        self.state.can_retry = can_retry;
    }
}

/// Managed Tauri host service wrapping `tauri-plugin-updater` with single-flight orchestration.
#[derive(Clone)]
pub struct UpdateManager {
    app: AppHandle,
    endpoint: Option<Url>,
    action_lock: Arc<AsyncMutex<()>>,
    inner: Arc<Mutex<UpdaterData>>,
}

impl UpdateManager {
    /// Initializes the updater from package metadata, detected packaging, and HTTPS-only env overrides.
    pub fn new(app: AppHandle) -> Self {
        let version = app.package_info().version.to_string();
        let disabled =
            is_disabled_env_value(std::env::var(DISABLE_AUTO_UPDATE_ENV_VAR).ok().as_deref());
        let (endpoint, overridden, reason, err_id) = if disabled {
            (
                None,
                false,
                Some("已通过 PAMU_DISABLE_AUTO_UPDATE 禁用自动更新".into()),
                None,
            )
        } else {
            match resolve_endpoint_from_raw(std::env::var(UPDATE_ENDPOINT_ENV_VAR).ok().as_deref())
            {
                Ok((url, overridden)) => (Some(url), overridden, None, None),
                Err(summary) => {
                    let id = diagnostics::failure(stage::UPDATER, "PAMU_UPDATE_ENDPOINT 配置无效")
                        .to_string();
                    (None, false, Some(summary.into()), Some(id))
                }
            }
        };
        let data = UpdaterData::new(
            version,
            detect_packaging(overridden),
            overridden,
            reason,
            err_id,
        );
        Self {
            app,
            endpoint,
            action_lock: Arc::new(AsyncMutex::new(())),
            inner: Arc::new(Mutex::new(data)),
        }
    }

    /// Starts the host-owned startup delay (15s) and 6-hour periodic background update check loop.
    pub fn start_background_checks(&self, settings: Arc<SettingsStore>) {
        if self.endpoint.is_none() {
            return;
        }
        let coordinator = self.app.state::<ExitCoordinator>();
        let (startup_settings, startup_mgr, check_mgr) =
            (Arc::clone(&settings), self.clone(), self.clone());
        coordinator.track_background_task(run_periodic_check_loop(
            Duration::from_millis(AUTO_UPDATE_STARTUP_DELAY_MS),
            Duration::from_millis(AUTO_UPDATE_CHECK_INTERVAL_MS),
            coordinator.shutdown_token(),
            move || {
                startup_settings.current().auto_check_updates
                    && startup_mgr.get_state().checked_at.is_none()
            },
            move || settings.current().auto_check_updates,
            move || {
                let mgr = check_mgr.clone();
                async move {
                    let _ = mgr.check_for_updates().await;
                }
            },
        ));
    }

    /// Returns a cloned snapshot of the current desktop updater state.
    pub fn get_state(&self) -> DesktopUpdateState {
        self.inner.lock().expect("lock poisoned").state.clone()
    }

    /// Runs a serialized HTTPS update manifest check via `tauri-plugin-updater`.
    pub async fn check_for_updates(&self) -> DesktopUpdateState {
        let _guard = self.action_lock.lock().await;
        let Some(endpoint) = self.endpoint.clone() else {
            return self.get_state();
        };
        let current = self.get_state();
        if matches!(
            current.status,
            Status::Disabled | Status::Downloading | Status::Preparing | Status::Installing
        ) {
            return current;
        }
        self.commit_state(|d| d.apply_check_start(now_utc_iso8601()));
        diagnostics::info(stage::UPDATER, "开始检查应用更新");

        match self.fetch_official_update(&endpoint).await {
            Ok(Some((release, update))) => {
                diagnostics::info(stage::UPDATER, "发现可用的新版本更新");
                self.commit_state(|d| {
                    d.apply_check_available(release, Some(update), now_utc_iso8601())
                })
            }
            Ok(None) => {
                diagnostics::info(stage::UPDATER, "当前已是最新版本");
                self.commit_state(|d| d.apply_check_no_update(now_utc_iso8601()))
            }
            Err(raw) => self.fail_and_commit("检查更新失败", &raw, |d, msg, id| {
                d.apply_check_failure(now_utc_iso8601(), msg, id)
            }),
        }
    }

    /// Downloads the discovered update artifact within the 512 MiB ceiling and verifies Ed25519.
    pub async fn download_update(&self) -> DesktopUpdateState {
        let _guard = self.action_lock.lock().await;
        if self.endpoint.is_none() {
            return self.get_state();
        }
        let update = {
            let guard = self.inner.lock().expect("lock poisoned");
            if guard.state.status != Status::Available || !guard.state.in_app_update_supported {
                return guard.state.clone();
            }
            guard.discovered.clone()
        };
        let Some(update) = update else {
            return self.get_state();
        };
        self.commit_state(UpdaterData::apply_download_start);
        diagnostics::info(stage::UPDATER, "开始下载并校验更新包");

        match self.download_verified_bytes(&update).await {
            Ok(bytes) => {
                diagnostics::info(stage::UPDATER, "更新包下载并完成 Ed25519 验签");
                self.commit_state(|d| d.apply_download_complete(update.version.clone(), bytes))
            }
            Err((ctx, raw)) => {
                let summary = if ctx == ErrCtx::Verify {
                    "更新包 Ed25519 验签失败，已拒收"
                } else {
                    "下载更新包失败"
                };
                self.fail_and_commit(summary, &raw, |d, msg, id| {
                    d.apply_download_failure(ctx, msg, id)
                })
            }
        }
    }

    /// Gates installation behind safe-exit confirmation/settlement and hands off verified bytes without cloning.
    pub async fn install_update_and_restart(&self, confirmed: bool) -> InstallOutcome {
        let _guard = self.action_lock.lock().await;
        let Some((update, payload)) = self.ready_install_payload() else {
            return InstallOutcome::Failed {
                state: self.get_state(),
            };
        };
        let summary = self.collect_exit_summary().await;
        if !confirmed && summary.has_pending_work() {
            return InstallOutcome::NeedsConfirmation {
                active_turns: summary.active_turns.len(),
                pending_approvals: summary.pending_interactions.len(),
                summary,
            };
        }

        self.commit_state(|d| {
            d.state.status = Status::Preparing;
            d.clear_error(false);
        });
        diagnostics::info(stage::UPDATER, "开始执行更新前安全退出结算");
        if let Err(reason) = self.prepare_safe_exit().await {
            let state = self.fail_and_commit(
                "更新前安全退出结算失败",
                &reason,
                UpdaterData::apply_install_failure,
            );
            return InstallOutcome::Failed { state };
        }

        let installing_state = self.commit_state(|d| {
            d.state.status = Status::Installing;
            d.clear_error(false);
        });
        diagnostics::info(stage::UPDATER, "安全退出结算完成，开始交接安装更新");
        log::logger().flush();

        let install_err =
            match tauri::async_runtime::spawn_blocking(move || update.install(payload.as_slice()))
                .await
            {
                Ok(Ok(())) => None,
                Ok(Err(e)) => Some(e.to_string()),
                Err(e) => Some(e.to_string()),
            };
        if let Some(raw) = install_err {
            let state = self.fail_and_commit("安装更新并重启失败", &raw, |d, base, id| {
                let msg = if base.is_empty() {
                    "安装更新失败，后台会话已安全结算，确认后将自动重启 Pamu".into()
                } else {
                    format!("{base}（后台会话已安全结算，确认后将自动重启 Pamu）")
                };
                d.apply_install_failure(msg, id);
            });
            log::logger().flush();
            // Host runtime and subscriptions are already settled; never leave a zombie UI on a dead runtime.
            let dialog_message = match (&state.message, &state.error_id) {
                (Some(msg), Some(id)) => format!("{msg}\n\n错误编号：{id}"),
                (Some(msg), None) => msg.clone(),
                _ => "安装更新失败，后台会话已安全结算，确认后将自动重启 Pamu。".to_string(),
            };
            let host = self.app.clone();
            use tauri_plugin_dialog::{DialogExt, MessageDialogKind};
            self.app
                .dialog()
                .message(dialog_message)
                .title("Pamu 更新安装失败")
                .kind(MessageDialogKind::Error)
                .show(move |_| {
                    host.state::<ExitCoordinator>().mark_ready_to_exit();
                    host.restart();
                });
            return InstallOutcome::Failed { state };
        }

        #[cfg(not(target_os = "windows"))]
        {
            self.app.state::<ExitCoordinator>().mark_ready_to_exit();
            self.app.restart();
        }
        #[cfg(target_os = "windows")]
        InstallOutcome::Started {
            state: installing_state,
        }
    }

    async fn fetch_official_update(
        &self,
        endpoint: &Url,
    ) -> Result<Option<(DiscoveredRelease, Arc<tauri_plugin_updater::Update>)>, String> {
        let mut builder = self
            .app
            .updater_builder()
            .timeout(UPDATE_CHECK_TIMEOUT)
            .endpoints(vec![endpoint.clone()])
            .map_err(|e| e.to_string())?;
        let proxy_cfg = pamu_adapter_support::http::current_outbound_proxy();
        if proxy_cfg.mode == pamu_adapter_support::http::OutboundProxyMode::Custom
            && let Some(raw_url) = proxy_cfg.custom_url.as_deref()
            && let Ok(parsed_proxy) = Url::parse(raw_url)
        {
            builder = builder.proxy(parsed_proxy);
        }
        let updater = builder.build().map_err(|e| e.to_string())?;
        let Some(update) = updater.check().await.map_err(|e| e.to_string())? else {
            return Ok(None);
        };
        validate_https_url(&update.download_url).map_err(str::to_string)?;
        let release = DiscoveredRelease {
            version: update.version.clone(),
            release_notes: update.body.clone(),
            release_date: update
                .raw_json
                .get("pub_date")
                .and_then(|v| v.as_str())
                .map(str::to_string),
            download_url: update.download_url.to_string(),
        };
        Ok(Some((release, Arc::new(update))))
    }

    async fn download_verified_bytes(
        &self,
        update: &tauri_plugin_updater::Update,
    ) -> Result<Vec<u8>, (ErrCtx, String)> {
        validate_https_url(&update.download_url).map_err(|m| (ErrCtx::Download, m.into()))?;
        let (budget, abort) = (
            Arc::new(DownloadBudget::new(MAX_UPDATE_PAYLOAD_BYTES)),
            Arc::new(Notify::new()),
        );
        let last_progress = Arc::new(Mutex::new(None::<Progress>));
        let (inner, app, b, a) = (
            Arc::clone(&self.inner),
            self.app.clone(),
            Arc::clone(&budget),
            Arc::clone(&abort),
        );

        let download_fut = update.download(
            move |chunk_len, content_len| {
                let Ok(acc) = b.record(chunk_len, content_len) else {
                    a.notify_one();
                    return;
                };
                let next = compute_download_progress(acc, content_len);
                let mut prev = last_progress.lock().expect("lock poisoned");
                if should_emit_progress(*prev, next) {
                    *prev = Some(next);
                    let snap = {
                        let mut g = inner.lock().expect("lock poisoned");
                        g.state.status = Status::Downloading;
                        g.state.download_progress = Some(next);
                        g.clear_error(false);
                        g.state.clone()
                    };
                    let _ = app.emit_to(MAIN_WINDOW, UPDATER_STATE_EVENT, &snap);
                }
            },
            || {},
        );
        let bytes = tokio::select! {
            biased;
            _ = abort.notified() => return Err((ErrCtx::Download, "更新包体积超过安全上限".into())),
            res = download_fut => res.map_err(classify_download_or_verify_error)?,
        };
        if budget.is_exceeded() || bytes.len() as u64 > MAX_UPDATE_PAYLOAD_BYTES {
            return Err((ErrCtx::Download, "更新包体积超过安全上限".into()));
        }
        Ok(bytes)
    }

    fn ready_install_payload(&self) -> Option<(Arc<tauri_plugin_updater::Update>, Arc<Vec<u8>>)> {
        let guard = self.inner.lock().expect("lock poisoned");
        if guard.state.status != Status::Downloaded || !guard.state.in_app_update_supported {
            return None;
        }
        let update = guard.discovered.clone()?;
        Some((update.clone(), guard.verified_bytes_for(&update.version)?))
    }

    async fn collect_exit_summary(&self) -> RuntimeExitSummary {
        match self.app.try_state::<AgentRuntime>() {
            Some(rt) => rt.exit_summary().await,
            None => RuntimeExitSummary::default(),
        }
    }

    async fn prepare_safe_exit(&self) -> Result<(), String> {
        let coordinator = self.app.state::<ExitCoordinator>();
        if !coordinator.begin_shutdown() {
            return Err("应用正在退出或安装更新，请稍候".into());
        }
        let _ = self.app.emit_to(MAIN_WINDOW, EXIT_SETTLING_EVENT, ());
        exit::settle_host_resources_bounded(&self.app, EXIT_TOTAL_BUDGET).await;
        let _ = self.app.state::<ExitCoordinator>().enter_update_install();
        Ok(())
    }

    fn fail_and_commit(
        &self,
        summary: &'static str,
        raw: &str,
        apply: impl FnOnce(&mut UpdaterData, String, String),
    ) -> DesktopUpdateState {
        let id = diagnostics::failure(stage::UPDATER, summary).to_string();
        let msg = sanitize_updater_error(raw);
        self.commit_state(|d| apply(d, msg, id))
    }

    fn commit_state(&self, mutate: impl FnOnce(&mut UpdaterData)) -> DesktopUpdateState {
        let next = {
            let mut guard = self.inner.lock().expect("lock poisoned");
            mutate(&mut guard);
            guard.state.clone()
        };
        let _ = self.app.emit_to(MAIN_WINDOW, UPDATER_STATE_EVENT, &next);
        next
    }
}

/// Runs the cancellable startup-delay + periodic background update check loop.
pub(crate) async fn run_periodic_check_loop<F, Fut>(
    startup_delay: Duration,
    check_interval: Duration,
    shutdown: CancellationToken,
    should_run_startup: impl Fn() -> bool,
    should_run_periodic: impl Fn() -> bool,
    run_check: F,
) where
    F: Fn() -> Fut,
    Fut: Future<Output = ()>,
{
    tokio::select! {
        _ = shutdown.cancelled() => return,
        _ = tokio::time::sleep(startup_delay) => {}
    }
    if should_run_startup() {
        run_check().await;
    }
    let mut ticker = tokio::time::interval_at(Instant::now() + check_interval, check_interval);
    ticker.set_missed_tick_behavior(MissedTickBehavior::Delay);
    loop {
        tokio::select! {
            _ = shutdown.cancelled() => break,
            _ = ticker.tick() => if should_run_periodic() { run_check().await; }
        }
    }
}

pub(crate) fn is_disabled_env_value(raw: Option<&str>) -> bool {
    raw.map(str::trim).is_some_and(|v| {
        v == "1" || v.eq_ignore_ascii_case("true") || v.eq_ignore_ascii_case("yes")
    })
}

pub(crate) fn resolve_endpoint_from_raw(raw: Option<&str>) -> Result<(Url, bool), &'static str> {
    let Some(trimmed) = raw.map(str::trim).filter(|v| !v.is_empty()) else {
        let url = Url::parse(DEFAULT_UPDATE_ENDPOINT).map_err(|_| "更新源地址格式无效")?;
        return Ok((url, false));
    };
    let url = Url::parse(trimmed).map_err(|_| "更新源地址格式无效")?;
    validate_https_url(&url)?;
    Ok((url, true))
}

pub(crate) fn validate_https_url(url: &Url) -> Result<(), &'static str> {
    if !url.username().is_empty() || url.password().is_some() {
        return Err("更新源地址不允许包含内嵌凭据");
    }
    if url.scheme() != "https" {
        return Err("PAMU_UPDATE_ENDPOINT 仅允许 https:// 地址");
    }
    if url.host().is_none() {
        return Err("更新源地址格式无效");
    }
    Ok(())
}

/// Detects the current host binary's packaging format and in-app update capability.
pub fn detect_packaging(endpoint_overridden: bool) -> PackagingCapabilities {
    let appimage_env = std::env::var_os("APPIMAGE");
    detect_packaging_for(
        std::env::consts::OS,
        cfg!(debug_assertions),
        appimage_env.as_deref(),
        endpoint_overridden,
    )
}

pub(crate) fn detect_packaging_for(
    os: &str,
    is_debug: bool,
    appimage_env: Option<&OsStr>,
    endpoint_overridden: bool,
) -> PackagingCapabilities {
    let has_appimage = appimage_env.is_some_and(|v| !v.is_empty());
    let (kind, in_app_update_supported) = match (os, is_debug, has_appimage) {
        ("linux", _, true) => (Pkg::Appimage, true),
        ("windows" | "macos" | "linux", true, _) => (Pkg::Dev, endpoint_overridden),
        ("windows", false, _) => (Pkg::Nsis, true),
        ("macos", false, _) => (Pkg::Dmg, true),
        ("linux", false, false) => (Pkg::Deb, false),
        _ => (Pkg::Unknown, false),
    };
    PackagingCapabilities {
        kind,
        in_app_update_supported,
    }
}

pub(crate) fn compute_download_progress(downloaded: u64, total: Option<u64>) -> Progress {
    let percent = total
        .filter(|&t| t > 0)
        .map(|t| (downloaded.saturating_mul(100) / t).min(100) as u8);
    Progress {
        downloaded_bytes: downloaded,
        total_bytes: total,
        percent,
    }
}

pub(crate) fn should_emit_progress(prev: Option<Progress>, next: Progress) -> bool {
    let Some(prev) = prev else { return true };
    if let (Some(p), Some(n)) = (prev.percent, next.percent) {
        return n == 100 || n >= p.saturating_add(2);
    }
    next.downloaded_bytes.saturating_sub(prev.downloaded_bytes) >= PROGRESS_EMIT_BYTE_STEP
}

pub(crate) fn sanitize_updater_error(raw: &str) -> String {
    let redacted = redact_secrets(raw.lines().next().unwrap_or("").trim());
    truncate_utf8_head(&redacted, MAX_UPDATER_ERROR_MESSAGE_BYTES).0
}

pub(crate) fn classify_download_or_verify_error(
    error: tauri_plugin_updater::Error,
) -> (ErrCtx, String) {
    let ctx = match error {
        tauri_plugin_updater::Error::Minisign(_)
        | tauri_plugin_updater::Error::Base64(_)
        | tauri_plugin_updater::Error::SignatureUtf8(_)
        | tauri_plugin_updater::Error::SignedVersionMismatch { .. }
        | tauri_plugin_updater::Error::MissingSignedVersion => ErrCtx::Verify,
        _ => ErrCtx::Download,
    };
    (ctx, error.to_string())
}

fn now_utc_iso8601() -> String {
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_secs());
    format_utc_iso8601_timestamp(secs)
}
