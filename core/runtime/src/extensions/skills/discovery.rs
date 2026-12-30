//! Read-only skill discovery across standard workspace and user-global `SKILL.md` directories,
//! provider-native skill merging, workspace-over-user shadowing attribution, isolated Frontmatter
//! parsing diagnostics, local non-network symlink/junction traversal with network/UNC blocking,
//! and 128-skill / 250-char bounds.

use std::{
    collections::{HashMap, HashSet},
    fs::{self, File},
    io::{self, Read},
    path::{Path, PathBuf},
};

use pamu_platform::paths::{
    LocalPathError, resolve_local_canonical_path, resolve_local_canonical_path_from_base,
};
use pamu_provider_api::{
    MAX_SKILL_DESCRIPTION_CHARS, MAX_WORKSPACE_SKILLS, SlashCommandInfo, SlashCommandSource,
};
use uuid::Uuid;

use crate::extensions::{
    ExtensionDiagnosticDomain, ExtensionDiagnosticSeverity, ExtensionDiscoveryDiagnostic,
    SkillEntry, SkillScope, diagnostics::local_path_error_diagnostic,
};

/// Builds a typed skill discovery diagnostic entry.
fn skill_diagnostic(
    code: &str,
    severity: ExtensionDiagnosticSeverity,
    path: Option<String>,
    message: impl Into<String>,
) -> ExtensionDiscoveryDiagnostic {
    ExtensionDiscoveryDiagnostic {
        domain: ExtensionDiagnosticDomain::Skill,
        code: code.into(),
        severity,
        path,
        message: message.into(),
    }
}

use super::parse_skill_frontmatter;

/// Maximum bytes read from a single `SKILL.md` file when parsing metadata (64 KiB).
const MAX_SKILL_META_READ_BYTES: usize = 64 * 1024;

/// Result returned by scanning workspace, user-global, and provider-native skills.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct DiscoveredSkills {
    pub skills: Vec<SkillEntry>,
    pub truncated: bool,
    pub diagnostics: Vec<ExtensionDiscoveryDiagnostic>,
}

/// Descriptor for one standard skill root directory.
pub(super) struct SkillRootSpec {
    pub(super) relative_dir: &'static str,
    pub(super) source_label: &'static str,
    pub(super) recognized_by: &'static [&'static str],
}

/// Built-in session/control slash commands excluded from provider-native skill entries.
const NON_SKILL_BUILTIN_COMMANDS: &[&str] = &[
    "compact", "clear", "reset", "new", "logout", "login", "help", "model", "mode", "rename",
    "status", "cost", "doctor", "exit", "quit",
];

// Provider-specific roots precede shared fallback roots so per-provider overrides win within a scope.
pub(super) const WORKSPACE_SKILL_ROOTS: &[SkillRootSpec] = &[
    SkillRootSpec {
        relative_dir: ".codex/skills",
        source_label: ".codex/skills",
        recognized_by: &["codex"],
    },
    SkillRootSpec {
        relative_dir: ".opencode/skills",
        source_label: ".opencode/skills",
        recognized_by: &["opencode"],
    },
    SkillRootSpec {
        relative_dir: ".pi/skills",
        source_label: ".pi/skills",
        recognized_by: &["pi"],
    },
    SkillRootSpec {
        relative_dir: ".gemini/antigravity/skills",
        source_label: ".gemini/antigravity/skills",
        recognized_by: &["antigravity"],
    },
    SkillRootSpec {
        relative_dir: ".gemini/skills",
        source_label: ".gemini/skills",
        recognized_by: &["antigravity", "acp"],
    },
    SkillRootSpec {
        relative_dir: ".claude/skills",
        source_label: ".claude/skills",
        recognized_by: &["claude", "opencode"],
    },
    SkillRootSpec {
        relative_dir: ".agents/skills",
        source_label: ".agents/skills",
        recognized_by: &["claude", "codex", "opencode", "pi", "antigravity", "acp"],
    },
];

