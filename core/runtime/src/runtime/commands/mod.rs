//! Public `AgentRuntime` command and query handlers partitioned vertically by domain:
//! provider probes & workspace management, thread queries & exports, and turn execution.

mod threads;
mod turns;
mod workspaces;
