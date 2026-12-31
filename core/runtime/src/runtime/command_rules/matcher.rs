//! Pattern matching, shared Windows-path quote-stepping helpers, and rule tokenization
//! without POSIX `#` comment stripping.

use super::parser::QuoteState;
use super::wrappers::strip_leading_env_assignments;

struct PatternToken {
    text: String,
    trailing_wildcard: bool,
}

/// Extracts the lowercased file name across both POSIX `/` and Windows `\` separators.
pub(super) fn executable_basename(token: &str) -> Option<String> {
    let trimmed = token.trim_end_matches(['/', '\\']);
    let base = trimmed.rsplit(['/', '\\']).next()?;
    (!base.is_empty()).then(|| base.to_ascii_lowercase())
}

/// Returns whether a Windows drive (`C:\`), UNC (`\\`), or relative (`.\`, `..\`) path starts at `idx`.
pub(super) fn starts_windows_path(chars: &[char], idx: usize) -> bool {
    let is_drive = idx + 2 < chars.len()
        && chars[idx].is_ascii_alphabetic()
        && chars[idx + 1] == ':'
        && chars[idx + 2] == '\\';
    let is_unc = idx + 1 < chars.len() && chars[idx] == '\\' && chars[idx + 1] == '\\';
    let is_dot_rel = idx + 1 < chars.len() && chars[idx] == '.' && chars[idx + 1] == '\\';
    let is_dotdot_rel = idx + 2 < chars.len()
        && chars[idx] == '.'
        && chars[idx + 1] == '.'
        && chars[idx + 2] == '\\';
    is_drive || is_unc || is_dot_rel || is_dotdot_rel
}

/// Returns whether a Windows path begins at `idx` (at token start or right after `=` / `:`).
pub(super) fn enters_windows_path(chars: &[char], idx: usize, current_token: &str) -> bool {
    let at_boundary =
        current_token.is_empty() || current_token.ends_with('=') || current_token.ends_with(':');
    at_boundary && starts_windows_path(chars, idx)
}

/// Outcome of advancing one character inside a double-quoted segment.
pub(super) enum DoubleQuoteStep {
    /// Consumed `consumed` characters and pushed `ch` (if `Some`) to the token.
    Char { ch: Option<char>, consumed: usize },
    /// Closed the enclosing double-quoted section after pushing optional trailing `\`.
    Close {
        trailing_backslash: bool,
        consumed: usize,
    },
    /// Encountered a dynamic expansion (`$` / `` ` ``) or dangling/line-continuation backslash.
    Unsafe { ch: Option<char>, consumed: usize },
}

/// Advances one character inside double quotes using POSIX escape rules while preserving Windows
/// paths and closing trailing `\"` before EOF, whitespace, or shell separator characters.
pub(super) fn step_double_quoted_char(
    chars: &[char],
    idx: usize,
    in_windows_path: bool,
) -> DoubleQuoteStep {
    let ch = chars[idx];
    if ch == '"' {
        return DoubleQuoteStep::Close {
            trailing_backslash: false,
            consumed: 1,
        };
    }
    if ch == '\\' && in_windows_path {
        let next = chars.get(idx + 1).copied();
        let after_next = chars.get(idx + 2).copied();
        if next == Some('"') {
            let ends_token = after_next.is_none_or(|c| {
                c.is_whitespace() || matches!(c, ';' | '|' | '&' | ')' | '>' | '<')
            });
            if ends_token {
                return DoubleQuoteStep::Close {
                    trailing_backslash: true,
                    consumed: 2,
                };
            }
            return DoubleQuoteStep::Char {
                ch: Some('"'),
                consumed: 2,
            };
        }
        return DoubleQuoteStep::Char {
            ch: Some('\\'),
            consumed: 1,
        };
    }
    if ch == '\\' {
        return match chars.get(idx + 1).copied() {
            Some(next @ ('$' | '`' | '"' | '\\')) => DoubleQuoteStep::Char {
                ch: Some(next),
                consumed: 2,
            },
            Some('\n' | '\r') | None => DoubleQuoteStep::Unsafe {
                ch: None,
                consumed: 1,
            },
            // POSIX double quotes leave backslashes literal before any other character (e.g. `"tools\rm.exe"`).
            Some(_) => DoubleQuoteStep::Char {
                ch: Some('\\'),
                consumed: 1,
            },
        };
    }
    if matches!(ch, '`' | '$') {
        return DoubleQuoteStep::Unsafe {
            ch: Some(ch),
            consumed: 1,
        };
    }
    DoubleQuoteStep::Char {
        ch: Some(ch),
        consumed: 1,
    }
}

