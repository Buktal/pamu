//! Runtime orchestration submodules for native session operations:
//! native subagent lifecycle/keep-alive/cancellation and cross-provider switching/handoff.

pub(crate) mod handoff;
mod provider_switch;
mod subagents;

pub(in crate::runtime) use self::provider_switch::PendingHandoff;
