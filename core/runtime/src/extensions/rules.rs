//! Read-only project rule file discovery following local non-network symlinks and Windows NTFS
//! junctions (with visited-directory deduplication and network/UNC blocking), explicit EACCES
//! diagnostics, provider effectiveness attribution, and bounded 100 KiB UTF-8 preview reading.
//!
//! Pamu NEVER injects or concatenates discovered project rule text into turn prompts.

use std::{
    collections::HashSet,
    fs::{self, File},
    io::{self, Read},
    path::{Path, PathBuf},
};

use pamu_platform::paths::{
    LocalPathError, resolve_local_canonical_path, resolve_local_canonical_path_from_base,
};
use pamu_provider_api::{MAX_PROJECT_RULE_PREVIEW_BYTES, MAX_WORKSPACE_PROJECT_RULES};
use uuid::Uuid;

use super::{
    ExtensionDiagnosticDomain, ExtensionDiagnosticSeverity, ExtensionDiscoveryDiagnostic,
    ProjectRuleEffectiveness, ProjectRuleEntry, ProjectRuleScope,
    diagnostics::local_path_error_diagnostic,
};

/// Immutable workspace context shared across recursive rule discovery helpers.
struct RuleScanContext<'a> {
    boundary_root: &'a Path,
    canonical_exec: &'a Path,
    workspace_id: Option<Uuid>,
    active_provider: Option<&'a str>,
}

/// Mutable accumulator tracking discovered rules, count bounds, and deduplication sets.
struct RuleScanState {
    out: DiscoveredProjectRules,
    workspace_rule_count: usize,
    seen_paths: HashSet<PathBuf>,
    visited_rule_dirs: HashSet<PathBuf>,
}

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
    let mut state = RuleScanState {
        out: DiscoveredProjectRules::default(),
        workspace_rule_count: 0,
        seen_paths: HashSet::new(),
        visited_rule_dirs: HashSet::new(),
    };

    if let Some(home) = home_dir {
        scan_user_global_rules(home, active_provider, &mut state.out, &mut state.seen_paths);
    }

    let Some(exec_root) = execution_root else {
        return state.out;
    };
    let canonical_exec = match resolve_local_canonical_path(exec_root) {
        Ok((path, _)) => path,
        Err(LocalPathError::NetworkPath) => {
            state.out.diagnostics.push(rule_diagnostic(
                "symlink_escape",
                ExtensionDiagnosticSeverity::Warning,
                Some(exec_root.to_string_lossy().into_owned()),
                "Blocked project rule discovery for network/UNC execution root",
            ));
            return state.out;
        }
        Err(_) => {
            state.out.diagnostics.push(rule_diagnostic(
                "rule_root_unreadable",
                ExtensionDiagnosticSeverity::Error,
                Some(exec_root.to_string_lossy().into_owned()),
                "Unable to resolve execution root directory for project rule discovery",
            ));
            return state.out;
        }
    };

    // Walk upward strictly to the nearest Git root; non-Git directories scan only `canonical_exec`.
    let boundary_root =
        find_nearest_git_root(&canonical_exec).unwrap_or_else(|| canonical_exec.clone());
    let scan_dirs = collect_ancestor_chain(&boundary_root, &canonical_exec);
    let ctx = RuleScanContext {
        boundary_root: &boundary_root,
        canonical_exec: &canonical_exec,
        workspace_id,
        active_provider,
    };

    for dir in &scan_dirs {
        let is_root_dir = dir == &boundary_root;
        for spec in WORKSPACE_RULE_SPECS {
            let candidate = dir.join(spec.file_name);
            if !path_entry_exists(&candidate) {
                continue;
            }
            if state.workspace_rule_count >= MAX_WORKSPACE_PROJECT_RULES {
                mark_rules_truncated(&mut state.out);
                return state.out;
            }
            let scope = if spec.local_override {
                ProjectRuleScope::LocalUncommitted
            } else if is_root_dir {
                ProjectRuleScope::RepoRoot
            } else {
                ProjectRuleScope::Subdirectory
            };
            if record_workspace_rule(&candidate, &ctx, scope, spec.recognized_by, &mut state) {
                state.workspace_rule_count += 1;
            }
        }

        scan_workspace_claude_rules_dir(dir, &ctx, is_root_dir, &mut state);
        if state.out.truncated {
            return state.out;
        }
    }

    state.out
}

/// Resolves and scans `<dir>/.claude/rules` without traversing network/UNC symlinks while
/// surfacing dangling `.claude` or `.claude/rules` links as `rule_unreadable`.
fn scan_workspace_claude_rules_dir(
    dir: &Path,
    ctx: &RuleScanContext<'_>,
    is_root_dir: bool,
    state: &mut RuleScanState,
) {
    let claude_dir = dir.join(".claude");
    if !path_entry_exists(&claude_dir) {
        return;
    }
    let claude_rules_dir = claude_dir.join("rules");
    let canonical_claude = match resolve_local_canonical_path_from_base(dir, Path::new(".claude")) {
        Ok((path, _)) => path,
        Err(err) => {
            push_claude_rules_error(state, ctx, &claude_rules_dir, &err);
            return;
        }
    };
    if !path_entry_exists(&canonical_claude.join("rules")) {
        return;
    }
    match resolve_local_canonical_path_from_base(&canonical_claude, Path::new("rules")) {
        Ok((canonical_dir, _)) => {
            if canonical_dir.is_dir() {
                scan_claude_rules_dir(&claude_rules_dir, &canonical_dir, ctx, is_root_dir, state);
            }
        }
        Err(err) => push_claude_rules_error(state, ctx, &claude_rules_dir, &err),
    }
}

