//! Lock-free startup phase, headless background mode, controlled startup/vault error state,
//! and RAII local IPC connection accounting shared across desktop host subsystems.

use std::{
    collections::VecDeque,
    path::PathBuf,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, AtomicU8, AtomicUsize, Ordering},
    },
};

use pamu_agent_runtime::{
    CommandFailureCode, StorageFailureKind,
    diagnostics::UNSUPPORTED_DATA_VERSION_SUMMARY,
    host_contracts::{
        DeepLinkRoute, MAX_PENDING_DEEP_LINKS, NotificationClickedEvent, PendingDeepLinkEvent,
        WorkspaceLaunchRequestedEvent,
    },
};
use tokio::sync::Notify;
use uuid::Uuid;

use crate::{
    host_store::secrets::SecretStoreError,
    lifecycle::{
        cli::DesktopLaunchMode,
        native_failure::{FailureNotice, StartupStorageFailure},
    },
};

pub(super) const WAITING: u8 = 0;
pub(in crate::lifecycle) const READY: u8 = 1;
pub(super) const FALLBACK: u8 = 2;
pub(super) const FAILED: u8 = 3;

const LAUNCH_MODE_FOREGROUND: u8 = 0;
const LAUNCH_MODE_AUTOSTART: u8 = 1;
const LAUNCH_MODE_BACKGROUND_MCP: u8 = 2;

/// Category of a controlled startup or credential-vault error exposed to local callers.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum HostStartupErrorKind {
    StorageOpenFailed,
    KeyringUnavailable,
    CredentialVaultUnreadable,
    FatalHost,
}

/// Controlled, non-sensitive startup or vault failure snapshot readable without popping native dialogs.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct HostStartupError {
    pub kind: HostStartupErrorKind,
    pub code: CommandFailureCode,
    pub error_id: Uuid,
    pub summary_zh: String,
    pub summary_en: String,
}

impl HostStartupError {
    /// Builds a controlled error snapshot from an OS keyring or `secrets.enc` failure.
    pub fn from_secret_store_error(error: &SecretStoreError, error_id: Uuid) -> Self {
        let (kind, summary_en) = match error {
            SecretStoreError::KeyringUnavailable => (
                HostStartupErrorKind::KeyringUnavailable,
                "The operating system keyring is locked or unavailable. Unlock the system keyring and retry.",
            ),
            SecretStoreError::MissingMasterKey => (
                HostStartupErrorKind::CredentialVaultUnreadable,
                "The master key is missing from the system keyring and secrets.enc cannot be decrypted. Open Pamu Settings -> Data & Backup -> Clear Saved Credentials to reset the vault.",
            ),
            SecretStoreError::DecryptionFailed => (
                HostStartupErrorKind::CredentialVaultUnreadable,
                "The local credential vault secrets.enc is corrupted or failed authentication. Open Pamu Settings -> Data & Backup -> Clear Saved Credentials to reset the vault.",
            ),
            SecretStoreError::InvalidRef => (
                HostStartupErrorKind::StorageOpenFailed,
                "Invalid local credential reference.",
            ),
            SecretStoreError::ValueTooLarge => (
                HostStartupErrorKind::StorageOpenFailed,
                "Credential value exceeds the 16 KiB limit.",
            ),
            SecretStoreError::PermissionDenied => (
                HostStartupErrorKind::StorageOpenFailed,
                "Could not set restricted permissions on the local credential vault.",
            ),
            SecretStoreError::Io => (
                HostStartupErrorKind::StorageOpenFailed,
                "Could not read or write the local credential vault.",
            ),
        };
        Self {
            kind,
            code: error.code(),
            error_id,
            summary_zh: error.summary().to_string(),
            summary_en: summary_en.to_string(),
        }
    }

