//! Three-layer redaction pipeline for offline diagnostic bundles:
//! 1. Secret scrubbing (known transient store secrets + Bearer/JWT/API keys/URL credentials/sensitive keys).
//! 2. Path normalization (registered workspace roots -> `<workspace-N>`, OS home dir -> `~`).
//! 3. Structured JSON redaction honoring the explicit LLM token-count allowlist.

use std::path::{Path, PathBuf};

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

/// One path-replacement rule supporting forward-slash, backslash, and JSON-escaped backslash variants.
#[derive(Clone, Debug)]
struct PathRule {
    variants: Vec<String>,
    placeholder: String,
    case_insensitive: bool,
}

/// Stateless redactor configured with transient secret values, workspace roots, OS home directory, and username segments.
pub struct BundleRedactor {
    known_secrets: Vec<String>,
    workspace_rules: Vec<PathRule>,
    home_rule: Option<PathRule>,
    username_segment_rules: Vec<PathRule>,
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

        let workspace_rules = indexed_roots
            .into_iter()
            .map(|(ordinal, root)| build_path_rule(&root, format!("<workspace-{ordinal}>")))
            .collect();

        let normalized_home = home_dir
            .map(normalize_root_string)
            .filter(|root| !root.is_empty());
        let username_segment_rules = normalized_home
            .as_deref()
            .and_then(extract_non_generic_username)
            .map(|username| build_username_segment_rules(&username))
            .unwrap_or_default();
        let home_rule = normalized_home.map(|root| build_path_rule(&root, "~".to_string()));

        Self {
            known_secrets,
            workspace_rules,
            home_rule,
            username_segment_rules,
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
        for rule in &self.workspace_rules {
            let (next, hits) = apply_path_rule(&current, rule);
            if hits > 0 {
                counters.workspace_path_replacements =
                    counters.workspace_path_replacements.saturating_add(hits);
                current = next;
            }
        }
        if let Some(home_rule) = &self.home_rule {
            let (next, hits) = apply_path_rule(&current, home_rule);
            if hits > 0 {
                counters.home_path_replacements =
                    counters.home_path_replacements.saturating_add(hits);
                current = next;
            }
        }
        for rule in &self.username_segment_rules {
            let (next, hits) = apply_path_rule(&current, rule);
            if hits > 0 {
                counters.home_path_replacements =
                    counters.home_path_replacements.saturating_add(hits);
                current = next;
            }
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

/// Builds slash, backslash, and JSON-escaped backslash variants for a normalized path root.
fn build_path_rule(normalized_root: &str, placeholder: String) -> PathRule {
    let forward = normalized_root.replace('\\', "/");
    let backward = normalized_root.replace('/', "\\");
    let escaped_backward = backward.replace('\\', "\\\\");
    let is_windows_drive = looks_like_windows_drive_path(&forward);

    let mut variants = Vec::new();
    for candidate in [escaped_backward, backward, forward] {
        if !candidate.is_empty() && !variants.contains(&candidate) {
            variants.push(candidate);
        }
    }
    // Try longer representations (such as JSON-escaped `\\`) before shorter ones.
    variants.sort_by_key(|variant| std::cmp::Reverse(variant.len()));

    PathRule {
        variants,
        placeholder,
        case_insensitive: cfg!(windows) || is_windows_drive,
    }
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

/// Builds separator-bounded path-segment rules replacing non-home `/<user>` and `\<user>` segments with `~`.
fn build_username_segment_rules(username: &str) -> Vec<PathRule> {
    let case_insensitive = cfg!(windows);
    vec![
        PathRule {
            variants: vec![format!("\\\\{username}")],
            placeholder: "\\\\~".to_string(),
            case_insensitive: true,
        },
        PathRule {
            variants: vec![format!("\\{username}")],
            placeholder: "\\~".to_string(),
            case_insensitive: true,
        },
        PathRule {
            variants: vec![format!("/{username}")],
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

/// Replaces every boundary-aligned occurrence of `rule` in `input` and returns `(output, replacement_count)`.
fn apply_path_rule(input: &str, rule: &PathRule) -> (String, u64) {
    let mut current: Option<String> = None;
    let mut total_hits: u64 = 0;

    for variant in &rule.variants {
        let source = current.as_deref().unwrap_or(input);
        if let Some((next, hits)) =
            replace_path_prefix(source, variant, &rule.placeholder, rule.case_insensitive)
        {
            total_hits = total_hits.saturating_add(hits);
            current = Some(next);
        }
    }
    (current.unwrap_or_else(|| input.to_string()), total_hits)
}

/// Replaces all boundary-aligned occurrences of `needle` with `replacement` in `input`.
/// Returns `None` without allocating when `needle` does not match anywhere in `input`.
fn replace_path_prefix(
    input: &str,
    needle: &str,
    replacement: &str,
    case_insensitive: bool,
) -> Option<(String, u64)> {
    let needle_bytes = needle.as_bytes();
    let input_bytes = input.as_bytes();
    if needle_bytes.is_empty() || input_bytes.len() < needle_bytes.len() {
        return None;
    }
    if !case_insensitive && !input.contains(needle) {
        return None;
    }

    let first_byte = needle_bytes[0];
    let first_lower = first_byte.to_ascii_lowercase();
    let first_upper = first_byte.to_ascii_uppercase();
    let limit = input_bytes.len() - needle_bytes.len();

    let mut out: Option<String> = None;
    let mut last_copied = 0;
    let mut hits: u64 = 0;
    let mut idx = 0;

    while idx <= limit {
        let b = input_bytes[idx];
        let first_matches = if case_insensitive {
            b == first_lower || b == first_upper
        } else {
            b == first_byte
        };
        if first_matches
            && input.is_char_boundary(idx)
            && input.is_char_boundary(idx + needle_bytes.len())
            && is_path_start_boundary(input, idx)
        {
            let candidate = &input[idx..idx + needle_bytes.len()];
            let matched = if case_insensitive {
                candidate.eq_ignore_ascii_case(needle)
            } else {
                candidate == needle
            };
            if matched && is_path_end_boundary(input, idx + needle_bytes.len()) {
                let buf = out.get_or_insert_with(|| String::with_capacity(input.len()));
                buf.push_str(&input[last_copied..idx]);
                buf.push_str(replacement);
                hits = hits.saturating_add(1);
                idx += needle_bytes.len();
                last_copied = idx;
                continue;
            }
        }
        idx += 1;
    }

    out.map(|mut buf| {
        buf.push_str(&input[last_copied..]);
        (buf, hits)
    })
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
