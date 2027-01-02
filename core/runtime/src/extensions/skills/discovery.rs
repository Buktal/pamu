//! Read-only skill discovery across workspace, user-global, and provider-native roots,
//! with shadowing attribution, managed-skill state, local symlink traversal, and 128-skill bounds.
use super::{
    frontmatter::{read_skill_file, truncate_skill_description},
    manifest::{ManagedSkillsManifest, load_managed_skills_manifest},
    parse_skill_frontmatter,
    roots::{
        SkillRootSpec, USER_SKILL_ROOTS, WORKSPACE_SKILL_ROOTS, effective_user_roots_for_spec,
        join_relative_dir,
    },
    sync::{evaluate_canonical_skill_managed_state, is_synced_mirror_of_agents_root},
};
use crate::extensions::{
    ExtensionDiagnosticDomain, ExtensionDiagnosticSeverity, ExtensionDiscoveryDiagnostic,
    ProviderConfigRoots, SkillEntry, SkillManageScope, SkillScope,
    diagnostics::local_path_error_diagnostic,
};
use pamu_platform::paths::{
    LocalPathError, resolve_local_canonical_path, resolve_local_canonical_path_from_base,
};
use pamu_provider_api::{MAX_WORKSPACE_SKILLS, SlashCommandInfo, SlashCommandSource};
use std::{
    collections::{HashMap, HashSet},
    ffi::OsStr,
    fs, io,
    path::{Path, PathBuf},
};
use uuid::Uuid;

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

/// Priority tier used to guarantee active-provider skills across workspace and user-global scopes
/// are discovered before inactive-provider roots can exhaust `MAX_WORKSPACE_SKILLS`.
#[derive(Clone, Copy, PartialEq, Eq)]
enum SkillRootTier {
    All,
    ActiveOnly,
    InactiveOnly,
}

/// Incremental within-scope skill collector merging `recognized_by` on canonical path collision,
/// caching `.agents/skills` SSOT hashes, and enforcing the shared skill budget.
#[derive(Default)]
struct SkillScopeAccumulator {
    skills: Vec<SkillEntry>,
    claimed_providers_by_name: HashMap<String, HashSet<String>>,
    seen_file_indices: HashMap<PathBuf, usize>,
    ssot_hash_cache: HashMap<String, Option<String>>,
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

/// Shared immutable scope-level parameters reused across active/inactive discovery tiers.
struct SkillScopeEnv<'a> {
    scope: SkillScope,
    canonical_base: Option<&'a Path>,
    canonical_agents_root: Option<&'a Path>,
    roots: &'a ProviderConfigRoots,
    manifest: Option<&'a ManagedSkillsManifest>,
    workspace_id: Option<Uuid>,
    active_provider: Option<&'a str>,
}

/// Shared immutable parameters for scanning one standard skill root directory.
struct SkillRootScanContext<'a> {
    env: &'a SkillScopeEnv<'a>,
    spec: &'a SkillRootSpec,
    display_source_label: String,
}

impl<'a> SkillRootScanContext<'a> {
    /// Returns the canonical workspace root boundary when scanning workspace-scoped skills.
    fn workspace_boundary(&self) -> Option<&'a Path> {
        (self.env.scope == SkillScope::Workspace)
            .then_some(self.env.canonical_base)
            .flatten()
    }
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
    let canonical_exec = resolve_canonical_scope_root(execution_root, true, &mut out.diagnostics);
    let canonical_home =
        resolve_canonical_scope_root(roots.home_dir.as_deref(), false, &mut out.diagnostics);
    let ws_agents_root = resolve_canonical_agents_skills_dir(canonical_exec.as_deref());
    let user_agents_root = resolve_canonical_agents_skills_dir(canonical_home.as_deref());
    let normalized_active = active_provider.map(str::trim).filter(|p| !p.is_empty());

    let ws_env = SkillScopeEnv {
        scope: SkillScope::Workspace,
        canonical_base: canonical_exec.as_deref(),
        canonical_agents_root: ws_agents_root.as_deref(),
        roots,
        manifest: loaded_manifest.as_ref(),
        workspace_id,
        active_provider: normalized_active,
    };
    let user_env = SkillScopeEnv {
        scope: SkillScope::UserGlobal,
        canonical_base: canonical_home.as_deref(),
        canonical_agents_root: user_agents_root.as_deref(),
        roots,
        manifest: loaded_manifest.as_ref(),
        workspace_id: None,
        active_provider: normalized_active,
    };

    let mut ws_acc = SkillScopeAccumulator::default();
    let mut user_acc = SkillScopeAccumulator::default();
    let mut remaining_budget = MAX_WORKSPACE_SKILLS;
    let tiers: &[SkillRootTier] = if normalized_active.is_some() {
        &[SkillRootTier::ActiveOnly, SkillRootTier::InactiveOnly]
    } else {
        &[SkillRootTier::All]
    };
    for &tier in tiers {
        scan_scope_tier(
            &ws_env,
            tier,
            &mut ws_acc,
            &mut remaining_budget,
            &mut out.diagnostics,
        );
        scan_scope_tier(
            &user_env,
            tier,
            &mut user_acc,
            &mut remaining_budget,
            &mut out.diagnostics,
        );
    }

    annotate_skill_shadowing(&mut ws_acc.skills, &mut user_acc.skills);
    out.skills = Vec::with_capacity(ws_acc.skills.len() + user_acc.skills.len());
    out.skills.extend(ws_acc.skills);
    out.skills.extend(user_acc.skills);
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

