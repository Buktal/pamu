//! Bounded `.worktreeinclude` local ignored-file copying and `.pamu/worktree-setup.json`
//! setup command discovery for newly created managed Git worktrees.

use std::{
    fs::{self, OpenOptions},
    io::{self, Read},
    path::{Component, Path},
};

use ignore::{WalkBuilder, overrides::OverrideBuilder};
use serde::Deserialize;

use crate::{
    support::fs_atomic::is_symlink_or_reparse_point,
    workspace_files::validate::is_git_metadata_name,
};

/// Maximum `.worktreeinclude` file size read from the source repository root (64 KiB).
const MAX_WORKTREE_INCLUDE_SPEC_BYTES: u64 = 64 * 1024;
/// Maximum pattern lines parsed from `.worktreeinclude`.
const MAX_WORKTREE_INCLUDE_RULES: usize = 256;
/// Maximum local files copied per newly created worktree.
pub(crate) const MAX_WORKTREE_INCLUDE_FILES: usize = 64;
/// Maximum total bytes copied per newly created worktree (16 MiB).
pub(crate) const MAX_WORKTREE_INCLUDE_BYTES: u64 = 16 * 1024 * 1024;
/// Maximum `.pamu/worktree-setup.json` config file size (16 KiB).
const MAX_SETUP_CONFIG_BYTES: u64 = 16 * 1024;
/// Maximum accepted length for a discovered worktree setup command.
const MAX_SETUP_COMMAND_CHARS: usize = 2048;

/// Optional repository-local worktree setup descriptor stored at `.pamu/worktree-setup.json`.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct WorktreeSetupConfig {
    setup_command: Option<String>,
}

/// Returns whether every existing ancestor along `rel` inside `root` is free of symlinks and junctions.
fn has_symlink_or_reparse_ancestor(root: &Path, rel: &Path) -> bool {
    let mut current = root.to_path_buf();
    for component in rel.components() {
        current.push(component.as_os_str());
        match fs::symlink_metadata(&current) {
            Ok(meta) => {
                if is_symlink_or_reparse_point(&meta) {
                    return true;
                }
            }
            Err(err) if err.kind() == io::ErrorKind::NotFound => break,
            Err(_) => return true,
        }
    }
    false
}

/// Returns whether a relative path stays strictly inside its root without parent-dir traversal or `.git` segments.
fn is_safe_relative_worktree_path(rel: &Path) -> bool {
    let mut components = rel.components().peekable();
    if components.peek().is_none() {
        return false;
    }
    for component in components {
        match component {
            Component::Normal(part) => {
                if part.to_str().is_none_or(is_git_metadata_name) {
                    return false;
                }
            }
            _ => return false,
        }
    }
    true
}

/// Parses `.worktreeinclude` glob rules from `source_repo_root`, returning `None` when absent or empty.
fn read_worktree_include_rules(source_repo_root: &Path) -> Option<Vec<String>> {
    let spec_path = source_repo_root.join(".worktreeinclude");
    let meta = fs::symlink_metadata(&spec_path).ok()?;
    if !meta.file_type().is_file() || meta.len() > MAX_WORKTREE_INCLUDE_SPEC_BYTES {
        return None;
    }
    let raw = fs::read_to_string(&spec_path).ok()?;
    let rules: Vec<String> = raw
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty() && !line.starts_with('#'))
        .take(MAX_WORKTREE_INCLUDE_RULES)
        .map(str::to_string)
        .collect();
    (!rules.is_empty()).then_some(rules)
}

/// Heavy build/dependency directories pruned during `.worktreeinclude` traversal unless explicitly referenced by a rule.
const PRUNED_HEAVY_DIRS: &[&str] = &[
    ".git",
    ".hg",
    ".svn",
    "node_modules",
    "target",
    ".next",
    ".turbo",
    ".venv",
    "__pycache__",
];

