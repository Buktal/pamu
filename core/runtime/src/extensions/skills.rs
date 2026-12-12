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
    let mut workspace_skills = Vec::new();
    let mut user_skills = Vec::new();
    let mut seen_workspace_files = HashSet::new();
    let mut seen_user_files = HashSet::new();

    if let Some(exec_root) = execution_root {
        match dunce::canonicalize(exec_root) {
            Ok(canonical_exec) => {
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
                        &mut workspace_skills,
                        &mut seen_workspace_files,
                        &mut out.diagnostics,
                    );
                }
            }
            Err(_) => {
                out.diagnostics.push(ExtensionDiscoveryDiagnostic {
                    code: "skill_root_unreadable".into(),
                    severity: "error".into(),
                    path: Some(exec_root.to_string_lossy().into_owned()),
                    message: "Unable to resolve execution root for skill discovery".into(),
                });
            }
        }
    }

    if let Some(home) = home_dir {
        let canonical_home = dunce::canonicalize(home).unwrap_or_else(|_| home.to_path_buf());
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
                &mut user_skills,
                &mut seen_user_files,
                &mut out.diagnostics,
            );
        }
    }

    // Deduplicate same-name skills within each scope (keeping first discovered directory order
    // while merging recognized_by drivers).
    let mut ws_dedup = dedup_within_scope(workspace_skills);
    let mut user_dedup = dedup_within_scope(user_skills);

    // Annotate workspace > user-global shadowing while preserving shadowed user entries for attribution.
    let ws_names: HashSet<String> = ws_dedup
        .iter()
        .map(|s| s.name.to_ascii_lowercase())
        .collect();
    let user_names: HashSet<String> = user_dedup
        .iter()
        .map(|s| s.name.to_ascii_lowercase())
        .collect();

    for entry in &mut ws_dedup {
        if user_names.contains(&entry.name.to_ascii_lowercase()) {
            entry.shadows_user_global = true;
        }
    }
    for entry in &mut user_dedup {
        if ws_names.contains(&entry.name.to_ascii_lowercase()) {
            entry.shadowed_by_workspace = true;
        }
    }

    let mut combined = Vec::with_capacity(ws_dedup.len() + user_dedup.len());
    combined.extend(ws_dedup);
    combined.extend(user_dedup);

    // Merge provider-native skills that were not already discovered from disk.
    let existing_names: HashSet<String> = combined
        .iter()
        .map(|s| s.name.to_ascii_lowercase())
        .collect();
    let driver_label = active_driver.unwrap_or("provider");
    for cmd in provider_native_commands {
        if cmd.source != SlashCommandSource::Native {
            continue;
        }
        let clean_name = cmd.name.trim().trim_start_matches('/').to_string();
        if clean_name.is_empty() || existing_names.contains(&clean_name.to_ascii_lowercase()) {
            continue;
        }
        let (description, description_truncated) =
            truncate_skill_description(cmd.description.as_deref().unwrap_or(""));
        combined.push(SkillEntry {
            id: format!("native:{driver_label}:{}", clean_name.to_ascii_lowercase()),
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

    if combined.len() > MAX_WORKSPACE_SKILLS {
        combined.truncate(MAX_WORKSPACE_SKILLS);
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
    out.skills = combined;
    out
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
        && !canonical_root.starts_with(boundary)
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
        let skill_file = folder.join("SKILL.md");
        if fs::symlink_metadata(&skill_file).is_err() {
            continue;
        }
        let folder_name = folder
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("skill")
            .to_string();
        let display_rel = format!("{}/{}/SKILL.md", spec.source_label, folder_name);

        let canonical_file = match dunce::canonicalize(&skill_file) {
            Ok(path) => path,
            Err(err) => {
                diagnostics.push(ExtensionDiscoveryDiagnostic {
                    code: "skill_unreadable".into(),
                    severity: "error".into(),
                    path: Some(display_rel),
                    message: format!("Cannot access SKILL.md: {}", classify_io_err(&err)),
                });
                continue;
            }
        };
        if let Some(boundary) = workspace_boundary
            && !canonical_file.starts_with(boundary)
        {
            diagnostics.push(ExtensionDiscoveryDiagnostic {
                code: "symlink_escape".into(),
                severity: "warning".into(),
                path: Some(display_rel),
                message: "Blocked SKILL.md symlink/junction pointing outside workspace boundary"
                    .into(),
            });
            continue;
        }
        if !canonical_file.is_file() || !seen_files.insert(canonical_file.clone()) {
            continue;
        }

        let content = match read_skill_file(&canonical_file) {
            Ok(text) => text,
            Err(err) => {
                diagnostics.push(ExtensionDiscoveryDiagnostic {
                    code: "skill_unreadable".into(),
                    severity: "error".into(),
                    path: Some(display_rel),
                    message: format!("Cannot read SKILL.md: {}", classify_io_err(&err)),
                });
                continue;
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
                continue;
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
        out_skills.push(SkillEntry {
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
        });
    }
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
        if line.trim() == "---" {
            closed = true;
            break;
        }
        fm_lines.push(line);
    }
    if !closed {
        return Err("SKILL.md Frontmatter is missing closing '---' delimiter".into());
    }

    let mut name: Option<String> = None;
    let mut description_lines: Vec<String> = Vec::new();
    let mut in_multiline_desc = false;

    for raw_line in fm_lines {
        let trimmed = raw_line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        let is_indented = raw_line.starts_with(' ') || raw_line.starts_with('\t');
        if is_indented && in_multiline_desc {
            description_lines.push(trimmed.to_string());
            continue;
        }
        in_multiline_desc = false;

        let Some((key_raw, val_raw)) = raw_line.split_once(':') else {
            return Err("Malformed Frontmatter line (expected 'key: value')".into());
        };
        let key = key_raw.trim();
        if key.is_empty() || key.contains(char::is_whitespace) {
            return Err("Malformed Frontmatter key".into());
        }
        let val = val_raw.trim();
        match key {
            "name" => {
                let cleaned = unquote_yaml_scalar(val)?;
                if !cleaned.is_empty() {
                    name = Some(cleaned);
                }
            }
            "description" => {
                if matches!(val, ">" | "|" | ">-" | "|-") {
                    in_multiline_desc = true;
                } else {
                    let cleaned = unquote_yaml_scalar(val)?;
                    if !cleaned.is_empty() {
                        description_lines.push(cleaned);
                    }
                }
            }
            _ => {}
        }
    }

    let resolved_name = name.unwrap_or_else(|| fallback_name.to_string());
    if resolved_name.trim().is_empty() {
        return Err("SKILL.md Frontmatter resolved an empty skill name".into());
    }
    Ok(ParsedSkillMeta {
        name: resolved_name,
        description: description_lines.join(" "),
    })
}

/// Unquotes a single-line YAML scalar while rejecting unmatched opening quotes.
fn unquote_yaml_scalar(raw: &str) -> Result<String, String> {
    if raw.starts_with('"') {
        if raw.len() >= 2 && raw.ends_with('"') {
            return Ok(raw[1..raw.len() - 1].replace("\\\"", "\""));
        }
        return Err("Unterminated double-quoted string in SKILL.md Frontmatter".into());
    }
    if raw.starts_with('\'') {
        if raw.len() >= 2 && raw.ends_with('\'') {
            return Ok(raw[1..raw.len() - 1].replace("''", "'"));
        }
        return Err("Unterminated single-quoted string in SKILL.md Frontmatter".into());
    }
    Ok(raw.to_string())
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
    String::from_utf8(bytes).map_err(|_| io::Error::new(io::ErrorKind::InvalidData, "invalid utf8"))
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
