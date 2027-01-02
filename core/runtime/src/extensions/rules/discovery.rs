//! Read-only project rule file discovery following local non-network symlinks and Windows NTFS
//! junctions (with visited-directory deduplication and network/UNC blocking) and explicit EACCES
//! diagnostics.
//!
//! Pamu NEVER injects or concatenates discovered project rule text into turn prompts.

use std::{
    collections::{HashMap, HashSet},
    fs, io,
    path::{Path, PathBuf},
};

use pamu_platform::paths::{
    LocalPathError, resolve_local_canonical_path, resolve_local_canonical_path_from_base,
};
use pamu_provider_api::MAX_WORKSPACE_PROJECT_RULES;
use uuid::Uuid;

use crate::extensions::{
    ExtensionDiagnosticDomain, ExtensionDiagnosticSeverity, ProjectRuleEffectiveness,
    ProjectRuleEntry, ProjectRuleScope, ProviderConfigRoots,
    diagnostics::local_path_error_diagnostic,
};

use super::path_resolution::user_global_rule_candidates;
use super::preview::{
    DiscoveredProjectRules, classify_io_err, collect_ancestor_chain, display_relative, file_title,
    find_nearest_git_root, is_ide_only_rule, mark_rules_truncated, path_entry_exists,
    read_rule_entry, rule_diagnostic, to_forward_slash_string,
};

/// Immutable workspace context shared across recursive rule discovery helpers.
struct RuleScanContext<'a> {
    boundary_root: &'a Path,
    canonical_exec: &'a Path,
    workspace_id: Option<Uuid>,
    active_provider: Option<&'a str>,
}

/// Mutable accumulator tracking discovered rules, count bounds, and deduplication maps.
struct RuleScanState {
    out: DiscoveredProjectRules,
    workspace_rule_count: usize,
    seen_paths: HashMap<PathBuf, usize>,
    visited_rule_dirs: HashSet<PathBuf>,
}

/// Priority pass guaranteeing active-provider rules across the entire ancestor chain are
/// discovered before external IDE-only rules (`.cursor/rules`, `.cursorrules`, etc.) consume the cap.
#[derive(Clone, Copy, PartialEq, Eq)]
enum RulePriorityPass {
    AgentRules,
    IdeOnlyRules,
}

/// Merges `recognized_by` into an existing rule entry on canonical path collision (and upgrades
/// effectiveness to `Active` if the merged provider matches `active_provider`).
fn merge_rule_recognized_by(
    out: &mut DiscoveredProjectRules,
    seen_paths: &HashMap<PathBuf, usize>,
    canonical: &Path,
    recognized_by: &[&str],
    active_provider: Option<&str>,
) -> bool {
    let Some(&idx) = seen_paths.get(canonical) else {
        return false;
    };
    let entry = &mut out.rules[idx];
    for &provider in recognized_by {
        if !entry
            .recognized_by
            .iter()
            .any(|existing| existing.eq_ignore_ascii_case(provider))
        {
            entry.recognized_by.push(provider.to_string());
        }
    }
    if entry.effectiveness == ProjectRuleEffectiveness::DiscoveredOnly
        && active_provider.is_some_and(|active| {
            recognized_by
                .iter()
                .any(|provider| provider.eq_ignore_ascii_case(active))
        })
    {
        entry.effectiveness = ProjectRuleEffectiveness::Active;
    }
    true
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
    RuleFileSpec {
        file_name: ".cursorrules",
        recognized_by: &["cursor"],
        local_override: false,
    },
    RuleFileSpec {
        file_name: ".windsurfrules",
        recognized_by: &["windsurf"],
        local_override: false,
    },
];

/// Static descriptor of one nested single-file project rule path under a workspace directory.
struct NestedRuleFileSpec {
    parent_dir: &'static str,
    file_name: &'static str,
    recognized_by: &'static [&'static str],
}

const NESTED_WORKSPACE_RULE_SPECS: &[NestedRuleFileSpec] = &[
    NestedRuleFileSpec {
        parent_dir: ".claude",
        file_name: "CLAUDE.md",
        recognized_by: &["claude"],
    },
    NestedRuleFileSpec {
        parent_dir: ".github",
        file_name: "copilot-instructions.md",
        recognized_by: &["copilot"],
    },
];

