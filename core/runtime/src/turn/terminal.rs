//! Pure terminal output normalizer and UTF-8/ANSI-safe bounded truncation helpers.
//! Normalizes carriage returns, backspaces, CSI line erasures, and split escape sequences
//! across streaming chunks while enforcing ADR 0004 size bounds without color bleed.

/// Maximum retained bytes for normalized tool/command streaming output (64 KiB tail-kept).
pub const MAX_TOOL_OUTPUT_BYTES: usize = 64 * 1024;

/// Maximum retained bytes for structured tool input/result, reasoning text, and failure details (32 KiB head-kept).
pub const MAX_STRUCTURED_ITEM_BYTES: usize = 32 * 1024;

/// Maximum preview bytes carried inline inside `ThreadSnapshot` for completed tool/reasoning items (4 KiB).
pub const MAX_SNAPSHOT_PREVIEW_BYTES: usize = 4 * 1024;

/// Maximum buffered bytes for an incomplete ANSI escape sequence before dropping it as malformed.
pub(super) const MAX_PENDING_ESCAPE_BYTES: usize = 256;

/// Result returned by `TerminalNormalizer::push` describing how the visible buffer changed.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct NormalizeDelta {
    pub changed: bool,
    pub replace: bool,
    pub text: String,
    pub truncated: bool,
}

/// Represents an ANSI SGR foreground or background color value.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum SgrColor {
    Standard(u8),
    Indexed(u8),
    Rgb(u8, u8, u8),
}

/// Tracks active ANSI SGR styling attributes across lines and truncation boundaries.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
struct ActiveSgr {
    bold: bool,
    dim: bool,
    italic: bool,
    underline: bool,
    blink: bool,
    inverse: bool,
    hidden: bool,
    strikethrough: bool,
    fg: Option<SgrColor>,
    bg: Option<SgrColor>,
}

impl ActiveSgr {
    /// Returns true when no styling attributes or colors are currently active.
    fn is_empty(&self) -> bool {
        *self == Self::default()
    }

    /// Resets all styling attributes and colors to terminal defaults.
    fn reset(&mut self) {
        *self = Self::default();
    }

    /// Applies one SGR parameter slice (the numeric body of `ESC[...m`) to the active state.
    fn apply_params(&mut self, params_str: &str) {
        if params_str.is_empty() {
            self.reset();
            return;
        }
        let params: Vec<u16> = params_str
            .split(';')
            .map(|part| {
                if part.is_empty() {
                    0
                } else {
                    part.parse::<u16>().unwrap_or(0)
                }
            })
            .collect();
        let mut idx = 0;
        while idx < params.len() {
            match params[idx] {
                0 => self.reset(),
                1 => self.bold = true,
                2 => self.dim = true,
                3 => self.italic = true,
                4 => self.underline = true,
                5 | 6 => self.blink = true,
                7 => self.inverse = true,
                8 => self.hidden = true,
                9 => self.strikethrough = true,
                22 => {
                    self.bold = false;
                    self.dim = false;
                }
                23 => self.italic = false,
                24 => self.underline = false,
                25 => self.blink = false,
                27 => self.inverse = false,
                28 => self.hidden = false,
                29 => self.strikethrough = false,
                code @ (30..=37 | 90..=97) => self.fg = Some(SgrColor::Standard(code as u8)),
                39 => self.fg = None,
                code @ (40..=47 | 100..=107) => self.bg = Some(SgrColor::Standard(code as u8)),
                49 => self.bg = None,
                38 => {
                    if let Some((color, consumed)) = parse_extended_color(&params[idx + 1..]) {
                        self.fg = Some(color);
                        idx += consumed;
                    }
                }
                48 => {
                    if let Some((color, consumed)) = parse_extended_color(&params[idx + 1..]) {
                        self.bg = Some(color);
                        idx += consumed;
                    }
                }
                _ => {}
            }
            idx += 1;
        }
    }

