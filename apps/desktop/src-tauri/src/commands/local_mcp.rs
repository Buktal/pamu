//! Main-window-guarded desktop IPC commands for Pamu's Local MCP Service:
//! live state snapshot, policy & listener updates, free-port rebinding, Bearer token read/rotation,
//! and comment-preserving atomic external client config preview & write.

use std::sync::Arc;

use pamu_agent_runtime::{
    CommandFailureCode,
    diagnostics::stage,
    host_contracts::{
        LocalMcpClientConfigPreview, LocalMcpClientConfigWriteResult, LocalMcpClientTarget,
        LocalMcpSettingsPatch, LocalMcpStateSnapshot, LocalMcpTokenReadResult,
    },
};
use pamu_provider_api::PAMU_MCP_SUBCOMMAND;
use tauri::State;

use crate::{
    commands::{HostCommandError, HostResult, MainWindow, entry::run_blocking_command},
    host::{DesktopHost, OpenedHostServices},
    host_store::{
        local_mcp::{
            LocalMcpStoreError, apply_local_mcp_settings_patch, mask_http_auth_token,
            read_local_mcp_http_token, regenerate_local_mcp_http_token,
        },
        transaction::run_serialized_host_mutation,
    },
    mcp_host::{
        ExternalHttpError,
        client_config::{
            ClientConfigError, preview_client_config_at, resolve_client_config_path,
            resolve_stdio_command_path_for, write_client_config_at,
        },
        format_external_mcp_url,
    },
};

/// Maps a local MCP store mutation error onto a structured `HostCommandError`.
fn map_store_error(summary: &'static str, err: LocalMcpStoreError) -> HostCommandError {
    HostCommandError::host_with_detail(err.code, stage::STORAGE, summary, err.message)
}

/// Maps a client config preview/write error onto a structured `HostCommandError`.
fn map_client_config_error(summary: &'static str, err: ClientConfigError) -> HostCommandError {
    HostCommandError::host_with_detail(
        CommandFailureCode::LocalMcpConfigWriteFailed,
        stage::HOST,
        summary,
        err.to_string(),
    )
}

/// Projects the live `LocalMcpStateSnapshot` from persisted settings, secret vault, and Listener B.
async fn build_local_mcp_state_snapshot(services: &OpenedHostServices) -> LocalMcpStateSnapshot {
    let settings = services.settings.with_current(|cfg| cfg.local_mcp.clone());
    let live_status = services.mcp_host.external_http_status().await;
    let last_error = services.mcp_host.last_external_http_error();
    let http_port_in_use = match &last_error {
        Some(ExternalHttpError::PortInUse { port }) => Some(*port),
        _ => None,
    };
    let http_error = last_error.map(|err| err.to_string());

    let settings_ref = Arc::clone(&services.settings);
    let secrets_ref = Arc::clone(&services.secrets);
    let data_dir = services.settings.data_directory();
    let (masked_token, stdio_command) = tokio::task::spawn_blocking(move || {
        let token = read_local_mcp_http_token(&settings_ref, &secrets_ref)
            .ok()
            .flatten()
            .map(|token| mask_http_auth_token(&token));
        let cmd = resolve_stdio_command_path_for(crate::AUTOSTART_APP_NAME, &data_dir);
        (token, cmd)
    })
    .await
    .unwrap_or_else(|_| (None, pamu_platform::cli_path::CLI_COMMAND_NAME.to_string()));

    let has_http_auth_token =
        settings.http_auth_token_secret_ref.is_some() && masked_token.is_some();
    let http_bound_port = live_status.as_ref().map(|status| status.port);
    let http_url = live_status
        .as_ref()
        .map(|status| status.url.clone())
        .or_else(|| settings.http_port.map(format_external_mcp_url));

    LocalMcpStateSnapshot {
        settings,
        http_running: live_status.is_some(),
        http_url,
        http_bound_port,
        has_http_auth_token,
        http_auth_token_masked: masked_token,
        http_error,
        http_port_in_use,
        stdio_command,
        stdio_args: vec![PAMU_MCP_SUBCOMMAND.to_string()],
    }
}

/// Returns the current Local MCP Service settings, live HTTP listener status, and masked token.
#[tauri::command]
pub async fn shell_get_local_mcp_state(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
) -> HostResult<LocalMcpStateSnapshot> {
    let services = host.require_services()?;
    Ok(build_local_mcp_state_snapshot(services).await)
}

