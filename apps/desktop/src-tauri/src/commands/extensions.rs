//! Main-window-guarded desktop IPC commands for user external MCP CRUD,
//! workspace extension discovery, digest-anchored trust grants/revocation, overrides, and probing.

use std::sync::Arc;

use pamu_agent_runtime::{
    CommandFailureCode,
    diagnostics::stage,
    extensions::{
        GetWorkspaceExtensionsRequest, GrantWorkspaceExtensionTrustRequest,
        ImportNativeMcpServerRequest, ImportNativeMcpServerResult, McpProbeResult,
        ProbeExternalMcpRequest, RevokeWorkspaceExtensionTrustRequest,
        SetWorkspaceExtensionOverrideRequest, WorkspaceExtensionOverride,
        WorkspaceExtensionTrustRecord, WorkspaceExtensionsSnapshot,
    },
};
use pamu_provider_api::{
    CreateExternalMcpServerInput, ExternalMcpServerConfig, UpdateExternalMcpServerInput,
};
use tauri::State;

use crate::{
    commands::{HostCommandError, HostResult, MainWindow, entry::run_blocking_command},
    host::DesktopHost,
    host_store::external_mcp::{
        ExternalMcpStoreError, clone_user_external_mcp_server, create_user_external_mcp_server,
        delete_user_external_mcp_server, import_user_external_mcp_server,
        list_user_external_mcp_servers, update_user_external_mcp_server,
    },
};

/// Runs a blocking external MCP store mutation on Tokio's blocking pool and maps failures uniformly.
async fn run_blocking_external_mcp_op<T: Send + 'static>(
    summary: &'static str,
    op: impl FnOnce() -> Result<T, ExternalMcpStoreError> + Send + 'static,
) -> HostResult<T> {
    run_blocking_command(
        CommandFailureCode::IoError,
        stage::STORAGE,
        summary,
        move || {
            op().map_err(|err| {
                HostCommandError::host_with_message(err.code, stage::STORAGE, summary, err.message)
            })
        },
    )
    .await
}

/// Lists all persisted secret-free user-level external MCP server definitions.
#[tauri::command]
pub fn shell_list_external_mcp_servers(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
) -> HostResult<Vec<ExternalMcpServerConfig>> {
    let services = host.require_services()?;
    Ok(list_user_external_mcp_servers(&services.settings))
}

/// Creates a new user-level external MCP server, persisting secrets in `InstanceSecretStore`
/// with transactional rollback if the 64-server cap or validation fails.
#[tauri::command]
pub async fn shell_create_external_mcp_server(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    input: CreateExternalMcpServerInput,
) -> HostResult<ExternalMcpServerConfig> {
    let services = host.require_services()?;
    let settings = Arc::clone(&services.settings);
    let secrets = Arc::clone(&services.secrets);
    run_blocking_external_mcp_op("创建外部 MCP 服务失败", move || {
        create_user_external_mcp_server(&settings, &secrets, input)
    })
    .await
}

/// Updates an existing user-level external MCP server with 3-state secret patch semantics
/// and notifies the runtime MCP router immediately when disabled or reconfigured.
#[tauri::command]
pub async fn shell_update_external_mcp_server(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    input: UpdateExternalMcpServerInput,
) -> HostResult<ExternalMcpServerConfig> {
    let services = host.require_services()?;
    let settings = Arc::clone(&services.settings);
    let secrets = Arc::clone(&services.secrets);
    let server_id = input.id.clone();
    let updated = run_blocking_external_mcp_op("更新外部 MCP 服务失败", move || {
        update_user_external_mcp_server(&settings, &secrets, input)
    })
    .await?;
    services
        .runtime
        .notify_user_external_mcp_changed(&server_id)
        .await;
    Ok(updated)
}

/// Clones an existing user-level external MCP server with fresh 1:1 `sec_*` copies.
#[tauri::command]
pub async fn shell_clone_external_mcp_server(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    server_id: String,
    new_name: Option<String>,
) -> HostResult<ExternalMcpServerConfig> {
    let services = host.require_services()?;
    let settings = Arc::clone(&services.settings);
    let secrets = Arc::clone(&services.secrets);
    run_blocking_external_mcp_op("克隆外部 MCP 服务失败", move || {
        clone_user_external_mcp_server(&settings, &secrets, &server_id, new_name)
    })
    .await
}

