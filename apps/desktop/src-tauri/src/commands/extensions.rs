//! Main-window-guarded desktop IPC commands for user external MCP CRUD,
//! workspace extension discovery, overrides, and probing.

use std::sync::Arc;

use pamu_agent_runtime::{
    CommandFailureCode,
    diagnostics::stage,
    extensions::{
        GetWorkspaceExtensionsRequest, ImportLocalSkillRequest, ImportLocalSkillResult,
        ImportNativeMcpServerRequest, ImportNativeMcpServerResult, InstallRemoteSkillRequest,
        McpProbeResult, ProbeExternalMcpRequest, SearchRemoteSkillsRequest,
        SearchRemoteSkillsResult, SetWorkspaceExtensionOverrideRequest, SyncSkillRequest,
        UninstallSkillRequest, UninstallSkillResult, WorkspaceExtensionOverride,
        WorkspaceExtensionsSnapshot,
    },
};
use pamu_provider_api::{
    CreateExternalMcpServerInput, ExternalMcpServerConfig, McpOAuthStatus,
    UpdateExternalMcpServerInput,
};
use tauri::State;
use tauri_plugin_opener::OpenerExt;

use crate::{
    commands::{HostCommandError, HostResult, MainWindow},
    host::DesktopHost,
    host_store::{
        external_mcp::{
            ExternalMcpStoreError, clone_user_external_mcp_server, create_user_external_mcp_server,
            delete_user_external_mcp_server, import_user_external_mcp_server,
            list_user_external_mcp_servers, update_user_external_mcp_server,
        },
        settings::SettingsStore,
        transaction::run_serialized_host_mutation,
    },
};