// Provider-specific roots precede shared fallback roots so per-provider overrides win within user scope.
pub(super) const USER_SKILL_ROOTS: &[SkillRootSpec] = &[
    SkillRootSpec {
        relative_dir: ".codex/skills",
        source_label: "~/.codex/skills",
        recognized_by: &["codex"],
    },
    SkillRootSpec {
        relative_dir: ".config/opencode/skills",
        source_label: "~/.config/opencode/skills",
        recognized_by: &["opencode"],
    },
    SkillRootSpec {
        relative_dir: ".pi/agent/skills",
        source_label: "~/.pi/agent/skills",
        recognized_by: &["pi"],
    },
    SkillRootSpec {
        relative_dir: ".gemini/antigravity/skills",
        source_label: "~/.gemini/antigravity/skills",
        recognized_by: &["antigravity"],
    },
    SkillRootSpec {
        relative_dir: ".gemini/skills",
        source_label: "~/.gemini/skills",
        recognized_by: &["antigravity", "acp"],
    },
    SkillRootSpec {
        relative_dir: ".claude/skills",
        source_label: "~/.claude/skills",
        recognized_by: &["claude", "opencode"],
    },
    SkillRootSpec {
        relative_dir: ".agents/skills",
        source_label: "~/.agents/skills",
        recognized_by: &["claude", "codex", "opencode", "pi", "antigravity", "acp"],
    },
];

/// Canonical home-relative directories of allowlisted user-global skill roots.
pub const USER_GLOBAL_SKILL_ROOT_RELATIVE_PATHS: &[&str] = &[
    ".codex/skills",
    ".config/opencode/skills",
    ".pi/agent/skills",
    ".gemini/antigravity/skills",
    ".gemini/skills",
    ".claude/skills",
    ".agents/skills",
];

/// Incremental within-scope skill collector preventing cross-provider merges while enforcing a hard cap.
struct SkillScopeAccumulator {
    skills: Vec<SkillEntry>,
    claimed_providers_by_name: HashMap<String, HashSet<String>>,
    max_entries: usize,
    truncated: bool,
}

impl SkillScopeAccumulator {
    /// Creates an empty collector accepting at most `max_entries` distinct skill entries.
    fn new(max_entries: usize) -> Self {
        Self {
            skills: Vec::new(),
            claimed_providers_by_name: HashMap::new(),
            max_entries,
            truncated: false,
        }
    }

    /// Returns whether the skill budget has been reached.
    fn is_at_capacity(&self) -> bool {
        self.skills.len() >= self.max_entries
    }

    /// Inserts `entry` for its unclaimed providers without overwriting another provider's metadata.
    fn push(&mut self, mut entry: SkillEntry) {
        let key = entry.name.to_ascii_lowercase();
        let claimed = self.claimed_providers_by_name.entry(key).or_default();
        if !entry.recognized_by.is_empty() {
            entry
                .recognized_by
                .retain(|provider| !claimed.contains(provider));
            if entry.recognized_by.is_empty() {
                return;
            }
        }
        if self.skills.len() >= self.max_entries {
            self.truncated = true;
            return;
        }
        claimed.extend(entry.recognized_by.iter().cloned());
        self.skills.push(entry);
    }
}

/// Shared immutable parameters for scanning one standard skill root directory.
struct SkillRootScanContext<'a> {
    workspace_boundary: Option<&'a Path>,
    workspace_id: Option<Uuid>,
    scope: SkillScope,
    spec: &'a SkillRootSpec,
    display_source_label: String,
}

/// Joins a slash-delimited relative directory onto `base`.
pub(super) fn join_relative_dir(base: &Path, relative_dir: &str) -> PathBuf {
    let mut joined = base.to_path_buf();
    for seg in relative_dir.split('/') {
        joined.push(seg);
    }
    joined
}

/// Resolves the effective user-global skill directory for `spec` from `roots` and optional canonical home.
pub(super) fn effective_user_root_for_spec(
    roots: &crate::extensions::ProviderConfigRoots,
    canonical_home: Option<&Path>,
    spec: &SkillRootSpec,
) -> Option<PathBuf> {
    match spec.relative_dir {
        ".claude/skills" => roots.effective_claude_dir().map(|d| d.join("skills")),
        ".codex/skills" => roots.effective_codex_dir().map(|d| d.join("skills")),
        ".config/opencode/skills" => roots.effective_opencode_dir().map(|d| d.join("skills")),
        ".pi/agent/skills" => roots.effective_pi_agent_dir().map(|d| d.join("skills")),
        ".gemini/antigravity/skills" => roots
            .antigravity_profile_dir
            .as_ref()
            .map(|d| d.join("skills"))
            .or_else(|| canonical_home.map(|home| join_relative_dir(home, rel_fallback(spec)))),
        rel => canonical_home.map(|home| join_relative_dir(home, rel)),
    }
}