    /// Builds a controlled error snapshot from a classified startup storage open failure.
    pub(in crate::lifecycle) fn from_storage_failure(
        failure: &StartupStorageFailure,
        error_id: Uuid,
    ) -> Self {
        let (code, summary_zh, summary_en) = match failure {
            StartupStorageFailure::Database {
                kind,
                summary,
                summary_en,
            } => {
                let code = match kind {
                    StorageFailureKind::HigherSchemaVersion => {
                        CommandFailureCode::UnsupportedDataVersion
                    }
                    StorageFailureKind::CorruptDatabase => CommandFailureCode::CorruptDatabase,
                    StorageFailureKind::DatabaseLocked => CommandFailureCode::DatabaseInUse,
                    StorageFailureKind::DiskFull => CommandFailureCode::DiskFull,
                    StorageFailureKind::DatabaseError => CommandFailureCode::HostCommandFailed,
                };
                (code, summary.clone(), summary_en.clone())
            }
            StartupStorageFailure::Host {
                summary,
                summary_en,
            } => {
                let code = if summary == UNSUPPORTED_DATA_VERSION_SUMMARY {
                    CommandFailureCode::UnsupportedDataVersion
                } else {
                    CommandFailureCode::HostCommandFailed
                };
                (code, summary.clone(), summary_en.clone())
            }
        };
        Self {
            kind: HostStartupErrorKind::StorageOpenFailed,
            code,
            error_id,
            summary_zh,
            summary_en,
        }
    }

    /// Builds a controlled error snapshot from a fatal host initialization notice.
    pub(super) fn from_fatal_notice(notice: &FailureNotice, error_id: Uuid) -> Self {
        Self {
            kind: HostStartupErrorKind::FatalHost,
            code: CommandFailureCode::HostCommandFailed,
            error_id,
            summary_zh: notice.summary.zh.to_string(),
            summary_en: notice.summary.en.to_string(),
        }
    }

    /// Returns the localized controlled summary for `english`.
    pub fn summary(&self, english: bool) -> &str {
        if english {
            &self.summary_en
        } else {
            &self.summary_zh
        }
    }
}

/// Deferred native failure retained while running headless so a later foreground activation
/// can surface the interactive recovery prompt.
pub(super) enum DeferredNativeFailure {
    Storage {
        database_path: PathBuf,
        failure: Box<StartupStorageFailure>,
    },
    Fatal {
        notice: FailureNotice,
        error_id: Uuid,
    },
}

/// Shared lock-free activity counters, wakeup signal, and controlled startup/vault error state
/// shared between `Startup` and host MCP transports without coupling to `DesktopHost`.
#[derive(Default)]
struct HeadlessActivityCounters {
    local_ipc_connections: AtomicUsize,
    external_http_active: AtomicBool,
    idle_notify: Arc<Notify>,
    startup_error: Mutex<Option<HostStartupError>>,
    vault_error: Mutex<Option<HostStartupError>>,
}

impl HeadlessActivityCounters {
    /// Returns the highest-priority controlled startup or credential-vault error, if active.
    fn controlled_error(&self) -> Option<HostStartupError> {
        self.startup_error
            .lock()
            .expect("startup error lock poisoned")
            .clone()
            .or_else(|| {
                self.vault_error
                    .lock()
                    .expect("vault error lock poisoned")
                    .clone()
            })
    }
}

/// RAII guard tracking one active local IPC connection for headless 15-minute idle auto-exit.
/// Dropping the guard decrements the live connection count and wakes the idle monitor immediately.
pub struct LocalIpcConnectionGuard {
    counters: Arc<HeadlessActivityCounters>,
}

impl Drop for LocalIpcConnectionGuard {
    /// Releases one tracked local IPC connection and notifies any waiting idle monitor.
    fn drop(&mut self) {
        self.counters
            .local_ipc_connections
            .fetch_sub(1, Ordering::AcqRel);
        self.counters.idle_notify.notify_waiters();
    }
}

/// Cloneable lock-free handle allowing host MCP listeners to update headless idle counters
/// without coupling to `AppHandle` or `DesktopHost`.
#[derive(Clone)]
pub struct LocalIpcConnectionTracker {
    counters: Arc<HeadlessActivityCounters>,
}

impl LocalIpcConnectionTracker {
    /// Registers one active local IPC connection and returns its RAII release guard.
    pub fn acquire_connection(&self) -> LocalIpcConnectionGuard {
        self.counters
            .local_ipc_connections
            .fetch_add(1, Ordering::AcqRel);
        self.counters.idle_notify.notify_waiters();
        LocalIpcConnectionGuard {
            counters: Arc::clone(&self.counters),
        }
    }

    /// Updates whether the optional external MCP HTTP listener is actively serving requests.
    pub fn set_external_http_active(&self, active: bool) {
        self.counters
            .external_http_active
            .store(active, Ordering::Release);
        self.counters.idle_notify.notify_waiters();
    }

    /// Returns any active controlled startup or keyring/vault error that local IPC callers must see.
    pub fn controlled_error(&self) -> Option<HostStartupError> {
        self.counters.controlled_error()
    }
}

