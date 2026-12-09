//! Binary discovery, symlink and Windows shim target resolution, and upgrade command resolution
//! preferring sibling package managers with clean `PATH` fallback across Windows and Unix.

mod sources;
#[cfg(test)]
mod tests;

use std::{
    collections::HashSet,
    env,
    ffi::OsStr,
    path::{Path, PathBuf},
};

use pamu_adapter_support::process;
use pamu_agent_runtime::host_contracts::{
    BuiltinDriver, InstallPlan, InstallSourceKind, ManualUpdateGuidance, RecommendedInstallAction,
};

use super::channels::{CommandSpec, TargetPlatform, install_channel_label, parent_dir_str};

pub use sources::classify_installation;
pub(crate) use sources::{
    detect_read_only_manager_by_name, extract_brew_prefix_and_token, is_bun_path, is_pnpm_path,
    is_uv_tool_path, normalize_for_match,
};

/// Discovered executable entry along with its canonical symlink/shim target path.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DiscoveredBinary {
    pub bin_path: String,
    pub real_target: String,
}

/// Classification outcome pairing the detected source with either an automated upgrade command
/// or honest read-only manual update guidance.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ClassifiedInstallation {
    pub source: InstallSourceKind,
    pub recommended_action: RecommendedInstallAction,
    pub upgrade_command: Option<CommandSpec>,
    pub manual_guidance: Option<ManualUpdateGuidance>,
    pub requires_node_version_check: bool,
    pub anchor_bin_dir: Option<String>,
}

/// Inspects the local environment for `driver` (respecting any instance-configured binary override)
/// and builds a complete `InstallPlan` without mutating the system.
pub fn inspect_install_plan(
    driver: BuiltinDriver,
    instance_id: Option<String>,
    configured_binary: Option<&Path>,
) -> InstallPlan {
    let platform = TargetPlatform::current();
    let channel_label = install_channel_label(driver, platform).to_string();
    let discovered = discover_installed_binary(driver, configured_binary);

    let Some(found) = discovered else {
        return InstallPlan {
            driver: driver.as_str().into(),
            instance_id,
            installed: false,
            binary_path: None,
            resolved_path: None,
            source: InstallSourceKind::NotInstalled,
            recommended_action: RecommendedInstallAction::Install,
            install_channel_label: channel_label,
            manual_guidance: None,
        };
    };

    let pnpm_home = env::var("PNPM_HOME").ok();
    let classified = classify_installation(
        driver,
        &found.bin_path,
        &found.real_target,
        platform,
        pnpm_home.as_deref(),
    );

    InstallPlan {
        driver: driver.as_str().into(),
        instance_id,
        installed: true,
        binary_path: Some(found.bin_path),
        resolved_path: Some(found.real_target),
        source: classified.source,
        recommended_action: classified.recommended_action,
        install_channel_label: channel_label,
        manual_guidance: classified.manual_guidance,
    }
}

/// Resolves an automated in-place upgrade specification for `driver`, or returns read-only
/// `ManualUpdateGuidance` when the installation belongs to an external/unknown manager.
pub fn resolve_upgrade_plan(
    driver: BuiltinDriver,
    configured_binary: Option<&Path>,
) -> Result<ClassifiedInstallation, String> {
    let platform = TargetPlatform::current();
    let Some(found) = discover_installed_binary(driver, configured_binary) else {
        return Err(format!(
            "未检测到已安装的 {}，请先执行一键安装",
            driver.display_name()
        ));
    };
    let pnpm_home = env::var("PNPM_HOME").ok();
    let path_env = env::var_os("PATH");
    let mut classified = classify_installation(
        driver,
        &found.bin_path,
        &found.real_target,
        platform,
        pnpm_home.as_deref(),
    );
    apply_package_manager_resolution(&mut classified, platform, path_env.as_deref());
    Ok(classified)
}

