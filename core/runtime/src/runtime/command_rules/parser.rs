//! Fail-closed shell command tokenizer, segment splitter, and wrapper unwrapper for
//! per-workspace command allow/deny rule evaluation.

use super::matcher::{DoubleQuoteStep, step_double_quoted_char};
use super::scanner::{
    brace_redirection_fd_len, consume_backtick_substitution, consume_dollar_substitution,
    consume_redirection_operand, redirection_operator_len,
};
use super::wrappers::{WrapperOutcome, classify_wrapper, is_unsafe_builtin};

/// Maximum recursive unwrapping depth for shell wrappers (`sh -c`, `bash -c`, etc.).
const MAX_SHELL_UNWRAP_DEPTH: usize = 4;

/// Parsed representation of a shell command string split into executable segments.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct ParsedShellCommand {
    /// Segments evaluated for allow matching (transparent wrappers unwrapped).
    pub allow_segments: Vec<Vec<String>>,
    /// All raw and unwrapped segments evaluated for deny matching (fail-closed).
    pub deny_segments: Vec<Vec<String>>,
    /// True when unsafe syntax, dynamic expansion, or unmodeled wrappers require interactive `Ask`.
    pub has_unsafe_syntax: bool,
    /// True when nested shell wrapping exceeded `MAX_SHELL_UNWRAP_DEPTH`.
    pub depth_exceeded: bool,
}

/// Lexical parsing dialect for primary POSIX evaluation and PowerShell/`cmd.exe` deny views.
#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum ParseMode {
    /// Strict POSIX quoting and escaping (used for Allow and primary Deny).
    Posix,
    /// PowerShell deny view (literal `\`, literal `^`, `` ` `` escapes, single-quoted strings).
    Windows,
    /// Windows `cmd.exe` deny view (literal `\`, literal `` ` ``, literal `'`, `^` escapes).
    WindowsCmd,
}

impl ParseMode {
    fn windows_literal_backslashes(self) -> bool {
        !matches!(self, Self::Posix)
    }

    fn powershell_backtick_escape(self) -> bool {
        matches!(self, Self::Windows)
    }

    fn cmd_caret_escape(self) -> bool {
        matches!(self, Self::WindowsCmd)
    }

    fn single_quote_literal(self) -> bool {
        matches!(self, Self::WindowsCmd)
    }
}

/// Parses a raw shell command string into segments and flags unsafe shell constructs.
pub(crate) fn parse_shell_command(command: &str) -> ParsedShellCommand {
    parse_shell_command_depth(command, 0, ParseMode::Posix)
}

/// Parses a command treating unquoted backslashes as literal path separators (deny-only Windows view).
pub(crate) fn parse_shell_command_windows_literal(command: &str) -> ParsedShellCommand {
    parse_shell_command_depth(command, 0, ParseMode::Windows)
}

/// Parses a command using `cmd.exe` deny-only rules (literal `\` and literal `'`).
pub(crate) fn parse_shell_command_windows_cmd(command: &str) -> ParsedShellCommand {
    parse_shell_command_depth(command, 0, ParseMode::WindowsCmd)
}

/// Unwraps a pre-tokenized argv segment directly for deny evaluation without lossy re-quoting.
pub(crate) fn parse_argv_command_for_deny(argv: &[String]) -> ParsedShellCommand {
    parse_argv_command_for_deny_inner(argv, ParseMode::Posix)
}

/// Unwraps a pre-tokenized argv segment treating unquoted backslashes as literal Windows separators.
pub(crate) fn parse_argv_command_for_deny_windows_literal(argv: &[String]) -> ParsedShellCommand {
    parse_argv_command_for_deny_inner(argv, ParseMode::Windows)
}

/// Unwraps a pre-tokenized argv segment using `cmd.exe` deny-only rules (literal `\` and literal `'`).
pub(crate) fn parse_argv_command_for_deny_windows_cmd(argv: &[String]) -> ParsedShellCommand {
    parse_argv_command_for_deny_inner(argv, ParseMode::WindowsCmd)
}

