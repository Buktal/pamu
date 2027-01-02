//! Early single-binary CLI flag dispatch, terminal `pamu .` / `<dir>` local directory resolution,
//! and secondary single-instance argument classification.
//! Evaluates windowless subcommands (`mcp`), `--autostart`, `--background`, and optional positional
//! workspace paths prior to Tauri GUI setup.

use std::{
    fs, io,
    path::{Path, PathBuf},
};

use pamu_platform::paths::{LocalPathError, is_network_path, resolve_local_canonical_path};

/// CLI flag passed exclusively by OS login autostart entries (`tauri-plugin-autostart`).
pub const AUTOSTART_FLAG: &str = "--autostart";

/// CLI flag starting the desktop host without creating an initial WebView window for MCP wakeups.
pub const BACKGROUND_FLAG: &str = "--background";

/// CLI subcommand invoking the windowless single-binary MCP stdio bridge.
pub const MCP_SUBCOMMAND: &str = pamu_provider_api::PAMU_MCP_SUBCOMMAND;

/// CLI subcommand invoking the on-demand windowless Antigravity schema compatibility shim.
pub const MCP_COMPAT_SHIM_SUBCOMMAND: &str =
    pamu_agent_runtime::extensions::MCP_COMPAT_SHIM_SUBCOMMAND;

/// Launch mode parsed from desktop process arguments before single-instance and GUI initialization.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum DesktopLaunchMode {
    /// Manual foreground launch that always bypasses silent mode and shows the primary window.
    #[default]
    Foreground,
    /// OS login autostart launch (`--autostart`) with 15-minute idle auto-exit disabled.
    Autostart,
    /// On-demand headless MCP wakeup (`--background`) with 15-minute idle auto-exit enabled.
    BackgroundMcp,
}

/// Top-level launch mode parsed from process arguments before `tauri_plugin_single_instance`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum LaunchCommand {
    /// Starts the desktop host in foreground, silent login autostart, or headless MCP mode,
    /// optionally opening a positional local workspace directory (`pamu .` / `pamu <dir>`).
    Desktop {
        mode: DesktopLaunchMode,
        workspace_arg: Option<String>,
    },
    /// Runs the windowless `pamu mcp` stdio bridge subcommand without entering Tauri GUI setup.
    McpBridge { args: Vec<String> },
    /// Runs the windowless `pamu mcp-compat-shim` schema compatibility shim without entering Tauri GUI setup.
    McpCompatShim { args: Vec<String> },
}

/// Action taken by the running desktop host when a secondary instance forwards its argv.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum SingleInstanceAction {
    /// Silently ignore background wakeups, autostart duplicates, and windowless subcommands.
    Ignore,
    /// Focus an existing primary window or lazily create it when running silently or headless.
    ActivateMainWindow,
    /// Focus/create the primary window and open the validated positional workspace directory.
    OpenWorkspace { raw_path: String },
}

/// Typed validation error returned when rejecting an invalid or network CLI workspace argument.
#[derive(Clone, Debug, PartialEq, Eq, thiserror::Error)]
pub enum CliWorkspacePathError {
    #[error("Workspace path argument cannot be empty")]
    Empty,
    #[error("Workspace path argument contains invalid control characters")]
    InvalidCharacters,
    #[error("Network or UNC paths are not supported as local Pamu workspaces")]
    NetworkPath,
    #[error("Could not resolve caller working directory for relative path")]
    MissingWorkingDirectory,
    #[error("Workspace directory does not exist")]
    NotFound,
    #[error("Workspace path must refer to a local directory, not a file")]
    NotDirectory,
    #[error("Could not access workspace directory: {0}")]
    Io(String),
}

/// Extracted desktop mode and optional positional workspace path from argument tail tokens.
struct DesktopArgIntent {
    mode: DesktopLaunchMode,
    workspace_arg: Option<String>,
}

