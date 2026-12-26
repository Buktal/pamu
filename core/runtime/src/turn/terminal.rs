//! Single-pass `vte` ANSI parser and UTF-8-safe bounded truncation helpers for tool/command output.
//! Normalizes carriage returns, backspaces, CSI line erasures, and chunk-split escape sequences
//! into structured `AnsiSpan` segments enforcing ADR 0004 size bounds without color bleed.

use vte::{Params, Parser, Perform};

use crate::model::AnsiSpan;

/// Maximum retained plain-text UTF-8 bytes for normalized tool/command streaming output (64 KiB tail-kept).
pub const MAX_TOOL_OUTPUT_BYTES: usize = 64 * 1024;

/// Maximum retained bytes for structured tool input/result, reasoning text, and failure details (2 MiB head-kept safety bound).
pub const MAX_STRUCTURED_ITEM_BYTES: usize = 2 * 1024 * 1024;

/// Maximum preview bytes carried inline inside `ThreadSnapshot` for completed tool/reasoning items (4 KiB).
pub const MAX_SNAPSHOT_PREVIEW_BYTES: usize = 4 * 1024;

/// Result returned by `TerminalNormalizer::push` describing how the visible output changed.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct NormalizeDelta {
    pub changed: bool,
    pub replace: bool,
    pub text: String,
    pub spans: Vec<AnsiSpan>,
    pub truncated: bool,
}

/// Represents an ANSI SGR foreground or background color value.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum SgrColor {
    Standard(u8),
    Indexed(u8),
    Rgb(u8, u8, u8),
}

/// Tracks active ANSI SGR styling attributes across streaming chunks and line boundaries.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
struct ActiveSgr {
    bold: bool,
    dim: bool,
    italic: bool,
    underline: bool,
    inverse: bool,
    strikethrough: bool,
    fg: Option<SgrColor>,
    bg: Option<SgrColor>,
}

impl ActiveSgr {
    /// Resets all styling attributes and colors to terminal defaults.
    fn reset(&mut self) {
        *self = Self::default();
    }

    /// Applies one `vte` CSI SGR parameter list (preserving colon subparameters) to the active style state.
    fn apply_vte_params(&mut self, params: &Params) {
        if params.is_empty() {
            self.reset();
            return;
        }
        let groups: Vec<&[u16]> = params.iter().collect();
        if groups.is_empty() {
            self.reset();
            return;
        }
        let mut idx = 0;
        while idx < groups.len() {
            let sub = groups[idx];
            let code = sub.first().copied().unwrap_or(0);
            match code {
                0 => self.reset(),
                1 => self.bold = true,
                2 => self.dim = true,
                3 => self.italic = true,
                4 => {
                    // Colon subparameter `\x1b[4:0m` disables underline; `\x1b[4:1..5m` enables underline styles.
                    self.underline = sub.get(1).copied().unwrap_or(1) != 0;
                }
                7 => self.inverse = true,
                9 => self.strikethrough = true,
                22 => {
                    self.bold = false;
                    self.dim = false;
                }
                23 => self.italic = false,
                24 => self.underline = false,
                27 => self.inverse = false,
                29 => self.strikethrough = false,
                c @ (30..=37 | 90..=97) => self.fg = Some(SgrColor::Standard(c as u8)),
                39 => self.fg = None,
                c @ (40..=47 | 100..=107) => self.bg = Some(SgrColor::Standard(c as u8)),
                49 => self.bg = None,
                38 => {
                    if let Some((color, consumed)) =
                        parse_extended_color_groups(sub, &groups[idx + 1..])
                    {
                        self.fg = Some(color);
                        idx += consumed;
                    }
                }
                48 => {
                    if let Some((color, consumed)) =
                        parse_extended_color_groups(sub, &groups[idx + 1..])
                    {
                        self.bg = Some(color);
                        idx += consumed;
                    }
                }
                _ => {}
            }
            idx += 1;
        }
    }

