//! Assembles the desktop host: early single-binary CLI dispatch, plugin registration,
//! single `DesktopHost` state, and `tauri-specta` v2 IPC dispatch.
//! Startup sequencing, headless background lifecycle, and window management live in `lifecycle`.

mod browser_preview;
mod commands;
mod diagnostics_bundle;
mod host;
mod host_store;
mod ipc;
mod lifecycle;
pub mod mcp_host;
mod providers;
mod updater;

#[cfg(test)]
mod tests;

pub use commands::shell::window_attention::{
    APP_WINDOW_TITLE, MAX_WINDOW_TITLE_CONTEXT_CHARS, UNREAD_OVERLAY_ICON_SIZE,
    format_main_window_title, render_unread_dot_rgba,
};
pub use lifecycle::autostart::{
    AUTOSTART_APP_NAME, InitialWindowAction, resolve_initial_window_action,
    should_mount_startup_tray,
};
pub use lifecycle::cli::{
    AUTOSTART_FLAG, BACKGROUND_FLAG, CliWorkspacePathError, DeepLinkArg, DesktopLaunchMode,
    LaunchCommand, MCP_COMPAT_SHIM_SUBCOMMAND, MCP_SUBCOMMAND, SingleInstanceAction,
    classify_single_instance_args, classify_single_instance_args_for_scheme, is_cli_network_path,
    is_uri_scheme_token, parse_launch_args, parse_launch_args_for_scheme,
    resolve_cli_workspace_path,
};
pub use lifecycle::deep_link::should_register_runtime_deep_link_scheme;
pub use lifecycle::idle_exit::{
    HEADLESS_IDLE_EXIT_TIMEOUT, HeadlessIdleDecision, HeadlessIdleSnapshot, HeadlessIdleTracker,
    MacOsDockPolicy, desired_macos_dock_policy,
};
pub use lifecycle::startup::{
    HostStartupError, HostStartupErrorKind, LocalIpcConnectionGuard, Startup, ensure_main_window,
};
pub use lifecycle::window::{
    MacOsMenuAccelerators, attach_windows_session_end_hook, format_macos_menu_accelerator,
    resolve_macos_menu_accelerators,
};

/// Dispatches early windowless CLI subcommands before Tauri setup, or boots the desktop host.
pub fn run() {
    match lifecycle::cli::parse_launch_args(std::env::args()) {
        lifecycle::cli::LaunchCommand::McpBridge { args } => {
            let code = lifecycle::cli::run_mcp_subcommand(&args);
            std::process::exit(code);
        }
        lifecycle::cli::LaunchCommand::McpCompatShim { args } => {
            let code = lifecycle::cli::run_mcp_compat_shim_subcommand(&args);
            std::process::exit(code);
        }
        lifecycle::cli::LaunchCommand::Desktop {
            mode,
            workspace_arg,
            deep_link,
        } => {
            let resolved_workspace = match workspace_arg {
                Some(raw_arg) => {
                    let cwd = std::env::current_dir().ok();
                    match lifecycle::cli::resolve_cli_workspace_path(&raw_arg, cwd.as_deref()) {
                        Ok(canonical) => Some(canonical),
                        Err(err) => {
                            eprintln!("pamu: {err}");
                            std::process::exit(1);
                        }
                    }
                }
                None => None,
            };
            run_desktop_host(mode, resolved_workspace, deep_link);
        }
    }
}

/// Builds and runs the Tauri desktop host with `--autostart`, `--background`, single-instance
/// forwarding (`pamu .` / `<dir>` and OS `pamu://` deep links), and cold-start handoff.
fn run_desktop_host(
    mode: DesktopLaunchMode,
    initial_workspace: Option<std::path::PathBuf>,
    initial_deep_link: Option<lifecycle::cli::DeepLinkArg>,
) {
    let ipc = ipc::ipc_builder();
    let app = tauri::Builder::default()
        .manage(host::DesktopHost::default())
        .plugin(tauri_plugin_single_instance::init(|app, args, cwd| {
            match lifecycle::cli::classify_single_instance_args(&args) {
                lifecycle::cli::SingleInstanceAction::Ignore => {}
                lifecycle::cli::SingleInstanceAction::ActivateMainWindow => {
                    lifecycle::startup::activate(app);
                }
                lifecycle::cli::SingleInstanceAction::OpenWorkspace { raw_path } => {
                    let cwd_path = (!cwd.is_empty()).then(|| std::path::PathBuf::from(&cwd));
                    match lifecycle::cli::resolve_cli_workspace_path(&raw_path, cwd_path.as_deref())
                    {
                        Ok(canonical) => {
                            lifecycle::startup::open_workspace_from_cli(app, canonical);
                        }
                        Err(_) => {
                            pamu_agent_runtime::diagnostics::failure(
                                pamu_agent_runtime::diagnostics::stage::ACTIVATION,
                                "已拒绝来自命令行的无效或网络共享工作区路径",
                            );
                        }
                    }
                }
                lifecycle::cli::SingleInstanceAction::OpenDeepLink { raw_url } => {
                    lifecycle::deep_link::receive_deep_link_url(app, &raw_url);
                }
                lifecycle::cli::SingleInstanceAction::RejectDeepLink { redacted } => {
                    lifecycle::deep_link::log_rejected_deep_link_argv(&redacted);
                }
            }
        }))
        .plugin(tauri_plugin_deep_link::init())
        .plugin(lifecycle::autostart::build_autostart_plugin())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .invoke_handler(ipc.invoke_handler())
        .setup(move |app| {
            #[cfg(target_os = "macos")]
            if mode == DesktopLaunchMode::BackgroundMcp {
                app.set_activation_policy(tauri::ActivationPolicy::Accessory);
            }
            ipc.mount_events(app)?;
            lifecycle::startup::initialize(
                app.handle(),
                mode,
                initial_workspace,
                initial_deep_link,
            );
            lifecycle::deep_link::install_deep_link_listener(app.handle());
            Ok(())
        })
        .build(tauri::generate_context!());
    match app {
        Ok(app) => app.run(lifecycle::startup::on_event),
        Err(_) => lifecycle::startup::show_host_initialization_failure(mode),
    }
}
