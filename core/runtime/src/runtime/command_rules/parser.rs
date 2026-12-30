//! Strict POSIX-style shell command tokenizer, segment splitter, and pattern matcher
//! for per-workspace command allow/deny rule evaluation.

use std::path::Path;

/// Maximum recursive unwrapping depth for shell wrappers (`sh -c`, `bash -c`, etc.).
const MAX_SHELL_UNWRAP_DEPTH: usize = 4;

/// Parsed representation of a shell command string split into executable segments.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct ParsedShellCommand {
    /// Segments evaluated for allow matching (shell wrappers unwrapped into their inner segments).
    pub allow_segments: Vec<Vec<String>>,
    /// All raw and unwrapped segments evaluated for deny matching (fail-closed).
    pub deny_segments: Vec<Vec<String>>,
    /// True when redirections, subshells, substitutions, backgrounding, or unclosed quotes appear.
    pub has_unsafe_syntax: bool,
}

/// Parses a raw shell command string into segments and flags unsafe shell constructs.
pub(crate) fn parse_shell_command(command: &str) -> ParsedShellCommand {
    parse_shell_command_depth(command, 0)
}

/// Parses a shell command with bounded recursion for `sh -c` / `bash -c` wrappers.
fn parse_shell_command_depth(command: &str, depth: usize) -> ParsedShellCommand {
    let (raw_segments, mut has_unsafe_syntax) = tokenize_and_split(command);
    let mut allow_segments = Vec::with_capacity(raw_segments.len());
    let mut deny_segments = Vec::with_capacity(raw_segments.len());

    for segment in raw_segments {
        deny_segments.push(segment.clone());
        if let Some(inner) = extract_shell_wrapper_script(&segment) {
            if depth >= MAX_SHELL_UNWRAP_DEPTH {
                has_unsafe_syntax = true;
                allow_segments.push(segment);
                continue;
            }
            let nested = parse_shell_command_depth(&inner, depth + 1);
            if nested.has_unsafe_syntax || nested.allow_segments.is_empty() {
                has_unsafe_syntax = true;
            }
            allow_segments.extend(nested.allow_segments);
            deny_segments.extend(nested.deny_segments);
        } else {
            if is_unsafe_builtin(&segment) {
                has_unsafe_syntax = true;
            }
            allow_segments.push(segment);
        }
    }

    ParsedShellCommand {
        allow_segments,
        deny_segments,
        has_unsafe_syntax,
    }
}

/// Tracks quote state while scanning shell input character by character.
#[derive(Clone, Copy, PartialEq, Eq)]
enum QuoteState {
    None,
    Single,
    Double,
}

/// Tokenizes a shell command into segments split on `&&`, `||`, `;`, `|`, `&`, and newlines,
/// while flagging redirections, subshells, substitutions, backgrounding, and unclosed quotes.
fn tokenize_and_split(input: &str) -> (Vec<Vec<String>>, bool) {
    let chars: Vec<char> = input.chars().collect();
    let mut segments: Vec<Vec<String>> = Vec::new();
    let mut current_segment: Vec<String> = Vec::new();
    let mut current_token = String::new();
    let mut quote = QuoteState::None;
    let mut has_unsafe = false;
    let mut i = 0;

    while i < chars.len() {
        let ch = chars[i];
        match quote {
            QuoteState::Single => {
                if ch == '\'' {
                    quote = QuoteState::None;
                } else {
                    current_token.push(ch);
                }
                i += 1;
            }
            QuoteState::Double => {
                if ch == '"' {
                    quote = QuoteState::None;
                    i += 1;
                } else if ch == '\\' {
                    if i + 1 < chars.len() {
                        current_token.push(chars[i + 1]);
                        i += 2;
                    } else {
                        has_unsafe = true;
                        i += 1;
                    }
                } else if ch == '`' || (ch == '$' && chars.get(i + 1) == Some(&'(')) {
                    has_unsafe = true;
                    current_token.push(ch);
                    i += 1;
                } else {
                    current_token.push(ch);
                    i += 1;
                }
            }
            QuoteState::None => {
                if ch == '\'' {
                    quote = QuoteState::Single;
                    i += 1;
                } else if ch == '"' {
                    quote = QuoteState::Double;
                    i += 1;
                } else if ch == '\\' {
                    if i + 1 < chars.len() {
                        current_token.push(chars[i + 1]);
                        i += 2;
                    } else {
                        has_unsafe = true;
                        i += 1;
                    }
                } else if ch == '\n' || ch == '\r' || ch == ';' {
                    flush_segment(&mut segments, &mut current_segment, &mut current_token);
                    i += 1;
                } else if ch == '|' {
                    flush_segment(&mut segments, &mut current_segment, &mut current_token);
                    i += if chars.get(i + 1) == Some(&'|') { 2 } else { 1 };
                } else if ch == '&' {
                    let next = chars.get(i + 1).copied();
                    if next == Some('&') {
                        flush_segment(&mut segments, &mut current_segment, &mut current_token);
                        i += 2;
                    } else if next == Some('>') {
                        has_unsafe = true;
                        flush_token(&mut current_segment, &mut current_token);
                        i += 2;
                    } else {
                        has_unsafe = true;
                        flush_segment(&mut segments, &mut current_segment, &mut current_token);
                        i += 1;
                    }
                } else if matches!(ch, '>' | '<' | '(' | ')' | '`') {
                    has_unsafe = true;
                    flush_token(&mut current_segment, &mut current_token);
                    i += 1;
                } else if ch == '$' && chars.get(i + 1) == Some(&'(') {
                    has_unsafe = true;
                    current_token.push(ch);
                    i += 1;
                } else if ch.is_whitespace() {
                    flush_token(&mut current_segment, &mut current_token);
                    i += 1;
                } else {
                    current_token.push(ch);
                    i += 1;
                }
            }
        }
    }

    if quote != QuoteState::None {
        has_unsafe = true;
    }
    flush_segment(&mut segments, &mut current_segment, &mut current_token);
    (segments, has_unsafe)
}