    /// Projects the active SGR state into an `AnsiSpan` carrying `text` and resolved CSS colors.
    fn to_span(&self, text: String) -> AnsiSpan {
        let mut fg = self.fg.map(color_to_css);
        let mut bg = self.bg.map(color_to_css);
        if self.inverse {
            let next_fg = bg.unwrap_or_else(|| "var(--terminal-background)".into());
            let next_bg = fg.unwrap_or_else(|| "var(--terminal-foreground)".into());
            fg = Some(next_fg);
            bg = Some(next_bg);
        }
        AnsiSpan {
            text,
            fg,
            bg,
            bold: self.bold,
            dim: self.dim,
            italic: self.italic,
            underline: self.underline,
            strikethrough: self.strikethrough,
        }
    }
}

/// Clamps SGR RGB channel components to `0..=255` and constructs `SgrColor::Rgb`.
fn clamp_rgb(r: u16, g: u16, b: u16) -> SgrColor {
    SgrColor::Rgb(r.min(255) as u8, g.min(255) as u8, b.min(255) as u8)
}

/// Parses 256-color (`5;n` / `5:n`) or truecolor (`2;r;g;b` / `2:cs:r:g:b` / `2:r:g:b`) SGR extended colors.
fn parse_extended_color_groups(current: &[u16], following: &[&[u16]]) -> Option<(SgrColor, usize)> {
    // Colon-subparameter form (ITU T.416): e.g. `38:5:n`, `38:2::r:g:b`, or `38:2:r:g:b`.
    if current.len() > 1 {
        let color = match &current[1..] {
            [5, index, ..] => Some(SgrColor::Indexed((*index).min(255) as u8)),
            [2, _colorspace, r, g, b, ..] => Some(clamp_rgb(*r, *g, *b)),
            [2, r, g, b] => Some(clamp_rgb(*r, *g, *b)),
            _ => None,
        };
        return color.map(|c| (c, 0));
    }
    // Semicolon-separated legacy form: `38;5;n` or `38;2;r;g;b`.
    let mode = following.first()?.first().copied()?;
    match mode {
        5 => {
            let index = following.get(1)?.first().copied()?;
            Some((SgrColor::Indexed(index.min(255) as u8), 2))
        }
        2 => {
            let r = following.get(1)?.first().copied()?;
            let g = following.get(2)?.first().copied()?;
            let b = following.get(3)?.first().copied()?;
            Some((clamp_rgb(r, g, b), 4))
        }
        _ => None,
    }
}

/// Maps a standard 16-color index (0..=15) to Pamu's theme-aware `--terminal-ansi-*` CSS variable.
fn standard_palette_var(index: u8) -> &'static str {
    match index {
        0 => "var(--terminal-ansi-black)",
        1 => "var(--terminal-ansi-red)",
        2 => "var(--terminal-ansi-green)",
        3 => "var(--terminal-ansi-yellow)",
        4 => "var(--terminal-ansi-blue)",
        5 => "var(--terminal-ansi-magenta)",
        6 => "var(--terminal-ansi-cyan)",
        7 => "var(--terminal-ansi-white)",
        8 => "var(--terminal-ansi-bright-black)",
        9 => "var(--terminal-ansi-bright-red)",
        10 => "var(--terminal-ansi-bright-green)",
        11 => "var(--terminal-ansi-bright-yellow)",
        12 => "var(--terminal-ansi-bright-blue)",
        13 => "var(--terminal-ansi-bright-magenta)",
        14 => "var(--terminal-ansi-bright-cyan)",
        _ => "var(--terminal-ansi-bright-white)",
    }
}

