//! Provider connection task driving, bounded teardown, interrupt watchdogs,
//! notice redaction, and native subagent lifecycle settlement.

mod lifecycle;
mod session;
mod subagents;

/// Maximum UTF-8 byte length retained on diagnostic notice detail strings broadcast to logs and UI.
pub(in crate::runtime) const MAX_PROVIDER_NOTICE_DETAIL_BYTES: usize = 512;

pub(in crate::runtime) use self::lifecycle::{ConnectionExecution, resolve_repo_root_key_off_lock};
pub use self::session::INTERRUPT_DEADLINE;
pub(in crate::runtime) use self::session::{
    stop_watchdog, stop_watchdog_after, teardown_provider_connection,
};
pub(in crate::runtime) use self::subagents::{
    sanitize_provider_notice, settle_drained_connection_subagents,
};
