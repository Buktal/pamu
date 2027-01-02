//! Allowlisted user-global project rule path descriptors and client-supplied path validation
//! across default `~/...` locations and configured `ProviderConfigRoots` while blocking traversal,
//! non-allowlisted filenames, and network/UNC targets.

use std::path::{Component, Path, PathBuf};

use pamu_platform::paths::{resolve_local_canonical_path, resolve_local_canonical_path_from_base};

use crate::extensions::ProviderConfigRoots;

/// Canonical home-relative paths of allowlisted user-global project rule files.
pub const USER_GLOBAL_RULE_RELATIVE_PATHS: &[&str] = &[
    ".claude/CLAUDE.md",
    ".codex/AGENTS.md",
    ".codex/AGENTS.override.md",
    ".config/opencode/AGENTS.md",
    ".pi/agent/AGENTS.md",
    ".gemini/GEMINI.md",
];

/// Builds the ordered `(base_dir, file_name, home_relative_path, recognized_by)` table of
/// user-global rule files for `roots` (shared by discovery and external-editor path validation).
pub(super) fn user_global_rule_candidates(
    roots: &ProviderConfigRoots,
) -> Vec<(
    Option<PathBuf>,
    &'static str,
    &'static str,
    &'static [&'static str],
)> {
    vec![
        (
            roots.effective_claude_dir(),
            "CLAUDE.md",
            USER_GLOBAL_RULE_RELATIVE_PATHS[0],
            &["claude"],
        ),
        (
            roots.effective_codex_dir(),
            "AGENTS.md",
            USER_GLOBAL_RULE_RELATIVE_PATHS[1],
            &["codex"],
        ),
        (
            roots.effective_codex_dir(),
            "AGENTS.override.md",
            USER_GLOBAL_RULE_RELATIVE_PATHS[2],
            &["codex"],
        ),
        (
            roots.effective_opencode_dir(),
            "AGENTS.md",
            USER_GLOBAL_RULE_RELATIVE_PATHS[3],
            &["opencode"],
        ),
        (
            roots.effective_pi_agent_dir(),
            "AGENTS.md",
            USER_GLOBAL_RULE_RELATIVE_PATHS[4],
            &["pi"],
        ),
        (
            roots
                .antigravity_profile_dir
                .clone()
                .or_else(|| roots.home_dir.as_ref().map(|h| h.join(".gemini"))),
            "GEMINI.md",
            USER_GLOBAL_RULE_RELATIVE_PATHS[5],
            &["antigravity", "acp"],
        ),
    ]
}

/// Resolves and canonicalizes a client-supplied user-global rule path (`~/...` or absolute path
/// under configured `ProviderConfigRoots`), permitting safe local non-network symlinks while
/// rejecting path traversal, non-allowlisted paths, and UNC/network escapes.
pub fn resolve_verified_user_rule_path_with_roots(
    roots: &ProviderConfigRoots,
    raw_path: &str,
) -> Option<PathBuf> {
    let trimmed = raw_path.trim();
    if trimmed.is_empty() || trimmed.contains('\0') {
        return None;
    }

    let candidates = expand_rule_candidates(roots, trimmed)?;
    for (base_opt, file_name, _, _) in user_global_rule_candidates(roots) {
        let Some(base_dir) = base_opt else {
            continue;
        };
        let Ok((canonical_base, _)) = resolve_local_canonical_path(&base_dir) else {
            continue;
        };
        let raw_expected = base_dir.join(file_name);
        let canonical_expected = canonical_base.join(file_name);
        let matched = candidates.iter().any(|candidate| {
            paths_lexically_equal(candidate, &raw_expected)
                || paths_lexically_equal(candidate, &canonical_expected)
        });
        if !matched {
            continue;
        }
        let Ok((target, _)) =
            resolve_local_canonical_path_from_base(&canonical_base, Path::new(file_name))
        else {
            continue;
        };
        if target.is_file() {
            return Some(target);
        }
    }
    None
}

/// Expands a validated `~/...` or absolute rule path into candidate paths for root matching.
fn expand_rule_candidates(roots: &ProviderConfigRoots, trimmed: &str) -> Option<Vec<PathBuf>> {
    if let Some(rel) = trimmed.strip_prefix("~/") {
        if rel.is_empty()
            || rel.contains('\\')
            || rel
                .split('/')
                .any(|part| part.is_empty() || part == "." || part == "..")
        {
            return None;
        }
        let raw_home = roots.home_dir.as_deref()?;
        let (canonical_home, _) = resolve_local_canonical_path(raw_home).ok()?;
        let mut out = vec![join_slash_relative(raw_home, rel)];
        let canonical_candidate = join_slash_relative(&canonical_home, rel);
        if !out.contains(&canonical_candidate) {
            out.push(canonical_candidate);
        }
        return Some(out);
    }

    let path = Path::new(trimmed);
    if !path.is_absolute()
        || path
            .components()
            .any(|comp| matches!(comp, Component::ParentDir))
    {
        return None;
    }
    Some(vec![path.to_path_buf()])
}

/// Joins a validated slash-delimited relative path onto `base`.
fn join_slash_relative(base: &Path, rel: &str) -> PathBuf {
    let mut joined = base.to_path_buf();
    for seg in rel.split('/') {
        joined.push(seg);
    }
    joined
}

/// Compares two paths lexically without expanding symlinks (case-insensitive on Windows),
/// rejecting `..` components and ignoring redundant `.` segments.
fn paths_lexically_equal(lhs: &Path, rhs: &Path) -> bool {
    let mut lhs_iter = dunce::simplified(lhs)
        .components()
        .filter(|comp| !matches!(comp, Component::CurDir));
    let mut rhs_iter = dunce::simplified(rhs)
        .components()
        .filter(|comp| !matches!(comp, Component::CurDir));
    loop {
        match (lhs_iter.next(), rhs_iter.next()) {
            (None, None) => return true,
            (Some(a), Some(b)) => {
                if matches!(a, Component::ParentDir) || matches!(b, Component::ParentDir) {
                    return false;
                }
                #[cfg(windows)]
                let same = a
                    .as_os_str()
                    .to_string_lossy()
                    .eq_ignore_ascii_case(&b.as_os_str().to_string_lossy());
                #[cfg(not(windows))]
                let same = a == b;
                if !same {
                    return false;
                }
            }
            _ => return false,
        }
    }
}
