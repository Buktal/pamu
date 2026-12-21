//! MainWindow-guarded Tauri IPC commands for the Agent Marketplace, official-channel
//! command guidance, and ACP standard authentication (ADR 0001).

use std::{path::PathBuf, sync::Arc};

use pamu_agent_runtime::{
    AgentRuntime, CommandFailureCode,
    diagnostics::stage,
    host_contracts::{
        AcpAuthenticateResult, AcpTerminalAuthCommand, CliCommandGuidance, CliGuidanceAction,
        DesktopSettings, MarketplaceAgentEntry, MarketplaceCatalogSnapshot,
    },
    model::{ProviderDriverKind, ProviderStatus},
};
use pamu_provider_api::AcpAuthMethodKind;
use tauri::{AppHandle, Manager, State};

use crate::{
    commands::{HostCommandError, HostResult, MainWindow},
    host_store::settings::SettingsStore,
};

use super::service::MarketplaceManager;

/// Resolves the desktop host data directory and current settings snapshot in one shared helper.
fn resolve_host_context(app: &AppHandle) -> HostResult<(PathBuf, DesktopSettings)> {
    let data_dir = app.path().app_data_dir().map_err(|err| {
        HostCommandError::host_with_message(
            CommandFailureCode::HostCommandFailed,
            stage::PROVIDER,
            "获取用户数据目录失败",
            format!("无法解析用户数据目录：{err}"),
        )
    })?;
    let settings = app
        .try_state::<Arc<SettingsStore>>()
        .map(|s| s.current())
        .unwrap_or_default();
    Ok((data_dir, settings))
}

/// Rejects control chars on all platforms and shell-expansion or quote-breakout chars on Windows
/// before `display_command` is typed into an interactive terminal PTY.
pub(super) fn validate_terminal_auth_argv(
    command: &str,
    args: &[String],
    is_windows: bool,
) -> bool {
    let is_valid = |s: &str| {
        !s.chars().any(char::is_control)
            && (!is_windows
                || !s.chars().any(|ch| {
                    matches!(
                        ch,
                        '"' | '\'' | '`' | '$' | '%' | '!' | '&' | '|' | '^' | '<' | '>' | ';'
                    )
                }))
    };
    is_valid(command) && args.iter().all(|arg| is_valid(arg))
}

/// Formats one shell argument for display using `shlex` on Unix and cmd-safe quoting on Windows.
fn format_display_arg(arg: &str) -> String {
    #[cfg(unix)]
    if let Ok(quoted) = shlex::try_quote(arg) {
        return quoted.into_owned();
    }
    if arg.is_empty()
        || arg.chars().any(|ch| {
            ch.is_whitespace()
                || matches!(
                    ch,
                    '"' | '\''
                        | '&'
                        | '|'
                        | '^'
                        | '<'
                        | '>'
                        | ';'
                        | '$'
                        | '`'
                        | '%'
                        | '!'
                        | '('
                        | ')'
                )
        })
    {
        format!("\"{}\"", arg.replace('"', "\\\""))
    } else {
        arg.to_string()
    }
}

/// Formats a structured command + literal args into a safe copyable display command line.
fn format_terminal_auth_display(command: &str, args: &[String]) -> String {
    let head = format_display_arg(command);
    if args.is_empty() {
        return head;
    }
    let tail = args
        .iter()
        .map(|arg| format_display_arg(arg))
        .collect::<Vec<_>>()
        .join(" ");
    format!("{head} {tail}")
}

/// Lists the unified Agent Marketplace catalog (5 built-in native drivers + validated ACP Registry).
#[tauri::command]
pub async fn marketplace_list_catalog(
    main: MainWindow,
    marketplace: State<'_, MarketplaceManager>,
    force_refresh: Option<bool>,
) -> HostResult<MarketplaceCatalogSnapshot> {
    let (data_dir, settings) = resolve_host_context(main.app_handle())?;
    Ok(marketplace
        .list_catalog(&data_dir, &settings, force_refresh.unwrap_or(false))
        .await)
}

/// Force-refreshes local discovery and version comparison for one agent.
#[tauri::command]
pub async fn marketplace_refresh_agent(
    main: MainWindow,
    marketplace: State<'_, MarketplaceManager>,
    agent_id: String,
) -> HostResult<MarketplaceAgentEntry> {
    let (data_dir, settings) = resolve_host_context(main.app_handle())?;
    marketplace
        .refresh_single_agent(&agent_id, &data_dir, &settings)
        .await
        .map_err(|msg| {
            HostCommandError::host_with_message(
                CommandFailureCode::MarketplaceAgentNotFound,
                stage::PROVIDER,
                "刷新智能体状态失败",
                msg,
            )
        })
}