fn parse_argv_command_for_deny_inner(argv: &[String], mode: ParseMode) -> ParsedShellCommand {
    let mut allow_segments = Vec::new();
    let mut deny_segments = Vec::new();
    let mut has_unsafe_syntax = false;
    let mut depth_exceeded = false;
    unwrap_segment(
        argv.to_vec(),
        0,
        mode,
        &mut allow_segments,
        &mut deny_segments,
        &mut has_unsafe_syntax,
        &mut depth_exceeded,
    );
    ParsedShellCommand {
        allow_segments,
        deny_segments,
        has_unsafe_syntax,
        depth_exceeded,
    }
}

/// Recursively unwraps shell and launcher wrappers with bounded nesting depth.
fn parse_shell_command_depth(command: &str, depth: usize, mode: ParseMode) -> ParsedShellCommand {
    let (raw_segments, embedded_subs, mut has_unsafe_syntax) = tokenize_and_split(command, mode);
    let mut allow_segments = Vec::with_capacity(raw_segments.len());
    let mut deny_segments = Vec::with_capacity(raw_segments.len());
    let mut depth_exceeded = false;

    for segment in raw_segments {
        unwrap_segment(
            segment,
            depth,
            mode,
            &mut allow_segments,
            &mut deny_segments,
            &mut has_unsafe_syntax,
            &mut depth_exceeded,
        );
    }
    for sub in embedded_subs {
        if depth >= MAX_SHELL_UNWRAP_DEPTH {
            has_unsafe_syntax = true;
            depth_exceeded = true;
            deny_segments.push(vec![sub]);
        } else {
            let nested = parse_shell_command_depth(&sub, depth + 1, mode);
            has_unsafe_syntax |= nested.has_unsafe_syntax;
            depth_exceeded |= nested.depth_exceeded;
            deny_segments.extend(nested.deny_segments);
        }
    }

    ParsedShellCommand {
        allow_segments,
        deny_segments,
        has_unsafe_syntax,
        depth_exceeded,
    }
}

/// Unwraps one command segment (including launcher chains) into allow/deny segment lists.
fn unwrap_segment(
    mut current: Vec<String>,
    mut depth: usize,
    mode: ParseMode,
    allow_segments: &mut Vec<Vec<String>>,
    deny_segments: &mut Vec<Vec<String>>,
    has_unsafe_syntax: &mut bool,
    depth_exceeded: &mut bool,
) {
    let mut accum = UnwrapAccum {
        allow_segments,
        deny_segments,
        has_unsafe_syntax,
        depth_exceeded,
    };
    loop {
        accum.deny_segments.push(current.clone());
        match classify_wrapper(&current) {
            WrapperOutcome::None => {
                if is_unsafe_builtin(&current) {
                    *accum.has_unsafe_syntax = true;
                }
                accum.allow_segments.push(current);
                return;
            }
            WrapperOutcome::Script {
                inner,
                extra_deny_scripts,
                force_unsafe,
            } => {
                unwrap_script_outcome(
                    current,
                    inner,
                    extra_deny_scripts,
                    force_unsafe,
                    depth,
                    mode,
                    &mut accum,
                );
                return;
            }
            WrapperOutcome::DualScriptAndCommand {
                script,
                tokens,
                force_unsafe,
            } => {
                *accum.has_unsafe_syntax |= force_unsafe;
                if depth >= MAX_SHELL_UNWRAP_DEPTH {
                    *accum.has_unsafe_syntax = true;
                    *accum.depth_exceeded = true;
                    accum.deny_segments.push(vec![script]);
                    accum.deny_segments.push(tokens);
                    accum.allow_segments.push(current);
                    return;
                }
                let nested = parse_shell_command_depth(&script, depth + 1, mode);
                *accum.depth_exceeded |= nested.depth_exceeded;
                accum.deny_segments.extend(nested.deny_segments);
                current = tokens;
                depth += 1;
            }
            WrapperOutcome::EnvSplit { payload, trailing } => {
                unwrap_env_split(current, payload, trailing, depth, mode, &mut accum);
                return;
            }
            WrapperOutcome::InnerCommand {
                inner,
                force_unsafe,
            } => {
                *accum.has_unsafe_syntax |= force_unsafe;
                if inner.is_empty() {
                    *accum.has_unsafe_syntax = true;
                    accum.allow_segments.push(current);
                    return;
                }
                if depth >= MAX_SHELL_UNWRAP_DEPTH {
                    *accum.has_unsafe_syntax = true;
                    *accum.depth_exceeded = true;
                    accum.deny_segments.push(inner);
                    accum.allow_segments.push(current);
                    return;
                }
                current = inner;
                depth += 1;
            }
            WrapperOutcome::ShellPrefix { inner } => {
                // POSIX prefix keywords/builtins strictly shrink `current`, so unwrapping chains
                // always terminates without consuming recursive shell-script unwrap depth.
                *accum.has_unsafe_syntax = true;
                if inner.is_empty() {
                    accum.allow_segments.push(current);
                    return;
                }
                current = inner;
            }
            WrapperOutcome::OpaqueUnsafe => {
                *accum.has_unsafe_syntax = true;
                accum.allow_segments.push(current);
                return;
            }
        }
    }
}

