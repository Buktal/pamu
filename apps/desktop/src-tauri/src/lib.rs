//! Assembles the desktop host: plugin registration, managed state, and `tauri-specta` v2 IPC dispatch.
//! Startup sequencing and window lifecycle are delegated to the `lifecycle` domain.

mod commands;
mod diagnostics_bundle;
mod host_store;
mod ipc;
mod lifecycle;
mod providers;
mod updater;

#[cfg(test)]
mod tests;

/// Canonical reverse-DNS bundle identifier matching `tauri.conf.json` for OS keyring and power assertions.
pub(crate) const APP_IDENTIFIER: &str = "win.buktal.pamu";

/// Builds and runs the desktop host using the single `tauri-specta` v2 command and event registry.
pub fn run() {
    let ipc = ipc::ipc_builder();
    let app = tauri::Builder::default()
        .manage(lifecycle::startup::Startup::default())
        .manage(lifecycle::exit::ExitCoordinator::default())
        .manage(lifecycle::tray::TrayState::default())
        .manage(providers::antigravity_auth::AntigravityAuthManager::default())
        .manage(providers::marketplace::MarketplaceManager::default())
        .plugin(tauri_plugin_single_instance::init(|app, _, _| {
            lifecycle::startup::activate(app)
        }))
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .invoke_handler(ipc.invoke_handler())
        .setup(move |app| {
            ipc.mount_events(app)?;
            lifecycle::startup::initialize(app.handle());
            Ok(())
        })
        .build(tauri::generate_context!());
    match app {
        Ok(app) => app.run(lifecycle::startup::on_event),
        Err(_) => lifecycle::startup::show_host_initialization_failure(),
    }
}
