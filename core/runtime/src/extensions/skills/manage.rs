//! Orchestration for canonical `.agents/skills` local import, explicit cross-CLI sync with
//! content-hash ownership verification, and safe OS Trash uninstall.

use std::{
    fs, io,
    path::{Path, PathBuf},
};

use pamu_platform::{
    fs_atomic::{BoundedFileReadError, read_bounded_regular_file},
    paths::{is_symlink_or_name_surrogate, is_within_canonical_root, resolve_local_canonical_path},
};

use crate::{
    ExtensionsError,
    extensions::{
        ImportLocalSkillResult, ProviderConfigRoots, SkillConflictEntry, SkillConflictReason,
        SkillManageScope, SkillMutationStatus, SkillSyncMethod, SkillSyncTargetOutcome,
        UninstallSkillResult,
    },
    support::now_epoch_millis,
};

use super::{
    hash::{hash_skill_directory, try_hash_skill_directory},
    import::{StagedSkillPackage, stage_local_skill_package, validate_skill_slug},
    manifest::{
        ManagedSkillRecord, ManagedSkillsManifest, ManagedSyncedTarget,
        load_managed_skills_manifest_for_write, normalize_manifest_path_key,
        save_managed_skills_manifest,
    },
    parse_skill_frontmatter,
    sync::{
        CLI_SKILL_SYNC_MATRIX, HostPlatform, ResolvedSyncTarget, SkillSyncStrategy,
        copy_directory_atomic, deploy_sync_target, find_recorded_target,
        inspect_sync_target_conflict, link_points_to_target, remove_entry_no_follow,
        resolve_sync_targets, verify_workspace_path_contained,
    },
};

/// Maximum `SKILL.md` bytes read during canonical skill frontmatter validation (64 KiB).
const MAX_CANONICAL_SKILL_MD_BYTES: u64 = 64 * 1024;

/// Imports a local folder or `.zip` archive into `.agents/skills` and syncs non-native CLIs.
pub fn import_local_skill_with_roots(
    source_path: &Path,
    scope: SkillManageScope,
    execution_root: Option<&Path>,
    roots: &ProviderConfigRoots,
    manifest_path: &Path,
    overwrite_conflicts: bool,
) -> Result<ImportLocalSkillResult, ExtensionsError> {
    import_local_skill_for_platform(
        source_path,
        scope,
        execution_root,
        roots,
        manifest_path,
        overwrite_conflicts,
        HostPlatform::current(),
    )
}

/// Platform-parameterized local skill import orchestrator enabling cross-platform matrix verification.
pub fn import_local_skill_for_platform(
    source_path: &Path,
    scope: SkillManageScope,
    execution_root: Option<&Path>,
    roots: &ProviderConfigRoots,
    manifest_path: &Path,
    overwrite_conflicts: bool,
    platform: HostPlatform,
) -> Result<ImportLocalSkillResult, ExtensionsError> {
    let scope_ctx = resolve_scope_context(scope, execution_root, roots)?;
    let staged = stage_local_skill_package(source_path)?;
    install_staged_skill_with_context(
        staged,
        scope_ctx,
        roots,
        manifest_path,
        overwrite_conflicts,
        platform,
    )
}

/// Installs an already-validated staged skill package into canonical `.agents/skills` and syncs
/// all non-native CLIs, sharing conflict detection and manifest persistence across local and remote installs.
pub(crate) fn install_staged_skill_for_platform(
    staged: StagedSkillPackage,
    scope: SkillManageScope,
    execution_root: Option<&Path>,
    roots: &ProviderConfigRoots,
    manifest_path: &Path,
    overwrite_conflicts: bool,
    platform: HostPlatform,
) -> Result<ImportLocalSkillResult, ExtensionsError> {
    let scope_ctx = resolve_scope_context(scope, execution_root, roots)?;
    install_staged_skill_with_context(
        staged,
        scope_ctx,
        roots,
        manifest_path,
        overwrite_conflicts,
        platform,
    )
}