/// Parses desktop flags and the first positional workspace directory from argv tail tokens.
/// Flags before `--` are recognized without treating unknown `-*` tokens (such as macOS `-psn_*`)
/// as paths; tokens after `--` are always treated as positional paths.
fn extract_desktop_arg_intent(tail: &[String]) -> DesktopArgIntent {
    let mut mode = DesktopLaunchMode::Foreground;
    let mut workspace_arg: Option<String> = None;
    let mut after_double_dash = false;

    for arg in tail {
        if !after_double_dash && arg == "--" {
            after_double_dash = true;
            continue;
        }
        if !after_double_dash {
            if arg == BACKGROUND_FLAG {
                mode = DesktopLaunchMode::BackgroundMcp;
                continue;
            }
            if arg == AUTOSTART_FLAG {
                if mode != DesktopLaunchMode::BackgroundMcp {
                    mode = DesktopLaunchMode::Autostart;
                }
                continue;
            }
            if arg.starts_with('-') {
                continue;
            }
        }
        if workspace_arg.is_none() {
            workspace_arg = Some(arg.clone());
        }
    }

    // Explicit positional workspace launch always bypasses silent autostart mode.
    if workspace_arg.is_some() && mode == DesktopLaunchMode::Autostart {
        mode = DesktopLaunchMode::Foreground;
    }

    DesktopArgIntent {
        mode,
        workspace_arg,
    }
}

/// Parses full process argv (including executable name at index 0) prior to Tauri initialization.
pub fn parse_launch_args<I, S>(args: I) -> LaunchCommand
where
    I: IntoIterator<Item = S>,
    S: Into<String>,
{
    let raw: Vec<String> = args.into_iter().skip(1).map(Into::into).collect();
    if raw.first().map(String::as_str) == Some(MCP_SUBCOMMAND) {
        return LaunchCommand::McpBridge {
            args: raw.into_iter().skip(1).collect(),
        };
    }
    if raw.first().map(String::as_str) == Some(MCP_COMPAT_SHIM_SUBCOMMAND) {
        return LaunchCommand::McpCompatShim {
            args: raw.into_iter().skip(1).collect(),
        };
    }
    let intent = extract_desktop_arg_intent(&raw);
    LaunchCommand::Desktop {
        mode: intent.mode,
        workspace_arg: intent.workspace_arg,
    }
}

/// Classifies forwarded secondary-instance arguments so `--background` and `--autostart` never steal
/// focus, while `pamu .` / `pamu <dir>` opens the target workspace in the running host.
pub fn classify_single_instance_args(args: &[String]) -> SingleInstanceAction {
    let Some(first) = args.first() else {
        return SingleInstanceAction::ActivateMainWindow;
    };
    let tail = if matches!(
        first.as_str(),
        AUTOSTART_FLAG | BACKGROUND_FLAG | MCP_SUBCOMMAND | MCP_COMPAT_SHIM_SUBCOMMAND
    ) {
        args
    } else {
        &args[1..]
    };
    if matches!(
        tail.first().map(String::as_str),
        Some(MCP_SUBCOMMAND | MCP_COMPAT_SHIM_SUBCOMMAND)
    ) {
        return SingleInstanceAction::Ignore;
    }
    let intent = extract_desktop_arg_intent(tail);
    match (intent.mode, intent.workspace_arg) {
        (DesktopLaunchMode::BackgroundMcp, _) => SingleInstanceAction::Ignore,
        (_, Some(raw_path)) => SingleInstanceAction::OpenWorkspace { raw_path },
        (DesktopLaunchMode::Autostart, None) => SingleInstanceAction::Ignore,
        (DesktopLaunchMode::Foreground, None) => SingleInstanceAction::ActivateMainWindow,
    }
}

/// Returns whether `raw` targets a UNC/SMB network share, Windows device namespace, or Unix
/// automounter `/net/...` share BEFORE performing any filesystem `stat` syscall.
pub fn is_cli_network_path(raw: &str) -> bool {
    if raw == "/net" || raw.starts_with("/net/") {
        return true;
    }
    is_network_path(Path::new(raw))
}

