//! Bounded UTF-8 rule preview reading, provider attribution, path helpers, and diagnostics.

use std::{
    fs::{self, File},
    io::{self, Read},
    path::{Path, PathBuf},
};

use pamu_provider_api::{MAX_PROJECT_RULE_PREVIEW_BYTES, MAX_WORKSPACE_PROJECT_RULES};
use uuid::Uuid;

use crate::extensions::{
    ExtensionDiagnosticDomain, ExtensionDiagnosticSeverity, ExtensionDiscoveryDiagnostic,
    ProjectRuleEffectiveness, ProjectRuleEntry, ProjectRuleScope,
};

/// Result returned by scanning workspace and user-global project rule files.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct DiscoveredProjectRules {
    pub rules: Vec<ProjectRuleEntry>,
    pub truncated: bool,
    pub diagnostics: Vec<ExtensionDiscoveryDiagnostic>,
}

/// Builds a typed project-rule discovery diagnostic entry.
pub(super) fn rule_diagnostic(
    code: &str,
    severity: ExtensionDiagnosticSeverity,
    path: Option<String>,
    message: impl Into<String>,
) -> ExtensionDiscoveryDiagnostic {
    ExtensionDiscoveryDiagnostic {
        domain: ExtensionDiagnosticDomain::Rule,
        code: code.into(),
        severity,
        path,
        message: message.into(),
    }
}

/// Reads up to `MAX_PROJECT_RULE_PREVIEW_BYTES` (100 KiB) from `path` on valid UTF-8 boundaries.
#[expect(
    clippy::too_many_arguments,
    reason = "internal helper forwards explicit domain fields without an extra throwaway wrapper struct"
)]
pub(super) fn read_rule_entry(
    path: &Path,
    id: String,
    title: String,
    scope: ProjectRuleScope,
    recognized_by: &[&str],
    active_provider: Option<&str>,
    display_path: String,
    relative_path: Option<String>,
    workspace_id: Option<Uuid>,
    out: &mut DiscoveredProjectRules,
) -> ProjectRuleEntry {
    let recognized: Vec<String> = recognized_by.iter().map(|s| (*s).to_string()).collect();
    match read_bounded_utf8_preview(path, MAX_PROJECT_RULE_PREVIEW_BYTES) {
        Ok((preview, size_bytes, truncated)) => {
            let effectiveness = compute_rule_effectiveness(recognized_by, active_provider);
            ProjectRuleEntry {
                id,
                title,
                scope,
                effectiveness,
                recognized_by: recognized,
                display_path,
                relative_path,
                workspace_id,
                size_bytes,
                truncated,
                preview: Some(preview),
                diagnostic: None,
            }
        }
        Err(err) => {
            let msg = format!("Cannot read project rule file: {}", classify_io_err(&err));
            out.diagnostics.push(rule_diagnostic(
                "rule_unreadable",
                ExtensionDiagnosticSeverity::Error,
                Some(display_path.clone()),
                msg.clone(),
            ));
            ProjectRuleEntry {
                id,
                title,
                scope,
                effectiveness: ProjectRuleEffectiveness::Unreadable,
                recognized_by: recognized,
                display_path,
                relative_path,
                workspace_id,
                size_bytes: 0,
                truncated: false,
                preview: None,
                diagnostic: Some(msg),
            }
        }
    }
}

/// Reads at most `max_bytes` from `path`, returning `(utf8_preview, total_file_size, truncated)`.
/// Truncates cleanly on a valid UTF-8 character boundary so multi-byte sequences never emit U+FFFD.
fn read_bounded_utf8_preview(path: &Path, max_bytes: usize) -> io::Result<(String, u64, bool)> {
    let file = File::open(path)?;
    let size_bytes = file.metadata().map(|m| m.len()).unwrap_or(0);
    let mut buffer = Vec::new();
    file.take((max_bytes as u64) + 1).read_to_end(&mut buffer)?;
    let exceeded = buffer.len() > max_bytes;
    let slice = if exceeded {
        let mut end = max_bytes;
        // Walk back at most 3 bytes if `max_bytes` landed inside a multi-byte UTF-8 sequence.
        let floor = max_bytes.saturating_sub(3);
        while end > floor && std::str::from_utf8(&buffer[..end]).is_err() {
            if let Err(err) = std::str::from_utf8(&buffer[..end])
                && err.error_len().is_none()
            {
                end = err.valid_up_to();
                break;
            }
            end -= 1;
        }
        &buffer[..end]
    } else {
        &buffer[..]
    };
    let preview = String::from_utf8_lossy(slice).into_owned();
    Ok((preview, size_bytes, exceeded))
}