/// Installs `staged` into the resolved canonical scope root, checks conflicts, syncs targets, and updates manifest.
fn install_staged_skill_with_context(
    staged: StagedSkillPackage,
    scope_ctx: SkillScopeContext,
    roots: &ProviderConfigRoots,
    manifest_path: &Path,
    overwrite_conflicts: bool,
    platform: HostPlatform,
) -> Result<ImportLocalSkillResult, ExtensionsError> {
    let scope = scope_ctx.scope;
    let ssot_target = scope_ctx.ssot_root.join(&staged.skill_slug);
    let targets = resolve_sync_targets(
        scope,
        &scope_ctx.canonical_base,
        roots,
        &staged.skill_slug,
        platform,
    );
    validate_workspace_boundaries(&scope_ctx, &ssot_target, &targets)?;
    let mut manifest = load_managed_skills_manifest_for_write(manifest_path)?;
    let canonical_display = scope_ctx.display_ssot_path(&staged.skill_slug);
    let existing_record = manifest
        .find(&scope_ctx.ssot_root, &staged.skill_slug)
        .cloned();
    let existing_ssot_hash = try_hash_skill_directory(&ssot_target);

    let mut conflicts = Vec::new();
    if let Some(ssot_conflict) = inspect_ssot_overwrite_conflict(
        &ssot_target,
        &canonical_display,
        existing_record.as_ref(),
        existing_ssot_hash.as_deref(),
    ) {
        conflicts.push(ssot_conflict);
    }
    for target in &targets {
        if let Some(conflict) = inspect_sync_target_conflict(
            target,
            &ssot_target,
            existing_record.as_ref(),
            existing_ssot_hash.as_deref(),
        ) {
            conflicts.push(conflict);
        }
    }

    if !conflicts.is_empty() && !overwrite_conflicts {
        return Ok(ImportLocalSkillResult {
            status: SkillMutationStatus::Conflict,
            skill_slug: staged.skill_slug,
            skill_name: staged.skill_name,
            scope,
            canonical_path: canonical_display,
            synced_targets: Vec::new(),
            conflicts,
        });
    }

    copy_directory_atomic(&staged.staged_root, &ssot_target)?;
    let (canonical_ssot, _) = resolve_local_canonical_path(&ssot_target).map_err(|_| {
        ExtensionsError::InvalidConfig("Failed to canonicalize installed skill directory".into())
    })?;
    if let Some(boundary) = scope_ctx.workspace_boundary()
        && !is_within_canonical_root(boundary, &canonical_ssot)
    {
        return Err(ExtensionsError::SkillUnsafePath(
            "Installed canonical skill directory escaped workspace root".into(),
        ));
    }

    let (synced_outcomes, managed_targets) = apply_sync_targets(
        &targets,
        &canonical_ssot,
        &staged.content_hash,
        scope_ctx.workspace_boundary(),
    )?;

    upsert_manifest_record(
        &mut manifest,
        manifest_path,
        scope,
        &scope_ctx.ssot_root,
        &staged.skill_slug,
        &staged.skill_name,
        &staged.content_hash,
        managed_targets,
    )?;

    Ok(ImportLocalSkillResult {
        status: SkillMutationStatus::Applied,
        skill_slug: staged.skill_slug,
        skill_name: staged.skill_name,
        scope,
        canonical_path: canonical_display,
        synced_targets: synced_outcomes,
        conflicts: Vec::new(),
    })
}

/// Syncs an existing canonical `.agents/skills/<slug>` directory to all non-native CLIs.
pub fn sync_canonical_skill_with_roots(
    skill_slug: &str,
    scope: SkillManageScope,
    execution_root: Option<&Path>,
    roots: &ProviderConfigRoots,
    manifest_path: &Path,
    overwrite_conflicts: bool,
) -> Result<ImportLocalSkillResult, ExtensionsError> {
    sync_canonical_skill_for_platform(
        skill_slug,
        scope,
        execution_root,
        roots,
        manifest_path,
        overwrite_conflicts,
        HostPlatform::current(),
    )
}

