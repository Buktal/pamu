//! Runtime orchestration submodules for native session operations:
//! forking, external session import, cross-provider switching, and deterministic inline handoff formatting.

pub(in crate::runtime) mod fork;
pub(crate) mod handoff;
mod handoff_delivery;
pub(in crate::runtime) mod import;
mod provider_switch;
pub(in crate::runtime) mod rewind;

pub use self::fork::ForkPolicy;
pub(crate) use self::fork::ForkWorktreeDestination;
pub(in crate::runtime) use self::handoff_delivery::{
    PendingHandoff, is_leading_slash_command_prompt,
};
pub use self::import::ImportPolicy;
pub use self::rewind::rewind_thread_with_services;
