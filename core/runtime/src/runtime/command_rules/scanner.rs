//! Low-level lexical scanners for redirection operators/operands and embedded
//! command substitutions (`$(...)` and backticks) used by the command rule parser.

/// Returns whether `chars[idx..]` combined with unquoted `current_token` forms an exact bare
/// `2>&1` or `1>&2` stream merge after a command token (never matching file redirections).
pub(super) fn match_bare_fd_merge(
    chars: &[char],
    idx: usize,
    current_token: &str,
    current_token_quoted: bool,
    has_command_token: bool,
) -> bool {
    if current_token_quoted || !has_command_token {
        return false;
    }
    let expected_target = match current_token {
        "2" => '1',
        "1" => '2',
        _ => return false,
    };
    if chars.get(idx) != Some(&'>')
        || chars.get(idx + 1) != Some(&'&')
        || chars.get(idx + 2) != Some(&expected_target)
    {
        return false;
    }
    chars
        .get(idx + 3)
        .is_none_or(|c| c.is_whitespace() || matches!(c, ';' | '|' | '&'))
}

/// Consumes a balanced Git ref modifier `{...}` (preceded by `@` or `^`, non-token-0, with no
/// `,` or `..` brace expansion and only safe ref characters) into `current_token`.
pub(super) fn consume_safe_git_brace_modifier(
    chars: &[char],
    start: usize,
    current_token: &mut String,
) -> Option<usize> {
    if chars.get(start) != Some(&'{') {
        return None;
    }
    let mut idx = start + 1;
    let mut prev_dot = false;
    while idx < chars.len() {
        let ch = chars[idx];
        if ch == '}' {
            if matches!(chars.get(idx + 1), Some('>' | '<')) {
                return None;
            }
            for &c in &chars[start..=idx] {
                current_token.push(c);
            }
            return Some(idx + 1);
        }
        if ch == '.' && prev_dot {
            return None;
        }
        if !(ch.is_ascii_alphanumeric() || matches!(ch, '_' | '-' | '.' | '/' | ':' | '+' | '@')) {
            return None;
        }
        prev_dot = ch == '.';
        idx += 1;
    }
    None
}

/// Returns the character length of a POSIX/bash redirection operator starting at `idx`
/// (`>`, `>>`, `>|`, `>&`, `<`, `<<`, `<<-`, `<<<`, `<>`, `<&`, `&>`, `&>>`).
pub(super) fn redirection_operator_len(chars: &[char], idx: usize) -> usize {
    let cur = chars.get(idx).copied();
    let next = chars.get(idx + 1).copied();
    let third = chars.get(idx + 2).copied();
    match (cur, next, third) {
        (Some('<'), Some('<'), Some('<' | '-')) | (Some('&'), Some('>'), Some('>')) => 3,
        (Some('>'), Some('>' | '|' | '&'), _)
        | (Some('<'), Some('<' | '>' | '&'), _)
        | (Some('&'), Some('>'), _) => 2,
        (Some('>' | '<'), _, _) => 1,
        _ => 0,
    }
}

/// Returns the character length of an unquoted Bash/Zsh `{ident}` automatic-FD prefix when
/// immediately followed by a redirection operator (`>` or `<`), or `0` otherwise.
pub(super) fn brace_redirection_fd_len(chars: &[char], idx: usize) -> usize {
    if chars.get(idx) != Some(&'{') {
        return 0;
    }
    let Some(&first) = chars.get(idx + 1) else {
        return 0;
    };
    if !(first.is_ascii_alphabetic() || first == '_') {
        return 0;
    }
    let mut pos = idx + 2;
    while pos < chars.len() && (chars[pos].is_ascii_alphanumeric() || chars[pos] == '_') {
        pos += 1;
    }
    if chars.get(pos) == Some(&'}') && matches!(chars.get(pos + 1), Some('>' | '<')) {
        pos + 1 - idx
    } else {
        0
    }
}

