//! Universal PATH-first local CLI discovery, multi-location conflict detection (max 16 locations),
//! Windows `WindowsApps` execution-alias filtering, shim/symlink resolution, and source classification
//! covering both the 5 built-in drivers and any official ACP Registry agent.

use std::{
    collections::HashSet,
    env,
    ffi::OsStr,
    path::{Path, PathBuf},
};

use pamu_adapter_support::process;
use pamu_agent_runtime::host_contracts::{
    BuiltinDriver, DetectedCliLocation, InstallSourceKind, InstallationConflictSummary,
    MAX_DETECTED_CLI_LOCATIONS, ManualUpdateGuidance,
};

use crate::providers::installer::{
    channels::TargetPlatform,
    discovery::{
        classify_installation, extract_brew_prefix_and_token, is_bun_path, is_pnpm_path,
        is_uv_tool_path, normalize_for_match, strip_verbatim_prefix,
    },
};

/// Result of enumerating all local CLI installation locations for one agent.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AgentDiscoveryResult {
    pub primary_bin_path: Option<String>,
    pub primary_real_target: Option<String>,
    pub primary_source: InstallSourceKind,
    pub conflicts: InstallationConflictSummary,
}

impl Default for AgentDiscoveryResult {
    fn default() -> Self {
        Self {
            primary_bin_path: None,
            primary_real_target: None,
            primary_source: InstallSourceKind::NotInstalled,
            conflicts: InstallationConflictSummary::default(),
        }
    }
}

/// Target descriptor passed into universal discovery and classification.
#[derive(Clone, Debug)]
pub struct DiscoveryTarget {
    pub display_name: String,
    pub builtin: Option<BuiltinDriver>,
    pub binary_names: Vec<String>,
    pub npm_package: Option<String>,
    pub uv_package: Option<String>,
}

/// Returns `true` when `dir` points to the Windows `Microsoft\WindowsApps` execution-alias shim directory
/// that should be ignored during real CLI discovery.
pub fn is_windows_app_exec_alias(dir: &Path) -> bool {
    let norm = normalize_for_match(&dir.to_string_lossy());
    norm.ends_with("/microsoft/windowsapps") || norm.contains("/microsoft/windowsapps/")
}

/// Discovers all launchable local CLI locations for `target`, prioritizing `configured_binary`
/// and user `PATH` ahead of standard package manager directories, bounded to 16 entries.
pub fn discover_agent_locations(
    target: &DiscoveryTarget,
    configured_binary: Option<&Path>,
) -> AgentDiscoveryResult {
    let path_env = env::var_os("PATH");
    let pnpm_home = env::var("PNPM_HOME").ok();
    let platform = TargetPlatform::current();
    let extra_dirs = standard_package_manager_dirs(target.builtin);
    discover_agent_locations_in(
        target,
        configured_binary,
        path_env.as_deref(),
        &extra_dirs,
        platform,
        pnpm_home.as_deref(),
    )
}

/// Mutable accumulator for multi-location CLI discovery enforcing the 16-location bound.
struct LocationScanState<'a> {
    target: &'a DiscoveryTarget,
    platform: TargetPlatform,
    pnpm_home: Option<&'a str>,
    locations: Vec<DetectedCliLocation>,
    seen_launchers: HashSet<String>,
    distinct_targets: HashSet<String>,
    truncated: bool,
    found_path_default: bool,
}

impl<'a> LocationScanState<'a> {
    /// Records one candidate launcher if launchable, deduplicated, and within the 16-location bound.
    fn record(&mut self, candidate: &Path, from_path: bool) {
        if !is_launchable_file(candidate) {
            return;
        }
        let launcher_str = strip_verbatim_prefix(&candidate.to_string_lossy());
        let launcher_key = canonical_dedup_key(&launcher_str, self.platform);
        if !self.seen_launchers.insert(launcher_key) {
            return;
        }
        let resolved_str = resolve_real_target(candidate);
        self.distinct_targets
            .insert(canonical_dedup_key(&resolved_str, self.platform));

        let is_path_default = from_path && !self.found_path_default;
        if is_path_default {
            self.found_path_default = true;
        }
        if self.locations.len() >= MAX_DETECTED_CLI_LOCATIONS {
            self.truncated = true;
            return;
        }

        let source = classify_location_source(
            self.target,
            &launcher_str,
            &resolved_str,
            self.platform,
            self.pnpm_home,
        );
        self.locations.push(DetectedCliLocation {
            path: launcher_str,
            resolved_path: Some(resolved_str),
            source,
            version: None,
            is_path_default,
        });
    }

