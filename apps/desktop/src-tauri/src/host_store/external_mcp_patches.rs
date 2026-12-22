//! Secret-safe patch and clone helpers reconciling write-time external MCP transport inputs
//! against `InstanceSecretStore` while enforcing strict 1:1 `sec_*` ownership.

use std::collections::{BTreeMap, HashMap};

use pamu_agent_runtime::CommandFailureCode;
use pamu_provider_api::{
    ExternalMcpAuthConfig, ExternalMcpAuthPatch, ExternalMcpHeaderEntry, ExternalMcpHeaderPatch,
    ExternalMcpRemoteTransportConfig, ExternalMcpServerConfig, ExternalMcpTransportConfig,
    ExternalMcpTransportInput, ProviderEnvVarEntry, ProviderEnvVarPatch, SecretFieldPatch,
    is_valid_env_var_name, is_valid_external_mcp_id, is_valid_header_name,
};
use uuid::Uuid;

use super::{external_mcp::ExternalMcpStoreError, secrets::InstanceSecretStore};

/// Applies a transport create/update patch while maintaining 1:1 `sec_*` ownership and tracking
/// newly written vs obsolete secret refs for atomic commit/rollback.
pub(super) fn apply_transport_patch(
    existing: Option<&ExternalMcpTransportConfig>,
    input: ExternalMcpTransportInput,
    secrets: &InstanceSecretStore,
    newly_written: &mut Vec<String>,
    obsolete: &mut Vec<String>,
) -> Result<ExternalMcpTransportConfig, ExternalMcpStoreError> {
    let prev_env = match existing {
        Some(ExternalMcpTransportConfig::Stdio { env, .. }) => env.as_slice(),
        _ => &[],
    };
    let prev_headers = match existing {
        Some(
            ExternalMcpTransportConfig::StreamableHttp(remote)
            | ExternalMcpTransportConfig::Sse(remote),
        ) => remote.headers.as_slice(),
        _ => &[],
    };
    let prev_bearer_ref = match existing {
        Some(
            ExternalMcpTransportConfig::StreamableHttp(remote)
            | ExternalMcpTransportConfig::Sse(remote),
        ) => match &remote.auth {
            ExternalMcpAuthConfig::Bearer { token_secret_ref } => token_secret_ref.clone(),
            _ => None,
        },
        _ => None,
    };

    match input {
        ExternalMcpTransportInput::Stdio {
            command,
            args,
            cwd,
            env,
        } => {
            for h in prev_headers {
                if let Some(secret_ref) = &h.secret_ref {
                    obsolete.push(secret_ref.clone());
                }
            }
            if let Some(secret_ref) = prev_bearer_ref {
                obsolete.push(secret_ref);
            }
            let next_env = apply_env_patches(prev_env, env, secrets, newly_written, obsolete)?;
            Ok(ExternalMcpTransportConfig::Stdio {
                command: command.trim().to_string(),
                args,
                cwd: cwd
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string),
                env: next_env,
            })
        }
        ExternalMcpTransportInput::StreamableHttp(remote) => {
            retire_env_refs(prev_env, obsolete);
            let next_headers = apply_header_patches(
                prev_headers,
                remote.headers,
                secrets,
                newly_written,
                obsolete,
            )?;
            let next_auth = apply_auth_patch(
                prev_bearer_ref,
                remote.auth,
                secrets,
                newly_written,
                obsolete,
            )?;
            Ok(ExternalMcpTransportConfig::StreamableHttp(
                ExternalMcpRemoteTransportConfig {
                    url: remote.url.trim().to_string(),
                    headers: next_headers,
                    auth: next_auth,
                },
            ))
        }
        ExternalMcpTransportInput::Sse(remote) => {
            retire_env_refs(prev_env, obsolete);
            let next_headers = apply_header_patches(
                prev_headers,
                remote.headers,
                secrets,
                newly_written,
                obsolete,
            )?;
            let next_auth = apply_auth_patch(
                prev_bearer_ref,
                remote.auth,
                secrets,
                newly_written,
                obsolete,
            )?;
            Ok(ExternalMcpTransportConfig::Sse(
                ExternalMcpRemoteTransportConfig {
                    url: remote.url.trim().to_string(),
                    headers: next_headers,
                    auth: next_auth,
                },
            ))
        }
    }
}