/// Collects heavy directory names explicitly opted into by positive `.worktreeinclude` rules.
fn collect_explicit_pruned_dirs(rules: &[String]) -> Vec<&'static str> {
    PRUNED_HEAVY_DIRS
        .iter()
        .copied()
        .filter(|dir| {
            *dir != ".git"
                && rules.iter().any(|rule| {
                    !rule.starts_with('!')
                        && rule
                            .trim_start_matches("./")
                            .split('/')
                            .any(|seg| seg == *dir)
                })
        })
        .collect()
}

/// Copies bounded, symlink-free local files matching `.worktreeinclude` from `source_repo_root`
/// into `worktree_root` without overwriting files already checked out by Git.
pub(crate) fn copy_worktree_included_files(
    source_repo_root: &Path,
    worktree_root: &Path,
) -> Vec<String> {
    let Some(rules) = read_worktree_include_rules(source_repo_root) else {
        return Vec::new();
    };

    let mut override_builder = OverrideBuilder::new(source_repo_root);
    // Exclude `.git` unconditionally before applying positive user include patterns.
    let _ = override_builder.add("!.git/**");
    for rule in &rules {
        let normalized = if let Some(rest) = rule.strip_prefix('!') {
            format!("!{}", rest.trim_start_matches("./"))
        } else {
            rule.trim_start_matches("./").to_string()
        };
        if !normalized.is_empty() && normalized != "!" {
            let _ = override_builder.add(&normalized);
            if normalized.ends_with('/') {
                let _ = override_builder.add(&format!("{normalized}**"));
            }
        }
    }
    let Ok(overrides) = override_builder.build() else {
        return Vec::new();
    };

    let Ok(canonical_worktree_root) = dunce::canonicalize(worktree_root) else {
        return Vec::new();
    };
    let explicit_pruned = collect_explicit_pruned_dirs(&rules);
    let walker = WalkBuilder::new(source_repo_root)
        .standard_filters(false)
        .hidden(false)
        .follow_links(false)
        .overrides(overrides)
        .filter_entry(move |entry| {
            if entry.depth() == 0 {
                return true;
            }
            if entry.path_is_symlink() {
                return false;
            }
            if entry.file_name().to_str().is_none_or(is_git_metadata_name) {
                return false;
            }
            if fs::symlink_metadata(entry.path())
                .is_ok_and(|meta| is_symlink_or_reparse_point(&meta))
            {
                return false;
            }
            !(entry.file_type().is_some_and(|ft| ft.is_dir())
                && entry.file_name().to_str().is_some_and(|name| {
                    PRUNED_HEAVY_DIRS.contains(&name) && !explicit_pruned.contains(&name)
                }))
        })
        .build();

    let mut copied = Vec::new();
    let mut copied_bytes: u64 = 0;

    for entry in walker.flatten() {
        if copied.len() >= MAX_WORKTREE_INCLUDE_FILES {
            break;
        }
        if entry.depth() == 0
            || entry.path_is_symlink()
            || !entry.file_type().is_some_and(|ft| ft.is_file())
        {
            continue;
        }
        let src_path = entry.path();
        let Ok(rel) = src_path.strip_prefix(source_repo_root) else {
            continue;
        };
        if !is_safe_relative_worktree_path(rel) {
            continue;
        }
        // Reject existing targets including dangling symlinks and reparse-point ancestors in the destination tree.
        let dest_path = worktree_root.join(rel);
        if fs::symlink_metadata(&dest_path).is_ok()
            || has_symlink_or_reparse_ancestor(worktree_root, rel)
        {
            continue;
        }
        let Ok(meta) = fs::symlink_metadata(src_path) else {
            continue;
        };
        if is_symlink_or_reparse_point(&meta) || !meta.file_type().is_file() {
            continue;
        }
        let next_total = copied_bytes.saturating_add(meta.len());
        if next_total > MAX_WORKTREE_INCLUDE_BYTES {
            continue;
        }
        let Some(parent) = dest_path.parent() else {
            continue;
        };
        if fs::create_dir_all(parent).is_err() {
            continue;
        }
        let Ok(canonical_parent) = dunce::canonicalize(parent) else {
            continue;
        };
        if !canonical_parent.starts_with(&canonical_worktree_root) {
            continue;
        }
        let Some(written) = copy_bounded_include_file(
            src_path,
            &dest_path,
            MAX_WORKTREE_INCLUDE_BYTES.saturating_sub(copied_bytes),
        ) else {
            continue;
        };
        copied_bytes = copied_bytes.saturating_add(written);
        copied.push(rel.to_string_lossy().replace('\\', "/"));
    }

    copied.sort();
    copied
}