/// Returns the home-relative fallback path for `spec`.
fn rel_fallback(spec: &SkillRootSpec) -> &str {
    spec.relative_dir
}

/// Records the single `skills_truncated` warning diagnostic on `out` when truncation first occurs.
fn mark_skills_truncated(out: &mut DiscoveredSkills) {
    if !out.truncated {
        out.truncated = true;
        out.diagnostics.push(skill_diagnostic(
            "skills_truncated",
            ExtensionDiagnosticSeverity::Warning,
            None,
            format!(
                "Discovered skills exceeded cap of {MAX_WORKSPACE_SKILLS}; remaining entries omitted"
            ),
        ));
    }
}

/// Discovers read-only workspace skills, user-global skills, and optional provider-native skills,
/// stopping traversal once `MAX_WORKSPACE_SKILLS` is reached without parsing remaining YAML files.
pub fn discover_skills(
    workspace_id: Option<Uuid>,
    execution_root: Option<&Path>,
    home_dir: Option<&Path>,
    provider_native_commands: &[SlashCommandInfo],
    active_provider: Option<&str>,
) -> DiscoveredSkills {
    let roots = crate::extensions::ProviderConfigRoots::from_home(home_dir);
    discover_skills_with_roots(
        workspace_id,
        execution_root,
        &roots,
        provider_native_commands,
        active_provider,
    )
}

/// Discovers read-only skills using resolved per-instance `ProviderConfigRoots`.
pub fn discover_skills_with_roots(
    workspace_id: Option<Uuid>,
    execution_root: Option<&Path>,
    roots: &crate::extensions::ProviderConfigRoots,
    provider_native_commands: &[SlashCommandInfo],
    active_provider: Option<&str>,
) -> DiscoveredSkills {
    let mut out = DiscoveredSkills::default();
    let mut ws_acc = SkillScopeAccumulator::new(MAX_WORKSPACE_SKILLS);
    scan_workspace_skill_roots(
        execution_root,
        workspace_id,
        active_provider,
        &mut ws_acc,
        &mut out.diagnostics,
    );

    let remaining_budget = MAX_WORKSPACE_SKILLS.saturating_sub(ws_acc.skills.len());
    let mut user_acc = SkillScopeAccumulator::new(remaining_budget);
    scan_user_skill_roots(roots, active_provider, &mut user_acc, &mut out.diagnostics);

    let mut ws_dedup = ws_acc.skills;
    let mut user_dedup = user_acc.skills;
    annotate_skill_shadowing(&mut ws_dedup, &mut user_dedup);

    let mut combined = Vec::with_capacity(ws_dedup.len() + user_dedup.len());
    combined.extend(ws_dedup);
    combined.extend(user_dedup);
    out.skills = combined;
    if ws_acc.truncated || user_acc.truncated {
        mark_skills_truncated(&mut out);
    }
    append_provider_native_skills_bounded(
        &mut out,
        provider_native_commands,
        active_provider,
        workspace_id,
    );
    out
}

/// Appends deduplicated provider-native slash commands to `out` while enforcing `MAX_WORKSPACE_SKILLS`.
pub fn append_provider_native_skills_bounded(
    out: &mut DiscoveredSkills,
    provider_native_commands: &[SlashCommandInfo],
    active_provider: Option<&str>,
    workspace_id: Option<Uuid>,
) {
    let overflowed = append_provider_native_skills(
        &mut out.skills,
        provider_native_commands,
        active_provider,
        workspace_id,
    );
    if overflowed || out.skills.len() > MAX_WORKSPACE_SKILLS {
        out.skills.truncate(MAX_WORKSPACE_SKILLS);
        mark_skills_truncated(out);
    }
}