/// Duplicates every `sec_*` secret owned by `transport` into fresh unique `sec_*` handles.
pub(super) fn clone_transport_secrets(
    transport: &ExternalMcpTransportConfig,
    secrets: &InstanceSecretStore,
    newly_written: &mut Vec<String>,
) -> Result<ExternalMcpTransportConfig, ExternalMcpStoreError> {
    match transport {
        ExternalMcpTransportConfig::Stdio {
            command,
            args,
            cwd,
            env,
        } => {
            let mut next_env = Vec::with_capacity(env.len());
            for entry in env {
                let fresh_ref =
                    clone_secret_ref(entry.secret_ref.as_deref(), secrets, newly_written)?;
                next_env.push(ProviderEnvVarEntry {
                    name: entry.name.clone(),
                    sensitive: entry.sensitive,
                    value: entry.value.clone(),
                    secret_ref: fresh_ref,
                });
            }
            Ok(ExternalMcpTransportConfig::Stdio {
                command: command.clone(),
                args: args.clone(),
                cwd: cwd.clone(),
                env: next_env,
            })
        }
        ExternalMcpTransportConfig::StreamableHttp(remote) => {
            let next_headers = clone_headers(&remote.headers, secrets, newly_written)?;
            let next_auth = clone_auth(&remote.auth, secrets, newly_written)?;
            Ok(ExternalMcpTransportConfig::StreamableHttp(
                ExternalMcpRemoteTransportConfig {
                    url: remote.url.clone(),
                    headers: next_headers,
                    auth: next_auth,
                },
            ))
        }
        ExternalMcpTransportConfig::Sse(remote) => {
            let next_headers = clone_headers(&remote.headers, secrets, newly_written)?;
            let next_auth = clone_auth(&remote.auth, secrets, newly_written)?;
            Ok(ExternalMcpTransportConfig::Sse(
                ExternalMcpRemoteTransportConfig {
                    url: remote.url.clone(),
                    headers: next_headers,
                    auth: next_auth,
                },
            ))
        }
    }
}

/// Validates an explicit server ID or generates a unique slug from `name`.
pub(super) fn resolve_new_server_id(
    explicit: Option<&str>,
    name: &str,
    existing: &BTreeMap<String, ExternalMcpServerConfig>,
) -> Result<String, ExternalMcpStoreError> {
    match explicit.map(str::trim).filter(|s| !s.is_empty()) {
        Some(id) => {
            if !is_valid_external_mcp_id(id) {
                return Err(ExternalMcpStoreError::new(
                    CommandFailureCode::ExternalMcpInvalidConfig,
                    "外部 MCP 服务 ID 格式无效",
                ));
            }
            if existing.contains_key(id) {
                return Err(ExternalMcpStoreError::new(
                    CommandFailureCode::ExternalMcpInvalidConfig,
                    format!("外部 MCP 服务 ID 已存在：{id}"),
                ));
            }
            Ok(id.to_string())
        }
        None => Ok(generate_server_id(name, existing)),
    }
}

/// Generates a unique valid lowercase slug ID for a newly created or cloned external MCP server.
pub(super) fn generate_server_id(
    name: &str,
    existing: &BTreeMap<String, ExternalMcpServerConfig>,
) -> String {
    let mut base: String = name
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() {
                c.to_ascii_lowercase()
            } else {
                '-'
            }
        })
        .collect();
    base = base.trim_matches('-').chars().take(32).collect();
    if base.is_empty() || !base.as_bytes()[0].is_ascii_alphanumeric() {
        base = "mcp".to_string();
    }
    if !existing.contains_key(&base) && is_valid_external_mcp_id(&base) {
        return base;
    }
    for _ in 0..16 {
        let suffix = &Uuid::new_v4().simple().to_string()[..8];
        let candidate = format!("{base}-{suffix}");
        if !existing.contains_key(&candidate) && is_valid_external_mcp_id(&candidate) {
            return candidate;
        }
    }
    format!("mcp-{}", Uuid::new_v4().simple())
}

/// Marks all sensitive env var secret refs from a retired stdio transport as obsolete.
fn retire_env_refs(prev_env: &[ProviderEnvVarEntry], obsolete: &mut Vec<String>) {
    for entry in prev_env {
        if let Some(secret_ref) = &entry.secret_ref {
            obsolete.push(secret_ref.clone());
        }
    }
}

