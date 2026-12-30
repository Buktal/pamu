//! Three-layer redaction pipeline for offline diagnostic bundles:
//! 1. Secret scrubbing (known transient store secrets + Bearer/JWT/API keys/URL credentials/sensitive keys).
//! 2. Path normalization via `aho-corasick` (registered workspace roots -> `<workspace-N>`, OS home dir -> `~`).
//! 3. Structured JSON redaction honoring the explicit LLM token-count allowlist.

use std::path::{Path, PathBuf};

use aho_corasick::{AhoCorasick, MatchKind};
use serde_json::{Map, Value};

use crate::redaction::{REDACTED_MARKER, is_sensitive_key, redact_secrets_with_values};

use super::model::DiagnosticBundleRedactionSummary;

/// Maximum recursive depth for structured JSON redaction before replacing with a depth guard marker.
const MAX_JSON_REDACTION_DEPTH: usize = 256;

/// Mutable counters tracking redaction activity while assembling one diagnostic bundle.
#[derive(Clone, Debug, Default)]
pub struct RedactionCounters {
    pub secret_replacements: u64,
    pub home_path_replacements: u64,
    pub workspace_path_replacements: u64,
    pub sensitive_field_replacements: u64,
}

impl RedactionCounters {
    /// Converts accumulated counters into the serializable `DiagnosticBundleRedactionSummary`.
    pub fn into_summary(self) -> DiagnosticBundleRedactionSummary {
        DiagnosticBundleRedactionSummary {
            secret_replacements: self.secret_replacements,
            home_path_replacements: self.home_path_replacements,
            workspace_path_replacements: self.workspace_path_replacements,
            sensitive_field_replacements: self.sensitive_field_replacements,
            rules: vec![
                "transient-secret-store-values".to_string(),
                "bearer-jwt-api-key-url-credentials".to_string(),
                "sensitive-key-family-with-token-count-allowlist".to_string(),
                "workspace-roots-to-workspace-n".to_string(),
                "user-home-dir-to-tilde".to_string(),
            ],
        }
    }
}

/// One compiled path-prefix pattern with its replacement placeholder and case-sensitivity flag.
#[derive(Clone, Debug)]
struct PathPattern {
    needle: String,
    placeholder: String,
    case_insensitive: bool,
}

/// Single-pass `aho-corasick` matcher enforcing path-start and path-end boundaries for a rule stage.
struct CompiledPathGroup {
    matcher: AhoCorasick,
    patterns: Vec<PathPattern>,
}

impl CompiledPathGroup {
    /// Compiles `patterns` sorted longest-first into a `LeftmostLongest` ASCII case-insensitive automaton.
    fn new(mut patterns: Vec<PathPattern>) -> Option<Self> {
        patterns.retain(|pattern| !pattern.needle.is_empty());
        if patterns.is_empty() {
            return None;
        }
        patterns.sort_by_key(|pattern| std::cmp::Reverse(pattern.needle.len()));
        let matcher = AhoCorasick::builder()
            .match_kind(MatchKind::LeftmostLongest)
            .ascii_case_insensitive(true)
            .build(patterns.iter().map(|pattern| pattern.needle.as_str()))
            .ok()?;
        Some(Self { matcher, patterns })
    }