/// Resolves the canonical `.agents/skills` directory under `base` when it exists as a directory.
fn resolve_canonical_agents_skills_dir(base: Option<&Path>) -> Option<PathBuf> {
    let base = base?;
    resolve_local_canonical_path_from_base(base, Path::new(".agents/skills"))
        .ok()
        .map(|(path, _)| path)
        .filter(|path| path.is_dir())
}

/// Resolves and validates a workspace execution root or home root before tiered scanning.
fn resolve_canonical_scope_root(
    raw_root: Option<&Path>,
    is_workspace: bool,
    diagnostics: &mut Vec<ExtensionDiscoveryDiagnostic>,
) -> Option<PathBuf> {
    let root = raw_root?;
    match resolve_local_canonical_path(root) {
        Ok((path, _)) => Some(path),
        Err(LocalPathError::NetworkPath) => {
            let msg = if is_workspace {
                "Blocked skill discovery for network/UNC execution root"
            } else {
                "Blocked user-global skill discovery for network/UNC home directory"
            };
            diagnostics.push(skill_diagnostic(
                "symlink_escape",
                ExtensionDiagnosticSeverity::Warning,
                Some(root.to_string_lossy().into_owned()),
                msg,
            ));
            None
        }
        Err(_) if is_workspace => {
            diagnostics.push(skill_diagnostic(
                "skill_root_unreadable",
                ExtensionDiagnosticSeverity::Error,
                Some(root.to_string_lossy().into_owned()),
                "Unable to resolve execution root for skill discovery",
            ));
            None
        }
        Err(_) => Some(root.to_path_buf()),
    }
}

/// Scans all workspace or user-global skill roots matching `tier` within the shared budget.
fn scan_scope_tier(
    env: &SkillScopeEnv<'_>,
    tier: SkillRootTier,
    acc: &mut SkillScopeAccumulator,
    remaining_budget: &mut usize,
    diagnostics: &mut Vec<ExtensionDiscoveryDiagnostic>,
) {
    let specs = match env.scope {
        SkillScope::Workspace if env.canonical_base.is_some() => WORKSPACE_SKILL_ROOTS,
        SkillScope::UserGlobal => USER_SKILL_ROOTS,
        _ => return,
    };
    for spec in filtered_skill_roots(specs, env.active_provider, tier) {
        if acc.truncated {
            break;
        }
        let target_roots = match env.scope {
            SkillScope::Workspace => env
                .canonical_base
                .map(|base| vec![join_relative_dir(base, spec.relative_dir)])
                .unwrap_or_default(),
            SkillScope::UserGlobal => {
                effective_user_roots_for_spec(env.roots, env.canonical_base, spec)
            }
            SkillScope::ProviderNative => Vec::new(),
        };
        for root in target_roots {
            if acc.truncated {
                break;
            }
            let display_source_label = if env.scope == SkillScope::Workspace
                || env.canonical_base.is_some_and(|home| {
                    root.strip_prefix(home).ok().is_some_and(|rel| {
                        rel.to_string_lossy().replace('\\', "/") == spec.relative_dir
                    })
                }) {
                spec.source_label.to_string()
            } else {
                root.to_string_lossy().replace('\\', "/")
            };
            let ctx = SkillRootScanContext {
                env,
                spec,
                display_source_label,
            };
            scan_skill_root(&root, &ctx, acc, remaining_budget, diagnostics);
        }
    }
}

/// Indexes lowercase skill names to the union of providers recognizing them within one scope.
fn providers_by_skill_name(entries: &[SkillEntry]) -> HashMap<String, HashSet<String>> {
    let mut map: HashMap<String, HashSet<String>> = HashMap::new();
    for entry in entries {
        map.entry(entry.name.to_ascii_lowercase())
            .or_default()
            .extend(entry.recognized_by.iter().cloned());
    }
    map
}