/// Deletes a user-level external MCP server, cleans up all owned `sec_*` vault entries, and
/// immediately terminates any active router sessions / upstream stdio processes referencing it.
#[tauri::command]
pub async fn shell_delete_external_mcp_server(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    server_id: String,
) -> HostResult<()> {
    let services = host.require_services()?;
    let settings = Arc::clone(&services.settings);
    let secrets = Arc::clone(&services.secrets);
    let target_id = server_id.clone();
    run_blocking_external_mcp_op("删除外部 MCP 服务失败", move || {
        delete_user_external_mcp_server(&settings, &secrets, &target_id)
    })
    .await?;
    services
        .runtime
        .notify_user_external_mcp_changed(&server_id)
        .await;
    Ok(())
}

/// Imports one read-only provider-native MCP server into Pamu's managed user external MCP list
/// without modifying the original external provider config file.
#[tauri::command]
pub async fn shell_import_native_mcp_server(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    request: ImportNativeMcpServerRequest,
) -> HostResult<ImportNativeMcpServerResult> {
    let services = host.require_services()?;
    let conflict_strategy = request.conflict_strategy;
    let (prepared_input, redacted_fields_remaining) = services
        .runtime
        .prepare_native_mcp_import(request)
        .await
        .map_err(HostCommandError::from)?;
    let settings = Arc::clone(&services.settings);
    let secrets = Arc::clone(&services.secrets);
    let (server, overwritten_existing) =
        run_blocking_external_mcp_op("导入原生外部 MCP 服务失败", move || {
            import_user_external_mcp_server(&settings, &secrets, prepared_input, conflict_strategy)
        })
        .await?;
    if overwritten_existing {
        services
            .runtime
            .notify_user_external_mcp_changed(&server.id)
            .await;
    }
    Ok(ImportNativeMcpServerResult {
        server,
        overwritten_existing,
        redacted_fields_remaining,
    })
}

/// Returns a passive, secret-free snapshot of workspace rules, skills, external MCP servers, and diagnostics.
#[tauri::command]
pub async fn agent_get_workspace_extensions(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    request: GetWorkspaceExtensionsRequest,
) -> HostResult<WorkspaceExtensionsSnapshot> {
    host.require_services()?
        .runtime
        .get_workspace_extensions(request)
        .await
        .map_err(HostCommandError::from)
}

/// Grants single or batch digest-anchored trust on a workspace (normalized across managed worktrees).
#[tauri::command]
pub async fn agent_grant_workspace_extension_trust(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    request: GrantWorkspaceExtensionTrustRequest,
) -> HostResult<Vec<WorkspaceExtensionTrustRecord>> {
    host.require_services()?
        .runtime
        .grant_workspace_extension_trust(request)
        .await
        .map_err(HostCommandError::from)
}

/// Revokes a single extension trust grant or all trust grants for a workspace.
#[tauri::command]
pub async fn agent_revoke_workspace_extension_trust(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    request: RevokeWorkspaceExtensionTrustRequest,
) -> HostResult<()> {
    host.require_services()?
        .runtime
        .revoke_workspace_extension_trust(request)
        .await
        .map_err(HostCommandError::from)
}

/// Persists a workspace-level enable/disable override for an external MCP or extension item.
#[tauri::command]
pub async fn agent_set_workspace_extension_override(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    request: SetWorkspaceExtensionOverrideRequest,
) -> HostResult<WorkspaceExtensionOverride> {
    host.require_services()?
        .runtime
        .set_workspace_extension_override(request)
        .await
        .map_err(HostCommandError::from)
}

/// Explicitly probes an authorized and enabled external MCP server.
#[tauri::command]
pub async fn agent_probe_external_mcp(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    request: ProbeExternalMcpRequest,
) -> HostResult<McpProbeResult> {
    host.require_services()?
        .runtime
        .probe_external_mcp(request)
        .await
        .map_err(HostCommandError::from)
}
