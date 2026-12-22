//! Secret-safe patch and clone helpers reconciling write-time external MCP transport inputs
//! into a single [`SecretBatchPatch`] while enforcing strict 1:1 `sec_*` ownership.

use std::collections::{BTreeMap, HashSet};

use pamu_agent_runtime::CommandFailureCode;
use pamu_provider_api::{
    ExternalMcpAuthConfig, ExternalMcpAuthPatch, ExternalMcpHeaderEntry,
    ExternalMcpRemoteTransportConfig, ExternalMcpServerConfig, ExternalMcpTransportConfig,
    ExternalMcpTransportInput, ProviderEnvVarEntry, is_valid_external_mcp_id,
};
use uuid::Uuid;

use super::{
    external_mcp::ExternalMcpStoreError,
    secret_patches::{stage_env_patches, stage_header_patches, stage_secret_slot},
    secrets::SecretBatchPatch,
};

/// Stages a transport create/update patch into `batch` while maintaining 1:1 `sec_*` ownership
/// and collecting obsolete refs for post-commit cleanup.
pub(super) fn stage_transport_patch(
    existing: Option<&ExternalMcpTransportConfig>,
    input: ExternalMcpTransportInput,
    batch: &mut SecretBatchPatch,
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
            let next_env = stage_env_patches(prev_env, env, batch, obsolete)?;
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
            let next_headers = stage_header_patches(prev_headers, remote.headers, batch, obsolete)?;
            let next_auth = stage_auth_patch(prev_bearer_ref, remote.auth, batch, obsolete)?;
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
            let next_headers = stage_header_patches(prev_headers, remote.headers, batch, obsolete)?;
            let next_auth = stage_auth_patch(prev_bearer_ref, remote.auth, batch, obsolete)?;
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

/// Stages in-vault copies for every `sec_*` secret owned by `transport` into `batch`.
pub(super) fn stage_clone_transport_secrets(
    transport: &ExternalMcpTransportConfig,
    batch: &mut SecretBatchPatch,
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
                let fresh_ref = stage_clone_ref(entry.secret_ref.as_deref(), batch)?;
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
            let next_headers = stage_clone_headers(&remote.headers, batch)?;
            let next_auth = stage_clone_auth(&remote.auth, batch)?;
            Ok(ExternalMcpTransportConfig::StreamableHttp(
                ExternalMcpRemoteTransportConfig {
                    url: remote.url.clone(),
                    headers: next_headers,
                    auth: next_auth,
                },
            ))
        }
        ExternalMcpTransportConfig::Sse(remote) => {
            let next_headers = stage_clone_headers(&remote.headers, batch)?;
            let next_auth = stage_clone_auth(&remote.auth, batch)?;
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

/// Clears any staged clone destination `sec_*` ref whose source entry was absent from the vault.
pub(super) fn prune_missing_cloned_refs(
    transport: &mut ExternalMcpTransportConfig,
    missing_dests: &HashSet<String>,
) {
    if missing_dests.is_empty() {
        return;
    }
    match transport {
        ExternalMcpTransportConfig::Stdio { env, .. } => {
            for entry in env {
                if entry
                    .secret_ref
                    .as_deref()
                    .is_some_and(|r| missing_dests.contains(r))
                {
                    entry.secret_ref = None;
                }
            }
        }
        ExternalMcpTransportConfig::StreamableHttp(remote)
        | ExternalMcpTransportConfig::Sse(remote) => {
            for entry in &mut remote.headers {
                if entry
                    .secret_ref
                    .as_deref()
                    .is_some_and(|r| missing_dests.contains(r))
                {
                    entry.secret_ref = None;
                }
            }
            if let ExternalMcpAuthConfig::Bearer { token_secret_ref } = &mut remote.auth
                && token_secret_ref
                    .as_deref()
                    .is_some_and(|r| missing_dests.contains(r))
            {
                *token_secret_ref = None;
            }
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

/// Stages remote auth config patches into `batch` while maintaining 1:1 Bearer token ownership.
fn stage_auth_patch(
    prev_bearer_ref: Option<String>,
    patch: ExternalMcpAuthPatch,
    batch: &mut SecretBatchPatch,
    obsolete: &mut Vec<String>,
) -> Result<ExternalMcpAuthConfig, ExternalMcpStoreError> {
    match patch {
        ExternalMcpAuthPatch::Bearer { token } => {
            let mut slot = prev_bearer_ref;
            stage_secret_slot(&mut slot, token, batch, obsolete)?;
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

/// Stages an in-vault copy of a single `sec_*` reference inside `batch`.
fn stage_clone_ref(
    old_ref: Option<&str>,
    batch: &mut SecretBatchPatch,
) -> Result<Option<String>, ExternalMcpStoreError> {
    let Some(ref_id) = old_ref else {
        return Ok(None);
    };
    Ok(Some(batch.stage_clone(ref_id)?))
}

/// Stages in-vault copies for remote header `sec_*` references inside `batch`.
fn stage_clone_headers(
    headers: &[ExternalMcpHeaderEntry],
    batch: &mut SecretBatchPatch,
) -> Result<Vec<ExternalMcpHeaderEntry>, ExternalMcpStoreError> {
    let mut out = Vec::with_capacity(headers.len());
    for entry in headers {
        let fresh_ref = stage_clone_ref(entry.secret_ref.as_deref(), batch)?;
        out.push(ExternalMcpHeaderEntry {
            name: entry.name.clone(),
            sensitive: entry.sensitive,
            value: entry.value.clone(),
            secret_ref: fresh_ref,
        });
    }
    Ok(out)
}

/// Stages an in-vault copy for a remote Bearer token `sec_*` reference inside `batch`.
fn stage_clone_auth(
    auth: &ExternalMcpAuthConfig,
    batch: &mut SecretBatchPatch,
) -> Result<ExternalMcpAuthConfig, ExternalMcpStoreError> {
    match auth {
        ExternalMcpAuthConfig::Bearer {
            token_secret_ref: Some(ref_id),
        } => {
            let fresh_ref = stage_clone_ref(Some(ref_id.as_str()), batch)?;
            Ok(ExternalMcpAuthConfig::Bearer {
                token_secret_ref: fresh_ref,
            })
        }
        other => Ok(other.clone()),
    }
}
