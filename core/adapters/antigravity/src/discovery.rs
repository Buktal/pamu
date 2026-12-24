//! Cross-platform discovery for the Google Antigravity (`agy`) CLI executable.
//! Priority: instance `binaryPath` override -> `PATH` (`agy`, `antigravity`) ->
//! Windows `%LOCALAPPDATA%\agy\bin` / `%LOCALAPPDATA%\Programs\Antigravity\bin` ->
//! `~/.local/bin` (plus standard Unix system bins).

use std::path::{Path, PathBuf};

use pamu_adapter_support::failure::CliProbeError;
use pamu_platform::{paths as platform_paths, process};
use pamu_provider_api::{ProviderConfig, ProviderLaunchSpec, ProviderUnavailableKind};

use pamu_adapter_acp::flavor::resolve_acp_entry;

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

/// Computes ordered platform-specific fallback search directories for locating `agy`.
pub fn candidate_search_dirs(
    local_app_data: Option<&Path>,
    home_dir: Option<&Path>,
    is_windows: bool,
) -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    if is_windows {
        if let Some(local) = local_app_data.filter(|p| p.is_absolute()) {
            dirs.push(local.join("agy").join("bin"));
            dirs.push(local.join("Programs").join("Antigravity").join("bin"));
        }
        if let Some(home) = home_dir.filter(|p| p.is_absolute()) {
            dirs.push(home.join(".local").join("bin"));
        }
    } else {
        if let Some(home) = home_dir.filter(|p| p.is_absolute()) {
            dirs.push(home.join(".local").join("bin"));
        }
        dirs.push(PathBuf::from("/usr/local/bin"));
        dirs.push(PathBuf::from("/opt/homebrew/bin"));
    }
    dirs
}

/// Resolves the `agy` executable across explicit overrides, `PATH`, and platform default directories.
pub fn locate_agy(spec: &ProviderLaunchSpec) -> Result<PathBuf, CliProbeError> {
    let configured = configured_binary_path(spec);
    let home = current_home_dir();
    let local_app_data = platform_paths::local_app_data_dir();
    let fallbacks =
        candidate_search_dirs(local_app_data.as_deref(), home.as_deref(), cfg!(windows));

    if configured.is_some() {
        return process::resolve_executable_with_fallbacks(
            "agy",
            configured.as_deref(),
            &fallbacks,
            resolve_acp_entry,
        )
        .map_err(CliProbeError::from);
    }

    process::resolve_executable_with_fallbacks("agy", None, &fallbacks, resolve_acp_entry)
        .or_else(|_| {
            process::resolve_executable_with_fallbacks(
                "antigravity",
                None,
                &fallbacks,
                resolve_acp_entry,
            )
        })
        .map_err(|_| CliProbeError {
            kind: ProviderUnavailableKind::NotOnPath,
            message: "Could not find agy on PATH or in default install directories".into(),
        })
}

/// Returns the current user's home directory via the shared platform helper.
pub(crate) fn current_home_dir() -> Option<PathBuf> {
    platform_paths::user_home_dir()
}
