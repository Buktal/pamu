//! Main-window-guarded desktop IPC commands for user external MCP CRUD,
//! workspace extension discovery, digest-anchored trust grants/revocation, overrides, and probing.

use std::sync::Arc;

use pamu_agent_runtime::{
    AgentRuntime,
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
use tauri::Manager;

use crate::{
    commands::{HostCommandError, HostResult, MainWindow},
    host_store::{
        external_mcp::{
            clone_user_external_mcp_server, create_user_external_mcp_server,
            delete_user_external_mcp_server, import_user_external_mcp_server,
            list_user_external_mcp_servers, update_user_external_mcp_server,
        },
        secrets::InstanceSecretStore,
        settings::SettingsStore,
    },
};

/// Lists all persisted secret-free user-level external MCP server definitions.
#[tauri::command]
pub fn shell_list_external_mcp_servers(
    main: MainWindow,
) -> HostResult<Vec<ExternalMcpServerConfig>> {
    let settings = main.app_handle().state::<Arc<SettingsStore>>();
    Ok(list_user_external_mcp_servers(settings.inner()))
}

/// Creates a new user-level external MCP server, persisting secrets in `InstanceSecretStore`
/// with transactional rollback if the 64-server cap or validation fails.
#[tauri::command]
pub fn shell_create_external_mcp_server(
    main: MainWindow,
    input: CreateExternalMcpServerInput,
) -> HostResult<ExternalMcpServerConfig> {
    let app = main.app_handle();
    let settings = app.state::<Arc<SettingsStore>>();
    let secrets = app.state::<Arc<InstanceSecretStore>>();
    create_user_external_mcp_server(settings.inner(), secrets.inner(), input).map_err(|err| {
        HostCommandError::host_with_message(
            err.code,
            stage::STORAGE,
            "创建外部 MCP 服务失败",
            err.message,
        )
    })
}

/// Updates an existing user-level external MCP server with 3-state secret patch semantics
/// and notifies the runtime MCP router immediately when disabled or reconfigured.
#[tauri::command]
pub async fn shell_update_external_mcp_server(
    main: MainWindow,
    input: UpdateExternalMcpServerInput,
) -> HostResult<ExternalMcpServerConfig> {
    let app = main.app_handle();
    let settings = app.state::<Arc<SettingsStore>>();
    let secrets = app.state::<Arc<InstanceSecretStore>>();
    let server_id = input.id.clone();
    let updated = update_user_external_mcp_server(settings.inner(), secrets.inner(), input)
        .map_err(|err| {
            HostCommandError::host_with_message(
                err.code,
                stage::STORAGE,
                "更新外部 MCP 服务失败",
                err.message,
            )
        })?;
    if let Some(runtime) = app.try_state::<AgentRuntime>() {
        runtime.notify_user_external_mcp_changed(&server_id).await;
    }
    Ok(updated)
}

/// Clones an existing user-level external MCP server with fresh 1:1 `sec_*` copies.
#[tauri::command]
pub fn shell_clone_external_mcp_server(
    main: MainWindow,
    server_id: String,
    new_name: Option<String>,
) -> HostResult<ExternalMcpServerConfig> {
    let app = main.app_handle();
    let settings = app.state::<Arc<SettingsStore>>();
    let secrets = app.state::<Arc<InstanceSecretStore>>();
    clone_user_external_mcp_server(settings.inner(), secrets.inner(), &server_id, new_name).map_err(
        |err| {
            HostCommandError::host_with_message(
                err.code,
                stage::STORAGE,
                "克隆外部 MCP 服务失败",
                err.message,
            )
        },
    )
}

/// Deletes a user-level external MCP server, cleans up all owned `sec_*` secret files, and
/// immediately terminates any active router sessions / upstream stdio processes referencing it.
#[tauri::command]
pub async fn shell_delete_external_mcp_server(
    main: MainWindow,
    server_id: String,
) -> HostResult<()> {
    let app = main.app_handle();
    let settings = app.state::<Arc<SettingsStore>>();
    let secrets = app.state::<Arc<InstanceSecretStore>>();
    delete_user_external_mcp_server(settings.inner(), secrets.inner(), &server_id).map_err(
        |err| {
            HostCommandError::host_with_message(
                err.code,
                stage::STORAGE,
                "删除外部 MCP 服务失败",
                err.message,
            )
        },
    )?;
    if let Some(runtime) = app.try_state::<AgentRuntime>() {
        runtime.notify_user_external_mcp_changed(&server_id).await;
    }
    Ok(())
}

/// Imports one read-only provider-native MCP server into Pamu's managed user external MCP list
/// without modifying the original external provider config file.
#[tauri::command]
pub async fn shell_import_native_mcp_server(
    main: MainWindow,
    request: ImportNativeMcpServerRequest,
) -> HostResult<ImportNativeMcpServerResult> {
    let app = main.app_handle();
    let runtime = app.state::<AgentRuntime>();
    let settings = app.state::<Arc<SettingsStore>>();
    let secrets = app.state::<Arc<InstanceSecretStore>>();
    let conflict_strategy = request.conflict_strategy;
    let (prepared_input, redacted_fields_remaining) = runtime
        .prepare_native_mcp_import(request)
        .await
        .map_err(HostCommandError::from)?;
    let (server, overwritten_existing) = import_user_external_mcp_server(
        settings.inner(),
        secrets.inner(),
        prepared_input,
        conflict_strategy,
    )
    .map_err(|err| {
        HostCommandError::host_with_message(
            err.code,
            stage::STORAGE,
            "导入原生外部 MCP 服务失败",
            err.message,
        )
    })?;
    if overwritten_existing {
        runtime.notify_user_external_mcp_changed(&server.id).await;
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
    main: MainWindow,
    request: GetWorkspaceExtensionsRequest,
) -> HostResult<WorkspaceExtensionsSnapshot> {
    let runtime = main.app_handle().state::<AgentRuntime>();
    runtime
        .get_workspace_extensions(request)
        .await
        .map_err(HostCommandError::from)
}

/// Grants single or batch digest-anchored trust on a workspace (normalized across managed worktrees).
#[tauri::command]
pub async fn agent_grant_workspace_extension_trust(
    main: MainWindow,
    request: GrantWorkspaceExtensionTrustRequest,
) -> HostResult<Vec<WorkspaceExtensionTrustRecord>> {
    let runtime = main.app_handle().state::<AgentRuntime>();
    runtime
        .grant_workspace_extension_trust(request)
        .await
        .map_err(HostCommandError::from)
}

/// Revokes a single extension trust grant or all trust grants for a workspace.
#[tauri::command]
pub async fn agent_revoke_workspace_extension_trust(
    main: MainWindow,
    request: RevokeWorkspaceExtensionTrustRequest,
) -> HostResult<()> {
    let runtime = main.app_handle().state::<AgentRuntime>();
    runtime
        .revoke_workspace_extension_trust(request)
        .await
        .map_err(HostCommandError::from)
}

/// Persists a workspace-level enable/disable override for an external MCP or extension item.
#[tauri::command]
pub async fn agent_set_workspace_extension_override(
    main: MainWindow,
    request: SetWorkspaceExtensionOverrideRequest,
) -> HostResult<WorkspaceExtensionOverride> {
    let runtime = main.app_handle().state::<AgentRuntime>();
    runtime
        .set_workspace_extension_override(request)
        .await
        .map_err(HostCommandError::from)
}

/// Explicitly probes an authorized and enabled external MCP server.
#[tauri::command]
pub async fn agent_probe_external_mcp(
    main: MainWindow,
    request: ProbeExternalMcpRequest,
) -> HostResult<McpProbeResult> {
    let runtime = main.app_handle().state::<AgentRuntime>();
    runtime
        .probe_external_mcp(request)
        .await
        .map_err(HostCommandError::from)
}
