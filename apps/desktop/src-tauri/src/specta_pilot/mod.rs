//! Test-only `tauri-specta` v2 pilot facade assembling the pilot builder and acceptance tests.

mod builder;
mod tests;

pub use builder::{MenuActionEvent, PamuTypescript, UpdaterStateEvent, pilot_builder};