/// Platform-parameterized canonical skill sync orchestrator.
pub fn sync_canonical_skill_for_platform(
    skill_slug: &str,
    scope: SkillManageScope,
    execution_root: Option<&Path>,
    roots: &ProviderConfigRoots,
    manifest_path: &Path,
    overwrite_conflicts: bool,
    platform: HostPlatform,
) -> Result<ImportLocalSkillResult, ExtensionsError> {
    let slug = validate_skill_slug(skill_slug)?;
    let scope_ctx = resolve_scope_context(scope, execution_root, roots)?;
    let ssot_target = scope_ctx.ssot_root.join(&slug);
    let targets = resolve_sync_targets(scope, &scope_ctx.canonical_base, roots, &slug, platform);
    validate_workspace_boundaries(&scope_ctx, &ssot_target, &targets)?;
    let canonical_ssot = resolve_existing_ssot_dir(&scope_ctx, &ssot_target, &slug)?;
    let content_hash = hash_skill_directory(&canonical_ssot)?;
    let skill_name = read_validated_skill_name(&canonical_ssot, &slug)?;
    let canonical_display = scope_ctx.display_ssot_path(&slug);

    let mut manifest = load_managed_skills_manifest_for_write(manifest_path)?;
    let existing_record = manifest.find(&scope_ctx.ssot_root, &slug).cloned();

    let mut conflicts = Vec::new();
    for target in &targets {
        if let Some(conflict) = inspect_sync_target_conflict(
            target,
            &canonical_ssot,
            existing_record.as_ref(),
            Some(&content_hash),
        ) {
            conflicts.push(conflict);
        }
    }
    if !conflicts.is_empty() && !overwrite_conflicts {
        return Ok(ImportLocalSkillResult {
            status: SkillMutationStatus::Conflict,
            skill_slug: slug,
            skill_name,
            scope,
            canonical_path: canonical_display,
            synced_targets: Vec::new(),
            conflicts,
        });
    }

    let (synced_outcomes, managed_targets) = apply_sync_targets(
        &targets,
        &canonical_ssot,
        &content_hash,
        scope_ctx.workspace_boundary(),
    )?;

    upsert_manifest_record(
        &mut manifest,
        manifest_path,
        scope,
        &scope_ctx.ssot_root,
        &slug,
        &skill_name,
        &content_hash,
        managed_targets,
    )?;

    Ok(ImportLocalSkillResult {
        status: SkillMutationStatus::Applied,
        skill_slug: slug,
        skill_name,
        scope,
        canonical_path: canonical_display,
        synced_targets: synced_outcomes,
        conflicts: Vec::new(),
    })
}

/// Cleans up managed CLI sync targets and moves a canonical `.agents/skills/<slug>` directory to OS Trash.
pub fn uninstall_canonical_skill_with_roots(
    skill_slug: &str,
    scope: SkillManageScope,
    execution_root: Option<&Path>,
    roots: &ProviderConfigRoots,
    manifest_path: &Path,
    force: bool,
) -> Result<UninstallSkillResult, ExtensionsError> {
    uninstall_canonical_skill_for_platform(
        skill_slug,
        scope,
        execution_root,
        roots,
        manifest_path,
        force,
        HostPlatform::current(),
    )
}