    /// Replaces all boundary-aligned pattern matches in `input`, returning `None` when untouched.
    fn replace_all(&self, input: &str) -> Option<(String, u64)> {
        let mut out: Option<String> = None;
        let mut last_copied = 0usize;
        let mut cursor = 0usize;
        let mut hits = 0u64;

        while cursor < input.len() {
            let Some(matched) = self.matcher.find(&input[cursor..]) else {
                break;
            };
            let abs_start = cursor + matched.start();
            let abs_end = cursor + matched.end();
            let primary = &self.patterns[matched.pattern().as_usize()];

            if is_valid_path_match(input, abs_start, abs_end, primary) {
                let buf = out.get_or_insert_with(|| String::with_capacity(input.len()));
                buf.push_str(&input[last_copied..abs_start]);
                buf.push_str(&primary.placeholder);
                hits = hits.saturating_add(1);
                cursor = abs_end;
                last_copied = abs_end;
                continue;
            }
            if let Some((fb_end, placeholder)) = self.find_fallback_match_at(input, abs_start) {
                let buf = out.get_or_insert_with(|| String::with_capacity(input.len()));
                buf.push_str(&input[last_copied..abs_start]);
                buf.push_str(placeholder);
                hits = hits.saturating_add(1);
                cursor = fb_end;
                last_copied = fb_end;
                continue;
            }
            let step = input[abs_start..].chars().next().map_or(1, char::len_utf8);
            cursor = abs_start + step;
        }

        out.map(|mut buf| {
            buf.push_str(&input[last_copied..]);
            (buf, hits)
        })
    }

    /// Checks shorter patterns at `start` when the longest match at `start` failed boundary/case checks.
    fn find_fallback_match_at<'a>(&'a self, input: &str, start: usize) -> Option<(usize, &'a str)> {
        for pattern in &self.patterns {
            let end = start + pattern.needle.len();
            if end <= input.len() && is_valid_path_match(input, start, end, pattern) {
                return Some((end, pattern.placeholder.as_str()));
            }
        }
        None
    }
}

/// Stateless redactor configured with transient secret values, workspace roots, OS home directory, and username segments.
pub struct BundleRedactor {
    known_secrets: Vec<String>,
    workspace_group: Option<CompiledPathGroup>,
    home_group: Option<CompiledPathGroup>,
    username_group: Option<CompiledPathGroup>,
}

impl BundleRedactor {
    /// Constructs a redactor sorting workspace roots longest-prefix-first before home and username segments.
    pub fn new(
        known_secrets: Vec<String>,
        home_dir: Option<&Path>,
        workspace_roots: &[PathBuf],
    ) -> Self {
        let mut indexed_roots: Vec<(usize, String)> = workspace_roots
            .iter()
            .enumerate()
            .filter_map(|(idx, path)| {
                let normalized = normalize_root_string(path);
                (!normalized.is_empty()).then_some((idx + 1, normalized))
            })
            .collect();
        // Sort longest-prefix first so nested workspaces always match before parent workspaces.
        indexed_roots.sort_by(|a, b| b.1.len().cmp(&a.1.len()).then_with(|| a.0.cmp(&b.0)));

        let workspace_patterns: Vec<PathPattern> = indexed_roots
            .into_iter()
            .flat_map(|(ordinal, root)| {
                build_path_patterns(&root, &format!("<workspace-{ordinal}>"))
            })
            .collect();
        let workspace_group = CompiledPathGroup::new(workspace_patterns);

        let normalized_home = home_dir
            .map(normalize_root_string)
            .filter(|root| !root.is_empty());
        let username_group = normalized_home
            .as_deref()
            .and_then(extract_non_generic_username)
            .and_then(|username| {
                CompiledPathGroup::new(build_username_segment_patterns(&username))
            });
        let home_group = normalized_home
            .and_then(|root| CompiledPathGroup::new(build_path_patterns(&root, "~")));

        Self {
            known_secrets,
            workspace_group,
            home_group,
            username_group,
        }
    }

    /// Applies secret scrubbing, workspace root redaction, and home/username path redaction to plain text.
    pub fn redact_text(&self, input: &str, counters: &mut RedactionCounters) -> String {
        if input.is_empty() {
            return String::new();
        }
        let after_secrets = redact_secrets_with_values(input, &self.known_secrets);
        if after_secrets != input {
            counters.secret_replacements = counters.secret_replacements.saturating_add(1);
        }

        let mut current = after_secrets;
        if let Some(group) = &self.workspace_group
            && let Some((next, hits)) = group.replace_all(&current)
        {
            counters.workspace_path_replacements =
                counters.workspace_path_replacements.saturating_add(hits);
            current = next;
        }
        if let Some(group) = &self.home_group
            && let Some((next, hits)) = group.replace_all(&current)
        {
            counters.home_path_replacements = counters.home_path_replacements.saturating_add(hits);
            current = next;
        }
        if let Some(group) = &self.username_group
            && let Some((next, hits)) = group.replace_all(&current)
        {
            counters.home_path_replacements = counters.home_path_replacements.saturating_add(hits);
            current = next;
        }
        current
    }

