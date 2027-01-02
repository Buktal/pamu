//! Host desktop auto-updater service built directly on `tauri-plugin-updater`.
//! Enforces HTTPS-only endpoints, 512 MiB bounded streaming downloads, Ed25519 signature
//! verification, zero-copy install handoff, startup + 6-hour periodic checks, version
//! withdrawal invalidation, and Pamu's unified safe-exit barrier.

use std::{
    future::Future,
    sync::{Arc, Mutex},
    time::Duration,
};

use pamu_agent_runtime::{
    AUTO_UPDATE_CHECK_INTERVAL_MS, AUTO_UPDATE_STARTUP_DELAY_MS,
    diagnostics::{self, stage},
    model::RuntimeExitSummary,
    now_epoch_millis,
    updater::{
        DesktopUpdateDownloadProgress as Progress, DesktopUpdateErrorContext as ErrCtx,
        DesktopUpdateInstallOutcome as InstallOutcome, DesktopUpdateState,
        DesktopUpdateStatus as Status, UpdaterMessageCode,
    },
};
use pamu_platform::http::{
    OutboundProxyConfig, OutboundProxyCredentials, OutboundProxyMode, apply_custom_root_certs,
    current_outbound_proxy_with_credentials, current_outbound_proxy_with_credentials_and_certs,
};
use tauri::{AppHandle, Manager, Url};
use tauri_plugin_updater::UpdaterExt;
use tauri_specta::Event;
use tokio::{
    sync::{Mutex as AsyncMutex, Notify, broadcast},
    time::{Instant, MissedTickBehavior},
};
use tokio_util::sync::CancellationToken;

use crate::{
    host::DesktopHost,
    host_store::settings::SettingsStore,
    ipc::events::{ExitSettlingEvent, UpdaterStateEvent},
    lifecycle::{
        MAIN_WINDOW,
        exit::{self, EXIT_TOTAL_BUDGET},
        wake_monitor::WakeSignal,
    },
};

use super::policy::{
    PreInstallReverifyDecision, build_updater_proxy, classify_download_or_verify_error,
    compute_download_progress, detect_packaging, evaluate_pre_install_reverify,
    format_install_failure_dialog, is_disabled_env_value, is_periodic_update_check_overdue,
    now_utc_iso8601, resolve_auto_update_followup, resolve_endpoint_from_raw,
    sanitize_updater_error, should_emit_progress, should_enable_background_checks,
    should_run_background_check, validate_https_url,
};
pub(crate) use super::state::{DiscoveredRelease, DownloadBudget, UpdaterData};

/// Upper bound on an update artifact downloaded into memory before Ed25519 verification (512 MiB).
pub const MAX_UPDATE_PAYLOAD_BYTES: u64 = 512 * 1024 * 1024;
const UPDATE_ENDPOINT_ENV_VAR: &str = "PAMU_UPDATE_ENDPOINT";
const DISABLE_AUTO_UPDATE_ENV_VAR: &str = "PAMU_DISABLE_AUTO_UPDATE";
const UPDATE_CHECK_TIMEOUT: Duration = Duration::from_secs(60);
const UPDATE_DOWNLOAD_TIMEOUT: Duration = Duration::from_secs(600);
const PRE_INSTALL_REVERIFY_TIMEOUT: Duration = Duration::from_secs(5);

/// Attempts to acquire the updater single-flight lock without blocking, returning the current
/// state snapshot immediately if another updater operation already holds the lock.
pub(super) fn try_lock_action_or_snapshot<'a>(
    action_lock: &'a AsyncMutex<()>,
    inner: &Mutex<UpdaterData>,
) -> Result<tokio::sync::MutexGuard<'a, ()>, Box<DesktopUpdateState>> {
    action_lock
        .try_lock()
        .map_err(|_| Box::new(inner.lock().expect("lock poisoned").state.clone()))
}

