//! Read-only skill discovery across standard workspace and user-global `SKILL.md` directories,
//! provider-native skill merging, workspace-over-user shadowing attribution, isolated Frontmatter
//! parsing diagnostics, local non-network symlink/junction traversal with network/UNC blocking,
//! and 128-skill / 250-char bounds.

use std::{
    collections::{HashMap, HashSet},
    ffi::OsStr,
    fs, io,
    path::{Path, PathBuf},
};

use pamu_platform::paths::{
    LocalPathError, resolve_local_canonical_path, resolve_local_canonical_path_from_base,
};
use pamu_provider_api::{MAX_WORKSPACE_SKILLS, SlashCommandInfo, SlashCommandSource};
use uuid::Uuid;

use crate::extensions::{
    ExtensionDiagnosticDomain, ExtensionDiagnosticSeverity, ExtensionDiscoveryDiagnostic,
    ProviderConfigRoots, SkillEntry, SkillManageScope, SkillScope,
    diagnostics::local_path_error_diagnostic,
};

use super::{
    frontmatter::{read_skill_file, truncate_skill_description},
    manifest::{ManagedSkillsManifest, load_managed_skills_manifest},
    parse_skill_frontmatter,
    roots::{
        SkillRootSpec, USER_SKILL_ROOTS, WORKSPACE_SKILL_ROOTS, effective_user_root_for_spec,
        join_relative_dir,
    },
    sync::{evaluate_canonical_skill_managed_state, is_synced_mirror_of_agents_root},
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
    canonical_scope_base: Option<&'a Path>,
    canonical_agents_root: Option<&'a Path>,
    roots: &'a ProviderConfigRoots,
    manifest: Option<&'a ManagedSkillsManifest>,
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
pub fn discover_skills_with_roots(
    workspace_id: Option<Uuid>,
    execution_root: Option<&Path>,
    roots: &crate::extensions::ProviderConfigRoots,
    provider_native_commands: &[SlashCommandInfo],
    active_provider: Option<&str>,
) -> DiscoveredSkills {
    discover_skills_with_roots_and_manifest(
        workspace_id,
        execution_root,
        roots,
        provider_native_commands,
        active_provider,
        None,
    )
}

/// Discovers skills using `ProviderConfigRoots` and an optional managed-skills ownership manifest,
/// deduplicating managed `.agents/skills` links and Windows Antigravity real copies automatically.
pub fn discover_skills_with_roots_and_manifest(
    workspace_id: Option<Uuid>,
    execution_root: Option<&Path>,
    roots: &crate::extensions::ProviderConfigRoots,
    provider_native_commands: &[SlashCommandInfo],
    active_provider: Option<&str>,
    manifest_path: Option<&Path>,
) -> DiscoveredSkills {
    let loaded_manifest = manifest_path.map(load_managed_skills_manifest);
    let mut out = DiscoveredSkills::default();
    let mut ws_acc = SkillScopeAccumulator::new(MAX_WORKSPACE_SKILLS);
    scan_workspace_skill_roots(
        execution_root,
        workspace_id,
        roots,
        loaded_manifest.as_ref(),
        active_provider,
        &mut ws_acc,
        &mut out.diagnostics,
    );

    let remaining_budget = MAX_WORKSPACE_SKILLS.saturating_sub(ws_acc.skills.len());
    let mut user_acc = SkillScopeAccumulator::new(remaining_budget);
    scan_user_skill_roots(
        roots,
        loaded_manifest.as_ref(),
        active_provider,
        &mut user_acc,
        &mut out.diagnostics,
    );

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
    roots: &ProviderConfigRoots,
    manifest: Option<&ManagedSkillsManifest>,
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
    let canonical_agents_root =
        resolve_local_canonical_path_from_base(&canonical_exec, Path::new(".agents/skills"))
            .ok()
            .map(|(path, _)| path)
            .filter(|path| path.is_dir());
    let mut seen_files = HashSet::new();
    let mut ssot_hash_cache = HashMap::new();
    for spec in prioritized_skill_roots(WORKSPACE_SKILL_ROOTS, active_provider) {
        if acc.truncated {
            break;
        }
        let root = join_relative_dir(&canonical_exec, spec.relative_dir);
        let ctx = SkillRootScanContext {
            workspace_boundary: Some(&canonical_exec),
            canonical_scope_base: Some(&canonical_exec),
            canonical_agents_root: canonical_agents_root.as_deref(),
            roots,
            manifest,
            workspace_id,
            scope: SkillScope::Workspace,
            spec,
            display_source_label: spec.source_label.to_string(),
        };
        scan_skill_root(
            &root,
            &ctx,
            acc,
            &mut seen_files,
            &mut ssot_hash_cache,
            diagnostics,
        );
    }
}

/// Scans all user-global skill roots using resolved `ProviderConfigRoots` (honoring `*CONFIG_DIR`/
/// `CODEX_HOME`/`PI_CODING_AGENT_DIR`/`XDG_CONFIG_HOME`) and prioritizing `active_provider`.
fn scan_user_skill_roots(
    roots: &crate::extensions::ProviderConfigRoots,
    manifest: Option<&ManagedSkillsManifest>,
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
    let canonical_agents_root = canonical_home.as_deref().and_then(|home| {
        resolve_local_canonical_path_from_base(home, Path::new(".agents/skills"))
            .ok()
            .map(|(path, _)| path)
            .filter(|path| path.is_dir())
    });
    let mut seen_files = HashSet::new();
    let mut ssot_hash_cache = HashMap::new();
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
            canonical_scope_base: canonical_home.as_deref(),
            canonical_agents_root: canonical_agents_root.as_deref(),
            roots,
            manifest,
            workspace_id: None,
            scope: SkillScope::UserGlobal,
            spec,
            display_source_label,
        };
        scan_skill_root(
            &root,
            &ctx,
            acc,
            &mut seen_files,
            &mut ssot_hash_cache,
            diagnostics,
        );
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
            canonical_slug: None,
            managed_by_pamu: false,
            sync_conflicts: Vec::new(),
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
    ssot_hash_cache: &mut HashMap<String, Option<String>>,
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
        if acc.is_at_capacity() {
            if let Ok(Some(path)) = resolve_skill_md_file(&canonical_root, &entry_name)
                && !seen_files.contains(&path)
                && !is_synced_mirror_of_agents_root(
                    ctx.spec.relative_dir,
                    ctx.canonical_agents_root,
                    &canonical_root,
                    &entry_name,
                    &path,
                    ctx.manifest,
                    ssot_hash_cache,
                )
            {
                acc.truncated = true;
                return;
            }
            continue;
        }
        if let Some(entry) = load_skill_folder_entry(
            &canonical_root,
            &entry_name,
            ctx,
            seen_files,
            ssot_hash_cache,
            diagnostics,
        ) {
            acc.push(entry);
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

/// Resolves `<canonical_root>/<entry_name>/SKILL.md` allowing local non-network symlinks/junctions
/// while blocking UNC/network targets, skipping managed `.agents/skills` mirrors, and deduplicating paths.
fn resolve_contained_skill_file(
    canonical_root: &Path,
    entry_name: &OsStr,
    display_rel: &str,
    ctx: &SkillRootScanContext<'_>,
    seen_files: &mut HashSet<PathBuf>,
    ssot_hash_cache: &mut HashMap<String, Option<String>>,
    diagnostics: &mut Vec<ExtensionDiscoveryDiagnostic>,
) -> Option<PathBuf> {
    let canonical_file = match resolve_skill_md_file(canonical_root, entry_name) {
        Ok(Some(path)) => path,
        Ok(None) => return None,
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
    if is_synced_mirror_of_agents_root(
        ctx.spec.relative_dir,
        ctx.canonical_agents_root,
        canonical_root,
        entry_name,
        &canonical_file,
        ctx.manifest,
        ssot_hash_cache,
    ) {
        return None;
    }
    seen_files
        .insert(canonical_file.clone())
        .then_some(canonical_file)
}

/// Validates and parses `<canonical_root>/<entry_name>/SKILL.md`, enforcing local non-network
/// resolution and deduplication.
fn load_skill_folder_entry(
    canonical_root: &Path,
    entry_name: &OsStr,
    ctx: &SkillRootScanContext<'_>,
    seen_files: &mut HashSet<PathBuf>,
    ssot_hash_cache: &mut HashMap<String, Option<String>>,
    diagnostics: &mut Vec<ExtensionDiscoveryDiagnostic>,
) -> Option<SkillEntry> {
    let folder_name = entry_name.to_string_lossy().into_owned();
    let display_rel = format!("{}/{}/SKILL.md", ctx.display_source_label, folder_name);
    let canonical_file = resolve_contained_skill_file(
        canonical_root,
        entry_name,
        &display_rel,
        ctx,
        seen_files,
        ssot_hash_cache,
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
    let is_canonical_root = ctx.spec.relative_dir == ".agents/skills";
    let (managed_by_pamu, sync_conflicts) = if is_canonical_root {
        let manage_scope = match ctx.scope {
            SkillScope::Workspace => SkillManageScope::Workspace,
            _ => SkillManageScope::UserGlobal,
        };
        evaluate_canonical_skill_managed_state(
            manage_scope,
            ctx.canonical_scope_base,
            ctx.roots,
            canonical_root,
            &folder_name,
            ctx.manifest,
            ssot_hash_cache,
        )
    } else {
        (false, Vec::new())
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
        canonical_slug: is_canonical_root.then_some(folder_name),
        managed_by_pamu,
        sync_conflicts,
    })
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
