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

use super::{ExtensionDiscoveryDiagnostic, SkillEntry, SkillScope};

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

/// Discovers read-only workspace skills, user-global skills, and optional provider-native skills,
/// annotating workspace-over-user shadowing while isolating any corrupt Frontmatter diagnostics.
pub fn discover_skills(
    workspace_id: Option<Uuid>,
    execution_root: Option<&Path>,
    home_dir: Option<&Path>,
    provider_native_commands: &[SlashCommandInfo],
    active_driver: Option<&str>,
) -> DiscoveredSkills {
    let mut out = DiscoveredSkills::default();
    let workspace_skills =
        scan_workspace_skill_roots(execution_root, workspace_id, &mut out.diagnostics);
    let user_skills = scan_user_skill_roots(home_dir, &mut out.diagnostics);

    // Deduplicate same-name skills within each scope and annotate workspace > user shadowing.
    let mut ws_dedup = dedup_within_scope(workspace_skills);
    let mut user_dedup = dedup_within_scope(user_skills);
    annotate_skill_shadowing(&mut ws_dedup, &mut user_dedup);

    let mut combined = Vec::with_capacity(ws_dedup.len() + user_dedup.len());
    combined.extend(ws_dedup);
    combined.extend(user_dedup);
    out.skills = combined;
    append_provider_native_skills_bounded(
        &mut out,
        provider_native_commands,
        active_driver,
        workspace_id,
    );
    out
}

/// Appends deduplicated provider-native slash commands to `out` while enforcing `MAX_WORKSPACE_SKILLS`.
pub fn append_provider_native_skills_bounded(
    out: &mut DiscoveredSkills,
    provider_native_commands: &[SlashCommandInfo],
    active_driver: Option<&str>,
    workspace_id: Option<Uuid>,
) {
    append_provider_native_skills(
        &mut out.skills,
        provider_native_commands,
        active_driver,
        workspace_id,
    );
    if out.skills.len() > MAX_WORKSPACE_SKILLS {
        out.skills.truncate(MAX_WORKSPACE_SKILLS);
        if !out.truncated {
            out.truncated = true;
            out.diagnostics.push(ExtensionDiscoveryDiagnostic {
                code: "skills_truncated".into(),
                severity: "warning".into(),
                path: None,
                message: format!(
                    "Discovered skills exceeded cap of {MAX_WORKSPACE_SKILLS}; remaining entries omitted"
                ),
            });
        }
    }
}

/// Scans all workspace-level skill roots beneath `execution_root`.
fn scan_workspace_skill_roots(
    execution_root: Option<&Path>,
    workspace_id: Option<Uuid>,
    diagnostics: &mut Vec<ExtensionDiscoveryDiagnostic>,
) -> Vec<SkillEntry> {
    let mut skills = Vec::new();
    let Some(exec_root) = execution_root else {
        return skills;
    };
    let Ok(canonical_exec) = dunce::canonicalize(exec_root) else {
        diagnostics.push(ExtensionDiscoveryDiagnostic {
            code: "skill_root_unreadable".into(),
            severity: "error".into(),
            path: Some(exec_root.to_string_lossy().into_owned()),
            message: "Unable to resolve execution root for skill discovery".into(),
        });
        return skills;
    };
    let mut seen_files = HashSet::new();
    for spec in WORKSPACE_SKILL_ROOTS {
        let mut root = canonical_exec.clone();
        for seg in spec.segments {
            root.push(seg);
        }
        scan_skill_root(
            &root,
            Some(&canonical_exec),
            workspace_id,
            SkillScope::Workspace,
            spec,
            &mut skills,
            &mut seen_files,
            diagnostics,
        );
    }
    skills
}