/// Platform-parameterized canonical skill uninstall orchestrator using native OS Trash.
pub fn uninstall_canonical_skill_for_platform(
    skill_slug: &str,
    scope: SkillManageScope,
    execution_root: Option<&Path>,
    roots: &ProviderConfigRoots,
    manifest_path: &Path,
    force: bool,
    platform: HostPlatform,
) -> Result<UninstallSkillResult, ExtensionsError> {
    let slug = validate_skill_slug(skill_slug)?;
    let scope_ctx = resolve_scope_context(scope, execution_root, roots)?;
    let ssot_target = scope_ctx.ssot_root.join(&slug);
    let targets = resolve_sync_targets(scope, &scope_ctx.canonical_base, roots, &slug, platform);
    validate_workspace_boundaries(&scope_ctx, &ssot_target, &targets)?;
    let canonical_ssot = resolve_existing_ssot_dir(&scope_ctx, &ssot_target, &slug)?;
    let canonical_display = scope_ctx.display_ssot_path(&slug);

    let mut manifest = load_managed_skills_manifest_for_write(manifest_path)?;
    let existing_record = manifest.find(&scope_ctx.ssot_root, &slug).cloned();
    let current_ssot_hash = try_hash_skill_directory(&canonical_ssot);

    let conflicts = collect_uninstall_conflicts(
        &ssot_target,
        &canonical_display,
        existing_record.as_ref(),
        current_ssot_hash.as_deref(),
        &targets,
    );
    if !conflicts.is_empty() && !force {
        return Ok(UninstallSkillResult {
            status: SkillMutationStatus::Conflict,
            skill_slug: slug,
            scope,
            trashed_path: None,
            removed_targets: Vec::new(),
            skipped_targets: Vec::new(),
            conflicts,
        });
    }

    let (removed_targets, skipped_targets) = clean_sync_targets_on_uninstall(
        &targets,
        &canonical_ssot,
        existing_record.as_ref(),
        current_ssot_hash.as_deref(),
        force,
    )?;

    trash::delete(dunce::simplified(&canonical_ssot))
        .map_err(|err| ExtensionsError::SkillTrashFailed(err.to_string()))?;

    if manifest.remove(&scope_ctx.ssot_root, &slug) {
        save_managed_skills_manifest(manifest_path, &manifest)?;
    }

    Ok(UninstallSkillResult {
        status: SkillMutationStatus::Applied,
        skill_slug: slug,
        scope,
        trashed_path: Some(canonical_display),
        removed_targets,
        skipped_targets,
        conflicts: Vec::new(),
    })
}

/// Resolved scope paths anchoring canonical `.agents/skills` operations.
struct SkillScopeContext {
    scope: SkillManageScope,
    canonical_base: PathBuf,
    ssot_root: PathBuf,
}

impl SkillScopeContext {
    /// Formats a user-facing canonical path string for `slug`.
    fn display_ssot_path(&self, slug: &str) -> String {
        match self.scope {
            SkillManageScope::Workspace => format!(".agents/skills/{slug}"),
            SkillManageScope::UserGlobal => format!("~/.agents/skills/{slug}"),
        }
    }

    /// Returns the workspace root boundary for `Workspace` scope or `None` for `UserGlobal`.
    fn workspace_boundary(&self) -> Option<&Path> {
        (self.scope == SkillManageScope::Workspace).then_some(self.canonical_base.as_path())
    }
}

/// Verifies `.agents`, `.agents/skills`, `ssot_target`, and every CLI sync target path resolve
/// strictly inside `canonical_base` for `Workspace` scope before any mutation or deletion.
fn validate_workspace_boundaries(
    scope_ctx: &SkillScopeContext,
    ssot_target: &Path,
    targets: &[ResolvedSyncTarget],
) -> Result<(), ExtensionsError> {
    let Some(boundary) = scope_ctx.workspace_boundary() else {
        return Ok(());
    };
    verify_workspace_path_contained(boundary, ssot_target)?;
    for target in targets {
        verify_workspace_path_contained(boundary, &target.target_path)?;
    }
    Ok(())
}