/// Persists a `LocalMcpSettingsPatch` atomically and reconciles external HTTP Listener B live.
#[tauri::command]
pub async fn shell_update_local_mcp_settings(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    patch: LocalMcpSettingsPatch,
) -> HostResult<LocalMcpStateSnapshot> {
    let services = host.require_services()?;
    let settings = Arc::clone(&services.settings);
    let secrets = Arc::clone(&services.secrets);
    run_serialized_host_mutation(
        &services.settings,
        CommandFailureCode::SettingsIoError,
        stage::HOST,
        "更新本地 MCP 服务设置失败",
        move || {
            apply_local_mcp_settings_patch(&settings, &secrets, patch)
                .map_err(|err| map_store_error("更新本地 MCP 服务设置失败", err))
        },
    )
    .await?;

    // Reconcile Listener B; bind/port conflicts stay surfaced inline inside the returned snapshot.
    let _ = services.mcp_host.sync_external_http().await;
    let internal_enabled = services
        .settings
        .with_current(|cfg| cfg.local_mcp.internal_agent_bridge_enabled);
    if !internal_enabled {
        services.mcp_host.revoke_all_internal_sessions().await;
    }
    Ok(build_local_mcp_state_snapshot(services).await)
}

/// Allocates and persists a fresh free TCP port for external HTTP Listener B and restarts it.
#[tauri::command]
pub async fn shell_rebind_local_mcp_http_port(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
) -> HostResult<LocalMcpStateSnapshot> {
    let services = host.require_services()?;
    let _ = services.mcp_host.rebind_free_external_http_port().await;
    Ok(build_local_mcp_state_snapshot(services).await)
}

/// Reads the current plaintext external MCP HTTP Bearer token from `secrets.enc` for explicit copy.
#[tauri::command]
pub async fn shell_read_local_mcp_http_token(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
) -> HostResult<LocalMcpTokenReadResult> {
    let services = host.require_services()?;
    let settings = Arc::clone(&services.settings);
    let secrets = Arc::clone(&services.secrets);
    let token = run_blocking_command(
        CommandFailureCode::IoError,
        stage::STORAGE,
        "读取本地 MCP 访问令牌失败",
        move || {
            read_local_mcp_http_token(&settings, &secrets)
                .map_err(|err| map_store_error("读取本地 MCP 访问令牌失败", err))?
                .ok_or_else(|| {
                    HostCommandError::host(
                        CommandFailureCode::InvalidSettings,
                        stage::STORAGE,
                        "尚未生成本地 MCP 访问令牌",
                    )
                })
        },
    )
    .await?;

    let masked_token = mask_http_auth_token(&token);
    Ok(LocalMcpTokenReadResult {
        token: (*token).clone(),
        masked_token,
    })
}

/// Generates a fresh 256-bit Bearer token in `secrets.enc`, deletes the old vault entry, and
/// immediately revokes all active Listener B sessions and stateless calls.
#[tauri::command]
pub async fn shell_regenerate_local_mcp_http_token(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
) -> HostResult<LocalMcpStateSnapshot> {
    let services = host.require_services()?;
    let settings = Arc::clone(&services.settings);
    let secrets = Arc::clone(&services.secrets);
    run_serialized_host_mutation(
        &services.settings,
        CommandFailureCode::IoError,
        stage::STORAGE,
        "重生成本地 MCP 访问令牌失败",
        move || {
            regenerate_local_mcp_http_token(&settings, &secrets)
                .map(|_| ())
                .map_err(|err| map_store_error("重生成本地 MCP 访问令牌失败", err))
        },
    )
    .await?;

    let _ = services.mcp_host.sync_external_http().await;
    Ok(build_local_mcp_state_snapshot(services).await)
}

/// Previews the single Pamu MCP entry and resolved config path for one external AI client.
#[tauri::command]
pub async fn shell_preview_local_mcp_client_config(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    client: LocalMcpClientTarget,
) -> HostResult<LocalMcpClientConfigPreview> {
    let data_dir = host.require_services()?.settings.data_directory();
    run_blocking_command(
        CommandFailureCode::LocalMcpConfigWriteFailed,
        stage::HOST,
        "生成外部客户端 MCP 配置预览失败",
        move || {
            let path = resolve_client_config_path(client)
                .map_err(|err| map_client_config_error("解析外部客户端配置路径失败", err))?;
            let command = resolve_stdio_command_path_for(crate::AUTOSTART_APP_NAME, &data_dir);
            Ok(preview_client_config_at(
                client,
                &path,
                &command,
                &[PAMU_MCP_SUBCOMMAND],
            ))
        },
    )
    .await
}

/// Safely writes Pamu's single entry into one external AI client's config file with `.bak` backup
/// and comment/sibling preservation.
#[tauri::command]
pub async fn shell_write_local_mcp_client_config(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    client: LocalMcpClientTarget,
) -> HostResult<LocalMcpClientConfigWriteResult> {
    let data_dir = host.require_services()?.settings.data_directory();
    run_blocking_command(
        CommandFailureCode::LocalMcpConfigWriteFailed,
        stage::HOST,
        "写入外部客户端 MCP 配置失败",
        move || {
            let path = resolve_client_config_path(client)
                .map_err(|err| map_client_config_error("解析外部客户端配置路径失败", err))?;
            let command = resolve_stdio_command_path_for(crate::AUTOSTART_APP_NAME, &data_dir);
            write_client_config_at(client, &path, &command, &[PAMU_MCP_SUBCOMMAND])
                .map_err(|err| map_client_config_error("写入外部客户端 MCP 配置失败", err))
        },
    )
    .await
}