struct PatternTokenizerState {
    tokens: Vec<PatternToken>,
    current: String,
    quote: QuoteState,
    has_token: bool,
    trailing_wildcard: bool,
    in_windows_path: bool,
    windows_literal_backslashes: bool,
    idx: usize,
}

impl PatternTokenizerState {
    fn new(windows_literal_backslashes: bool) -> Self {
        Self {
            tokens: Vec::new(),
            current: String::new(),
            quote: QuoteState::None,
            has_token: false,
            trailing_wildcard: false,
            in_windows_path: false,
            windows_literal_backslashes,
            idx: 0,
        }
    }

    fn flush(&mut self) {
        if self.has_token {
            self.tokens.push(PatternToken {
                text: std::mem::take(&mut self.current),
                trailing_wildcard: self.trailing_wildcard,
            });
            self.has_token = false;
            self.trailing_wildcard = false;
        }
        self.in_windows_path = false;
    }

    fn step_double_quoted(&mut self, chars: &[char]) -> Option<()> {
        if !self.in_windows_path && enters_windows_path(chars, self.idx, &self.current) {
            self.in_windows_path = true;
        }
        match step_double_quoted_char(chars, self.idx, self.in_windows_path) {
            DoubleQuoteStep::Char { ch, consumed } => {
                if let Some(c) = ch {
                    self.current.push(c);
                    self.trailing_wildcard = false;
                }
                self.idx += consumed;
            }
            DoubleQuoteStep::Close {
                trailing_backslash,
                consumed,
            } => {
                if trailing_backslash {
                    self.current.push('\\');
                    self.trailing_wildcard = false;
                }
                self.quote = QuoteState::None;
                self.in_windows_path = false;
                self.idx += consumed;
            }
            DoubleQuoteStep::Unsafe { ch, consumed } => {
                if consumed == 1 && chars[self.idx] == '\\' && self.idx + 1 >= chars.len() {
                    return None;
                }
                if let Some(c) = ch {
                    self.current.push(c);
                    self.trailing_wildcard = false;
                }
                self.idx += consumed;
            }
        }
        Some(())
    }

    fn step_unquoted(&mut self, chars: &[char], ch: char) -> Option<()> {
        if !self.in_windows_path && enters_windows_path(chars, self.idx, &self.current) {
            self.in_windows_path = true;
        }
        match ch {
            '\'' => {
                self.quote = QuoteState::Single;
                self.has_token = true;
                self.idx += 1;
            }
            '"' => {
                self.quote = QuoteState::Double;
                self.has_token = true;
                self.idx += 1;
            }
            '\\' if self.in_windows_path || self.windows_literal_backslashes => {
                self.has_token = true;
                self.current.push('\\');
                self.trailing_wildcard = false;
                self.idx += 1;
            }
            '\\' => {
                let next = chars.get(self.idx + 1).copied()?;
                let prev_is_path = self.current.chars().last().is_some_and(|prev| {
                    prev.is_ascii_alphanumeric() || matches!(prev, '_' | '.' | '-')
                });
                let next_is_path = next.is_ascii_alphanumeric() || matches!(next, '_' | '.' | '-');
                if prev_is_path && next_is_path {
                    // Treat relative Windows separators (`tools\danger.exe`, `scripts\wipe.py`) literally.
                    self.in_windows_path = true;
                    self.has_token = true;
                    self.current.push('\\');
                    self.trailing_wildcard = false;
                    self.idx += 1;
                } else {
                    self.has_token = true;
                    self.current.push(next);
                    self.trailing_wildcard = false;
                    self.idx += 2;
                }
            }
            _ if ch.is_whitespace() => {
                self.flush();
                self.idx += 1;
            }
            _ => {
                has_token_push(&mut self.has_token, &mut self.current, ch);
                self.trailing_wildcard = ch == '*';
                self.idx += 1;
            }
        }
        Some(())
    }
}

