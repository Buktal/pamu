//! Secret-safe patch helpers staging write-time provider driver secret patches into a shared
//! [`SecretBatchPatch`] while maintaining strict 1:1 `secretRef` ownership.

use std::collections::BTreeMap;

use pamu_provider_api::{ProviderDriverConfig, ProviderInstanceConfig, SecretFieldPatch};
use uuid::Uuid;

use super::instances::ProviderInstanceStoreError;
use crate::host_store::{secret_patches::stage_secret_slot, secrets::SecretBatchPatch};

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

/// Stages optional 3-state `apiKey` / `serverPassword` secret patches onto `config` inside `batch`.
pub(super) fn stage_driver_secret_patches(
    config: &mut ProviderDriverConfig,
    api_key: Option<SecretFieldPatch>,
    server_password: Option<SecretFieldPatch>,
    batch: &mut SecretBatchPatch,
    obsolete: &mut Vec<String>,
) -> Result<(), ProviderInstanceStoreError> {
    if let (ProviderDriverConfig::Antigravity(cfg), Some(patch)) = (&mut *config, api_key) {
        stage_secret_slot(&mut cfg.api_key_secret_ref, patch, batch, obsolete)?;
    }
    if let (ProviderDriverConfig::OpenCode(cfg), Some(patch)) = (config, server_password) {
        stage_secret_slot(&mut cfg.server_password_secret_ref, patch, batch, obsolete)?;
    }
    Ok(())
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
