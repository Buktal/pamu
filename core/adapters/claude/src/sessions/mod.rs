//! Narrow assembly facade for Claude Code native session discovery, external PID lock checks,
//! read-only history extraction, and shared short-lived bridge RPC execution.

mod bridge_rpc;
mod discovery;
pub(crate) mod local_scan;

pub(crate) use self::{
    bridge_rpc::{build_bridge_command, run_bridge_json_command_with_timeout},
    discovery::{run_list_native_sessions, run_read_native_session_history},
    local_scan::check_native_session_external_lock,
};
