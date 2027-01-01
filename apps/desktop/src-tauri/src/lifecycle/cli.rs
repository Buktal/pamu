//! Early single-binary CLI flag dispatch and secondary single-instance argument classification.
//! Evaluates windowless subcommands (`mcp`) and `--background` prior to Tauri GUI setup.

/// CLI flag starting the desktop host without creating an initial WebView window.
pub const BACKGROUND_FLAG: &str = "--background";

/// CLI subcommand invoking the windowless single-binary MCP stdio bridge.
pub const MCP_SUBCOMMAND: &str = pamu_provider_api::PAMU_MCP_SUBCOMMAND;

/// CLI subcommand invoking the on-demand windowless Antigravity schema compatibility shim.
pub const MCP_COMPAT_SHIM_SUBCOMMAND: &str =
    pamu_agent_runtime::extensions::MCP_COMPAT_SHIM_SUBCOMMAND;

/// Top-level launch mode parsed from process arguments before `tauri_plugin_single_instance`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum LaunchCommand {
    /// Starts the desktop host, optionally suppressing initial main-window creation.
    Desktop { background: bool },
    /// Runs the windowless `pamu mcp` stdio bridge subcommand without entering Tauri GUI setup.
    McpBridge { args: Vec<String> },
    /// Runs the windowless `pamu mcp-compat-shim` schema compatibility shim without entering Tauri GUI setup.
    McpCompatShim { args: Vec<String> },
}

/// Action taken by the running desktop host when a secondary instance forwards its argv.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SingleInstanceAction {
    /// Silently ignore background wakeups and windowless subcommands without focusing any window.
    Ignore,
    /// Focus an existing primary window or lazily create it when running headless.
    ActivateMainWindow,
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
    let background = raw
        .iter()
        .take_while(|arg| arg.as_str() != "--")
        .any(|arg| arg == BACKGROUND_FLAG);
    LaunchCommand::Desktop { background }
}

/// Classifies forwarded secondary-instance arguments so `--background` wakeups never pop the window.
pub fn classify_single_instance_args(args: &[String]) -> SingleInstanceAction {
    let Some(first) = args.first() else {
        return SingleInstanceAction::ActivateMainWindow;
    };
    let tail = if matches!(
        first.as_str(),
        BACKGROUND_FLAG | MCP_SUBCOMMAND | MCP_COMPAT_SHIM_SUBCOMMAND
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
    if tail
        .iter()
        .take_while(|arg| arg.as_str() != "--")
        .any(|arg| arg == BACKGROUND_FLAG)
    {
        return SingleInstanceAction::Ignore;
    }
    SingleInstanceAction::ActivateMainWindow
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