/// Synchronized delivery state guaranteeing exact-once handoff of cold/warm CLI workspace launches
/// (`pamu .` / `<dir>`) between startup buffering and frontend event subscription.
#[derive(Default)]
struct WorkspaceLaunchDeliveryState {
    listener_ready: bool,
    pending: Option<WorkspaceLaunchRequestedEvent>,
}

/// Bounded monotonic `peek`/`ack` pending queue for validated OS `pamu://` deep links.
/// Prevents cold-start loss under React StrictMode double-effects and caps memory to
/// `MAX_PENDING_DEEP_LINKS` (dropping oldest on overflow).
struct PendingDeepLinkQueue {
    next_seq: u64,
    items: VecDeque<PendingDeepLinkEvent>,
}

impl Default for PendingDeepLinkQueue {
    /// Initializes an empty monotonic deep-link queue starting sequence numbers at `1`.
    fn default() -> Self {
        Self {
            next_seq: 1,
            items: VecDeque::new(),
        }
    }
}

/// Shares reversible UI health, two-phase launch state, controlled startup/vault errors,
/// fullscreen hide intent, and headless activity counters between the host and WebView commands.
#[derive(Default)]
pub struct Startup {
    phase: AtomicU8,
    launch_mode: AtomicU8,
    foreground_activated: AtomicBool,
    services_installed: AtomicBool,
    main_window_created: AtomicBool,
    main_window_ever_opened: AtomicBool,
    ui_timeout_armed: AtomicBool,
    idle_monitor_started: AtomicBool,
    pending_activation: AtomicBool,
    page_load_finished: AtomicBool,
    pending_fullscreen_hide: AtomicBool,
    initial_recovery_fetched: AtomicBool,
    activity: Arc<HeadlessActivityCounters>,
    deferred_native_failure: Mutex<Option<DeferredNativeFailure>>,
    pending_notification_click: Mutex<Option<NotificationClickedEvent>>,
    workspace_launch: Mutex<WorkspaceLaunchDeliveryState>,
    deep_links: Mutex<PendingDeepLinkQueue>,
}

impl Startup {
    /// Records the desktop process launch mode (`Foreground`, `Autostart`, or `BackgroundMcp`)
    /// before asynchronous storage assembly begins.
    pub fn configure_launch_mode(&self, mode: DesktopLaunchMode) {
        let encoded = match mode {
            DesktopLaunchMode::Foreground => LAUNCH_MODE_FOREGROUND,
            DesktopLaunchMode::Autostart => LAUNCH_MODE_AUTOSTART,
            DesktopLaunchMode::BackgroundMcp => LAUNCH_MODE_BACKGROUND_MCP,
        };
        self.launch_mode.store(encoded, Ordering::Release);
        self.activity.idle_notify.notify_waiters();
    }

    /// Returns the desktop process launch mode configured at startup.
    pub fn launch_mode(&self) -> DesktopLaunchMode {
        match self.launch_mode.load(Ordering::Acquire) {
            LAUNCH_MODE_AUTOSTART => DesktopLaunchMode::Autostart,
            LAUNCH_MODE_BACKGROUND_MCP => DesktopLaunchMode::BackgroundMcp,
            _ => DesktopLaunchMode::Foreground,
        }
    }

    /// Reports whether this process was initially started via MCP `--background`.
    pub fn is_background_mcp_launch(&self) -> bool {
        self.launch_mode() == DesktopLaunchMode::BackgroundMcp
    }

    /// Marks asynchronous host service assembly complete (`install_host_services`).
    pub fn mark_services_installed(&self) {
        self.services_installed.store(true, Ordering::Release);
    }

    /// Reports whether `install_host_services` has completed.
    pub fn are_services_installed(&self) -> bool {
        self.services_installed.load(Ordering::Acquire)
    }

    /// Coalesces a foreground activation request arriving before services or UI are ready.
    pub fn request_pending_activation(&self) {
        self.pending_activation.store(true, Ordering::Release);
    }

    /// Reports whether a foreground activation request is currently queued.
    pub fn has_pending_activation(&self) -> bool {
        self.pending_activation.load(Ordering::Acquire)
    }

    /// Atomically consumes a coalesced foreground activation request.
    pub fn take_pending_activation(&self) -> bool {
        self.pending_activation.swap(false, Ordering::AcqRel)
    }

