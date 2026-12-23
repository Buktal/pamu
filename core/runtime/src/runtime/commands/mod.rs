//! Public `AgentRuntime` command and query handlers partitioned vertically by domain:
//! provider probes & workspace management, thread queries & exports, and turn execution.

pub(in crate::runtime) mod pre_dispatch;
mod threads;
mod turn_staging;
mod turns;
mod workspaces;
