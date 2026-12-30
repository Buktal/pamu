//! Narrow assembly facade for context compaction commands, provider dispatch,
//! event projection, queue promotion, lifecycle cancellation, and registry state.

mod commands;
mod dispatch;
mod events;
mod lifecycle;
pub(in crate::runtime) mod promotion;
mod registry;

pub(in crate::runtime) use self::registry::{
    ActiveCompaction, CompactionDispatchContext, CompactionRegistry, PendingCompactionOp,
    QueuedCompaction, QueuedPostCompactionTurn,
};
pub use self::registry::{CompactionPolicy, MAX_POST_COMPACTION_TURNS_PER_THREAD};
