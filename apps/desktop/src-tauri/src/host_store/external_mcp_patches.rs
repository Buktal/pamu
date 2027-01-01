//! Secret-safe patch and clone helpers reconciling write-time external MCP transport inputs
//! into a single [`SecretBatchPatch`] while enforcing strict 1:1 `sec_*` ownership.

use std::collections::{BTreeMap, HashSet};

use pamu_agent_runtime::CommandFailureCode;
use pamu_provider_api::{
    ExternalMcpAuthConfig, ExternalMcpAuthPatch, ExternalMcpHeaderEntry,
    ExternalMcpRemoteTransportConfig, ExternalMcpServerConfig, ExternalMcpTransportConfig,
    ExternalMcpTransportInput, ProviderEnvVarEntry, SecretFieldPatch, is_valid_external_mcp_id,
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
    let prev_remote_url = match existing {
        Some(
            ExternalMcpTransportConfig::StreamableHttp(remote)
            | ExternalMcpTransportConfig::Sse(remote),
        ) => Some(remote.url.as_str()),
        _ => None,
    };
    let prev_auth = match existing {
        Some(
            ExternalMcpTransportConfig::StreamableHttp(remote)
            | ExternalMcpTransportConfig::Sse(remote),
        ) => Some(&remote.auth),
        _ => None,
    };

    match input {
        ExternalMcpTransportInput::Stdio { command, args, env } => {
            for h in prev_headers {
                if let Some(secret_ref) = &h.secret_ref {
                    obsolete.push(secret_ref.clone());
                }
            }
            retire_auth_refs(prev_auth, obsolete);
            let next_env = stage_env_patches(prev_env, env, batch, obsolete)?;
            Ok(ExternalMcpTransportConfig::Stdio {
                command: command.trim().to_string(),
                args,
                env: next_env,
            })
        }
        ExternalMcpTransportInput::StreamableHttp(remote) => {
            retire_env_refs(prev_env, obsolete);
            let next_url = remote.url.trim().to_string();
            let url_changed = prev_remote_url.is_some_and(|prev| prev != next_url);
            let next_headers = stage_header_patches(prev_headers, remote.headers, batch, obsolete)?;
            let next_auth = stage_auth_patch(prev_auth, url_changed, remote.auth, batch, obsolete)?;
            Ok(ExternalMcpTransportConfig::StreamableHttp(
                ExternalMcpRemoteTransportConfig {
                    url: next_url,
                    headers: next_headers,
                    auth: next_auth,
                },
            ))
        }
        ExternalMcpTransportInput::Sse(remote) => {
            retire_env_refs(prev_env, obsolete);
            if matches!(remote.auth, ExternalMcpAuthPatch::OAuth { .. }) {
                return Err(ExternalMcpStoreError::new(
                    CommandFailureCode::ExternalMcpInvalidConfig,
                    "OAuth 2.1 认证仅支持 Streamable HTTP 远程 MCP 服务",
                ));
            }
            let next_url = remote.url.trim().to_string();
            let url_changed = prev_remote_url.is_some_and(|prev| prev != next_url);
            let next_headers = stage_header_patches(prev_headers, remote.headers, batch, obsolete)?;
            let next_auth = stage_auth_patch(prev_auth, url_changed, remote.auth, batch, obsolete)?;
            Ok(ExternalMcpTransportConfig::Sse(
                ExternalMcpRemoteTransportConfig {
                    url: next_url,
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
        ExternalMcpTransportConfig::Stdio { command, args, env } => {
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
            match &mut remote.auth {
                ExternalMcpAuthConfig::Bearer { token_secret_ref }
                    if token_secret_ref
                        .as_deref()
                        .is_some_and(|r| missing_dests.contains(r)) =>
                {
                    *token_secret_ref = None;
                }
                ExternalMcpAuthConfig::OAuth {
                    client_secret_ref,
                    credentials_secret_ref,
                    ..
                } => {
                    if client_secret_ref
                        .as_deref()
                        .is_some_and(|r| missing_dests.contains(r))
                    {
                        *client_secret_ref = None;
                    }
                    if credentials_secret_ref
                        .as_deref()
                        .is_some_and(|r| missing_dests.contains(r))
                    {
                        *credentials_secret_ref = None;
                    }
                }
                _ => {}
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

/// Marks every secret reference owned by `prev_auth` as obsolete for post-commit deletion.
fn retire_auth_refs(prev_auth: Option<&ExternalMcpAuthConfig>, obsolete: &mut Vec<String>) {
    match prev_auth {
        Some(ExternalMcpAuthConfig::Bearer {
            token_secret_ref: Some(old_ref),
        }) => obsolete.push(old_ref.clone()),
        Some(ExternalMcpAuthConfig::OAuth {
            client_secret_ref,
            credentials_secret_ref,
            ..
        }) => {
            if let Some(old_ref) = client_secret_ref {
                obsolete.push(old_ref.clone());
            }
            if let Some(old_ref) = credentials_secret_ref {
                obsolete.push(old_ref.clone());
            }
        }
        _ => {}
    }
}

/// Stages remote auth config patches into `batch` while maintaining strict 1:1 secret ownership
/// and clearing persisted OAuth tokens whenever the endpoint URL or auth mode changes.
fn stage_auth_patch(
    prev_auth: Option<&ExternalMcpAuthConfig>,
    url_changed: bool,
    patch: ExternalMcpAuthPatch,
    batch: &mut SecretBatchPatch,
    obsolete: &mut Vec<String>,
) -> Result<ExternalMcpAuthConfig, ExternalMcpStoreError> {
    match patch {
        ExternalMcpAuthPatch::Bearer { token } => {
            let mut slot = match prev_auth {
                Some(ExternalMcpAuthConfig::Bearer { token_secret_ref }) => {
                    token_secret_ref.clone()
                }
                other => {
                    retire_auth_refs(other, obsolete);
                    None
                }
            };
            stage_secret_slot(&mut slot, token, batch, obsolete)?;
            Ok(ExternalMcpAuthConfig::Bearer {
                token_secret_ref: slot,
            })
        }
        ExternalMcpAuthPatch::OAuth {
            client_id,
            client_secret,
            scopes,
        } => {
            let (mut secret_slot, prev_creds_ref, prev_client_id, prev_scopes) = match prev_auth {
                Some(ExternalMcpAuthConfig::OAuth {
                    client_id,
                    client_secret_ref,
                    scopes,
                    credentials_secret_ref,
                }) => (
                    client_secret_ref.clone(),
                    credentials_secret_ref.clone(),
                    client_id.clone(),
                    scopes.clone(),
                ),
                other => {
                    retire_auth_refs(other, obsolete);
                    (None, None, None, Vec::new())
                }
            };
            let client_secret_changed = !matches!(client_secret, SecretFieldPatch::Keep);
            stage_secret_slot(&mut secret_slot, client_secret, batch, obsolete)?;
            let normalized_client_id = client_id
                .map(|raw| raw.trim().to_string())
                .filter(|s| !s.is_empty());
            let normalized_scopes: Vec<String> = scopes
                .into_iter()
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .collect();
            let grant_invalidated = url_changed
                || client_secret_changed
                || normalized_client_id != prev_client_id
                || normalized_scopes != prev_scopes;
            let credentials_secret_ref = if grant_invalidated {
                if let Some(old_creds) = prev_creds_ref {
                    obsolete.push(old_creds);
                }
                None
            } else {
                prev_creds_ref
            };
            Ok(ExternalMcpAuthConfig::OAuth {
                client_id: normalized_client_id,
                client_secret_ref: secret_slot,
                scopes: normalized_scopes,
                credentials_secret_ref,
            })
        }
        ExternalMcpAuthPatch::None => {
            retire_auth_refs(prev_auth, obsolete);
            Ok(ExternalMcpAuthConfig::None)
        }
        ExternalMcpAuthPatch::CustomHeaders => {
            retire_auth_refs(prev_auth, obsolete);
            Ok(ExternalMcpAuthConfig::CustomHeaders)
        }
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

/// Stages an in-vault copy for Bearer or OAuth client secrets inside `batch`.
/// Cloned OAuth servers start signed out (`credentials_secret_ref: None`) so grants are not duplicated.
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
        ExternalMcpAuthConfig::OAuth {
            client_id,
            client_secret_ref,
            scopes,
            ..
        } => {
            let fresh_client_secret = stage_clone_ref(client_secret_ref.as_deref(), batch)?;
            Ok(ExternalMcpAuthConfig::OAuth {
                client_id: client_id.clone(),
                client_secret_ref: fresh_client_secret,
                scopes: scopes.clone(),
                credentials_secret_ref: None,
            })
        }
        other => Ok(other.clone()),
    }
}
