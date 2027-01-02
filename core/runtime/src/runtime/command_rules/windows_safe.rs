//! Tight, auditable metacharacter rejector and safe connector splitter for top-level clean
//! Windows `cmd /c` and PowerShell `-Command` Allow unwrapping, plus backslash-preserving
//! outer shell detection for cross-platform Deny view scoping.

use super::matcher::executable_basename;
use super::scanner::match_bare_fd_merge;
use super::wrappers::{ExplicitShellKind, is_env_assignment, strip_leading_env_assignments};

/// Classifies an executable token into an explicit POSIX, `cmd`, or PowerShell host.
fn classify_shell_executable(token: &str) -> ExplicitShellKind {
    let Some(exe) = executable_basename(token) else {
        return ExplicitShellKind::None;
    };
    let stem = exe.strip_suffix(".exe").unwrap_or(&exe);
    match stem {
        "cmd" => ExplicitShellKind::WindowsCmd,
        "powershell" | "pwsh" => ExplicitShellKind::WindowsPowerShell,
        "sh" | "bash" | "zsh" | "dash" | "ksh" | "fish" => ExplicitShellKind::Posix,
        _ => ExplicitShellKind::None,
    }
}

/// Detects an explicit outer shell executable from pre-tokenized argv after leading env vars.
pub(super) fn detect_explicit_outer_shell_for_argv(tokens: &[String]) -> ExplicitShellKind {
    strip_leading_env_assignments(tokens)
        .first()
        .map(|tok| classify_shell_executable(tok))
        .unwrap_or(ExplicitShellKind::None)
}

/// Peeks the first non-env command token from a raw command string while preserving backslashes.
pub(super) fn detect_explicit_outer_shell_for_shell(raw: &str) -> ExplicitShellKind {
    let chars: Vec<char> = raw.chars().collect();
    let mut idx = 0;
    while idx < chars.len() {
        while idx < chars.len() && chars[idx].is_whitespace() {
            idx += 1;
        }
        if idx >= chars.len() {
            return ExplicitShellKind::None;
        }
        let mut tok = String::new();
        let mut quote: Option<char> = None;
        while idx < chars.len() {
            let ch = chars[idx];
            if let Some(q) = quote {
                if ch == q {
                    quote = None;
                } else {
                    tok.push(ch);
                }
                idx += 1;
                continue;
            }
            if ch.is_whitespace() || matches!(ch, ';' | '|' | '&' | '<' | '>' | '(' | ')') {
                break;
            }
            if ch == '"' || ch == '\'' {
                quote = Some(ch);
                idx += 1;
                continue;
            }
            tok.push(ch);
            idx += 1;
        }
        if tok.is_empty() {
            return ExplicitShellKind::None;
        }
        if is_env_assignment(&tok) {
            continue;
        }
        return classify_shell_executable(&tok);
    }
    ExplicitShellKind::None
}

/// Returns whether a `cmd.exe` command token invokes a dangerous built-in or nested shell.
fn is_dangerous_cmd_builtin(token: &str) -> bool {
    if token.is_empty()
        || token.starts_with(['@', ':', '('])
        || token.contains('=')
        || is_env_assignment(token)
    {
        return true;
    }
    let Some(base) = executable_basename(token) else {
        return true;
    };
    let stem = strip_windows_script_ext(&base);
    matches!(
        stem,
        "call"
            | "start"
            | "cmd"
            | "for"
            | "if"
            | "set"
            | "setlocal"
            | "endlocal"
            | "powershell"
            | "pwsh"
            | "goto"
            | "exit"
            | "doskey"
            | "assoc"
            | "ftype"
            | "runas"
            | "wmic"
            | "mshta"
            | "cscript"
            | "wscript"
            | "sh"
            | "bash"
            | "zsh"
            | "dash"
            | "ksh"
            | "fish"
            | "wsl"
            | "env"
            | "eval"
            | "source"
            | "."
    )
}