/// Resolves `npm` / `pnpm` / `bun` executables for global package manager upgrades:
/// prefers `<anchor_bin_dir>/<tool>` when it exists on disk, otherwise falls back to `PATH`.
pub(crate) fn apply_package_manager_resolution(
    classified: &mut ClassifiedInstallation,
    platform: TargetPlatform,
    path_env: Option<&OsStr>,
) {
    let tool = match classified.source {
        InstallSourceKind::NpmGlobal => "npm",
        InstallSourceKind::PnpmGlobal => "pnpm",
        InstallSourceKind::BunGlobal => "bun",
        _ => return,
    };
    let Some(ref mut cmd) = classified.upgrade_command else {
        return;
    };
    let (program, resolved_dir) = resolve_package_manager_tool(
        classified.anchor_bin_dir.as_deref(),
        tool,
        platform,
        path_env,
    );
    cmd.program = program;
    cmd.prepend_path_dir = resolved_dir.clone();
    if let Some(dir) = resolved_dir {
        classified.anchor_bin_dir = Some(dir);
    }
}

/// Resolves a package manager executable (`npm`/`pnpm`/`bun`), preferring a sibling inside
/// `anchor_bin_dir` when present and otherwise searching `path_env` (respecting `.cmd`/`.exe` shims).
pub(crate) fn resolve_package_manager_tool(
    anchor_bin_dir: Option<&str>,
    tool: &str,
    platform: TargetPlatform,
    path_env: Option<&OsStr>,
) -> (String, Option<String>) {
    if let Some(bin_dir) = anchor_bin_dir.filter(|s| !s.is_empty())
        && let Some(sibling) = find_tool_in_dir(Path::new(bin_dir), tool, platform)
    {
        return (sibling, Some(bin_dir.to_string()));
    }

    if let Some(path_var) = path_env {
        for dir in env::split_paths(path_var) {
            if let Some(found) = find_tool_in_dir(&dir, tool, platform) {
                let parent = parent_dir_str(&found);
                let prepend = (!parent.is_empty()).then_some(parent);
                return (found, prepend);
            }
        }
    }

    let bare = default_tool_name(tool, platform);
    (bare, None)
}

/// Returns the default platform executable name for a package manager (`npm`/`pnpm`/`bun`).
pub(super) fn default_tool_name(tool: &str, platform: TargetPlatform) -> String {
    match (platform, tool) {
        (TargetPlatform::Windows, "bun") => "bun.exe".to_string(),
        (TargetPlatform::Windows, other) => format!("{other}.cmd"),
        (_, other) => other.to_string(),
    }
}

/// Checks one directory for an existing package manager executable (`npm`/`pnpm`/`bun`).
fn find_tool_in_dir(dir: &Path, tool: &str, platform: TargetPlatform) -> Option<String> {
    let names: Vec<String> = match (platform, tool) {
        (TargetPlatform::Windows, "bun") => vec!["bun.exe".into(), "bun.cmd".into()],
        (TargetPlatform::Windows, other) => vec![format!("{other}.cmd"), format!("{other}.exe")],
        (TargetPlatform::MacOs | TargetPlatform::Linux, other) => vec![other.to_string()],
    };
    for name in names {
        let candidate = dir.join(name);
        if candidate.is_file() {
            return Some(strip_verbatim_prefix(&candidate.to_string_lossy()));
        }
    }
    None
}