/// Static descriptor of a bounded recursive rules directory under a workspace directory.
struct NestedRuleDirSpec {
    parent_dir: &'static str,
    child_dir: &'static str,
    label: &'static str,
    extensions: &'static [&'static str],
    recognized_by: &'static [&'static str],
}

const NESTED_WORKSPACE_RULE_DIR_SPECS: &[NestedRuleDirSpec] = &[
    NestedRuleDirSpec {
        parent_dir: ".claude",
        child_dir: "rules",
        label: ".claude/rules",
        extensions: &["md"],
        recognized_by: &["claude"],
    },
    NestedRuleDirSpec {
        parent_dir: ".cursor",
        child_dir: "rules",
        label: ".cursor/rules",
        extensions: &["mdc", "md"],
        recognized_by: &["cursor"],
    },
];

/// Returns whether a rule recognized by `recognized_by` should be discovered for `active_provider`.
/// External IDE-only rules (`cursor`, `windsurf`, `copilot`) are always discovered read-only with
/// `ProjectRuleEffectiveness::DiscoveredOnly`, while Pamu agent rules are scoped to `active_provider`
/// when specified.
fn rule_matches_provider(recognized_by: &[&str], active_provider: Option<&str>) -> bool {
    if is_ide_only_rule(recognized_by) {
        return true;
    }
    match active_provider.map(str::trim).filter(|p| !p.is_empty()) {
        Some(provider) => recognized_by
            .iter()
            .any(|item| item.eq_ignore_ascii_case(provider)),
        None => true,
    }
}

/// Returns whether `recognized_by` belongs to `pass` and matches `active_provider`.
fn rule_matches_pass(
    recognized_by: &[&str],
    active_provider: Option<&str>,
    pass: RulePriorityPass,
) -> bool {
    match pass {
        RulePriorityPass::AgentRules => {
            !is_ide_only_rule(recognized_by)
                && rule_matches_provider(recognized_by, active_provider)
        }
        RulePriorityPass::IdeOnlyRules => is_ide_only_rule(recognized_by),
    }
}
/// Discovers read-only project rules for an optional workspace execution root and user global scope,
/// scoped to `active_provider` (`"claude"`, `"codex"`, etc.) when specified.
pub fn discover_project_rules(
    workspace_id: Option<Uuid>,
    execution_root: Option<&Path>,
    active_provider: Option<&str>,
    home_dir: Option<&Path>,
) -> DiscoveredProjectRules {
    let roots = ProviderConfigRoots::from_home(home_dir);
    discover_project_rules_with_roots(workspace_id, execution_root, active_provider, &roots)
}

/// Discovers read-only project rules using resolved per-instance `ProviderConfigRoots`.
pub fn discover_project_rules_with_roots(
    workspace_id: Option<Uuid>,
    execution_root: Option<&Path>,
    active_provider: Option<&str>,
    roots: &ProviderConfigRoots,
) -> DiscoveredProjectRules {
    let mut state = RuleScanState {
        out: DiscoveredProjectRules::default(),
        workspace_rule_count: 0,
        seen_paths: HashMap::new(),
        visited_rule_dirs: HashSet::new(),
    };

    scan_user_global_rules(
        roots,
        active_provider,
        &mut state.out,
        &mut state.seen_paths,
    );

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

    // Scan active agent rules across the entire ancestor chain before external IDE-only rules
    // so large `.cursor/rules` directories cannot starve active provider rules under the 32 cap.
    for pass in [RulePriorityPass::AgentRules, RulePriorityPass::IdeOnlyRules] {
        for dir in &scan_dirs {
            let is_root_dir = dir == &boundary_root;
            if !scan_workspace_rule_dir(dir, is_root_dir, pass, &ctx, &mut state) {
                return state.out;
            }
        }
    }

    state.out
}