/// Mutable segment/flag accumulators threaded through unwrap helpers.
struct UnwrapAccum<'a> {
    allow_segments: &'a mut Vec<Vec<String>>,
    deny_segments: &'a mut Vec<Vec<String>>,
    has_unsafe_syntax: &'a mut bool,
    depth_exceeded: &'a mut bool,
}

/// Unwraps one shell script payload and any alternate deny-only script candidates.
fn unwrap_script_outcome(
    current: Vec<String>,
    inner: String,
    extra_deny_scripts: Vec<String>,
    force_unsafe: bool,
    depth: usize,
    mode: ParseMode,
    accum: &mut UnwrapAccum<'_>,
) {
    *accum.has_unsafe_syntax |= force_unsafe;
    if depth >= MAX_SHELL_UNWRAP_DEPTH {
        *accum.has_unsafe_syntax = true;
        *accum.depth_exceeded = true;
        accum.deny_segments.push(vec![inner]);
        for extra in extra_deny_scripts {
            accum.deny_segments.push(vec![extra]);
        }
        accum.allow_segments.push(current);
        return;
    }
    let nested = parse_shell_command_depth(&inner, depth + 1, mode);
    if nested.has_unsafe_syntax || nested.allow_segments.is_empty() {
        *accum.has_unsafe_syntax = true;
    }
    *accum.depth_exceeded |= nested.depth_exceeded;
    accum.allow_segments.extend(nested.allow_segments);
    accum.deny_segments.extend(nested.deny_segments);
    for extra in extra_deny_scripts {
        let extra_nested = parse_shell_command_depth(&extra, depth + 1, mode);
        *accum.depth_exceeded |= extra_nested.depth_exceeded;
        accum.deny_segments.extend(extra_nested.deny_segments);
    }
}

/// Unwraps `env -S` / `--split-string` payloads recursively while preserving trailing arguments.
fn unwrap_env_split(
    current: Vec<String>,
    payload: String,
    trailing: Vec<String>,
    depth: usize,
    mode: ParseMode,
    accum: &mut UnwrapAccum<'_>,
) {
    *accum.has_unsafe_syntax = true;
    if depth >= MAX_SHELL_UNWRAP_DEPTH {
        *accum.depth_exceeded = true;
        let mut raw_inner = vec![payload];
        raw_inner.extend(trailing);
        accum.deny_segments.push(raw_inner);
        accum.allow_segments.push(current);
        return;
    }
    let (mut split_segments, split_subs, split_unsafe) = tokenize_and_split(&payload, mode);
    *accum.has_unsafe_syntax |= split_unsafe;
    for sub in split_subs {
        let nested = parse_shell_command_depth(&sub, depth + 1, mode);
        *accum.depth_exceeded |= nested.depth_exceeded;
        accum.deny_segments.extend(nested.deny_segments);
    }
    if !trailing.is_empty() {
        if let Some(last) = split_segments.last_mut() {
            last.extend(trailing);
        } else {
            split_segments.push(trailing);
        }
    }
    if split_segments.is_empty() {
        accum.allow_segments.push(current);
        return;
    }
    for seg in split_segments {
        unwrap_segment(
            seg,
            depth + 1,
            mode,
            accum.allow_segments,
            accum.deny_segments,
            accum.has_unsafe_syntax,
            accum.depth_exceeded,
        );
    }
}