/// Orders skill root specs so roots recognized by `active_provider` are scanned first,
/// preventing unrelated providers from exhausting the `MAX_WORKSPACE_SKILLS` cap.
fn prioritized_skill_roots(
    specs: &'static [SkillRootSpec],
    active_provider: Option<&str>,
) -> Vec<&'static SkillRootSpec> {
    let active = active_provider.map(str::trim).filter(|p| !p.is_empty());
    let mut prioritized = Vec::with_capacity(specs.len());
    if let Some(provider) = active {
        for spec in specs {
            if spec.recognized_by.contains(&provider) {
                prioritized.push(spec);
            }
        }
        for spec in specs {
            if !spec.recognized_by.contains(&provider) {
                prioritized.push(spec);
            }
        }
    } else {
        prioritized.extend(specs.iter());
    }
    prioritized
}

/// Scans all workspace-level skill roots beneath `execution_root`, prioritizing `active_provider`.
fn scan_workspace_skill_roots(
    execution_root: Option<&Path>,
    workspace_id: Option<Uuid>,
    active_provider: Option<&str>,
    acc: &mut SkillScopeAccumulator,
    diagnostics: &mut Vec<ExtensionDiscoveryDiagnostic>,
) {
    let Some(exec_root) = execution_root else {
        return;
    };
    let canonical_exec = match resolve_local_canonical_path(exec_root) {
        Ok((path, _)) => path,
        Err(LocalPathError::NetworkPath) => {
            diagnostics.push(skill_diagnostic(
                "symlink_escape",
                ExtensionDiagnosticSeverity::Warning,
                Some(exec_root.to_string_lossy().into_owned()),
                "Blocked skill discovery for network/UNC execution root",
            ));
            return;
        }
        Err(_) => {
            diagnostics.push(skill_diagnostic(
                "skill_root_unreadable",
                ExtensionDiagnosticSeverity::Error,
                Some(exec_root.to_string_lossy().into_owned()),
                "Unable to resolve execution root for skill discovery",
            ));
            return;
        }
    };
    let mut seen_files = HashSet::new();
    for spec in prioritized_skill_roots(WORKSPACE_SKILL_ROOTS, active_provider) {
        if acc.truncated {
            break;
        }
        let root = join_relative_dir(&canonical_exec, spec.relative_dir);
        let ctx = SkillRootScanContext {
            workspace_boundary: Some(&canonical_exec),
            workspace_id,
            scope: SkillScope::Workspace,
            spec,
            display_source_label: spec.source_label.to_string(),
        };
        scan_skill_root(&root, &ctx, acc, &mut seen_files, diagnostics);
    }
}

/// Scans all user-global skill roots using resolved `ProviderConfigRoots` (honoring `*CONFIG_DIR`/
/// `CODEX_HOME`/`PI_CODING_AGENT_DIR`/`XDG_CONFIG_HOME`) and prioritizing `active_provider`.
fn scan_user_skill_roots(
    roots: &crate::extensions::ProviderConfigRoots,
    active_provider: Option<&str>,
    acc: &mut SkillScopeAccumulator,
    diagnostics: &mut Vec<ExtensionDiscoveryDiagnostic>,
) {
    let canonical_home = match roots.home_dir.as_deref() {
        Some(home) => match resolve_local_canonical_path(home) {
            Ok((path, _)) => Some(path),
            Err(LocalPathError::NetworkPath) => {
                diagnostics.push(skill_diagnostic(
                    "symlink_escape",
                    ExtensionDiagnosticSeverity::Warning,
                    Some(home.to_string_lossy().into_owned()),
                    "Blocked user-global skill discovery for network/UNC home directory",
                ));
                return;
            }
            Err(_) => Some(home.to_path_buf()),
        },
        None => None,
    };
    let mut seen_files = HashSet::new();
    for spec in prioritized_skill_roots(USER_SKILL_ROOTS, active_provider) {
        if acc.truncated {
            break;
        }
        let Some(root) = effective_user_root_for_spec(roots, canonical_home.as_deref(), spec)
        else {
            continue;
        };
        let is_home_default = canonical_home.as_ref().is_some_and(|home| {
            root.strip_prefix(home)
                .ok()
                .is_some_and(|rel| rel.to_string_lossy().replace('\\', "/") == spec.relative_dir)
        });
        let display_source_label = if is_home_default {
            spec.source_label.to_string()
        } else {
            root.to_string_lossy().replace('\\', "/")
        };
        let ctx = SkillRootScanContext {
            workspace_boundary: None,
            workspace_id: None,
            scope: SkillScope::UserGlobal,
            spec,
            display_source_label,
        };
        scan_skill_root(&root, &ctx, acc, &mut seen_files, diagnostics);
    }
}