/// Scans one workspace directory for top-level, nested single-file, and nested directory rules
/// belonging to `pass`. Returns `false` if workspace rule discovery hit the truncation cap.
fn scan_workspace_rule_dir(
    dir: &Path,
    is_root_dir: bool,
    pass: RulePriorityPass,
    ctx: &RuleScanContext<'_>,
    state: &mut RuleScanState,
) -> bool {
    let dir_scope = if is_root_dir {
        ProjectRuleScope::RepoRoot
    } else {
        ProjectRuleScope::Subdirectory
    };

    for spec in WORKSPACE_RULE_SPECS {
        if !rule_matches_pass(spec.recognized_by, ctx.active_provider, pass) {
            continue;
        }
        let candidate = dir.join(spec.file_name);
        if !path_entry_exists(&candidate) {
            continue;
        }
        let scope = if spec.local_override {
            ProjectRuleScope::LocalUncommitted
        } else {
            dir_scope
        };
        if !try_record_workspace_rule(&candidate, ctx, scope, spec.recognized_by, state) {
            return false;
        }
    }

    for nested in NESTED_WORKSPACE_RULE_SPECS {
        if !rule_matches_pass(nested.recognized_by, ctx.active_provider, pass) {
            continue;
        }
        let candidate = dir.join(nested.parent_dir).join(nested.file_name);
        if !path_entry_exists(&candidate) {
            continue;
        }
        if !try_record_workspace_rule(&candidate, ctx, dir_scope, nested.recognized_by, state) {
            return false;
        }
    }

    for dir_spec in NESTED_WORKSPACE_RULE_DIR_SPECS {
        if !rule_matches_pass(dir_spec.recognized_by, ctx.active_provider, pass) {
            continue;
        }
        scan_workspace_nested_rules_dir(dir, dir_spec, ctx, is_root_dir, state);
        if state.out.truncated {
            return false;
        }
    }

    true
}

/// Checks canonical path collision before enforcing `MAX_WORKSPACE_PROJECT_RULES` so symlinked
/// aliases still merge `recognized_by` even at capacity; returns `false` on truncation.
fn try_record_workspace_rule(
    candidate: &Path,
    ctx: &RuleScanContext<'_>,
    scope: ProjectRuleScope,
    recognized_by: &[&str],
    state: &mut RuleScanState,
) -> bool {
    if state.workspace_rule_count >= MAX_WORKSPACE_PROJECT_RULES {
        if let Ok((canonical, _)) = resolve_local_canonical_path(candidate)
            && merge_rule_recognized_by(
                &mut state.out,
                &state.seen_paths,
                &canonical,
                recognized_by,
                ctx.active_provider,
            )
        {
            return true;
        }
        mark_rules_truncated(&mut state.out);
        return false;
    }
    if record_workspace_rule(candidate, ctx, scope, recognized_by, state) {
        state.workspace_rule_count += 1;
    }
    true
}

/// Resolves and scans a nested workspace rules directory (`.claude/rules` or `.cursor/rules`)
/// without traversing network/UNC symlinks while surfacing dangling links as `rule_unreadable`.
fn scan_workspace_nested_rules_dir(
    dir: &Path,
    spec: &NestedRuleDirSpec,
    ctx: &RuleScanContext<'_>,
    is_root_dir: bool,
    state: &mut RuleScanState,
) {
    let parent_dir = dir.join(spec.parent_dir);
    if !path_entry_exists(&parent_dir) {
        return;
    }
    let rules_dir = parent_dir.join(spec.child_dir);
    let canonical_parent =
        match resolve_local_canonical_path_from_base(dir, Path::new(spec.parent_dir)) {
            Ok((path, _)) => path,
            Err(err) => {
                push_nested_rules_error(state, ctx, &rules_dir, spec.label, &err);
                return;
            }
        };
    if !path_entry_exists(&canonical_parent.join(spec.child_dir)) {
        return;
    }
    match resolve_local_canonical_path_from_base(&canonical_parent, Path::new(spec.child_dir)) {
        Ok((canonical_dir, _)) => {
            if canonical_dir.is_dir() {
                scan_nested_rules_dir(&rules_dir, &canonical_dir, spec, ctx, is_root_dir, state);
            }
        }
        Err(err) => push_nested_rules_error(state, ctx, &rules_dir, spec.label, &err),
    }
}

