//! Active Codex app-server session facade coordinating connection launch, turn dispatch,
//! streaming notification reconciliation, and native context compaction.

mod compaction;
mod notifications;
pub(crate) mod runner;

pub(crate) use self::runner::connect;
