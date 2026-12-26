//! Read-only project rule file discovery, workspace/Git-root boundary enforcement (blocking
//! symlink and NTFS junction escapes), explicit EACCES diagnostics, provider effectiveness
//! attribution, and bounded 100 KiB UTF-8 preview reading.
//!
//! Pamu NEVER injects or concatenates discovered project rule text into turn prompts.

use std::{
    collections::HashSet,
    fs::{self, File},
    io::{self, Read},
    path::{Path, PathBuf},
};

use pamu_provider_api::{MAX_PROJECT_RULE_PREVIEW_BYTES, MAX_WORKSPACE_PROJECT_RULES};
use uuid::Uuid;

use super::{
    ExtensionDiagnosticDomain, ExtensionDiagnosticSeverity, ExtensionDiscoveryDiagnostic,
    ProjectRuleEffectiveness, ProjectRuleEntry, ProjectRuleScope,
};

/// Builds a typed project-rule discovery diagnostic entry.
fn rule_diagnostic(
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

/// Result returned by scanning workspace and user-global project rule files.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct DiscoveredProjectRules {
    pub rules: Vec<ProjectRuleEntry>,
    pub truncated: bool,
    pub diagnostics: Vec<ExtensionDiscoveryDiagnostic>,
}

/// Static descriptor of one standard project rule filename and the providers recognizing it.
struct RuleFileSpec {
    file_name: &'static str,
    recognized_by: &'static [&'static str],
    local_override: bool,
}

const WORKSPACE_RULE_SPECS: &[RuleFileSpec] = &[
    RuleFileSpec {
        file_name: "AGENTS.md",
        recognized_by: &["codex", "opencode", "pi", "antigravity", "acp"],
        local_override: false,
    },
    RuleFileSpec {
        file_name: "AGENTS.override.md",
        recognized_by: &["codex"],
        local_override: true,
    },
    RuleFileSpec {
        file_name: "CLAUDE.md",
        recognized_by: &["claude"],
        local_override: false,
    },
    RuleFileSpec {
        file_name: "CLAUDE.local.md",
        recognized_by: &["claude"],
        local_override: true,
    },
    RuleFileSpec {
        file_name: "GEMINI.md",
        recognized_by: &["antigravity", "acp"],
        local_override: false,
    },
];

/// Discovers read-only project rules for an optional workspace execution root and user global scope,
/// attributing effectiveness against `active_provider` (`"claude"`, `"codex"`, etc.).
pub fn discover_project_rules(
    workspace_id: Option<Uuid>,
    execution_root: Option<&Path>,
    active_provider: Option<&str>,
    home_dir: Option<&Path>,
) -> DiscoveredProjectRules {
    let mut out = DiscoveredProjectRules::default();
    let mut seen_paths = HashSet::new();

    if let Some(home) = home_dir {
        scan_user_global_rules(home, active_provider, &mut out, &mut seen_paths);
    }

    let Some(exec_root) = execution_root else {
        return out;
    };
    let Ok(canonical_exec) = dunce::canonicalize(exec_root) else {
        out.diagnostics.push(rule_diagnostic(
            "rule_root_unreadable",
            ExtensionDiagnosticSeverity::Error,
            Some(exec_root.to_string_lossy().into_owned()),
            "Unable to resolve execution root directory for project rule discovery",
        ));
        return out;
    };

    // Walk upward strictly to the nearest Git root; non-Git directories scan only `canonical_exec`.
    let boundary_root =
        find_nearest_git_root(&canonical_exec).unwrap_or_else(|| canonical_exec.clone());
    let scan_dirs = collect_ancestor_chain(&boundary_root, &canonical_exec);

    let mut workspace_rule_count = 0usize;
    for dir in &scan_dirs {
        let is_root_dir = dir == &boundary_root;
        for spec in WORKSPACE_RULE_SPECS {
            let candidate = dir.join(spec.file_name);
            if !path_entry_exists(&candidate) {
                continue;
            }
            if workspace_rule_count >= MAX_WORKSPACE_PROJECT_RULES {
                mark_rules_truncated(&mut out);
                return out;
            }
            let scope = if spec.local_override {
                ProjectRuleScope::LocalUncommitted
            } else if is_root_dir {
                ProjectRuleScope::RepoRoot
            } else {
                ProjectRuleScope::Subdirectory
            };
            if record_workspace_rule(
                &candidate,
                &boundary_root,
                &canonical_exec,
                workspace_id,
                scope,
                spec.recognized_by,
                active_provider,
                &mut out,
                &mut seen_paths,
            ) {
                workspace_rule_count += 1;
            }
        }

        // Scan `.claude/rules/*.md` inside this directory level.
        let claude_rules_dir = dir.join(".claude").join("rules");
        if path_entry_exists(&claude_rules_dir) {
            scan_claude_rules_dir(
                &claude_rules_dir,
                &boundary_root,
                &canonical_exec,
                workspace_id,
                is_root_dir,
                active_provider,
                &mut workspace_rule_count,
                &mut out,
                &mut seen_paths,
            );
            if out.truncated {
                return out;
            }
        }
    }

    out
}

