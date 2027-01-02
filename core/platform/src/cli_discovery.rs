//! Single-source platform CLI discovery table shared across all five native provider adapters
//! (`claude`, `codex`, `antigravity`, `opencode`, `pi`) and the Agent Marketplace.
//! Prioritizes explicit overrides, instance `PATH`, process `PATH`, and canonical vendor/user
//! install directories while filtering Windows `Microsoft\WindowsApps` stubs and falling back
//! gracefully to direct batch execution when a Windows `.cmd`/`.bat` shim cannot be statically unpacked.

use std::{
    env,
    ffi::OsStr,
    path::{Path, PathBuf},
};

use crate::{
    paths as platform_paths,
    process::{
        ProcessProbeError, ProcessProbeErrorKind, cmd_shim_entry, is_windows_apps_dir,
        native_entry, node_script_entry, sanitize_configured_path,
    },
};

/// Built-in native provider CLIs managed by Pamu's unified discovery table.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum KnownCli {
    Claude,
    Codex,
    Antigravity,
    OpenCode,
    Pi,
}

impl KnownCli {
    /// Returns ordered executable stem names probed on `PATH` and fallback directories.
    pub const fn binary_names(self) -> &'static [&'static str] {
        match self {
            Self::Claude => &["claude"],
            Self::Codex => &["codex"],
            Self::Antigravity => &["agy", "antigravity"],
            Self::OpenCode => &["opencode"],
            Self::Pi => &["pi"],
        }
    }

    /// Returns the primary CLI executable name for diagnostics and display.
    pub const fn primary_name(self) -> &'static str {
        self.binary_names()[0]
    }

    /// Returns known `node_modules`-relative entry scripts for npm-distributed CLIs.
    pub const fn npm_scripts(self) -> &'static [&'static str] {
        match self {
            Self::Claude => &[
                "@anthropic-ai/claude-code/bin/claude.exe",
                "@anthropic-ai/claude-code/cli.js",
            ],
            Self::Codex => &["@openai/codex/bin/codex.js"],
            Self::Antigravity => &[],
            Self::OpenCode => &[
                "@opencode/cli/bin/opencode.exe",
                "@opencode/cli/bin/opencode",
                "opencode-ai/bin/opencode.exe",
            ],
            Self::Pi => &[
                "@earendil-works/pi-coding-agent/dist/bundle/cli.js",
                "@earendil-works/pi-coding-agent/dist/cli.js",
            ],
        }
    }
}

/// Appends `dir` to `out` when it is absolute for the target platform, not inside
/// `Microsoft\WindowsApps`, and unseen.
fn push_unique_search_dir(out: &mut Vec<PathBuf>, dir: PathBuf, is_windows: bool) {
    let is_abs = dir.is_absolute() || (!is_windows && dir.to_string_lossy().starts_with('/'));
    if is_abs && (!is_windows || !is_windows_apps_dir(&dir)) && !out.contains(&dir) {
        out.push(dir);
    }
}