    /// Encodes the active styling as a minimal standalone SGR sequence, or empty when default.
    fn to_ansi_prefix(&self) -> String {
        if self.is_empty() {
            return String::new();
        }
        let mut codes: Vec<String> = Vec::new();
        if self.bold {
            codes.push("1".into());
        }
        if self.dim {
            codes.push("2".into());
        }
        if self.italic {
            codes.push("3".into());
        }
        if self.underline {
            codes.push("4".into());
        }
        if self.blink {
            codes.push("5".into());
        }
        if self.inverse {
            codes.push("7".into());
        }
        if self.hidden {
            codes.push("8".into());
        }
        if self.strikethrough {
            codes.push("9".into());
        }
        if let Some(fg) = self.fg {
            push_color_codes(&mut codes, fg, false);
        }
        if let Some(bg) = self.bg {
            push_color_codes(&mut codes, bg, true);
        }
        format!("\x1b[{}m", codes.join(";"))
    }

    /// Emits a compact ANSI transition sequence from `previous` styling to `self`.
    fn transition_from(&self, previous: &Self) -> String {
        if self == previous {
            return String::new();
        }
        if self.is_empty() {
            return "\x1b[0m".into();
        }
        if previous.is_empty() {
            return self.to_ansi_prefix();
        }
        let mut prefix = self.to_ansi_prefix();
        // Reset first when any previously enabled attribute/color was turned off so styles never bleed.
        let needs_reset = (previous.bold && !self.bold)
            || (previous.dim && !self.dim)
            || (previous.italic && !self.italic)
            || (previous.underline && !self.underline)
            || (previous.blink && !self.blink)
            || (previous.inverse && !self.inverse)
            || (previous.hidden && !self.hidden)
            || (previous.strikethrough && !self.strikethrough)
            || (previous.fg.is_some() && self.fg.is_none())
            || (previous.bg.is_some() && self.bg.is_none());
        if needs_reset {
            prefix.insert_str(0, "\x1b[0m");
        }
        prefix
    }
}

/// Parses a 256-color (`5;n`) or truecolor (`2;r;g;b`) SGR extended color tail.
fn parse_extended_color(rest: &[u16]) -> Option<(SgrColor, usize)> {
    match rest {
        [5, index, ..] => Some((SgrColor::Indexed((*index).min(255) as u8), 2)),
        [2, r, g, b, ..] => Some((
            SgrColor::Rgb(
                (*r).min(255) as u8,
                (*g).min(255) as u8,
                (*b).min(255) as u8,
            ),
            4,
        )),
        _ => None,
    }
}

/// Appends SGR numeric codes representing a foreground or background color.
fn push_color_codes(codes: &mut Vec<String>, color: SgrColor, background: bool) {
    match color {
        SgrColor::Standard(code) => codes.push(code.to_string()),
        SgrColor::Indexed(index) => {
            codes.push(if background { "48" } else { "38" }.into());
            codes.push("5".into());
            codes.push(index.to_string());
        }
        SgrColor::Rgb(r, g, b) => {
            codes.push(if background { "48" } else { "38" }.into());
            codes.push("2".into());
            codes.push(r.to_string());
            codes.push(g.to_string());
            codes.push(b.to_string());
        }
    }
}

/// One rendered character cell in the currently active (uncommitted) terminal line.
#[derive(Clone, Debug, PartialEq, Eq)]
struct StyledCell {
    ch: char,
    sgr: ActiveSgr,
}

/// Stateful pure-Rust terminal output normalizer for a single streaming tool call.
/// Keeps completed lines as an ANSI string and models the active line as styled cells
/// so `\r`, `\b`, CSI `K`, CSI `G`, and chunk-split escape sequences normalize accurately.
#[derive(Clone, Debug)]
pub struct TerminalNormalizer {
    max_bytes: usize,
    committed: String,
    committed_end_sgr: ActiveSgr,
    current_line: Vec<StyledCell>,
    cursor: usize,
    current_sgr: ActiveSgr,
    pending_cr: bool,
    pending_escape: String,
    truncated: bool,
    last_rendered: String,
}

impl Default for TerminalNormalizer {
    /// Creates a terminal normalizer enforcing the default 64 KiB tail bound.
    fn default() -> Self {
        Self::new(MAX_TOOL_OUTPUT_BYTES)
    }
}