/// Canonical home-relative paths of allowlisted user-global project rule files.
pub const USER_GLOBAL_RULE_RELATIVE_PATHS: &[&str] = &[
    ".claude/CLAUDE.md",
    ".codex/AGENTS.md",
    ".codex/AGENTS.override.md",
    ".config/opencode/AGENTS.md",
    ".pi/agent/AGENTS.md",
    ".gemini/GEMINI.md",
];

/// Scans standard user-global rule files under `home_dir`.
fn scan_user_global_rules(
    home_dir: &Path,
    active_provider: Option<&str>,
    out: &mut DiscoveredProjectRules,
    seen_paths: &mut HashSet<PathBuf>,
) {
    let global_candidates: [(&str, &[&str]); 6] = [
        (USER_GLOBAL_RULE_RELATIVE_PATHS[0], &["claude"]),
        (USER_GLOBAL_RULE_RELATIVE_PATHS[1], &["codex"]),
        (USER_GLOBAL_RULE_RELATIVE_PATHS[2], &["codex"]),
        (USER_GLOBAL_RULE_RELATIVE_PATHS[3], &["opencode"]),
        (USER_GLOBAL_RULE_RELATIVE_PATHS[4], &["pi"]),
        (USER_GLOBAL_RULE_RELATIVE_PATHS[5], &["antigravity", "acp"]),
    ];

    for (rel_path, recognized_by) in global_candidates {
        let mut path = home_dir.to_path_buf();
        for seg in rel_path.split('/') {
            path.push(seg);
        }
        if !path_entry_exists(&path) {
            continue;
        }
        let canonical = dunce::canonicalize(&path).unwrap_or_else(|_| path.clone());
        if !seen_paths.insert(canonical) {
            continue;
        }
        let display_path = format!("~/{rel_path}");
        let title = rel_path.rsplit('/').next().unwrap_or("RULE.md").to_string();
        let entry = read_rule_entry(
            &path,
            format!("user:{rel_path}"),
            title,
            ProjectRuleScope::UserGlobal,
            recognized_by,
            active_provider,
            display_path,
            None,
            None,
            out,
        );
        out.rules.push(entry);
    }
}

/// Scans `.claude/rules/*.md` with boundary verification and explicit unreadable-directory diagnostics.
#[expect(
    clippy::too_many_arguments,
    reason = "internal helper forwards explicit domain fields without an extra throwaway wrapper struct"
)]
fn scan_claude_rules_dir(
    rules_dir: &Path,
    boundary_root: &Path,
    canonical_exec: &Path,
    workspace_id: Option<Uuid>,
    is_root_dir: bool,
    active_provider: Option<&str>,
    workspace_rule_count: &mut usize,
    out: &mut DiscoveredProjectRules,
    seen_paths: &mut HashSet<PathBuf>,
) {
    let Ok(canonical_dir) = dunce::canonicalize(rules_dir) else {
        out.diagnostics.push(rule_diagnostic(
            "rule_unreadable",
            ExtensionDiagnosticSeverity::Error,
            Some(display_relative(rules_dir, boundary_root)),
            "Unable to access .claude/rules directory",
        ));
        return;
    };
    if !pamu_platform::paths::is_within_canonical_root(boundary_root, &canonical_dir) {
        out.diagnostics.push(rule_diagnostic(
            "symlink_escape",
            ExtensionDiagnosticSeverity::Warning,
            Some(display_relative(rules_dir, boundary_root)),
            "Blocked symlink or junction escaping workspace boundary in .claude/rules",
        ));
        return;
    }

    let entries = match fs::read_dir(&canonical_dir) {
        Ok(read_dir) => read_dir,
        Err(err) => {
            out.diagnostics.push(rule_diagnostic(
                "rule_unreadable",
                ExtensionDiagnosticSeverity::Error,
                Some(display_relative(rules_dir, boundary_root)),
                format!(
                    "Cannot read .claude/rules directory: {}",
                    classify_io_err(&err)
                ),
            ));
            return;
        }
    };

    let mut md_paths = Vec::new();
    for entry in entries {
        match entry {
            Ok(dir_entry) => {
                let path = dir_entry.path();
                if path
                    .extension()
                    .and_then(|ext| ext.to_str())
                    .is_some_and(|ext| ext.eq_ignore_ascii_case("md"))
                {
                    md_paths.push(path);
                }
            }
            Err(err) => {
                out.diagnostics.push(rule_diagnostic(
                    "rule_unreadable",
                    ExtensionDiagnosticSeverity::Error,
                    Some(display_relative(rules_dir, boundary_root)),
                    format!("Error iterating .claude/rules: {}", classify_io_err(&err)),
                ));
            }
        }
    }
    md_paths.sort();

    let scope = if is_root_dir {
        ProjectRuleScope::RepoRoot
    } else {
        ProjectRuleScope::Subdirectory
    };
    for path in md_paths {
        if *workspace_rule_count >= MAX_WORKSPACE_PROJECT_RULES {
            mark_rules_truncated(out);
            return;
        }
        if record_workspace_rule(
            &path,
            boundary_root,
            canonical_exec,
            workspace_id,
            scope,
            &["claude"],
            active_provider,
            out,
            seen_paths,
        ) {
            *workspace_rule_count += 1;
        }
    }
}