/// Runs a serialized blocking external MCP store mutation on Tokio's blocking pool and maps failures uniformly.
async fn run_blocking_external_mcp_op<T: Send + 'static>(
    settings: &Arc<SettingsStore>,
    summary: &'static str,
    op: impl FnOnce() -> Result<T, ExternalMcpStoreError> + Send + 'static,
) -> HostResult<T> {
    run_serialized_host_mutation(
        settings,
        CommandFailureCode::IoError,
        stage::STORAGE,
        summary,
        move || {
            op().map_err(|err| {
                HostCommandError::host_with_detail(err.code, stage::STORAGE, summary, err.message)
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
    let (created, effects) = run_blocking_external_mcp_op(
        &services.settings,
        "创建外部 MCP 服务失败",
        move || create_user_external_mcp_server(&settings, &secrets, input),
    )
    .await?;
    effects.apply(services).await;
    Ok(created)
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
    let oauth = Arc::clone(services.mcp_host.oauth_manager());
    let (updated, effects) = run_blocking_external_mcp_op(
        &services.settings,
        "更新外部 MCP 服务失败",
        move || {
            update_user_external_mcp_server(&settings, &secrets, input, |id| {
                oauth.notify_server_changed(id);
            })
        },
    )
    .await?;
    effects.apply(services).await;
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
    let (cloned, effects) = run_blocking_external_mcp_op(
        &services.settings,
        "克隆外部 MCP 服务失败",
        move || clone_user_external_mcp_server(&settings, &secrets, &server_id, new_name),
    )
    .await?;
    effects.apply(services).await;
    Ok(cloned)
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
    let oauth = Arc::clone(services.mcp_host.oauth_manager());
    let effects = run_blocking_external_mcp_op(
        &services.settings,
        "删除外部 MCP 服务失败",
        move || {
            delete_user_external_mcp_server(&settings, &secrets, &server_id, |id| {
                oauth.notify_server_changed(id);
            })
        },
    )
    .await?;
    effects.apply(services).await;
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
    let oauth = Arc::clone(services.mcp_host.oauth_manager());
    let (server, overwritten_existing, effects) = run_blocking_external_mcp_op(
        &services.settings,
        "导入原生外部 MCP 服务失败",
        move || {
            import_user_external_mcp_server(
                &settings,
                &secrets,
                prepared_input,
                conflict_strategy,
                |id| {
                    oauth.notify_server_changed(id);
                },
            )
        },
    )
    .await?;
    effects.apply(services).await;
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

/// Imports a local skill folder or `.zip` archive into `.agents/skills` and syncs non-native CLIs.
#[tauri::command]
pub async fn agent_import_local_skill(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    request: ImportLocalSkillRequest,
) -> HostResult<ImportLocalSkillResult> {
    host.require_services()?
        .runtime
        .import_local_skill(request)
        .await
        .map_err(HostCommandError::from)
}

/// Syncs an existing canonical `.agents/skills/<slug>` entry to all non-native CLIs.
#[tauri::command]
pub async fn agent_sync_skill(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    request: SyncSkillRequest,
) -> HostResult<ImportLocalSkillResult> {
    host.require_services()?
        .runtime
        .sync_skill(request)
        .await
        .map_err(HostCommandError::from)
}

/// Cleans up managed CLI sync targets and moves a canonical `.agents/skills/<slug>` directory to OS Trash.
#[tauri::command]
pub async fn agent_uninstall_skill(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    request: UninstallSkillRequest,
) -> HostResult<UninstallSkillResult> {
    host.require_services()?
        .runtime
        .uninstall_skill(request)
        .await
        .map_err(HostCommandError::from)
}

/// Searches the public skills directory (`skills.sh` or `PAMU_SKILLS_REGISTRY_URL`).
#[tauri::command]
pub async fn agent_search_remote_skills(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    request: SearchRemoteSkillsRequest,
) -> HostResult<SearchRemoteSkillsResult> {
    host.require_services()?
        .runtime
        .search_remote_skills(request)
        .await
        .map_err(HostCommandError::from)
}

/// Downloads a public GitHub/GitLab repository archive and installs it into canonical `.agents/skills`.
#[tauri::command]
pub async fn agent_install_remote_skill(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    request: InstallRemoteSkillRequest,
) -> HostResult<ImportLocalSkillResult> {
    host.require_services()?
        .runtime
        .install_remote_skill(request)
        .await
        .map_err(HostCommandError::from)
}

/// Starts interactive OAuth 2.1 PKCE sign-in for a user-managed remote external MCP server,
/// opens the authorization URL in the default browser, and persists tokens into `secrets.enc`.
#[tauri::command]
pub async fn shell_start_external_mcp_oauth_login(
    main: MainWindow,
    host: State<'_, DesktopHost>,
    server_id: String,
) -> HostResult<McpOAuthStatus> {
    let services = host.require_services()?;
    let app = main.app_handle().clone();
    let oauth = Arc::clone(services.mcp_host.oauth_manager());
    let status = oauth
        .start_interactive_login(&server_id, move |auth_url| {
            app.opener()
                .open_url(auth_url, None::<&str>)
                .map_err(|err| err.to_string())
        })
        .await
        .map_err(map_oauth_manager_error)?;
    services
        .runtime
        .notify_user_external_mcp_changed(&server_id)
        .await;
    Ok(status)
}

/// Cancels an in-flight OAuth 2.1 sign-in attempt for a user-managed external MCP server.
#[tauri::command]
pub fn shell_cancel_external_mcp_oauth_login(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    server_id: String,
) -> HostResult<bool> {
    let services = host.require_services()?;
    Ok(services.mcp_host.oauth_manager().cancel_login(&server_id))
}

/// Signs out a user-managed OAuth external MCP server, wiping its vault credentials and
/// instantaneously severing all active Listener A `/mcp/up/<id>` streams.
#[tauri::command]
pub async fn shell_sign_out_external_mcp_oauth(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    server_id: String,
) -> HostResult<()> {
    let services = host.require_services()?;
    let oauth = Arc::clone(services.mcp_host.oauth_manager());
    let id_for_blocking = server_id.clone();
    run_serialized_host_mutation(
        &services.settings,
        CommandFailureCode::HostCommandFailed,
        stage::STORAGE,
        "退出外部 MCP OAuth 登录失败",
        move || {
            oauth
                .sign_out(&id_for_blocking)
                .map_err(map_oauth_manager_error)
        },
    )
    .await?;
    services
        .runtime
        .notify_user_external_mcp_changed(&server_id)
        .await;
    Ok(())
}

/// Maps `OAuthManagerError` to a structured `HostCommandError` without leaking raw secrets.
fn map_oauth_manager_error(err: crate::mcp_host::OAuthManagerError) -> HostCommandError {
    use crate::mcp_host::OAuthManagerError;
    let code = match &err {
        OAuthManagerError::NotFound(_) => CommandFailureCode::ExternalMcpNotFound,
        OAuthManagerError::NotOAuthServer(_) => CommandFailureCode::ExternalMcpInvalidConfig,
        OAuthManagerError::Cancelled => CommandFailureCode::HostCommandFailed,
        OAuthManagerError::TimedOut => CommandFailureCode::ExternalMcpProbeTimeout,
        OAuthManagerError::AuthFailed(_) | OAuthManagerError::BrowserOpenFailed(_) => {
            CommandFailureCode::ExternalMcpProbeFailed
        }
    };
    HostCommandError::host_with_detail(
        code,
        stage::HOST,
        "外部 MCP OAuth 操作失败",
        err.to_string(),
    )
}
