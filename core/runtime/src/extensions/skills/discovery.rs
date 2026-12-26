//! Read-only skill discovery across standard workspace and user-global `SKILL.md` directories,
//! provider-native skill merging, workspace-over-user shadowing attribution, isolated Frontmatter
//! parsing diagnostics, symlink/junction boundary enforcement, and 128-skill / 250-char bounds.

use std::{
    collections::{HashMap, HashSet},
    fs::{self, File},
    io::{self, Read},
    path::{Path, PathBuf},
};

use pamu_provider_api::{
    MAX_SKILL_DESCRIPTION_CHARS, MAX_WORKSPACE_SKILLS, SlashCommandInfo, SlashCommandSource,
};
use uuid::Uuid;

use crate::extensions::{
    ExtensionDiagnosticDomain, ExtensionDiagnosticSeverity, ExtensionDiscoveryDiagnostic,
    SkillEntry, SkillScope,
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
struct SkillRootSpec {
    segments: &'static [&'static str],
    source_label: &'static str,
    recognized_by: &'static [&'static str],
}

const WORKSPACE_SKILL_ROOTS: &[SkillRootSpec] = &[
    SkillRootSpec {
        segments: &[".agents", "skills"],
        source_label: ".agents/skills",
        recognized_by: &["codex", "opencode", "pi", "antigravity", "acp"],
    },
    SkillRootSpec {
        segments: &[".claude", "skills"],
        source_label: ".claude/skills",
        recognized_by: &["claude"],
    },
    SkillRootSpec {
        segments: &[".codex", "skills"],
        source_label: ".codex/skills",
        recognized_by: &["codex"],
    },
    SkillRootSpec {
        segments: &[".gemini", "skills"],
        source_label: ".gemini/skills",
        recognized_by: &["antigravity", "acp"],
    },
];

/// Canonical home-relative directories of allowlisted user-global skill roots.
pub const USER_GLOBAL_SKILL_ROOT_RELATIVE_PATHS: &[&str] = &[
    ".agents/skills",
    ".claude/skills",
    ".codex/skills",
    ".gemini/skills",
    ".config/opencode/skills",
    ".pi/agent/skills",
];

const USER_SKILL_ROOTS: &[SkillRootSpec] = &[
    SkillRootSpec {
        segments: &[".agents", "skills"],
        source_label: "~/.agents/skills",
        recognized_by: &["codex", "opencode", "pi", "antigravity", "acp"],
    },
    SkillRootSpec {
        segments: &[".claude", "skills"],
        source_label: "~/.claude/skills",
        recognized_by: &["claude"],
    },
    SkillRootSpec {
        segments: &[".codex", "skills"],
        source_label: "~/.codex/skills",
        recognized_by: &["codex"],
    },
    SkillRootSpec {
        segments: &[".gemini", "skills"],
        source_label: "~/.gemini/skills",
        recognized_by: &["antigravity", "acp"],
    },
    SkillRootSpec {
        segments: &[".config", "opencode", "skills"],
        source_label: "~/.config/opencode/skills",
        recognized_by: &["opencode"],
    },
    SkillRootSpec {
        segments: &[".pi", "agent", "skills"],
        source_label: "~/.pi/agent/skills",
        recognized_by: &["pi"],
    },
];

/// Incremental within-scope skill collector deduplicating by lowercase name while enforcing a hard cap.
struct SkillScopeAccumulator {
    skills: Vec<SkillEntry>,
    index_by_name: HashMap<String, usize>,
    max_entries: usize,
    truncated: bool,
}

impl SkillScopeAccumulator {
    /// Creates an empty collector accepting at most `max_entries` unique skills.
    fn new(max_entries: usize) -> Self {
        Self {
            skills: Vec::new(),
            index_by_name: HashMap::new(),
            max_entries,
            truncated: false,
        }
    }

    /// Returns whether the unique skill budget has been reached.
    fn is_at_capacity(&self) -> bool {
        self.skills.len() >= self.max_entries
    }

    /// Merges `entry` by lowercase name or inserts it when budget remains.
    fn push(&mut self, entry: SkillEntry) {
        let key = entry.name.to_ascii_lowercase();
        if let Some(&idx) = self.index_by_name.get(&key) {
            for provider in entry.recognized_by {
                if !self.skills[idx].recognized_by.contains(&provider) {
                    self.skills[idx].recognized_by.push(provider);
                }
            }
        } else if self.skills.len() < self.max_entries {
            self.index_by_name.insert(key, self.skills.len());
            self.skills.push(entry);
        } else {
            self.truncated = true;
        }
    }
}

/// Shared immutable parameters for scanning one standard skill root directory.
struct SkillRootScanContext<'a> {
    workspace_boundary: Option<&'a Path>,
    workspace_id: Option<Uuid>,
    scope: SkillScope,
    spec: &'a SkillRootSpec,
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
    let mut out = DiscoveredSkills::default();
    let mut ws_acc = SkillScopeAccumulator::new(MAX_WORKSPACE_SKILLS);
    scan_workspace_skill_roots(
        execution_root,
        workspace_id,
        &mut ws_acc,
        &mut out.diagnostics,
    );

    let remaining_budget = MAX_WORKSPACE_SKILLS.saturating_sub(ws_acc.skills.len());
    let mut user_acc = SkillScopeAccumulator::new(remaining_budget);
    scan_user_skill_roots(home_dir, &mut user_acc, &mut out.diagnostics);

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