    /// Claims one-time creation of the primary desktop window (`ensure_main_window`).
    pub fn try_claim_main_window_creation(&self) -> bool {
        self.main_window_created
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .is_ok()
    }

    /// Records that the primary desktop window opened, permanently lifting headless mode and idle auto-exit.
    pub fn mark_main_window_opened(&self) {
        self.main_window_ever_opened.store(true, Ordering::Release);
        self.foreground_activated.store(true, Ordering::Release);
        self.activity.idle_notify.notify_waiters();
    }

    /// Reports whether the primary desktop window has ever been opened in this process lifetime.
    pub fn has_opened_main_window(&self) -> bool {
        self.main_window_ever_opened.load(Ordering::Acquire)
    }

    /// Lifts headless dialog suppression when a user explicitly activates Pamu in foreground.
    pub fn mark_foreground_activated(&self) {
        self.foreground_activated.store(true, Ordering::Release);
        self.activity.idle_notify.notify_waiters();
    }

    /// Reports whether blocking OS modal dialogs must be suppressed (headless `--background` MCP mode).
    pub fn should_suppress_native_dialogs(&self) -> bool {
        self.is_background_mcp_launch()
            && !self.has_opened_main_window()
            && !self.foreground_activated.load(Ordering::Acquire)
    }

    /// Records that the 20-second first-render readiness watchdog has been armed for the main window.
    pub fn mark_ui_timeout_armed(&self) {
        self.ui_timeout_armed.store(true, Ordering::Release);
    }

    /// Reports whether the 20-second first-render readiness watchdog has been armed.
    pub fn is_ui_timeout_armed(&self) -> bool {
        self.ui_timeout_armed.load(Ordering::Acquire)
    }

    /// Claims one-time spawning of the headless idle auto-exit monitor task.
    pub(crate) fn try_claim_idle_monitor(&self) -> bool {
        self.idle_monitor_started
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .is_ok()
    }

    /// Returns a cloneable handle updating local IPC connection counts and external HTTP state.
    pub fn local_ipc_tracker(&self) -> LocalIpcConnectionTracker {
        LocalIpcConnectionTracker {
            counters: Arc::clone(&self.activity),
        }
    }

    /// Registers one active local IPC connection and returns an RAII guard releasing it on drop.
    pub fn acquire_local_ipc_connection(&self) -> LocalIpcConnectionGuard {
        self.activity
            .local_ipc_connections
            .fetch_add(1, Ordering::AcqRel);
        self.activity.idle_notify.notify_waiters();
        LocalIpcConnectionGuard {
            counters: Arc::clone(&self.activity),
        }
    }

    /// Returns the number of currently open local IPC connections.
    pub fn local_ipc_connection_count(&self) -> usize {
        self.activity.local_ipc_connections.load(Ordering::Acquire)
    }

    /// Updates whether the optional external MCP HTTP listener is actively serving requests.
    pub fn set_external_http_active(&self, active: bool) {
        self.activity
            .external_http_active
            .store(active, Ordering::Release);
        self.activity.idle_notify.notify_waiters();
    }

    /// Reports whether the optional external MCP HTTP listener is flagged active.
    pub fn is_external_http_active(&self) -> bool {
        self.activity.external_http_active.load(Ordering::Acquire)
    }

    /// Returns the shared notification primitive woken whenever headless activity state changes.
    pub(crate) fn idle_notify(&self) -> Arc<Notify> {
        Arc::clone(&self.activity.idle_notify)
    }

    /// Records a controlled storage or fatal startup error readable by local callers.
    pub fn record_startup_error(&self, error: HostStartupError) {
        *self
            .activity
            .startup_error
            .lock()
            .expect("startup error lock poisoned") = Some(error);
        self.activity.idle_notify.notify_waiters();
    }

    /// Returns any recorded controlled storage or fatal startup error.
    pub fn startup_error(&self) -> Option<HostStartupError> {
        self.activity
            .startup_error
            .lock()
            .expect("startup error lock poisoned")
            .clone()
    }

    /// Sets or clears the controlled credential-vault error state.
    pub fn set_vault_error(&self, error: Option<HostStartupError>) {
        *self
            .activity
            .vault_error
            .lock()
            .expect("vault error lock poisoned") = error;
    }

