//! Single-pass shell command tokenizer and segment splitter supporting strict POSIX mode,
//! Windows/PowerShell and `cmd.exe` deny views, bare `2>&1`/`1>&2` stream merges, non-token-0
//! restricted Git ref modifiers, and Windows path backslash preservation on Windows hosts.

use super::matcher::{DoubleQuoteStep, enters_windows_path, step_double_quoted_char};
use super::scanner::{
    brace_redirection_fd_len, consume_backtick_substitution, consume_dollar_substitution,
    consume_redirection_operand, consume_safe_git_brace_modifier, match_bare_fd_merge,
    redirection_operator_len,
};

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
    pub(super) fn windows_literal_backslashes(self) -> bool {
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

/// Lexical tokenization configuration separating strict Deny views from platform-aware Allow views.
#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) struct ParseConfig {
    pub mode: ParseMode,
    /// Permits non-token-0 POSIX Git ref modifiers (`^`, `@{...}`, `^{...}`) outside `cmd.exe`.
    pub allow_posix_git_ref_modifiers: bool,
    /// Preserves safe unquoted Windows path backslashes (e.g. `C:\tools\run.exe`) on Windows hosts.
    pub preserve_windows_paths: bool,
}

impl ParseConfig {
    pub(super) const fn strict(mode: ParseMode) -> Self {
        Self {
            mode,
            allow_posix_git_ref_modifiers: false,
            preserve_windows_paths: false,
        }
    }

    pub(super) const fn allow_posix() -> Self {
        Self {
            mode: ParseMode::Posix,
            allow_posix_git_ref_modifiers: true,
            preserve_windows_paths: false,
        }
    }

    pub(super) const fn allow_windows() -> Self {
        Self {
            mode: ParseMode::Posix,
            allow_posix_git_ref_modifiers: true,
            preserve_windows_paths: true,
        }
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

/// Returns whether the character after a non-token-0 `^` stays inside a safe Git ref modifier
/// (never preceding quotes, redirections, connectors, expansions, or line breaks).
fn is_safe_git_caret_next(next: Option<char>) -> bool {
    next.is_none_or(|c| {
        (c.is_whitespace() && !matches!(c, '\n' | '\r'))
            || c.is_ascii_alphanumeric()
            || matches!(c, '^' | '~' | '.' | '/' | '_' | '-' | ':' | '{' | '}')
    })
}

/// Mutable scanner state for single-pass shell tokenization and segment splitting.
struct TokenizerState<'a> {
    chars: &'a [char],
    segments: Vec<Vec<String>>,
    embedded_substitutions: Vec<String>,
    current_segment: Vec<String>,
    current_token: String,
    current_token_quoted: bool,
    in_windows_path: bool,
    quote: QuoteState,
    config: ParseConfig,
    has_unsafe: bool,
    idx: usize,
}

impl<'a> TokenizerState<'a> {
    /// Initializes a fresh tokenizer over `chars`.
    fn new(chars: &'a [char], config: ParseConfig) -> Self {
        Self {
            chars,
            segments: Vec::new(),
            embedded_substitutions: Vec::new(),
            current_segment: Vec::new(),
            current_token: String::new(),
            current_token_quoted: false,
            in_windows_path: false,
            quote: QuoteState::None,
            config,
            has_unsafe: false,
            idx: 0,
        }
    }

    /// Flushes the active token into the current segment and resets quote/path state.
    fn flush_current_token(&mut self) {
        flush_token(&mut self.current_segment, &mut self.current_token);
        self.current_token_quoted = false;
        self.in_windows_path = false;
    }