/// Consumes one redirection target operand starting at `start`, extracting any embedded
/// command substitutions into `embedded_substitutions` without adding positional tokens.
pub(super) fn consume_redirection_operand(
    chars: &[char],
    start: usize,
    windows_literal_backslashes: bool,
    powershell_backtick_escape: bool,
    single_quote_literal: bool,
    embedded_substitutions: &mut Vec<String>,
) -> usize {
    let mut idx = start;
    while idx < chars.len() && matches!(chars[idx], ' ' | '\t') {
        idx += 1;
    }
    let operand_start = idx;
    while idx < chars.len() {
        let ch = chars[idx];
        if ch.is_whitespace() || matches!(ch, ';' | '|' | '&' | '(' | ')' | '<' | '>') {
            break;
        }
        if ch == '#' && idx == operand_start {
            break;
        }
        match ch {
            '\'' if !single_quote_literal => idx = consume_single_quoted(chars, idx + 1),
            '"' => {
                idx = consume_double_quoted(
                    chars,
                    idx + 1,
                    windows_literal_backslashes,
                    powershell_backtick_escape,
                    embedded_substitutions,
                );
            }
            '$' if chars.get(idx + 1) == Some(&'\'') => idx = consume_ansi_c_quoted(chars, idx + 2),
            '$' if chars.get(idx + 1) == Some(&'(') => {
                let (body, next_idx) = consume_dollar_substitution(chars, idx + 2);
                if !body.is_empty() {
                    embedded_substitutions.push(body);
                }
                idx = next_idx;
            }
            '`' if !windows_literal_backslashes => {
                let (body, next_idx) = consume_backtick_substitution(chars, idx + 1);
                if !body.is_empty() {
                    embedded_substitutions.push(body);
                }
                idx = next_idx;
            }
            '`' if powershell_backtick_escape => {
                idx += if idx + 1 < chars.len() { 2 } else { 1 };
            }
            '\\' => {
                if !windows_literal_backslashes
                    && idx + 1 < chars.len()
                    && !matches!(chars[idx + 1], '\n' | '\r')
                {
                    idx += 2;
                } else {
                    idx += 1;
                }
            }
            _ => idx += 1,
        }
    }
    idx
}

/// Consumes characters inside a single-quoted redirection operand until the closing `'`.
fn consume_single_quoted(chars: &[char], mut idx: usize) -> usize {
    while idx < chars.len() {
        if chars[idx] == '\'' {
            return idx + 1;
        }
        idx += 1;
    }
    idx
}

/// Consumes characters inside an ANSI-C `$'...'` redirection operand until the closing `'`.
fn consume_ansi_c_quoted(chars: &[char], mut idx: usize) -> usize {
    while idx < chars.len() {
        if chars[idx] == '\\' {
            idx += if idx + 1 < chars.len() { 2 } else { 1 };
            continue;
        }
        if chars[idx] == '\'' {
            return idx + 1;
        }
        idx += 1;
    }
    idx
}

/// Consumes a double-quoted redirection operand while extracting embedded command substitutions.
fn consume_double_quoted(
    chars: &[char],
    mut idx: usize,
    windows_literal_backslashes: bool,
    powershell_backtick_escape: bool,
    embedded_substitutions: &mut Vec<String>,
) -> usize {
    while idx < chars.len() {
        let ch = chars[idx];
        if ch == '"' {
            return idx + 1;
        }
        if ch == '\\' {
            idx += if !windows_literal_backslashes && idx + 1 < chars.len() {
                2
            } else {
                1
            };
            continue;
        }
        if ch == '$' && chars.get(idx + 1) == Some(&'(') {
            let (body, next_idx) = consume_dollar_substitution(chars, idx + 2);
            if !body.is_empty() {
                embedded_substitutions.push(body);
            }
            idx = next_idx;
            continue;
        }
        if ch == '`' {
            if powershell_backtick_escape {
                idx += if idx + 1 < chars.len() { 2 } else { 1 };
                continue;
            }
            if windows_literal_backslashes {
                idx += 1;
                continue;
            }
            let (body, next_idx) = consume_backtick_substitution(chars, idx + 1);
            if !body.is_empty() {
                embedded_substitutions.push(body);
            }
            idx = next_idx;
            continue;
        }
        idx += 1;
    }
    idx
}

/// Tracks unquoted POSIX `case ... in ... esac` state so pattern `)` tokens do not close `$(...)`.
#[derive(Default)]
struct CaseArmState {
    depth: usize,
    expecting_in: bool,
    in_pattern: bool,
    word: String,
}