/// Validates workspace boundary for one rule file, reads up to 100 KiB preview, and pushes it to `out`.
#[expect(
    clippy::too_many_arguments,
    reason = "internal helper forwards explicit domain fields without an extra throwaway wrapper struct"
)]
fn record_workspace_rule(
    candidate: &Path,
    boundary_root: &Path,
    canonical_exec: &Path,
    workspace_id: Option<Uuid>,
    scope: ProjectRuleScope,
    recognized_by: &[&str],
    active_provider: Option<&str>,
    out: &mut DiscoveredProjectRules,
    seen_paths: &mut HashSet<PathBuf>,
) -> bool {
    let display_path = display_relative(candidate, boundary_root);
    let canonical = match dunce::canonicalize(candidate) {
        Ok(path) => path,
        Err(err) => {
            // Broken symlink or permission denied on candidate -> emit explicit diagnostic + unreadable entry.
            let msg = format!("Cannot read project rule file: {}", classify_io_err(&err));
            out.diagnostics.push(rule_diagnostic(
                "rule_unreadable",
                ExtensionDiagnosticSeverity::Error,
                Some(display_path.clone()),
                msg.clone(),
            ));
            out.rules.push(ProjectRuleEntry {
                id: format!("workspace:{display_path}"),
                title: file_title(candidate),
                scope,
                effectiveness: ProjectRuleEffectiveness::Unreadable,
                recognized_by: recognized_by.iter().map(|s| (*s).to_string()).collect(),
                display_path,
                relative_path: None,
                workspace_id,
                size_bytes: 0,
                truncated: false,
                preview: None,
                diagnostic: Some(msg),
            });
            return true;
        }
    };

    // Enforce workspace/Git-root physical boundary to block symlink & NTFS junction escape.
    if !pamu_platform::paths::is_within_canonical_root(boundary_root, &canonical) {
        out.diagnostics.push(rule_diagnostic(
            "symlink_escape",
            ExtensionDiagnosticSeverity::Warning,
            Some(display_path),
            "Blocked project rule symlink/junction pointing outside workspace boundary",
        ));
        return false;
    }

    if !canonical.is_file() || !seen_paths.insert(canonical.clone()) {
        return false;
    }

    // Only populate `relative_path` for files residing inside the active `canonical_exec` so Pamu's
    // workspace editor (`openFileTab`) can open the exact original file cleanly.
    let relative_path = canonical
        .strip_prefix(canonical_exec)
        .ok()
        .map(to_forward_slash_string);

    let entry = read_rule_entry(
        &canonical,
        format!("workspace:{display_path}"),
        file_title(&canonical),
        scope,
        recognized_by,
        active_provider,
        display_path,
        relative_path,
        workspace_id,
        out,
    );
    out.rules.push(entry);
    true
}

/// Reads up to `MAX_PROJECT_RULE_PREVIEW_BYTES` (100 KiB) from `path` on valid UTF-8 boundaries.
#[expect(
    clippy::too_many_arguments,
    reason = "internal helper forwards explicit domain fields without an extra throwaway wrapper struct"
)]
fn read_rule_entry(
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

/// Determines whether a readable rule is active for `active_provider` or recognized only by others.
fn compute_rule_effectiveness(
    recognized_by: &[&str],
    active_provider: Option<&str>,
) -> ProjectRuleEffectiveness {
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
fn find_nearest_git_root(start: &Path) -> Option<PathBuf> {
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
fn collect_ancestor_chain(boundary_root: &Path, exec_root: &Path) -> Vec<PathBuf> {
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
fn path_entry_exists(path: &Path) -> bool {
    fs::symlink_metadata(path).is_ok()
}

/// Marks workspace rule discovery as truncated and appends one diagnostic entry.
fn mark_rules_truncated(out: &mut DiscoveredProjectRules) {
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
fn display_relative(path: &Path, base: &Path) -> String {
    path.strip_prefix(base)
        .map(to_forward_slash_string)
        .unwrap_or_else(|_| to_forward_slash_string(path))
}

/// Converts a `Path` into a forward-slash UTF-8 string.
fn to_forward_slash_string(path: &Path) -> String {
    path.to_string_lossy().replace('\\', "/")
}

/// Extracts a human-readable filename title for a rule path.
fn file_title(path: &Path) -> String {
    path.file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("RULE.md")
        .to_string()
}

/// Classifies an I/O error into a controlled diagnostic summary without leaking host paths.
fn classify_io_err(error: &io::Error) -> &'static str {
    match error.kind() {
        io::ErrorKind::PermissionDenied => "permission denied (EACCES)",
        io::ErrorKind::NotFound => "file or symlink target not found",
        _ => "filesystem read error",
    }
}