/// Scans all workspace-level skill roots beneath `execution_root`.
fn scan_workspace_skill_roots(
    execution_root: Option<&Path>,
    workspace_id: Option<Uuid>,
    acc: &mut SkillScopeAccumulator,
    diagnostics: &mut Vec<ExtensionDiscoveryDiagnostic>,
) {
    let Some(exec_root) = execution_root else {
        return;
    };
    let Ok(canonical_exec) = dunce::canonicalize(exec_root) else {
        diagnostics.push(skill_diagnostic(
            "skill_root_unreadable",
            ExtensionDiagnosticSeverity::Error,
            Some(exec_root.to_string_lossy().into_owned()),
            "Unable to resolve execution root for skill discovery",
        ));
        return;
    };
    let mut seen_files = HashSet::new();
    for spec in WORKSPACE_SKILL_ROOTS {
        if acc.truncated {
            break;
        }
        let mut root = canonical_exec.clone();
        for seg in spec.segments {
            root.push(seg);
        }
        let ctx = SkillRootScanContext {
            workspace_boundary: Some(&canonical_exec),
            workspace_id,
            scope: SkillScope::Workspace,
            spec,
        };
        scan_skill_root(&root, &ctx, acc, &mut seen_files, diagnostics);
    }
}

/// Scans all user-global skill roots beneath `home_dir`.
fn scan_user_skill_roots(
    home_dir: Option<&Path>,
    acc: &mut SkillScopeAccumulator,
    diagnostics: &mut Vec<ExtensionDiscoveryDiagnostic>,
) {
    let Some(home) = home_dir else {
        return;
    };
    let canonical_home = dunce::canonicalize(home).unwrap_or_else(|_| home.to_path_buf());
    let mut seen_files = HashSet::new();
    for spec in USER_SKILL_ROOTS {
        if acc.truncated {
            break;
        }
        let mut root = canonical_home.clone();
        for seg in spec.segments {
            root.push(seg);
        }
        let ctx = SkillRootScanContext {
            workspace_boundary: None,
            workspace_id: None,
            scope: SkillScope::UserGlobal,
            spec,
        };
        scan_skill_root(&root, &ctx, acc, &mut seen_files, diagnostics);
    }
}

/// Annotates `shadows_user_global` and `shadowed_by_workspace` across deduplicated scope lists.
fn annotate_skill_shadowing(ws_dedup: &mut [SkillEntry], user_dedup: &mut [SkillEntry]) {
    let ws_names: HashSet<String> = ws_dedup
        .iter()
        .map(|s| s.name.to_ascii_lowercase())
        .collect();
    let user_names: HashSet<String> = user_dedup
        .iter()
        .map(|s| s.name.to_ascii_lowercase())
        .collect();
    for entry in ws_dedup {
        if user_names.contains(&entry.name.to_ascii_lowercase()) {
            entry.shadows_user_global = true;
        }
    }
    for entry in user_dedup {
        if ws_names.contains(&entry.name.to_ascii_lowercase()) {
            entry.shadowed_by_workspace = true;
        }
    }
}

/// Appends provider-native skills not already discovered on disk, returning whether any were omitted by the cap.
fn append_provider_native_skills(
    combined: &mut Vec<SkillEntry>,
    provider_native_commands: &[SlashCommandInfo],
    active_provider: Option<&str>,
    workspace_id: Option<Uuid>,
) -> bool {
    let mut existing_names: HashSet<String> = combined
        .iter()
        .map(|s| s.name.to_ascii_lowercase())
        .collect();
    let provider_label = active_provider.unwrap_or("provider");
    let mut overflowed = false;
    for cmd in provider_native_commands {
        if cmd.source != SlashCommandSource::Native {
            continue;
        }
        let clean_name = cmd.name.trim().trim_start_matches('/').to_string();
        let clean_lower = clean_name.to_ascii_lowercase();
        if clean_name.is_empty() || existing_names.contains(&clean_lower) {
            continue;
        }
        if combined.len() >= MAX_WORKSPACE_SKILLS {
            overflowed = true;
            break;
        }
        existing_names.insert(clean_lower.clone());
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
            recognized_by: vec![provider_label.to_string()],
        });
    }
    overflowed
}