fn has_token_push(has_token: &mut bool, current: &mut String, ch: char) {
    *has_token = true;
    current.push(ch);
}

/// Tokenizes a workspace command-rule pattern while keeping `#` literal, preserving unquoted and
/// double-quoted Windows drive/UNC/relative paths (including trailing `\"`), and tracking quote provenance.
fn tokenize_rule_pattern(
    pattern: &str,
    windows_literal_backslashes: bool,
) -> Option<Vec<PatternToken>> {
    let chars: Vec<char> = pattern.chars().collect();
    let mut state = PatternTokenizerState::new(windows_literal_backslashes);
    while state.idx < chars.len() {
        let ch = chars[state.idx];
        match state.quote {
            QuoteState::Single => {
                if ch == '\'' {
                    state.quote = QuoteState::None;
                } else {
                    state.current.push(ch);
                    state.trailing_wildcard = false;
                }
                state.idx += 1;
            }
            QuoteState::Double => state.step_double_quoted(&chars)?,
            QuoteState::AnsiC => return None,
            QuoteState::None => state.step_unquoted(&chars, ch)?,
        }
    }
    if state.quote != QuoteState::None {
        return None;
    }
    state.flush();
    Some(state.tokens)
}

/// Checks whether `effective_segment` starts with the tokenized rule prefix.
fn segment_matches_tokens(
    effective_segment: &[String],
    mut pat_tokens: Vec<PatternToken>,
    for_deny: bool,
) -> bool {
    if pat_tokens
        .last()
        .is_some_and(|tok| tok.trailing_wildcard && tok.text == "*")
    {
        pat_tokens.pop();
    }
    if pat_tokens.is_empty() || effective_segment.len() < pat_tokens.len() {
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

/// Checks whether a parsed command segment matches a rule `pattern` as a token prefix.
pub(crate) fn segment_matches_pattern(segment: &[String], pattern: &str, for_deny: bool) -> bool {
    let trimmed = pattern.trim();
    if trimmed.is_empty() {
        return false;
    }
    let effective_segment = if for_deny {
        strip_leading_env_assignments(segment)
    } else {
        segment
    };
    let primary_matched = tokenize_rule_pattern(trimmed, false)
        .is_some_and(|tokens| segment_matches_tokens(effective_segment, tokens, for_deny));
    if primary_matched {
        return true;
    }
    if for_deny && trimmed.contains('\\') {
        return tokenize_rule_pattern(trimmed, true)
            .is_some_and(|tokens| segment_matches_tokens(effective_segment, tokens, true));
    }
    false
}

/// Matches a single command token against a pattern token (exact or unquoted trailing `*` wildcard).
fn token_matches(segment_token: &str, pattern_token: &PatternToken, allow_basename: bool) -> bool {
    if pattern_token.trailing_wildcard
        && let Some(prefix) = pattern_token.text.strip_suffix('*')
    {
        if segment_token.starts_with(prefix) {
            return true;
        }
        if allow_basename {
            if prefix.contains('/') || prefix.contains('\\') {
                let norm_seg = segment_token.replace('\\', "/").to_ascii_lowercase();
                let norm_prefix = prefix.replace('\\', "/").to_ascii_lowercase();
                return norm_seg.starts_with(&norm_prefix);
            }
            if let Some(base) = executable_basename(segment_token) {
                return base.starts_with(&prefix.to_ascii_lowercase());
            }
        }
        return false;
    }
    if segment_token == pattern_token.text {
        return true;
    }
    if allow_basename
        && let (Some(seg_base), Some(pat_base)) = (
            executable_basename(segment_token),
            executable_basename(&pattern_token.text),
        )
    {
        return seg_base == pat_base;
    }
    false
}