/// Resolves and canonicalizes the scope base directory and `.agents/skills` SSOT root.
fn resolve_scope_context(
    scope: SkillManageScope,
    execution_root: Option<&Path>,
    roots: &ProviderConfigRoots,
) -> Result<SkillScopeContext, ExtensionsError> {
    let base = match scope {
        SkillManageScope::Workspace => execution_root.ok_or_else(|| {
            ExtensionsError::InvalidConfig(
                "Workspace scope requires a valid workspace execution root".into(),
            )
        })?,
        SkillManageScope::UserGlobal => roots.home_dir.as_deref().ok_or_else(|| {
            ExtensionsError::InvalidConfig("Unable to resolve user home directory".into())
        })?,
    };
    let (canonical_base, _) = resolve_local_canonical_path(base).map_err(|_| {
        ExtensionsError::SkillUnsafePath("Target skill scope root is unavailable or unsafe".into())
    })?;
    let ssot_root = canonical_base.join(".agents").join("skills");
    Ok(SkillScopeContext {
        scope,
        canonical_base,
        ssot_root,
    })
}

/// Checks whether overwriting an existing SSOT skill directory requires explicit user confirmation.
fn inspect_ssot_overwrite_conflict(
    ssot_target: &Path,
    display_path: &str,
    record: Option<&ManagedSkillRecord>,
    current_hash: Option<&str>,
) -> Option<SkillConflictEntry> {
    let meta = match fs::symlink_metadata(ssot_target) {
        Ok(meta) => meta,
        Err(err) if err.kind() == io::ErrorKind::NotFound => return None,
        Err(_) => {
            return Some(SkillConflictEntry {
                provider_id: None,
                display_path: display_path.to_string(),
                reason: SkillConflictReason::UnmanagedExisting,
            });
        }
    };
    if is_symlink_or_name_surrogate(ssot_target, &meta).unwrap_or(true) || !meta.is_dir() {
        return Some(SkillConflictEntry {
            provider_id: None,
            display_path: display_path.to_string(),
            reason: SkillConflictReason::UnmanagedExisting,
        });
    }
    let Some(rec) = record else {
        return Some(SkillConflictEntry {
            provider_id: None,
            display_path: display_path.to_string(),
            reason: SkillConflictReason::UnmanagedExisting,
        });
    };
    if current_hash != Some(rec.content_hash.as_str()) {
        return Some(SkillConflictEntry {
            provider_id: None,
            display_path: display_path.to_string(),
            reason: SkillConflictReason::LocallyModified,
        });
    }
    None
}

/// Validates that an existing SSOT directory is present and contained inside `ssot_root`
/// (and strictly inside `scope_ctx.canonical_base` for `Workspace` scope).
fn resolve_existing_ssot_dir(
    scope_ctx: &SkillScopeContext,
    ssot_target: &Path,
    slug: &str,
) -> Result<PathBuf, ExtensionsError> {
    if let Some(boundary) = scope_ctx.workspace_boundary() {
        verify_workspace_path_contained(boundary, ssot_target)?;
    }
    let meta = fs::symlink_metadata(ssot_target)
        .map_err(|_| ExtensionsError::SkillNotFound(slug.to_string()))?;
    if is_symlink_or_name_surrogate(ssot_target, &meta).unwrap_or(true) || !meta.is_dir() {
        return Err(ExtensionsError::SkillUnsafePath(format!(
            "Canonical skill path must be a real directory: {slug}"
        )));
    }
    let (canonical_root, _) = resolve_local_canonical_path(&scope_ctx.ssot_root)
        .map_err(|_| ExtensionsError::SkillNotFound(slug.to_string()))?;
    let (canonical_target, _) = resolve_local_canonical_path(ssot_target)
        .map_err(|_| ExtensionsError::SkillNotFound(slug.to_string()))?;
    if !is_within_canonical_root(&canonical_root, &canonical_target) {
        return Err(ExtensionsError::SkillUnsafePath(format!(
            "Canonical skill path escaped .agents/skills: {slug}"
        )));
    }
    if let Some(boundary) = scope_ctx.workspace_boundary()
        && (!is_within_canonical_root(boundary, &canonical_root)
            || !is_within_canonical_root(boundary, &canonical_target))
    {
        return Err(ExtensionsError::SkillUnsafePath(format!(
            "Canonical skill path escaped workspace root: {slug}"
        )));
    }
    Ok(canonical_target)
}