    /// Classifies and records a controlled keyring/vault failure without showing any native dialog.
    pub fn record_vault_error(&self, error: &SecretStoreError, error_id: Uuid) -> HostStartupError {
        let snapshot = HostStartupError::from_secret_store_error(error, error_id);
        self.set_vault_error(Some(snapshot.clone()));
        snapshot
    }

    /// Clears any previously recorded keyring/vault failure once credentials recover or reset.
    pub fn clear_vault_error(&self) {
        self.set_vault_error(None);
    }

    /// Marks the first startup recovery query complete, returning `true` only on the first call
    /// so user-initiated retries can re-probe the OS keyring without causing a double boot prompt.
    pub(crate) fn claim_initial_recovery_fetch(&self) -> bool {
        !self.initial_recovery_fetched.swap(true, Ordering::AcqRel)
    }

    /// Returns the active controlled keyring/vault error, if any.
    pub fn vault_error(&self) -> Option<HostStartupError> {
        self.activity
            .vault_error
            .lock()
            .expect("vault error lock poisoned")
            .clone()
    }

    /// Returns the highest-priority controlled startup or vault error for local IPC/MCP callers.
    pub fn controlled_error(&self) -> Option<HostStartupError> {
        self.activity.controlled_error()
    }

    /// Stores a suppressed native failure for display if the user later activates Pamu in foreground.
    pub(super) fn set_deferred_native_failure(&self, failure: DeferredNativeFailure) {
        *self
            .deferred_native_failure
            .lock()
            .expect("deferred failure lock poisoned") = Some(failure);
    }

    /// Takes any deferred native failure recorded during suppressed headless startup.
    pub(super) fn take_deferred_native_failure(&self) -> Option<DeferredNativeFailure> {
        self.deferred_native_failure
            .lock()
            .expect("deferred failure lock poisoned")
            .take()
    }

    /// Queues an OS notification click target while the main window is being lazily created or loaded.
    pub(super) fn set_pending_notification_click(&self, target: NotificationClickedEvent) {
        *self
            .pending_notification_click
            .lock()
            .expect("pending notification lock poisoned") = Some(target);
    }

    /// Consumes any queued OS notification click target once the main WebView reports ready.
    pub(super) fn take_pending_notification_click(&self) -> Option<NotificationClickedEvent> {
        self.pending_notification_click
            .lock()
            .expect("pending notification lock poisoned")
            .take()
    }

    /// Buffers a cold-start CLI workspace launch and promotes foreground activation so silent mode is bypassed.
    pub fn queue_cold_workspace_launch(&self, path: String) {
        let mut guard = self
            .workspace_launch
            .lock()
            .expect("workspace launch lock poisoned");
        guard.pending = Some(WorkspaceLaunchRequestedEvent { path });
        drop(guard);
        self.request_pending_activation();
    }

    /// Routes a warm-start CLI workspace launch: returns `Some(event)` to emit immediately when the
    /// frontend listener is already attached and the main window exists, or buffers it until ready.
    pub fn route_workspace_launch(
        &self,
        path: String,
        main_window_present: bool,
    ) -> Option<WorkspaceLaunchRequestedEvent> {
        let event = WorkspaceLaunchRequestedEvent { path };
        let mut guard = self
            .workspace_launch
            .lock()
            .expect("workspace launch lock poisoned");
        if guard.listener_ready && main_window_present {
            return Some(event);
        }
        guard.pending = Some(event);
        None
    }

    /// Marks the frontend workspace-launch listener ready and atomically returns any buffered launch.
    pub fn mark_workspace_launch_ready_and_take(&self) -> Option<WorkspaceLaunchRequestedEvent> {
        let mut guard = self
            .workspace_launch
            .lock()
            .expect("workspace launch lock poisoned");
        guard.listener_ready = true;
        guard.pending.take()
    }

    /// Enqueues a validated deep link into the bounded monotonic queue (dropping oldest on overflow)
    /// and promotes foreground activation so cold-start deep links always bypass silent tray/autostart.
    pub fn enqueue_deep_link(&self, route: DeepLinkRoute) -> PendingDeepLinkEvent {
        let mut guard = self.deep_links.lock().expect("deep link lock poisoned");
        let seq = guard.next_seq;
        guard.next_seq = guard.next_seq.saturating_add(1);
        while guard.items.len() >= MAX_PENDING_DEEP_LINKS {
            guard.items.pop_front();
        }
        let event = PendingDeepLinkEvent { seq, route };
        guard.items.push_back(event.clone());
        drop(guard);
        self.request_pending_activation();
        event
    }

