//! Bounded streaming YAML frontmatter parser for `SKILL.md` documents.
//! Extracts top-level `name` and `description` scalars while rejecting YAML aliases (`*anchor`)
//! and excessive nesting to prevent alias-bomb memory exhaustion.

/// Maximum YAML parser events accepted inside a single `SKILL.md` frontmatter block.
const MAX_SKILL_FRONTMATTER_EVENTS: usize = 1024;
/// Maximum nested container depth accepted inside a single `SKILL.md` frontmatter block.
const MAX_SKILL_FRONTMATTER_DEPTH: usize = 8;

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
