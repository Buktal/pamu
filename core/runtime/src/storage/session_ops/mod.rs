//! SQLite persistence facade for native session operations: `(instance_id, native_session)`
//! ownership lookup, provider switches, cross-provider context handoffs, forks, and imports.

mod fork;
pub(in crate::storage) mod handoffs;
mod import;
mod provider_switch;

pub(crate) use self::fork::PersistForkedThreadInput;
pub(crate) use self::handoffs::NewContextHandoffInput;
pub(crate) use self::import::{PersistImportedThreadInput, PersistImportedThreadOutcome};
pub(crate) use self::provider_switch::{ApplyProviderSwitchInput, find_owner_in_tx};
