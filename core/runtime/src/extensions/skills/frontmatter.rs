//! Bounded streaming YAML frontmatter parser for `SKILL.md` documents.
//! Extracts top-level `name` and `description` scalars while rejecting YAML aliases (`*anchor`)
//! and excessive nesting to prevent alias-bomb memory exhaustion.

use std::{
    fs::File,
    io::{self, Read as _},
    path::Path,
};

use pamu_provider_api::MAX_SKILL_DESCRIPTION_CHARS;

/// Maximum bytes read from a single `SKILL.md` file when parsing metadata (64 KiB).
pub(super) const MAX_SKILL_META_READ_BYTES: usize = 64 * 1024;

/// Maximum YAML parser events accepted inside a single `SKILL.md` frontmatter block.
const MAX_SKILL_FRONTMATTER_EVENTS: usize = 1024;
/// Maximum nested container depth accepted inside a single `SKILL.md` frontmatter block.
const MAX_SKILL_FRONTMATTER_DEPTH: usize = 8;

/// Parsed metadata extracted from a `SKILL.md` document.
pub(crate) struct ParsedSkillMeta {
    pub(crate) name: String,
    pub(crate) description: String,
    pub(crate) user_invocable: bool,
    pub(crate) user_invocation_only: bool,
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
            user_invocable: true,
            user_invocation_only: false,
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
    let parsed = parse_safe_frontmatter_yaml(&frontmatter_src)?;

    let resolved_name = parsed.name.unwrap_or_else(|| fallback_name.to_string());
    if resolved_name.trim().is_empty() {
        return Err("SKILL.md Frontmatter resolved an empty skill name".into());
    }
    Ok(ParsedSkillMeta {
        name: resolved_name,
        description: parsed.description,
        user_invocable: parsed.user_invocable,
        user_invocation_only: parsed.user_invocation_only,
    })
}

/// Streaming `yaml_rust2` event receiver extracting top-level `name`, `description`,
/// `user-invocable`, and `disable-model-invocation` scalars while rejecting YAML aliases
/// (`*anchor`) and unbounded nesting to prevent YAML Alias Bomb OOM.
struct SkillFrontmatterReceiver {
    events: usize,
    depth: usize,
    saw_document: bool,
    root_is_mapping: bool,
    expecting_key: bool,
    current_key: Option<String>,
    name: Option<String>,
    description: String,
    user_invocable: bool,
    user_invocation_only: bool,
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
            user_invocable: true,
            user_invocation_only: false,
            error: None,
        }
    }
}

impl SkillFrontmatterReceiver {
    /// Handles a YAML scalar event at root depth or top-level mapping key/value depth.
    fn on_scalar(&mut self, value: String, style: yaml_rust2::scanner::TScalarStyle) {
        if self.depth == 0 {
            // Empty/null frontmatter document is allowed; non-null scalar root is rejected.
            let is_null = matches!(style, yaml_rust2::scanner::TScalarStyle::Plain)
                && (value.is_empty() || value == "~" || value.eq_ignore_ascii_case("null"));
            if !is_null {
                self.error = Some("SKILL.md Frontmatter must be a YAML mapping".into());
            }
            return;
        }
        if self.depth != 1 || !self.root_is_mapping {
            return;
        }
        if self.expecting_key {
            self.current_key = Some(value);
            self.expecting_key = false;
            return;
        }
        if let Some(key) = self.current_key.take() {
            let trimmed = value.trim();
            match key.as_str() {
                "name" if !trimmed.is_empty() => self.name = Some(trimmed.to_string()),
                "description" => self.description = trimmed.to_string(),
                "user-invocable" | "user_invocable" => {
                    if let Some(parsed) = parse_bool_scalar(trimmed) {
                        self.user_invocable = parsed;
                    }
                }
                "disable-model-invocation" | "disable_model_invocation" => {
                    if let Some(parsed) = parse_bool_scalar(trimmed) {
                        self.user_invocation_only = parsed;
                    }
                }
                _ => {}
            }
        }
        self.expecting_key = true;
    }
}

impl yaml_rust2::parser::EventReceiver for SkillFrontmatterReceiver {
    /// Validates and extracts `name`, `description`, and invocation flags from YAML frontmatter.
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
            Event::MappingEnd | Event::SequenceEnd => {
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
            Event::Scalar(value, style, _, _) => self.on_scalar(value, style),
        }
    }
}

/// Parses a case-insensitive boolean scalar (`true` / `false`), ignoring non-boolean values.
fn parse_bool_scalar(raw: &str) -> Option<bool> {
    if raw.eq_ignore_ascii_case("true") {
        Some(true)
    } else if raw.eq_ignore_ascii_case("false") {
        Some(false)
    } else {
        None
    }
}

/// Raw fields extracted from a single `SKILL.md` YAML frontmatter block.
struct ParsedSkillFrontmatter {
    name: Option<String>,
    description: String,
    user_invocable: bool,
    user_invocation_only: bool,
}

/// Parses YAML frontmatter via `yaml_rust2::parser::Parser` without alias expansion (OOM-safe).
fn parse_safe_frontmatter_yaml(src: &str) -> Result<ParsedSkillFrontmatter, String> {
    let mut parser = yaml_rust2::parser::Parser::new_from_str(src);
    let mut receiver = SkillFrontmatterReceiver::new();
    parser
        .load(&mut receiver, false)
        .map_err(|err| format!("Malformed YAML in SKILL.md Frontmatter: {err}"))?;
    if let Some(err) = receiver.error {
        return Err(err);
    }
    Ok(ParsedSkillFrontmatter {
        name: receiver.name,
        description: receiver.description,
        user_invocable: receiver.user_invocable,
        user_invocation_only: receiver.user_invocation_only,
    })
}

/// Truncates a skill description to at most `MAX_SKILL_DESCRIPTION_CHARS` (250) Unicode scalar chars.
pub(super) fn truncate_skill_description(raw: &str) -> (String, bool) {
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
pub(super) fn read_skill_file(path: &Path) -> io::Result<String> {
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
