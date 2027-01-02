//! Allowlisted `SKILL.md` path resolution across workspace, home-relative (`~/...`), and
//! custom provider configuration root directories while blocking traversal and network/UNC targets.

use std::{
    ffi::OsStr,
    path::{Component, Path, PathBuf},
};

use pamu_platform::paths::{
    is_within_canonical_root, resolve_local_canonical_path, resolve_local_canonical_path_from_base,
    resolve_local_future_path,
};

use crate::extensions::ProviderConfigRoots;

use super::roots::{
    SkillRootSpec, USER_SKILL_ROOTS, WORKSPACE_SKILL_ROOTS, effective_user_roots_for_spec,
    join_relative_dir,
};

/// Resolves and canonicalizes a client-supplied skill path within allowlisted workspace or
/// home-relative `SKILL.md` roots matching `active_provider`.
pub fn resolve_verified_skill_path(
    execution_root: Option<&Path>,
    home_dir: Option<&Path>,
    raw_path: &str,
    active_provider: Option<&str>,
) -> Option<PathBuf> {
    let roots = ProviderConfigRoots::from_home(home_dir);
    resolve_verified_skill_path_with_roots(execution_root, &roots, raw_path, active_provider)
}

/// Resolves and canonicalizes a client-supplied skill path across workspace roots, home-relative
/// `~/...` roots, and absolute paths under configured `ProviderConfigRoots` matching `active_provider`.
pub fn resolve_verified_skill_path_with_roots(
    execution_root: Option<&Path>,
    roots: &ProviderConfigRoots,
    raw_path: &str,
    active_provider: Option<&str>,
) -> Option<PathBuf> {
    let trimmed = raw_path.trim();
    if trimmed.is_empty() || trimmed.contains('\0') {
        return None;
    }
    if !is_skill_md_filename(Path::new(trimmed)) {
        return None;
    }
    if let Some(user_rel) = trimmed.strip_prefix("~/") {
        if user_rel.contains('\\') {
            return None;
        }
        return resolve_home_relative_skill(roots, user_rel, active_provider);
    }
    let candidate = Path::new(trimmed);
    if candidate.is_absolute() {
        return resolve_absolute_user_skill(roots, candidate, active_provider);
    }
    if trimmed.contains('\\') {
        return None;
    }
    resolve_workspace_relative_skill(execution_root?, trimmed, active_provider)
}

/// Checks whether `path`'s basename is `SKILL.md` (case-insensitive on Windows NTFS).
fn is_skill_md_filename(path: &Path) -> bool {
    #[cfg(windows)]
    {
        path.file_name()
            .and_then(OsStr::to_str)
            .is_some_and(|name| name.eq_ignore_ascii_case("SKILL.md"))
    }
    #[cfg(not(windows))]
    {
        path.file_name() == Some(OsStr::new("SKILL.md"))
    }
}

/// Returns whether `spec` is recognized by `active_provider` (or accepts all when unspecified).
fn spec_matches_provider(spec: &SkillRootSpec, active_provider: Option<&str>) -> bool {
    active_provider.is_none_or(|provider| {
        spec.recognized_by.is_empty() || spec.recognized_by.contains(&provider)
    })
}

/// Rejects empty, `.`, and `..` path segments in slash-delimited relative paths.
fn has_valid_relative_segments(rel: &str) -> bool {
    !rel.is_empty()
        && !rel
            .split('/')
            .any(|part| part.is_empty() || part == "." || part == "..")
}

/// Resolves a `~/...` skill path strictly under `home_dir` and allowlisted `USER_SKILL_ROOTS`,
/// rejecting the home alias whenever an isolated custom provider root overrides that spec.
fn resolve_home_relative_skill(
    roots: &ProviderConfigRoots,
    rel: &str,
    active_provider: Option<&str>,
) -> Option<PathBuf> {
    if !has_valid_relative_segments(rel) {
        return None;
    }
    let spec = USER_SKILL_ROOTS.iter().find(|spec| {
        rel.strip_prefix(spec.relative_dir)
            .is_some_and(|rest| rest.starts_with('/'))
            && spec_matches_provider(spec, active_provider)
    })?;
    let (canonical_home, _) = resolve_local_canonical_path(roots.home_dir.as_deref()?).ok()?;
    let default_root = join_relative_dir(&canonical_home, spec.relative_dir);
    let (default_cmp, _) = resolve_local_future_path(&default_root).ok()?;
    let allows_default = effective_user_roots_for_spec(roots, Some(&canonical_home), spec)
        .into_iter()
        .any(|effective_root| {
            resolve_local_future_path(&effective_root)
                .ok()
                .is_some_and(|(effective_cmp, _)| {
                    is_within_canonical_root(&effective_cmp, &default_cmp)
                        && is_within_canonical_root(&default_cmp, &effective_cmp)
                })
        });
    if !allows_default {
        return None;
    }
    let (target, _) =
        resolve_local_canonical_path_from_base(&canonical_home, Path::new(rel)).ok()?;
    target.is_file().then_some(target)
}