/// Annotates `shadows_user_global` and `shadowed_by_workspace` strictly across overlapping providers.
fn annotate_skill_shadowing(ws_dedup: &mut [SkillEntry], user_dedup: &mut [SkillEntry]) {
    let ws_providers_by_name = providers_by_skill_name(ws_dedup);
    let user_providers_by_name = providers_by_skill_name(user_dedup);
    for entry in ws_dedup {
        if let Some(user_providers) = user_providers_by_name.get(&entry.name.to_ascii_lowercase())
            && entry
                .recognized_by
                .iter()
                .any(|p| user_providers.contains(p))
        {
            entry.shadows_user_global = true;
        }
    }
    for entry in user_dedup {
        if let Some(ws_providers) = ws_providers_by_name.get(&entry.name.to_ascii_lowercase())
            && !entry.recognized_by.is_empty()
            && entry.recognized_by.iter().all(|p| ws_providers.contains(p))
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
            canonical_slug: None,
            managed_by_pamu: false,
            sync_conflicts: Vec::new(),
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
    let resolved_root = match ctx.workspace_boundary().and_then(|boundary| {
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
                if acc.merge_recognized_by(&path, ctx.spec.recognized_by)
                    || is_synced_mirror_of_agents_root(
                        ctx.spec.relative_dir,
                        ctx.env.canonical_agents_root,
                        &canonical_root,
                        &entry_name,
                        &path,
                        ctx.env.manifest,
                        &mut acc.ssot_hash_cache,
                    )
                {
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

/// Validates and parses `<canonical_root>/<entry_name>/SKILL.md`, skipping managed `.agents/skills`
/// mirrors, merging `recognized_by` on canonical path collision, and enforcing local non-network resolution.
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
    if is_synced_mirror_of_agents_root(
        ctx.spec.relative_dir,
        ctx.env.canonical_agents_root,
        canonical_root,
        entry_name,
        &canonical_file,
        ctx.env.manifest,
        &mut acc.ssot_hash_cache,
    ) || acc.merge_recognized_by(&canonical_file, ctx.spec.recognized_by)
    {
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
    let entry = build_discovered_skill_entry(
        canonical_root,
        &canonical_file,
        (folder_name, display_rel),
        parsed,
        ctx,
        &mut acc.ssot_hash_cache,
    );
    Some((canonical_file, entry))
}

/// Assembles a `SkillEntry` from parsed frontmatter and canonical `.agents/skills` sync state.
fn build_discovered_skill_entry(
    canonical_root: &Path,
    canonical_file: &Path,
    (folder_name, display_rel): (String, String),
    parsed: super::frontmatter::ParsedSkillMeta,
    ctx: &SkillRootScanContext<'_>,
    ssot_hash_cache: &mut HashMap<String, Option<String>>,
) -> SkillEntry {
    let (description, description_truncated) = truncate_skill_description(&parsed.description);
    let boundary = ctx.workspace_boundary();
    let relative_path = if ctx.env.scope == SkillScope::Workspace && boundary.is_some() {
        Some(display_rel.clone())
    } else {
        boundary
            .and_then(|b| canonical_file.strip_prefix(b).ok())
            .map(|rel| rel.to_string_lossy().replace('\\', "/"))
    };
    let scope_prefix = match ctx.env.scope {
        SkillScope::Workspace => "workspace",
        SkillScope::UserGlobal => "user",
        SkillScope::ProviderNative => "native",
    };
    let is_canonical_root = ctx.spec.relative_dir == ".agents/skills";
    let (managed_by_pamu, sync_conflicts) = if is_canonical_root {
        let manage_scope = match ctx.env.scope {
            SkillScope::Workspace => SkillManageScope::Workspace,
            _ => SkillManageScope::UserGlobal,
        };
        evaluate_canonical_skill_managed_state(
            manage_scope,
            ctx.env.canonical_base,
            ctx.env.roots,
            canonical_root,
            &folder_name,
            ctx.env.manifest,
            ssot_hash_cache,
        )
    } else {
        (false, Vec::new())
    };
    SkillEntry {
        id: format!("{scope_prefix}:{display_rel}"),
        name: parsed.name,
        description,
        description_truncated,
        scope: ctx.env.scope,
        source_label: ctx.display_source_label.clone(),
        display_path: Some(display_rel),
        relative_path,
        workspace_id: ctx.env.workspace_id,
        shadowed_by_workspace: false,
        shadows_user_global: false,
        disabled_in_workspace: false,
        user_invocable: parsed.user_invocable,
        user_invocation_only: parsed.user_invocation_only,
        recognized_by: ctx
            .spec
            .recognized_by
            .iter()
            .map(ToString::to_string)
            .collect(),
        canonical_slug: is_canonical_root.then_some(folder_name),
        managed_by_pamu,
        sync_conflicts,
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