/// Strips Windows `\\?\` / `\\?\UNC\` verbatim prefixes returned by `std::fs::canonicalize`.
pub(crate) fn strip_verbatim_prefix(path: &str) -> String {
    if let Some(unc) = path.strip_prefix(r"\\?\UNC\") {
        format!(r"\\{unc}")
    } else {
        path.strip_prefix(r"\\?\").unwrap_or(path).to_string()
    }
}

/// Discovers an installed CLI binary on the local host (checking `configured_binary` first,
/// then vendor native locations, package manager directories, and `PATH`).
pub fn discover_installed_binary(
    driver: BuiltinDriver,
    configured_binary: Option<&Path>,
) -> Option<DiscoveredBinary> {
    if let Some(explicit) = process::sanitize_configured_path(configured_binary)
        && is_launchable_candidate(&explicit)
    {
        return Some(resolve_discovered_pair(&explicit));
    }

    let bin_name = driver.binary_name();
    let candidate_names = executable_names(bin_name);
    for dir in build_driver_search_dirs(driver) {
        for name in &candidate_names {
            let candidate = dir.join(name);
            if is_launchable_candidate(&candidate) {
                return Some(resolve_discovered_pair(&candidate));
            }
        }
    }
    None
}

/// Resolves both the user-visible launcher path and its canonical symlink or `.cmd` shim target.
fn resolve_discovered_pair(candidate: &Path) -> DiscoveredBinary {
    let bin_path = strip_verbatim_prefix(&candidate.to_string_lossy());
    let real_target_path = process::cmd_shim_entry(candidate)
        .and_then(|target| dunce::canonicalize(&target).ok().or(Some(target)))
        .or_else(|| dunce::canonicalize(candidate).ok())
        .unwrap_or_else(|| candidate.to_path_buf());
    let real_target = strip_verbatim_prefix(&real_target_path.to_string_lossy());
    DiscoveredBinary {
        bin_path,
        real_target,
    }
}

/// Checks whether `path` is a runnable file on the current OS.
fn is_launchable_candidate(path: &Path) -> bool {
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

/// Returns ordered executable filename variants for `bin_name` on the current platform.
fn executable_names(bin_name: &str) -> Vec<String> {
    #[cfg(windows)]
    {
        vec![
            format!("{bin_name}.exe"),
            format!("{bin_name}.cmd"),
            format!("{bin_name}.bat"),
        ]
    }
    #[cfg(not(windows))]
    {
        vec![bin_name.to_string()]
    }
}

/// Builds deduplicated search directories for `driver` with vendor-native directories ahead of `PATH`.
fn build_driver_search_dirs(driver: BuiltinDriver) -> Vec<PathBuf> {
    let mut seen = HashSet::new();
    let mut dirs = Vec::new();
    let mut push = |dir: PathBuf| {
        if !dir.as_os_str().is_empty() && seen.insert(dir.clone()) {
            dirs.push(dir);
        }
    };

    let home = if cfg!(windows) {
        env::var_os("USERPROFILE").map(PathBuf::from)
    } else {
        env::var_os("HOME").map(PathBuf::from)
    };

    if let Some(ref home) = home {
        push(home.join(".local").join("bin"));
        if driver == BuiltinDriver::OpenCode {
            if let Some(custom) = env::var_os("OPENCODE_INSTALL_DIR").filter(|v| !v.is_empty()) {
                push(PathBuf::from(custom));
            }
            push(home.join(".opencode").join("bin"));
        }
        if driver == BuiltinDriver::Claude {
            push(home.join(".claude").join("local"));
        }
        push(home.join(".bun").join("bin"));
        push(home.join(".npm-global").join("bin"));
    }

    if let Some(pnpm_home) = env::var_os("PNPM_HOME").filter(|v| !v.is_empty()) {
        let p = PathBuf::from(pnpm_home);
        push(p.join("bin"));
        push(p);
    }

    #[cfg(windows)]
    {
        if let Some(local) = env::var_os("LOCALAPPDATA").map(PathBuf::from) {
            match driver {
                BuiltinDriver::Codex => {
                    push(
                        local
                            .join("Programs")
                            .join("OpenAI")
                            .join("Codex")
                            .join("bin"),
                    );
                }
                BuiltinDriver::Claude => {
                    push(local.join("Programs").join("claude"));
                }
                BuiltinDriver::Antigravity => {
                    push(local.join("agy").join("bin"));
                }
                BuiltinDriver::OpenCode => {
                    push(local.join("opencode").join("bin"));
                }
                BuiltinDriver::Pi => {}
            }
            push(local.join("pnpm"));
        }
        if let Some(appdata) = env::var_os("APPDATA").map(PathBuf::from) {
            push(appdata.join("npm"));
        }
    }

    #[cfg(target_os = "macos")]
    {
        if let Some(ref home) = home {
            push(home.join("Library").join("pnpm"));
        }
        push(PathBuf::from("/opt/homebrew/bin"));
        push(PathBuf::from("/usr/local/bin"));
    }

    #[cfg(target_os = "linux")]
    {
        if let Some(ref home) = home {
            push(home.join(".local").join("share").join("pnpm"));
        }
        push(PathBuf::from("/usr/local/bin"));
        push(PathBuf::from("/usr/bin"));
    }

    if let Some(path_env) = env::var_os("PATH") {
        for dir in env::split_paths(&path_env) {
            push(dir);
        }
    }

    dirs
}
