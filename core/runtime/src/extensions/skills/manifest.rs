//! Bounded atomic ownership manifest (`<data_dir>/managed-skills.json`) tracking canonical
//! `.agents/skills` content hashes and synced CLI targets without modifying `agent.sqlite3` v1.

use std::{
    fs,
    path::{Path, PathBuf},
};

use pamu_platform::fs_atomic::{
    BoundedFileReadError, read_bounded_regular_file, write_bytes_atomic,
};
use serde::{Deserialize, Serialize};

use crate::{
    ExtensionsError,
    extensions::{SkillManageScope, SkillSyncMethod},
};

use super::MAX_MANAGED_SKILL_RECORDS;

/// Schema version of `managed-skills.json`.
pub const MANAGED_SKILLS_MANIFEST_VERSION: u32 = 1;

/// Maximum serialized manifest file size read from disk (2 MiB).
const MAX_MANAGED_SKILLS_MANIFEST_BYTES: u64 = 2 * 1024 * 1024;

/// Persisted record for one CLI sync target owned by a managed canonical skill.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ManagedSyncedTarget {
    pub provider_id: String,
    pub target_path: String,
    pub method: SkillSyncMethod,
    pub content_hash: String,
}

/// Persisted ownership and content-hash record for one canonical `.agents/skills/<slug>` entry.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ManagedSkillRecord {
    pub scope: SkillManageScope,
    pub scope_root: String,
    pub slug: String,
    pub name: String,
    pub content_hash: String,
    pub synced_targets: Vec<ManagedSyncedTarget>,
    pub updated_at: i64,
}

/// Top-level JSON document persisted at `<data_dir>/managed-skills.json`.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ManagedSkillsManifest {
    pub version: u32,
    pub records: Vec<ManagedSkillRecord>,
}

impl Default for ManagedSkillsManifest {
    /// Constructs an empty v1 managed skills manifest.
    fn default() -> Self {
        Self {
            version: MANAGED_SKILLS_MANIFEST_VERSION,
            records: Vec::new(),
        }
    }
}

/// Normalizes a filesystem path into a stable platform-aware comparison key.
pub(crate) fn normalize_manifest_path_key(path: &Path) -> String {
    let simplified = dunce::simplified(path).to_string_lossy().replace('\\', "/");
    let trimmed = if simplified.len() > 1 {
        simplified.trim_end_matches('/')
    } else {
        simplified.as_str()
    };
    #[cfg(windows)]
    {
        trimmed.to_ascii_lowercase()
    }
    #[cfg(not(windows))]
    {
        trimmed.to_string()
    }
}

/// Compares two skill folder slugs using OS-appropriate case sensitivity.
pub(crate) fn slugs_match(a: &str, b: &str) -> bool {
    #[cfg(windows)]
    {
        a.eq_ignore_ascii_case(b)
    }
    #[cfg(not(windows))]
    {
        a == b
    }
}

impl ManagedSkillsManifest {
    /// Finds a persisted managed skill record by canonical `.agents/skills` root and folder slug.
    pub(crate) fn find(&self, scope_root: &Path, slug: &str) -> Option<&ManagedSkillRecord> {
        let root_key = normalize_manifest_path_key(scope_root);
        self.records
            .iter()
            .find(|rec| rec.scope_root == root_key && slugs_match(&rec.slug, slug))
    }

    /// Inserts or replaces one managed skill record while enforcing `MAX_MANAGED_SKILL_RECORDS`.
    pub(crate) fn upsert(&mut self, record: ManagedSkillRecord) {
        self.records.retain(|rec| {
            !(rec.scope_root == record.scope_root && slugs_match(&rec.slug, &record.slug))
        });
        self.records.push(record);
        if self.records.len() > MAX_MANAGED_SKILL_RECORDS {
            // First drop orphaned entries whose canonical folder no longer exists on disk.
            self.records.retain(|rec| {
                let candidate = PathBuf::from(&rec.scope_root).join(&rec.slug);
                fs::symlink_metadata(candidate).is_ok()
            });
        }
        if self.records.len() > MAX_MANAGED_SKILL_RECORDS {
            self.records.sort_by_key(|rec| rec.updated_at);
            let overflow = self.records.len() - MAX_MANAGED_SKILL_RECORDS;
            self.records.drain(..overflow);
        }
    }

    /// Removes the managed skill record matching `(scope_root, slug)`, returning whether one existed.
    pub(crate) fn remove(&mut self, scope_root: &Path, slug: &str) -> bool {
        let root_key = normalize_manifest_path_key(scope_root);
        let before = self.records.len();
        self.records
            .retain(|rec| !(rec.scope_root == root_key && slugs_match(&rec.slug, slug)));
        self.records.len() != before
    }
}