    /// Scans every variant executable name inside `dir` unless it is empty or a WindowsApps alias.
    fn scan_dir(&mut self, dir: &Path, variants: &[String], from_path: bool) {
        if dir.as_os_str().is_empty() || is_windows_app_exec_alias(dir) {
            return;
        }
        for variant in variants {
            self.record(&dir.join(variant), from_path);
        }
    }
}

/// Deterministic, filesystem-injectable multi-location discovery used by production and tests.
pub fn discover_agent_locations_in(
    target: &DiscoveryTarget,
    configured_binary: Option<&Path>,
    path_env: Option<&OsStr>,
    extra_dirs: &[PathBuf],
    platform: TargetPlatform,
    pnpm_home: Option<&str>,
) -> AgentDiscoveryResult {
    let mut state = LocationScanState {
        target,
        platform,
        pnpm_home,
        locations: Vec::new(),
        seen_launchers: HashSet::new(),
        distinct_targets: HashSet::new(),
        truncated: false,
        found_path_default: false,
    };

    if let Some(explicit) = process::sanitize_configured_path(configured_binary) {
        state.record(&explicit, false);
    }

    let variants: Vec<String> = target
        .binary_names
        .iter()
        .flat_map(|name| executable_variants(name, platform))
        .collect();

    if let Some(raw_path) = path_env {
        for dir in env::split_paths(raw_path) {
            state.scan_dir(&dir, &variants, true);
        }
    }
    for dir in extra_dirs {
        state.scan_dir(dir, &variants, false);
    }

    let primary = state
        .locations
        .iter()
        .find(|loc| loc.is_path_default && configured_binary.is_none())
        .or_else(|| state.locations.first());
    let (primary_bin_path, primary_real_target, primary_source) = match primary {
        Some(loc) => (
            Some(loc.path.clone()),
            loc.resolved_path.clone(),
            loc.source,
        ),
        None => (None, None, InstallSourceKind::NotInstalled),
    };

    AgentDiscoveryResult {
        primary_bin_path,
        primary_real_target,
        primary_source,
        conflicts: InstallationConflictSummary {
            has_conflict: state.distinct_targets.len() >= 2,
            shadowed_after_upgrade: false,
            locations: state.locations,
            truncated: state.truncated,
        },
    }
}

/// Classifies the owning package manager / source for any detected CLI path (built-in or ACP Registry).
pub fn classify_location_source(
    target: &DiscoveryTarget,
    bin_path: &str,
    real_target: &str,
    platform: TargetPlatform,
    pnpm_home: Option<&str>,
) -> InstallSourceKind {
    if let Some(builtin) = target.builtin {
        let norm_bin = normalize_for_match(bin_path);
        let norm_real = normalize_for_match(real_target);
        if is_uv_tool_path(&norm_bin, &norm_real) {
            return InstallSourceKind::UvTool;
        }
        return classify_installation(builtin, bin_path, real_target, platform, pnpm_home).source;
    }

    let norm_bin = normalize_for_match(bin_path);
    let norm_real = normalize_for_match(real_target);

    if detect_external_manager_guidance(
        &target.display_name,
        &target.binary_names,
        &norm_bin,
        &norm_real,
    )
    .is_some()
    {
        return InstallSourceKind::ManualExternal;
    }
    if platform == TargetPlatform::MacOs {
        if extract_brew_prefix_and_token(real_target, "Cellar").is_some() {
            return InstallSourceKind::HomebrewFormula;
        }
        if extract_brew_prefix_and_token(real_target, "Caskroom").is_some() {
            return InstallSourceKind::HomebrewCask;
        }
    }
    if is_uv_tool_path(&norm_bin, &norm_real)
        || target.uv_package.as_deref().is_some_and(|pkg| {
            let marker = format!("/uv/tools/{}/", pkg.to_ascii_lowercase());
            norm_real.contains(&marker) || norm_bin.contains(&marker)
        })
    {
        return InstallSourceKind::UvTool;
    }
    if is_bun_path(&norm_bin, &norm_real) {
        return InstallSourceKind::BunGlobal;
    }
    if is_pnpm_path(&norm_bin, &norm_real, pnpm_home) {
        return InstallSourceKind::PnpmGlobal;
    }
    let has_npm_pkg_marker = target.npm_package.as_deref().is_some_and(|pkg| {
        let marker = format!("/node_modules/{}/", pkg.to_ascii_lowercase());
        norm_real.contains(&marker) || norm_bin.contains(&marker)
    });
    if has_npm_pkg_marker
        || norm_real.contains("/node_modules/")
        || norm_bin.contains("/appdata/roaming/npm/")
        || norm_bin.contains("/.npm-global/bin/")
        || norm_bin.contains("/.volta/bin/")
    {
        return InstallSourceKind::NpmGlobal;
    }
    InstallSourceKind::ManualExternal
}