/// Tracks quote state while scanning shell input character by character.
#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum QuoteState {
    None,
    Single,
    AnsiC,
    Double,
}

/// Mutable scanner state for single-pass shell tokenization and segment splitting.
struct TokenizerState<'a> {
    chars: &'a [char],
    segments: Vec<Vec<String>>,
    embedded_substitutions: Vec<String>,
    current_segment: Vec<String>,
    current_token: String,
    current_token_quoted: bool,
    quote: QuoteState,
    mode: ParseMode,
    has_unsafe: bool,
    idx: usize,
}

impl<'a> TokenizerState<'a> {
    /// Initializes a fresh tokenizer over `chars`.
    fn new(chars: &'a [char], mode: ParseMode) -> Self {
        Self {
            chars,
            segments: Vec::new(),
            embedded_substitutions: Vec::new(),
            current_segment: Vec::new(),
            current_token: String::new(),
            current_token_quoted: false,
            quote: QuoteState::None,
            mode,
            has_unsafe: false,
            idx: 0,
        }
    }

    /// Flushes the active token into the current segment and resets quote provenance.
    fn flush_current_token(&mut self) {
        flush_token(&mut self.current_segment, &mut self.current_token);
        self.current_token_quoted = false;
    }

    /// Flushes the active token and current segment and resets quote provenance.
    fn flush_current_segment(&mut self) {
        flush_segment(
            &mut self.segments,
            &mut self.current_segment,
            &mut self.current_token,
        );
        self.current_token_quoted = false;
    }

    /// Advances one character inside single quotes.
    fn step_single_quoted(&mut self, ch: char) {
        if ch == '\'' {
            self.quote = QuoteState::None;
        } else {
            self.current_token.push(ch);
        }
        self.idx += 1;
    }

    /// Advances one character inside ANSI-C `$'...'` quotes while skipping backslash-escaped pairs.
    fn step_ansi_c_quoted(&mut self, ch: char) {
        if ch == '\\' {
            if let Some(&escaped) = self.chars.get(self.idx + 1) {
                self.current_token.push('\\');
                self.current_token.push(escaped);
                self.idx += 2;
            } else {
                self.has_unsafe = true;
                self.idx += 1;
            }
        } else if ch == '\'' {
            self.quote = QuoteState::None;
            self.idx += 1;
        } else {
            self.current_token.push(ch);
            self.idx += 1;
        }
    }

    /// Advances one character inside double quotes using strict POSIX rules in primary mode
    /// or Windows/PowerShell literal-backslash and backtick-escape rules in deny-only Windows mode.
    fn step_double_quoted(&mut self) {
        let win_literal = self.mode.windows_literal_backslashes();
        if self.mode.powershell_backtick_escape() && self.chars[self.idx] == '`' {
            self.step_windows_escape();
            return;
        }
        if self.mode.cmd_caret_escape() && self.chars[self.idx] == '`' {
            self.has_unsafe = true;
            self.current_token.push('`');
            self.idx += 1;
            return;
        }
        if !win_literal
            && self.chars[self.idx] == '\\'
            && matches!(self.chars.get(self.idx + 1), Some('"' | '$' | '`'))
        {
            // `\"`, `\$`, and `\`` are literal backslash + active syntax in Windows PowerShell/cmd.
            self.has_unsafe = true;
        }
        match step_double_quoted_char(self.chars, self.idx, win_literal) {
            DoubleQuoteStep::Char { ch, consumed } => {
                if let Some(c) = ch {
                    self.current_token.push(c);
                }
                self.idx += consumed;
            }
            DoubleQuoteStep::Close => {
                self.quote = QuoteState::None;
                self.idx += 1;
            }
            DoubleQuoteStep::Unsafe { ch, consumed } => {
                self.has_unsafe = true;
                if ch == Some('$') && self.chars.get(self.idx + 1) == Some(&'(') {
                    let (body, next_idx) = consume_dollar_substitution(self.chars, self.idx + 2);
                    if !body.is_empty() {
                        self.embedded_substitutions.push(body);
                    }
                    self.idx = next_idx;
                    return;
                }
                if ch == Some('`') {
                    let (body, next_idx) = consume_backtick_substitution(self.chars, self.idx + 1);
                    if !body.is_empty() {
                        self.embedded_substitutions.push(body);
                    }
                    self.idx = next_idx;
                    return;
                }
                if let Some(c) = ch {
                    self.current_token.push(c);
                }
                self.idx += consumed;
            }
        }
    }