    /// Flushes the active token and current segment and resets quote/path state.
    fn flush_current_segment(&mut self) {
        flush_segment(
            &mut self.segments,
            &mut self.current_segment,
            &mut self.current_token,
        );
        self.current_token_quoted = false;
        self.in_windows_path = false;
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
        let mode = self.config.mode;
        let win_literal = mode.windows_literal_backslashes();
        if mode.powershell_backtick_escape() && self.chars[self.idx] == '`' {
            self.step_windows_escape();
            return;
        }
        if mode.cmd_caret_escape() && self.chars[self.idx] == '`' {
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
        let mode = self.config.mode;
        if self.config.preserve_windows_paths
            && !self.in_windows_path
            && enters_windows_path(self.chars, self.idx, &self.current_token)
        {
            self.in_windows_path = true;
        }
        match ch {
            '\'' if !mode.single_quote_literal() => {
                self.quote = QuoteState::Single;
                self.current_token_quoted = true;
                self.in_windows_path = false;
                self.idx += 1;
            }
            '"' => {
                self.quote = QuoteState::Double;
                self.current_token_quoted = true;
                self.in_windows_path = false;
                self.idx += 1;
            }
            '$' if self.chars.get(self.idx + 1) == Some(&'\'') => {
                // ANSI-C quoting ($'...') can hide executable names via hex/octal escapes.
                self.has_unsafe = true;
                self.quote = QuoteState::AnsiC;
                self.current_token_quoted = true;
                self.in_windows_path = false;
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
            '\n' | '\r' => {
                self.has_unsafe = true;
                self.flush_current_segment();
                self.idx += 1;
            }
            ';' => {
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
            '`' if mode.powershell_backtick_escape() => self.step_windows_escape(),
            '`' if mode.cmd_caret_escape() => {
                self.has_unsafe = true;
                self.current_token.push('`');
                self.idx += 1;
            }
            '^' if mode.cmd_caret_escape() => self.step_windows_escape(),
            '(' | ')' | '`' => {
                self.has_unsafe = true;
                self.flush_current_segment();
                self.idx += 1;
            }
            '>' | '<' => self.step_redirection(),
            '{' => self.step_open_brace(),
            '}' => {
                self.has_unsafe = true;
                self.flush_current_token();
                self.idx += 1;
            }
            '^' => self.step_posix_caret(),
            '$' => {
                self.has_unsafe = true;
                self.current_token.push('$');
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

    /// Handles `{` outside quotes, permitting non-token-0 Git `@{...}`/`^{...}` ref modifiers
    /// without `,` or `..` in POSIX Allow mode while failing closed on brace expansion or grouping.
    fn step_open_brace(&mut self) {
        if self.config.allow_posix_git_ref_modifiers
            && self.config.mode == ParseMode::Posix
            && !self.current_segment.is_empty()
            && (self.current_token.ends_with('@') || self.current_token.ends_with('^'))
            && let Some(next_idx) =
                consume_safe_git_brace_modifier(self.chars, self.idx, &mut self.current_token)
        {
            self.idx = next_idx;
            return;
        }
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

    /// Handles `^` outside quotes in POSIX mode, permitting safe non-token-0 Git ref modifiers
    /// while flagging token-0 or metacharacter-adjacent carets as unsafe.
    fn step_posix_caret(&mut self) {
        let safe_ref_caret = self.config.allow_posix_git_ref_modifiers
            && self.config.mode == ParseMode::Posix
            && !self.current_segment.is_empty()
            && is_safe_git_caret_next(self.chars.get(self.idx + 1).copied());
        if !safe_ref_caret {
            self.has_unsafe = true;
        }
        self.current_token.push('^');
        self.idx += 1;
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

    /// Handles an unquoted backslash using strict POSIX escaping (or Windows path preservation on
    /// Windows Allow views) while always flagging cross-shell metacharacter escapes as unsafe.
    fn step_unquoted_backslash(&mut self) {
        if self.config.mode.windows_literal_backslashes() {
            self.current_token.push('\\');
            self.idx += 1;
            return;
        }
        if self.idx + 1 >= self.chars.len() || matches!(self.chars[self.idx + 1], '\n' | '\r') {
            self.has_unsafe = true;
            self.current_token_quoted = true;
            self.idx += 1;
            return;
        }
        let next = self.chars[self.idx + 1];
        let next_is_safe_path =
            next.is_ascii_alphanumeric() || matches!(next, '_' | '.' | '-' | '\\');
        let prev_is_safe_path =
            self.current_token.chars().last().is_some_and(|prev| {
                prev.is_ascii_alphanumeric() || matches!(prev, '_' | '.' | '-')
            });
        if self.config.preserve_windows_paths
            && next_is_safe_path
            && (self.in_windows_path || prev_is_safe_path)
        {
            self.in_windows_path = true;
            self.current_token.push('\\');
            self.idx += 1;
            return;
        }
        self.current_token_quoted = true;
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

    /// Consumes a redirection, permitting exact bare `2>&1` / `1>&2` after a command token in
    /// POSIX mode without setting `has_unsafe`, while marking all other redirections unsafe.
    fn step_redirection(&mut self) {
        let mode = self.config.mode;
        if mode == ParseMode::Posix
            && match_bare_fd_merge(
                self.chars,
                self.idx,
                &self.current_token,
                self.current_token_quoted,
                !self.current_segment.is_empty(),
            )
        {
            self.current_token.clear();
            self.current_token_quoted = false;
            self.in_windows_path = false;
            self.idx += 3;
            return;
        }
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
            self.in_windows_path = false;
        } else {
            self.flush_current_token();
        }
        self.idx += redirection_operator_len(self.chars, self.idx).max(1);
        self.idx = consume_redirection_operand(
            self.chars,
            self.idx,
            mode.windows_literal_backslashes(),
            mode.powershell_backtick_escape(),
            mode.single_quote_literal(),
            &mut self.embedded_substitutions,
        );
    }

    /// Handles `&&` chaining, `&>`/`&>>` redirections, and background `&`.
    fn step_ampersand(&mut self) {
        let mode = self.config.mode;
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
                mode.windows_literal_backslashes(),
                mode.powershell_backtick_escape(),
                mode.single_quote_literal(),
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
/// ANSI-C quoting, comments, file redirections, subshells, newlines, and unclosed quotes.
pub(super) fn tokenize_and_split(
    input: &str,
    config: ParseConfig,
) -> (Vec<Vec<String>>, Vec<String>, bool) {
    let chars: Vec<char> = input.chars().collect();
    let mut state = TokenizerState::new(&chars, config);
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
