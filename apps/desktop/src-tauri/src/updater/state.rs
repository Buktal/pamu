//! Pure deterministic state machine for desktop auto-updates and safe-exit
//! `preparing -> installing` handoff orchestration.

use pamu_agent_runtime::{
    DEFAULT_RELEASES_PAGE_URL, redact_secrets, truncate_utf8_head,
    updater::{
        DesktopUpdateDownloadProgress, DesktopUpdateErrorContext, DesktopUpdatePackagingKind,
        DesktopUpdateState, DesktopUpdateStatus,
    },
};

use super::packaging::PackagingCapabilities;

/// Maximum UTF-8 byte length retained in an updater error message surfaced to the UI.
const MAX_UPDATER_ERROR_MESSAGE_BYTES: usize = 512;

/// Minimum byte delta between throttled progress emissions when `total_bytes` is unknown.
const PROGRESS_EMIT_BYTE_STEP: u64 = 256 * 1024;

/// Metadata extracted from a discovered newer release manifest.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DiscoveredReleaseMeta {
    pub version: String,
    pub release_notes: Option<String>,
    pub release_date: Option<String>,
    pub download_url: String,
}

/// Builds the initial updater state before any update check has run.
pub fn initial_state(
    current_version: String,
    packaging: PackagingCapabilities,
    endpoint_overridden: bool,
    disabled_reason: Option<String>,
    error_id: Option<String>,
) -> DesktopUpdateState {
    let status = if disabled_reason.is_some() {
        DesktopUpdateStatus::Disabled
    } else {
        DesktopUpdateStatus::Idle
    };
    DesktopUpdateState {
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
        error_id,
        can_retry: false,
        endpoint_overridden,
    }
}

/// Transitions into `checking` while preserving already-downloaded update metadata.
pub fn on_check_start(state: &DesktopUpdateState, checked_at: String) -> DesktopUpdateState {
    let has_downloaded = state.downloaded_version.is_some();
    DesktopUpdateState {
        status: DesktopUpdateStatus::Checking,
        checked_at: Some(checked_at),
        release_notes: if has_downloaded {
            state.release_notes.clone()
        } else {
            None
        },
        release_date: if has_downloaded {
            state.release_date.clone()
        } else {
            None
        },
        download_url: if has_downloaded {
            state.download_url.clone()
        } else {
            None
        },
        download_progress: if has_downloaded {
            state.download_progress
        } else {
            None
        },
        message: None,
        error_context: None,
        error_id: None,
        can_retry: false,
        ..state.clone()
    }
}

/// Handles check failure, preserving an existing verified `downloaded` update intact.
pub fn on_check_failure(
    state: &DesktopUpdateState,
    checked_at: String,
    message: String,
    error_id: String,
) -> DesktopUpdateState {
    if state.downloaded_version.is_some() {
        return DesktopUpdateState {
            status: DesktopUpdateStatus::Downloaded,
            checked_at: Some(checked_at),
            message: None,
            error_context: None,
            error_id: None,
            can_retry: true,
            ..state.clone()
        };
    }

    DesktopUpdateState {
        status: DesktopUpdateStatus::Error,
        checked_at: Some(checked_at),
        download_progress: None,
        message: Some(message),
        error_context: Some(DesktopUpdateErrorContext::Check),
        error_id: Some(error_id),
        can_retry: true,
        ..state.clone()
    }
}

