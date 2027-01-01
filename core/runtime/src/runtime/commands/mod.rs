//! Public `AgentRuntime` command and query handlers partitioned vertically by domain:
//! provider probes & workspace management, thread queries/organization/deletion, turn execution,
//! extensions, worktree coordination, and usage/runtime status delegation.

mod extensions;
pub(in crate::runtime) mod pre_dispatch;
mod thread_delete;
mod thread_org;
mod thread_queries;
mod threads;
mod turn_actions;
pub(in crate::runtime) mod turn_skills;
pub(in crate::runtime) mod turn_staging;
mod turns;
mod usage;
mod workspaces;
mod worktrees;

pub(crate) use self::thread_org::{
    PrepareScheduledThreadRequest, PreparedScheduledThread, ScheduledThreadPrepMode,
};
pub use self::threads::ThreadProvenance;