    /// Advances one character outside quotes, splitting segments and flagging unsafe syntax.
    fn step_unquoted(&mut self, ch: char) {
        match ch {
            '\'' if !self.mode.single_quote_literal() => {
                self.quote = QuoteState::Single;
                self.current_token_quoted = true;
                self.idx += 1;
            }
            '"' => {
                self.quote = QuoteState::Double;
                self.current_token_quoted = true;
                self.idx += 1;
            }
            '$' if self.chars.get(self.idx + 1) == Some(&'\'') => {
                // ANSI-C quoting ($'...') can hide executable names via hex/octal escapes.
                self.has_unsafe = true;
                self.quote = QuoteState::AnsiC;
                self.current_token_quoted = true;
                self.current_token.push('$');
                self.idx += 2;
            }
            '\\' => {
                self.current_token_quoted = true;
                self.step_unquoted_backslash();
            }
            '#' if self.current_token.is_empty() => {
                self.has_unsafe = true;
                while self.idx < self.chars.len()
                    && self.chars[self.idx] != '\n'
                    && self.chars[self.idx] != '\r'
                {
                    self.idx += 1;
                }
            }
            '\n' | '\r' | ';' => {
                self.flush_current_segment();
                self.idx += 1;
            }
            '|' => {
                self.flush_current_segment();
                self.idx += if self.chars.get(self.idx + 1) == Some(&'|') {
                    2
                } else {
                    1
                };
            }
            '&' => self.step_ampersand(),
            '`' if self.mode.powershell_backtick_escape() => self.step_windows_escape(),
            '`' if self.mode.cmd_caret_escape() => {
                self.has_unsafe = true;
                self.current_token.push('`');
                self.idx += 1;
            }
            '^' if self.mode.cmd_caret_escape() => self.step_windows_escape(),
            '(' | ')' | '`' => {
                self.has_unsafe = true;
                self.flush_current_segment();
                self.idx += 1;
            }
            '>' | '<' => self.step_redirection(),
            '{' => {
                self.has_unsafe = true;
                if self.current_token.is_empty() {
                    let fd_len = brace_redirection_fd_len(self.chars, self.idx);
                    if fd_len > 0 {
                        self.idx += fd_len;
                        return;
                    }
                }
                let starts_group = self.current_token.is_empty()
                    && self
                        .chars
                        .get(self.idx + 1)
                        .is_some_and(|next| next.is_whitespace());
                if starts_group {
                    self.flush_current_segment();
                } else {
                    self.flush_current_token();
                }
                self.idx += 1;
            }
            '}' => {
                self.has_unsafe = true;
                self.flush_current_token();
                self.idx += 1;
            }
            '$' | '^' => {
                self.has_unsafe = true;
                self.current_token.push(ch);
                self.idx += 1;
            }
            _ if ch.is_whitespace() => {
                self.flush_current_token();
                self.idx += 1;
            }
            _ => {
                self.current_token.push(ch);
                self.idx += 1;
            }
        }
    }

    /// Consumes a Windows `cmd.exe` caret (`^`) or PowerShell backtick (`` ` ``) escape in deny-only Windows mode.
    fn step_windows_escape(&mut self) {
        self.has_unsafe = true;
        if let Some(&next) = self.chars.get(self.idx + 1) {
            self.current_token.push(next);
            self.idx += 2;
        } else {
            self.idx += 1;
        }
    }