    /// Applies text redaction to an optional string field.
    pub fn redact_optional_text(
        &self,
        input: Option<&str>,
        counters: &mut RedactionCounters,
    ) -> Option<String> {
        input.map(|value| self.redact_text(value, counters))
    }

    /// Recursively redacts a JSON value while enforcing sensitive-key rules and preserving allowlisted counts.
    pub fn redact_json_value(
        &self,
        value: Value,
        counters: &mut RedactionCounters,
        depth: usize,
    ) -> Value {
        if depth > MAX_JSON_REDACTION_DEPTH {
            counters.sensitive_field_replacements =
                counters.sensitive_field_replacements.saturating_add(1);
            return Value::String(format!(
                "{REDACTED_MARKER}: nested deeper than {MAX_JSON_REDACTION_DEPTH} levels"
            ));
        }

        match value {
            Value::Null | Value::Bool(_) | Value::Number(_) => value,
            Value::String(text) => Value::String(self.redact_text(&text, counters)),
            Value::Array(items) => Value::Array(
                items
                    .into_iter()
                    .map(|item| self.redact_json_value(item, counters, depth + 1))
                    .collect(),
            ),
            Value::Object(map) => {
                let mut out = Map::with_capacity(map.len());
                for (key, val) in map {
                    let redacted_val = if is_sensitive_key(&key) {
                        redact_sensitive_json_field(val, counters)
                    } else {
                        self.redact_json_value(val, counters, depth + 1)
                    };
                    out.insert(key, redacted_val);
                }
                Value::Object(out)
            }
        }
    }
}

/// Redacts a value stored under a sensitive JSON key, preserving `null` and booleans while scrubbing strings, numbers, arrays, and objects.
fn redact_sensitive_json_field(value: Value, counters: &mut RedactionCounters) -> Value {
    match value {
        Value::Null | Value::Bool(_) => value,
        Value::String(ref text) if text.is_empty() || text == REDACTED_MARKER => value,
        _ => {
            counters.sensitive_field_replacements =
                counters.sensitive_field_replacements.saturating_add(1);
            Value::String(REDACTED_MARKER.to_string())
        }
    }
}

