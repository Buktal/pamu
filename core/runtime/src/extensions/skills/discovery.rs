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
    relative_dir: &'static str,
    source_label: &'static str,
    recognized_by: &'static [&'static str],
}

/// Built-in session/control slash commands excluded from provider-native skill entries.
const NON_SKILL_BUILTIN_COMMANDS: &[&str] = &[
    "compact", "clear", "reset", "new", "logout", "login", "help", "model", "mode", "rename",
    "status", "cost", "doctor", "exit", "quit",
];

// Provider-specific roots precede shared fallback roots so per-provider overrides win within a scope.
const WORKSPACE_SKILL_ROOTS: &[SkillRootSpec] = &[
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
const USER_SKILL_ROOTS: &[SkillRootSpec] = &[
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
        for seg in spec.relative_dir.split('/') {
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
        for seg in spec.relative_dir.split('/') {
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

/// Resolves and canonicalizes a client-supplied skill path strictly within allowlisted
/// workspace or user-global `SKILL.md` roots matching `active_provider`.
/// Workspace-relative paths delegate `.git`, symlink-escape, and NTFS checks to the unified
/// `resolve_contained_workspace_file` boundary.
pub fn resolve_verified_skill_path(
    execution_root: Option<&Path>,
    home_dir: Option<&Path>,
    raw_path: &str,
    active_provider: Option<&str>,
) -> Option<PathBuf> {
    let trimmed = raw_path.trim();
    if trimmed.is_empty() || trimmed.contains('\0') || trimmed.contains('\\') {
        return None;
    }
    let (is_user_global, base_dir, rel, allowed_specs) =
        if let Some(user_rel) = trimmed.strip_prefix("~/") {
            (true, home_dir?, user_rel, USER_SKILL_ROOTS)
        } else {
            (false, execution_root?, trimmed, WORKSPACE_SKILL_ROOTS)
        };
    if rel
        .split('/')
        .any(|part| part.is_empty() || part == "." || part == "..")
    {
        return None;
    }
    let matching_spec = allowed_specs.iter().find(|spec| {
        rel.strip_prefix(spec.relative_dir)
            .is_some_and(|rest| rest.starts_with('/'))
            && active_provider.is_none_or(|provider| {
                spec.recognized_by.is_empty() || spec.recognized_by.contains(&provider)
            })
    })?;
    if Path::new(rel).file_name() != Some(std::ffi::OsStr::new("SKILL.md")) {
        return None;
    }
    let canonical_base = dunce::canonicalize(base_dir).ok()?;
    let canonical_root = dunce::canonicalize(base_dir.join(matching_spec.relative_dir)).ok()?;
    let canonical_target = if is_user_global {
        let target = dunce::canonicalize(base_dir.join(rel)).ok()?;
        if !target.is_file() {
            return None;
        }
        target
    } else {
        crate::workspace_files::resolve_contained_workspace_file(&canonical_base, rel).ok()?
    };
    if canonical_target.file_name() != Some(std::ffi::OsStr::new("SKILL.md"))
        || !pamu_platform::paths::is_within_canonical_root(&canonical_root, &canonical_target)
    {
        return None;
    }
    Some(canonical_target)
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
        user_invocable: parsed.user_invocable,
        user_invocation_only: parsed.user_invocation_only,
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