/// Converts a parsed SGR color into either a theme CSS variable (16-color) or `#rrggbb` (256/truecolor).
fn color_to_css(color: SgrColor) -> String {
    match color {
        SgrColor::Standard(code) => {
            let index = match code {
                30..=37 => code - 30,
                40..=47 => code - 40,
                90..=97 => 8 + (code - 90),
                100..=107 => 8 + (code - 100),
                _ => 7,
            };
            standard_palette_var(index).into()
        }
        SgrColor::Indexed(index) if index < 16 => standard_palette_var(index).into(),
        SgrColor::Indexed(index) if index < 232 => {
            const CUBE: [u8; 6] = [0, 95, 135, 175, 215, 255];
            let n = index - 16;
            let r = CUBE[(n / 36) as usize];
            let g = CUBE[((n % 36) / 6) as usize];
            let b = CUBE[(n % 6) as usize];
            format!("#{r:02x}{g:02x}{b:02x}")
        }
        SgrColor::Indexed(index) => {
            let gray = 8 + (index - 232) * 10;
            format!("#{gray:02x}{gray:02x}{gray:02x}")
        }
        SgrColor::Rgb(r, g, b) => format!("#{r:02x}{g:02x}{b:02x}"),
    }
}

/// Returns whether two spans share identical styling attributes and can be concatenated.
fn same_span_style(left: &AnsiSpan, right: &AnsiSpan) -> bool {
    left.fg == right.fg
        && left.bg == right.bg
        && left.bold == right.bold
        && left.dim == right.dim
        && left.italic == right.italic
        && left.underline == right.underline
        && left.strikethrough == right.strikethrough
}

/// Appends one span into `target`, coalescing adjacent spans that share identical styling.
fn push_coalesced_span(target: &mut Vec<AnsiSpan>, span: AnsiSpan) {
    if span.text.is_empty() {
        return;
    }
    if let Some(last) = target.last_mut()
        && same_span_style(last, &span)
    {
        last.text.push_str(&span.text);
        return;
    }
    target.push(span);
}

/// Appends a slice of spans into `target`, coalescing adjacent identically styled segments.
pub fn append_ansi_spans(target: &mut Vec<AnsiSpan>, incoming: &[AnsiSpan]) {
    for span in incoming {
        push_coalesced_span(target, span.clone());
    }
}

/// Extracts concatenated plain text from a slice of structured `AnsiSpan` segments.
pub fn spans_plain_text(spans: &[AnsiSpan]) -> String {
    let total_len: usize = spans.iter().map(|span| span.text.len()).sum();
    let mut out = String::with_capacity(total_len);
    for span in spans {
        out.push_str(&span.text);
    }
    out
}

/// One rendered character cell in the currently active (uncommitted) terminal line.
#[derive(Clone, Debug, PartialEq, Eq)]
struct StyledCell {
    ch: char,
    sgr: ActiveSgr,
}

/// Internal terminal screen state mutated by `vte::Perform` callbacks during one chunk pass.
#[derive(Clone, Debug)]
struct ScreenState {
    max_bytes: usize,
    committed_spans: Vec<AnsiSpan>,
    committed_bytes: usize,
    current_line: Vec<StyledCell>,
    cursor: usize,
    current_sgr: ActiveSgr,
    pending_cr: bool,
    truncated: bool,
}

impl ScreenState {
    /// Creates an empty screen state bounded to `max_bytes` plain-text tail bytes.
    fn new(max_bytes: usize) -> Self {
        Self {
            max_bytes,
            committed_spans: Vec::new(),
            committed_bytes: 0,
            current_line: Vec::new(),
            cursor: 0,
            current_sgr: ActiveSgr::default(),
            pending_cr: false,
            truncated: false,
        }
    }

    /// Resolves a deferred standalone `\r` into a column-0 cursor reset when the next token is not `\n`.
    fn flush_pending_cr(&mut self, mutated_existing: &mut bool) {
        if self.pending_cr {
            self.pending_cr = false;
            if self.cursor > 0 || !self.current_line.is_empty() {
                self.cursor = 0;
                *mutated_existing = true;
            }
        }
    }