/// Annotates `shadows_user_global` and `shadowed_by_workspace` strictly across overlapping providers.
fn annotate_skill_shadowing(ws_dedup: &mut [SkillEntry], user_dedup: &mut [SkillEntry]) {
    let mut ws_providers_by_name: HashMap<String, HashSet<String>> = HashMap::new();
    for entry in ws_dedup.iter() {
        ws_providers_by_name
            .entry(entry.name.to_ascii_lowercase())
            .or_default()
            .extend(entry.recognized_by.iter().cloned());
    }
    let mut user_providers_by_name: HashMap<String, HashSet<String>> = HashMap::new();
    for entry in user_dedup.iter() {
        user_providers_by_name
            .entry(entry.name.to_ascii_lowercase())
            .or_default()
            .extend(entry.recognized_by.iter().cloned());
    }
    for entry in ws_dedup {
        if let Some(user_providers) = user_providers_by_name.get(&entry.name.to_ascii_lowercase())
            && entry
                .recognized_by
                .iter()
                .any(|provider| user_providers.contains(provider))
        {
            entry.shadows_user_global = true;
        }
    }
    for entry in user_dedup {
        if let Some(ws_providers) = ws_providers_by_name.get(&entry.name.to_ascii_lowercase())
            && !entry.recognized_by.is_empty()
            && entry
                .recognized_by
                .iter()
                .all(|provider| ws_providers.contains(provider))
        {
            entry.shadowed_by_workspace = true;
        }
    }
}

/// Appends provider-native skills not already shadowed for `active_provider`, returning whether any were omitted by the cap.
fn append_provider_native_skills(
    combined: &mut Vec<SkillEntry>,
    provider_native_commands: &[SlashCommandInfo],
    active_provider: Option<&str>,
    workspace_id: Option<Uuid>,
) -> bool {
    let provider_label = active_provider.unwrap_or("provider");
    let mut overflowed = false;
    for cmd in provider_native_commands {
        if cmd.source != SlashCommandSource::Native {
            continue;
        }
        let clean_name = cmd.name.trim().trim_start_matches('/').to_string();
        let clean_lower = clean_name.to_ascii_lowercase();
        let shadowed_for_provider = combined.iter().any(|existing| {
            existing.name.eq_ignore_ascii_case(&clean_name)
                && (existing.recognized_by.is_empty()
                    || active_provider
                        .is_none_or(|p| existing.recognized_by.iter().any(|r| r == p)))
        });
        if clean_name.is_empty()
            || NON_SKILL_BUILTIN_COMMANDS.contains(&clean_lower.as_str())
            || shadowed_for_provider
        {
            continue;
        }
        if combined.len() >= MAX_WORKSPACE_SKILLS {
            overflowed = true;
            break;
        }
        let (description, description_truncated) =
            truncate_skill_description(cmd.description.as_deref().unwrap_or(""));
        combined.push(SkillEntry {
            id: format!("native:{provider_label}:{clean_lower}"),
            name: clean_name,
            description,
            description_truncated,
            scope: SkillScope::ProviderNative,
            source_label: format!("{provider_label} native"),
            display_path: None,
            relative_path: None,
            workspace_id,
            shadowed_by_workspace: false,
            shadows_user_global: false,
            disabled_in_workspace: false,
            user_invocable: true,
            user_invocation_only: false,
            recognized_by: vec![provider_label.to_string()],
        });
    }
    overflowed
}

