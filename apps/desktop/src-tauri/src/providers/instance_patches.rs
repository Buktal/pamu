//! Secret-safe patch helpers staging write-time provider secret patches into a shared
//! [`SecretBatchPatch`] while maintaining strict 1:1 `secretRef` ownership.

use std::collections::BTreeMap;

use pamu_provider_api::{ProviderConfig, ProviderInstanceConfig, SecretFieldPatch};
use uuid::Uuid;

use super::instances::ProviderInstanceStoreError;
use crate::host_store::{secret_patches::stage_secret_slot, secrets::SecretBatchPatch};

/// Preserves existing opaque `secretRef` fields when merging an updated provider config struct.
pub(super) fn preserve_provider_secret_refs(
    existing: &ProviderConfig,
    incoming: ProviderConfig,
) -> ProviderConfig {
    let mut sanitized = incoming.without_secret_refs();
    match (existing, &mut sanitized) {
        (ProviderConfig::Antigravity(old), ProviderConfig::Antigravity(next)) => {
            next.api_key_secret_ref = old.api_key_secret_ref.clone();
        }
        (ProviderConfig::OpenCode(old), ProviderConfig::OpenCode(next)) => {
            next.server_password_secret_ref = old.server_password_secret_ref.clone();
        }
        _ => {}
    }
    sanitized
}

/// Stages optional 3-state `apiKey` / `serverPassword` secret patches onto `config` inside `batch`.
pub(super) fn stage_provider_secret_patches(
    config: &mut ProviderConfig,
    api_key: Option<SecretFieldPatch>,
    server_password: Option<SecretFieldPatch>,
    batch: &mut SecretBatchPatch,
    obsolete: &mut Vec<String>,
) -> Result<(), ProviderInstanceStoreError> {
    if let (ProviderConfig::Antigravity(cfg), Some(patch)) = (&mut *config, api_key) {
        stage_secret_slot(&mut cfg.api_key_secret_ref, patch, batch, obsolete)?;
    }
    if let (ProviderConfig::OpenCode(cfg), Some(patch)) = (config, server_password) {
        stage_secret_slot(&mut cfg.server_password_secret_ref, patch, batch, obsolete)?;
    }
    Ok(())
}

/// Generates a unique valid instance identifier prefixed by `provider`.
pub(super) fn generate_instance_id(
    provider: &str,
    existing: &BTreeMap<String, ProviderInstanceConfig>,
) -> String {
    for _ in 0..16 {
        let suffix = &Uuid::new_v4().simple().to_string()[..8];
        let candidate = format!("{provider}-{suffix}");
        if !existing.contains_key(&candidate) {
            return candidate;
        }
    }
    format!("{provider}-{}", Uuid::new_v4().simple())
}
