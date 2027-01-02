//! Two-phase desktop startup facade: host service assembly, lazy main-window creation,
//! activation, headless controlled error state, and UI readiness verification.

pub(super) mod orchestration;
pub(super) mod state;
pub(super) mod storage;

#[cfg(not(debug_assertions))]
pub(super) use self::orchestration::arm_ui_ready_timeout;
pub(crate) use self::orchestration::{
    NOTIFICATION_THREAD_ID_KEY, NOTIFICATION_WORKSPACE_ID_KEY, focus_main_window,
    handle_main_window_ready, handle_report_ui_failure,
};
pub use self::orchestration::{
    activate, deliver_deep_link, ensure_main_window, initialize, on_event, open_workspace_from_cli,
    show_host_initialization_failure,
};
pub use self::state::{
    HostStartupError, HostStartupErrorKind, LocalIpcConnectionGuard, LocalIpcConnectionTracker,
    Startup,
};
pub(crate) use self::storage::{DATABASE_FILE_NAME, probe_secret_vault};
