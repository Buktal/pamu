//! Explicit per-CLI `.agents/skills` native support and cross-CLI sync engine.
//! Skips CLIs that natively scan `.agents/skills`, deploys platform-appropriate symlinks or
//! Windows NTFS junctions for link-capable CLIs, forces real directory copies on Windows for
//! Antigravity, and verifies symlink targets or directory content hashes before any mutation.

use std::{
    collections::HashMap,
    ffi::OsStr,
    fs, io,
    path::{Path, PathBuf},
};

use pamu_platform::{
    fs_atomic::rename_with_retry,
    paths::{
        is_symlink_or_name_surrogate, is_within_canonical_root, resolve_local_future_path,
        same_physical_path,
    },
};
use uuid::Uuid;

use crate::{
    ExtensionsError,
    extensions::{
        ProviderConfigRoots, SkillConflictEntry, SkillConflictReason, SkillManageScope,
        SkillSyncMethod,
    },
};

use super::{
    hash::try_hash_skill_directory,
    manifest::{
        ManagedSkillRecord, ManagedSkillsManifest, ManagedSyncedTarget, normalize_manifest_path_key,
    },
    roots::join_relative_dir,
};

/// Operating-system sync transport environment.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum HostPlatform {
    Unix,
    Windows,
}

impl HostPlatform {
    /// Returns the compile-time target OS sync platform.
    pub const fn current() -> Self {
        #[cfg(windows)]
        {
            Self::Windows
        }
        #[cfg(not(windows))]
        {
            Self::Unix
        }
    }
}

/// Strategy describing how Pamu exposes a canonical `.agents/skills/<slug>` directory to one CLI.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SkillSyncStrategy {
    /// CLI natively scans `.agents/skills`; Pamu skips deployment to avoid duplicates.
    NativeAgentsDir,
    /// CLI reads its own skill root; Unix symlinks, Windows tries symlink then NTFS junction.
    LinkOrJunction,
    /// CLI reads its own skill root; Unix symlinks, Windows forces a real directory copy.
    UnixLinkWindowsCopy,
}

/// Declarative per-CLI specification in Pamu's cross-CLI skill sync matrix.
pub struct CliSkillSyncSpec {
    pub provider_id: &'static str,
    pub strategy: SkillSyncStrategy,
    pub workspace_relative_dir: Option<&'static str>,
    pub user_relative_dir: Option<&'static str>,
}

/// Authoritative per-CLI sync matrix declaring which CLIs natively read `.agents/skills` and
/// which require managed deployment from the canonical `.agents/skills` SSOT.
pub const CLI_SKILL_SYNC_MATRIX: &[CliSkillSyncSpec] = &[
    CliSkillSyncSpec {
        provider_id: "codex",
        strategy: SkillSyncStrategy::NativeAgentsDir,
        workspace_relative_dir: None,
        user_relative_dir: None,
    },
    CliSkillSyncSpec {
        provider_id: "opencode",
        strategy: SkillSyncStrategy::NativeAgentsDir,
        workspace_relative_dir: None,
        user_relative_dir: None,
    },
    CliSkillSyncSpec {
        provider_id: "pi",
        strategy: SkillSyncStrategy::NativeAgentsDir,
        workspace_relative_dir: None,
        user_relative_dir: None,
    },
    CliSkillSyncSpec {
        provider_id: "acp",
        strategy: SkillSyncStrategy::NativeAgentsDir,
        workspace_relative_dir: None,
        user_relative_dir: None,
    },
    CliSkillSyncSpec {
        provider_id: "claude",
        strategy: SkillSyncStrategy::LinkOrJunction,
        workspace_relative_dir: Some(".claude/skills"),
        user_relative_dir: Some(".claude/skills"),
    },
    CliSkillSyncSpec {
        provider_id: "antigravity",
        strategy: SkillSyncStrategy::UnixLinkWindowsCopy,
        workspace_relative_dir: Some(".gemini/antigravity/skills"),
        user_relative_dir: Some(".gemini/antigravity/skills"),
    },
];