/// Strips `root` from `candidate` lexically (case-insensitive on Windows) without expanding
/// symlinks, rejecting `..` segments and returning the non-empty relative tail.
fn strip_lexical_root_prefix(root: &Path, candidate: &Path) -> Option<PathBuf> {
    let mut root_iter = dunce::simplified(root)
        .components()
        .filter(|comp| !matches!(comp, Component::CurDir));
    let mut cand_iter = dunce::simplified(candidate)
        .components()
        .filter(|comp| !matches!(comp, Component::CurDir));
    for r_comp in &mut root_iter {
        let c_comp = cand_iter.next()?;
        if matches!(c_comp, Component::ParentDir) {
            return None;
        }
        #[cfg(windows)]
        let same = r_comp
            .as_os_str()
            .to_string_lossy()
            .eq_ignore_ascii_case(&c_comp.as_os_str().to_string_lossy());
        #[cfg(not(windows))]
        let same = r_comp == c_comp;
        if !same {
            return None;
        }
    }
    let mut tail = PathBuf::new();
    for comp in cand_iter {
        if matches!(comp, Component::ParentDir) {
            return None;
        }
        tail.push(comp.as_os_str());
    }
    (!tail.as_os_str().is_empty()).then_some(tail)
}

/// Resolves an absolute skill path strictly beneath one of `roots`'s allowlisted user skill roots
/// with platform-native case handling and symlink/UNC protection.
fn resolve_absolute_user_skill(
    roots: &ProviderConfigRoots,
    candidate: &Path,
    active_provider: Option<&str>,
) -> Option<PathBuf> {
    if !is_skill_md_filename(candidate)
        || candidate
            .components()
            .any(|comp| matches!(comp, Component::ParentDir))
    {
        return None;
    }
    let canonical_home = roots
        .home_dir
        .as_deref()
        .and_then(|home| resolve_local_canonical_path(home).ok().map(|(p, _)| p));
    let mut canonical_candidate_opt: Option<PathBuf> = None;
    for spec in USER_SKILL_ROOTS {
        if !spec_matches_provider(spec, active_provider) {
            continue;
        }
        for root in effective_user_roots_for_spec(roots, canonical_home.as_deref(), spec) {
            let Ok((canonical_root, _)) = resolve_local_canonical_path(&root) else {
                continue;
            };
            if let Some(rel) = strip_lexical_root_prefix(&root, candidate)
                .or_else(|| strip_lexical_root_prefix(&canonical_root, candidate))
                && let Ok((target, _)) =
                    resolve_local_canonical_path_from_base(&canonical_root, &rel)
                && target.is_file()
            {
                return Some(target);
            }
            let canonical_candidate = canonical_candidate_opt.get_or_insert_with(|| {
                resolve_local_canonical_path(candidate)
                    .ok()
                    .map(|(p, _)| p)
                    .unwrap_or_default()
            });
            if !canonical_candidate.as_os_str().is_empty()
                && canonical_candidate.is_file()
                && is_skill_md_filename(canonical_candidate)
                && is_within_canonical_root(&canonical_root, canonical_candidate)
            {
                return Some(canonical_candidate.clone());
            }
        }
    }
    None
}

/// Resolves a workspace-relative skill path strictly inside `execution_root` via read-only guard.
fn resolve_workspace_relative_skill(
    execution_root: &Path,
    rel: &str,
    active_provider: Option<&str>,
) -> Option<PathBuf> {
    if !has_valid_relative_segments(rel) {
        return None;
    }
    if !WORKSPACE_SKILL_ROOTS.iter().any(|spec| {
        rel.strip_prefix(spec.relative_dir)
            .is_some_and(|rest| rest.starts_with('/'))
            && spec_matches_provider(spec, active_provider)
    }) {
        return None;
    }
    let (canonical_exec, _) = resolve_local_canonical_path(execution_root).ok()?;
    let resolved = crate::workspace_files::validate::resolve_workspace_path_readonly(
        &canonical_exec,
        rel,
        false,
    )
    .ok()?;
    resolved
        .canonical_path
        .is_file()
        .then_some(resolved.canonical_path)
}