/// Resolves and strictly validates a CLI workspace directory argument against `cwd`.
/// Rejects UNC/SMB/automounter network paths BEFORE calling `stat`, rejects non-existent paths and
/// regular files, and returns the canonical local directory path (without Windows `\\?\` prefixes).
pub fn resolve_cli_workspace_path(
    raw_arg: &str,
    cwd: Option<&Path>,
) -> Result<PathBuf, CliWorkspacePathError> {
    if raw_arg.is_empty() {
        return Err(CliWorkspacePathError::Empty);
    }
    if raw_arg.contains('\0') || raw_arg.contains('\r') || raw_arg.contains('\n') {
        return Err(CliWorkspacePathError::InvalidCharacters);
    }
    if is_cli_network_path(raw_arg) {
        return Err(CliWorkspacePathError::NetworkPath);
    }

    let raw_path = Path::new(raw_arg);
    let candidate = if raw_path.is_absolute() {
        raw_path.to_path_buf()
    } else {
        let base_cwd = match cwd.filter(|dir| !dir.as_os_str().is_empty()) {
            Some(dir) => dir.to_path_buf(),
            None => std::env::current_dir()
                .map_err(|_| CliWorkspacePathError::MissingWorkingDirectory)?,
        };
        if is_cli_network_path(&base_cwd.to_string_lossy()) {
            return Err(CliWorkspacePathError::NetworkPath);
        }
        base_cwd.join(raw_path)
    };

    if is_cli_network_path(&candidate.to_string_lossy()) {
        return Err(CliWorkspacePathError::NetworkPath);
    }

    let (canonical, _) = resolve_local_canonical_path(&candidate).map_err(|err| match err {
        LocalPathError::NetworkPath => CliWorkspacePathError::NetworkPath,
        LocalPathError::Io(io_err) if io_err.kind() == io::ErrorKind::NotFound => {
            CliWorkspacePathError::NotFound
        }
        LocalPathError::Io(io_err) => CliWorkspacePathError::Io(io_err.to_string()),
        LocalPathError::TooManyHops => {
            CliWorkspacePathError::Io("too many symlink levels".to_string())
        }
        LocalPathError::AboveRoot => {
            CliWorkspacePathError::Io("path traverses above filesystem root".to_string())
        }
    })?;

    if is_cli_network_path(&canonical.to_string_lossy()) {
        return Err(CliWorkspacePathError::NetworkPath);
    }

    let meta = fs::metadata(&canonical).map_err(|err| {
        if err.kind() == io::ErrorKind::NotFound {
            CliWorkspacePathError::NotFound
        } else {
            CliWorkspacePathError::Io(err.to_string())
        }
    })?;
    if !meta.is_dir() {
        return Err(CliWorkspacePathError::NotDirectory);
    }

    Ok(canonical)
}

/// Default Tauri bundle identifier used by the windowless `pamu mcp` bridge before Tauri setup.
const DEFAULT_APP_IDENTIFIER: &str = if cfg!(debug_assertions) {
    "win.buktal.pamu.dev"
} else {
    "win.buktal.pamu"
};

/// Windowless entry hook for `pamu mcp` invoked before single-instance and GUI initialization.
/// Dispatches `--http-proxy <loopback_url>` to the loopback HTTP-to-Stdio bridge and defaults to
/// the same-user local IPC reconnect bridge. Diagnostics write strictly to stderr.
pub fn run_mcp_subcommand(args: &[String]) -> i32 {
    if args.first().map(String::as_str) == Some(crate::mcp_host::PAMU_MCP_HTTP_PROXY_FLAG) {
        let Some(url) = args.get(1).map(String::as_str) else {
            eprintln!("pamu mcp: --http-proxy requires a loopback URL argument");
            return 1;
        };
        return crate::mcp_host::run_http_stdio_bridge(url);
    }
    crate::mcp_host::run_stdio_bridge(DEFAULT_APP_IDENTIFIER)
}

/// Windowless entry hook for `pamu mcp-compat-shim` invoked before single-instance and GUI setup.
pub fn run_mcp_compat_shim_subcommand(args: &[String]) -> i32 {
    crate::mcp_host::run_compat_shim_subcommand(args)
}
