//! Fail-closed shell command tokenizer, segment splitter, and wrapper unwrapper for
//! per-workspace command allow/deny rule evaluation.

use super::matcher::{DoubleQuoteStep, enters_windows_path, step_double_quoted_char};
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

/// Parses a raw shell command string into segments and flags unsafe shell constructs.
pub(crate) fn parse_shell_command(command: &str) -> ParsedShellCommand {
    parse_shell_command_depth(command, 0, false)
}

/// Parses a command treating unquoted backslashes as literal path separators (deny-only Windows view).
pub(crate) fn parse_shell_command_windows_literal(command: &str) -> ParsedShellCommand {
    parse_shell_command_depth(command, 0, true)
}

/// Unwraps a pre-tokenized argv segment directly for deny evaluation without lossy re-quoting.
pub(crate) fn parse_argv_command_for_deny(argv: &[String]) -> ParsedShellCommand {
    parse_argv_command_for_deny_inner(argv, false)
}

/// Unwraps a pre-tokenized argv segment treating unquoted backslashes as literal Windows separators.
pub(crate) fn parse_argv_command_for_deny_windows_literal(argv: &[String]) -> ParsedShellCommand {
    parse_argv_command_for_deny_inner(argv, true)
}

fn parse_argv_command_for_deny_inner(
    argv: &[String],
    windows_literal_backslashes: bool,
) -> ParsedShellCommand {
    let mut allow_segments = Vec::new();
    let mut deny_segments = Vec::new();
    let mut has_unsafe_syntax = false;
    let mut depth_exceeded = false;
    unwrap_segment(
        argv.to_vec(),
        0,
        windows_literal_backslashes,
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
fn parse_shell_command_depth(
    command: &str,
    depth: usize,
    windows_literal_backslashes: bool,
) -> ParsedShellCommand {
    let (raw_segments, embedded_subs, mut has_unsafe_syntax) =
        tokenize_and_split(command, windows_literal_backslashes);
    let mut allow_segments = Vec::with_capacity(raw_segments.len());
    let mut deny_segments = Vec::with_capacity(raw_segments.len());
    let mut depth_exceeded = false;

    for segment in raw_segments {
        unwrap_segment(
            segment,
            depth,
            windows_literal_backslashes,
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
            let nested = parse_shell_command_depth(&sub, depth + 1, windows_literal_backslashes);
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
    windows_literal_backslashes: bool,
    allow_segments: &mut Vec<Vec<String>>,
    deny_segments: &mut Vec<Vec<String>>,
    has_unsafe_syntax: &mut bool,
    depth_exceeded: &mut bool,
) {
    loop {
        deny_segments.push(current.clone());
        match classify_wrapper(&current) {
            WrapperOutcome::None => {
                if is_unsafe_builtin(&current) {
                    *has_unsafe_syntax = true;
                }
                allow_segments.push(current);
                return;
            }
            WrapperOutcome::Script {
                inner,
                extra_deny_scripts,
                force_unsafe,
            } => {
                let mut accum = UnwrapAccum {
                    allow_segments,
                    deny_segments,
                    has_unsafe_syntax,
                    depth_exceeded,
                };
                unwrap_script_outcome(
                    current,
                    inner,
                    extra_deny_scripts,
                    force_unsafe,
                    depth,
                    windows_literal_backslashes,
                    &mut accum,
                );
                return;
            }
            WrapperOutcome::DualScriptAndCommand {
                script,
                tokens,
                force_unsafe,
            } => {
                *has_unsafe_syntax |= force_unsafe;
                if depth >= MAX_SHELL_UNWRAP_DEPTH {
                    *has_unsafe_syntax = true;
                    *depth_exceeded = true;
                    deny_segments.push(vec![script]);
                    deny_segments.push(tokens);
                    allow_segments.push(current);
                    return;
                }
                let nested =
                    parse_shell_command_depth(&script, depth + 1, windows_literal_backslashes);
                *depth_exceeded |= nested.depth_exceeded;
                deny_segments.extend(nested.deny_segments);
                current = tokens;
                depth += 1;
            }
            WrapperOutcome::EnvSplit { payload, trailing } => {
                let mut accum = UnwrapAccum {
                    allow_segments,
                    deny_segments,
                    has_unsafe_syntax,
                    depth_exceeded,
                };
                unwrap_env_split(
                    current,
                    payload,
                    trailing,
                    depth,
                    windows_literal_backslashes,
                    &mut accum,
                );
                return;
            }
            WrapperOutcome::InnerCommand {
                inner,
                force_unsafe,
            } => {
                *has_unsafe_syntax |= force_unsafe;
                if inner.is_empty() {
                    *has_unsafe_syntax = true;
                    allow_segments.push(current);
                    return;
                }
                if depth >= MAX_SHELL_UNWRAP_DEPTH {
                    *has_unsafe_syntax = true;
                    *depth_exceeded = true;
                    deny_segments.push(inner);
                    allow_segments.push(current);
                    return;
                }
                current = inner;
                depth += 1;
            }
            WrapperOutcome::OpaqueUnsafe => {
                *has_unsafe_syntax = true;
                allow_segments.push(current);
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
    windows_literal_backslashes: bool,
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
    let nested = parse_shell_command_depth(&inner, depth + 1, windows_literal_backslashes);
    if nested.has_unsafe_syntax || nested.allow_segments.is_empty() {
        *accum.has_unsafe_syntax = true;
    }
    *accum.depth_exceeded |= nested.depth_exceeded;
    accum.allow_segments.extend(nested.allow_segments);
    accum.deny_segments.extend(nested.deny_segments);
    for extra in extra_deny_scripts {
        let extra_nested =
            parse_shell_command_depth(&extra, depth + 1, windows_literal_backslashes);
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
    windows_literal_backslashes: bool,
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
    let (mut split_segments, split_subs, split_unsafe) =
        tokenize_and_split(&payload, windows_literal_backslashes);
    *accum.has_unsafe_syntax |= split_unsafe;
    for sub in split_subs {
        let nested = parse_shell_command_depth(&sub, depth + 1, windows_literal_backslashes);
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
            windows_literal_backslashes,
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
    quote: QuoteState,
    in_windows_path: bool,
    windows_literal_backslashes: bool,
    has_unsafe: bool,
    idx: usize,
}

impl<'a> TokenizerState<'a> {
    /// Initializes a fresh tokenizer over `chars`.
    fn new(chars: &'a [char], windows_literal_backslashes: bool) -> Self {
        Self {
            chars,
            segments: Vec::new(),
            embedded_substitutions: Vec::new(),
            current_segment: Vec::new(),
            current_token: String::new(),
            quote: QuoteState::None,
            in_windows_path: false,
            windows_literal_backslashes,
            has_unsafe: false,
            idx: 0,
        }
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

    /// Advances one character inside double quotes, sharing POSIX & Windows-path rules with `matcher`.
    fn step_double_quoted(&mut self) {
        if !self.in_windows_path && enters_windows_path(self.chars, self.idx, &self.current_token) {
            self.in_windows_path = true;
        }
        match step_double_quoted_char(self.chars, self.idx, self.in_windows_path) {
            DoubleQuoteStep::Char { ch, consumed } => {
                if let Some(c) = ch {
                    self.current_token.push(c);
                }
                self.idx += consumed;
            }
            DoubleQuoteStep::Close {
                trailing_backslash,
                consumed,
            } => {
                if trailing_backslash {
                    self.current_token.push('\\');
                }
                self.quote = QuoteState::None;
                self.in_windows_path = false;
                self.idx += consumed;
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
        if !self.in_windows_path && enters_windows_path(self.chars, self.idx, &self.current_token) {
            self.in_windows_path = true;
        }
        match ch {
            '\'' => {
                self.quote = QuoteState::Single;
                self.idx += 1;
            }
            '"' => {
                self.quote = QuoteState::Double;
                self.idx += 1;
            }
            '$' if self.chars.get(self.idx + 1) == Some(&'\'') => {
                // ANSI-C quoting ($'...') can hide executable names via hex/octal escapes.
                self.has_unsafe = true;
                self.quote = QuoteState::AnsiC;
                self.current_token.push('$');
                self.idx += 2;
            }
            '\\' => self.step_unquoted_backslash(),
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
                self.in_windows_path = false;
                flush_segment(
                    &mut self.segments,
                    &mut self.current_segment,
                    &mut self.current_token,
                );
                self.idx += 1;
            }
            '|' => {
                self.in_windows_path = false;
                flush_segment(
                    &mut self.segments,
                    &mut self.current_segment,
                    &mut self.current_token,
                );
                self.idx += if self.chars.get(self.idx + 1) == Some(&'|') {
                    2
                } else {
                    1
                };
            }
            '&' => self.step_ampersand(),
            '(' | ')' | '`' => {
                self.has_unsafe = true;
                self.in_windows_path = false;
                flush_segment(
                    &mut self.segments,
                    &mut self.current_segment,
                    &mut self.current_token,
                );
                self.idx += 1;
            }
            '>' | '<' | '{' | '}' => {
                self.has_unsafe = true;
                self.in_windows_path = false;
                flush_token(&mut self.current_segment, &mut self.current_token);
                self.idx += 1;
            }
            '$' | '^' => {
                self.has_unsafe = true;
                self.current_token.push(ch);
                self.idx += 1;
            }
            _ if ch.is_whitespace() => {
                self.in_windows_path = false;
                flush_token(&mut self.current_segment, &mut self.current_token);
                self.idx += 1;
            }
            _ => {
                self.current_token.push(ch);
                self.idx += 1;
            }
        }
    }

    /// Handles an unquoted backslash, keeping Windows paths (and deny-only literal view) intact.
    fn step_unquoted_backslash(&mut self) {
        if self.in_windows_path || self.windows_literal_backslashes {
            self.current_token.push('\\');
            self.idx += 1;
        } else if self.idx + 1 >= self.chars.len()
            || matches!(self.chars[self.idx + 1], '\n' | '\r')
        {
            self.has_unsafe = true;
            self.idx += 1;
        } else {
            self.current_token.push(self.chars[self.idx + 1]);
            self.idx += 2;
        }
    }

    /// Handles `&&` chaining, `&>` redirection, and background `&`.
    fn step_ampersand(&mut self) {
        self.in_windows_path = false;
        let next = self.chars.get(self.idx + 1).copied();
        if next == Some('&') {
            flush_segment(
                &mut self.segments,
                &mut self.current_segment,
                &mut self.current_token,
            );
            self.idx += 2;
        } else if next == Some('>') {
            self.has_unsafe = true;
            flush_token(&mut self.current_segment, &mut self.current_token);
            self.idx += 2;
        } else {
            self.has_unsafe = true;
            flush_segment(
                &mut self.segments,
                &mut self.current_segment,
                &mut self.current_token,
            );
            self.idx += 1;
        }
    }
}

/// Tokenizes a shell command into segments while failing closed on dynamic expansions,
/// ANSI-C quoting, comments, redirections, subshells, Windows carets, and unclosed quotes.
fn tokenize_and_split(
    input: &str,
    windows_literal_backslashes: bool,
) -> (Vec<Vec<String>>, Vec<String>, bool) {
    let chars: Vec<char> = input.chars().collect();
    let mut state = TokenizerState::new(&chars, windows_literal_backslashes);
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

/// Tracks unquoted POSIX `case ... in ... esac` state so pattern `)` tokens do not close `$(...)`.
#[derive(Default)]
struct CaseArmState {
    depth: usize,
    expecting_in: bool,
    in_pattern: bool,
    word: String,
}

impl CaseArmState {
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
fn consume_dollar_substitution(chars: &[char], start: usize) -> (String, usize) {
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
fn consume_backtick_substitution(chars: &[char], start: usize) -> (String, usize) {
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
