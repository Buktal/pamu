//! Runtime orchestration submodules for native session operations:
//! forking, external session import, cross-provider switching, and deterministic inline handoff formatting.

pub(in crate::runtime) mod fork;
pub(crate) mod handoff;
pub(in crate::runtime) mod import;
mod provider_switch;

pub use self::fork::ForkPolicy;
pub(crate) use self::fork::ForkWorktreeDestination;
pub use self::import::ImportPolicy;
pub(in crate::runtime) use self::provider_switch::PendingHandoff;