/// Concrete resolved target for one non-native CLI in `CLI_SKILL_SYNC_MATRIX`.
#[derive(Clone, Debug)]
pub(crate) struct ResolvedSyncTarget {
    pub(crate) provider_id: &'static str,
    pub(crate) target_path: PathBuf,
    pub(crate) display_path: String,
    pub(crate) uses_real_copy: bool,
}

/// Resolves all non-native CLI sync targets for `slug` under `scope`.
pub(crate) fn resolve_sync_targets(
    scope: SkillManageScope,
    canonical_scope_base: &Path,
    roots: &ProviderConfigRoots,
    slug: &str,
    platform: HostPlatform,
) -> Vec<ResolvedSyncTarget> {
    let mut targets = Vec::new();
    for spec in CLI_SKILL_SYNC_MATRIX {
        if spec.strategy == SkillSyncStrategy::NativeAgentsDir {
            continue;
        }
        let Some((root_dir, display_prefix)) =
            resolve_cli_skills_root(scope, canonical_scope_base, roots, spec)
        else {
            continue;
        };
        let uses_real_copy = matches!(
            (spec.strategy, platform),
            (
                SkillSyncStrategy::UnixLinkWindowsCopy,
                HostPlatform::Windows
            )
        );
        targets.push(ResolvedSyncTarget {
            provider_id: spec.provider_id,
            target_path: root_dir.join(slug),
            display_path: format!("{display_prefix}/{slug}"),
            uses_real_copy,
        });
    }
    targets
}

/// Resolves one CLI's skill root directory and user-facing display prefix for `scope`.
fn resolve_cli_skills_root(
    scope: SkillManageScope,
    canonical_scope_base: &Path,
    roots: &ProviderConfigRoots,
    spec: &CliSkillSyncSpec,
) -> Option<(PathBuf, String)> {
    match scope {
        SkillManageScope::Workspace => {
            let rel = spec.workspace_relative_dir?;
            Some((
                join_relative_dir(canonical_scope_base, rel),
                rel.to_string(),
            ))
        }
        SkillManageScope::UserGlobal => {
            let rel = spec.user_relative_dir?;
            let dir = match spec.provider_id {
                "claude" => roots
                    .effective_claude_dir()
                    .map(|d| d.join("skills"))
                    .unwrap_or_else(|| join_relative_dir(canonical_scope_base, rel)),
                _ => join_relative_dir(canonical_scope_base, rel),
            };
            let display_prefix = dir
                .strip_prefix(canonical_scope_base)
                .ok()
                .map(|tail| format!("~/{}", tail.to_string_lossy().replace('\\', "/")))
                .unwrap_or_else(|| dir.to_string_lossy().replace('\\', "/"));
            Some((dir, display_prefix))
        }
    }
}

/// Checks whether an existing filesystem entry at `target` is owned and unmodified by Pamu,
/// returning `Some(SkillConflictEntry)` when overwriting would clobber external or edited content.
pub(crate) fn inspect_sync_target_conflict(
    target: &ResolvedSyncTarget,
    canonical_ssot: &Path,
    record: Option<&ManagedSkillRecord>,
    current_ssot_hash: Option<&str>,
) -> Option<SkillConflictEntry> {
    let meta = match fs::symlink_metadata(&target.target_path) {
        Ok(meta) => meta,
        Err(err) if err.kind() == io::ErrorKind::NotFound => return None,
        Err(_) => {
            return Some(SkillConflictEntry {
                provider_id: Some(target.provider_id.to_string()),
                display_path: target.display_path.clone(),
                reason: SkillConflictReason::UnmanagedExisting,
            });
        }
    };
    if link_points_to_target(&target.target_path, &meta, canonical_ssot) {
        return None;
    }
    if is_symlink_or_name_surrogate(&target.target_path, &meta).unwrap_or(true) {
        return Some(SkillConflictEntry {
            provider_id: Some(target.provider_id.to_string()),
            display_path: target.display_path.clone(),
            reason: SkillConflictReason::UnmanagedExisting,
        });
    }
    if target.uses_real_copy && meta.is_dir() {
        let recorded = find_recorded_target(record, target);
        if let Some(rec_target) = recorded {
            let current_hash = try_hash_skill_directory(&target.target_path);
            let matches_recorded =
                current_hash.as_deref() == Some(rec_target.content_hash.as_str());
            let matches_ssot =
                current_ssot_hash.is_some() && current_hash.as_deref() == current_ssot_hash;
            if matches_recorded || matches_ssot {
                return None;
            }
            return Some(SkillConflictEntry {
                provider_id: Some(target.provider_id.to_string()),
                display_path: target.display_path.clone(),
                reason: SkillConflictReason::LocallyModified,
            });
        }
    }
    Some(SkillConflictEntry {
        provider_id: Some(target.provider_id.to_string()),
        display_path: target.display_path.clone(),
        reason: SkillConflictReason::UnmanagedExisting,
    })
}