impl TerminalNormalizer {
    /// Creates a terminal normalizer with an explicit maximum retained byte length.
    pub fn new(max_bytes: usize) -> Self {
        Self {
            max_bytes,
            committed: String::new(),
            committed_end_sgr: ActiveSgr::default(),
            current_line: Vec::new(),
            cursor: 0,
            current_sgr: ActiveSgr::default(),
            pending_cr: false,
            pending_escape: String::new(),
            truncated: false,
            last_rendered: String::new(),
        }
    }

    /// Returns the current normalized output, guaranteed to be valid UTF-8 and at most `max_bytes`.
    pub fn output(&self) -> &str {
        &self.last_rendered
    }

    /// Returns whether tail truncation has discarded earlier output bytes.
    pub fn is_truncated(&self) -> bool {
        self.truncated
    }

    /// Feeds a raw streaming chunk, normalizing control sequences and enforcing the tail bound.
    pub fn push(&mut self, chunk: &str) -> NormalizeDelta {
        if chunk.is_empty() {
            return NormalizeDelta {
                changed: false,
                replace: false,
                text: String::new(),
                truncated: self.truncated,
            };
        }

        let mut combined = String::with_capacity(self.pending_escape.len() + chunk.len());
        combined.push_str(&self.pending_escape);
        self.pending_escape.clear();
        combined.push_str(chunk);

        let bytes = combined.as_bytes();
        let mut idx = 0;
        let mut mutated_existing = false;

        while idx < bytes.len() {
            let byte = bytes[idx];
            if byte == 0x1b {
                match parse_escape_sequence(&combined[idx..]) {
                    EscapeParse::Incomplete => {
                        let tail = &combined[idx..];
                        if tail.len() <= MAX_PENDING_ESCAPE_BYTES {
                            self.pending_escape.push_str(tail);
                        }
                        break;
                    }
                    EscapeParse::Csi {
                        params,
                        final_byte,
                        len,
                    } => {
                        self.flush_pending_cr(&mut mutated_existing);
                        self.apply_csi(params, final_byte, &mut mutated_existing);
                        idx += len;
                        continue;
                    }
                    EscapeParse::Ignore { len } => {
                        idx += len;
                        continue;
                    }
                }
            }

            if byte == b'\r' {
                if self.pending_cr {
                    self.cursor = 0;
                }
                self.pending_cr = true;
                idx += 1;
                continue;
            }

            if byte == b'\n' {
                // Consume a preceding `\r` as CRLF rather than a carriage-return overwrite.
                self.pending_cr = false;
                self.commit_current_line();
                idx += 1;
                continue;
            }

            if byte == 0x08 {
                self.flush_pending_cr(&mut mutated_existing);
                if self.cursor > 0 {
                    self.cursor -= 1;
                    mutated_existing = true;
                }
                idx += 1;
                continue;
            }

            if byte < 0x20 && byte != b'\t' {
                idx += 1;
                continue;
            }

            let ch = combined[idx..].chars().next().unwrap();
            idx += ch.len_utf8();
            self.flush_pending_cr(&mut mutated_existing);
            self.write_char(ch, &mut mutated_existing);
        }

        let prev_len = self.last_rendered.len();
        let rendered = self.render_and_enforce_bound();
        if rendered == self.last_rendered {
            return NormalizeDelta {
                changed: false,
                replace: false,
                text: String::new(),
                truncated: self.truncated,
            };
        }

        let is_pure_append = !mutated_existing
            && rendered.len() >= prev_len
            && rendered.starts_with(&self.last_rendered);
        let delta = if is_pure_append {
            let suffix = rendered[prev_len..].to_string();
            NormalizeDelta {
                changed: true,
                replace: false,
                text: suffix,
                truncated: self.truncated,
            }
        } else {
            NormalizeDelta {
                changed: true,
                replace: true,
                text: rendered.clone(),
                truncated: self.truncated,
            }
        };
        self.last_rendered = rendered;
        delta
    }

