//! Exposes desktop shell IPC command sub-modules for settings, external editor handoff, and OS links.

pub(super) mod external_editor;
pub mod settings_ops;
pub mod system_ops;

#[cfg(test)]
pub(super) use external_editor::{
    build_external_editor_args, is_macos_app_bundle, resolve_allowlisted_user_extension_path,
    resolve_external_editor, resolve_macos_app_bundle_cli,
};
#[cfg(all(test, windows))]
pub(super) use external_editor::{build_external_editor_command, external_editor_entry};
#[cfg(test)]
pub(super) use pamu_agent_runtime::host_contracts::{DesktopSettingsPatch, ProviderPathPatch};
#[cfg(test)]
pub(super) use settings_ops::{
    apply_desktop_settings_patch, apply_provider_defaults_patch, apply_provider_path_patch,
};
#[cfg(test)]
pub(super) use system_ops::allowlisted_provider_docs_url;
#[cfg(test)]
pub(crate) use system_ops::validate_external_url;
