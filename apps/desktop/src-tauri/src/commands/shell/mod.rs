//! Exposes desktop shell IPC command sub-modules for browser previews, CLI PATH setup, settings, external editor handoff, and OS links.

pub mod browser_ops;
pub mod cli_path_ops;
pub(super) mod external_editor;
pub mod settings_ops;
pub mod system_ops;