/// Records a diagnostic for an unreadable or blocked `.claude/rules` path resolution.
fn push_claude_rules_error(
    state: &mut RuleScanState,
    ctx: &RuleScanContext<'_>,
    claude_rules_dir: &Path,
    err: &LocalPathError,
) {
    state.out.diagnostics.push(local_path_error_diagnostic(
        ExtensionDiagnosticDomain::Rule,
        Some(display_relative(claude_rules_dir, ctx.boundary_root)),
        err,
        "rule_unreadable",
        ExtensionDiagnosticSeverity::Error,
        ".claude/rules",
    ));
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
        let canonical = match resolve_local_canonical_path_from_base(home_dir, Path::new(rel_path))
        {
            Ok((resolved, _)) => resolved,
            Err(LocalPathError::Io(ref err)) if err.kind() == io::ErrorKind::NotFound => continue,
            Err(LocalPathError::NetworkPath) => {
                out.diagnostics.push(rule_diagnostic(
                    "symlink_escape",
                    ExtensionDiagnosticSeverity::Warning,
                    Some(format!("~/{rel_path}")),
                    "Blocked user-global rule symlink/junction targeting a network/UNC path",
                ));
                continue;
            }
            Err(_) => {
                if !path_entry_exists(&path) {
                    continue;
                }
                path.clone()
            }
        };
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

/// Scans `.claude/rules/*.md` allowing local non-network symlinks/junctions while blocking
/// UNC/network targets and deduplicating visited directories against cycles.
fn scan_claude_rules_dir(
    rules_dir: &Path,
    canonical_dir: &Path,
    ctx: &RuleScanContext<'_>,
    is_root_dir: bool,
    state: &mut RuleScanState,
) {
    if !state.visited_rule_dirs.insert(canonical_dir.to_path_buf()) {
        return;
    }

    let entries = match fs::read_dir(canonical_dir) {
        Ok(read_dir) => read_dir,
        Err(err) => {
            state.out.diagnostics.push(rule_diagnostic(
                "rule_unreadable",
                ExtensionDiagnosticSeverity::Error,
                Some(display_relative(rules_dir, ctx.boundary_root)),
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
                let name = dir_entry.file_name();
                let path = rules_dir.join(name);
                if path
                    .extension()
                    .and_then(|ext| ext.to_str())
                    .is_some_and(|ext| ext.eq_ignore_ascii_case("md"))
                {
                    md_paths.push(path);
                }
            }
            Err(err) => {
                state.out.diagnostics.push(rule_diagnostic(
                    "rule_unreadable",
                    ExtensionDiagnosticSeverity::Error,
                    Some(display_relative(rules_dir, ctx.boundary_root)),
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
        if state.workspace_rule_count >= MAX_WORKSPACE_PROJECT_RULES {
            mark_rules_truncated(&mut state.out);
            return;
        }
        if record_workspace_rule(&path, ctx, scope, &["claude"], state) {
            state.workspace_rule_count += 1;
        }
    }
}

/// Validates workspace boundary for one rule file, reads up to 100 KiB preview, and pushes it to `state.out`.
fn record_workspace_rule(
    candidate: &Path,
    ctx: &RuleScanContext<'_>,
    scope: ProjectRuleScope,
    recognized_by: &[&str],
    state: &mut RuleScanState,
) -> bool {
    let display_path = display_relative(candidate, ctx.boundary_root);
    let canonical = match resolve_local_canonical_path(candidate) {
        Ok((path, _)) => path,
        Err(LocalPathError::NetworkPath) => {
            state.out.diagnostics.push(local_path_error_diagnostic(
                ExtensionDiagnosticDomain::Rule,
                Some(display_path),
                &LocalPathError::NetworkPath,
                "rule_unreadable",
                ExtensionDiagnosticSeverity::Error,
                "project rule file",
            ));
            return false;
        }
        Err(err) => {
            let diagnostic = local_path_error_diagnostic(
                ExtensionDiagnosticDomain::Rule,
                Some(display_path.clone()),
                &err,
                "rule_unreadable",
                ExtensionDiagnosticSeverity::Error,
                "project rule file",
            );
            let msg = diagnostic.message.clone();
            state.out.diagnostics.push(diagnostic);
            state.out.rules.push(ProjectRuleEntry {
                id: format!("workspace:{display_path}"),
                title: file_title(candidate),
                scope,
                effectiveness: ProjectRuleEffectiveness::Unreadable,
                recognized_by: recognized_by.iter().map(|s| (*s).to_string()).collect(),
                display_path,
                relative_path: None,
                workspace_id: ctx.workspace_id,
                size_bytes: 0,
                truncated: false,
                preview: None,
                diagnostic: Some(msg),
            });
            return true;
        }
    };

    if !canonical.is_file() || !state.seen_paths.insert(canonical.clone()) {
        return false;
    }

    // Preserve the workspace-relative link path when `candidate` lives inside `canonical_exec`
    // so read-only preview and external open continue to work for symlinked/junctioned rules.
    let relative_path = candidate
        .strip_prefix(ctx.canonical_exec)
        .or_else(|_| canonical.strip_prefix(ctx.canonical_exec))
        .ok()
        .map(to_forward_slash_string);

    let entry = read_rule_entry(
        &canonical,
        format!("workspace:{display_path}"),
        file_title(&canonical),
        scope,
        recognized_by,
        ctx.active_provider,
        display_path,
        relative_path,
        ctx.workspace_id,
        &mut state.out,
    );
    state.out.rules.push(entry);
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
