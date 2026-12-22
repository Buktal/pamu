//! Production `tauri-specta` v2 IPC module facade assembling the command/event builder and typed event structs.

mod builder;
pub(crate) mod events;
#[cfg(test)]
mod tests;

pub use builder::ipc_builder;