/// Simplifies a filesystem root path by stripping Windows `\\?\` prefixes and trailing separators.
fn normalize_root_string(path: &Path) -> String {
    let simplified = dunce::simplified(path);
    let raw = simplified.to_string_lossy();
    let trimmed = raw
        .strip_prefix(r"\\?\")
        .or_else(|| raw.strip_prefix("//?/"))
        .unwrap_or(&raw)
        .trim();
    let without_trailing = trimmed.trim_end_matches(['/', '\\']);
    if without_trailing.is_empty() || without_trailing.ends_with(':') {
        return String::new();
    }
    without_trailing.to_string()
}

/// Folds OS home-directory path occurrences (native, forward-slash, and JSON-escaped forms)
/// to `~` with boundary checks and Windows case-insensitive matching.
pub(crate) fn fold_home_dir_paths(input: &str, home_dir: &Path) -> String {
    let normalized = normalize_root_string(home_dir);
    if normalized.is_empty() {
        return input.to_string();
    }
    let Some(group) = CompiledPathGroup::new(build_path_patterns(&normalized, "~")) else {
        return input.to_string();
    };
    group
        .replace_all(input)
        .map_or_else(|| input.to_string(), |(out, _)| out)
}

/// Builds slash, backslash, and JSON-escaped backslash pattern variants for a normalized path root.
fn build_path_patterns(normalized_root: &str, placeholder: &str) -> Vec<PathPattern> {
    let forward = normalized_root.replace('\\', "/");
    let backward = normalized_root.replace('/', "\\");
    let escaped_backward = backward.replace('\\', "\\\\");
    let case_insensitive = cfg!(windows) || looks_like_windows_drive_path(&forward);

    let mut variants = Vec::new();
    for candidate in [escaped_backward, backward, forward] {
        if !candidate.is_empty() && !variants.contains(&candidate) {
            variants.push(candidate);
        }
    }
    variants
        .into_iter()
        .map(|needle| PathPattern {
            needle,
            placeholder: placeholder.to_string(),
            case_insensitive,
        })
        .collect()
}

/// Extracts a non-generic OS username leaf segment from a normalized home directory path.
fn extract_non_generic_username(normalized_home: &str) -> Option<String> {
    let segment = normalized_home
        .rsplit(['/', '\\'])
        .next()
        .map(str::trim)
        .filter(|value| value.len() >= 3)?;
    if matches!(
        segment.to_ascii_lowercase().as_str(),
        "root" | "user" | "users" | "admin" | "home" | "tmp" | "temp" | "var" | "app" | "pamu"
    ) {
        return None;
    }
    Some(segment.to_string())
}

/// Builds separator-bounded path-segment patterns replacing non-home `/<user>` and `\<user>` segments with `~`.
fn build_username_segment_patterns(username: &str) -> Vec<PathPattern> {
    let case_insensitive = cfg!(windows);
    vec![
        PathPattern {
            needle: format!("\\\\{username}"),
            placeholder: "\\\\~".to_string(),
            case_insensitive: true,
        },
        PathPattern {
            needle: format!("\\{username}"),
            placeholder: "\\~".to_string(),
            case_insensitive: true,
        },
        PathPattern {
            needle: format!("/{username}"),
            placeholder: "/~".to_string(),
            case_insensitive,
        },
    ]
}

/// Returns true when a path begins with a Windows drive prefix such as `C:/` or `D:\`.
fn looks_like_windows_drive_path(path: &str) -> bool {
    let bytes = path.as_bytes();
    bytes.len() >= 3
        && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':'
        && matches!(bytes[2], b'/' | b'\\')
}

/// Validates UTF-8 boundaries, case-sensitivity, and path start/end boundaries for a candidate match.
fn is_valid_path_match(input: &str, start: usize, end: usize, pattern: &PathPattern) -> bool {
    if !input.is_char_boundary(start) || !input.is_char_boundary(end) {
        return false;
    }
    let slice = &input[start..end];
    let text_matches = if pattern.case_insensitive {
        slice.eq_ignore_ascii_case(&pattern.needle)
    } else {
        slice == pattern.needle
    };
    text_matches && is_path_start_boundary(input, start) && is_path_end_boundary(input, end)
}

/// Returns true if the byte preceding `idx` is a valid boundary before an absolute filesystem path or separator segment.
fn is_path_start_boundary(input: &str, idx: usize) -> bool {
    if idx == 0 {
        return true;
    }
    let next = input[idx..].chars().next().unwrap();
    if matches!(next, '/' | '\\') {
        return true;
    }
    let prev = input[..idx].chars().next_back().unwrap();
    !prev.is_alphanumeric() && prev != '_' && prev != '-' && prev != '.'
}

/// Returns true if the byte at `end` terminates a matched path root without splitting a longer segment name.
fn is_path_end_boundary(input: &str, end: usize) -> bool {
    if end >= input.len() {
        return true;
    }
    let next = input[end..].chars().next().unwrap();
    next.is_whitespace()
        || matches!(
            next,
            '/' | '\\' | '"' | '\'' | ',' | ';' | ')' | ']' | '}' | '>' | ':' | '?' | '#'
        )
}

impl Drop for BundleRedactor {
    /// Zeroizes transient secrets held for log and payload scrubbing before deallocation.
    fn drop(&mut self) {
        use zeroize::Zeroize;
        for secret in &mut self.known_secrets {
            secret.zeroize();
        }
    }
}
