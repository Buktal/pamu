//! Standard ACP v1 authentication method classification, decoupled auth status derivation,
//! and short-lived `authenticate(methodId)` RPC execution.

use std::{path::Path, time::Duration};

use agent_client_protocol::v1::schema::{AuthMethod, AuthMethodId, AuthenticateRequest};

use pamu_provider_api::{AcpAuthMethodInfo, AcpAuthMethodKind, ProviderAuthStatus, ProviderError};

use crate::ephemeral::{AcpEphemeralClient, AcpEphemeralError};

use super::{ResolvedAcpCommand, build_initialize_request};

/// Translates ACP v1 `InitializeResponse::auth_methods` into Pamu's three standard categories
/// (`agent`, `terminal`, `env_var`) without vendor-specific hardcoding.
pub fn extract_acp_auth_methods(
    methods: &[AuthMethod],
    executable: &Path,
) -> Vec<AcpAuthMethodInfo> {
    let exe_display = executable
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("agent");

    methods
        .iter()
        .map(|method| match method {
            AuthMethod::Terminal(t) => {
                let command_hint = if t.args.is_empty() {
                    Some(exe_display.to_string())
                } else {
                    Some(format!("{exe_display} {}", t.args.join(" ")))
                };
                AcpAuthMethodInfo {
                    id: t.id.to_string(),
                    name: t.name.clone(),
                    description: t.description.clone(),
                    kind: AcpAuthMethodKind::Terminal,
                    env_var_name: None,
                    command_hint,
                    terminal_command: Some(executable.to_string_lossy().into_owned()),
                    terminal_args: Some(t.args.clone()),
                }
            }
            AuthMethod::Agent(a) => classify_agent_auth_method(a, executable, exe_display),
            _ => AcpAuthMethodInfo {
                id: method.id().to_string(),
                name: method.name().to_string(),
                description: method.description().map(str::to_string),
                kind: AcpAuthMethodKind::Agent,
                env_var_name: None,
                command_hint: None,
                terminal_command: None,
                terminal_args: None,
            },
        })
        .collect()
}