/// Detects read-only or external system managers (Scoop, WinGet, Nix, Chocolatey, MacPorts)
/// by delegating to the single shared classifier in `installer::discovery::sources`.
pub fn detect_external_manager_guidance(
    display_name: &str,
    binary_names: &[String],
    norm_bin: &str,
    norm_real: &str,
) -> Option<ManualUpdateGuidance> {
    let bin = binary_names.first().map(String::as_str).unwrap_or("cli");
    crate::providers::installer::discovery::detect_read_only_manager_by_name(
        display_name,
        bin,
        bin,
        norm_bin,
        norm_real,
    )
}

/// Resolves the canonical target of a symlink or Windows `.cmd`/`.bat` shim without verbatim prefixes.
fn resolve_real_target(candidate: &Path) -> String {
    let resolved = process::cmd_shim_entry(candidate)
        .and_then(|target| dunce::canonicalize(&target).ok().or(Some(target)))
        .or_else(|| dunce::canonicalize(candidate).ok())
        .unwrap_or_else(|| candidate.to_path_buf());
    strip_verbatim_prefix(&resolved.to_string_lossy())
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

/// Normalizes a path for case-insensitive deduplication on Windows and exact matching on Unix.
fn canonical_dedup_key(path: &str, platform: TargetPlatform) -> String {
    let cleaned = strip_verbatim_prefix(path).replace('\\', "/");
    if platform == TargetPlatform::Windows {
        cleaned.to_ascii_lowercase()
    } else {
        cleaned
    }
}

/// Enumerates standard user-level package manager and vendor directories scanned after `PATH`.
pub fn standard_package_manager_dirs(builtin: Option<BuiltinDriver>) -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    let mut seen = HashSet::new();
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
        push(home.join(".bun").join("bin"));
        push(home.join(".npm-global").join("bin"));
        push(home.join(".volta").join("bin"));
        push(home.join(".nvm").join("current").join("bin"));
        push(
            home.join(".local")
                .join("share")
                .join("fnm")
                .join("aliases")
                .join("default")
                .join("bin"),
        );
        push(home.join("scoop").join("shims"));
        if builtin == Some(BuiltinDriver::Claude) {
            push(home.join(".claude").join("local"));
        }
        if builtin == Some(BuiltinDriver::OpenCode) {
            if let Some(custom) = env::var_os("OPENCODE_INSTALL_DIR").filter(|v| !v.is_empty()) {
                push(PathBuf::from(custom));
            }
            push(home.join(".opencode").join("bin"));
        }
    }

    for env_key in ["NVM_SYMLINK", "NVM_HOME", "FNM_MULTISHELL_PATH"] {
        if let Some(val) = env::var_os(env_key).filter(|v| !v.is_empty()) {
            let p = PathBuf::from(val);
            push(p.join("bin"));
            push(p);
        }
    }

    if let Some(pnpm_home) = env::var_os("PNPM_HOME").filter(|v| !v.is_empty()) {
        let p = PathBuf::from(pnpm_home);
        push(p.join("bin"));
        push(p);
    }

    #[cfg(windows)]
    {
        if let Some(local) = env::var_os("LOCALAPPDATA").map(PathBuf::from) {
            match builtin {
                Some(BuiltinDriver::Codex) => {
                    push(
                        local
                            .join("Programs")
                            .join("OpenAI")
                            .join("Codex")
                            .join("bin"),
                    );
                }
                Some(BuiltinDriver::Claude) => push(local.join("Programs").join("claude")),
                Some(BuiltinDriver::Antigravity) => push(local.join("agy").join("bin")),
                Some(BuiltinDriver::OpenCode) => push(local.join("opencode").join("bin")),
                _ => {}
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

    dirs
}