/// Pushes a non-empty token into the active segment.
fn flush_token(segment: &mut Vec<String>, token: &mut String) {
    if !token.is_empty() {
        segment.push(std::mem::take(token));
    }
}

/// Finalizes the active token and pushes a non-empty segment into `segments`.
fn flush_segment(segments: &mut Vec<Vec<String>>, segment: &mut Vec<String>, token: &mut String) {
    flush_token(segment, token);
    if !segment.is_empty() {
        segments.push(std::mem::take(segment));
    }
}

/// Extracts the inner command string when a segment invokes a shell wrapper like `sh -c "..."`.
fn extract_shell_wrapper_script(segment: &[String]) -> Option<String> {
    let tokens = strip_leading_env_assignments(segment);
    let exe = executable_basename(tokens.first()?)?;
    let is_posix_shell = matches!(
        exe.as_str(),
        "sh" | "bash" | "zsh" | "dash" | "ksh" | "fish"
    );
    if is_posix_shell {
        for idx in 1..tokens.len() {
            let flag = tokens[idx].as_str();
            if flag == "-c"
                || (flag.starts_with('-')
                    && !flag.starts_with("--")
                    && flag.len() > 1
                    && flag[1..].chars().all(|c| c.is_ascii_alphabetic())
                    && flag.ends_with('c'))
            {
                return tokens.get(idx + 1).cloned();
            }
        }
        return None;
    }
    if exe == "cmd" || exe == "cmd.exe" {
        for idx in 1..tokens.len() {
            if tokens[idx].eq_ignore_ascii_case("/c") {
                return Some(tokens[idx + 1..].join(" "));
            }
        }
    }
    None
}

/// Flags shell meta-builtins (`eval`, `source`, `.`) that execute dynamic strings or scripts.
fn is_unsafe_builtin(segment: &[String]) -> bool {
    let Some(first) = segment.first() else {
        return false;
    };
    matches!(first.as_str(), "eval" | "source" | ".")
}

/// Strips leading `KEY=VALUE` environment variable assignments for fail-closed deny matching.
fn strip_leading_env_assignments(segment: &[String]) -> &[String] {
    let mut start = 0;
    while start < segment.len() && is_env_assignment(&segment[start]) {
        start += 1;
    }
    if start < segment.len() {
        &segment[start..]
    } else {
        segment
    }
}

/// Returns whether a token has the form `VALID_IDENT=...`.
fn is_env_assignment(token: &str) -> bool {
    let Some((key, _)) = token.split_once('=') else {
        return false;
    };
    let mut chars = key.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    (first.is_ascii_alphabetic() || first == '_')
        && chars.all(|ch| ch.is_ascii_alphanumeric() || ch == '_')
}

/// Extracts the lowercased file name from a command executable token.
fn executable_basename(token: &str) -> Option<String> {
    Path::new(token)
        .file_name()
        .and_then(|name| name.to_str())
        .map(str::to_ascii_lowercase)
}

/// Checks whether a parsed command segment matches a rule `pattern` as a token prefix.
/// When `for_deny` is true, leading env assignments are stripped and executable basenames match.
pub(crate) fn segment_matches_pattern(segment: &[String], pattern: &str, for_deny: bool) -> bool {
    let (pattern_segments, _) = tokenize_and_split(pattern.trim());
    let Some(mut pat_tokens) = pattern_segments.into_iter().next() else {
        return false;
    };
    if pat_tokens.last().is_some_and(|tok| tok == "*") {
        pat_tokens.pop();
    }
    if pat_tokens.is_empty() {
        return false;
    }
    let effective_segment = if for_deny {
        strip_leading_env_assignments(segment)
    } else {
        segment
    };
    if effective_segment.len() < pat_tokens.len() {
        return false;
    }
    for (idx, pat_tok) in pat_tokens.iter().enumerate() {
        let seg_tok = &effective_segment[idx];
        if !token_matches(seg_tok, pat_tok, idx == 0 && for_deny) {
            return false;
        }
    }
    true
}

/// Matches a single command token against a pattern token (exact or trailing `*` prefix wildcard).
fn token_matches(segment_token: &str, pattern_token: &str, allow_basename: bool) -> bool {
    if let Some(prefix) = pattern_token.strip_suffix('*') {
        if segment_token.starts_with(prefix) {
            return true;
        }
        if allow_basename && let Some(base) = executable_basename(segment_token) {
            return base.starts_with(&prefix.to_ascii_lowercase());
        }
        return false;
    }
    if segment_token == pattern_token {
        return true;
    }
    if allow_basename
        && let (Some(seg_base), Some(pat_base)) = (
            executable_basename(segment_token),
            executable_basename(pattern_token),
        )
    {
        return seg_base == pat_base;
    }
    false
}