/// Returns the lazily cached SHA-256 content hash for `<agents_root>/<slug>`.
pub(crate) fn cached_ssot_hash(
    cache: &mut HashMap<String, Option<String>>,
    agents_root: &Path,
    slug: &str,
) -> Option<String> {
    if let Some(cached) = cache.get(slug) {
        return cached.clone();
    }
    let computed = try_hash_skill_directory(&agents_root.join(slug));
    cache.insert(slug.to_string(), computed.clone());
    computed
}

/// Returns whether a non-canonical provider skill folder is a managed sync link/junction or
/// Windows Antigravity real copy mirroring the same-scope `.agents/skills` SSOT entry.
pub(crate) fn is_synced_mirror_of_agents_root(
    spec_relative_dir: &str,
    canonical_agents_root: Option<&Path>,
    canonical_root: &Path,
    entry_name: &OsStr,
    canonical_file: &Path,
    manifest: Option<&ManagedSkillsManifest>,
    ssot_hash_cache: &mut HashMap<String, Option<String>>,
) -> bool {
    if spec_relative_dir == ".agents/skills" {
        return false;
    }
    let Some(agents_root) = canonical_agents_root else {
        return false;
    };
    if is_within_canonical_root(agents_root, canonical_file) {
        return true;
    }
    if spec_relative_dir != ".gemini/antigravity/skills" {
        return false;
    }
    let folder_name = entry_name.to_string_lossy();
    if !agents_root.join(entry_name).join("SKILL.md").is_file() {
        return false;
    }
    let mirror_dir = canonical_root.join(entry_name);
    let Ok(meta) = fs::symlink_metadata(&mirror_dir) else {
        return false;
    };
    if !meta.is_dir() || is_symlink_or_name_surrogate(&mirror_dir, &meta).unwrap_or(true) {
        return false;
    }
    let Some(mirror_hash) = try_hash_skill_directory(&mirror_dir) else {
        return false;
    };
    if cached_ssot_hash(ssot_hash_cache, agents_root, &folder_name).as_deref()
        == Some(mirror_hash.as_str())
    {
        return true;
    }
    let mirror_key = normalize_manifest_path_key(&mirror_dir);
    manifest
        .and_then(|m| m.find(agents_root, &folder_name))
        .is_some_and(|record| {
            record.synced_targets.iter().any(|target| {
                target.method == SkillSyncMethod::Copy
                    && target.target_path == mirror_key
                    && target.content_hash == mirror_hash
            })
        })
}

/// Evaluates whether a canonical `.agents/skills/<slug>` entry is tracked by Pamu and has any sync conflicts.
pub(crate) fn evaluate_canonical_skill_managed_state(
    scope: SkillManageScope,
    canonical_scope_base: Option<&Path>,
    roots: &ProviderConfigRoots,
    canonical_root: &Path,
    folder_name: &str,
    manifest: Option<&ManagedSkillsManifest>,
    ssot_hash_cache: &mut HashMap<String, Option<String>>,
) -> (bool, Vec<SkillConflictEntry>) {
    let Some(record) = manifest.and_then(|m| m.find(canonical_root, folder_name)) else {
        return (false, Vec::new());
    };
    let Some(scope_base) = canonical_scope_base else {
        return (true, Vec::new());
    };
    let ssot_dir = canonical_root.join(folder_name);
    let current_hash = cached_ssot_hash(ssot_hash_cache, canonical_root, folder_name);
    let conflicts = inspect_managed_skill_conflicts(
        scope,
        scope_base,
        roots,
        &ssot_dir,
        record,
        current_hash.as_deref(),
        HostPlatform::current(),
    );
    (true, conflicts)
}

