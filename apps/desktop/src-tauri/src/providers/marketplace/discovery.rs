//! Single-entry PATH-first local CLI discovery for built-in and official ACP Registry agents.
//! Filters Windows `Microsoft\WindowsApps` execution-alias directories and resolves `.cmd`/`.bat`
//! shims and symlinks without multi-path conflict diagnostics (ADR 0001).

use std::{
    env,
    ffi::OsStr,
    path::{Path, PathBuf},
};

use pamu_adapter_support::process;
use pamu_agent_runtime::host_contracts::BuiltinDriver;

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
    pub builtin: Option<BuiltinDriver>,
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
    discover_primary_binary_in(
        target,
        configured_binary,
        path_env.as_deref(),
        &extra_dirs,
        platform,
    )
}

/// Deterministic, filesystem-injectable primary CLI discovery used by production and tests.
pub fn discover_primary_binary_in(
    target: &DiscoveryTarget,
    configured_binary: Option<&Path>,
    path_env: Option<&OsStr>,
    extra_dirs: &[PathBuf],
    platform: TargetPlatform,
) -> AgentDiscoveryResult {
    if let Some(explicit) = process::sanitize_configured_path(configured_binary)
        && is_launchable_file(&explicit)
    {
        return build_result(&explicit);
    }

    let variants: Vec<String> = target
        .binary_names
        .iter()
        .flat_map(|name| executable_variants(name, platform))
        .collect();

    if let Some(raw_path) = path_env {
        for dir in env::split_paths(raw_path) {
            if let Some(found) = find_in_dir(&dir, &variants) {
                return found;
            }
        }
    }

    for dir in extra_dirs {
        if let Some(found) = find_in_dir(dir, &variants) {
            return found;
        }
    }

    AgentDiscoveryResult::default()
}

/// Scans one directory for any launchable variant, skipping empty paths and `WindowsApps` aliases.
fn find_in_dir(dir: &Path, variants: &[String]) -> Option<AgentDiscoveryResult> {
    if dir.as_os_str().is_empty() || process::is_windows_apps_dir(dir) {
        return None;
    }
    for variant in variants {
        let candidate = dir.join(variant);
        if is_launchable_file(&candidate) {
            return Some(build_result(&candidate));
        }
    }
    None
}

/// Builds a normalized discovery result from a verified launchable file path.
fn build_result(candidate: &Path) -> AgentDiscoveryResult {
    let binary_path = strip_verbatim_prefix(&candidate.to_string_lossy());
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
    strip_verbatim_prefix(&resolved.to_string_lossy())
}

/// Strips Windows `\\?\` verbatim path prefix when present for clean user display.
fn strip_verbatim_prefix(raw: &str) -> String {
    raw.strip_prefix(r"\\?\")
        .or_else(|| raw.strip_prefix("//?/"))
        .unwrap_or(raw)
        .to_string()
}

/// Checks whether `path` is an existing executable file on the current OS.
fn is_launchable_file(path: &Path) -> bool {
    let Ok(meta) = path.metadata() else {
        return false;
    };
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        meta.is_file() && (meta.permissions().mode() & 0o111 != 0)
    }
    #[cfg(not(unix))]
    {
        meta.is_file()
    }
}

/// Produces platform-appropriate executable filenames for `bin_name`.
fn executable_variants(bin_name: &str, platform: TargetPlatform) -> Vec<String> {
    match platform {
        TargetPlatform::Windows => vec![
            format!("{bin_name}.exe"),
            format!("{bin_name}.cmd"),
            format!("{bin_name}.bat"),
        ],
        TargetPlatform::MacOs | TargetPlatform::Linux => vec![bin_name.to_string()],
    }
}

/// Returns standard user-level install directories probed after `PATH` so GUI launches still find
/// CLIs installed into shell-profile-only user directories.
fn standard_user_bin_dirs(
    builtin: Option<BuiltinDriver>,
    platform: TargetPlatform,
) -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    if let Some(home) = process::user_home_dir() {
        dirs.push(home.join(".local").join("bin"));
        if builtin == Some(BuiltinDriver::Claude) {
            dirs.push(home.join(".claude").join("local"));
        }
        if builtin == Some(BuiltinDriver::OpenCode) {
            dirs.push(home.join(".opencode").join("bin"));
        }
        if builtin == Some(BuiltinDriver::Antigravity) {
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