/// Minimal version-only header probed before typed decoding to enforce ADR 0003 forward rejection.
#[derive(Deserialize)]
struct ManifestVersionHeader {
    version: u64,
}

/// Loads `managed-skills.json` if present, returning an empty v1 manifest when missing or unreadable.
/// Used strictly by read-only discovery so higher-version manifests are never overwritten.
pub(crate) fn load_managed_skills_manifest(path: &Path) -> ManagedSkillsManifest {
    match read_bounded_regular_file(path, MAX_MANAGED_SKILLS_MANIFEST_BYTES) {
        Ok(bytes) => match serde_json::from_slice::<ManagedSkillsManifest>(&bytes) {
            Ok(mut manifest) if manifest.version == MANAGED_SKILLS_MANIFEST_VERSION => {
                if manifest.records.len() > MAX_MANAGED_SKILL_RECORDS {
                    manifest.records.truncate(MAX_MANAGED_SKILL_RECORDS);
                }
                manifest
            }
            _ => ManagedSkillsManifest::default(),
        },
        Err(BoundedFileReadError::Io(err)) if err.kind() == std::io::ErrorKind::NotFound => {
            ManagedSkillsManifest::default()
        }
        Err(_) => ManagedSkillsManifest::default(),
    }
}

/// Loads `managed-skills.json` before a mutating skill operation, failing closed on any
/// unreadable, malformed, or unsupported-version manifest without overwriting disk (ADR 0003).
pub(crate) fn load_managed_skills_manifest_for_write(
    path: &Path,
) -> Result<ManagedSkillsManifest, ExtensionsError> {
    let bytes = match read_bounded_regular_file(path, MAX_MANAGED_SKILLS_MANIFEST_BYTES) {
        Ok(bytes) => bytes,
        Err(BoundedFileReadError::Io(err)) if err.kind() == std::io::ErrorKind::NotFound => {
            return Ok(ManagedSkillsManifest::default());
        }
        Err(BoundedFileReadError::NotRegularFile) => {
            return Err(ExtensionsError::SkillUnsafePath(
                "Managed skills manifest must be a regular non-symlink file".into(),
            ));
        }
        Err(BoundedFileReadError::TooLarge) => {
            return Err(ExtensionsError::InvalidConfig(
                "Managed skills manifest exceeds the 2 MiB size limit".into(),
            ));
        }
        Err(BoundedFileReadError::Io(err)) => {
            return Err(ExtensionsError::InvalidConfig(format!(
                "Cannot read managed skills manifest: {err}"
            )));
        }
    };

    if let Ok(header) = serde_json::from_slice::<ManifestVersionHeader>(&bytes)
        && header.version > u64::from(MANAGED_SKILLS_MANIFEST_VERSION)
    {
        return Err(ExtensionsError::InvalidConfig(format!(
            "Managed skills manifest version {} is newer than supported version {}; upgrade Pamu before modifying managed skills",
            header.version, MANAGED_SKILLS_MANIFEST_VERSION
        )));
    }

    match serde_json::from_slice::<ManagedSkillsManifest>(&bytes) {
        Ok(mut manifest) if manifest.version == MANAGED_SKILLS_MANIFEST_VERSION => {
            if manifest.records.len() > MAX_MANAGED_SKILL_RECORDS {
                manifest.records.truncate(MAX_MANAGED_SKILL_RECORDS);
            }
            Ok(manifest)
        }
        Ok(manifest) => Err(ExtensionsError::InvalidConfig(format!(
            "Unsupported managed skills manifest version {}; expected {}",
            manifest.version, MANAGED_SKILLS_MANIFEST_VERSION
        ))),
        Err(err) => Err(ExtensionsError::InvalidConfig(format!(
            "Managed skills manifest is malformed and will not be overwritten: {err}"
        ))),
    }
}

/// Atomically persists `manifest` to `path`.
pub(crate) fn save_managed_skills_manifest(
    path: &Path,
    manifest: &ManagedSkillsManifest,
) -> Result<(), ExtensionsError> {
    let serialized = serde_json::to_vec_pretty(manifest).map_err(|err| {
        ExtensionsError::InvalidConfig(format!(
            "Failed to serialize managed skills manifest: {err}"
        ))
    })?;
    write_bytes_atomic(path, &serialized).map_err(|err| {
        ExtensionsError::InvalidConfig(format!("Failed to persist managed skills manifest: {err}"))
    })
}
