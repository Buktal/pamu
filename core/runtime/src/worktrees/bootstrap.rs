//! Bounded `.worktreeinclude` local ignored-file copying and `.pamu/worktree-setup.json`
//! setup command discovery for newly created managed Git worktrees.

use std::{
    fs::{self, OpenOptions},
    io::{self, Read},
    path::{Component, Path},
};

use ignore::{WalkBuilder, overrides::OverrideBuilder};
use pamu_platform::{
    fs_atomic::has_symlink_or_reparse_ancestor, paths::is_symlink_or_name_surrogate,
};
use serde::Deserialize;

use crate::workspace_files::validate::is_git_metadata_name;

use super::types::{WorktreeSetupDiagnostic, WorktreeSetupDiagnosticCode};

/// Maximum `.worktreeinclude` file size read from the source repository root (64 KiB).
const MAX_WORKTREE_INCLUDE_SPEC_BYTES: u64 = 64 * 1024;
/// Maximum pattern lines parsed from `.worktreeinclude`.
const MAX_WORKTREE_INCLUDE_RULES: usize = 256;
/// Maximum local files copied per newly created worktree.
pub const MAX_WORKTREE_INCLUDE_FILES: usize = 64;
/// Maximum total bytes copied per newly created worktree (16 MiB).
pub const MAX_WORKTREE_INCLUDE_BYTES: u64 = 16 * 1024 * 1024;
/// Maximum `.pamu/worktree-setup.json` config file size (16 KiB).
const MAX_SETUP_CONFIG_BYTES: u64 = 16 * 1024;
/// Maximum accepted Unicode character length for a discovered worktree setup script.
pub const MAX_WORKTREE_SETUP_COMMAND_CHARS: usize = 8_192;

/// Summary of `.worktreeinclude` local ignored-file copying including skip and truncation flags.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(crate) struct IncludeCopyReport {
    pub copied_files: Vec<String>,
    pub skipped_count: usize,
    pub truncated_by_file_limit: bool,
    pub truncated_by_byte_limit: bool,
}

/// Raw synchronous bootstrap findings collected on the blocking pool before hydrating workspace prefs.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(crate) struct RawWorktreeBootstrap {
    pub include: IncludeCopyReport,
    pub setup_hook: Option<DiscoveredWorktreeSetupHook>,
    pub setup_diagnostic: Option<WorktreeSetupDiagnostic>,
}

/// Optional repository-local worktree setup descriptor stored at `.pamu/worktree-setup.json`.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct WorktreeSetupConfig {
    setup_command: Option<String>,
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

/// Collects `.worktreeinclude` copies and `.pamu/worktree-setup.json` discovery/diagnostics in one pass.
pub(crate) fn collect_raw_worktree_bootstrap(
    source_checkout_root: &Path,
    worktree_root: &Path,
) -> RawWorktreeBootstrap {
    let include = copy_worktree_included_files_summary(source_checkout_root, worktree_root);
    let (setup_hook, setup_diagnostic) = discover_worktree_setup_hook_detailed(worktree_root);
    RawWorktreeBootstrap {
        include,
        setup_hook,
        setup_diagnostic,
    }
}

/// Copies bounded, symlink-free local files matching `.worktreeinclude` from `source_repo_root`
/// into `worktree_root`, returning copied paths alongside skip and truncation metrics.
pub(crate) fn copy_worktree_included_files_summary(
    source_repo_root: &Path,
    worktree_root: &Path,
) -> IncludeCopyReport {
    let mut report = IncludeCopyReport::default();
    let Some(rules) = read_worktree_include_rules(source_repo_root) else {
        return report;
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
        return report;
    };

    let Ok(canonical_worktree_root) = pamu_platform::paths::canonicalize_normalized(worktree_root)
    else {
        return report;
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
                .is_ok_and(|meta| is_symlink_or_name_surrogate(entry.path(), &meta).unwrap_or(true))
            {
                return false;
            }
            !(entry.file_type().is_some_and(|ft| ft.is_dir())
                && entry.file_name().to_str().is_some_and(|name| {
                    PRUNED_HEAVY_DIRS.contains(&name) && !explicit_pruned.contains(&name)
                }))
        })
        .build();

    let mut copied_bytes: u64 = 0;

    for entry in walker.flatten() {
        if entry.depth() == 0 {
            continue;
        }
        if entry.path_is_symlink() {
            report.skipped_count += 1;
            continue;
        }
        if !entry.file_type().is_some_and(|ft| ft.is_file()) {
            continue;
        }
        let src_path = entry.path();
        let Ok(rel) = src_path.strip_prefix(source_repo_root) else {
            report.skipped_count += 1;
            continue;
        };
        if !is_safe_relative_worktree_path(rel) {
            report.skipped_count += 1;
            continue;
        }
        // Skip already-checked-out destination files without treating them as copy failures.
        let dest_path = worktree_root.join(rel);
        if fs::symlink_metadata(&dest_path).is_ok() {
            continue;
        }
        if has_symlink_or_reparse_ancestor(worktree_root, rel) {
            report.skipped_count += 1;
            continue;
        }
        let Ok(meta) = fs::symlink_metadata(src_path) else {
            report.skipped_count += 1;
            continue;
        };
        if is_symlink_or_name_surrogate(src_path, &meta).unwrap_or(true)
            || !meta.file_type().is_file()
        {
            report.skipped_count += 1;
            continue;
        }
        if report.copied_files.len() >= MAX_WORKTREE_INCLUDE_FILES {
            report.truncated_by_file_limit = true;
            report.skipped_count += 1;
            break;
        }
        let next_total = copied_bytes.saturating_add(meta.len());
        if next_total > MAX_WORKTREE_INCLUDE_BYTES {
            report.truncated_by_byte_limit = true;
            report.skipped_count += 1;
            continue;
        }
        let Some(parent) = dest_path.parent() else {
            report.skipped_count += 1;
            continue;
        };
        if fs::create_dir_all(parent).is_err() {
            report.skipped_count += 1;
            continue;
        }
        let Ok(canonical_parent) = pamu_platform::paths::canonicalize_normalized(parent) else {
            report.skipped_count += 1;
            continue;
        };
        if !canonical_parent.starts_with(&canonical_worktree_root) {
            report.skipped_count += 1;
            continue;
        }
        let Some(written) = copy_bounded_include_file(
            src_path,
            &dest_path,
            MAX_WORKTREE_INCLUDE_BYTES.saturating_sub(copied_bytes),
        ) else {
            report.skipped_count += 1;
            continue;
        };
        copied_bytes = copied_bytes.saturating_add(written);
        report
            .copied_files
            .push(rel.to_string_lossy().replace('\\', "/"));
    }

    report.copied_files.sort();
    report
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

