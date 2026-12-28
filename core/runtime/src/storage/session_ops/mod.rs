//! SQLite persistence facade for native session operations: `(instance_id, native_session)`
//! ownership lookup, provider switches, cross-provider context handoffs, forks, and imports.

mod fork;
pub(in crate::storage) mod handoffs;
mod import;
mod provider_switch;

pub(crate) use self::fork::PersistForkedThreadInput;
pub(crate) use self::handoffs::NewContextHandoffInput;
pub(crate) use self::import::{PersistImportedThreadInput, PersistImportedThreadOutcome};
pub(crate) use self::provider_switch::{
    ApplyProviderSwitchInput, ThreadSessionCursorRecord, find_owner_in_tx,
};
pub(in crate::storage) use self::provider_switch::{
    UpsertThreadSessionCursorInput, existing_continuation_identity_in_tx,
    existing_cursor_ordinal_in_tx, has_undelivered_carried_handoff_in_tx,
    max_completed_non_compaction_ordinal_in_tx, max_non_compaction_ordinal_in_tx,
    upsert_thread_session_cursor_in_tx,
};