    /// Resolves a deferred standalone `\r` into a cursor-to-column-0 reset when the next token is not `\n`.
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
    }

    /// Applies a parsed CSI sequence (`m` SGR, `K` erase in line, `G` horizontal cursor).
    fn apply_csi(&mut self, params: &str, final_byte: u8, mutated_existing: &mut bool) {
        match final_byte {
            b'm' => {
                // Ignore private-mode prefixes such as `ESC[?m` while applying standard SGR codes.
                if !params.starts_with('?') && !params.starts_with('>') {
                    self.current_sgr.apply_params(params);
                }
            }
            b'K' => {
                let mode = params.parse::<u16>().unwrap_or(0);
                match mode {
                    0 => {
                        if self.cursor < self.current_line.len() {
                            self.current_line.truncate(self.cursor);
                            *mutated_existing = true;
                        }
                    }
                    1 => {
                        let end = self.cursor.min(self.current_line.len());
                        for cell in &mut self.current_line[..end] {
                            *cell = StyledCell {
                                ch: ' ',
                                sgr: ActiveSgr::default(),
                            };
                        }
                        if end > 0 {
                            *mutated_existing = true;
                        }
                    }
                    2 => {
                        if !self.current_line.is_empty() {
                            self.current_line.clear();
                            *mutated_existing = true;
                        }
                        self.cursor = 0;
                    }
                    _ => {}
                }
            }
            b'G' => {
                let col = params.parse::<usize>().unwrap_or(1).saturating_sub(1);
                if col > self.current_line.len() {
                    self.current_line.resize(
                        col,
                        StyledCell {
                            ch: ' ',
                            sgr: ActiveSgr::default(),
                        },
                    );
                }
                if col != self.cursor {
                    self.cursor = col;
                    *mutated_existing = true;
                }
            }
            _ => {}
        }
    }

    /// Flushes `current_line` plus a newline into `committed` and resets the active line buffer.
    fn commit_current_line(&mut self) {
        let mut sgr = self.committed_end_sgr.clone();
        render_cells_into(&mut self.committed, &self.current_line, &mut sgr);
        // Preserve trailing SGR resets (e.g. `\x1b[0m\n`) so subsequent lines or renderers never inherit stale colors.
        if self.current_sgr.is_empty() && !sgr.is_empty() {
            self.committed.push_str("\x1b[0m");
            sgr.reset();
        }
        self.committed.push('\n');
        self.committed_end_sgr = sgr;
        self.current_line.clear();
        self.cursor = 0;
        self.trim_committed_buffer();
    }

    /// Trims `committed` to `max_bytes` so memory stays bounded during long-running commands.
    fn trim_committed_buffer(&mut self) {
        if self.committed.len() > self.max_bytes {
            let (trimmed, did_truncate) = truncate_ansi_tail(&self.committed, self.max_bytes);
            self.committed = trimmed;
            self.truncated |= did_truncate;
        }
    }

    /// Renders `committed + current_line`, enforcing `max_bytes` even on newline-free long lines.
    fn render_and_enforce_bound(&mut self) -> String {
        let mut full = String::with_capacity(self.committed.len() + self.current_line.len() + 16);
        full.push_str(&self.committed);
        let mut sgr = self.committed_end_sgr.clone();
        render_cells_into(&mut full, &self.current_line, &mut sgr);
        if self.current_sgr.is_empty() && !sgr.is_empty() {
            full.push_str("\x1b[0m");
            sgr.reset();
        }
        if full.len() > self.max_bytes {
            // If an unbounded single line exceeds max_bytes, compact committed/current_line cleanly.
            let (trimmed, did_truncate) = truncate_ansi_tail(&full, self.max_bytes);
            self.truncated |= did_truncate;
            if self.current_line.len() > self.max_bytes {
                // Keep committed at the trimmed tail and reset current_line to avoid unbounded cell growth.
                self.committed = trimmed.clone();
                self.committed_end_sgr = sgr;
                self.current_line.clear();
                self.cursor = 0;
            }
            return trimmed;
        }
        full
    }
}

/// Renders styled cells into `out`, emitting minimal ANSI SGR transitions relative to `active_sgr`.
fn render_cells_into(out: &mut String, cells: &[StyledCell], active_sgr: &mut ActiveSgr) {
    for cell in cells {
        if cell.sgr != *active_sgr {
            out.push_str(&cell.sgr.transition_from(active_sgr));
            *active_sgr = cell.sgr.clone();
        }
        out.push(cell.ch);
    }
}

/// Outcome of scanning an ANSI escape sequence at the start of a string slice.
enum EscapeParse<'a> {
    Incomplete,
    Csi {
        params: &'a str,
        final_byte: u8,
        len: usize,
    },
    Ignore {
        len: usize,
    },
}

