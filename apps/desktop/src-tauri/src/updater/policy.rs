//! Stateless policy, packaging detection, URL validation, progress throttling, and error
//! sanitization helpers for the desktop auto-updater subsystem.

use std::{
    ffi::OsStr,
    time::{SystemTime, UNIX_EPOCH},
};

use pamu_agent_runtime::{
    DEFAULT_UPDATE_ENDPOINT, format_utc_iso8601_timestamp, redact_secrets, truncate_utf8_head,
    updater::{
        DesktopUpdateDownloadProgress as Progress, DesktopUpdateErrorContext as ErrCtx,
        DesktopUpdatePackagingKind as Pkg, UpdaterMessageCode,
    },
};
use tauri::Url;

const MAX_UPDATER_ERROR_MESSAGE_BYTES: usize = 512;
const PROGRESS_EMIT_BYTE_STEP: u64 = 256 * 1024;

/// Resolved packaging classification and in-app updater capability for the running build.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct PackagingCapabilities {
    pub kind: Pkg,
    pub in_app_update_supported: bool,
}

/// Returns whether an env var string explicitly disables auto-update checks (`1`, `true`, `yes`).
pub(crate) fn is_disabled_env_value(raw: Option<&str>) -> bool {
    raw.map(str::trim).is_some_and(|v| {
        v == "1" || v.eq_ignore_ascii_case("true") || v.eq_ignore_ascii_case("yes")
    })
}

/// Resolves and validates the HTTPS update manifest endpoint from an optional env override.
pub(crate) fn resolve_endpoint_from_raw(
    raw: Option<&str>,
) -> Result<(Url, bool), UpdaterMessageCode> {
    let Some(trimmed) = raw.map(str::trim).filter(|v| !v.is_empty()) else {
        let url = Url::parse(DEFAULT_UPDATE_ENDPOINT)
            .map_err(|_| UpdaterMessageCode::EndpointInvalidUrl)?;
        return Ok((url, false));
    };
    let url = Url::parse(trimmed).map_err(|_| UpdaterMessageCode::EndpointInvalidUrl)?;
    validate_https_url(&url)?;
    Ok((url, true))
}

/// Enforces HTTPS scheme, non-empty host, and zero embedded credentials on update URLs.
pub(crate) fn validate_https_url(url: &Url) -> Result<(), UpdaterMessageCode> {
    if !url.username().is_empty() || url.password().is_some() {
        return Err(UpdaterMessageCode::EndpointEmbeddedCredentials);
    }
    if url.scheme() != "https" {
        return Err(UpdaterMessageCode::EndpointHttpsRequired);
    }
    if url.host().is_none() {
        return Err(UpdaterMessageCode::EndpointInvalidUrl);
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

/// Pure packaging classifier parameterized for cross-platform unit tests.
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

/// Computes bounded download progress with optional percentage clamped to `0..=100`.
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

/// Throttles download progress IPC emissions to 2% steps or 256 KiB increments.
pub(crate) fn should_emit_progress(prev: Option<Progress>, next: Progress) -> bool {
    let Some(prev) = prev else { return true };
    if let (Some(p), Some(n)) = (prev.percent, next.percent) {
        return n == 100 || n >= p.saturating_add(2);
    }
    next.downloaded_bytes.saturating_sub(prev.downloaded_bytes) >= PROGRESS_EMIT_BYTE_STEP
}

/// Redacts secrets and truncates raw updater error text to a single bounded UTF-8 line.
pub(crate) fn sanitize_updater_error(raw: &str) -> String {
    let redacted = redact_secrets(raw.lines().next().unwrap_or("").trim());
    truncate_utf8_head(&redacted, MAX_UPDATER_ERROR_MESSAGE_BYTES).0
}

/// Maps `tauri-plugin-updater` download/signature errors into Pamu's structured error context and code.
pub(crate) fn classify_download_or_verify_error(
    error: tauri_plugin_updater::Error,
) -> (ErrCtx, UpdaterMessageCode, Option<String>) {
    let (ctx, code) = match error {
        tauri_plugin_updater::Error::Minisign(_)
        | tauri_plugin_updater::Error::Base64(_)
        | tauri_plugin_updater::Error::SignatureUtf8(_)
        | tauri_plugin_updater::Error::SignedVersionMismatch { .. }
        | tauri_plugin_updater::Error::MissingSignedVersion => (
            ErrCtx::Verify,
            UpdaterMessageCode::SignatureVerificationFailed,
        ),
        _ => (ErrCtx::Download, UpdaterMessageCode::DownloadFailed),
    };
    (ctx, code, Some(error.to_string()))
}

/// Formats the current wall-clock UTC timestamp in ISO 8601 format for updater state snapshots.
pub(crate) fn now_utc_iso8601() -> String {
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_secs());
    format_utc_iso8601_timestamp(secs)
}

/// Validates and constructs an optional `reqwest::Proxy` from `OutboundProxyConfig` and optional
/// hydrated credentials, failing closed whenever `Custom` mode specifies an empty or malformed URL.
pub(crate) fn build_updater_proxy(
    proxy_cfg: &pamu_platform::http::OutboundProxyConfig,
    credentials: Option<&pamu_platform::http::OutboundProxyCredentials>,
) -> Result<Option<reqwest::Proxy>, String> {
    proxy_cfg.build_reqwest_proxy_with_credentials(credentials)
}

/// Decision produced by pre-install remote manifest re-verification before shutting down the host.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum PreInstallReverifyDecision {
    /// Target version is still advertised or remote check hit a transient network/timeout error.
    Proceed,
    /// Remote manifest no longer advertises any newer release; cached version was withdrawn.
    Withdrawn,
    /// Remote manifest now advertises a different release version; cached version was superseded.
    Superseded { advertised_version: String },
}

