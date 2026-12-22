//! Single-entry PATH-first local CLI discovery for built-in and official ACP Registry agents.
//! Filters Windows `Microsoft\WindowsApps` execution-alias directories and resolves `.cmd`/`.bat`
//! shims and symlinks without multi-path conflict diagnostics (ADR 0001).

use std::{
    env,
    ffi::OsStr,
    path::{Path, PathBuf},
};

use pamu_agent_runtime::host_contracts::BuiltinProvider;
use pamu_platform::process;

use super::guidance::TargetPlatform;

/// Primary discovered local executable and canonical resolved target for one agent.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct AgentDiscoveryResult {
    pub binary_path: Option<String>,
    pub resolved_path: Option<String>,
}

/// Target descriptor passed into PATH-first local CLI discovery.
#[derive(Clone, Debug)]
pub struct DiscoveryTarget {
    pub builtin: Option<BuiltinProvider>,
    pub binary_names: Vec<String>,
}

/// Discovers the first launchable local CLI entry for `target`, prioritizing `configured_binary`,
/// then `PATH`, then common user install directories.
pub fn discover_primary_binary(
    target: &DiscoveryTarget,
    configured_binary: Option<&Path>,
) -> AgentDiscoveryResult {
    let path_env = env::var_os("PATH");
    let platform = TargetPlatform::current();
    let extra_dirs = standard_user_bin_dirs(target.builtin, platform);
    discover_primary_binary_in(target, configured_binary, path_env.as_deref(), &extra_dirs)
}

/// Deterministic, filesystem-injectable primary CLI discovery used by production and tests.
pub fn discover_primary_binary_in(
    target: &DiscoveryTarget,
    configured_binary: Option<&Path>,
    path_env: Option<&OsStr>,
    extra_dirs: &[PathBuf],
) -> AgentDiscoveryResult {
    if let Some(explicit) = process::sanitize_configured_path(configured_binary)
        && let Ok(found) = which::which(&explicit)
    {
        return build_result(&found);
    }

    let search_dirs: Vec<PathBuf> = path_env
        .map(env::split_paths)
        .into_iter()
        .flatten()
        .chain(extra_dirs.iter().cloned())
        .filter(|dir| !dir.as_os_str().is_empty() && !process::is_windows_apps_dir(dir))
        .collect();

    if let Ok(joined) = env::join_paths(&search_dirs) {
        for bin_name in &target.binary_names {
            if let Ok(mut matches) = which::which_in_global(bin_name, Some(&joined))
                && let Some(found) = matches.next()
            {
                return build_result(&found);
            }
        }
    }

    AgentDiscoveryResult::default()
}

/// Builds a normalized discovery result from a verified launchable file path.
fn build_result(candidate: &Path) -> AgentDiscoveryResult {
    let binary_path = dunce::simplified(candidate).to_string_lossy().into_owned();
    let resolved_path = resolve_real_target(candidate);
    AgentDiscoveryResult {
        binary_path: Some(binary_path),
        resolved_path: Some(resolved_path),
    }
}

/// Resolves the canonical target of a symlink or Windows `.cmd`/`.bat` shim without verbatim prefixes.
fn resolve_real_target(candidate: &Path) -> String {
    let resolved = process::cmd_shim_entry(candidate)
        .and_then(|target| dunce::canonicalize(&target).ok().or(Some(target)))
        .or_else(|| dunce::canonicalize(candidate).ok())
        .unwrap_or_else(|| candidate.to_path_buf());
    dunce::simplified(&resolved).to_string_lossy().into_owned()
}

/// Returns standard user-level install directories probed after `PATH` so GUI launches still find
/// CLIs installed into shell-profile-only user directories.
fn standard_user_bin_dirs(
    builtin: Option<BuiltinProvider>,
    platform: TargetPlatform,
) -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    if let Some(home) = pamu_platform::paths::user_home_dir() {
        dirs.push(home.join(".local").join("bin"));
        if builtin == Some(BuiltinProvider::Claude) {
            dirs.push(home.join(".claude").join("local"));
        }
        if builtin == Some(BuiltinProvider::OpenCode) {
            dirs.push(home.join(".opencode").join("bin"));
        }
        if builtin == Some(BuiltinProvider::Antigravity) {
            dirs.push(home.join(".antigravity").join("antigravity").join("bin"));
        }
        dirs.push(home.join(".bun").join("bin"));
        dirs.push(home.join(".volta").join("bin"));
        if platform == TargetPlatform::Windows
            && let Some(appdata) = env::var_os("APPDATA")
        {
            dirs.push(PathBuf::from(appdata).join("npm"));
        }
    }
    if platform == TargetPlatform::MacOs {
        dirs.push(PathBuf::from("/opt/homebrew/bin"));
        dirs.push(PathBuf::from("/usr/local/bin"));
    }
    dirs
}
