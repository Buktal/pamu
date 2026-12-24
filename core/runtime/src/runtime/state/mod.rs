//! In-memory mutex-protected runtime state facade (`RuntimeInner`, `State`, bounded caches,
//! and ordered non-blocking persistence batching).

mod inner;
mod ops;

/// Upper bound on deduplicated diagnostic notices retained per live provider connection.
pub const MAX_CONNECTION_NOTICES: usize = 16;

pub(in crate::runtime) use self::inner::{
    ActiveTurn, Connection, MAX_CACHED_THREAD_META, MAX_PENDING_HANDOFFS, PersistBatch,
    PreDispatchState, ProviderTurnDispatch, RuntimeInner, State, TrackedSubagentState,
    TurnStatusUpdate,
};