    /// Non-destructively peeks the oldest unacknowledged pending deep link (StrictMode-safe).
    pub fn peek_pending_deep_link(&self) -> Option<PendingDeepLinkEvent> {
        self.deep_links
            .lock()
            .expect("deep link lock poisoned")
            .items
            .front()
            .cloned()
    }

    /// Monotonically acknowledges all pending deep links with `item.seq <= seq` and returns the next head.
    pub fn ack_pending_deep_link(&self, seq: u64) -> Option<PendingDeepLinkEvent> {
        let mut guard = self.deep_links.lock().expect("deep link lock poisoned");
        while guard.items.front().is_some_and(|item| item.seq <= seq) {
            guard.items.pop_front();
        }
        guard.items.front().cloned()
    }

    /// Returns the raw startup phase value (`WAITING`, `READY`, `FALLBACK`, `FAILED`).
    pub(super) fn phase(&self) -> u8 {
        self.phase.load(Ordering::Acquire)
    }

    /// Transitions `WAITING -> READY` (returning `Ok(true)`) or `FALLBACK -> READY` (returning `Ok(false)`).
    pub(crate) fn mark_ready(&self) -> Result<bool, &'static str> {
        let mut current = self.phase.load(Ordering::Acquire);
        loop {
            match current {
                WAITING => match self.phase.compare_exchange_weak(
                    WAITING,
                    READY,
                    Ordering::AcqRel,
                    Ordering::Acquire,
                ) {
                    Ok(_) => return Ok(true),
                    Err(observed) => current = observed,
                },
                FALLBACK => match self.phase.compare_exchange_weak(
                    FALLBACK,
                    READY,
                    Ordering::AcqRel,
                    Ordering::Acquire,
                ) {
                    Ok(_) => return Ok(false),
                    Err(observed) => current = observed,
                },
                READY => return Ok(false),
                _ => return Err("Pamu failed to start"),
            }
        }
    }

    /// Transitions `WAITING | READY -> FALLBACK` when the React error boundary renders a fallback.
    pub(crate) fn mark_fallback(&self) -> bool {
        let mut current = self.phase.load(Ordering::Acquire);
        loop {
            match current {
                WAITING | READY => match self.phase.compare_exchange_weak(
                    current,
                    FALLBACK,
                    Ordering::AcqRel,
                    Ordering::Acquire,
                ) {
                    Ok(_) => return true,
                    Err(observed) => current = observed,
                },
                _ => return false,
            }
        }
    }

    /// Reports whether the main WebView is currently in the healthy `READY` state.
    pub fn is_ready(&self) -> bool {
        self.phase.load(Ordering::Acquire) == READY
    }

    /// Records whether the latest main-window navigation finished loading.
    pub(crate) fn set_page_load_finished(&self, finished: bool) {
        self.page_load_finished.store(finished, Ordering::Release);
    }

    /// Returns whether the latest main-window navigation finished loading.
    pub(super) fn page_load_finished(&self) -> bool {
        self.page_load_finished.load(Ordering::Acquire)
    }

    /// Marks or clears a pending macOS hide-after-exiting-fullscreen transition.
    pub(crate) fn set_pending_fullscreen_hide(&self, pending: bool) {
        self.pending_fullscreen_hide
            .store(pending, Ordering::Release);
    }

    /// Peeks whether a macOS hide-after-exiting-fullscreen transition is pending.
    pub(crate) fn has_pending_fullscreen_hide(&self) -> bool {
        self.pending_fullscreen_hide.load(Ordering::Acquire)
    }

    /// Atomically consumes a pending macOS hide-after-exiting-fullscreen transition.
    pub(crate) fn take_pending_fullscreen_hide(&self) -> bool {
        self.pending_fullscreen_hide.swap(false, Ordering::AcqRel)
    }

    /// Claims a fatal failure once, optionally restricting it to startup.
    pub(crate) fn mark_failed(&self, startup_only: bool) -> Option<u8> {
        let mut current = self.phase.load(Ordering::Acquire);
        loop {
            let allowed =
                current == WAITING || (!startup_only && matches!(current, READY | FALLBACK));
            if !allowed {
                return None;
            }
            match self.phase.compare_exchange_weak(
                current,
                FAILED,
                Ordering::AcqRel,
                Ordering::Acquire,
            ) {
                Ok(previous) => return Some(previous),
                Err(observed) => current = observed,
            }
        }
    }
}
