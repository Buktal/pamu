//! ACP terminal-authentication command validation, argument escaping, and controlled
//! `AcpTerminalAuthCommand` assembly owned by the marketplace/provider domain layer.

use pamu_agent_runtime::host_contracts::{AcpTerminalAuthCommand, DesktopSettings};
use pamu_provider_api::{AcpAuthMethodKind, ProviderKind, ProviderStatus};

/// Structured domain failure produced while resolving and validating an ACP terminal auth command.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum TerminalAuthPrepError {
    InstanceNotFound(String),
    NotAcpInstance(String),
    CliUnavailable(String),
    MethodNotFound {
        instance_id: String,
        method_id: String,
    },
    InvalidCommandChars {
        instance_id: String,
        method_id: String,
    },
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

/// Validates that `instance_id` exists in `settings` and is a generic ACP instance.
pub(crate) fn require_generic_acp_instance<'a>(
    settings: &'a DesktopSettings,
    instance_id: &str,
) -> Result<&'a pamu_provider_api::ProviderInstanceConfig, TerminalAuthPrepError> {
    let instance = settings
        .provider_instances
        .get(instance_id)
        .ok_or_else(|| TerminalAuthPrepError::InstanceNotFound(instance_id.to_string()))?;
    if instance.provider_kind != ProviderKind::Acp {
        return Err(TerminalAuthPrepError::NotAcpInstance(
            instance_id.to_string(),
        ));
    }
    Ok(instance)
}

/// Resolves and validates one controlled `AcpTerminalAuthCommand` from a live probe status.
pub(crate) fn build_terminal_auth_command(
    instance: &pamu_provider_api::ProviderInstanceConfig,
    instance_id: &str,
    method_id: &str,
    status: ProviderStatus,
) -> Result<AcpTerminalAuthCommand, TerminalAuthPrepError> {
    let (exe_path, auth_methods) = match status {
        ProviderStatus::Available {
            executable_path,
            auth_methods,
            ..
        } => (executable_path, auth_methods.unwrap_or_default()),
        ProviderStatus::Unavailable { reason, .. } => {
            return Err(TerminalAuthPrepError::CliUnavailable(reason));
        }
    };

    let matched = auth_methods
        .iter()
        .find(|m| m.id == method_id && m.kind == AcpAuthMethodKind::Terminal)
        .ok_or_else(|| TerminalAuthPrepError::MethodNotFound {
            instance_id: instance_id.to_string(),
            method_id: method_id.to_string(),
        })?;

    let fallback_exe = exe_path
        .as_ref()
        .map(|p| p.to_string_lossy().to_string())
        .or_else(|| instance.config.binary_or_command_path().map(str::to_string))
        .unwrap_or_else(|| instance_id.to_string());

    let command = matched
        .terminal_command
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or(fallback_exe);

    let args = matched.terminal_args.clone().unwrap_or_default();
    if !validate_terminal_auth_argv(&command, &args, cfg!(windows)) {
        return Err(TerminalAuthPrepError::InvalidCommandChars {
            instance_id: instance_id.to_string(),
            method_id: method_id.to_string(),
        });
    }
    let display_command = format_terminal_auth_display(&command, &args);

    Ok(AcpTerminalAuthCommand {
        instance_id: instance_id.to_string(),
        method_id: method_id.to_string(),
        command,
        args,
        display_command,
    })
}