/// Reports whether an update check must return immediately without mutating state or touching the network.
pub(super) fn should_skip_update_check(status: Status, background: bool) -> bool {
    matches!(
        status,
        Status::Disabled | Status::Downloading | Status::Preparing | Status::Installing
    ) || (background && status == Status::Downloaded)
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
        let (endpoint, overridden, disabled_code, err_id) = if disabled {
            (None, false, Some(UpdaterMessageCode::DisabledByEnv), None)
        } else {
            match resolve_endpoint_from_raw(std::env::var(UPDATE_ENDPOINT_ENV_VAR).ok().as_deref())
            {
                Ok((url, overridden)) => (Some(url), overridden, None, None),
                Err(code) => {
                    let id = diagnostics::failure(stage::UPDATER, "PAMU_UPDATE_ENDPOINT 配置无效")
                        .to_string();
                    (None, false, Some(code), Some(id))
                }
            }
        };
        let data = UpdaterData::new(
            version,
            detect_packaging(overridden),
            overridden,
            disabled_code,
            err_id,
        );
        Self {
            app,
            endpoint,
            action_lock: Arc::new(AsyncMutex::new(())),
            inner: Arc::new(Mutex::new(data)),
        }
    }

    /// Starts the host-owned startup delay (15s), 6-hour periodic check loop, and wake-overdue checks.
    /// Skips background checks entirely on `Dev` builds or when no valid endpoint is configured.
    pub fn start_background_checks(
        &self,
        settings: Arc<SettingsStore>,
        wake_rx: broadcast::Receiver<WakeSignal>,
    ) {
        if !should_enable_background_checks(
            self.endpoint.is_some(),
            self.get_state().packaging_kind,
        ) {
            return;
        }
        let host = self.app.state::<DesktopHost>();
        let (startup_settings, wake_settings) = (Arc::clone(&settings), Arc::clone(&settings));
        let (startup_mgr, periodic_mgr, wake_mgr, check_mgr) =
            (self.clone(), self.clone(), self.clone(), self.clone());
        host.exit.track_background_task(run_periodic_check_loop(
            Duration::from_millis(AUTO_UPDATE_STARTUP_DELAY_MS),
            Duration::from_millis(AUTO_UPDATE_CHECK_INTERVAL_MS),
            host.exit.shutdown_token(),
            wake_rx,
            move || {
                let state = startup_mgr.get_state();
                state.checked_at.is_none()
                    && should_run_background_check(
                        startup_settings.current().auto_check_updates,
                        state.status,
                    )
            },
            move || {
                should_run_background_check(
                    settings.current().auto_check_updates,
                    periodic_mgr.get_state().status,
                )
            },
            move |wall_time_ms| {
                let state = wake_mgr.get_state();
                should_run_background_check(
                    wake_settings.current().auto_check_updates,
                    state.status,
                ) && is_periodic_update_check_overdue(
                    true,
                    wake_mgr.last_check_epoch_ms(),
                    wall_time_ms,
                    AUTO_UPDATE_CHECK_INTERVAL_MS as i64,
                )
            },
            move || {
                let mgr = check_mgr.clone();
                async move {
                    let _ = mgr.check_for_updates_background().await;
                }
            },
        ));
    }

    /// Returns a cloned snapshot of the current desktop updater state.
    pub fn get_state(&self) -> DesktopUpdateState {
        self.inner.lock().expect("lock poisoned").state.clone()
    }

    /// Returns the wall-clock epoch milliseconds of the most recent update check attempt, if any.
    pub(crate) fn last_check_epoch_ms(&self) -> Option<i64> {
        self.inner
            .lock()
            .expect("lock poisoned")
            .last_check_epoch_ms
    }

    /// Spawns a tracked background download pass when auto-check and auto-download are both enabled.
    /// Never triggers unattended installation or restarts; stops at `Status::Downloaded`.
    pub fn maybe_trigger_auto_download(&self) {
        let state = self.get_state();
        let (check_enabled, download_enabled) = self.auto_update_flags();
        let followup = resolve_auto_update_followup(
            check_enabled,
            download_enabled,
            state.status,
            state.in_app_update_supported,
        );
        if followup == super::policy::AutoUpdateFollowup::None {
            return;
        }
        let mgr = self.clone();
        self.app
            .state::<DesktopHost>()
            .exit
            .track_background_task(async move {
                if followup == super::policy::AutoUpdateFollowup::DownloadOnly {
                    let _ = mgr.download_update().await;
                }
            });
    }

    /// Reads current auto-check and auto-download flags from host settings.
    fn auto_update_flags(&self) -> (bool, bool) {
        self.app
            .try_state::<DesktopHost>()
            .and_then(|host| {
                let services = host.services()?;
                let current = services.settings.current();
                Some((current.auto_check_updates, current.auto_download_updates))
            })
            .unwrap_or((false, false))
    }

    /// Runs a non-blocking single-flight HTTPS update manifest check via `tauri-plugin-updater`.
    pub async fn check_for_updates(&self) -> DesktopUpdateState {
        self.check_for_updates_with_mode(false).await
    }

    /// Runs a background update check that preserves an already-downloaded verified package.
    pub(super) async fn check_for_updates_background(&self) -> DesktopUpdateState {
        self.check_for_updates_with_mode(true).await
    }

    async fn check_for_updates_with_mode(&self, background: bool) -> DesktopUpdateState {
        let guard = match try_lock_action_or_snapshot(&self.action_lock, &self.inner) {
            Ok(guard) => guard,
            Err(snapshot) => return *snapshot,
        };
        let Some(endpoint) = self.endpoint.clone() else {
            return self.get_state();
        };
        let current = self.get_state();
        if should_skip_update_check(current.status, background) {
            return current;
        }
        self.commit_state(|d| {
            d.record_check_epoch_ms(now_epoch_millis());
            d.apply_check_start(now_utc_iso8601());
        });
        diagnostics::info(stage::UPDATER, "开始检查应用更新");

        let next = match self.fetch_official_update(&endpoint).await {
            Ok(Some((release, update, proxy_cfg))) => {
                diagnostics::info(stage::UPDATER, "发现可用的新版本更新");
                self.commit_state(|d| {
                    d.record_check_epoch_ms(now_epoch_millis());
                    d.discovered_proxy = Some(proxy_cfg);
                    d.apply_check_available(release, Some(update), now_utc_iso8601());
                })
            }
            Ok(None) => {
                diagnostics::info(stage::UPDATER, "当前已是最新版本");
                self.commit_state(|d| {
                    d.record_check_epoch_ms(now_epoch_millis());
                    d.apply_check_no_update(now_utc_iso8601());
                })
            }
            Err((code, raw)) => self.fail_and_commit(
                "检查更新失败",
                code,
                raw.as_deref(),
                |d, c, msg, id| {
                    d.record_check_epoch_ms(now_epoch_millis());
                    d.apply_check_failure(now_utc_iso8601(), c, msg, id);
                },
            ),
        };
        drop(guard);
        if next.status == Status::Available || next.status == Status::Downloaded {
            self.maybe_trigger_auto_download();
        }
        next
    }

    /// Downloads the discovered update artifact within the 512 MiB ceiling and verifies Ed25519.
    pub async fn download_update(&self) -> DesktopUpdateState {
        let _guard = match try_lock_action_or_snapshot(&self.action_lock, &self.inner) {
            Ok(guard) => guard,
            Err(snapshot) => return *snapshot,
        };
        let Some(endpoint) = self.endpoint.clone() else {
            return self.get_state();
        };
        let (update, discovered_proxy) = {
            let guard = self.inner.lock().expect("lock poisoned");
            if guard.state.status != Status::Available || !guard.state.in_app_update_supported {
                return guard.state.clone();
            }
            (guard.discovered.clone(), guard.discovered_proxy.clone())
        };
        let Some(mut update) = update else {
            return self.get_state();
        };
        let current_proxy = current_outbound_proxy_with_credentials();
        if discovered_proxy.as_ref() != Some(&current_proxy) {
            match self.fetch_official_update(&endpoint).await {
                Ok(Some((release, fresh_update, fresh_proxy))) => {
                    self.commit_state(|d| {
                        d.discovered_proxy = Some(fresh_proxy);
                        d.apply_check_available(
                            release,
                            Some(Arc::clone(&fresh_update)),
                            now_utc_iso8601(),
                        );
                    });
                    update = fresh_update;
                }
                Ok(None) => {
                    return self.commit_state(|d| d.apply_check_no_update(now_utc_iso8601()));
                }
                Err((code, raw)) => {
                    let dl_code = if code == UpdaterMessageCode::CheckFailed {
                        UpdaterMessageCode::DownloadFailed
                    } else {
                        code
                    };
                    return self.fail_and_commit(
                        "下载更新包失败",
                        dl_code,
                        raw.as_deref(),
                        |d, c, msg, id| d.apply_download_failure(ErrCtx::Download, c, msg, id),
                    );
                }
            }
        }
        self.commit_state(UpdaterData::apply_download_start);
        diagnostics::info(stage::UPDATER, "开始下载并校验更新包");

        match self.download_verified_bytes(&update).await {
            Ok(bytes) => {
                diagnostics::info(stage::UPDATER, "更新包下载并完成 Ed25519 验签");
                self.commit_state(|d| d.apply_download_complete(update.version.clone(), bytes))
            }
            Err((ctx, code, raw)) => {
                let summary = if ctx == ErrCtx::Verify {
                    "更新包 Ed25519 验签失败，已拒收"
                } else {
                    "下载更新包失败"
                };
                self.fail_and_commit(summary, code, raw.as_deref(), |d, c, msg, id| {
                    d.apply_download_failure(ctx, c, msg, id)
                })
            }
        }
    }

    /// Gates installation behind data-action mutual exclusion, 5-second manifest re-verification,
    /// safe-exit settlement, tray cleanup, and zero-copy verified installer handoff.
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

        let Some(_data_action_guard) = self.app.state::<DesktopHost>().exit.try_begin_data_action()
        else {
            let state = self.fail_and_commit(
                "数据维护操作进行中，暂不可安装更新",
                UpdaterMessageCode::DataActionInProgress,
                None,
                UpdaterData::apply_install_failure,
            );
            return InstallOutcome::Failed { state };
        };

        // Transition immediately after acquiring the data-action guard so the UI reflects
        // preparation before the bounded 5-second remote manifest re-verification begins.
        self.commit_state(UpdaterData::apply_install_prepare);

        if let Some(aborted_state) = self.reverify_before_install(&update.version).await {
            return InstallOutcome::Failed {
                state: aborted_state,
            };
        }

        diagnostics::info(stage::UPDATER, "开始执行更新前安全退出结算");
        if let Err(code) = self.prepare_safe_exit().await {
            let state = self.fail_and_commit(
                "更新前安全退出结算失败",
                code,
                None,
                UpdaterData::apply_install_failure,
            );
            return InstallOutcome::Failed { state };
        }

        let installing_state = self.commit_state(|d| {
            d.state.status = Status::Installing;
            d.clear_error(false);
        });
        crate::lifecycle::tray::remove_system_tray(&self.app);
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
            return InstallOutcome::Failed {
                state: self.handle_post_settlement_install_failure(&raw),
            };
        }

        #[cfg(not(target_os = "windows"))]
        {
            exit::schedule_host_transition(&self.app, false);
        }
        InstallOutcome::Started {
            state: installing_state,
        }
    }

    /// Re-verifies the remote update manifest with a 5-second timeout before settling host exit.
    /// Aborts and clears cached bytes if the version was withdrawn or superseded; allows offline
    /// installation of already Ed25519-verified bytes on transient network/timeout errors.
    async fn reverify_before_install(&self, target_version: &str) -> Option<DesktopUpdateState> {
        let endpoint = self.endpoint.clone()?;
        let recheck = tokio::time::timeout(
            PRE_INSTALL_REVERIFY_TIMEOUT,
            self.fetch_official_update(&endpoint),
        )
        .await;
        match recheck {
            Ok(Ok(fetched)) => {
                let advertised = fetched.as_ref().map(|(rel, _, _)| rel.version.as_str());
                match evaluate_pre_install_reverify(target_version, Ok(advertised)) {
                    PreInstallReverifyDecision::Proceed => None,
                    PreInstallReverifyDecision::Withdrawn => {
                        diagnostics::info(
                            stage::UPDATER,
                            "安装前复核发现目标版本已被撤回，已清理缓存",
                        );
                        let checked_at = now_utc_iso8601();
                        let state = self.commit_state(|d| {
                            d.apply_check_no_update(checked_at);
                            d.state.message_code = Some(UpdaterMessageCode::VersionWithdrawn);
                        });
                        Some(state)
                    }
                    PreInstallReverifyDecision::Superseded { .. } => {
                        diagnostics::info(
                            stage::UPDATER,
                            "安装前复核发现线上版本已变更，已取消旧版本安装",
                        );
                        let checked_at = now_utc_iso8601();
                        let (release, fresh_update, fresh_proxy) =
                            fetched.expect("superseded has release");
                        let state = self.commit_state(|d| {
                            d.discovered_proxy = Some(fresh_proxy);
                            d.apply_check_available(release, Some(fresh_update), checked_at);
                            d.state.message_code = Some(UpdaterMessageCode::VersionSuperseded);
                        });
                        Some(state)
                    }
                }
            }
            Ok(Err(_)) | Err(_) => {
                diagnostics::info(
                    stage::UPDATER,
                    "安装前远端复核超时或离线，继续安装已验签缓存包",
                );
                None
            }
        }
    }

    /// Surfaces a bilingual native OS error dialog when installer handoff fails after settlement.
    fn handle_post_settlement_install_failure(&self, raw: &str) -> DesktopUpdateState {
        let state = self.fail_and_commit(
            "安装更新并重启失败",
            UpdaterMessageCode::InstallFailedPostSettlement,
            Some(raw),
            |d, code, msg, id| {
                d.apply_install_failure(code, msg, id);
                d.state.can_retry = false;
            },
        );
        log::logger().flush();
        if let Some(window) = self.app.get_window(MAIN_WINDOW) {
            let _ = window.hide();
        }
        let language = self
            .app
            .try_state::<DesktopHost>()
            .and_then(|host| {
                host.services()
                    .map(|services| services.settings.current().language)
            })
            .unwrap_or_default();
        let english = crate::host_store::settings::resolve_is_english(language);
        let (title, dialog_message) =
            format_install_failure_dialog(english, None, state.error_id.as_deref());
        let host = self.app.clone();
        use tauri_plugin_dialog::{DialogExt, MessageDialogKind};
        self.app
            .dialog()
            .message(dialog_message)
            .title(title)
            .kind(MessageDialogKind::Error)
            .show(move |_| {
                exit::schedule_host_transition(&host, false);
            });
        state
    }

    async fn fetch_official_update(
        &self,
        endpoint: &Url,
    ) -> Result<
        Option<(
            DiscoveredRelease,
            Arc<tauri_plugin_updater::Update>,
            (OutboundProxyConfig, Option<OutboundProxyCredentials>),
        )>,
        (UpdaterMessageCode, Option<String>),
    > {
        let before_exit_host = self.app.clone();
        let mut builder = self
            .app
            .updater_builder()
            .timeout(UPDATE_CHECK_TIMEOUT)
            .endpoints(vec![endpoint.clone()])
            .map_err(|e| (UpdaterMessageCode::CheckFailed, Some(e.to_string())))?
            .on_before_exit(move || {
                log::logger().flush();
                crate::lifecycle::tray::remove_system_tray(&before_exit_host);
                tauri_plugin_single_instance::destroy(&before_exit_host);
                before_exit_host
                    .state::<DesktopHost>()
                    .exit
                    .mark_ready_to_exit();
            });
        let (proxy_cfg, proxy_creds, custom_certs) =
            current_outbound_proxy_with_credentials_and_certs();
        let custom_proxy = build_updater_proxy(&proxy_cfg, proxy_creds.as_ref())
            .map_err(|e| (UpdaterMessageCode::CheckFailed, Some(e)))?;
        if matches!(
            proxy_cfg.mode,
            OutboundProxyMode::Direct | OutboundProxyMode::Custom
        ) {
            builder = builder.no_proxy();
        }
        builder = builder.configure_client(move |mut client| {
            client = apply_custom_root_certs(client, &custom_certs);
            client = client.redirect(reqwest::redirect::Policy::custom(|attempt| {
                if attempt.previous().len() >= 10 {
                    attempt.error("too many redirects")
                } else if attempt.url().scheme() != "https" {
                    attempt.error("non-https redirect blocked")
                } else {
                    attempt.follow()
                }
            }));
            if let Some(proxy) = &custom_proxy {
                client = client.proxy(proxy.clone());
            }
            client
        });
        let updater = builder
            .build()
            .map_err(|e| (UpdaterMessageCode::CheckFailed, Some(e.to_string())))?;
        let Some(update) = updater
            .check()
            .await
            .map_err(|e| (UpdaterMessageCode::CheckFailed, Some(e.to_string())))?
        else {
            return Ok(None);
        };
        validate_https_url(&update.download_url).map_err(|code| (code, None))?;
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
        Ok(Some((release, Arc::new(update), (proxy_cfg, proxy_creds))))
    }

    async fn download_verified_bytes(
        &self,
        update: &tauri_plugin_updater::Update,
    ) -> Result<Vec<u8>, (ErrCtx, UpdaterMessageCode, Option<String>)> {
        validate_https_url(&update.download_url).map_err(|code| (ErrCtx::Download, code, None))?;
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
                    let _ = UpdaterStateEvent(snap).emit_to(&app, MAIN_WINDOW);
                }
            },
            || {},
        );
        let bytes = tokio::select! {
            biased;
            _ = abort.notified() => {
                return Err((ErrCtx::Download, UpdaterMessageCode::DownloadSizeExceeded, None));
            }
            _ = tokio::time::sleep(UPDATE_DOWNLOAD_TIMEOUT) => {
                return Err((ErrCtx::Download, UpdaterMessageCode::DownloadTimeout, None));
            }
            res = download_fut => res.map_err(classify_download_or_verify_error)?,
        };
        if budget.is_exceeded() || bytes.len() as u64 > MAX_UPDATE_PAYLOAD_BYTES {
            return Err((
                ErrCtx::Download,
                UpdaterMessageCode::DownloadSizeExceeded,
                None,
            ));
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
        let runtime = self
            .app
            .try_state::<DesktopHost>()
            .and_then(|host| host.services().map(|services| services.runtime.clone()));
        match runtime {
            Some(rt) => rt.exit_summary().await,
            None => RuntimeExitSummary::default(),
        }
    }

    async fn prepare_safe_exit(&self) -> Result<(), UpdaterMessageCode> {
        let host = self.app.state::<DesktopHost>();
        if !host.exit.begin_shutdown() {
            return Err(UpdaterMessageCode::HostExiting);
        }
        host.exit.reset_draft_flush_ack();
        let _ = ExitSettlingEvent(()).emit_to(&self.app, MAIN_WINDOW);
        if host.startup.is_ready() {
            host.exit
                .wait_for_draft_flush(exit::DRAFT_FLUSH_ACK_BUDGET)
                .await;
        }
        exit::settle_host_resources_bounded(&self.app, EXIT_TOTAL_BUDGET).await;
        let _ = self.app.state::<DesktopHost>().exit.enter_update_install();
        Ok(())
    }

    fn fail_and_commit(
        &self,
        summary: &'static str,
        code: UpdaterMessageCode,
        raw: Option<&str>,
        apply: impl FnOnce(&mut UpdaterData, UpdaterMessageCode, Option<String>, String),
    ) -> DesktopUpdateState {
        let msg = raw.map(sanitize_updater_error).filter(|s| !s.is_empty());
        let id =
            diagnostics::failure_with_detail(stage::UPDATER, summary, msg.as_deref()).to_string();
        self.commit_state(|d| apply(d, code, msg, id))
    }

    fn commit_state(&self, mutate: impl FnOnce(&mut UpdaterData)) -> DesktopUpdateState {
        let next = {
            let mut guard = self.inner.lock().expect("lock poisoned");
            mutate(&mut guard);
            guard.state.clone()
        };
        let _ = UpdaterStateEvent(next.clone()).emit_to(&self.app, MAIN_WINDOW);
        next
    }
}

/// Runs the cancellable startup-delay, periodic interval, and host-wake overdue update check loop.
#[expect(
    clippy::too_many_arguments,
    reason = "injectable intervals, shutdown token, wake receiver, and policy predicates enable deterministic testing"
)]
pub(crate) async fn run_periodic_check_loop<F, Fut>(
    startup_delay: Duration,
    check_interval: Duration,
    shutdown: CancellationToken,
    mut wake_rx: broadcast::Receiver<WakeSignal>,
    should_run_startup: impl Fn() -> bool,
    should_run_periodic: impl Fn() -> bool,
    should_run_on_wake: impl Fn(i64) -> bool,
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
            _ = ticker.tick() => {
                if should_run_periodic() {
                    run_check().await;
                }
            }
            wake = wake_rx.recv() => {
                let wall_time_ms = match wake {
                    Ok(signal) => signal.event.wall_time_ms,
                    Err(broadcast::error::RecvError::Lagged(_)) => now_epoch_millis(),
                    Err(broadcast::error::RecvError::Closed) => break,
                };
                if should_run_on_wake(wall_time_ms) {
                    run_check().await;
                    ticker.reset();
                }
            }
        }
    }
}
