//! Host-independent desktop auto-updater DTOs and shared protocol constants.
//! Exported to `@pamu/contracts` via `specta` so Rust and TypeScript share one source of truth.

use serde::{Deserialize, Serialize};

use crate::model::RuntimeExitSummary;

/// Tauri event emitted whenever the desktop auto-updater state transitions or reports progress.
pub const UPDATER_STATE_EVENT: &str = "pamu://updater-state";

/// Default static GitHub Releases manifest endpoint consumed by the Tauri v2 updater.
pub const DEFAULT_UPDATE_ENDPOINT: &str =
    "https://github.com/Buktal/pamu/releases/latest/download/latest.json";

/// Official GitHub Releases fallback URL for manual download flows (such as Linux `.deb`).
pub const DEFAULT_RELEASES_PAGE_URL: &str = "https://github.com/Buktal/pamu/releases/latest";

/// Delay after startup before running the initial silent update check when `autoCheckUpdates` is enabled.
pub const AUTO_UPDATE_STARTUP_DELAY_MS: u64 = 15_000;

/// Interval between periodic background update checks (6 hours) when `autoCheckUpdates` is enabled.
pub const AUTO_UPDATE_CHECK_INTERVAL_MS: u64 = 6 * 60 * 60 * 1000;

/// Explicit lifecycle state of the desktop auto-updater state machine.
#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "kebab-case")]
pub enum DesktopUpdateStatus {
    Disabled,
    #[default]
    Idle,
    Checking,
    UpToDate,
    Available,
    Downloading,
    Downloaded,
    Preparing,
    Installing,
    Error,
}

/// Phase in which the most recent recoverable desktop updater failure occurred.
#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "kebab-case")]
pub enum DesktopUpdateErrorContext {
    Check,
    Download,
    Verify,
    Install,
}

/// Stable structured status or failure code for the desktop auto-updater, rendered bilingually
/// by frontend `ui/i18n/` rather than sending hardcoded user-facing copy from Rust.
#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "snake_case")]
pub enum UpdaterMessageCode {
    DisabledByEnv,
    EndpointInvalidUrl,
    EndpointHttpsRequired,
    EndpointEmbeddedCredentials,
    CheckFailed,
    DownloadFailed,
    DownloadSizeExceeded,
    DownloadTimeout,
    SignatureVerificationFailed,
    DataActionInProgress,
    VersionWithdrawn,
    VersionSuperseded,
    HostExiting,
    InstallFailed,
    InstallFailedPostSettlement,
}

/// Packaging format detected for the running desktop binary.
#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "kebab-case")]
pub enum DesktopUpdatePackagingKind {
    Nsis,
    Dmg,
    Appimage,
    Deb,
    Dev,
    #[default]
    Unknown,
}

/// Streaming byte progress reported while downloading an update artifact.
#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct DesktopUpdateDownloadProgress {
    pub downloaded_bytes: u64,
    pub total_bytes: Option<u64>,
    pub percent: Option<u8>,
}

/// Complete host-owned snapshot of the desktop auto-updater state pushed to the renderer.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct DesktopUpdateState {
    pub status: DesktopUpdateStatus,
    pub current_version: String,
    pub available_version: Option<String>,
    pub downloaded_version: Option<String>,
    pub release_notes: Option<String>,
    pub release_date: Option<String>,
    pub download_url: Option<String>,
    pub in_app_update_supported: bool,
    pub packaging_kind: DesktopUpdatePackagingKind,
    pub checked_at: Option<String>,
    pub download_progress: Option<DesktopUpdateDownloadProgress>,
    pub message_code: Option<UpdaterMessageCode>,
    pub message: Option<String>,
    pub error_context: Option<DesktopUpdateErrorContext>,
    pub error_id: Option<String>,
    pub can_retry: bool,
    pub endpoint_overridden: bool,
}

/// Result returned when the UI requests installing a verified update and restarting Pamu.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, specta::Type)]
#[serde(
    tag = "kind",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum DesktopUpdateInstallOutcome {
    /// Active work requires explicit user confirmation before settling.
    NeedsConfirmation {
        active_turns: usize,
        pending_approvals: usize,
        summary: RuntimeExitSummary,
    },
    /// Safe-exit settlement completed and installer handoff started.
    Started { state: DesktopUpdateState },
    /// Precondition or installer handoff failed before exiting; state preserves retry context.
    Failed { state: DesktopUpdateState },
}
