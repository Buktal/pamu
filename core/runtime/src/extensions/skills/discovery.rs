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
    let canonical_home = match resolve_local_canonical_path(home) {
        Ok((path, _)) => path,
        Err(LocalPathError::NetworkPath) => {
            diagnostics.push(skill_diagnostic(
                "symlink_escape",
                ExtensionDiagnosticSeverity::Warning,
                Some(home.to_string_lossy().into_owned()),
                "Blocked user-global skill discovery for network/UNC home directory",
            ));
            return;
        }
        Err(_) => home.to_path_buf(),
    };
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

/// Resolves and canonicalizes a client-supplied skill path within allowlisted workspace or
/// user-global `SKILL.md` roots matching `active_provider`.
/// Workspace-relative paths follow local non-network symlinks/junctions while blocking traversal,
/// `.git` paths, and network/UNC targets via `resolve_workspace_path_readonly`.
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
    if !allowed_specs.iter().any(|spec| {
        rel.strip_prefix(spec.relative_dir)
            .is_some_and(|rest| rest.starts_with('/'))
            && active_provider.is_none_or(|provider| {
                spec.recognized_by.is_empty() || spec.recognized_by.contains(&provider)
            })
    }) {
        return None;
    }
    if Path::new(rel).file_name() != Some(std::ffi::OsStr::new("SKILL.md")) {
        return None;
    }
    let (canonical_base, _) = resolve_local_canonical_path(base_dir).ok()?;
    let canonical_target = if is_user_global {
        let (target, _) =
            resolve_local_canonical_path_from_base(&canonical_base, Path::new(rel)).ok()?;
        if !target.is_file() {
            return None;
        }
        target
    } else {
        let resolved = crate::workspace_files::validate::resolve_workspace_path_readonly(
            &canonical_base,
            rel,
            false,
        )
        .ok()?;
        if !resolved.canonical_path.is_file() {
            return None;
        }
        resolved.canonical_path
    };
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
                Some(ctx.spec.source_label.to_string()),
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
            if matches!(
                resolve_local_canonical_path_from_base(&folder, Path::new("SKILL.md")),
                Ok((target, _)) if target.is_file()
            ) {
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
    workspace_boundary: Option<&Path>,
    workspace_id: Option<Uuid>,
    scope: SkillScope,
    spec: &SkillRootSpec,
    seen_files: &mut HashSet<PathBuf>,
    diagnostics: &mut Vec<ExtensionDiscoveryDiagnostic>,
) -> Option<SkillEntry> {
    let folder_name = folder
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("skill")
        .to_string();
    let display_rel = format!("{}/{}/SKILL.md", spec.source_label, folder_name);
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
    let relative_path = if scope == SkillScope::Workspace && workspace_boundary.is_some() {
        Some(display_rel.clone())
    } else {
        workspace_boundary
            .and_then(|boundary| canonical_file.strip_prefix(boundary).ok())
            .map(|rel| rel.to_string_lossy().replace('\\', "/"))
    };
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