/// Returns whether `recognized_by` contains exclusively external IDE identifiers not injected by Pamu.
pub(super) fn is_ide_only_rule(recognized_by: &[&str]) -> bool {
    !recognized_by.is_empty()
        && recognized_by
            .iter()
            .all(|item| matches!(*item, "cursor" | "windsurf" | "copilot"))
}

/// Determines whether a readable rule is active for `active_provider`, recognized by another Pamu
/// provider, or discovered-only from an external IDE without prompt injection.
fn compute_rule_effectiveness(
    recognized_by: &[&str],
    active_provider: Option<&str>,
) -> ProjectRuleEffectiveness {
    if is_ide_only_rule(recognized_by) {
        return ProjectRuleEffectiveness::DiscoveredOnly;
    }
    match active_provider.map(str::trim).filter(|s| !s.is_empty()) {
        Some(provider) => {
            if recognized_by
                .iter()
                .any(|item| item.eq_ignore_ascii_case(provider))
            {
                ProjectRuleEffectiveness::Active
            } else {
                ProjectRuleEffectiveness::OtherProvider
            }
        }
        None => ProjectRuleEffectiveness::Active,
    }
}

/// Walks upward from `start` to find the nearest directory containing a `.git` file or directory.
pub(super) fn find_nearest_git_root(start: &Path) -> Option<PathBuf> {
    let mut cursor = Some(start);
    while let Some(dir) = cursor {
        if path_entry_exists(&dir.join(".git")) {
            return Some(dir.to_path_buf());
        }
        cursor = dir.parent();
    }
    None
}

/// Returns ordered directories from `boundary_root` down to `exec_root` (inclusive).
pub(super) fn collect_ancestor_chain(boundary_root: &Path, exec_root: &Path) -> Vec<PathBuf> {
    let mut chain = Vec::new();
    let mut cursor = Some(exec_root);
    while let Some(dir) = cursor {
        chain.push(dir.to_path_buf());
        if dir == boundary_root {
            break;
        }
        cursor = dir.parent();
    }
    chain.reverse();
    chain
}

/// Checks whether a filesystem entry exists without following broken symlinks.
pub(super) fn path_entry_exists(path: &Path) -> bool {
    fs::symlink_metadata(path).is_ok()
}

/// Marks workspace rule discovery as truncated and appends one diagnostic entry.
pub(super) fn mark_rules_truncated(out: &mut DiscoveredProjectRules) {
    if !out.truncated {
        out.truncated = true;
        out.diagnostics.push(rule_diagnostic(
            "rules_truncated",
            ExtensionDiagnosticSeverity::Warning,
            None,
            format!(
                "Workspace project rules exceeded cap of {MAX_WORKSPACE_PROJECT_RULES}; remaining files omitted"
            ),
        ));
    }
}

/// Formats `path` relative to `base` using forward slashes, falling back to full display path.
pub(super) fn display_relative(path: &Path, base: &Path) -> String {
    path.strip_prefix(base)
        .map(to_forward_slash_string)
        .unwrap_or_else(|_| to_forward_slash_string(path))
}

/// Converts a `Path` into a forward-slash UTF-8 string.
pub(super) fn to_forward_slash_string(path: &Path) -> String {
    path.to_string_lossy().replace('\\', "/")
}

/// Extracts a human-readable filename title for a rule path.
pub(super) fn file_title(path: &Path) -> String {
    path.file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("RULE.md")
        .to_string()
}

/// Classifies an I/O error into a controlled diagnostic summary without leaking host paths.
pub(super) fn classify_io_err(error: &io::Error) -> &'static str {
    match error.kind() {
        io::ErrorKind::PermissionDenied => "permission denied (EACCES)",
        io::ErrorKind::NotFound => "file or symlink target not found",
        _ => "filesystem read error",
    }
}