/// Computes canonical vendor and user install directories searched after `PATH` (injectable for tests).
pub fn extra_search_dirs_for(
    cli: Option<KnownCli>,
    local_app_data: Option<&Path>,
    app_data: Option<&Path>,
    home_dir: Option<&Path>,
    is_windows: bool,
    is_macos: bool,
) -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    match cli {
        Some(KnownCli::Claude) => {
            if let Some(home) = home_dir {
                push_unique_search_dir(&mut dirs, home.join(".claude").join("local"), is_windows);
            }
        }
        Some(KnownCli::Codex) => {
            if let Some(local) = local_app_data {
                push_unique_search_dir(
                    &mut dirs,
                    local
                        .join("Programs")
                        .join("OpenAI")
                        .join("Codex")
                        .join("bin"),
                    is_windows,
                );
            }
        }
        Some(KnownCli::OpenCode) => {
            if let Some(home) = home_dir {
                push_unique_search_dir(&mut dirs, home.join(".opencode").join("bin"), is_windows);
            }
        }
        Some(KnownCli::Antigravity) => {
            if is_windows && let Some(local) = local_app_data {
                push_unique_search_dir(&mut dirs, local.join("agy").join("bin"), is_windows);
                push_unique_search_dir(
                    &mut dirs,
                    local.join("Programs").join("Antigravity").join("bin"),
                    is_windows,
                );
            }
            if let Some(home) = home_dir {
                push_unique_search_dir(
                    &mut dirs,
                    home.join(".antigravity").join("antigravity").join("bin"),
                    is_windows,
                );
            }
        }
        Some(KnownCli::Pi) | None => {}
    }

    if let Some(home) = home_dir {
        push_unique_search_dir(&mut dirs, home.join(".local").join("bin"), is_windows);
        push_unique_search_dir(&mut dirs, home.join(".bun").join("bin"), is_windows);
        push_unique_search_dir(&mut dirs, home.join(".volta").join("bin"), is_windows);
    }
    if is_windows && let Some(roaming) = app_data {
        push_unique_search_dir(&mut dirs, roaming.join("npm"), is_windows);
    }
    if !is_windows {
        if is_macos {
            push_unique_search_dir(&mut dirs, PathBuf::from("/opt/homebrew/bin"), is_windows);
            push_unique_search_dir(&mut dirs, PathBuf::from("/usr/local/bin"), is_windows);
        } else {
            push_unique_search_dir(&mut dirs, PathBuf::from("/usr/local/bin"), is_windows);
            push_unique_search_dir(&mut dirs, PathBuf::from("/opt/homebrew/bin"), is_windows);
        }
    }
    dirs
}

/// Computes canonical vendor and user install directories for the current host environment.
pub fn extra_search_dirs(cli: Option<KnownCli>) -> Vec<PathBuf> {
    let local_app_data = platform_paths::local_app_data_dir();
    let app_data = if cfg!(windows) {
        env::var_os("APPDATA").map(PathBuf::from)
    } else {
        None
    };
    let home = platform_paths::user_home_dir();
    extra_search_dirs_for(
        cli,
        local_app_data.as_deref(),
        app_data.as_deref(),
        home.as_deref(),
        cfg!(windows),
        cfg!(target_os = "macos"),
    )
}

/// Returns the absolute path for an existing Windows `.cmd`/`.bat` batch shim when static shim
/// unwrapping fails, letting callers fall back gracefully to Rust stdlib's BatBadBut-safe launch.
pub fn cmd_batch_fallback_entry(path: &Path) -> Option<PathBuf> {
    #[cfg(windows)]
    if path.is_file()
        && path
            .extension()
            .is_some_and(|ext| ext.eq_ignore_ascii_case("cmd") || ext.eq_ignore_ascii_case("bat"))
    {
        return std::path::absolute(path).ok();
    }
    #[cfg(not(windows))]
    let _ = path;
    None
}

/// Resolves an npm `node_modules` script adjacent to a Windows `.cmd`/`.ps1` shim.
fn npm_shim_layout_entry(path: &Path, scripts: &[&str]) -> Option<PathBuf> {
    let is_shim = cfg!(windows)
        && path.extension().is_some_and(|extension| {
            extension.eq_ignore_ascii_case("cmd") || extension.eq_ignore_ascii_case("ps1")
        });
    if !is_shim || !path.is_file() {
        return None;
    }
    let directory = path.parent()?.join("node_modules");
    scripts.iter().find_map(|entry| {
        let candidate = directory.join(entry);
        native_entry(&candidate).or_else(|| node_script_entry(&candidate))
    })
}