/// Reads and parses `SKILL.md` inside an existing canonical skill directory without following
/// symlinks or exceeding the bounded 64 KiB validation cap.
fn read_validated_skill_name(
    canonical_ssot: &Path,
    fallback_slug: &str,
) -> Result<String, ExtensionsError> {
    let skill_md_path = canonical_ssot.join("SKILL.md");
    let raw =
        read_bounded_regular_file(&skill_md_path, MAX_CANONICAL_SKILL_MD_BYTES).map_err(|err| {
            match err {
                BoundedFileReadError::NotRegularFile => ExtensionsError::SkillUnsafePath(
                    "SKILL.md must be a regular non-symlink file".into(),
                ),
                BoundedFileReadError::TooLarge => ExtensionsError::SkillPackageInvalid(
                    "SKILL.md exceeds the 64 KiB metadata validation cap".into(),
                ),
                BoundedFileReadError::Io(io_err) => {
                    ExtensionsError::SkillPackageInvalid(format!("Cannot read SKILL.md: {io_err}"))
                }
            }
        })?;
    let content = String::from_utf8(raw).map_err(|_| {
        ExtensionsError::SkillPackageInvalid("SKILL.md must be valid UTF-8 text".into())
    })?;
    let parsed = parse_skill_frontmatter(&content, fallback_slug)
        .map_err(ExtensionsError::SkillPackageInvalid)?;
    Ok(parsed.name)
}

/// Deploys all non-native targets and records skipped native-`.agents/skills` CLIs in matrix order.
fn apply_sync_targets(
    targets: &[ResolvedSyncTarget],
    canonical_ssot: &Path,
    content_hash: &str,
    workspace_boundary: Option<&Path>,
) -> Result<(Vec<SkillSyncTargetOutcome>, Vec<ManagedSyncedTarget>), ExtensionsError> {
    let mut outcomes = Vec::with_capacity(CLI_SKILL_SYNC_MATRIX.len());
    let mut managed_targets = Vec::with_capacity(targets.len());

    for spec in CLI_SKILL_SYNC_MATRIX {
        if spec.strategy == SkillSyncStrategy::NativeAgentsDir {
            outcomes.push(SkillSyncTargetOutcome {
                provider_id: spec.provider_id.to_string(),
                method: SkillSyncMethod::Native,
                display_path: None,
            });
            continue;
        }
        let Some(target) = targets.iter().find(|t| t.provider_id == spec.provider_id) else {
            continue;
        };
        let method = deploy_sync_target(target, canonical_ssot, workspace_boundary)?;
        outcomes.push(SkillSyncTargetOutcome {
            provider_id: target.provider_id.to_string(),
            method,
            display_path: Some(target.display_path.clone()),
        });
        managed_targets.push(ManagedSyncedTarget {
            provider_id: target.provider_id.to_string(),
            target_path: normalize_manifest_path_key(&target.target_path),
            method,
            content_hash: content_hash.to_string(),
        });
    }
    Ok((outcomes, managed_targets))
}

