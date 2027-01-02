//! Cross-platform discovery for the Google Antigravity (`agy`) CLI executable,
//! backed by Pamu's unified platform CLI discovery table.

use std::path::{Path, PathBuf};

use pamu_adapter_support::failure::CliProbeError;
use pamu_platform::{
    paths as platform_paths,
    process::{self, KnownCli},
};
use pamu_provider_api::{ProviderConfig, ProviderLaunchSpec, ResolvedProviderLaunch};

/// Extracts the configured Antigravity binary path override from typed config or `executable_path`.
pub fn configured_binary_path(spec: &ProviderLaunchSpec) -> Option<PathBuf> {
    match &spec.provider_config {
        Some(ProviderConfig::Antigravity(cfg)) => cfg
            .binary_path
            .as_deref()
            .and_then(|raw| process::sanitize_configured_path(Some(Path::new(raw)))),
        _ => None,
    }
    .or_else(|| process::sanitize_configured_path(spec.executable_path.as_deref()))
}

/// Resolves the `agy` executable via the platform discovery table, honoring instance `PATH`.
pub fn locate_agy_for_launch(launch: &ResolvedProviderLaunch) -> Result<PathBuf, CliProbeError> {
    let configured = configured_binary_path(&launch.spec);
    let instance_path = launch
        .runtime
        .env_value_non_empty("PATH")
        .map(std::ffi::OsStr::new);
    process::resolve_known_cli(KnownCli::Antigravity, configured.as_deref(), instance_path)
        .map_err(CliProbeError::from)
}

/// Returns the current user's home directory via the shared platform helper.
pub(crate) fn current_home_dir() -> Option<PathBuf> {
    platform_paths::user_home_dir()
}
