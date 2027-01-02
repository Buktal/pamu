//! Coordinates desktop window close, explicit quit confirmation, bounded 15-second shutdown,
//! child process tree reclamation, and delayed restart/exit transitions.

pub(crate) mod coordinator;
mod orchestration;

pub(crate) use self::coordinator::{DRAFT_FLUSH_ACK_BUDGET, DataActionGuard};
pub use self::coordinator::{
    EXIT_TOTAL_BUDGET, ExitCoordinator, WindowCloseBehavior, classify_window_close,
};
#[cfg(windows)]
pub(super) use self::orchestration::settle_system_session_end;
pub use self::orchestration::{
    allow_immediate_exit, execute_shutdown, finalize_on_host_exit, request_exit,
};
pub(crate) use self::orchestration::{
    execute_shutdown_confirmed, schedule_host_transition, settle_host_resources_bounded,
};