/// Scans all user-global skill roots beneath `home_dir`.
fn scan_user_skill_roots(
    home_dir: Option<&Path>,
    diagnostics: &mut Vec<ExtensionDiscoveryDiagnostic>,
) -> Vec<SkillEntry> {
    let mut skills = Vec::new();
    let Some(home) = home_dir else {
        return skills;
    };
    let canonical_home = dunce::canonicalize(home).unwrap_or_else(|_| home.to_path_buf());
    let mut seen_files = HashSet::new();
    for spec in USER_SKILL_ROOTS {
        let mut root = canonical_home.clone();
        for seg in spec.segments {
            root.push(seg);
        }
        scan_skill_root(
            &root,
            None,
            None,
            SkillScope::UserGlobal,
            spec,
            &mut skills,
            &mut seen_files,
            diagnostics,
        );
    }
    skills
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

/// Appends provider-native skills not already discovered on disk in workspace or user scope.
fn append_provider_native_skills(
    combined: &mut Vec<SkillEntry>,
    provider_native_commands: &[SlashCommandInfo],
    active_driver: Option<&str>,
    workspace_id: Option<Uuid>,
) {
    let mut existing_names: HashSet<String> = combined
        .iter()
        .map(|s| s.name.to_ascii_lowercase())
        .collect();
    let driver_label = active_driver.unwrap_or("provider");
    for cmd in provider_native_commands {
        if cmd.source != SlashCommandSource::Native {
            continue;
        }
        let clean_name = cmd.name.trim().trim_start_matches('/').to_string();
        let clean_lower = clean_name.to_ascii_lowercase();
        if clean_name.is_empty() || existing_names.contains(&clean_lower) {
            continue;
        }
        existing_names.insert(clean_lower.clone());
        let (description, description_truncated) =
            truncate_skill_description(cmd.description.as_deref().unwrap_or(""));
        combined.push(SkillEntry {
            id: format!("native:{driver_label}:{clean_lower}"),
            name: clean_name,
            description,
            description_truncated,
            scope: SkillScope::ProviderNative,
            source_label: format!("{driver_label} native"),
            display_path: None,
            relative_path: None,
            workspace_id,
            shadowed_by_workspace: false,
            shadows_user_global: false,
            disabled_in_workspace: false,
            recognized_by: vec![driver_label.to_string()],
        });
    }
}

/// Scans single-level `<skill_root>/<folder>/SKILL.md` directories with boundary validation.
#[allow(clippy::too_many_arguments)]
fn scan_skill_root(
    skill_root: &Path,
    workspace_boundary: Option<&Path>,
    workspace_id: Option<Uuid>,
    scope: SkillScope,
    spec: &SkillRootSpec,
    out_skills: &mut Vec<SkillEntry>,
    seen_files: &mut HashSet<PathBuf>,
    diagnostics: &mut Vec<ExtensionDiscoveryDiagnostic>,
) {
    if fs::symlink_metadata(skill_root).is_err() {
        return;
    }
    let canonical_root = match dunce::canonicalize(skill_root) {
        Ok(path) => path,
        Err(err) => {
            diagnostics.push(ExtensionDiscoveryDiagnostic {
                code: "skill_root_unreadable".into(),
                severity: "error".into(),
                path: Some(spec.source_label.to_string()),
                message: format!("Cannot access skill directory: {}", classify_io_err(&err)),
            });
            return;
        }
    };
    if let Some(boundary) = workspace_boundary
        && !pamu_provider_api::util::is_within_canonical_root(boundary, &canonical_root)
    {
        diagnostics.push(ExtensionDiscoveryDiagnostic {
            code: "symlink_escape".into(),
            severity: "warning".into(),
            path: Some(spec.source_label.to_string()),
            message: "Blocked skill root symlink/junction pointing outside workspace boundary"
                .into(),
        });
        return;
    }

    let entries = match fs::read_dir(&canonical_root) {
        Ok(read_dir) => read_dir,
        Err(err) => {
            diagnostics.push(ExtensionDiscoveryDiagnostic {
                code: "skill_root_unreadable".into(),
                severity: "error".into(),
                path: Some(spec.source_label.to_string()),
                message: format!("Cannot read skill directory: {}", classify_io_err(&err)),
            });
            return;
        }
    };

    let mut subdirs = Vec::new();
    for entry in entries {
        match entry {
            Ok(dir_entry) => subdirs.push(dir_entry.path()),
            Err(err) => {
                diagnostics.push(ExtensionDiscoveryDiagnostic {
                    code: "skill_root_unreadable".into(),
                    severity: "error".into(),
                    path: Some(spec.source_label.to_string()),
                    message: format!("Error reading skill directory: {}", classify_io_err(&err)),
                });
            }
        }
    }
    subdirs.sort();

    for folder in subdirs {
        if let Some(entry) = load_skill_folder_entry(
            &folder,
            workspace_boundary,
            workspace_id,
            scope,
            spec,
            seen_files,
            diagnostics,
        ) {
            out_skills.push(entry);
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
            diagnostics.push(ExtensionDiscoveryDiagnostic {
                code: "skill_unreadable".into(),
                severity: "error".into(),
                path: Some(display_rel.to_string()),
                message: format!("Cannot access SKILL.md: {}", classify_io_err(&err)),
            });
            return None;
        }
    };
    if let Some(boundary) = workspace_boundary
        && !pamu_provider_api::util::is_within_canonical_root(boundary, &canonical_file)
    {
        diagnostics.push(ExtensionDiscoveryDiagnostic {
            code: "symlink_escape".into(),
            severity: "warning".into(),
            path: Some(display_rel.to_string()),
            message: "Blocked SKILL.md symlink/junction pointing outside workspace boundary".into(),
        });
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
            diagnostics.push(ExtensionDiscoveryDiagnostic {
                code: "skill_unreadable".into(),
                severity: "error".into(),
                path: Some(display_rel),
                message: format!("Cannot read SKILL.md: {}", classify_io_err(&err)),
            });
            return None;
        }
    };
    let parsed = match parse_skill_frontmatter(&content, &folder_name) {
        Ok(meta) => meta,
        Err(reason) => {
            diagnostics.push(ExtensionDiscoveryDiagnostic {
                code: "skill_frontmatter_invalid".into(),
                severity: "warning".into(),
                path: Some(display_rel),
                message: reason,
            });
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

/// Parsed metadata extracted from a `SKILL.md` document.
pub(crate) struct ParsedSkillMeta {
    pub(crate) name: String,
    pub(crate) description: String,
}

/// Parses optional YAML-like Frontmatter (`--- ... ---`) from `SKILL.md`, rejecting malformed blocks
/// cleanly so one corrupt skill produces an isolated diagnostic without impacting other skills.
pub(crate) fn parse_skill_frontmatter(
    content: &str,
    fallback_name: &str,
) -> Result<ParsedSkillMeta, String> {
    let normalized = content.trim_start_matches('\u{feff}');
    let mut lines = normalized.lines();
    let Some(first_line) = lines.next() else {
        return Err("SKILL.md is empty".into());
    };

    if first_line.trim() != "---" {
        let fallback_desc = normalized
            .lines()
            .map(str::trim)
            .find(|line| !line.is_empty() && !line.starts_with('#'))
            .unwrap_or("")
            .to_string();
        return Ok(ParsedSkillMeta {
            name: fallback_name.to_string(),
            description: fallback_desc,
        });
    }

    let mut fm_lines = Vec::new();
    let mut closed = false;
    for line in lines {
        if line.trim_end() == "---" {
            closed = true;
            break;
        }
        fm_lines.push(line);
    }
    if !closed {
        return Err("SKILL.md Frontmatter is missing closing '---' delimiter".into());
    }

    let frontmatter_src = fm_lines.join("\n");
    let (name, description) = parse_safe_frontmatter_yaml(&frontmatter_src)?;

    let resolved_name = name.unwrap_or_else(|| fallback_name.to_string());
    if resolved_name.trim().is_empty() {
        return Err("SKILL.md Frontmatter resolved an empty skill name".into());
    }
    Ok(ParsedSkillMeta {
        name: resolved_name,
        description,
    })
}

/// Maximum YAML parser events accepted inside a single `SKILL.md` frontmatter block.
const MAX_SKILL_FRONTMATTER_EVENTS: usize = 1024;
/// Maximum nested container depth accepted inside a `SKILL.md` frontmatter block.
const MAX_SKILL_FRONTMATTER_DEPTH: usize = 8;

/// Streaming `yaml_rust2` event receiver extracting top-level `name` and `description` scalars
/// while rejecting YAML aliases (`*anchor`) and unbounded nesting to prevent YAML Alias Bomb OOM.
struct SkillFrontmatterReceiver {
    events: usize,
    depth: usize,
    saw_document: bool,
    root_is_mapping: bool,
    expecting_key: bool,
    current_key: Option<String>,
    name: Option<String>,
    description: String,
    error: Option<String>,
}

impl SkillFrontmatterReceiver {
    /// Creates a bounded streaming frontmatter event receiver for one `SKILL.md` file.
    fn new() -> Self {
        Self {
            events: 0,
            depth: 0,
            saw_document: false,
            root_is_mapping: false,
            expecting_key: true,
            current_key: None,
            name: None,
            description: String::new(),
            error: None,
        }
    }
}

impl yaml_rust2::parser::EventReceiver for SkillFrontmatterReceiver {
    /// Validates and extracts `name` and `description` from streamed YAML frontmatter events.
    fn on_event(&mut self, ev: yaml_rust2::parser::Event) {
        use yaml_rust2::parser::Event;
        if self.error.is_some() {
            return;
        }
        self.events += 1;
        if self.events > MAX_SKILL_FRONTMATTER_EVENTS {
            self.error = Some("SKILL.md Frontmatter exceeds maximum YAML complexity".into());
            return;
        }
        match ev {
            Event::Alias(_) => {
                self.error = Some("YAML aliases are not allowed in SKILL.md Frontmatter".into());
            }
            Event::StreamStart | Event::StreamEnd | Event::Nothing | Event::DocumentEnd => {}
            Event::DocumentStart => {
                if self.saw_document {
                    self.error =
                        Some("SKILL.md Frontmatter must contain a single YAML document".into());
                    return;
                }
                self.saw_document = true;
            }
            Event::MappingStart(_, _) => {
                if self.depth == 0 {
                    self.root_is_mapping = true;
                    self.expecting_key = true;
                } else if self.depth == 1 && !self.expecting_key {
                    self.current_key = None;
                    self.expecting_key = true;
                }
                self.depth += 1;
                if self.depth > MAX_SKILL_FRONTMATTER_DEPTH {
                    self.error = Some("SKILL.md Frontmatter exceeds maximum nesting depth".into());
                }
            }
            Event::MappingEnd => {
                self.depth = self.depth.saturating_sub(1);
                if self.depth == 1 {
                    self.expecting_key = true;
                    self.current_key = None;
                }
            }
            Event::SequenceStart(_, _) => {
                if self.depth == 0 {
                    self.error = Some("SKILL.md Frontmatter must be a YAML mapping".into());
                    return;
                }
                if self.depth == 1 && !self.expecting_key {
                    self.current_key = None;
                    self.expecting_key = true;
                }
                self.depth += 1;
                if self.depth > MAX_SKILL_FRONTMATTER_DEPTH {
                    self.error = Some("SKILL.md Frontmatter exceeds maximum nesting depth".into());
                }
            }
            Event::SequenceEnd => {
                self.depth = self.depth.saturating_sub(1);
                if self.depth == 1 {
                    self.expecting_key = true;
                    self.current_key = None;
                }
            }
            Event::Scalar(value, style, _, _) => {
                if self.depth == 0 {
                    // Empty/null frontmatter document is allowed; non-null scalar root is rejected.
                    let is_null = matches!(style, yaml_rust2::scanner::TScalarStyle::Plain)
                        && (value.is_empty() || value == "~" || value.eq_ignore_ascii_case("null"));
                    if !is_null {
                        self.error = Some("SKILL.md Frontmatter must be a YAML mapping".into());
                    }
                    return;
                }
                if self.depth == 1 && self.root_is_mapping {
                    if self.expecting_key {
                        self.current_key = Some(value);
                        self.expecting_key = false;
                    } else {
                        if let Some(key) = self.current_key.take() {
                            if key == "name" {
                                let trimmed = value.trim();
                                if !trimmed.is_empty() {
                                    self.name = Some(trimmed.to_string());
                                }
                            } else if key == "description" {
                                self.description = value.trim().to_string();
                            }
                        }
                        self.expecting_key = true;
                    }
                }
            }
        }
    }
}

/// Parses YAML frontmatter via `yaml_rust2::parser::Parser` without alias expansion (OOM-safe).
fn parse_safe_frontmatter_yaml(src: &str) -> Result<(Option<String>, String), String> {
    let mut parser = yaml_rust2::parser::Parser::new_from_str(src);
    let mut receiver = SkillFrontmatterReceiver::new();
    parser
        .load(&mut receiver, false)
        .map_err(|err| format!("Malformed YAML in SKILL.md Frontmatter: {err}"))?;
    if let Some(err) = receiver.error {
        return Err(err);
    }
    Ok((receiver.name, receiver.description))
}

/// Truncates a skill description to at most `MAX_SKILL_DESCRIPTION_CHARS` (250) Unicode scalar chars.
pub(crate) fn truncate_skill_description(raw: &str) -> (String, bool) {
    let collapsed = raw.split_whitespace().collect::<Vec<_>>().join(" ");
    let mut chars = collapsed.chars();
    let truncated_str: String = chars.by_ref().take(MAX_SKILL_DESCRIPTION_CHARS).collect();
    if chars.next().is_some() {
        (truncated_str, true)
    } else {
        (truncated_str, false)
    }
}

/// Deduplicates skills sharing the same lowercase name within one scope, merging `recognized_by`.
fn dedup_within_scope(skills: Vec<SkillEntry>) -> Vec<SkillEntry> {
    let mut out: Vec<SkillEntry> = Vec::new();
    let mut index_by_name: HashMap<String, usize> = HashMap::new();
    for entry in skills {
        let key = entry.name.to_ascii_lowercase();
        if let Some(&idx) = index_by_name.get(&key) {
            for driver in entry.recognized_by {
                if !out[idx].recognized_by.contains(&driver) {
                    out[idx].recognized_by.push(driver);
                }
            }
        } else {
            index_by_name.insert(key, out.len());
            out.push(entry);
        }
    }
    out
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
