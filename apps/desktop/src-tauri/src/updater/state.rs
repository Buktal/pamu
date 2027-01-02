//! Pure desktop auto-updater state machine (`UpdaterData`), streaming download byte budget,
//! and discovered release metadata decoupled from Tauri IPC and network orchestration.

use std::sync::{
    Arc,
    atomic::{AtomicU64, Ordering},
};

use pamu_agent_runtime::{
    DEFAULT_RELEASES_PAGE_URL,
    updater::{
        DesktopUpdateDownloadProgress as Progress, DesktopUpdateErrorContext as ErrCtx,
        DesktopUpdatePackagingKind as Pkg, DesktopUpdateState, DesktopUpdateStatus as Status,
        UpdaterMessageCode,
    },
};
use pamu_platform::http::{OutboundProxyConfig, OutboundProxyCredentials};

use super::policy::PackagingCapabilities;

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
    pub discovered_proxy: Option<(OutboundProxyConfig, Option<OutboundProxyCredentials>)>,
    pub last_check_epoch_ms: Option<i64>,
    verified: Option<(String, Arc<Vec<u8>>)>,
}

impl UpdaterData {
    pub(crate) fn new(
        current_version: String,
        packaging: PackagingCapabilities,
        endpoint_overridden: bool,
        disabled_code: Option<UpdaterMessageCode>,
        disabled_error_id: Option<String>,
    ) -> Self {
        let status = if disabled_code.is_some() {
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
                message_code: disabled_code,
                message: None,
                error_context: None,
                error_id: disabled_error_id,
                can_retry: false,
                endpoint_overridden,
            },
            discovered: None,
            discovered_proxy: None,
            last_check_epoch_ms: None,
            verified: None,
        }
    }

    /// Records the wall-clock epoch milliseconds of the most recent update check attempt.
    pub(crate) fn record_check_epoch_ms(&mut self, epoch_ms: i64) {
        self.last_check_epoch_ms = Some(epoch_ms);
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
        let url = if !self.state.in_app_update_supported
            && self.state.packaging_kind == Pkg::Deb
            && !self.state.endpoint_overridden
        {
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
        self.discovered_proxy = None;
        self.state.status = Status::UpToDate;
        self.clear_release_fields(true);
        self.state.checked_at = Some(checked_at);
        self.clear_error(false);
    }

    pub(crate) fn apply_check_failure(
        &mut self,
        checked_at: String,
        code: UpdaterMessageCode,
        msg: Option<String>,
        id: String,
    ) {
        self.state.checked_at = Some(checked_at);
        if self.verified.is_some() {
            self.state.status = Status::Downloaded;
            self.clear_error(true);
            return;
        }
        self.state.download_progress = None;
        self.set_error(Status::Error, ErrCtx::Check, code, msg, id, true);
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

    pub(crate) fn apply_download_failure(
        &mut self,
        ctx: ErrCtx,
        code: UpdaterMessageCode,
        msg: Option<String>,
        id: String,
    ) {
        self.verified = None;
        self.state.downloaded_version = None;
        self.state.download_progress = None;
        let retry = self.state.available_version.is_some();
        let status = if retry {
            Status::Available
        } else {
            Status::Error
        };
        self.set_error(status, ctx, code, msg, id, retry);
    }

    pub(crate) fn apply_install_prepare(&mut self) {
        self.state.status = Status::Preparing;
        self.clear_error(false);
    }

    pub(crate) fn apply_install_failure(
        &mut self,
        code: UpdaterMessageCode,
        msg: Option<String>,
        id: String,
    ) {
        let retry = self.verified.is_some() && self.state.downloaded_version.is_some();
        let status = if retry {
            Status::Downloaded
        } else {
            Status::Error
        };
        self.set_error(status, ErrCtx::Install, code, msg, id, retry);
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

    pub(crate) fn clear_error(&mut self, can_retry: bool) {
        self.state.message_code = None;
        self.state.message = None;
        self.state.error_context = None;
        self.state.error_id = None;
        self.state.can_retry = can_retry;
    }

    fn set_error(
        &mut self,
        status: Status,
        ctx: ErrCtx,
        code: UpdaterMessageCode,
        msg: Option<String>,
        id: String,
        can_retry: bool,
    ) {
        self.state.status = status;
        self.state.message_code = Some(code);
        self.state.message = msg.filter(|s| !s.is_empty());
        self.state.error_context = Some(ctx);
        self.state.error_id = Some(id);
        self.state.can_retry = can_retry;
    }
}
