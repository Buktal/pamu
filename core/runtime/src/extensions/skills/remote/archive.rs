//! Remote repository `.zip` prefix selection bridging downloaded GitHub/GitLab archives into
//! Pamu's unified bounded skill staging pipeline (`import.rs`).

use std::path::Path;

use crate::ExtensionsError;

use crate::extensions::skills::import::{
    StagedSkillPackage, ValidatedZipEntry, is_skill_md_name,
    stage_zip_archive_with_prefix_selector, strip_zip_prefix,
};

/// Validates and stages a downloaded remote repository `.zip` archive into an ephemeral folder,
/// selecting either the explicit subpath, matching `skill_id_hint`, or single repo skill root
/// while enforcing all size, file-count, depth, symlink, traversal, and `SKILL.md` bounds.
pub(crate) fn stage_remote_zip_skill_package(
    archive_path: &Path,
    subpath: Option<&[String]>,
    skill_id_hint: Option<&str>,
    fallback_name: &str,
) -> Result<StagedSkillPackage, ExtensionsError> {
    stage_zip_archive_with_prefix_selector(archive_path, false, |entries| {
        let prefix = resolve_remote_zip_prefix(entries, subpath, skill_id_hint)?;
        let fallback = prefix
            .last()
            .cloned()
            .or_else(|| skill_id_hint.map(str::to_string))
            .unwrap_or_else(|| fallback_name.to_string());
        Ok((prefix, fallback))
    })
}

/// Resolves the target skill directory prefix inside a downloaded GitHub/GitLab repository archive.
fn resolve_remote_zip_prefix(
    entries: &[ValidatedZipEntry],
    subpath: Option<&[String]>,
    skill_id_hint: Option<&str>,
) -> Result<Vec<String>, ExtensionsError> {
    let repo_wrapper = detect_repo_wrapper_prefix(entries);
    if let Some(parts) = subpath
        && !parts.is_empty()
    {
        if let Some(wrapper) = &repo_wrapper {
            let mut candidate = vec![wrapper.clone()];
            candidate.extend(parts.iter().cloned());
            if has_skill_md_at_prefix(entries, &candidate) {
                return Ok(candidate);
            }
        }
        if has_skill_md_at_prefix(entries, parts) {
            return Ok(parts.to_vec());
        }
        return Err(ExtensionsError::SkillPackageInvalid(
            "Specified skill subpath does not contain a SKILL.md".into(),
        ));
    }

    let base: Vec<String> = repo_wrapper.into_iter().collect();
    if let Some(hint) = skill_id_hint.map(str::trim).filter(|s| !s.is_empty()) {
        if let Some(matched) = find_skill_prefix_by_hint(entries, &base, hint) {
            return Ok(matched);
        }
        if has_skill_md_at_prefix(entries, &base) {
            return Ok(base);
        }
        return Err(ExtensionsError::SkillPackageInvalid(format!(
            "Skill '{hint}' was not found inside the repository archive"
        )));
    }

    if has_skill_md_at_prefix(entries, &base) {
        return Ok(base);
    }
    let mut skill_dirs = collect_skill_prefixes_under(entries, &base);
    match skill_dirs.len() {
        1 => Ok(skill_dirs.remove(0)),
        0 => Err(ExtensionsError::SkillPackageInvalid(
            "Skill archive is missing a root SKILL.md".into(),
        )),
        _ => Err(ExtensionsError::SkillPackageInvalid(
            "Repository contains multiple skills; specify a skill subpath".into(),
        )),
    }
}

/// Detects the single top-level repository wrapper folder produced by GitHub/GitLab zip archives.
fn detect_repo_wrapper_prefix(entries: &[ValidatedZipEntry]) -> Option<String> {
    let has_top_level_file = entries.iter().any(|e| !e.is_dir && e.segments.len() == 1);
    if has_top_level_file {
        return None;
    }
    let first_top = entries.first()?.segments.first()?.as_str();
    entries
        .iter()
        .all(|e| e.segments.first().map(String::as_str) == Some(first_top))
        .then(|| first_top.to_string())
}

/// Returns whether `entries` contains a regular `SKILL.md` directly under `prefix`.
fn has_skill_md_at_prefix(entries: &[ValidatedZipEntry], prefix: &[String]) -> bool {
    entries.iter().any(|e| {
        !e.is_dir
            && strip_zip_prefix(&e.segments, prefix)
                .is_some_and(|rel| rel.len() == 1 && is_skill_md_name(&rel[0]))
    })
}

/// Collects all distinct directory prefixes containing `SKILL.md` under `base`, sorted deterministically.
fn collect_skill_prefixes_under(
    entries: &[ValidatedZipEntry],
    base: &[String],
) -> Vec<Vec<String>> {
    let mut prefixes = Vec::new();
    for entry in entries {
        if entry.is_dir {
            continue;
        }
        let Some(rel) = strip_zip_prefix(&entry.segments, base) else {
            continue;
        };
        if rel.last().is_some_and(|name| is_skill_md_name(name)) {
            let mut full = base.to_vec();
            full.extend(rel[..rel.len() - 1].iter().cloned());
            if !prefixes.contains(&full) {
                prefixes.push(full);
            }
        }
    }
    prefixes.sort_by(|a, b| a.len().cmp(&b.len()).then_with(|| a.cmp(b)));
    prefixes
}

/// Locates a skill directory under `base` matching `hint` via standard skill layouts or folder name.
fn find_skill_prefix_by_hint(
    entries: &[ValidatedZipEntry],
    base: &[String],
    hint: &str,
) -> Option<Vec<String>> {
    let standard_candidates: &[&[&str]] = &[
        &[hint],
        &["skills", hint],
        &[".agents", "skills", hint],
        &[".claude", "skills", hint],
    ];
    for rel_parts in standard_candidates {
        let mut candidate = base.to_vec();
        candidate.extend(rel_parts.iter().map(|s| (*s).to_string()));
        if has_skill_md_at_prefix(entries, &candidate) {
            return Some(candidate);
        }
    }
    collect_skill_prefixes_under(entries, base)
        .into_iter()
        .find(|prefix| {
            prefix
                .last()
                .is_some_and(|seg| seg.eq_ignore_ascii_case(hint))
        })
}
