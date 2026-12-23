//! Shared write-time 3-state secret patch staging helpers for provider instances and external MCP.
//!
//! All sensitive slot mutations stage into a single [`SecretBatchPatch`] so multi-slot saves and
//! clones execute in one `secrets.enc` encrypt/fsync cycle with unified rollback semantics and
//! consistent ASCII-case-insensitive environment variable reconciliation.

use std::collections::HashMap;

use pamu_provider_api::{
    ExternalMcpHeaderEntry, ExternalMcpHeaderPatch, ProviderEnvVarEntry, ProviderEnvVarPatch,
    SecretFieldPatch, is_valid_env_var_name, is_valid_header_name,
};

use super::secrets::{SecretBatchPatch, SecretStoreError};

/// Controlled validation or vault staging failure returned by shared secret patch reconciliation.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum SecretPatchError {
    InvalidEnvVarName(String),
    InvalidHeaderName(String),
    Store(SecretStoreError),
}

impl From<SecretStoreError> for SecretPatchError {
    /// Converts a vault staging error while preserving its exact `SecretStoreError` variant.
    fn from(error: SecretStoreError) -> Self {
        Self::Store(error)
    }
}

/// Stages one 3-state `SecretFieldPatch` onto a `sec_*` reference slot inside `batch`.
pub(crate) fn stage_secret_slot(
    slot: &mut Option<String>,
    patch: SecretFieldPatch,
    batch: &mut SecretBatchPatch,
    obsolete: &mut Vec<String>,
) -> Result<(), SecretStoreError> {
    match patch {
        SecretFieldPatch::Keep => {}
        SecretFieldPatch::Set { value } => {
            let trimmed = value.trim();
            if trimmed.is_empty() {
                if let Some(old_ref) = slot.take() {
                    obsolete.push(old_ref);
                }
            } else {
                let new_ref = batch.stage_put(trimmed)?;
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

/// Reconciles 3-state environment variable patches into `batch`, matching existing keys by
/// `to_ascii_uppercase()` so case-only renames with `Keep` preserve their existing `sec_*` ref.
pub(crate) fn stage_env_patches(
    existing: &[ProviderEnvVarEntry],
    patches: Vec<ProviderEnvVarPatch>,
    batch: &mut SecretBatchPatch,
    obsolete: &mut Vec<String>,
) -> Result<Vec<ProviderEnvVarEntry>, SecretPatchError> {
    let mut existing_refs: HashMap<String, String> = existing
        .iter()
        .filter_map(|entry| Some((entry.name.to_ascii_uppercase(), entry.secret_ref.clone()?)))
        .collect();
    let mut out = Vec::with_capacity(patches.len());

    for patch in patches {
        let name = patch.name.trim().to_string();
        if !is_valid_env_var_name(&name) {
            return Err(SecretPatchError::InvalidEnvVarName(name));
        }
        let prev_ref = existing_refs.remove(&name.to_ascii_uppercase());
        if patch.sensitive {
            let mut slot = prev_ref;
            let secret_patch = resolve_entry_secret_patch(patch.secret, patch.value);
            stage_secret_slot(&mut slot, secret_patch, batch, obsolete)?;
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

/// Reconciles 3-state HTTP header patches into `batch`, matching existing headers by
/// `to_ascii_lowercase()`.
pub(crate) fn stage_header_patches(
    existing: &[ExternalMcpHeaderEntry],
    patches: Vec<ExternalMcpHeaderPatch>,
    batch: &mut SecretBatchPatch,
    obsolete: &mut Vec<String>,
) -> Result<Vec<ExternalMcpHeaderEntry>, SecretPatchError> {
    let mut existing_refs: HashMap<String, String> = existing
        .iter()
        .filter_map(|entry| Some((entry.name.to_ascii_lowercase(), entry.secret_ref.clone()?)))
        .collect();
    let mut out = Vec::with_capacity(patches.len());

    for patch in patches {
        let name = patch.name.trim().to_string();
        if !is_valid_header_name(&name) {
            return Err(SecretPatchError::InvalidHeaderName(name));
        }
        let prev_ref = existing_refs.remove(&name.to_ascii_lowercase());
        if patch.sensitive {
            let mut slot = prev_ref;
            let secret_patch = resolve_entry_secret_patch(patch.secret, patch.value);
            stage_secret_slot(&mut slot, secret_patch, batch, obsolete)?;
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

/// Resolves an explicit 3-state secret patch or falls back to non-empty `value` / `Keep`.
fn resolve_entry_secret_patch(
    explicit: Option<SecretFieldPatch>,
    value: Option<String>,
) -> SecretFieldPatch {
    match explicit {
        Some(patch) => patch,
        None => match value {
            Some(raw) if !raw.is_empty() => SecretFieldPatch::Set { value: raw },
            _ => SecretFieldPatch::Keep,
        },
    }
}
