//! Submodule presence detection for managed worktrees: fast `.gitmodules`/admin-dir inspection
//! for worktree listing and strict full-index `160000` gitlink fallback for destructive removal.

use std::{
    fs,
    path::{Component, Path},
};

use crate::git::cli::{DEFAULT_GIT_METADATA_MAX_BYTES, GitCli};

/// Detects initialized submodules for worktree listing without scanning the full Git index:
/// checks `<admin_dir>/modules` first, then inspects safe relative paths declared in `.gitmodules`.
pub(crate) fn detect_initialized_submodules(worktree_root: &Path, admin_dir: &Path) -> bool {
    if admin_dir.join("modules").exists() {
        return true;
    }
    let Ok(contents) = fs::read_to_string(worktree_root.join(".gitmodules")) else {
        return false;
    };
    parse_gitmodules_paths(&contents).into_iter().any(|rel| {
        let rel_path = Path::new(&rel);
        is_safe_relative_submodule_path(rel_path)
            && worktree_root.join(rel_path).join(".git").exists()
    })
}

/// Strictly detects initialized submodules for destructive removal safety, falling back to a full
/// `git ls-files --stage -z` gitlink (`160000`) scan so bare gitlinks without `.gitmodules` fail closed.
pub(crate) fn detect_initialized_submodules_strict(
    cli: &GitCli,
    worktree_root: &Path,
    admin_dir: &Path,
) -> bool {
    if detect_initialized_submodules(worktree_root, admin_dir) {
        return true;
    }
    let dot_git = worktree_root.join(".git");
    let git_dir_str = dot_git.to_string_lossy().into_owned();
    let work_tree_str = worktree_root.to_string_lossy().into_owned();
    let extra_env = [
        ("GIT_DIR", git_dir_str.as_str()),
        ("GIT_WORK_TREE", work_tree_str.as_str()),
    ];
    let Ok(output) = cli.run(
        worktree_root,
        &["ls-files", "--stage", "-z"],
        &extra_env,
        DEFAULT_GIT_METADATA_MAX_BYTES,
        None,
    ) else {
        return false;
    };
    if !output.succeeded() {
        return false;
    }
    for record in output.stdout.split(|&b| b == 0) {
        if !record.starts_with(b"160000 ") {
            continue;
        }
        if let Some(tab_pos) = record.iter().position(|&b| b == b'\t') {
            let rel = String::from_utf8_lossy(&record[tab_pos + 1..]);
            if worktree_root.join(rel.as_ref()).join(".git").exists() {
                return true;
            }
        }
    }
    false
}

/// Returns whether a `.gitmodules` path stays strictly inside the worktree root without traversal.
fn is_safe_relative_submodule_path(rel_path: &Path) -> bool {
    rel_path.is_relative()
        && rel_path
            .components()
            .all(|component| matches!(component, Component::Normal(_) | Component::CurDir))
}

/// Extracts declared `path` values from `[submodule ...]` sections of a `.gitmodules` file.
pub(super) fn parse_gitmodules_paths(contents: &str) -> Vec<String> {
    let mut paths = Vec::new();
    let mut in_submodule = false;
    for raw_line in contents.lines() {
        let mut line = raw_line.trim();
        if line.is_empty() || line.starts_with('#') || line.starts_with(';') {
            continue;
        }
        if let Some(header) = line.strip_prefix('[') {
            let Some((section, rest)) = header.split_once(']') else {
                continue;
            };
            in_submodule = is_submodule_section_header(section.trim());
            line = rest.trim();
            if line.is_empty() || line.starts_with('#') || line.starts_with(';') {
                continue;
            }
        }
        if !in_submodule {
            continue;
        }
        if let Some((key, value)) = line.split_once('=')
            && key.trim().eq_ignore_ascii_case("path")
        {
            let parsed = parse_git_config_value(value);
            if !parsed.is_empty() {
                paths.push(parsed);
            }
        }
    }
    paths
}

/// Returns whether a Git config section header targets `submodule` (e.g. `submodule "libs/sub"`).
fn is_submodule_section_header(section: &str) -> bool {
    const PREFIX: &str = "submodule";
    section.len() >= PREFIX.len()
        && section[..PREFIX.len()].eq_ignore_ascii_case(PREFIX)
        && section
            .as_bytes()
            .get(PREFIX.len())
            .is_none_or(|b| b.is_ascii_whitespace() || *b == b'"')
}

/// Decodes one Git config value, handling double-quoted escapes and stripping unquoted comments.
fn parse_git_config_value(raw: &str) -> String {
    let mut out = String::new();
    let mut chars = raw.trim().chars();
    let mut in_quotes = false;
    while let Some(ch) = chars.next() {
        match ch {
            '"' => in_quotes = !in_quotes,
            '\\' if in_quotes => match chars.next() {
                Some('n') => out.push('\n'),
                Some('t') => out.push('\t'),
                Some('b') => out.push('\x08'),
                Some(escaped) => out.push(escaped),
                None => break,
            },
            '#' | ';' if !in_quotes => break,
            _ => out.push(ch),
        }
    }
    if in_quotes {
        out
    } else {
        out.trim_end().to_string()
    }
}