    /// Writes one printable character at the active cursor position, overwriting existing cells if needed.
    fn write_char(&mut self, ch: char, mutated_existing: &mut bool) {
        if self.max_bytes == 0 {
            self.truncated = true;
            *mutated_existing = true;
            return;
        }
        let cell = StyledCell {
            ch,
            sgr: self.current_sgr.clone(),
        };
        if self.cursor < self.current_line.len() {
            if self.current_line[self.cursor] != cell {
                self.current_line[self.cursor] = cell;
                *mutated_existing = true;
            }
        } else {
            self.current_line.push(cell);
        }
        self.cursor += 1;
        // Amortized O(1) bound on newline-free lines to prevent multi-MB StyledCell amplification.
        let high_water = self.max_bytes.saturating_mul(2).max(1);
        if self.current_line.len() >= high_water {
            let drop_count = self.current_line.len() - self.max_bytes;
            self.current_line.drain(..drop_count);
            self.cursor = self.cursor.saturating_sub(drop_count);
            self.committed_spans.clear();
            self.committed_bytes = 0;
            self.truncated = true;
            *mutated_existing = true;
        }
    }

    /// Commits `current_line` plus a newline into `committed_spans` and enforces `max_bytes`.
    fn commit_current_line(&mut self) {
        append_cells_as_spans(&mut self.committed_spans, &self.current_line);
        push_coalesced_span(
            &mut self.committed_spans,
            AnsiSpan {
                text: "\n".into(),
                ..AnsiSpan::default()
            },
        );
        self.committed_bytes += self
            .current_line
            .iter()
            .map(|cell| cell.ch.len_utf8())
            .sum::<usize>()
            + 1;
        self.current_line.clear();
        self.cursor = 0;

        if self.committed_bytes > self.max_bytes {
            let (trimmed, did_truncate) =
                truncate_spans_tail(&self.committed_spans, self.max_bytes);
            self.committed_bytes = trimmed.iter().map(|s| s.text.len()).sum();
            self.committed_spans = trimmed;
            self.truncated |= did_truncate;
        }
    }

    /// Returns the exact UTF-8 byte length of `current_line`.
    fn current_line_bytes(&self) -> usize {
        self.current_line
            .iter()
            .map(|cell| cell.ch.len_utf8())
            .sum()
    }

    /// Renders `committed_spans + current_line` while enforcing `max_bytes` even on newline-free lines.
    fn render_and_enforce_bound(&mut self) -> Vec<AnsiSpan> {
        let mut full = self.committed_spans.clone();
        append_cells_as_spans(&mut full, &self.current_line);
        let total_bytes: usize = full.iter().map(|span| span.text.len()).sum();
        if total_bytes > self.max_bytes {
            let (trimmed, did_truncate) = truncate_spans_tail(&full, self.max_bytes);
            self.truncated |= did_truncate;
            if self.current_line_bytes() > self.max_bytes {
                self.committed_bytes = trimmed.iter().map(|s| s.text.len()).sum();
                self.committed_spans = trimmed.clone();
                self.current_line.clear();
                self.cursor = 0;
            }
            return trimmed;
        }
        full
    }
}

/// Converts styled cells into coalesced `AnsiSpan` segments appended to `out`.
fn append_cells_as_spans(out: &mut Vec<AnsiSpan>, cells: &[StyledCell]) {
    let mut idx = 0;
    while idx < cells.len() {
        let style = &cells[idx].sgr;
        let mut run = String::new();
        while idx < cells.len() && cells[idx].sgr == *style {
            run.push(cells[idx].ch);
            idx += 1;
        }
        push_coalesced_span(out, style.to_span(run));
    }
}

/// Short-lived `vte::Perform` adapter forwarding parsed control codes and printable characters into `ScreenState`.
struct TerminalPerformer<'a> {
    screen: &'a mut ScreenState,
    mutated_existing: bool,
}