/// Discovered worktree setup command from `.pamu/worktree-setup.json`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct DiscoveredWorktreeSetupHook {
    pub command: String,
}

/// Builds a structured diagnostic when `.pamu/worktree-setup.json` cannot be accepted.
fn setup_diag(
    code: WorktreeSetupDiagnosticCode,
    message: impl Into<String>,
) -> (
    Option<DiscoveredWorktreeSetupHook>,
    Option<WorktreeSetupDiagnostic>,
) {
    (
        None,
        Some(WorktreeSetupDiagnostic {
            code,
            message: message.into(),
        }),
    )
}

/// Discovers an optional setup script declared in `<worktree_root>/.pamu/worktree-setup.json`,
/// returning structured diagnostics instead of silently dropping invalid configurations.
/// Allows multiline scripts (`\n`, `\r`, `\t`) while rejecting symlinks, escapes, and control bytes.
pub(crate) fn discover_worktree_setup_hook_detailed(
    worktree_root: &Path,
) -> (
    Option<DiscoveredWorktreeSetupHook>,
    Option<WorktreeSetupDiagnostic>,
) {
    let pamu_dir = worktree_root.join(".pamu");
    let Ok(dir_meta) = fs::symlink_metadata(&pamu_dir) else {
        return (None, None);
    };
    if is_symlink_or_name_surrogate(&pamu_dir, &dir_meta).unwrap_or(true) {
        return setup_diag(
            WorktreeSetupDiagnosticCode::SymlinkRejected,
            ".pamu directory cannot be a symlink or reparse point",
        );
    }
    if !dir_meta.file_type().is_dir() {
        return (None, None);
    }
    let config_path = pamu_dir.join("worktree-setup.json");
    let Ok(meta) = fs::symlink_metadata(&config_path) else {
        return (None, None);
    };
    if is_symlink_or_name_surrogate(&config_path, &meta).unwrap_or(true) {
        return setup_diag(
            WorktreeSetupDiagnosticCode::SymlinkRejected,
            ".pamu/worktree-setup.json cannot be a symlink or reparse point",
        );
    }
    if !meta.file_type().is_file() {
        return (None, None);
    }
    if meta.len() > MAX_SETUP_CONFIG_BYTES {
        return setup_diag(
            WorktreeSetupDiagnosticCode::ConfigTooLarge,
            ".pamu/worktree-setup.json exceeds the 16 KiB limit",
        );
    }
    let (Ok(canonical_root), Ok(canonical_config)) = (
        pamu_platform::paths::canonicalize_normalized(worktree_root),
        pamu_platform::paths::canonicalize_normalized(&config_path),
    ) else {
        return setup_diag(
            WorktreeSetupDiagnosticCode::ReadFailed,
            "Failed to resolve .pamu/worktree-setup.json path",
        );
    };
    if !canonical_config.starts_with(&canonical_root) {
        return setup_diag(
            WorktreeSetupDiagnosticCode::SymlinkRejected,
            ".pamu/worktree-setup.json escapes the worktree root",
        );
    }
    let raw = match fs::read_to_string(&canonical_config) {
        Ok(text) => text,
        Err(err) => {
            return setup_diag(
                WorktreeSetupDiagnosticCode::ReadFailed,
                format!("Failed to read .pamu/worktree-setup.json: {err}"),
            );
        }
    };
    let parsed: WorktreeSetupConfig = match serde_json::from_str(&raw) {
        Ok(cfg) => cfg,
        Err(err) => {
            return setup_diag(
                WorktreeSetupDiagnosticCode::InvalidJson,
                format!("Invalid JSON in .pamu/worktree-setup.json: {err}"),
            );
        }
    };
    let normalized = parsed
        .setup_command
        .unwrap_or_default()
        .replace("\r\n", "\n")
        .replace('\r', "\n");
    let command = normalized.trim().to_string();
    if command.is_empty() {
        return setup_diag(
            WorktreeSetupDiagnosticCode::EmptyCommand,
            "setupCommand in .pamu/worktree-setup.json is empty",
        );
    }
    if command.chars().count() > MAX_WORKTREE_SETUP_COMMAND_CHARS {
        return setup_diag(
            WorktreeSetupDiagnosticCode::CommandTooLong,
            "setupCommand exceeds the 8,192 character limit",
        );
    }
    if command
        .chars()
        .any(|ch| ch == '\0' || (ch.is_control() && ch != '\n' && ch != '\t'))
    {
        return setup_diag(
            WorktreeSetupDiagnosticCode::InvalidControlChars,
            "setupCommand contains unsupported control characters",
        );
    }
    (Some(DiscoveredWorktreeSetupHook { command }), None)
}
