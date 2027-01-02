//! Read-only skill discovery across standard workspace and user-global `SKILL.md` directories,
//! provider-native skill merging, workspace-over-user shadowing attribution, isolated Frontmatter
//! parsing diagnostics, local non-network symlink/junction traversal with network/UNC blocking,
//! and 128-skill / 250-char bounds.

use std::{
    collections::{HashMap, HashSet},
    ffi::OsStr,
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

use super::{
    parse_skill_frontmatter,
    roots::{
        SkillRootSpec, USER_SKILL_ROOTS, WORKSPACE_SKILL_ROOTS, effective_user_roots_for_spec,
        join_relative_dir,
    },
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

/// Maximum bytes read from a single `SKILL.md` file when parsing metadata (64 KiB).
const MAX_SKILL_META_READ_BYTES: usize = 64 * 1024;

/// Result returned by scanning workspace, user-global, and provider-native skills.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct DiscoveredSkills {
    pub skills: Vec<SkillEntry>,
    pub truncated: bool,
    pub diagnostics: Vec<ExtensionDiscoveryDiagnostic>,
}

/// Built-in session/control slash commands excluded from provider-native skill entries.
const NON_SKILL_BUILTIN_COMMANDS: &[&str] = &[
    "compact", "clear", "reset", "new", "logout", "login", "help", "model", "mode", "rename",
    "status", "cost", "doctor", "exit", "quit",
];

/// Priority tier used to guarantee active-provider skills across workspace and user-global scopes
/// are discovered before inactive-provider roots can exhaust `MAX_WORKSPACE_SKILLS`.
#[derive(Clone, Copy, PartialEq, Eq)]
enum SkillRootTier {
    All,
    ActiveOnly,
    InactiveOnly,
}

/// Incremental within-scope skill collector merging `recognized_by` on canonical path collision,
/// preventing cross-provider metadata overwrites, and enforcing the shared skill budget.
#[derive(Default)]
struct SkillScopeAccumulator {
    skills: Vec<SkillEntry>,
    claimed_providers_by_name: HashMap<String, HashSet<String>>,
    seen_file_indices: HashMap<PathBuf, usize>,
    truncated: bool,
}

impl SkillScopeAccumulator {
    /// Merges `incoming` providers into an existing entry when `canonical_file` was already seen
    /// in this scope, returning `true` if a canonical collision was handled without consuming budget.
    fn merge_recognized_by(&mut self, canonical_file: &Path, incoming: &[&str]) -> bool {
        let Some(&idx) = self.seen_file_indices.get(canonical_file) else {
            return false;
        };
        let key = self.skills[idx].name.to_ascii_lowercase();
        let claimed = self.claimed_providers_by_name.entry(key).or_default();
        for &provider in incoming {
            if !self.skills[idx]
                .recognized_by
                .iter()
                .any(|existing| existing == provider)
                && !claimed.contains(provider)
            {
                self.skills[idx].recognized_by.push(provider.to_string());
                claimed.insert(provider.to_string());
            }
        }
        true
    }

    /// Inserts `entry` for its unclaimed providers without overwriting another provider's metadata.
    fn push(
        &mut self,
        canonical_file: PathBuf,
        mut entry: SkillEntry,
        remaining_budget: &mut usize,
    ) {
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
        if *remaining_budget == 0 {
            self.truncated = true;
            return;
        }
        *remaining_budget -= 1;
        claimed.extend(entry.recognized_by.iter().cloned());
        self.seen_file_indices
            .insert(canonical_file, self.skills.len());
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
/// When `active_provider` is set, scans its workspace and user-global roots before inactive
/// provider roots so inactive providers can never starve the `MAX_WORKSPACE_SKILLS` cap.
pub fn discover_skills_with_roots(
    workspace_id: Option<Uuid>,
    execution_root: Option<&Path>,
    roots: &crate::extensions::ProviderConfigRoots,
    provider_native_commands: &[SlashCommandInfo],
    active_provider: Option<&str>,
) -> DiscoveredSkills {
    let mut out = DiscoveredSkills::default();
    let canonical_exec = resolve_canonical_exec_root(execution_root, &mut out.diagnostics);
    let canonical_home =
        resolve_canonical_home_root(roots.home_dir.as_deref(), &mut out.diagnostics);

    let mut ws_acc = SkillScopeAccumulator::default();
    let mut user_acc = SkillScopeAccumulator::default();
    let mut remaining_budget = MAX_WORKSPACE_SKILLS;
    let normalized_active = active_provider.map(str::trim).filter(|p| !p.is_empty());
    let tiers: &[SkillRootTier] = if normalized_active.is_some() {
        &[SkillRootTier::ActiveOnly, SkillRootTier::InactiveOnly]
    } else {
        &[SkillRootTier::All]
    };
    for &tier in tiers {
        scan_workspace_skill_roots(
            canonical_exec.as_deref(),
            workspace_id,
            normalized_active,
            tier,
            &mut ws_acc,
            &mut remaining_budget,
            &mut out.diagnostics,
        );
        scan_user_skill_roots(
            roots,
            canonical_home.as_deref(),
            normalized_active,
            tier,
            &mut user_acc,
            &mut remaining_budget,
            &mut out.diagnostics,
        );
    }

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
        normalized_active,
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

/// Filters skill root specs belonging to `tier` for the optional `active_provider`.
fn filtered_skill_roots(
    specs: &'static [SkillRootSpec],
    active_provider: Option<&str>,
    tier: SkillRootTier,
) -> Vec<&'static SkillRootSpec> {
    specs
        .iter()
        .filter(|spec| match (tier, active_provider) {
            (SkillRootTier::All, _) | (_, None) => true,
            (SkillRootTier::ActiveOnly, Some(provider)) => spec.recognized_by.contains(&provider),
            (SkillRootTier::InactiveOnly, Some(provider)) => {
                !spec.recognized_by.contains(&provider)
            }
        })
        .collect()
}

/// Resolves and validates `execution_root` once before tiered workspace skill scanning.
fn resolve_canonical_exec_root(
    execution_root: Option<&Path>,
    diagnostics: &mut Vec<ExtensionDiscoveryDiagnostic>,
) -> Option<PathBuf> {
    let exec_root = execution_root?;
    match resolve_local_canonical_path(exec_root) {
        Ok((path, _)) => Some(path),
        Err(LocalPathError::NetworkPath) => {
            diagnostics.push(skill_diagnostic(
                "symlink_escape",
                ExtensionDiagnosticSeverity::Warning,
                Some(exec_root.to_string_lossy().into_owned()),
                "Blocked skill discovery for network/UNC execution root",
            ));
            None
        }
        Err(_) => {
            diagnostics.push(skill_diagnostic(
                "skill_root_unreadable",
                ExtensionDiagnosticSeverity::Error,
                Some(exec_root.to_string_lossy().into_owned()),
                "Unable to resolve execution root for skill discovery",
            ));
            None
        }
    }
}

/// Resolves and validates `home_dir` once before tiered user-global skill scanning.
fn resolve_canonical_home_root(
    home_dir: Option<&Path>,
    diagnostics: &mut Vec<ExtensionDiscoveryDiagnostic>,
) -> Option<PathBuf> {
    let home = home_dir?;
    match resolve_local_canonical_path(home) {
        Ok((path, _)) => Some(path),
        Err(LocalPathError::NetworkPath) => {
            diagnostics.push(skill_diagnostic(
                "symlink_escape",
                ExtensionDiagnosticSeverity::Warning,
                Some(home.to_string_lossy().into_owned()),
                "Blocked user-global skill discovery for network/UNC home directory",
            ));
            None
        }
        Err(_) => Some(home.to_path_buf()),
    }
}

/// Scans workspace-level skill roots beneath `canonical_exec` belonging to `tier`.
fn scan_workspace_skill_roots(
    canonical_exec: Option<&Path>,
    workspace_id: Option<Uuid>,
    active_provider: Option<&str>,
    tier: SkillRootTier,
    acc: &mut SkillScopeAccumulator,
    remaining_budget: &mut usize,
    diagnostics: &mut Vec<ExtensionDiscoveryDiagnostic>,
) {
    let Some(canonical_exec) = canonical_exec else {
        return;
    };
    for spec in filtered_skill_roots(WORKSPACE_SKILL_ROOTS, active_provider, tier) {
        if acc.truncated {
            break;
        }
        let root = join_relative_dir(canonical_exec, spec.relative_dir);
        let ctx = SkillRootScanContext {
            workspace_boundary: Some(canonical_exec),
            workspace_id,
            scope: SkillScope::Workspace,
            spec,
            display_source_label: spec.source_label.to_string(),
        };
        scan_skill_root(&root, &ctx, acc, remaining_budget, diagnostics);
    }
}

/// Scans user-global skill roots belonging to `tier` using resolved `ProviderConfigRoots`.
fn scan_user_skill_roots(
    roots: &crate::extensions::ProviderConfigRoots,
    canonical_home: Option<&Path>,
    active_provider: Option<&str>,
    tier: SkillRootTier,
    acc: &mut SkillScopeAccumulator,
    remaining_budget: &mut usize,
    diagnostics: &mut Vec<ExtensionDiscoveryDiagnostic>,
) {
    for spec in filtered_skill_roots(USER_SKILL_ROOTS, active_provider, tier) {
        if acc.truncated {
            break;
        }
        for root in effective_user_roots_for_spec(roots, canonical_home, spec) {
            if acc.truncated {
                break;
            }
            let is_home_default = canonical_home.is_some_and(|home| {
                root.strip_prefix(home).ok().is_some_and(|rel| {
                    rel.to_string_lossy().replace('\\', "/") == spec.relative_dir
                })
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
            scan_skill_root(&root, &ctx, acc, remaining_budget, diagnostics);
        }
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
            let evicted = active_provider.and_then(|active| {
                combined
                    .iter()
                    .rposition(|entry| !entry.recognized_by.iter().any(|r| r == active))
            });
            if let Some(evict_idx) = evicted {
                combined.remove(evict_idx);
                overflowed = true;
            } else {
                overflowed = true;
                break;
            }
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

/// Scans single-level `<skill_root>/<folder>/SKILL.md` directories, merging `recognized_by` on
/// canonical path collision, blocking UNC/network targets, and truncating immediately at capacity.
fn scan_skill_root(
    skill_root: &Path,
    ctx: &SkillRootScanContext<'_>,
    acc: &mut SkillScopeAccumulator,
    remaining_budget: &mut usize,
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

    let mut entry_names = Vec::new();
    for entry in entries {
        match entry {
            Ok(dir_entry) => entry_names.push(dir_entry.file_name()),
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
    entry_names.sort();

    for entry_name in entry_names {
        if *remaining_budget == 0 {
            if let Ok(Some(path)) = resolve_skill_md_file(&canonical_root, &entry_name) {
                if acc.merge_recognized_by(&path, ctx.spec.recognized_by) {
                    continue;
                }
                acc.truncated = true;
                return;
            }
            continue;
        }
        if let Some((canonical_file, entry)) =
            load_skill_folder_entry(&canonical_root, &entry_name, ctx, acc, diagnostics)
        {
            acc.push(canonical_file, entry, remaining_budget);
        }
    }
}

/// Resolves `<canonical_root>/<entry_name>/SKILL.md` by canonicalizing the entry relative to
/// `canonical_root` first so UNC/network or cyclic folder links fail fast before probing `SKILL.md`.
/// Returns `Ok(None)` when the entry is missing, not a directory, or lacks a `SKILL.md` file.
fn resolve_skill_md_file(
    canonical_root: &Path,
    entry_name: &OsStr,
) -> Result<Option<PathBuf>, LocalPathError> {
    let (canonical_folder, _) =
        match resolve_local_canonical_path_from_base(canonical_root, Path::new(entry_name)) {
            Ok(resolved) => resolved,
            Err(LocalPathError::Io(ref err)) if err.kind() == io::ErrorKind::NotFound => {
                return Ok(None);
            }
            Err(err) => return Err(err),
        };
    if !canonical_folder.is_dir() {
        return Ok(None);
    }
    match resolve_local_canonical_path_from_base(&canonical_folder, Path::new("SKILL.md")) {
        Ok((path, _)) => Ok(path.is_file().then_some(path)),
        Err(LocalPathError::Io(ref err)) if err.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(err) => Err(err),
    }
}

/// Validates and parses `<canonical_root>/<entry_name>/SKILL.md`, merging `recognized_by` on
/// canonical path collision and enforcing local non-network resolution.
fn load_skill_folder_entry(
    canonical_root: &Path,
    entry_name: &OsStr,
    ctx: &SkillRootScanContext<'_>,
    acc: &mut SkillScopeAccumulator,
    diagnostics: &mut Vec<ExtensionDiscoveryDiagnostic>,
) -> Option<(PathBuf, SkillEntry)> {
    let folder_name = entry_name.to_string_lossy().into_owned();
    let display_rel = format!("{}/{}/SKILL.md", ctx.display_source_label, folder_name);
    let canonical_file = match resolve_skill_md_file(canonical_root, entry_name) {
        Ok(Some(path)) => path,
        Ok(None) => return None,
        Err(err) => {
            diagnostics.push(local_path_error_diagnostic(
                ExtensionDiagnosticDomain::Skill,
                Some(display_rel),
                &err,
                "skill_unreadable",
                ExtensionDiagnosticSeverity::Error,
                "SKILL.md",
            ));
            return None;
        }
    };
    if acc.merge_recognized_by(&canonical_file, ctx.spec.recognized_by) {
        return None;
    }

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
    Some((
        canonical_file,
        SkillEntry {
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
        },
    ))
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