/// Records an available newer release, or keeps `downloaded` if that exact version is already verified.
pub fn on_update_available(
    state: &DesktopUpdateState,
    release: DiscoveredReleaseMeta,
    checked_at: String,
) -> DesktopUpdateState {
    let already_downloaded = state.downloaded_version.as_deref() == Some(release.version.as_str());
    let preserve_notes = already_downloaded
        && release
            .release_notes
            .as_deref()
            .is_none_or(|notes| notes.trim().is_empty());

    let download_url = resolve_announced_download_url(
        state.packaging_kind,
        state.in_app_update_supported,
        &release.version,
        release.download_url,
    );

    DesktopUpdateState {
        status: if already_downloaded {
            DesktopUpdateStatus::Downloaded
        } else {
            DesktopUpdateStatus::Available
        },
        available_version: Some(release.version.clone()),
        downloaded_version: if already_downloaded {
            Some(release.version)
        } else {
            None
        },
        release_notes: if preserve_notes {
            state.release_notes.clone()
        } else {
            release.release_notes
        },
        release_date: release.release_date.or_else(|| {
            if already_downloaded {
                state.release_date.clone()
            } else {
                None
            }
        }),
        download_url: Some(download_url),
        download_progress: if already_downloaded {
            state.download_progress
        } else {
            None
        },
        checked_at: Some(checked_at),
        message: None,
        error_context: None,
        error_id: None,
        can_retry: already_downloaded,
        ..state.clone()
    }
}

/// Transitions to `up-to-date`, or keeps an already-downloaded verified update intact.
pub fn on_no_update(state: &DesktopUpdateState, checked_at: String) -> DesktopUpdateState {
    if let Some(downloaded) = &state.downloaded_version {
        return DesktopUpdateState {
            status: DesktopUpdateStatus::Downloaded,
            available_version: Some(downloaded.clone()),
            checked_at: Some(checked_at),
            message: None,
            error_context: None,
            error_id: None,
            can_retry: true,
            ..state.clone()
        };
    }

    DesktopUpdateState {
        status: DesktopUpdateStatus::UpToDate,
        available_version: None,
        downloaded_version: None,
        release_notes: None,
        release_date: None,
        download_url: None,
        download_progress: None,
        checked_at: Some(checked_at),
        message: None,
        error_context: None,
        error_id: None,
        can_retry: false,
        ..state.clone()
    }
}

/// Transitions into `downloading` with zeroed progress before fetching artifact bytes.
pub fn on_download_start(state: &DesktopUpdateState) -> DesktopUpdateState {
    DesktopUpdateState {
        status: DesktopUpdateStatus::Downloading,
        download_progress: Some(DesktopUpdateDownloadProgress {
            downloaded_bytes: 0,
            total_bytes: None,
            percent: Some(0),
        }),
        message: None,
        error_context: None,
        error_id: None,
        can_retry: false,
        ..state.clone()
    }
}

/// Computes normalized streaming download progress with clamped `0..=100` percentage.
pub fn compute_download_progress(
    downloaded_bytes: u64,
    total_bytes: Option<u64>,
) -> DesktopUpdateDownloadProgress {
    let percent = total_bytes.filter(|&total| total > 0).map(|total| {
        let ratio = downloaded_bytes.saturating_mul(100) / total;
        ratio.min(100) as u8
    });
    DesktopUpdateDownloadProgress {
        downloaded_bytes,
        total_bytes,
        percent,
    }
}

/// Reports whether a progress update changed meaningfully enough to emit an IPC event.
pub fn should_emit_progress(
    previous: Option<DesktopUpdateDownloadProgress>,
    next: DesktopUpdateDownloadProgress,
) -> bool {
    let Some(prev) = previous else {
        return true;
    };
    if let (Some(prev_pct), Some(next_pct)) = (prev.percent, next.percent) {
        return next_pct == 100 || next_pct >= prev_pct.saturating_add(2);
    }
    next.downloaded_bytes.saturating_sub(prev.downloaded_bytes) >= PROGRESS_EMIT_BYTE_STEP
}

/// Updates live streaming download progress during `downloading`.
pub fn on_download_progress(
    state: &DesktopUpdateState,
    progress: DesktopUpdateDownloadProgress,
) -> DesktopUpdateState {
    DesktopUpdateState {
        status: DesktopUpdateStatus::Downloading,
        download_progress: Some(progress),
        message: None,
        error_context: None,
        error_id: None,
        can_retry: false,
        ..state.clone()
    }
}