/// Parses one ANSI escape sequence starting at `slice` (which must begin with `0x1b`).
fn parse_escape_sequence(slice: &str) -> EscapeParse<'_> {
    let bytes = slice.as_bytes();
    if bytes.len() < 2 {
        return EscapeParse::Incomplete;
    }
    match bytes[1] {
        b'[' => {
            // CSI: ESC [ <param/intermediate bytes 0x20..=0x3F>* <final byte 0x40..=0x7E>
            for (offset, &b) in bytes.iter().enumerate().skip(2) {
                if (0x40..=0x7E).contains(&b) {
                    return EscapeParse::Csi {
                        params: &slice[2..offset],
                        final_byte: b,
                        len: offset + 1,
                    };
                }
                if !(0x20..=0x3F).contains(&b) {
                    // Stop before the unexpected byte so a leading multi-byte UTF-8 character is never split.
                    return EscapeParse::Ignore { len: offset };
                }
            }
            EscapeParse::Incomplete
        }
        b']' => {
            // OSC: ESC ] ... (BEL | ESC \)
            let mut idx = 2;
            while idx < bytes.len() {
                if bytes[idx] == 0x07 {
                    return EscapeParse::Ignore { len: idx + 1 };
                }
                if bytes[idx] == 0x1b {
                    if idx + 1 >= bytes.len() {
                        return EscapeParse::Incomplete;
                    }
                    if bytes[idx + 1] == b'\\' {
                        return EscapeParse::Ignore { len: idx + 2 };
                    }
                }
                idx += 1;
            }
            EscapeParse::Incomplete
        }
        // Two-byte escape sequences (e.g. ESC =, ESC >, ESC M).
        0x20..=0x7E => EscapeParse::Ignore { len: 2 },
        _ => EscapeParse::Ignore { len: 1 },
    }
}

/// Truncates `text` to at most `max_bytes` from the start on a valid UTF-8 character boundary.
/// Returns `(truncated_string, did_truncate)`.
pub fn truncate_utf8_head(text: &str, max_bytes: usize) -> (String, bool) {
    if text.len() <= max_bytes {
        return (text.to_string(), false);
    }
    let mut end = max_bytes;
    while end > 0 && !text.is_char_boundary(end) {
        end -= 1;
    }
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

/// Truncates an ANSI string to at most `max_bytes` from the tail on a UTF-8 and escape boundary,
/// prepending the active SGR style state discarded before the cut point so colors never bleed.
pub fn truncate_ansi_tail(text: &str, max_bytes: usize) -> (String, bool) {
    if text.len() <= max_bytes {
        return (text.to_string(), false);
    }
    if max_bytes == 0 {
        return (String::new(), true);
    }

    let bytes = text.as_bytes();
    let mut idx = 0;
    let mut sgr = ActiveSgr::default();

    while idx < bytes.len() {
        let prefix = sgr.to_ansi_prefix();
        let remaining = bytes.len() - idx;
        if prefix.len() + remaining <= max_bytes {
            let mut result = String::with_capacity(prefix.len() + remaining);
            result.push_str(&prefix);
            result.push_str(&text[idx..]);
            return (result, true);
        }

        if bytes[idx] == 0x1b {
            match parse_escape_sequence(&text[idx..]) {
                EscapeParse::Csi {
                    params,
                    final_byte,
                    len,
                } => {
                    if final_byte == b'm' && !params.starts_with('?') && !params.starts_with('>') {
                        sgr.apply_params(params);
                    }
                    idx += len;
                    continue;
                }
                EscapeParse::Ignore { len } => {
                    idx += len;
                    continue;
                }
                EscapeParse::Incomplete => {
                    // Remaining tail is an incomplete escape fragment; drop it cleanly.
                    return (String::new(), true);
                }
            }
        }

        let ch = text[idx..].chars().next().unwrap();
        idx += ch.len_utf8();
    }

    (String::new(), true)
}

/// Normalizes a complete terminal output string in one shot using the default 64 KiB tail bound.
pub fn normalize_terminal_output(raw: &str) -> (String, bool) {
    let mut normalizer = TerminalNormalizer::default();
    normalizer.push(raw);
    (normalizer.output().to_string(), normalizer.is_truncated())
}