/// Resolves an npm-installed CLI entry point across native binaries, scripts, statically unpacked
/// Windows shims, adjacent `node_modules` scripts, and graceful `.cmd`/`.bat` batch fallback.
pub fn npm_entry(path: &Path, scripts: &[&str]) -> Option<PathBuf> {
    native_entry(path)
        .or_else(|| node_script_entry(path))
        .or_else(|| cmd_shim_entry(path))
        .or_else(|| npm_shim_layout_entry(path, scripts))
        .or_else(|| cmd_batch_fallback_entry(path))
}

/// Resolves one candidate executable path for a `KnownCli` with graceful `.cmd`/`.bat` fallback.
pub fn resolve_known_cli_entry(cli: KnownCli, path: &Path) -> Option<PathBuf> {
    if cli == KnownCli::Claude {
        if let Some(script) = node_script_entry(path) {
            return Some(script);
        }
        if let Some(shim_target) = cmd_shim_entry(path) {
            return Some(shim_target);
        }
        #[cfg(windows)]
        if path.is_file()
            && path.extension().is_some_and(|extension| {
                extension.eq_ignore_ascii_case("cmd") || extension.eq_ignore_ascii_case("ps1")
            })
            && let Some(directory) = path.parent()
        {
            let winget = directory
                .join("../Packages/Anthropic.ClaudeCode_Microsoft.Winget.Source_8wekyb3d8bbwe")
                .join("claude.exe");
            if let Some(found) =
                npm_shim_layout_entry(path, cli.npm_scripts()).or_else(|| native_entry(&winget))
            {
                return Some(found);
            }
        }
        return native_entry(path).or_else(|| cmd_batch_fallback_entry(path));
    }
    npm_entry(path, cli.npm_scripts())
}

/// Builds a filtered directory list combining optional custom `PATH`, optional process `PATH`,
/// and extra fallback directories while skipping empty entries and Windows `WindowsApps` aliases.
fn collect_search_dirs(
    primary_path: Option<&OsStr>,
    secondary_path: Option<&OsStr>,
    extra_dirs: &[PathBuf],
    require_absolute: bool,
) -> Vec<PathBuf> {
    primary_path
        .map(env::split_paths)
        .into_iter()
        .flatten()
        .chain(secondary_path.map(env::split_paths).into_iter().flatten())
        .chain(extra_dirs.iter().cloned())
        .filter(|dir| {
            !dir.as_os_str().is_empty()
                && (!require_absolute || dir.is_absolute())
                && (!cfg!(windows) || !is_windows_apps_dir(dir))
        })
        .collect()
}

/// Searches `path_env` followed by `extra_dirs` (filtering out Windows `Microsoft\WindowsApps`
/// execution-alias directories) for the first launchable binary matching any name in `binary_names`.
pub fn find_first_executable_in_dirs(
    binary_names: &[String],
    path_env: Option<&OsStr>,
    extra_dirs: &[PathBuf],
) -> Option<PathBuf> {
    let search_dirs = collect_search_dirs(path_env, None, extra_dirs, false);
    let joined = env::join_paths(&search_dirs).ok()?;
    for bin_name in binary_names {
        if let Ok(mut matches) = which::which_in_global(bin_name, Some(&joined))
            && let Some(found) = matches.next()
        {
            return Some(found);
        }
    }
    None
}

/// Resolves an executable from a custom path override or from `PATH`.
pub fn resolve_executable(
    name: &str,
    configured: Option<&Path>,
    entry_point: impl Fn(&Path) -> Option<PathBuf>,
) -> Result<PathBuf, ProcessProbeError> {
    resolve_executable_with_path_and_fallbacks(name, configured, None, &[], entry_point)
}

/// Resolves an executable from a custom override, `PATH`, or vendor default install directories,
/// classifying failures as `ExecutableNotFound` (custom path) or `NotOnPath` (`PATH` lookup).
pub fn resolve_executable_with_fallbacks(
    name: &str,
    configured: Option<&Path>,
    fallback_dirs: &[PathBuf],
    entry_point: impl Fn(&Path) -> Option<PathBuf>,
) -> Result<PathBuf, ProcessProbeError> {
    resolve_executable_with_path_and_fallbacks(name, configured, None, fallback_dirs, entry_point)
}