/// Collects SSOT and managed-copy conflicts before uninstalling a canonical skill.
fn collect_uninstall_conflicts(
    ssot_target: &Path,
    canonical_display: &str,
    record: Option<&ManagedSkillRecord>,
    current_ssot_hash: Option<&str>,
    targets: &[ResolvedSyncTarget],
) -> Vec<SkillConflictEntry> {
    let mut conflicts = Vec::new();
    if let Some(ssot_conflict) =
        inspect_ssot_overwrite_conflict(ssot_target, canonical_display, record, current_ssot_hash)
    {
        conflicts.push(ssot_conflict);
    }
    for target in targets {
        if !target.uses_real_copy {
            continue;
        }
        let Some(rec_target) = find_recorded_target(record, target) else {
            continue;
        };
        let Ok(meta) = fs::symlink_metadata(&target.target_path) else {
            continue;
        };
        if !meta.is_dir()
            || is_symlink_or_name_surrogate(&target.target_path, &meta).unwrap_or(true)
        {
            continue;
        }
        let current_hash = try_hash_skill_directory(&target.target_path);
        let matches_rec = current_hash.as_deref() == Some(rec_target.content_hash.as_str());
        let matches_ssot =
            current_ssot_hash.is_some() && current_hash.as_deref() == current_ssot_hash;
        if !matches_rec && !matches_ssot {
            conflicts.push(SkillConflictEntry {
                provider_id: Some(target.provider_id.to_string()),
                display_path: target.display_path.clone(),
                reason: SkillConflictReason::LocallyModified,
            });
        }
    }
    conflicts
}

/// Removes managed sync links/copies during uninstall while preserving unmanaged external targets.
fn clean_sync_targets_on_uninstall(
    targets: &[ResolvedSyncTarget],
    canonical_ssot: &Path,
    record: Option<&ManagedSkillRecord>,
    current_ssot_hash: Option<&str>,
    force: bool,
) -> Result<(Vec<String>, Vec<String>), ExtensionsError> {
    let mut removed = Vec::new();
    let mut skipped = Vec::new();
    for target in targets {
        let meta = match fs::symlink_metadata(&target.target_path) {
            Ok(meta) => meta,
            Err(err) if err.kind() == io::ErrorKind::NotFound => continue,
            Err(_) => {
                skipped.push(target.display_path.clone());
                continue;
            }
        };
        if link_points_to_target(&target.target_path, &meta, canonical_ssot) {
            remove_entry_no_follow(&target.target_path)?;
            removed.push(target.display_path.clone());
            continue;
        }
        if target.uses_real_copy
            && meta.is_dir()
            && !is_symlink_or_name_surrogate(&target.target_path, &meta).unwrap_or(true)
            && let Some(rec_target) = find_recorded_target(record, target)
        {
            let current_hash = try_hash_skill_directory(&target.target_path);
            let unmodified = current_hash.as_deref() == Some(rec_target.content_hash.as_str())
                || (current_ssot_hash.is_some() && current_hash.as_deref() == current_ssot_hash);
            if unmodified {
                remove_entry_no_follow(&target.target_path)?;
                removed.push(target.display_path.clone());
                continue;
            }
            if force {
                trash::delete(dunce::simplified(&target.target_path))
                    .map_err(|err| ExtensionsError::SkillTrashFailed(err.to_string()))?;
                removed.push(target.display_path.clone());
                continue;
            }
        }
        skipped.push(target.display_path.clone());
    }
    Ok((removed, skipped))
}

/// Upserts one managed skill ownership record into `manifest` and persists it atomically.
#[expect(
    clippy::too_many_arguments,
    reason = "internal helper bundling validated skill fields for one atomic manifest upsert"
)]
fn upsert_manifest_record(
    manifest: &mut ManagedSkillsManifest,
    manifest_path: &Path,
    scope: SkillManageScope,
    ssot_root: &Path,
    slug: &str,
    name: &str,
    content_hash: &str,
    synced_targets: Vec<ManagedSyncedTarget>,
) -> Result<(), ExtensionsError> {
    manifest.upsert(ManagedSkillRecord {
        scope,
        scope_root: normalize_manifest_path_key(ssot_root),
        slug: slug.to_string(),
        name: name.to_string(),
        content_hash: content_hash.to_string(),
        synced_targets,
        updated_at: now_epoch_millis(),
    });
    save_managed_skills_manifest(manifest_path, manifest)
}
