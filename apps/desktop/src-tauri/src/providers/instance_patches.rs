//! Secret-safe patch helpers reconciling write-time `SecretFieldPatch` and `ProviderEnvVarPatch`
//! inputs against `InstanceSecretStore` while maintaining strict 1:1 `secretRef` ownership.

use std::collections::{BTreeMap, HashMap};

use pamu_agent_runtime::model::{
    ProviderDriverConfig, ProviderEnvVarEntry, ProviderEnvVarPatch, ProviderInstanceConfig,
    SecretFieldPatch, is_valid_env_var_name,
};
use uuid::Uuid;

use super::instances::ProviderInstanceStoreError;
use crate::host_store::secrets::InstanceSecretStore;

/// Preserves existing opaque `secretRef` fields when merging an updated driver config struct.
pub(super) fn preserve_driver_secret_refs(
    existing: &ProviderDriverConfig,
    incoming: ProviderDriverConfig,
) -> ProviderDriverConfig {
    let mut sanitized = incoming.without_secret_refs();
    match (existing, &mut sanitized) {
        (ProviderDriverConfig::Antigravity(old), ProviderDriverConfig::Antigravity(next)) => {
            next.api_key_secret_ref = old.api_key_secret_ref.clone();
        }
        (ProviderDriverConfig::OpenCode(old), ProviderDriverConfig::OpenCode(next)) => {
            next.server_password_secret_ref = old.server_password_secret_ref.clone();
        }
        _ => {}
    }
    sanitized
}

/// Applies optional 3-state `apiKey` / `serverPassword` secret patches onto `config`.
pub(super) fn apply_driver_secret_patches(
    config: &mut ProviderDriverConfig,
    api_key: Option<SecretFieldPatch>,
    server_password: Option<SecretFieldPatch>,
    secrets: &InstanceSecretStore,
    newly_written: &mut Vec<String>,
    obsolete: &mut Vec<String>,
) -> Result<(), ProviderInstanceStoreError> {
    if let (ProviderDriverConfig::Antigravity(cfg), Some(patch)) = (&mut *config, api_key) {
        apply_single_secret_patch(
            &mut cfg.api_key_secret_ref,
            patch,
            secrets,
            newly_written,
            obsolete,
        )?;
    }
    if let (ProviderDriverConfig::OpenCode(cfg), Some(patch)) = (config, server_password) {
        apply_single_secret_patch(
            &mut cfg.server_password_secret_ref,
            patch,
            secrets,
            newly_written,
            obsolete,
        )?;
    }
    Ok(())
}

/// Applies one 3-state `SecretFieldPatch` onto an `Option<String>` `secretRef` slot.
fn apply_single_secret_patch(
    slot: &mut Option<String>,
    patch: SecretFieldPatch,
    secrets: &InstanceSecretStore,
    newly_written: &mut Vec<String>,
    obsolete: &mut Vec<String>,
) -> Result<(), ProviderInstanceStoreError> {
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

/// Reconciles write-time environment variable patches against existing persisted entries,
/// storing sensitive values exclusively inside `InstanceSecretStore`.
pub(super) fn apply_env_patches(
    existing: &[ProviderEnvVarEntry],
    patches: Vec<ProviderEnvVarPatch>,
    secrets: &InstanceSecretStore,
    newly_written: &mut Vec<String>,
    obsolete: &mut Vec<String>,
) -> Result<Vec<ProviderEnvVarEntry>, ProviderInstanceStoreError> {
    let mut existing_refs: HashMap<&str, &str> = existing
        .iter()
        .filter_map(|entry| Some((entry.name.as_str(), entry.secret_ref.as_deref()?)))
        .collect();
    let mut result = Vec::with_capacity(patches.len());

    for patch in patches {
        let name = patch.name.trim().to_string();
        if !is_valid_env_var_name(&name) {
            return Err(ProviderInstanceStoreError::invalid(format!(
                "环境变量名无效：{name}"
            )));
        }
        let prev_ref = existing_refs.remove(name.as_str()).map(str::to_string);
        if patch.sensitive {
            let mut slot = prev_ref;
            let secret_patch = match patch.secret {
                Some(explicit) => explicit,
                None => match patch.value {
                    Some(raw) if !raw.is_empty() => SecretFieldPatch::Set { value: raw },
                    _ => SecretFieldPatch::Keep,
                },
            };
            apply_single_secret_patch(&mut slot, secret_patch, secrets, newly_written, obsolete)?;
            result.push(ProviderEnvVarEntry {
                name,
                sensitive: true,
                value: None,
                secret_ref: slot,
            });
        } else {
            if let Some(old_ref) = prev_ref {
                obsolete.push(old_ref);
            }
            result.push(ProviderEnvVarEntry {
                name,
                sensitive: false,
                value: Some(patch.value.unwrap_or_default()),
                secret_ref: None,
            });
        }
    }

    // Any previously stored sensitive env vars removed from the list must have their secret files deleted.
    for (_, removed_ref) in existing_refs {
        obsolete.push(removed_ref.to_string());
    }
    Ok(result)
}

/// Generates a unique valid instance identifier prefixed by `driver`.
pub(super) fn generate_instance_id(
    driver: &str,
    existing: &BTreeMap<String, ProviderInstanceConfig>,
) -> String {
    for _ in 0..16 {
        let suffix = &Uuid::new_v4().simple().to_string()[..8];
        let candidate = format!("{driver}-{suffix}");
        if !existing.contains_key(&candidate) {
            return candidate;
        }
    }
    format!("{driver}-{}", Uuid::new_v4().simple())
}