/// Scans single-level `<skill_root>/<folder>/SKILL.md` directories with boundary validation,
/// truncating immediately once `acc` reaches its skill budget without parsing remaining YAML files.
fn scan_skill_root(
    skill_root: &Path,
    ctx: &SkillRootScanContext<'_>,
    acc: &mut SkillScopeAccumulator,
    seen_files: &mut HashSet<PathBuf>,
    diagnostics: &mut Vec<ExtensionDiscoveryDiagnostic>,
) {
    if fs::symlink_metadata(skill_root).is_err() {
        return;
    }
    let canonical_root = match dunce::canonicalize(skill_root) {
        Ok(path) => path,
        Err(err) => {
            diagnostics.push(skill_diagnostic(
                "skill_root_unreadable",
                ExtensionDiagnosticSeverity::Error,
                Some(ctx.spec.source_label.to_string()),
                format!("Cannot access skill directory: {}", classify_io_err(&err)),
            ));
            return;
        }
    };
    if let Some(boundary) = ctx.workspace_boundary
        && !pamu_platform::paths::is_within_canonical_root(boundary, &canonical_root)
    {
        diagnostics.push(skill_diagnostic(
            "symlink_escape",
            ExtensionDiagnosticSeverity::Warning,
            Some(ctx.spec.source_label.to_string()),
            "Blocked skill root symlink/junction pointing outside workspace boundary",
        ));
        return;
    }

    let entries = match fs::read_dir(&canonical_root) {
        Ok(read_dir) => read_dir,
        Err(err) => {
            diagnostics.push(skill_diagnostic(
                "skill_root_unreadable",
                ExtensionDiagnosticSeverity::Error,
                Some(ctx.spec.source_label.to_string()),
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
                    Some(ctx.spec.source_label.to_string()),
                    format!("Error reading skill directory: {}", classify_io_err(&err)),
                ));
            }
        }
    }
    subdirs.sort();

    for folder in subdirs {
        if acc.is_at_capacity() {
            if fs::symlink_metadata(folder.join("SKILL.md")).is_ok() {
                acc.truncated = true;
                return;
            }
            continue;
        }
        if let Some(entry) = load_skill_folder_entry(
            &folder,
            ctx.workspace_boundary,
            ctx.workspace_id,
            ctx.scope,
            ctx.spec,
            seen_files,
            diagnostics,
        ) {
            acc.push(entry);
        }
    }
}

/// Resolves and verifies `<folder>/SKILL.md` stays within `workspace_boundary` and is unseen.
fn resolve_contained_skill_file(
    skill_file: &Path,
    display_rel: &str,
    workspace_boundary: Option<&Path>,
    seen_files: &mut HashSet<PathBuf>,
    diagnostics: &mut Vec<ExtensionDiscoveryDiagnostic>,
) -> Option<PathBuf> {
    if fs::symlink_metadata(skill_file).is_err() {
        return None;
    }
    let canonical_file = match dunce::canonicalize(skill_file) {
        Ok(path) => path,
        Err(err) => {
            diagnostics.push(skill_diagnostic(
                "skill_unreadable",
                ExtensionDiagnosticSeverity::Error,
                Some(display_rel.to_string()),
                format!("Cannot access SKILL.md: {}", classify_io_err(&err)),
            ));
            return None;
        }
    };
    if let Some(boundary) = workspace_boundary
        && !pamu_platform::paths::is_within_canonical_root(boundary, &canonical_file)
    {
        diagnostics.push(skill_diagnostic(
            "symlink_escape",
            ExtensionDiagnosticSeverity::Warning,
            Some(display_rel.to_string()),
            "Blocked SKILL.md symlink/junction pointing outside workspace boundary",
        ));
        return None;
    }
    (canonical_file.is_file() && seen_files.insert(canonical_file.clone()))
        .then_some(canonical_file)
}

/// Validates and parses `<folder>/SKILL.md`, enforcing workspace boundary containment and deduplication.
fn load_skill_folder_entry(
    folder: &Path,
    workspace_boundary: Option<&Path>,
    workspace_id: Option<Uuid>,
    scope: SkillScope,
    spec: &SkillRootSpec,
    seen_files: &mut HashSet<PathBuf>,
    diagnostics: &mut Vec<ExtensionDiscoveryDiagnostic>,
) -> Option<SkillEntry> {
    let skill_file = folder.join("SKILL.md");
    let folder_name = folder
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("skill")
        .to_string();
    let display_rel = format!("{}/{}/SKILL.md", spec.source_label, folder_name);
    let canonical_file = resolve_contained_skill_file(
        &skill_file,
        &display_rel,
        workspace_boundary,
        seen_files,
        diagnostics,
    )?;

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
    let relative_path = workspace_boundary
        .and_then(|boundary| canonical_file.strip_prefix(boundary).ok())
        .map(|rel| rel.to_string_lossy().replace('\\', "/"));
    let scope_prefix = match scope {
        SkillScope::Workspace => "workspace",
        SkillScope::UserGlobal => "user",
        SkillScope::ProviderNative => "native",
    };
    Some(SkillEntry {
        id: format!("{scope_prefix}:{display_rel}"),
        name: parsed.name,
        description,
        description_truncated,
        scope,
        source_label: spec.source_label.to_string(),
        display_path: Some(display_rel),
        relative_path,
        workspace_id,
        shadowed_by_workspace: false,
        shadows_user_global: false,
        disabled_in_workspace: false,
        recognized_by: spec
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