/// Records a diagnostic for an unreadable or blocked nested rules directory resolution.
fn push_nested_rules_error(
    state: &mut RuleScanState,
    ctx: &RuleScanContext<'_>,
    rules_dir: &Path,
    label: &str,
    err: &LocalPathError,
) {
    state.out.diagnostics.push(local_path_error_diagnostic(
        ExtensionDiagnosticDomain::Rule,
        Some(display_relative(rules_dir, ctx.boundary_root)),
        err,
        "rule_unreadable",
        ExtensionDiagnosticSeverity::Error,
        label,
    ));
}

/// Scans standard user-global rule files using resolved `ProviderConfigRoots` (honoring
/// `CLAUDE_CONFIG_DIR`, `CODEX_HOME`, `OPENCODE_CONFIG_DIR`/`XDG_CONFIG_HOME`, and `PI_CODING_AGENT_DIR`).
fn scan_user_global_rules(
    roots: &ProviderConfigRoots,
    active_provider: Option<&str>,
    out: &mut DiscoveredProjectRules,
    seen_paths: &mut HashMap<PathBuf, usize>,
) {
    let candidates = user_global_rule_candidates(roots);

    for (base_opt, file_name, rel_path, recognized_by) in candidates {
        if !rule_matches_provider(recognized_by, active_provider) {
            continue;
        }
        let Some(base_dir) = base_opt else {
            continue;
        };
        let path = base_dir.join(file_name);
        let display_path = format_user_rule_display_path(roots, &path);
        let canonical = match resolve_local_canonical_path(&path) {
            Ok((resolved, _)) => resolved,
            Err(LocalPathError::Io(ref err))
                if err.kind() == io::ErrorKind::NotFound && !path_entry_exists(&path) =>
            {
                continue;
            }
            Err(err) => {
                out.diagnostics.push(local_path_error_diagnostic(
                    ExtensionDiagnosticDomain::Rule,
                    Some(display_path),
                    &err,
                    "rule_unreadable",
                    ExtensionDiagnosticSeverity::Error,
                    "user-global rule file",
                ));
                continue;
            }
        };
        if !canonical.is_file() {
            continue;
        }
        if merge_rule_recognized_by(out, seen_paths, &canonical, recognized_by, active_provider) {
            continue;
        }
        let title = file_name.to_string();
        let entry = read_rule_entry(
            &canonical,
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
        seen_paths.insert(canonical, out.rules.len());
        out.rules.push(entry);
    }
}

/// Formats a user-global rule path relative to `home_dir` when inside it, otherwise absolute.
fn format_user_rule_display_path(roots: &ProviderConfigRoots, path: &Path) -> String {
    let rel = roots
        .home_dir
        .as_deref()
        .and_then(|home| path.strip_prefix(home).ok());
    rel.map_or_else(
        || path.to_string_lossy().into_owned(),
        |r| format!("~/{}", r.to_string_lossy().replace('\\', "/")),
    )
}

/// Maximum recursive directory depth scanned inside nested rules directories.
const MAX_RULES_DIR_DEPTH: usize = 4;
/// Upper bound on candidate rule file paths collected before sorting and deduplicating rules.
const MAX_RULES_SCAN_CANDIDATES: usize = MAX_WORKSPACE_PROJECT_RULES * 4;

/// Scans one nested rules directory (bounded to `MAX_RULES_DIR_DEPTH`) in deterministic order.
fn scan_nested_rules_dir(
    rules_dir: &Path,
    canonical_dir: &Path,
    spec: &NestedRuleDirSpec,
    ctx: &RuleScanContext<'_>,
    is_root_dir: bool,
    state: &mut RuleScanState,
) {
    let (mut rule_paths, mut truncated) = (Vec::new(), false);
    collect_nested_rule_files(
        rules_dir,
        canonical_dir,
        0,
        spec,
        ctx,
        state,
        &mut rule_paths,
        &mut truncated,
    );
    rule_paths.sort();
    let scope = if is_root_dir {
        ProjectRuleScope::RepoRoot
    } else {
        ProjectRuleScope::Subdirectory
    };
    for path in rule_paths {
        if !try_record_workspace_rule(&path, ctx, scope, spec.recognized_by, state) {
            return;
        }
    }
    if truncated {
        mark_rules_truncated(&mut state.out);
    }
}

/// Recursively collects matching rule files in sorted directory order up to `MAX_RULES_DIR_DEPTH`.
#[expect(
    clippy::too_many_arguments,
    reason = "recursive directory walker threads explicit bounded-scan accumulators without extra wrapper allocation"
)]
fn collect_nested_rule_files(
    display_dir: &Path,
    canonical_dir: &Path,
    depth: usize,
    spec: &NestedRuleDirSpec,
    ctx: &RuleScanContext<'_>,
    state: &mut RuleScanState,
    rule_paths: &mut Vec<PathBuf>,
    scan_truncated: &mut bool,
) {
    if depth > MAX_RULES_DIR_DEPTH
        || *scan_truncated
        || !state.visited_rule_dirs.insert(canonical_dir.to_path_buf())
    {
        return;
    }
    let rel_dir = || Some(display_relative(display_dir, ctx.boundary_root));
    let entries = match fs::read_dir(canonical_dir) {
        Ok(read_dir) => read_dir,
        Err(err) => {
            state.out.diagnostics.push(rule_diagnostic(
                "rule_unreadable",
                ExtensionDiagnosticSeverity::Error,
                rel_dir(),
                format!(
                    "Cannot read {} directory: {}",
                    spec.label,
                    classify_io_err(&err)
                ),
            ));
            return;
        }
    };
    let mut names = Vec::new();
    for entry in entries {
        match entry {
            Ok(dir_entry)
                if !matches!(
                    dir_entry.file_name().to_string_lossy().as_ref(),
                    ".git" | "node_modules"
                ) =>
            {
                names.push(dir_entry.file_name())
            }
            Ok(_) => {}
            Err(err) => state.out.diagnostics.push(rule_diagnostic(
                "rule_unreadable",
                ExtensionDiagnosticSeverity::Error,
                rel_dir(),
                format!("Error iterating {}: {}", spec.label, classify_io_err(&err)),
            )),
        }
    }
    names.sort();
    let mut subdirs = Vec::new();
    for name in names {
        let path = display_dir.join(&name);
        let entry_canon =
            match resolve_local_canonical_path_from_base(canonical_dir, Path::new(&name)) {
                Ok((canon, _)) => canon,
                Err(err) => {
                    state.out.diagnostics.push(local_path_error_diagnostic(
                        ExtensionDiagnosticDomain::Rule,
                        Some(display_relative(&path, ctx.boundary_root)),
                        &err,
                        "rule_unreadable",
                        ExtensionDiagnosticSeverity::Error,
                        "project rule entry",
                    ));
                    continue;
                }
            };
        if entry_canon.is_dir() && depth < MAX_RULES_DIR_DEPTH {
            subdirs.push((path, entry_canon));
        } else if !entry_canon.is_dir()
            && path.extension().and_then(|e| e.to_str()).is_some_and(|e| {
                spec.extensions
                    .iter()
                    .any(|allowed| e.eq_ignore_ascii_case(allowed))
            })
        {
            if rule_paths.len() >= MAX_RULES_SCAN_CANDIDATES {
                *scan_truncated = true;
                return;
            }
            rule_paths.push(path);
        }
    }
    for (sub_display, sub_canon) in subdirs {
        collect_nested_rule_files(
            &sub_display,
            &sub_canon,
            depth + 1,
            spec,
            ctx,
            state,
            rule_paths,
            scan_truncated,
        );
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

    if !canonical.is_file() {
        return false;
    }
    if merge_rule_recognized_by(
        &mut state.out,
        &state.seen_paths,
        &canonical,
        recognized_by,
        ctx.active_provider,
    ) {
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
    state.seen_paths.insert(canonical, state.out.rules.len());
    state.out.rules.push(entry);
    true
}