/// Checks passive drift/conflict status for an already-managed skill during read-only discovery.
pub(crate) fn inspect_managed_skill_conflicts(
    scope: SkillManageScope,
    canonical_scope_base: &Path,
    roots: &ProviderConfigRoots,
    canonical_ssot: &Path,
    record: &ManagedSkillRecord,
    current_ssot_hash: Option<&str>,
    platform: HostPlatform,
) -> Vec<SkillConflictEntry> {
    let mut conflicts = Vec::new();
    let ssot_display = match scope {
        SkillManageScope::Workspace => format!(".agents/skills/{}", record.slug),
        SkillManageScope::UserGlobal => format!("~/.agents/skills/{}", record.slug),
    };
    if current_ssot_hash != Some(record.content_hash.as_str()) {
        conflicts.push(SkillConflictEntry {
            provider_id: None,
            display_path: ssot_display,
            reason: SkillConflictReason::LocallyModified,
        });
    }
    for target in resolve_sync_targets(scope, canonical_scope_base, roots, &record.slug, platform) {
        if let Some(conflict) =
            inspect_sync_target_conflict(&target, canonical_ssot, Some(record), current_ssot_hash)
        {
            conflicts.push(conflict);
        }
    }
    conflicts
}

/// Finds the persisted `ManagedSyncedTarget` matching `target` inside `record`.
pub(crate) fn find_recorded_target<'a>(
    record: Option<&'a ManagedSkillRecord>,
    target: &ResolvedSyncTarget,
) -> Option<&'a ManagedSyncedTarget> {
    let key = normalize_manifest_path_key(&target.target_path);
    record?.synced_targets.iter().find(|entry| {
        entry.provider_id == target.provider_id
            && (entry.target_path == key
                || normalize_manifest_path_key(Path::new(&entry.target_path)) == key)
    })
}

/// Returns whether `link_path` is a symlink or NTFS junction resolving to `expected_target`.
pub(crate) fn link_points_to_target(
    link_path: &Path,
    meta: &fs::Metadata,
    expected_target: &Path,
) -> bool {
    if !is_symlink_or_name_surrogate(link_path, meta).unwrap_or(false) {
        return false;
    }
    let Ok(raw_target) = fs::read_link(link_path) else {
        return false;
    };
    let resolved = if raw_target.is_relative() {
        link_path
            .parent()
            .map(|parent| parent.join(&raw_target))
            .unwrap_or(raw_target)
    } else {
        raw_target
    };
    same_physical_path(&resolved, expected_target)
}

/// Verifies that `target_path` and every existing or future intermediate component beneath
/// `canonical_base` resolve via `resolve_local_future_path` strictly inside `canonical_base`,
/// blocking any symlink or NTFS name-surrogate component that escapes the workspace root.
pub(crate) fn verify_workspace_path_contained(
    canonical_base: &Path,
    target_path: &Path,
) -> Result<(), ExtensionsError> {
    let rel = target_path.strip_prefix(canonical_base).map_err(|_| {
        ExtensionsError::SkillUnsafePath(
            "Workspace skill path is outside the workspace execution root".into(),
        )
    })?;
    let mut current = canonical_base.to_path_buf();
    for component in rel.components() {
        if !matches!(component, std::path::Component::Normal(_)) {
            return Err(ExtensionsError::SkillUnsafePath(
                "Workspace skill path contains an unsafe path component".into(),
            ));
        }
        current.push(component.as_os_str());
        let (resolved, _) = resolve_local_future_path(&current).map_err(|_| {
            ExtensionsError::SkillUnsafePath(
                "Workspace skill path traverses an invalid, cyclic, or network link".into(),
            )
        })?;
        if !is_within_canonical_root(canonical_base, &resolved) {
            return Err(ExtensionsError::SkillUnsafePath(
                "Workspace skill path escapes the workspace root via symlink or junction".into(),
            ));
        }
    }
    Ok(())
}