    /// Handles an unquoted backslash using strict POSIX escaping in primary mode (marking
    /// cross-shell metacharacter escapes unsafe) or literal backslashes in deny-only Windows modes.
    fn step_unquoted_backslash(&mut self) {
        if self.mode.windows_literal_backslashes() {
            self.current_token.push('\\');
            self.idx += 1;
        } else if self.idx + 1 >= self.chars.len()
            || matches!(self.chars[self.idx + 1], '\n' | '\r')
        {
            self.has_unsafe = true;
            self.idx += 1;
        } else {
            let next = self.chars[self.idx + 1];
            if matches!(
                next,
                '"' | '\''
                    | ';'
                    | '|'
                    | '&'
                    | '>'
                    | '<'
                    | '('
                    | ')'
                    | '{'
                    | '}'
                    | '`'
                    | '$'
                    | '#'
                    | '^'
            ) {
                self.has_unsafe = true;
            }
            self.current_token.push(next);
            self.idx += 2;
        }
    }

    /// Consumes a POSIX redirection (`>`, `<`, `>>`, `>|`, `>&`, `<<`, `<<-`, `<<<`, `<>`, `<&`)
    /// along with any attached unquoted numeric file descriptor and its target operand.
    fn step_redirection(&mut self) {
        self.has_unsafe = true;
        // Leave process substitutions (`<(...)`, `>(...)`) for subshell segment splitting.
        if self.chars.get(self.idx + 1) == Some(&'(') {
            self.flush_current_token();
            self.idx += 1;
            return;
        }
        let is_numeric_fd = !self.current_token_quoted
            && !self.current_token.is_empty()
            && self.current_token.bytes().all(|b| b.is_ascii_digit());
        if is_numeric_fd {
            self.current_token.clear();
            self.current_token_quoted = false;
        } else {
            self.flush_current_token();
        }
        self.idx += redirection_operator_len(self.chars, self.idx).max(1);
        self.idx = consume_redirection_operand(
            self.chars,
            self.idx,
            self.mode.windows_literal_backslashes(),
            self.mode.powershell_backtick_escape(),
            self.mode.single_quote_literal(),
            &mut self.embedded_substitutions,
        );
    }

    /// Handles `&&` chaining, `&>`/`&>>` redirections, and background `&`.
    fn step_ampersand(&mut self) {
        let next = self.chars.get(self.idx + 1).copied();
        if next == Some('&') {
            self.flush_current_segment();
            self.idx += 2;
        } else if next == Some('>') {
            self.has_unsafe = true;
            self.flush_current_token();
            self.idx += redirection_operator_len(self.chars, self.idx).max(2);
            self.idx = consume_redirection_operand(
                self.chars,
                self.idx,
                self.mode.windows_literal_backslashes(),
                self.mode.powershell_backtick_escape(),
                self.mode.single_quote_literal(),
                &mut self.embedded_substitutions,
            );
        } else {
            self.has_unsafe = true;
            self.flush_current_segment();
            self.idx += 1;
        }
    }
}

/// Tokenizes a shell command into segments while failing closed on dynamic expansions,
/// ANSI-C quoting, comments, redirections, subshells, Windows carets, and unclosed quotes.
fn tokenize_and_split(input: &str, mode: ParseMode) -> (Vec<Vec<String>>, Vec<String>, bool) {
    let chars: Vec<char> = input.chars().collect();
    let mut state = TokenizerState::new(&chars, mode);
    while state.idx < chars.len() {
        let ch = chars[state.idx];
        match state.quote {
            QuoteState::Single => state.step_single_quoted(ch),
            QuoteState::AnsiC => state.step_ansi_c_quoted(ch),
            QuoteState::Double => state.step_double_quoted(),
            QuoteState::None => state.step_unquoted(ch),
        }
    }
    if state.quote != QuoteState::None {
        state.has_unsafe = true;
    }
    flush_segment(
        &mut state.segments,
        &mut state.current_segment,
        &mut state.current_token,
    );
    (
        state.segments,
        state.embedded_substitutions,
        state.has_unsafe,
    )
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