/// Marks a downloaded update as Ed25519-verified and ready for safe-exit install handoff.
pub fn on_download_complete(
    state: &DesktopUpdateState,
    version: String,
    total_bytes: u64,
) -> DesktopUpdateState {
    DesktopUpdateState {
        status: DesktopUpdateStatus::Downloaded,
        available_version: Some(version.clone()),
        downloaded_version: Some(version),
        download_progress: Some(DesktopUpdateDownloadProgress {
            downloaded_bytes: total_bytes,
            total_bytes: Some(total_bytes),
            percent: Some(100),
        }),
        message: None,
        error_context: None,
        error_id: None,
        can_retry: true,
        ..state.clone()
    }
}

/// Handles download or Ed25519 verification failure without marking the update as downloaded.
pub fn on_download_failure(
    state: &DesktopUpdateState,
    error_context: DesktopUpdateErrorContext,
    message: String,
    error_id: String,
) -> DesktopUpdateState {
    let can_retry = state.available_version.is_some();
    let status = if can_retry {
        DesktopUpdateStatus::Available
    } else {
        DesktopUpdateStatus::Error
    };
    DesktopUpdateState {
        status,
        downloaded_version: None,
        download_progress: None,
        message: Some(message),
        error_context: Some(error_context),
        error_id: Some(error_id),
        can_retry,
        ..state.clone()
    }
}

/// Transitions from `downloaded` into `preparing` while the safe-exit barrier settles active work.
pub fn on_prepare_install(state: &DesktopUpdateState) -> DesktopUpdateState {
    DesktopUpdateState {
        status: DesktopUpdateStatus::Preparing,
        message: None,
        error_context: None,
        error_id: None,
        can_retry: false,
        ..state.clone()
    }
}

/// Transitions from `preparing` into `installing` right before handing off to the OS installer.
pub fn on_installing(state: &DesktopUpdateState) -> DesktopUpdateState {
    DesktopUpdateState {
        status: DesktopUpdateStatus::Installing,
        message: None,
        error_context: None,
        error_id: None,
        can_retry: false,
        ..state.clone()
    }
}

/// Recovers cleanly to `downloaded` (or `error`) when installer handoff fails before exiting.
pub fn on_install_failure(
    state: &DesktopUpdateState,
    message: String,
    error_id: String,
) -> DesktopUpdateState {
    let can_retry = state.downloaded_version.is_some();
    let status = if can_retry {
        DesktopUpdateStatus::Downloaded
    } else {
        DesktopUpdateStatus::Error
    };
    DesktopUpdateState {
        status,
        message: Some(message),
        error_context: Some(DesktopUpdateErrorContext::Install),
        error_id: Some(error_id),
        can_retry,
        ..state.clone()
    }
}

/// Resolves the download URL exposed to the UI: manual Linux `.deb` installs point to the GitHub Release tag page rather than `.AppImage`.
fn resolve_announced_download_url(
    packaging_kind: DesktopUpdatePackagingKind,
    in_app_update_supported: bool,
    version: &str,
    manifest_download_url: String,
) -> String {
    if !in_app_update_supported && packaging_kind == DesktopUpdatePackagingKind::Deb {
        let trimmed = version.trim().trim_start_matches('v');
        if trimmed.is_empty() {
            return DEFAULT_RELEASES_PAGE_URL.to_string();
        }
        let releases_root = DEFAULT_RELEASES_PAGE_URL.trim_end_matches("/latest");
        return format!("{releases_root}/tag/v{trimmed}");
    }
    manifest_download_url
}

/// Scrubs credentials, newlines, and excess length from an updater error before exposing it to the UI.
pub fn sanitize_updater_error(raw: &str) -> String {
    let first_line = raw.lines().next().unwrap_or("").trim();
    let redacted = redact_secrets(first_line);
    truncate_utf8_head(&redacted, MAX_UPDATER_ERROR_MESSAGE_BYTES).0
}
