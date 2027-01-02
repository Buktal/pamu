//! MainWindow-guarded `shell_marketplace_*` and `shell_acp_*` Tauri IPC command wrappers.
//! ACP terminal-auth command validation and assembly live in `providers::marketplace::terminal_auth`.

use std::path::PathBuf;

use pamu_agent_runtime::{
    CommandFailureCode,
    diagnostics::stage,
    host_contracts::{
        AcpAuthenticateResult, AcpTerminalAuthCommand, CliCommandGuidance, CliGuidanceAction,
        DesktopSettings, MarketplaceAgentEntry, MarketplaceCatalogSnapshot,
    },
};
use tauri::{AppHandle, Manager, State};

use crate::{
    commands::{HostCommandError, HostResult, MainWindow},
    host::DesktopHost,
    providers::marketplace::terminal_auth::{
        build_terminal_auth_command, require_generic_acp_instance,
    },
};

/// Resolves the desktop host data directory and current settings snapshot in one shared helper.
fn resolve_host_context(
    app: &AppHandle,
    host: &DesktopHost,
) -> HostResult<(PathBuf, DesktopSettings)> {
    let data_dir = app.path().app_data_dir().map_err(|err| {
        HostCommandError::host_with_detail(
            CommandFailureCode::HostCommandFailed,
            stage::PROVIDER,
            "Failed to resolve user data directory",
            format!("Could not resolve user data directory: {err}"),
        )
    })?;
    let settings = host
        .services()
        .map(|services| services.settings.current())
        .unwrap_or_default();
    Ok((data_dir, settings))
}

/// Lists the unified Agent Marketplace catalog (5 built-in native providers + validated ACP Registry).
#[tauri::command]
pub async fn shell_marketplace_list_catalog(
    main: MainWindow,
    host: State<'_, DesktopHost>,
    force_refresh: Option<bool>,
) -> HostResult<MarketplaceCatalogSnapshot> {
    let (data_dir, settings) = resolve_host_context(main.app_handle(), &host)?;
    Ok(host
        .marketplace
        .list_catalog(&data_dir, &settings, force_refresh.unwrap_or(false))
        .await)
}

/// Force-refreshes local discovery and version comparison for one agent.
#[tauri::command]
pub async fn shell_marketplace_refresh_agent(
    main: MainWindow,
    host: State<'_, DesktopHost>,
    agent_id: String,
) -> HostResult<MarketplaceAgentEntry> {
    let (data_dir, settings) = resolve_host_context(main.app_handle(), &host)?;
    host.marketplace
        .refresh_single_agent(&agent_id, &data_dir, &settings)
        .await
        .map_err(|msg| {
            HostCommandError::host_with_detail(
                CommandFailureCode::MarketplaceAgentNotFound,
                stage::PROVIDER,
                "Failed to refresh agent status",
                msg,
            )
        })
}

/// Returns read-only official-channel CLI command guidance for copying or running in Pamu's terminal.
#[tauri::command]
pub async fn shell_marketplace_get_command_guidance(
    main: MainWindow,
    host: State<'_, DesktopHost>,
    agent_id: String,
    action: CliGuidanceAction,
) -> HostResult<CliCommandGuidance> {
    let (data_dir, _) = resolve_host_context(main.app_handle(), &host)?;
    host.marketplace
        .get_command_guidance(&agent_id, action, &data_dir)
        .await
        .map_err(|msg| {
            HostCommandError::host_with_detail(
                CommandFailureCode::MarketplaceAgentNotFound,
                stage::PROVIDER,
                "Failed to load official command guidance",
                msg,
            )
        })
}

/// Executes standard ACP `agent` authentication (`authenticate(methodId)`) for one instance
/// and invalidates its cached model catalog on success.
#[tauri::command]
pub async fn shell_acp_authenticate_instance(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    instance_id: String,
    method_id: String,
) -> HostResult<AcpAuthenticateResult> {
    let trimmed_id = instance_id.trim();
    let trimmed_method = method_id.trim();
    if trimmed_id.is_empty() || trimmed_method.is_empty() {
        return Err(HostCommandError::host_with_detail(
            CommandFailureCode::AcpAuthMethodUnsupported,
            stage::PROVIDER,
            "Invalid ACP authentication parameters",
            "Instance ID and authentication method ID cannot be empty",
        ));
    }
    let services = host.require_services()?;
    let auth = services
        .runtime
        .authenticate_provider_instance(trimmed_id, trimmed_method)
        .await
        .map_err(HostCommandError::from)?;
    Ok(AcpAuthenticateResult {
        instance_id: trimmed_id.to_string(),
        auth,
    })
}

/// Builds a controlled read-only terminal command for ACP `terminal` interactive login while
/// preserving structured command binaries and literal arguments verbatim.
#[tauri::command]
pub async fn shell_acp_prepare_terminal_auth(
    main: MainWindow,
    host: State<'_, DesktopHost>,
    instance_id: String,
    method_id: String,
) -> HostResult<AcpTerminalAuthCommand> {
    let trimmed_id = instance_id.trim();
    let trimmed_method = method_id.trim();
    let (_, settings) = resolve_host_context(main.app_handle(), &host)?;
    let instance = require_generic_acp_instance(&settings, trimmed_id)?;

    let services = host.require_services()?;
    let status = services
        .runtime
        .probe_instance(trimmed_id, false)
        .await
        .map_err(HostCommandError::from)?;

    build_terminal_auth_command(instance, trimmed_id, trimmed_method, status)
        .map_err(HostCommandError::from)
}