/// Reconciles 3-state env var patches against `InstanceSecretStore`.
fn apply_env_patches(
    existing: &[ProviderEnvVarEntry],
    patches: Vec<ProviderEnvVarPatch>,
    secrets: &InstanceSecretStore,
    newly_written: &mut Vec<String>,
    obsolete: &mut Vec<String>,
) -> Result<Vec<ProviderEnvVarEntry>, ExternalMcpStoreError> {
    let mut existing_refs: HashMap<String, String> = existing
        .iter()
        .filter_map(|e| Some((e.name.to_ascii_uppercase(), e.secret_ref.clone()?)))
        .collect();
    let mut out = Vec::with_capacity(patches.len());
    for patch in patches {
        let name = patch.name.trim().to_string();
        if !is_valid_env_var_name(&name) {
            return Err(ExternalMcpStoreError::new(
                CommandFailureCode::ExternalMcpInvalidConfig,
                format!("环境变量名无效：{name}"),
            ));
        }
        let prev_ref = existing_refs.remove(&name.to_ascii_uppercase());
        if patch.sensitive {
            let mut slot = prev_ref;
            let secret_patch = match patch.secret {
                Some(explicit) => explicit,
                None => match patch.value {
                    Some(raw) if !raw.is_empty() => SecretFieldPatch::Set { value: raw },
                    _ => SecretFieldPatch::Keep,
                },
            };
            apply_secret_slot(&mut slot, secret_patch, secrets, newly_written, obsolete)?;
            out.push(ProviderEnvVarEntry {
                name,
                sensitive: true,
                value: None,
                secret_ref: slot,
            });
        } else {
            if let Some(old_ref) = prev_ref {
                obsolete.push(old_ref);
            }
            out.push(ProviderEnvVarEntry {
                name,
                sensitive: false,
                value: Some(patch.value.unwrap_or_default()),
                secret_ref: None,
            });
        }
    }
    obsolete.extend(existing_refs.into_values());
    Ok(out)
}

/// Reconciles 3-state HTTP header patches against `InstanceSecretStore`.
fn apply_header_patches(
    existing: &[ExternalMcpHeaderEntry],
    patches: Vec<ExternalMcpHeaderPatch>,
    secrets: &InstanceSecretStore,
    newly_written: &mut Vec<String>,
    obsolete: &mut Vec<String>,
) -> Result<Vec<ExternalMcpHeaderEntry>, ExternalMcpStoreError> {
    let mut existing_refs: HashMap<String, String> = existing
        .iter()
        .filter_map(|h| Some((h.name.to_ascii_lowercase(), h.secret_ref.clone()?)))
        .collect();
    let mut out = Vec::with_capacity(patches.len());
    for patch in patches {
        let name = patch.name.trim().to_string();
        if !is_valid_header_name(&name) {
            return Err(ExternalMcpStoreError::new(
                CommandFailureCode::ExternalMcpInvalidConfig,
                format!("HTTP 请求头名称无效：{name}"),
            ));
        }
        let prev_ref = existing_refs.remove(&name.to_ascii_lowercase());
        if patch.sensitive {
            let mut slot = prev_ref;
            let secret_patch = match patch.secret {
                Some(explicit) => explicit,
                None => match patch.value {
                    Some(raw) if !raw.is_empty() => SecretFieldPatch::Set { value: raw },
                    _ => SecretFieldPatch::Keep,
                },
            };
            apply_secret_slot(&mut slot, secret_patch, secrets, newly_written, obsolete)?;
            out.push(ExternalMcpHeaderEntry {
                name,
                sensitive: true,
                value: None,
                secret_ref: slot,
            });
        } else {
            if let Some(old_ref) = prev_ref {
                obsolete.push(old_ref);
            }
            out.push(ExternalMcpHeaderEntry {
                name,
                sensitive: false,
                value: Some(patch.value.unwrap_or_default()),
                secret_ref: None,
            });
        }
    }
    obsolete.extend(existing_refs.into_values());
    Ok(out)
}

