//! MainWindow-guarded `shell_marketplace_*` and `shell_acp_*` Tauri IPC commands for the Agent
//! Marketplace, official-channel CLI command guidance, and ACP standard authentication (ADR 0001).

use std::path::PathBuf;

use pamu_agent_runtime::{
    CommandFailureCode,
    diagnostics::stage,
    host_contracts::{
        AcpAuthenticateResult, AcpTerminalAuthCommand, CliCommandGuidance, CliGuidanceAction,
        DesktopSettings, MarketplaceAgentEntry, MarketplaceCatalogSnapshot,
    },
};
use pamu_provider_api::{AcpAuthMethodKind, ProviderKind, ProviderStatus};
use tauri::{AppHandle, Manager, State};

use crate::{
    commands::{HostCommandError, HostResult, MainWindow},
    host::DesktopHost,
};

/// Resolves the desktop host data directory and current settings snapshot in one shared helper.
fn resolve_host_context(
    app: &AppHandle,
    host: &DesktopHost,
) -> HostResult<(PathBuf, DesktopSettings)> {
    let data_dir = app.path().app_data_dir().map_err(|err| {
        HostCommandError::host_with_message(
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

/// Rejects control chars on all platforms and shell-expansion or quote-breakout chars on Windows
/// before `display_command` is typed into an interactive terminal PTY.
pub(crate) fn validate_terminal_auth_argv(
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
            HostCommandError::host_with_message(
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
            HostCommandError::host_with_message(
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
        return Err(HostCommandError::host_with_message(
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
    let instance = settings.provider_instances.get(trimmed_id).ok_or_else(|| {
        HostCommandError::host_with_message(
            CommandFailureCode::ProviderInstanceNotFound,
            stage::PROVIDER,
            "Target ACP instance not found",
            format!("Provider instance not found: {trimmed_id}"),
        )
    })?;
    if instance.provider_kind != ProviderKind::Acp {
        return Err(HostCommandError::host_with_message(
            CommandFailureCode::AcpAuthMethodUnsupported,
            stage::PROVIDER,
            "Terminal authentication is only supported for generic ACP instances",
            format!("Instance {trimmed_id} is not a generic ACP instance"),
        ));
    }

    let services = host.require_services()?;
    let status = services
        .runtime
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
                "ACP CLI is currently unavailable",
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
                "ACP terminal authentication method not found",
                format!(
                    "Instance {trimmed_id} does not declare terminal auth method: {trimmed_method}"
                ),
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
            "ACP terminal authentication command contains invalid characters",
            format!(
                "Terminal auth method {trimmed_method} on instance {trimmed_id} contains invalid control or shell metacharacters"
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
