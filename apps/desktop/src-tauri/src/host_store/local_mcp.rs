//! Atomic two-store mutations for `DesktopSettings.local_mcp` and its encrypted HTTP Bearer token
//! (`http_auth_token_secret_ref` stored in `InstanceSecretStore` / `secrets.enc`).

use pamu_agent_runtime::{
    CommandFailureCode,
    host_contracts::{LocalMcpSettings, LocalMcpSettingsPatch},
};
use zeroize::Zeroizing;

use crate::mcp_host::auth_policy::generate_high_entropy_token;

use super::{
    secrets::{InstanceSecretStore, SecretBatchPatch, SecretStoreError},
    settings::{DesktopSettings, SettingsError, SettingsStore},
    transaction::execute_two_store_mutation,
};

/// Controlled domain error returned when patching local MCP settings or rotating its Bearer token.
#[derive(Debug, PartialEq, Eq)]
pub struct LocalMcpStoreError {
    pub code: CommandFailureCode,
    pub message: String,
}

impl LocalMcpStoreError {
    /// Creates a validation/domain error carrying a stable `CommandFailureCode`.
    fn invalid(message: impl Into<String>) -> Self {
        Self {
            code: CommandFailureCode::InvalidSettings,
            message: message.into(),
        }
    }
}

impl From<SettingsError> for LocalMcpStoreError {
    /// Maps persisted settings errors to their stable failure code and controlled summary.
    fn from(error: SettingsError) -> Self {
        Self {
            code: error.code(),
            message: error.summary().to_string(),
        }
    }
}

impl From<SecretStoreError> for LocalMcpStoreError {
    /// Maps secret vault errors to their stable failure code and controlled summary.
    fn from(error: SecretStoreError) -> Self {
        Self {
            code: error.code(),
            message: error.summary().to_string(),
        }
    }
}

/// Masks a Bearer token for read-only UI display without leaking its full entropy.
pub fn mask_http_auth_token(token: &str) -> String {
    let chars: Vec<char> = token.chars().collect();
    if chars.len() <= 8 {
        return "••••••••".to_string();
    }
    let prefix: String = if token.starts_with("pamu_mcp_") && chars.len() > 13 {
        "pamu_mcp_".to_string()
    } else {
        chars[..4].iter().collect()
    };
    let suffix: String = chars[chars.len() - 4..].iter().collect();
    format!("{prefix}••••••{suffix}")
}

/// Applies a partial `LocalMcpSettingsPatch` atomically across `settings.json` and `secrets.enc`.
/// Automatically mints a fresh high-entropy Bearer token when HTTP access is enabled without one.
pub fn apply_local_mcp_settings_patch(
    settings: &SettingsStore,
    secrets: &InstanceSecretStore,
    patch: LocalMcpSettingsPatch,
) -> Result<DesktopSettings, LocalMcpStoreError> {
    let (saved, ()) = execute_two_store_mutation(
        settings,
        secrets,
        |current| {
            let mut next_local = merge_local_mcp_patch(current.local_mcp.clone(), &patch);
            if let Some(instance_id) = next_local.default_provider_instance_id.as_deref()
                && !current.provider_instances.contains_key(instance_id)
            {
                return Err(LocalMcpStoreError {
                    code: CommandFailureCode::ProviderInstanceNotFound,
                    message: format!("Provider instance not found: {instance_id}"),
                });
            }
            let mut batch = SecretBatchPatch::default();
            if next_local.http_enabled && next_local.http_auth_token_secret_ref.is_none() {
                let token = generate_high_entropy_token();
                let secret_ref = batch.stage_put(&token)?;
                next_local.http_auth_token_secret_ref = Some(secret_ref);
            }
            let validated = next_local
                .normalize_and_validate()
                .map_err(LocalMcpStoreError::invalid)?;
            Ok((batch, Vec::new(), validated))
        },
        |desktop, _commit, validated| {
            desktop.local_mcp = validated;
            Ok(())
        },
    )?;
    Ok(saved)
}

/// Rotates the single external MCP HTTP Bearer token in `secrets.enc` and deletes the old ref.
pub fn regenerate_local_mcp_http_token(
    settings: &SettingsStore,
    secrets: &InstanceSecretStore,
) -> Result<(DesktopSettings, Zeroizing<String>), LocalMcpStoreError> {
    let (saved, token) = execute_two_store_mutation(
        settings,
        secrets,
        |current| {
            let mut batch = SecretBatchPatch::default();
            let token = generate_high_entropy_token();
            let next_ref = batch.stage_put(&token)?;
            let obsolete = current
                .local_mcp
                .http_auth_token_secret_ref
                .into_iter()
                .collect();
            Ok((batch, obsolete, (next_ref, token)))
        },
        |desktop, _commit, (next_ref, token)| {
            desktop.local_mcp.http_auth_token_secret_ref = Some(next_ref);
            Ok::<_, LocalMcpStoreError>(token)
        },
    )?;
    Ok((saved, token))
}

/// Reads the currently stored plaintext HTTP Bearer token from `secrets.enc`, if configured.
pub fn read_local_mcp_http_token(
    settings: &SettingsStore,
    secrets: &InstanceSecretStore,
) -> Result<Option<Zeroizing<String>>, LocalMcpStoreError> {
    let secret_ref = settings.with_current(|cfg| cfg.local_mcp.http_auth_token_secret_ref.clone());
    let Some(secret_ref) = secret_ref else {
        return Ok(None);
    };
    let map = secrets.get_many(std::slice::from_ref(&secret_ref))?;
    Ok(map.get(&secret_ref).cloned())
}

/// Merges `patch` into `current`, preserving omitted fields and normalizing explicit `null` resets.
fn merge_local_mcp_patch(
    mut current: LocalMcpSettings,
    patch: &LocalMcpSettingsPatch,
) -> LocalMcpSettings {
    if let Some(enabled) = patch.enabled {
        current.enabled = enabled;
    }
    if let Some(http_enabled) = patch.http_enabled {
        current.http_enabled = http_enabled;
    }
    if let Some(http_bind_mode) = patch.http_bind_mode {
        current.http_bind_mode = http_bind_mode;
    }
    if let Some(http_port) = patch.http_port {
        current.http_port = http_port;
    }
    if let Some(default_provider_instance_id) = &patch.default_provider_instance_id {
        current.default_provider_instance_id = default_provider_instance_id
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(str::to_string);
    }
    if let Some(allow_model_override) = patch.allow_model_override {
        current.allow_model_override = allow_model_override;
    }
    if let Some(max_permission_mode) = patch.max_permission_mode {
        current.max_permission_mode = max_permission_mode;
    }
    if let Some(default_use_worktree) = patch.default_use_worktree {
        current.default_use_worktree = default_use_worktree;
    }
    if let Some(internal_agent_bridge_enabled) = patch.internal_agent_bridge_enabled {
        current.internal_agent_bridge_enabled = internal_agent_bridge_enabled;
    }
    current
}