/// Verifies that the parent directory of `target_path` resolves strictly inside `canonical_base`
/// and that `target_path` adds one normal leaf component without following a leaf symlink.
pub(crate) fn verify_workspace_parent_contained(
    canonical_base: &Path,
    target_path: &Path,
) -> Result<(), ExtensionsError> {
    let parent = target_path.parent().ok_or_else(|| {
        ExtensionsError::SkillUnsafePath(
            "Workspace skill path is missing a parent directory".into(),
        )
    })?;
    let leaf = target_path.strip_prefix(parent).map_err(|_| {
        ExtensionsError::SkillUnsafePath(
            "Workspace skill path is outside its parent directory".into(),
        )
    })?;
    let mut leaf_components = leaf.components();
    if !matches!(
        (leaf_components.next(), leaf_components.next()),
        (Some(std::path::Component::Normal(_)), None)
    ) {
        return Err(ExtensionsError::SkillUnsafePath(
            "Workspace skill leaf name contains an unsafe path component".into(),
        ));
    }
    verify_workspace_path_contained(canonical_base, parent)
}

/// Deploys one non-native CLI target from `canonical_ssot` using the platform strategy,
/// enforcing workspace boundary containment on the target's parent directory when
/// `workspace_boundary` is `Some` so unmanaged leaf symlinks are replaced without traversal.
pub(crate) fn deploy_sync_target(
    target: &ResolvedSyncTarget,
    canonical_ssot: &Path,
    workspace_boundary: Option<&Path>,
) -> Result<SkillSyncMethod, ExtensionsError> {
    let parent = target.target_path.parent().ok_or_else(|| {
        ExtensionsError::InvalidConfig("Sync target path has no parent directory".into())
    })?;
    if let Some(boundary) = workspace_boundary {
        verify_workspace_parent_contained(boundary, &target.target_path)?;
    }
    fs::create_dir_all(parent).map_err(|err| {
        ExtensionsError::InvalidConfig(format!("Failed to create CLI skills directory: {err}"))
    })?;
    if let Some(boundary) = workspace_boundary {
        verify_workspace_path_contained(boundary, parent)?;
    }

    if target.uses_real_copy {
        copy_directory_atomic(canonical_ssot, &target.target_path)?;
        return Ok(SkillSyncMethod::Copy);
    }

    if fs::symlink_metadata(&target.target_path).is_ok() {
        remove_entry_no_follow(&target.target_path)?;
    }
    create_dir_symlink_or_junction(&target.target_path, canonical_ssot)
}

/// Creates a directory symlink on Unix, or tries symlink then falls back to NTFS junction on Windows.
fn create_dir_symlink_or_junction(
    link: &Path,
    canonical_target: &Path,
) -> Result<SkillSyncMethod, ExtensionsError> {
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(canonical_target, link).map_err(|err| {
            ExtensionsError::InvalidConfig(format!("Failed to create skill symlink: {err}"))
        })?;
        Ok(SkillSyncMethod::Symlink)
    }
    #[cfg(windows)]
    {
        let simplified = dunce::simplified(canonical_target);
        match std::os::windows::fs::symlink_dir(simplified, link) {
            Ok(()) => Ok(SkillSyncMethod::Symlink),
            Err(err)
                if err.raw_os_error() == Some(1314)
                    || err.kind() == io::ErrorKind::PermissionDenied =>
            {
                pamu_platform::process::create_windows_junction(link, simplified)
                    .map_err(ExtensionsError::InvalidConfig)?;
                Ok(SkillSyncMethod::Junction)
            }
            Err(err) => Err(ExtensionsError::InvalidConfig(format!(
                "Failed to create skill symlink: {err}"
            ))),
        }
    }
}

