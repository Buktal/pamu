//! SQLite persistence primitives for native session operations:
//! multi-binding thread history (`thread_session_bindings`), cross-provider context handoffs
//! (`thread_context_handoffs`), and read-only native subagent trace retention (`thread_subagents`,
//! `thread_subagent_items`).

mod bindings;
mod fork;
mod handoffs;
mod import;
mod schema;
mod subagents;

pub(crate) use self::bindings::{
    ApplyProviderSwitchInput, NativeSessionOwnershipMatch, UpsertSessionBindingInput,
    activate_binding_in_tx, find_owner_in_tx,
};
pub(crate) use self::fork::PersistForkedThreadInput;
pub(crate) use self::handoffs::NewContextHandoffInput;
pub(crate) use self::import::{PersistImportedThreadInput, PersistImportedThreadOutcome};
pub(crate) use self::schema::{migrate_to_v7, reconcile_interrupted_subagents};
pub(crate) use self::subagents::{UpsertSubagentInput, UpsertSubagentItemInput};