/// Returns whether a PowerShell command token invokes a dangerous cmdlet, alias, or nested shell.
fn is_dangerous_powershell_builtin(token: &str) -> bool {
    if token.is_empty()
        || matches!(token, "." | "&" | "%" | "?")
        || token.starts_with('[')
        || token.contains("::")
    {
        return true;
    }
    let Some(base) = executable_basename(token) else {
        return true;
    };
    let stem = strip_windows_script_ext(&base);
    matches!(
        stem,
        "iex"
            | "invoke-expression"
            | "icm"
            | "invoke-command"
            | "saps"
            | "start"
            | "start-process"
            | "sal"
            | "set-alias"
            | "nal"
            | "new-alias"
            | "ii"
            | "invoke-item"
            | "sb"
            | "start-job"
            | "sajb"
            | "start-threadjob"
            | "ipmo"
            | "import-module"
            | "add-type"
            | "new-object"
            | "cmd"
            | "powershell"
            | "pwsh"
            | "sh"
            | "bash"
            | "zsh"
            | "dash"
            | "ksh"
            | "fish"
            | "wsl"
            | "eval"
            | "source"
            | "env"
            | "call"
            | "for"
            | "foreach"
            | "foreach-object"
            | "if"
            | "while"
            | "do"
            | "switch"
            | "function"
            | "filter"
            | "workflow"
            | "class"
            | "."
    )
}

/// Strips Windows executable and script extensions from a lowercased basename.
fn strip_windows_script_ext(base: &str) -> &str {
    for ext in [".exe", ".cmd", ".bat", ".com", ".ps1"] {
        if let Some(stem) = base.strip_suffix(ext)
            && !stem.is_empty()
        {
            return stem;
        }
    }
    base
}

/// Shared mutable accumulator for strict Windows safe script tokenizing and segment splitting.
#[derive(Default)]
struct SafeSplitter {
    segments: Vec<Vec<String>>,
    current_segment: Vec<String>,
    current_token: String,
    current_token_quoted: bool,
}

impl SafeSplitter {
    fn flush_token(&mut self) {
        if !self.current_token.is_empty() {
            self.current_segment
                .push(std::mem::take(&mut self.current_token));
        }
        self.current_token_quoted = false;
    }

    fn flush_segment(&mut self) -> Option<()> {
        self.flush_token();
        if self.current_segment.is_empty() {
            return None;
        }
        self.segments
            .push(std::mem::take(&mut self.current_segment));
        Some(())
    }

    fn consume_double_connector(&mut self, chars: &[char], idx: usize, ch: char) -> Option<usize> {
        if chars.get(idx + 1) != Some(&ch) || chars.get(idx + 2) == Some(&ch) {
            return None;
        }
        self.flush_segment()?;
        Some(idx + 2)
    }

    fn try_consume_fd_merge(&mut self, chars: &[char], idx: usize) -> Option<usize> {
        if !match_bare_fd_merge(
            chars,
            idx,
            &self.current_token,
            self.current_token_quoted,
            !self.current_segment.is_empty(),
        ) {
            return None;
        }
        self.current_token.clear();
        self.current_token_quoted = false;
        Some(idx + 3)
    }
}

/// Splits a safe `cmd /c` script on `&&` / `||` only when zero dangerous metacharacters,
/// variable expansions, redirections (except bare `2>&1`/`1>&2`), newlines, unclosed quotes,
/// or dangerous built-ins are present; returns `None` to fail closed to `Ask`.
pub(super) fn parse_safe_cmd_allow_script(script: &str) -> Option<Vec<Vec<String>>> {
    let trimmed = script.trim();
    if trimmed.is_empty() || (trimmed.starts_with('"') && trimmed.ends_with('"')) {
        return None;
    }
    let chars: Vec<char> = trimmed.chars().collect();
    let mut split = SafeSplitter::default();
    let mut in_double_quote = false;
    let mut idx = 0;

    while idx < chars.len() {
        let ch = chars[idx];
        if ch.is_control() && ch != '\t' {
            return None;
        }
        if in_double_quote {
            idx = step_cmd_double_quoted(
                &chars,
                idx,
                &mut split.current_token,
                &mut in_double_quote,
            )?;
            continue;
        }
        match ch {
            '"' => {
                in_double_quote = true;
                split.current_token_quoted = true;
                idx += 1;
            }
            _ if ch.is_whitespace() => {
                split.flush_token();
                idx += 1;
            }
            '&' | '|' => idx = split.consume_double_connector(&chars, idx, ch)?,
            '>' => idx = split.try_consume_fd_merge(&chars, idx)?,
            '%' | '!' | '^' | '`' | '$' | '<' | ';' | '(' | ')' | '{' | '}' => return None,
            _ => {
                split.current_token.push(ch);
                idx += 1;
            }
        }
    }

    if in_double_quote {
        return None;
    }
    split.flush_segment()?;
    if split
        .segments
        .iter()
        .any(|seg| seg.first().is_none_or(|tok| is_dangerous_cmd_builtin(tok)))
    {
        return None;
    }
    Some(split.segments)
}