/// Returns read-only official-channel CLI command guidance for copying or running in Pamu's terminal.
#[tauri::command]
pub async fn marketplace_get_command_guidance(
    main: MainWindow,
    marketplace: State<'_, MarketplaceManager>,
    agent_id: String,
    action: CliGuidanceAction,
) -> HostResult<CliCommandGuidance> {
    let (data_dir, _) = resolve_host_context(main.app_handle())?;
    marketplace
        .get_command_guidance(&agent_id, action, &data_dir)
        .map_err(|msg| {
            HostCommandError::host_with_message(
                CommandFailureCode::MarketplaceAgentNotFound,
                stage::PROVIDER,
                "获取官方命令引导失败",
                msg,
            )
        })
}

/// Executes standard ACP `agent` authentication (`authenticate(methodId)`) for one instance
/// and invalidates its cached model catalog on success.
#[tauri::command]
pub async fn acp_authenticate_instance(
    main: MainWindow,
    instance_id: String,
    method_id: String,
) -> HostResult<AcpAuthenticateResult> {
    let trimmed_id = instance_id.trim();
    let trimmed_method = method_id.trim();
    if trimmed_id.is_empty() || trimmed_method.is_empty() {
        return Err(HostCommandError::host_with_message(
            CommandFailureCode::AcpAuthMethodUnsupported,
            stage::PROVIDER,
            "ACP 认证参数无效",
            "实例 ID 与认证方法 ID 均不能为空",
        ));
    }
    let runtime = main
        .app_handle()
        .try_state::<AgentRuntime>()
        .ok_or_else(|| {
            HostCommandError::host_with_message(
                CommandFailureCode::HostCommandFailed,
                stage::PROVIDER,
                "运行时尚未就绪",
                "Agent Runtime 尚未初始化",
            )
        })?;
    let auth = runtime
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
pub async fn acp_prepare_terminal_auth(
    main: MainWindow,
    instance_id: String,
    method_id: String,
) -> HostResult<AcpTerminalAuthCommand> {
    let trimmed_id = instance_id.trim();
    let trimmed_method = method_id.trim();
    let app = main.app_handle();
    let (_, settings) = resolve_host_context(app)?;
    let instance = settings.provider_instances.get(trimmed_id).ok_or_else(|| {
        HostCommandError::host_with_message(
            CommandFailureCode::ProviderInstanceNotFound,
            stage::PROVIDER,
            "找不到目标 ACP 实例",
            format!("找不到 Provider 实例：{trimmed_id}"),
        )
    })?;
    if instance.driver != ProviderDriverKind::Acp {
        return Err(HostCommandError::host_with_message(
            CommandFailureCode::AcpAuthMethodUnsupported,
            stage::PROVIDER,
            "仅通用 ACP 实例支持此终端认证接口",
            format!("实例 {trimmed_id} 不是通用 ACP 实例"),
        ));
    }

    let runtime = app.try_state::<AgentRuntime>().ok_or_else(|| {
        HostCommandError::host_with_message(
            CommandFailureCode::HostCommandFailed,
            stage::PROVIDER,
            "运行时尚未就绪",
            "Agent Runtime 尚未初始化",
        )
    })?;
    let status = runtime
        .probe_instance(trimmed_id)
        .await
        .map_err(HostCommandError::from)?;

    let (exe_path, auth_methods) = match status {
        ProviderStatus::Available {
            executable_path,
            auth_methods,
            ..
        } => (executable_path, auth_methods.unwrap_or_default()),
        ProviderStatus::Unavailable { reason, .. } => {
            return Err(HostCommandError::host_with_message(
                CommandFailureCode::ProviderAuthFailed,
                stage::PROVIDER,
                "ACP CLI 当前不可用",
                reason,
            ));
        }
    };

    let matched = auth_methods
        .iter()
        .find(|m| m.id == trimmed_method && m.kind == AcpAuthMethodKind::Terminal)
        .ok_or_else(|| {
            HostCommandError::host_with_message(
                CommandFailureCode::AcpAuthMethodUnsupported,
                stage::PROVIDER,
                "找不到对应的 ACP 终端认证方式",
                format!("实例 {trimmed_id} 未声明终端认证方式：{trimmed_method}"),
            )
        })?;

    let fallback_exe = exe_path
        .as_ref()
        .map(|p| p.to_string_lossy().to_string())
        .or_else(|| instance.config.binary_or_command_path().map(str::to_string))
        .unwrap_or_else(|| trimmed_id.to_string());

    let command = matched
        .terminal_command
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or(fallback_exe);

    let args = matched.terminal_args.clone().unwrap_or_default();
    if !validate_terminal_auth_argv(&command, &args, cfg!(windows)) {
        return Err(HostCommandError::host_with_message(
            CommandFailureCode::AcpAuthMethodUnsupported,
            stage::PROVIDER,
            "ACP 终端认证命令包含非法字符",
            format!(
                "实例 {trimmed_id} 的终端认证方式 {trimmed_method} 包含非法控制字符或危险 Shell 元字符"
            ),
        ));
    }
    let display_command = format_terminal_auth_display(&command, &args);

    Ok(AcpTerminalAuthCommand {
        instance_id: trimmed_id.to_string(),
        method_id: trimmed_method.to_string(),
        command,
        args,
        display_command,
    })
}
