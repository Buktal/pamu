//! Runtime orchestration submodules for native session operations:
//! cross-provider switching and deterministic inline handoff formatting.

pub(crate) mod handoff;
mod provider_switch;

pub(in crate::runtime) use self::provider_switch::PendingHandoff;
