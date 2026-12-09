//! Assembles the desktop host: plugin registration, managed state, and modular IPC command fragments.
//! Startup sequencing and window lifecycle are delegated to the `lifecycle` domain.

mod commands;
mod diagnostics_bundle;
mod host_store;
mod lifecycle;
mod providers;
mod updater;

#[cfg(test)]
mod tests;

/// Aggregated domain IPC command fragments registered into the desktop host invoke router.
const COMMAND_FRAGMENTS: &[&commands::CommandFragment] = &[
    &commands::lifecycle::COMMAND_FRAGMENT,
    &commands::data_recovery::COMMAND_FRAGMENT,
    &commands::shell::COMMAND_FRAGMENT,
    &commands::dialogs::COMMAND_FRAGMENT,
    &providers::instances::COMMAND_FRAGMENT,
    &providers::antigravity_auth::COMMAND_FRAGMENT,
    &providers::installer::COMMAND_FRAGMENT,
    &providers::marketplace::COMMAND_FRAGMENT,
    &commands::diagnostics_bundle::COMMAND_FRAGMENT,
    &commands::extensions::COMMAND_FRAGMENT,
    &commands::updater::COMMAND_FRAGMENT,
    &commands::workspace_files::COMMAND_FRAGMENT,
    &commands::git::COMMAND_FRAGMENT,
    &commands::pull_requests::COMMAND_FRAGMENT,
    &commands::worktrees::COMMAND_FRAGMENT,
    &commands::checkpoints::COMMAND_FRAGMENT,
    &commands::terminal::COMMAND_FRAGMENT,
    &commands::runtime::providers::COMMAND_FRAGMENT,
    &commands::runtime::workspaces::COMMAND_FRAGMENT,
    &commands::runtime::threads::COMMAND_FRAGMENT,
    &commands::runtime::turns::COMMAND_FRAGMENT,
    &commands::runtime::attachments::COMMAND_FRAGMENT,
    &commands::runtime::session_ops::COMMAND_FRAGMENT,
    &commands::runtime::usage::COMMAND_FRAGMENT,
];

/// Builds the desktop host with the single-instance plugin registered before other plugins.
#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let app = tauri::Builder::default()
        .manage(lifecycle::startup::Startup::default())
        .manage(lifecycle::startup::StartupRecoverySlot::default())
        .manage(lifecycle::exit::ExitCoordinator::default())
        .manage(providers::antigravity_auth::AntigravityAuthManager::default())
        .manage(providers::installer::InstallerManager::default())
        .manage(providers::marketplace::MarketplaceManager::default())
        .manage(diagnostics_bundle::DiagnosticBundlePreviewCache::default())
        .manage(diagnostics_bundle::ProviderProbeSummaryCache::default())
        .plugin(tauri_plugin_single_instance::init(|app, _, _| {
            lifecycle::startup::activate(app)
        }))
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .setup(|app| {
            lifecycle::startup::initialize(app.handle());
            Ok(())
        })
        .invoke_handler(commands::build_invoke_handler(COMMAND_FRAGMENTS))
        .build(tauri::generate_context!());
    match app {
        Ok(app) => app.run(lifecycle::startup::on_event),
        Err(_) => lifecycle::startup::show_host_initialization_failure(),
    }
}
