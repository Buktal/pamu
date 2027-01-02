//! Single-entry PATH-first local CLI discovery for built-in and official ACP Registry agents,
//! converged onto `pamu_platform::cli_discovery` so Marketplace and all five adapters share
//! identical search directories, binary aliases, `PATH` passthrough, and `.cmd` fallback behavior.

use std::{
    env,
    ffi::OsStr,
    path::{Path, PathBuf},
};

use pamu_agent_runtime::host_contracts::BuiltinProvider;
use pamu_platform::process::{self, KnownCli};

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

/// Maps a Marketplace `BuiltinProvider` to its canonical platform `KnownCli` entry.
pub(crate) const fn builtin_to_known_cli(provider: BuiltinProvider) -> KnownCli {
    match provider {
        BuiltinProvider::Claude => KnownCli::Claude,
        BuiltinProvider::Codex => KnownCli::Codex,
        BuiltinProvider::Antigravity => KnownCli::Antigravity,
        BuiltinProvider::OpenCode => KnownCli::OpenCode,
        BuiltinProvider::Pi => KnownCli::Pi,
    }
}

/// Discovers the first launchable local CLI entry for `target`, prioritizing `configured_binary`,
/// then optional `instance_path_env`, then process `PATH`, then platform standard user install dirs.
pub fn discover_primary_binary(
    target: &DiscoveryTarget,
    configured_binary: Option<&Path>,
    instance_path_env: Option<&OsStr>,
) -> AgentDiscoveryResult {
    let process_path = pamu_platform::login_shell_env::effective_path_env();
    let combined_dirs: Vec<PathBuf> = instance_path_env
        .map(env::split_paths)
        .into_iter()
        .flatten()
        .chain(
            process_path
                .as_deref()
                .map(env::split_paths)
                .into_iter()
                .flatten(),
        )
        .filter(|dir| !dir.as_os_str().is_empty())
        .collect();
    let combined_path = env::join_paths(&combined_dirs).ok();
    let extra_dirs = process::extra_search_dirs(target.builtin.map(builtin_to_known_cli));
    discover_primary_binary_in(
        target,
        configured_binary,
        combined_path.as_deref(),
        &extra_dirs,
    )
}

/// Deterministic, filesystem-injectable primary CLI discovery used by production and tests.
pub fn discover_primary_binary_in(
    target: &DiscoveryTarget,
    configured_binary: Option<&Path>,
    path_env: Option<&OsStr>,
    extra_dirs: &[PathBuf],
) -> AgentDiscoveryResult {
    if let Some(explicit) = process::sanitize_configured_path(configured_binary) {
        if let Some(found) = process::find_executable_in_path(&explicit) {
            return build_result(&found, target.builtin);
        }
        if explicit.is_file()
            && target.builtin.is_none_or(|b| {
                process::resolve_known_cli_entry(builtin_to_known_cli(b), &explicit).is_some()
            })
        {
            return build_result(&explicit, target.builtin);
        }
    }

    if let Some(found) =
        process::find_first_executable_in_dirs(&target.binary_names, path_env, extra_dirs)
    {
        return build_result(&found, target.builtin);
    }

    AgentDiscoveryResult::default()
}

/// Builds a normalized discovery result from a verified launchable file path.
fn build_result(candidate: &Path, builtin: Option<BuiltinProvider>) -> AgentDiscoveryResult {
    let binary_path = dunce::simplified(candidate).to_string_lossy().into_owned();
    let resolved_path = resolve_real_target(candidate, builtin);
    AgentDiscoveryResult {
        binary_path: Some(binary_path),
        resolved_path: Some(resolved_path),
    }
}

/// Resolves the canonical target of a symlink or Windows `.cmd`/`.bat` shim, falling back gracefully
/// to the shim path itself when static unwrapping cannot extract a direct `.exe` or Node script.
fn resolve_real_target(candidate: &Path, builtin: Option<BuiltinProvider>) -> String {
    let unwrapped = builtin
        .and_then(|b| process::resolve_known_cli_entry(builtin_to_known_cli(b), candidate))
        .or_else(|| process::cmd_shim_entry(candidate));
    let resolved = unwrapped
        .and_then(|target| dunce::canonicalize(&target).ok().or(Some(target)))
        .or_else(|| dunce::canonicalize(candidate).ok())
        .unwrap_or_else(|| candidate.to_path_buf());
    dunce::simplified(&resolved).to_string_lossy().into_owned()
}