/// Atomically creates `dest_path` exclusively and copies at most `remaining_bytes` from `src_path`,
/// deleting the partial file before returning `None` if an I/O error or byte-limit overflow occurs.
fn copy_bounded_include_file(
    src_path: &Path,
    dest_path: &Path,
    remaining_bytes: u64,
) -> Option<u64> {
    let mut src_file = fs::File::open(src_path).ok()?;
    let mut dest_file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(dest_path)
        .ok()?;
    let mut limited = (&mut src_file).take(remaining_bytes.saturating_add(1));
    match io::copy(&mut limited, &mut dest_file) {
        Ok(written) if written <= remaining_bytes => Some(written),
        _ => {
            drop(dest_file);
            let _ = fs::remove_file(dest_path);
            None
        }
    }
}

/// Canonical `item_key` stored under `WorkspaceExtensionKind::ProjectHook` in `workspace_extension_trust`.
pub(crate) const WORKTREE_SETUP_HOOK_ITEM_KEY: &str = ".pamu/worktree-setup.json";

/// Discovered worktree setup command paired with its canonical SHA-256 declaration digest.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct DiscoveredWorktreeSetupHook {
    pub item_key: String,
    pub command: String,
    pub declaration_digest: String,
}

/// Discovers an optional setup command declared in `<worktree_root>/.pamu/worktree-setup.json`
/// and computes its canonical SHA-256 digest without ever executing it automatically.
/// Rejects symlinked `.pamu` directories, symlinked config files, and canonical escapes outside `worktree_root`.
pub(crate) fn discover_worktree_setup_hook(
    worktree_root: &Path,
) -> Option<DiscoveredWorktreeSetupHook> {
    let pamu_dir = worktree_root.join(".pamu");
    let dir_meta = fs::symlink_metadata(&pamu_dir).ok()?;
    if is_symlink_or_reparse_point(&dir_meta) || !dir_meta.file_type().is_dir() {
        return None;
    }
    let config_path = pamu_dir.join("worktree-setup.json");
    let meta = fs::symlink_metadata(&config_path).ok()?;
    if is_symlink_or_reparse_point(&meta)
        || !meta.file_type().is_file()
        || meta.len() > MAX_SETUP_CONFIG_BYTES
    {
        return None;
    }
    let canonical_root = dunce::canonicalize(worktree_root).ok()?;
    let canonical_config = dunce::canonicalize(&config_path).ok()?;
    if !canonical_config.starts_with(&canonical_root) {
        return None;
    }
    let raw = fs::read_to_string(&canonical_config).ok()?;
    let parsed: WorktreeSetupConfig = serde_json::from_str(&raw).ok()?;
    let command = parsed.setup_command?.trim().to_string();
    if command.is_empty()
        || command.len() > MAX_SETUP_COMMAND_CHARS
        || command.chars().any(|ch| ch.is_control() && ch != '\t')
    {
        return None;
    }
    let declaration_digest = crate::extensions::compute_declaration_digest(command.as_bytes());
    Some(DiscoveredWorktreeSetupHook {
        item_key: WORKTREE_SETUP_HOOK_ITEM_KEY.to_string(),
        command,
        declaration_digest,
    })
}