/// Scans single-level `<skill_root>/<folder>/SKILL.md` directories, allowing local non-network
/// symlinks/junctions while blocking UNC/network targets and truncating immediately at capacity.
fn scan_skill_root(
    skill_root: &Path,
    ctx: &SkillRootScanContext<'_>,
    acc: &mut SkillScopeAccumulator,
    seen_files: &mut HashSet<PathBuf>,
    diagnostics: &mut Vec<ExtensionDiscoveryDiagnostic>,
) {
    let resolved_root = match ctx.workspace_boundary.and_then(|boundary| {
        skill_root
            .strip_prefix(boundary)
            .ok()
            .map(|rel| (boundary, rel))
    }) {
        Some((boundary, rel)) => resolve_local_canonical_path_from_base(boundary, rel),
        None => resolve_local_canonical_path(skill_root),
    };
    let canonical_root = match resolved_root {
        Ok((path, _)) => path,
        Err(LocalPathError::Io(ref err)) if err.kind() == io::ErrorKind::NotFound => return,
        Err(err) => {
            diagnostics.push(local_path_error_diagnostic(
                ExtensionDiagnosticDomain::Skill,
                Some(ctx.display_source_label.clone()),
                &err,
                "skill_root_unreadable",
                ExtensionDiagnosticSeverity::Error,
                "skill directory",
            ));
            return;
        }
    };
    if !canonical_root.is_dir() {
        return;
    }

    let entries = match fs::read_dir(&canonical_root) {
        Ok(read_dir) => read_dir,
        Err(err) => {
            diagnostics.push(skill_diagnostic(
                "skill_root_unreadable",
                ExtensionDiagnosticSeverity::Error,
                Some(ctx.display_source_label.clone()),
                format!("Cannot read skill directory: {}", classify_io_err(&err)),
            ));
            return;
        }
    };

    let mut subdirs = Vec::new();
    for entry in entries {
        match entry {
            Ok(dir_entry) => subdirs.push(dir_entry.path()),
            Err(err) => {
                diagnostics.push(skill_diagnostic(
                    "skill_root_unreadable",
                    ExtensionDiagnosticSeverity::Error,
                    Some(ctx.display_source_label.clone()),
                    format!("Error reading skill directory: {}", classify_io_err(&err)),
                ));
            }
        }
    }
    subdirs.sort();

    for folder in subdirs {
        if acc.is_at_capacity() {
            if matches!(
                resolve_local_canonical_path_from_base(&folder, Path::new("SKILL.md")),
                Ok((target, _)) if target.is_file()
            ) {
                acc.truncated = true;
                return;
            }
            continue;
        }
        if let Some(entry) = load_skill_folder_entry(&folder, ctx, seen_files, diagnostics) {
            acc.push(entry);
        }
    }
}

/// Resolves `<folder>/SKILL.md` allowing local non-network symlinks/junctions while blocking
/// UNC/network targets and deduplicating canonical file paths.
fn resolve_contained_skill_file(
    folder: &Path,
    display_rel: &str,
    seen_files: &mut HashSet<PathBuf>,
    diagnostics: &mut Vec<ExtensionDiscoveryDiagnostic>,
) -> Option<PathBuf> {
    let canonical_file = match resolve_local_canonical_path_from_base(folder, Path::new("SKILL.md"))
    {
        Ok((path, _)) => path,
        Err(LocalPathError::Io(ref err)) if err.kind() == io::ErrorKind::NotFound => {
            return None;
        }
        Err(err) => {
            diagnostics.push(local_path_error_diagnostic(
                ExtensionDiagnosticDomain::Skill,
                Some(display_rel.to_string()),
                &err,
                "skill_unreadable",
                ExtensionDiagnosticSeverity::Error,
                "SKILL.md",
            ));
            return None;
        }
    };
    (canonical_file.is_file() && seen_files.insert(canonical_file.clone()))
        .then_some(canonical_file)
}