/// Advances one character inside double quotes for `parse_safe_cmd_allow_script`.
fn step_cmd_double_quoted(
    chars: &[char],
    idx: usize,
    token: &mut String,
    in_double_quote: &mut bool,
) -> Option<usize> {
    let ch = chars[idx];
    if ch == '"' {
        *in_double_quote = false;
        return Some(idx + 1);
    }
    if ch == '\\' && chars.get(idx + 1) == Some(&'"') {
        return None;
    }
    if matches!(
        ch,
        '%' | '!' | '`' | '$' | '&' | '|' | '<' | '>' | '^' | '(' | ')'
    ) {
        return None;
    }
    token.push(ch);
    Some(idx + 1)
}

/// Quote state tracked by `parse_safe_powershell_allow_script`.
#[derive(Clone, Copy, PartialEq, Eq)]
enum PsQuote {
    None,
    Single,
    Double,
}

/// Advances one character inside PowerShell single or double quotes, failing closed on escapes
/// or expansions (`$`, `` ` ``, `\"`, `''`, `""`).
fn step_powershell_quoted(
    chars: &[char],
    idx: usize,
    token: &mut String,
    quote: &mut PsQuote,
) -> Option<usize> {
    let ch = chars[idx];
    match *quote {
        PsQuote::Single => {
            if ch == '\'' {
                if chars.get(idx + 1) == Some(&'\'') {
                    return None;
                }
                *quote = PsQuote::None;
            } else {
                token.push(ch);
            }
            Some(idx + 1)
        }
        PsQuote::Double => {
            if ch == '"' {
                if chars.get(idx + 1) == Some(&'"') {
                    return None;
                }
                *quote = PsQuote::None;
            } else if (ch == '\\' && chars.get(idx + 1) == Some(&'"')) || matches!(ch, '$' | '`') {
                return None;
            } else {
                token.push(ch);
            }
            Some(idx + 1)
        }
        PsQuote::None => None,
    }
}

/// Splits a safe PowerShell `-Command` script on `;` / `&&` / `||` only when zero dangerous
/// metacharacters, variable expansions, command substitutions, pipes, file redirections (except
/// bare `2>&1`/`1>&2`), newlines, unclosed quotes, or dangerous built-ins are present.
pub(super) fn parse_safe_powershell_allow_script(script: &str) -> Option<Vec<Vec<String>>> {
    let trimmed = script.trim();
    if trimmed.is_empty() {
        return None;
    }
    let chars: Vec<char> = trimmed.chars().collect();
    let mut split = SafeSplitter::default();
    let mut quote = PsQuote::None;
    let mut idx = 0;

    while idx < chars.len() {
        let ch = chars[idx];
        if ch.is_control() && ch != '\t' {
            return None;
        }
        if quote != PsQuote::None {
            idx = step_powershell_quoted(&chars, idx, &mut split.current_token, &mut quote)?;
            continue;
        }
        match ch {
            '\'' => {
                if split.current_segment.is_empty() && split.current_token == "." {
                    return None;
                }
                quote = PsQuote::Single;
                split.current_token_quoted = true;
                idx += 1;
            }
            '"' => {
                if split.current_segment.is_empty() && split.current_token == "." {
                    return None;
                }
                quote = PsQuote::Double;
                split.current_token_quoted = true;
                idx += 1;
            }
            _ if ch.is_whitespace() => {
                split.flush_token();
                idx += 1;
            }
            ';' => {
                split.flush_segment()?;
                idx += 1;
            }
            '&' | '|' => idx = split.consume_double_connector(&chars, idx, ch)?,
            '>' => idx = split.try_consume_fd_merge(&chars, idx)?,
            '$' | '`' | '@' | '{' | '}' | '(' | ')' | '<' | '#' | '%' | '?' | '^' => return None,
            _ => {
                split.current_token.push(ch);
                idx += 1;
            }
        }
    }

    if quote != PsQuote::None {
        return None;
    }
    split.flush_segment()?;
    if split.segments.iter().any(|seg| {
        seg.first()
            .is_none_or(|tok| is_dangerous_powershell_builtin(tok))
            || seg.iter().any(|tok| tok == "--%")
    }) {
        return None;
    }
    Some(split.segments)
}