/// Classifies an `AuthMethodAgent` entry into `env_var`, `terminal` (legacy `_meta.terminal-auth`), or `agent`.
fn classify_agent_auth_method(
    method: &agent_client_protocol::v1::schema::AuthMethodAgent,
    executable: &Path,
    exe_display: &str,
) -> AcpAuthMethodInfo {
    if let Some(meta) = method.meta.as_ref() {
        if let Some(term) = meta
            .get("terminal-auth")
            .and_then(serde_json::Value::as_object)
        {
            let explicit_cmd = term
                .get("command")
                .and_then(serde_json::Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty());
            let display_cmd = explicit_cmd.unwrap_or(exe_display);
            let resolved_cmd = explicit_cmd
                .map(str::to_string)
                .unwrap_or_else(|| executable.to_string_lossy().into_owned());
            let args: Vec<String> = term
                .get("args")
                .and_then(serde_json::Value::as_array)
                .map(|items| {
                    items
                        .iter()
                        .filter_map(serde_json::Value::as_str)
                        .map(str::to_string)
                        .collect()
                })
                .unwrap_or_default();
            let hint = if args.is_empty() {
                display_cmd.to_string()
            } else {
                format!("{display_cmd} {}", args.join(" "))
            };
            return AcpAuthMethodInfo {
                id: method.id.to_string(),
                name: method.name.clone(),
                description: method.description.clone(),
                kind: AcpAuthMethodKind::Terminal,
                env_var_name: None,
                command_hint: Some(hint),
                terminal_command: Some(resolved_cmd),
                terminal_args: Some(args),
            };
        }

        let env_var = meta
            .get("envVar")
            .or_else(|| meta.get("envVarName"))
            .or_else(|| meta.get("varName"))
            .or_else(|| meta.get("env_var"))
            .and_then(serde_json::Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        let is_env_type = meta
            .get("type")
            .and_then(serde_json::Value::as_str)
            .is_some_and(|t| t.eq_ignore_ascii_case("env_var"));
        if is_env_type || env_var.is_some() {
            return AcpAuthMethodInfo {
                id: method.id.to_string(),
                name: method.name.clone(),
                description: method.description.clone(),
                kind: AcpAuthMethodKind::EnvVar,
                env_var_name: env_var,
                command_hint: None,
                terminal_command: None,
                terminal_args: None,
            };
        }
    }

    AcpAuthMethodInfo {
        id: method.id.to_string(),
        name: method.name.clone(),
        description: method.description.clone(),
        kind: AcpAuthMethodKind::Agent,
        env_var_name: None,
        command_hint: None,
        terminal_command: None,
        terminal_args: None,
    }
}

/// Derives decoupled `ProviderAuthStatus` from advertised `auth_methods` and configured/ambient env vars.
pub fn derive_acp_auth_status(
    auth_methods: &[AcpAuthMethodInfo],
    env_set: &[(String, String)],
) -> ProviderAuthStatus {
    if auth_methods.is_empty() {
        return ProviderAuthStatus::NotRequired { label: None };
    }
    let mut has_interactive_login = false;
    for method in auth_methods {
        match method.kind {
            AcpAuthMethodKind::EnvVar => {
                if let Some(ref var_name) = method.env_var_name {
                    let in_instance = env_set
                        .iter()
                        .any(|(k, v)| k == var_name && !v.trim().is_empty());
                    let in_ambient = std::env::var_os(var_name)
                        .is_some_and(|v| !v.to_string_lossy().trim().is_empty());
                    if in_instance || in_ambient {
                        return ProviderAuthStatus::Authenticated {
                            label: Some(method.name.clone()),
                            account: None,
                        };
                    }
                }
            }
            AcpAuthMethodKind::Terminal | AcpAuthMethodKind::Agent => {
                has_interactive_login = true;
            }
        }
    }
    if has_interactive_login {
        ProviderAuthStatus::Unknown {
            detail: Some("CLI is ready; confirm sign-in or configure credentials".into()),
        }
    } else {
        ProviderAuthStatus::Unauthenticated {
            detail: Some(
                "CLI is ready; configure the required environment variable credentials".into(),
            ),
        }
    }
}

/// Executes standard ACP `authenticate(methodId)` over a short-lived protocol connection.
pub(crate) async fn authenticate_via_acp(
    resolved: &ResolvedAcpCommand,
    method_id: &str,
    handshake_budget: Duration,
    secret_values: &[String],
) -> Result<ProviderAuthStatus, ProviderError> {
    let trimmed = method_id.trim();
    if trimmed.is_empty() {
        return Err(ProviderError::UnsupportedAuthMethod(
            "Authentication method ID cannot be empty".into(),
        ));
    }
    let target_method = trimmed.to_string();
    let client = AcpEphemeralClient::new(resolved, None, handshake_budget, secret_values);

    client
        .run(
            "ACP authentication failed",
            "ACP authentication timed out",
            async |cx| {
                let init = cx
                    .send_request(build_initialize_request())
                    .block_task()
                    .await?;
                if init.auth_methods.iter().any(
                    |m| matches!(m, AuthMethod::Terminal(t) if t.id.to_string() == target_method),
                ) {
                    return Err(agent_client_protocol::Error::invalid_params());
                }
                cx.send_request(AuthenticateRequest::new(AuthMethodId::new(
                    target_method.clone(),
                )))
                .block_task()
                .await?;
                Ok(())
            },
        )
        .await
        .map_err(|err| match err {
            AcpEphemeralError::Spawn(msg) => ProviderError::ConnectionFailed(msg),
            AcpEphemeralError::Protocol(msg) | AcpEphemeralError::TimedOut(msg) => {
                ProviderError::AuthFailed(msg)
            }
        })?;

    Ok(ProviderAuthStatus::Authenticated {
        label: Some(trimmed.to_string()),
        account: None,
    })
}