/// Validates and parses `<folder>/SKILL.md`, enforcing local non-network resolution and deduplication.
fn load_skill_folder_entry(
    folder: &Path,
    ctx: &SkillRootScanContext<'_>,
    seen_files: &mut HashSet<PathBuf>,
    diagnostics: &mut Vec<ExtensionDiscoveryDiagnostic>,
) -> Option<SkillEntry> {
    let folder_name = folder
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("skill")
        .to_string();
    let display_rel = format!("{}/{}/SKILL.md", ctx.display_source_label, folder_name);
    let canonical_file =
        resolve_contained_skill_file(folder, &display_rel, seen_files, diagnostics)?;

    let content = match read_skill_file(&canonical_file) {
        Ok(text) => text,
        Err(err) => {
            diagnostics.push(skill_diagnostic(
                "skill_unreadable",
                ExtensionDiagnosticSeverity::Error,
                Some(display_rel),
                format!("Cannot read SKILL.md: {}", classify_io_err(&err)),
            ));
            return None;
        }
    };
    let parsed = match parse_skill_frontmatter(&content, &folder_name) {
        Ok(meta) => meta,
        Err(reason) => {
            diagnostics.push(skill_diagnostic(
                "skill_frontmatter_invalid",
                ExtensionDiagnosticSeverity::Warning,
                Some(display_rel),
                reason,
            ));
            return None;
        }
    };

    let (description, description_truncated) = truncate_skill_description(&parsed.description);
    let relative_path = if ctx.scope == SkillScope::Workspace && ctx.workspace_boundary.is_some() {
        Some(display_rel.clone())
    } else {
        ctx.workspace_boundary
            .and_then(|boundary| canonical_file.strip_prefix(boundary).ok())
            .map(|rel| rel.to_string_lossy().replace('\\', "/"))
    };
    let scope_prefix = match ctx.scope {
        SkillScope::Workspace => "workspace",
        SkillScope::UserGlobal => "user",
        SkillScope::ProviderNative => "native",
    };
    Some(SkillEntry {
        id: format!("{scope_prefix}:{display_rel}"),
        name: parsed.name,
        description,
        description_truncated,
        scope: ctx.scope,
        source_label: ctx.display_source_label.clone(),
        display_path: Some(display_rel),
        relative_path,
        workspace_id: ctx.workspace_id,
        shadowed_by_workspace: false,
        shadows_user_global: false,
        disabled_in_workspace: false,
        user_invocable: parsed.user_invocable,
        user_invocation_only: parsed.user_invocation_only,
        recognized_by: ctx
            .spec
            .recognized_by
            .iter()
            .map(|s| (*s).to_string())
            .collect(),
    })
}

/// Truncates a skill description to at most `MAX_SKILL_DESCRIPTION_CHARS` (250) Unicode scalar chars.
fn truncate_skill_description(raw: &str) -> (String, bool) {
    let collapsed = raw.split_whitespace().collect::<Vec<_>>().join(" ");
    let mut chars = collapsed.chars();
    let truncated_str: String = chars.by_ref().take(MAX_SKILL_DESCRIPTION_CHARS).collect();
    if chars.next().is_some() {
        (truncated_str, true)
    } else {
        (truncated_str, false)
    }
}

/// Reads up to `MAX_SKILL_META_READ_BYTES` from a `SKILL.md` file as UTF-8.
fn read_skill_file(path: &Path) -> io::Result<String> {
    let file = File::open(path)?;
    let mut bytes = Vec::new();
    file.take(MAX_SKILL_META_READ_BYTES as u64)
        .read_to_end(&mut bytes)?;
    match String::from_utf8(bytes) {
        Ok(text) => Ok(text),
        Err(err) => {
            let utf8_err = err.utf8_error();
            let raw = err.into_bytes();
            // Tolerate a trailing incomplete UTF-8 sequence caused solely by hitting the 64 KiB read cap.
            if raw.len() == MAX_SKILL_META_READ_BYTES && utf8_err.error_len().is_none() {
                let valid = utf8_err.valid_up_to();
                Ok(String::from_utf8(raw[..valid].to_vec()).unwrap_or_default())
            } else {
                Err(io::Error::new(io::ErrorKind::InvalidData, "invalid utf8"))
            }
        }
    }
}

/// Classifies an I/O error into a controlled diagnostic summary without leaking host paths.
fn classify_io_err(error: &io::Error) -> &'static str {
    match error.kind() {
        io::ErrorKind::PermissionDenied => "permission denied (EACCES)",
        io::ErrorKind::InvalidData => "invalid UTF-8 encoding",
        io::ErrorKind::NotFound => "file or symlink target not found",
        _ => "filesystem read error",
    }
}