impl CaseArmState {
    /// Commits the current identifier word into POSIX `case`/`in`/`esac` nesting state.
    fn flush_word(&mut self) {
        if self.word.is_empty() {
            return;
        }
        match self.word.as_str() {
            "case" => {
                self.depth += 1;
                self.expecting_in = true;
            }
            "in" if self.expecting_in => {
                self.expecting_in = false;
                self.in_pattern = true;
            }
            "esac" if self.depth > 0 => {
                self.depth -= 1;
                self.expecting_in = false;
                self.in_pattern = false;
            }
            _ => {}
        }
        self.word.clear();
    }
}

/// Scans a balanced `$(...)` body starting immediately after `$(`, respecting quotes, escapes,
/// and unparenthesized POSIX `case` arm terminators.
pub(super) fn consume_dollar_substitution(chars: &[char], start: usize) -> (String, usize) {
    let mut idx = start;
    let mut depth = 1usize;
    let mut quote: Option<char> = None;
    let mut ansi_c = false;
    let mut case_state = CaseArmState::default();
    let mut body = String::new();
    while idx < chars.len() {
        let ch = chars[idx];
        if let Some(q) = quote {
            body.push(ch);
            if ch == '\\' && (q == '"' || ansi_c) {
                if let Some(&next) = chars.get(idx + 1) {
                    body.push(next);
                    idx += 2;
                    continue;
                }
            } else if ch == q {
                quote = None;
                ansi_c = false;
            }
            idx += 1;
            continue;
        }
        if ch.is_ascii_alphanumeric() || ch == '_' {
            case_state.word.push(ch);
            body.push(ch);
            idx += 1;
            continue;
        }
        case_state.flush_word();
        if ch == '\\' {
            body.push(ch);
            if let Some(&next) = chars.get(idx + 1) {
                body.push(next);
                idx += 2;
            } else {
                idx += 1;
            }
            continue;
        }
        if ch == '$' && chars.get(idx + 1) == Some(&'\'') {
            body.push('$');
            body.push('\'');
            quote = Some('\'');
            ansi_c = true;
            idx += 2;
            continue;
        }
        if ch == '\'' || ch == '"' {
            quote = Some(ch);
            body.push(ch);
            idx += 1;
            continue;
        }
        if ch == '#'
            && (body.is_empty()
                || body.ends_with(|c: char| {
                    c.is_whitespace() || matches!(c, ';' | '&' | '|' | '(' | '\n')
                }))
        {
            while idx < chars.len() && chars[idx] != '\n' {
                body.push(chars[idx]);
                idx += 1;
            }
            continue;
        }
        if case_state.depth > 0 && ch == ';' {
            let next = chars.get(idx + 1).copied();
            if next == Some(';') || next == Some('&') {
                case_state.in_pattern = true;
            }
        }
        if ch == '(' {
            // Optional POSIX `case` pattern opener `(pat)` pairs with the arm terminator `)`.
            if !(case_state.depth > 0 && case_state.in_pattern) {
                depth += 1;
            }
            body.push(ch);
            idx += 1;
            continue;
        }
        if ch == ')' {
            if case_state.depth > 0 && case_state.in_pattern {
                case_state.in_pattern = false;
                body.push(ch);
                idx += 1;
                continue;
            }
            depth -= 1;
            if depth == 0 {
                return (body, idx + 1);
            }
            body.push(ch);
            idx += 1;
            continue;
        }
        body.push(ch);
        idx += 1;
    }
    // Fail-closed on unbalanced `$(...)`: emit captured body for deny checks but resume outer
    // scanning right after `$(` so a stray paren or comment can never swallow commands past `"`.
    (body, start)
}

/// Scans a backtick substitution body starting immediately after `` ` ``, unescaping `` \` ``, `\\`, `\$`, and `\"`.
pub(super) fn consume_backtick_substitution(chars: &[char], start: usize) -> (String, usize) {
    let mut idx = start;
    let mut body = String::new();
    while idx < chars.len() {
        let ch = chars[idx];
        if ch == '\\' {
            if let Some(&next) = chars.get(idx + 1) {
                if matches!(next, '`' | '\\' | '$' | '"') {
                    body.push(next);
                } else {
                    body.push('\\');
                    body.push(next);
                }
                idx += 2;
                continue;
            }
            idx += 1;
            continue;
        }
        if ch == '`' {
            return (body, idx + 1);
        }
        body.push(ch);
        idx += 1;
    }
    (body, idx)
}