impl Perform for TerminalPerformer<'_> {
    /// Writes one decoded UTF-8 printable character into the active line buffer.
    fn print(&mut self, c: char) {
        self.screen.flush_pending_cr(&mut self.mutated_existing);
        self.screen.write_char(c, &mut self.mutated_existing);
    }

    /// Handles C0 control characters (`\r`, `\n`, `\t`, `\x08` backspace).
    fn execute(&mut self, byte: u8) {
        match byte {
            b'\r' => {
                if self.screen.pending_cr {
                    self.screen.cursor = 0;
                }
                self.screen.pending_cr = true;
            }
            b'\n' => {
                self.screen.pending_cr = false;
                self.screen.commit_current_line();
            }
            0x08 => {
                self.screen.flush_pending_cr(&mut self.mutated_existing);
                if self.screen.cursor > 0 {
                    self.screen.cursor -= 1;
                    self.mutated_existing = true;
                }
            }
            b'\t' => {
                self.screen.flush_pending_cr(&mut self.mutated_existing);
                self.screen.write_char('\t', &mut self.mutated_existing);
            }
            _ => {}
        }
    }

    /// Handles CSI sequences (`m` SGR styling, `K` erase in line, `G` horizontal cursor).
    fn csi_dispatch(&mut self, params: &Params, intermediates: &[u8], ignore: bool, action: char) {
        if ignore {
            return;
        }
        self.screen.flush_pending_cr(&mut self.mutated_existing);
        match action {
            'm' if intermediates.is_empty() => {
                self.screen.current_sgr.apply_vte_params(params);
            }
            'K' if intermediates.is_empty() => {
                let mode = params
                    .iter()
                    .next()
                    .and_then(|sub| sub.first().copied())
                    .unwrap_or(0);
                match mode {
                    0 => {
                        if self.screen.cursor < self.screen.current_line.len() {
                            self.screen.current_line.truncate(self.screen.cursor);
                            self.mutated_existing = true;
                        }
                    }
                    1 => {
                        let end = self.screen.cursor.min(self.screen.current_line.len());
                        for cell in &mut self.screen.current_line[..end] {
                            *cell = StyledCell {
                                ch: ' ',
                                sgr: ActiveSgr::default(),
                            };
                        }
                        if end > 0 {
                            self.mutated_existing = true;
                        }
                    }
                    2 => {
                        if !self.screen.current_line.is_empty() {
                            self.screen.current_line.clear();
                            self.mutated_existing = true;
                        }
                        self.screen.cursor = 0;
                    }
                    _ => {}
                }
            }
            'G' if intermediates.is_empty() => {
                // Clamp CSI G column to prevent 8-byte `CSI 65535 G` memory amplification.
                const MAX_TERMINAL_LINE_COLS: usize = 4_096;
                let raw_col = params
                    .iter()
                    .next()
                    .and_then(|sub| sub.first().copied())
                    .unwrap_or(1);
                let col = usize::from(raw_col)
                    .saturating_sub(1)
                    .min(MAX_TERMINAL_LINE_COLS);
                if col > self.screen.current_line.len() {
                    self.screen.current_line.resize(
                        col,
                        StyledCell {
                            ch: ' ',
                            sgr: ActiveSgr::default(),
                        },
                    );
                }
                if col != self.screen.cursor {
                    self.screen.cursor = col;
                    self.mutated_existing = true;
                }
            }
            _ => {}
        }
    }
}

/// Stateful single-pass `vte` terminal output normalizer for one streaming tool call.
pub struct TerminalNormalizer {
    parser: Parser,
    screen: ScreenState,
    last_rendered_spans: Vec<AnsiSpan>,
    last_rendered_text: String,
}

impl std::fmt::Debug for TerminalNormalizer {
    /// Formats the normalizer without requiring `vte::Parser: Debug`.
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("TerminalNormalizer")
            .field("screen", &self.screen)
            .field("last_rendered_spans", &self.last_rendered_spans)
            .finish()
    }
}

impl Default for TerminalNormalizer {
    /// Creates a terminal normalizer enforcing the default 64 KiB plain-text tail bound.
    fn default() -> Self {
        Self::new(MAX_TOOL_OUTPUT_BYTES)
    }
}

