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
    AUTOSTART_FLAG, BACKGROUND_FLAG, DesktopLaunchMode, LaunchCommand, MCP_COMPAT_SHIM_SUBCOMMAND,
    MCP_SUBCOMMAND, SingleInstanceAction, classify_single_instance_args, parse_launch_args,
};
pub use lifecycle::idle_exit::{
    HEADLESS_IDLE_EXIT_TIMEOUT, HeadlessIdleDecision, HeadlessIdleSnapshot, HeadlessIdleTracker,
    MacOsDockPolicy, desired_macos_dock_policy,
};
pub use lifecycle::startup::{
    HostStartupError, HostStartupErrorKind, LocalIpcConnectionGuard, Startup, ensure_main_window,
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
        lifecycle::cli::LaunchCommand::Desktop { mode } => run_desktop_host(mode),
    }
}

/// Builds and runs the Tauri desktop host with `--autostart`, `--background`, and single-instance filtering.
fn run_desktop_host(mode: DesktopLaunchMode) {
    let ipc = ipc::ipc_builder();
    let app = tauri::Builder::default()
        .manage(host::DesktopHost::default())
        .plugin(tauri_plugin_single_instance::init(|app, args, _| {
            if lifecycle::cli::classify_single_instance_args(&args)
                == lifecycle::cli::SingleInstanceAction::ActivateMainWindow
            {
                lifecycle::startup::activate(app);
            }
        }))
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
            lifecycle::startup::initialize(app.handle(), mode);
            Ok(())
        })
        .build(tauri::generate_context!());
    match app {
        Ok(app) => app.run(lifecycle::startup::on_event),
        Err(_) => lifecycle::startup::show_host_initialization_failure(mode),
    }
}