/// Resolves an executable prioritizing `configured`, then optional `custom_path_env`, then process
/// `PATH`, then `fallback_dirs`, filtering out Windows `Microsoft\WindowsApps`.
pub fn resolve_executable_with_path_and_fallbacks(
    name: &str,
    configured: Option<&Path>,
    custom_path_env: Option<&OsStr>,
    fallback_dirs: &[PathBuf],
    entry_point: impl Fn(&Path) -> Option<PathBuf>,
) -> Result<PathBuf, ProcessProbeError> {
    if let Some(path) = sanitize_configured_path(configured) {
        return entry_point(&path).ok_or_else(|| ProcessProbeError {
            kind: ProcessProbeErrorKind::ExecutableNotFound,
            message: format!("Executable not found for {name}: {}", path.display()),
        });
    }

    let process_path = env::var_os("PATH");
    let filtered_dirs = collect_search_dirs(
        custom_path_env,
        process_path.as_deref(),
        fallback_dirs,
        true,
    );
    if let Ok(joined) = env::join_paths(&filtered_dirs)
        && let Ok(candidates) = which::which_in_global(name, Some(joined))
        && let Some(resolved) = candidates
            .filter_map(|candidate| entry_point(&candidate))
            .next()
    {
        return Ok(resolved);
    }
    Err(ProcessProbeError {
        kind: ProcessProbeErrorKind::NotOnPath,
        message: format!("Could not find {name} on PATH"),
    })
}

/// Deterministic, filesystem-injectable `KnownCli` resolution against explicit `path_env` and
/// `extra_dirs` (never consulting ambient host `PATH`).
pub fn resolve_known_cli_in(
    cli: KnownCli,
    configured: Option<&Path>,
    path_env: Option<&OsStr>,
    extra_dirs: &[PathBuf],
) -> Result<PathBuf, ProcessProbeError> {
    let primary = cli.primary_name();
    if let Some(path) = sanitize_configured_path(configured) {
        return resolve_known_cli_entry(cli, &path).ok_or_else(|| ProcessProbeError {
            kind: ProcessProbeErrorKind::ExecutableNotFound,
            message: format!("Executable not found for {primary}: {}", path.display()),
        });
    }

    let search_dirs = collect_search_dirs(path_env, None, extra_dirs, true);
    if let Ok(joined) = env::join_paths(&search_dirs) {
        for name in cli.binary_names() {
            if let Ok(candidates) = which::which_in_global(name, Some(&joined))
                && let Some(resolved) = candidates
                    .filter_map(|candidate| resolve_known_cli_entry(cli, &candidate))
                    .next()
            {
                return Ok(resolved);
            }
        }
    }

    let message = if cli == KnownCli::Antigravity {
        "Could not find agy on PATH or in default install directories".into()
    } else {
        format!("Could not find {primary} on PATH")
    };
    Err(ProcessProbeError {
        kind: ProcessProbeErrorKind::NotOnPath,
        message,
    })
}

/// Resolves one of the five built-in CLIs via Pamu's single-source discovery table,
/// honoring explicit `configured` overrides, instance `PATH`, process `PATH`, and vendor fallbacks.
pub fn resolve_known_cli(
    cli: KnownCli,
    configured: Option<&Path>,
    instance_path_env: Option<&OsStr>,
) -> Result<PathBuf, ProcessProbeError> {
    let process_path = env::var_os("PATH");
    let combined_dirs = collect_search_dirs(instance_path_env, process_path.as_deref(), &[], true);
    let combined_path = env::join_paths(&combined_dirs).ok();
    let fallbacks = extra_search_dirs(Some(cli));
    resolve_known_cli_in(cli, configured, combined_path.as_deref(), &fallbacks)
}