impl TerminalNormalizer {
    /// Creates a terminal normalizer with an explicit maximum retained plain-text byte length.
    pub fn new(max_bytes: usize) -> Self {
        Self {
            parser: Parser::new(),
            screen: ScreenState::new(max_bytes),
            last_rendered_spans: Vec::new(),
            last_rendered_text: String::new(),
        }
    }

    /// Returns the current normalized plain-text output (guaranteed valid UTF-8 and `<= max_bytes`).
    pub fn output(&self) -> &str {
        &self.last_rendered_text
    }

    /// Returns the current structured `AnsiSpan` segments matching `output()`.
    pub fn spans(&self) -> &[AnsiSpan] {
        &self.last_rendered_spans
    }

    /// Returns whether tail truncation has discarded earlier output bytes.
    pub fn is_truncated(&self) -> bool {
        self.screen.truncated
    }

    /// Feeds one raw streaming chunk through `vte` and returns a structured append or replace delta.
    pub fn push(&mut self, chunk: &str) -> NormalizeDelta {
        if chunk.is_empty() {
            return NormalizeDelta {
                changed: false,
                replace: false,
                text: String::new(),
                spans: Vec::new(),
                truncated: self.screen.truncated,
            };
        }

        let prev_rendered_bytes = self.last_rendered_text.len();
        let prev_line_len = self.screen.current_line.len();

        let mut performer = TerminalPerformer {
            screen: &mut self.screen,
            mutated_existing: false,
        };
        self.parser.advance(&mut performer, chunk.as_bytes());
        let mutated_existing = performer.mutated_existing;

        // O(chunk) fast path applies only while never truncated and no existing cells were overwritten.
        if !mutated_existing
            && !self.screen.truncated
            && let Some(delta) = self.try_fast_append(prev_rendered_bytes, prev_line_len)
        {
            return delta;
        }

        let next_spans = self.screen.render_and_enforce_bound();
        if next_spans == self.last_rendered_spans {
            return NormalizeDelta {
                changed: false,
                replace: false,
                text: String::new(),
                spans: Vec::new(),
                truncated: self.screen.truncated,
            };
        }

        let next_text = spans_plain_text(&next_spans);
        let prev_len = self.last_rendered_text.len();
        let append_suffix = if !mutated_existing
            && next_text.len() >= prev_len
            && next_text.starts_with(&self.last_rendered_text)
        {
            extract_appended_spans(&self.last_rendered_spans, &next_spans)
        } else {
            None
        };

        let delta = if let Some(added_spans) = append_suffix {
            NormalizeDelta {
                changed: true,
                replace: false,
                text: next_text[prev_len..].to_string(),
                spans: added_spans,
                truncated: self.screen.truncated,
            }
        } else {
            NormalizeDelta {
                changed: true,
                replace: true,
                text: next_text.clone(),
                spans: next_spans.clone(),
                truncated: self.screen.truncated,
            }
        };

        self.last_rendered_spans = next_spans;
        self.last_rendered_text = next_text;
        delta
    }

    /// Computes an O(chunk) pure-append delta when the untruncated buffer stays within `max_bytes`.
    fn try_fast_append(
        &mut self,
        prev_rendered_bytes: usize,
        prev_line_len: usize,
    ) -> Option<NormalizeDelta> {
        let total_bytes = self.screen.committed_bytes + self.screen.current_line_bytes();
        if total_bytes > self.screen.max_bytes {
            return None;
        }
        if total_bytes == prev_rendered_bytes {
            return Some(NormalizeDelta {
                changed: false,
                replace: false,
                text: String::new(),
                spans: Vec::new(),
                truncated: false,
            });
        }
        let mut added_spans = Vec::new();
        if self.screen.committed_bytes > prev_rendered_bytes {
            let tail_committed = self.screen.committed_bytes - prev_rendered_bytes;
            let (sliced, _) = truncate_spans_tail(&self.screen.committed_spans, tail_committed);
            added_spans = sliced;
            append_cells_as_spans(&mut added_spans, &self.screen.current_line);
        } else {
            append_cells_as_spans(&mut added_spans, &self.screen.current_line[prev_line_len..]);
        }
        let added_text = spans_plain_text(&added_spans);
        for span in &added_spans {
            push_coalesced_span(&mut self.last_rendered_spans, span.clone());
        }
        self.last_rendered_text.push_str(&added_text);
        Some(NormalizeDelta {
            changed: true,
            replace: false,
            text: added_text,
            spans: added_spans,
            truncated: false,
        })
    }
}