/// Reconciles remote auth config patches while maintaining 1:1 Bearer token `sec_*` ownership.
fn apply_auth_patch(
    prev_bearer_ref: Option<String>,
    patch: ExternalMcpAuthPatch,
    secrets: &InstanceSecretStore,
    newly_written: &mut Vec<String>,
    obsolete: &mut Vec<String>,
) -> Result<ExternalMcpAuthConfig, ExternalMcpStoreError> {
    match patch {
        ExternalMcpAuthPatch::Bearer { token } => {
            let mut slot = prev_bearer_ref;
            apply_secret_slot(&mut slot, token, secrets, newly_written, obsolete)?;
            Ok(ExternalMcpAuthConfig::Bearer {
                token_secret_ref: slot,
            })
        }
        ExternalMcpAuthPatch::None => {
            if let Some(old_ref) = prev_bearer_ref {
                obsolete.push(old_ref);
            }
            Ok(ExternalMcpAuthConfig::None)
        }
        ExternalMcpAuthPatch::CustomHeaders => {
            if let Some(old_ref) = prev_bearer_ref {
                obsolete.push(old_ref);
            }
            Ok(ExternalMcpAuthConfig::CustomHeaders)
        }
        ExternalMcpAuthPatch::OAuth2 { .. } => Err(ExternalMcpStoreError::new(
            CommandFailureCode::ExternalMcpInvalidConfig,
            "当前版本暂不支持外部 MCP OAuth2 认证，请改用 Bearer Token 或自定义请求头",
        )),
    }
}

/// Applies one 3-state `SecretFieldPatch` onto a `sec_*` reference slot.
fn apply_secret_slot(
    slot: &mut Option<String>,
    patch: SecretFieldPatch,
    secrets: &InstanceSecretStore,
    newly_written: &mut Vec<String>,
    obsolete: &mut Vec<String>,
) -> Result<(), ExternalMcpStoreError> {
    match patch {
        SecretFieldPatch::Keep => {}
        SecretFieldPatch::Set { value } => {
            let trimmed = value.trim();
            if trimmed.is_empty() {
                if let Some(old_ref) = slot.take() {
                    obsolete.push(old_ref);
                }
            } else {
                let new_ref = secrets.put_new(trimmed)?;
                newly_written.push(new_ref.clone());
                if let Some(old_ref) = slot.replace(new_ref) {
                    obsolete.push(old_ref);
                }
            }
        }
        SecretFieldPatch::Clear => {
            if let Some(old_ref) = slot.take() {
                obsolete.push(old_ref);
            }
        }
    }
    Ok(())
}

/// Copies a single `sec_*` reference into a brand-new unique `sec_*` file.
fn clone_secret_ref(
    old_ref: Option<&str>,
    secrets: &InstanceSecretStore,
    newly_written: &mut Vec<String>,
) -> Result<Option<String>, ExternalMcpStoreError> {
    let Some(ref_id) = old_ref else {
        return Ok(None);
    };
    let Some(plaintext) = secrets.get(ref_id)? else {
        return Ok(None);
    };
    let fresh = secrets.put_new(&plaintext)?;
    newly_written.push(fresh.clone());
    Ok(Some(fresh))
}

/// Duplicates secret refs on remote headers into fresh unique `sec_*` handles.
fn clone_headers(
    headers: &[ExternalMcpHeaderEntry],
    secrets: &InstanceSecretStore,
    newly_written: &mut Vec<String>,
) -> Result<Vec<ExternalMcpHeaderEntry>, ExternalMcpStoreError> {
    let mut out = Vec::with_capacity(headers.len());
    for entry in headers {
        let fresh_ref = clone_secret_ref(entry.secret_ref.as_deref(), secrets, newly_written)?;
        out.push(ExternalMcpHeaderEntry {
            name: entry.name.clone(),
            sensitive: entry.sensitive,
            value: entry.value.clone(),
            secret_ref: fresh_ref,
        });
    }
    Ok(out)
}

/// Duplicates Bearer token secret ref on remote auth into a fresh unique `sec_*` handle.
fn clone_auth(
    auth: &ExternalMcpAuthConfig,
    secrets: &InstanceSecretStore,
    newly_written: &mut Vec<String>,
) -> Result<ExternalMcpAuthConfig, ExternalMcpStoreError> {
    match auth {
        ExternalMcpAuthConfig::Bearer {
            token_secret_ref: Some(ref_id),
        } => {
            let fresh_ref = clone_secret_ref(Some(ref_id.as_str()), secrets, newly_written)?;
            Ok(ExternalMcpAuthConfig::Bearer {
                token_secret_ref: fresh_ref,
            })
        }
        other => Ok(other.clone()),
    }
}
