//! Admin-free user-level `pamu` CLI `PATH` registration across Windows, macOS, and Linux.
//! - Windows: registers the native PE `pamu.exe` install directory directly in `HKCU\Environment\Path`
//!   (never creates `.cmd` wrappers), preserves `REG_SZ`/`REG_EXPAND_SZ`, tracks ownership under
//!   `HKCU\Software\<ProductName>\CliPathDir`, and broadcasts `WM_SETTINGCHANGE`.
//! - macOS / Linux: atomically creates `~/.local/bin/pamu` (falling back to `~/bin/pamu`) pointing to
//!   the stable executable (`$APPIMAGE` on Linux AppImage), detects external shadowing conflicts,
//!   and verifies ownership prior to replacement or uninstall.

pub mod path_edit;
#[cfg(unix)]
mod unix;
#[cfg(windows)]
mod windows;

#[cfg(test)]
mod tests;

use std::{
    env,
    path::{Path, PathBuf},
};

pub use path_edit::{
    CLI_COMMAND_NAME, UNIX_CLI_PATH_OWNER_FILE, WINDOWS_CLI_BINARY_NAME,
    WINDOWS_CLI_PATH_OWNER_VALUE, add_windows_path_entry, build_unix_shell_path_hint,
    contains_windows_path_entry, expand_windows_env_vars, find_windows_path_resolution,
    is_dir_in_unix_path_list, normalize_windows_path_entry, remove_windows_path_entry,
    resolve_unix_target_executable, split_windows_search_dirs,
};

/// Ownership state of the user-level `pamu` CLI installation.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CliPathInstallKind {
    NotInstalled,
    InstalledManaged,
    InstalledExternal,
}

/// Platform inspection result for user-level `pamu` CLI `PATH` registration.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CliPathInspection {
    pub state: CliPathInstallKind,
    pub entry_path: String,
    pub target_executable: String,
    pub on_path: bool,
    pub conflict_path: Option<String>,
    pub portable_mcp_ready: bool,
    pub shell_path_hint: Option<String>,
}

/// Typed error returned when inspecting or modifying user-level CLI `PATH` registration.
#[derive(Clone, Debug, PartialEq, Eq, thiserror::Error)]
pub enum CliPathError {
    #[error("Could not resolve current Pamu executable path: {0}")]
    CurrentExeUnavailable(String),
    #[error("Could not resolve user home directory")]
    HomeDirUnavailable,
    #[error("Current executable is not a native pamu binary: {0}")]
    UnsupportedExecutable(String),
    #[error("Existing non-Pamu command found at target path: {0}")]
    Conflict(String),
    #[error("Failed to update user-level CLI PATH registration: {0}")]
    Io(String),
}

/// Resolves the canonical stable Pamu executable path (`$APPIMAGE` on Linux AppImage, simplified
/// `current_exe()` elsewhere) for both CLI PATH registration and MCP fallback config generation.
pub fn resolve_stable_executable_path() -> Result<PathBuf, CliPathError> {
    let exe =
        env::current_exe().map_err(|err| CliPathError::CurrentExeUnavailable(err.to_string()))?;
    #[cfg(unix)]
    {
        let appimage = env::var_os("APPIMAGE");
        Ok(resolve_unix_target_executable(
            &exe,
            appimage.as_deref(),
            cfg!(target_os = "linux"),
        ))
    }
    #[cfg(windows)]
    {
        Ok(dunce::simplified(&exe).to_path_buf())
    }
}

/// Inspects the current user-level `pamu` CLI `PATH` registration status without mutating OS state.
pub fn inspect_cli_path(
    product_name: &str,
    data_dir: &Path,
) -> Result<CliPathInspection, CliPathError> {
    let exe =
        env::current_exe().map_err(|err| CliPathError::CurrentExeUnavailable(err.to_string()))?;
    #[cfg(windows)]
    {
        let _ = data_dir;
        windows::inspect_windows(&exe, product_name)
    }
    #[cfg(unix)]
    {
        let _ = product_name;
        unix::inspect_unix(&exe, data_dir)
    }
}

/// Installs the admin-free user-level `pamu` CLI command on `PATH` and returns updated status.
pub fn install_cli_path(
    product_name: &str,
    data_dir: &Path,
) -> Result<CliPathInspection, CliPathError> {
    let exe =
        env::current_exe().map_err(|err| CliPathError::CurrentExeUnavailable(err.to_string()))?;
    #[cfg(windows)]
    {
        let _ = data_dir;
        windows::install_windows(&exe, product_name)
    }
    #[cfg(unix)]
    {
        let _ = product_name;
        unix::install_unix(&exe, data_dir)
    }
}

/// Uninstalls ONLY Pamu's own user-level `pamu` CLI `PATH` registration and returns updated status.
pub fn uninstall_cli_path(
    product_name: &str,
    data_dir: &Path,
) -> Result<CliPathInspection, CliPathError> {
    let exe =
        env::current_exe().map_err(|err| CliPathError::CurrentExeUnavailable(err.to_string()))?;
    #[cfg(windows)]
    {
        let _ = data_dir;
        windows::uninstall_windows(&exe, product_name)
    }
    #[cfg(unix)]
    {
        let _ = product_name;
        unix::uninstall_unix(&exe, data_dir)
    }
}