/// Removes one symlink, NTFS junction, file, or real directory without ever traversing link targets.
pub(crate) fn remove_entry_no_follow(path: &Path) -> Result<(), ExtensionsError> {
    let meta = match fs::symlink_metadata(path) {
        Ok(meta) => meta,
        Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(()),
        Err(err) => {
            return Err(ExtensionsError::InvalidConfig(format!(
                "Failed to inspect skill entry for removal: {err}"
            )));
        }
    };
    if is_symlink_or_name_surrogate(path, &meta).unwrap_or(true) {
        #[cfg(windows)]
        let res = fs::remove_dir(path).or_else(|_| fs::remove_file(path));
        #[cfg(not(windows))]
        let res = fs::remove_file(path);
        return res.map_err(|err| {
            ExtensionsError::InvalidConfig(format!("Failed to remove skill link: {err}"))
        });
    }
    let res = if meta.is_dir() {
        fs::remove_dir_all(path)
    } else {
        fs::remove_file(path)
    };
    res.map_err(|err| {
        ExtensionsError::InvalidConfig(format!("Failed to remove existing skill target: {err}"))
    })
}

/// Atomically installs a real directory copy of `src` into `dst` via a sibling temporary directory.
pub(crate) fn copy_directory_atomic(src: &Path, dst: &Path) -> Result<(), ExtensionsError> {
    let parent = dst
        .parent()
        .ok_or_else(|| ExtensionsError::InvalidConfig("Target directory has no parent".into()))?;
    fs::create_dir_all(parent).map_err(|err| {
        ExtensionsError::InvalidConfig(format!("Failed to create parent directory: {err}"))
    })?;

    let stage_dir = parent.join(format!(".pamu-skill-stage-{}", Uuid::new_v4().simple()));
    if let Err(err) = copy_directory_recursive(src, &stage_dir) {
        let _ = fs::remove_dir_all(&stage_dir);
        return Err(err);
    }

    let backup_dir = if fs::symlink_metadata(dst).is_ok() {
        let backup = parent.join(format!(".pamu-skill-prev-{}", Uuid::new_v4().simple()));
        if let Err(err) = rename_with_retry(dst, &backup) {
            let _ = fs::remove_dir_all(&stage_dir);
            return Err(ExtensionsError::InvalidConfig(format!(
                "Failed to stage existing skill directory: {err}"
            )));
        }
        Some(backup)
    } else {
        None
    };

    if let Err(err) = rename_with_retry(&stage_dir, dst) {
        let _ = fs::remove_dir_all(&stage_dir);
        if let Some(backup) = backup_dir {
            let _ = rename_with_retry(&backup, dst);
        }
        return Err(ExtensionsError::InvalidConfig(format!(
            "Failed to finalize skill directory replacement: {err}"
        )));
    }
    if let Some(backup) = backup_dir {
        let _ = remove_entry_no_follow(&backup);
    }
    Ok(())
}

/// Recursively copies regular files and subdirectories from `src` to `dst` without following symlinks.
fn copy_directory_recursive(src: &Path, dst: &Path) -> Result<(), ExtensionsError> {
    fs::create_dir_all(dst).map_err(|err| {
        ExtensionsError::InvalidConfig(format!("Failed to create skill directory: {err}"))
    })?;
    let read_dir = fs::read_dir(src).map_err(|err| {
        ExtensionsError::InvalidConfig(format!("Failed to read skill directory: {err}"))
    })?;
    for raw_entry in read_dir {
        let entry = raw_entry.map_err(|err| {
            ExtensionsError::InvalidConfig(format!("Failed to read skill entry: {err}"))
        })?;
        let src_path = entry.path();
        let meta = fs::symlink_metadata(&src_path).map_err(|err| {
            ExtensionsError::InvalidConfig(format!("Failed to inspect skill entry: {err}"))
        })?;
        if is_symlink_or_name_surrogate(&src_path, &meta).unwrap_or(true) {
            return Err(ExtensionsError::SkillUnsafePath(
                "Refusing to copy symlink or junction inside skill".into(),
            ));
        }
        let dst_path = dst.join(entry.file_name());
        if meta.is_dir() {
            copy_directory_recursive(&src_path, &dst_path)?;
        } else if meta.is_file() {
            fs::copy(&src_path, &dst_path).map_err(|err| {
                ExtensionsError::InvalidConfig(format!("Failed to copy skill file: {err}"))
            })?;
        }
    }
    Ok(())
}