/// Follow-up action triggered after an update check or opt-in toggle when auto-download is enabled.
/// Never performs unattended installation or restarts; downloads stop at `Status::Downloaded`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum AutoUpdateFollowup {
    None,
    DownloadOnly,
}

/// Decides whether the host should start background network update checks for this build.
/// Always skips background checks on `Dev` builds while keeping manual checks available.
pub(crate) fn should_enable_background_checks(has_endpoint: bool, packaging_kind: Pkg) -> bool {
    has_endpoint && packaging_kind != Pkg::Dev
}

/// Decides whether a scheduled background update check tick should execute given user preference
/// and current updater status, preserving already-downloaded verified packages (`Status::Downloaded`).
pub(crate) fn should_run_background_check(
    auto_check_enabled: bool,
    status: pamu_agent_runtime::updater::DesktopUpdateStatus,
) -> bool {
    use pamu_agent_runtime::updater::DesktopUpdateStatus;
    auto_check_enabled
        && !matches!(
            status,
            DesktopUpdateStatus::Disabled
                | DesktopUpdateStatus::Checking
                | DesktopUpdateStatus::Downloading
                | DesktopUpdateStatus::Downloaded
                | DesktopUpdateStatus::Preparing
                | DesktopUpdateStatus::Installing
        )
}

/// Decides whether an automatic background download should run.
/// Requires `auto_check_updates` to remain enabled alongside `auto_download_updates`
/// so the host always matches the disabled dependent toggle in Settings -> About.
pub(crate) fn resolve_auto_update_followup(
    auto_check_enabled: bool,
    auto_download_enabled: bool,
    status: pamu_agent_runtime::updater::DesktopUpdateStatus,
    in_app_update_supported: bool,
) -> AutoUpdateFollowup {
    use pamu_agent_runtime::updater::DesktopUpdateStatus;
    if !auto_check_enabled || !auto_download_enabled || !in_app_update_supported {
        return AutoUpdateFollowup::None;
    }
    match status {
        DesktopUpdateStatus::Available => AutoUpdateFollowup::DownloadOnly,
        _ => AutoUpdateFollowup::None,
    }
}

/// Returns whether a host wake jump should trigger an overdue periodic update check.
/// Respects `auto_check_enabled` and requires wall-clock elapsed time since the previous check
/// to meet or exceed `interval_ms` (or that no check has completed yet).
pub(crate) fn is_periodic_update_check_overdue(
    auto_check_enabled: bool,
    last_check_epoch_ms: Option<i64>,
    now_ms: i64,
    interval_ms: i64,
) -> bool {
    if !auto_check_enabled {
        return false;
    }
    last_check_epoch_ms.is_none_or(|last_ms| now_ms.saturating_sub(last_ms) >= interval_ms)
}

/// Evaluates a bounded pre-install manifest re-check against the locally verified target version.
/// Transient network/timeout errors (`Err(_)`) allow offline installation of the Ed25519-verified payload.
pub(crate) fn evaluate_pre_install_reverify(
    target_version: &str,
    recheck_result: Result<Option<&str>, ()>,
) -> PreInstallReverifyDecision {
    match recheck_result {
        Ok(Some(advertised)) if advertised == target_version => PreInstallReverifyDecision::Proceed,
        Ok(Some(advertised)) => PreInstallReverifyDecision::Superseded {
            advertised_version: advertised.to_string(),
        },
        Ok(None) => PreInstallReverifyDecision::Withdrawn,
        Err(()) => PreInstallReverifyDecision::Proceed,
    }
}

/// Formats the native OS error dialog title and body when installer handoff fails after host settlement.
pub(crate) fn format_install_failure_dialog(
    english: bool,
    message: Option<&str>,
    error_id: Option<&str>,
) -> (&'static str, String) {
    if english {
        let title = "Pamu Update Failed";
        let base = "Failed to install the update. Active tasks have been safely settled; Pamu will restart once you confirm.";
        let body = match error_id.map(str::trim).filter(|id| !id.is_empty()) {
            Some(id) => format!("{base}\n\nError ID: {id}"),
            None => base.to_string(),
        };
        (title, body)
    } else {
        let title = "Pamu 更新安装失败";
        let base = message
            .map(str::trim)
            .filter(|msg| !msg.is_empty())
            .unwrap_or("安装更新失败，后台任务已安全结算，确认后将自动重启 Pamu。");
        let body = match error_id.map(str::trim).filter(|id| !id.is_empty()) {
            Some(id) => format!("{base}\n\n错误编号：{id}"),
            None => base.to_string(),
        };
        (title, body)
    }
}