/// Computes the pure-append span suffix when `next` extends `prev` without modifying prior styled characters.
fn extract_appended_spans(prev: &[AnsiSpan], next: &[AnsiSpan]) -> Option<Vec<AnsiSpan>> {
    if prev.is_empty() {
        return Some(next.to_vec());
    }
    if next.len() < prev.len() {
        return None;
    }
    let last_idx = prev.len() - 1;
    if prev[..last_idx] != next[..last_idx] {
        return None;
    }
    let prev_last = &prev[last_idx];
    let next_at_last = &next[last_idx];
    if !same_span_style(prev_last, next_at_last) || !next_at_last.text.starts_with(&prev_last.text)
    {
        return None;
    }
    let mut suffix = Vec::new();
    if next_at_last.text.len() > prev_last.text.len() {
        let mut partial = next_at_last.clone();
        partial.text = next_at_last.text[prev_last.text.len()..].to_string();
        suffix.push(partial);
    }
    suffix.extend_from_slice(&next[prev.len()..]);
    Some(suffix)
}

/// Truncates `text` to at most `max_bytes` from the start on a valid UTF-8 character boundary.
/// Returns `(truncated_string, did_truncate)`.
pub fn truncate_utf8_head(text: &str, max_bytes: usize) -> (String, bool) {
    if text.len() <= max_bytes {
        return (text.to_string(), false);
    }
    let end = text.floor_char_boundary(max_bytes);
    (text[..end].to_string(), true)
}

/// Truncates an optional string to at most `max_bytes` from the start on a UTF-8 character boundary.
pub fn truncate_optional_head(value: Option<&str>, max_bytes: usize) -> (Option<String>, bool) {
    match value {
        Some(text) => {
            let (bounded, truncated) = truncate_utf8_head(text, max_bytes);
            (Some(bounded), truncated)
        }
        None => (None, false),
    }
}

/// Truncates structured `AnsiSpan` segments to at most `max_bytes` plain-text UTF-8 bytes from the tail.
/// Preserves exact styling of every surviving segment without color bleed or escape-sequence splits.
pub fn truncate_spans_tail(spans: &[AnsiSpan], max_bytes: usize) -> (Vec<AnsiSpan>, bool) {
    let total_bytes: usize = spans.iter().map(|span| span.text.len()).sum();
    if total_bytes <= max_bytes {
        return (spans.to_vec(), false);
    }
    if max_bytes == 0 {
        return (Vec::new(), true);
    }

    let mut to_drop = total_bytes - max_bytes;
    let mut kept = Vec::new();
    for span in spans {
        if to_drop == 0 {
            kept.push(span.clone());
            continue;
        }
        if span.text.len() <= to_drop {
            to_drop -= span.text.len();
            continue;
        }
        let cut = span.text.ceil_char_boundary(to_drop);
        to_drop = 0;
        if cut < span.text.len() {
            let mut trimmed = span.clone();
            trimmed.text = span.text[cut..].to_string();
            kept.push(trimmed);
        }
    }
    (kept, true)
}

/// Normalizes a complete terminal output string in one shot using the default 64 KiB tail bound.
pub fn normalize_terminal_output(raw: &str) -> (String, Vec<AnsiSpan>, bool) {
    let mut normalizer = TerminalNormalizer::default();
    normalizer.push(raw);
    (
        normalizer.output().to_string(),
        normalizer.spans().to_vec(),
        normalizer.is_truncated(),
    )
}
