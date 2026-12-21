//! Pure in-memory bounded scrollback ring buffer (10,000 lines or 4 MiB UTF-8, whichever hits first)
//! plus an incremental UTF-8 byte-stream decoder for chunked PTY reads.
//! Front eviction and bounded tail snapshots use the `vte` state machine to align cuts to valid
//! UTF-8 codepoint boundaries and skip any split ANSI/VT escape sequences.

use std::collections::VecDeque;

use vte::{Params, Parser, Perform};

/// Maximum extra bytes scanned past a cut point when skipping an unterminated escape sequence.
const MAX_ESCAPE_SKIP_BYTES: usize = 4096;

/// Incremental UTF-8 decoder that buffers trailing incomplete multi-byte sequences across raw PTY `read()` calls.
#[derive(Default)]
pub(crate) struct IncrementalUtf8Decoder {
    pending: Vec<u8>,
}

impl IncrementalUtf8Decoder {
    /// Decodes `chunk` together with any buffered trailing bytes into valid UTF-8, retaining only
    /// an incomplete trailing sequence (at most 3 bytes) for the next read.
    pub(crate) fn decode(&mut self, chunk: &[u8]) -> String {
        if chunk.is_empty() {
            return String::new();
        }
        self.pending.extend_from_slice(chunk);
        let mut out = String::with_capacity(self.pending.len());
        let mut offset = 0usize;

        while offset < self.pending.len() {
            match std::str::from_utf8(&self.pending[offset..]) {
                Ok(valid) => {
                    out.push_str(valid);
                    offset = self.pending.len();
                    break;
                }
                Err(error) => {
                    let valid_len = error.valid_up_to();
                    if valid_len > 0 {
                        // SAFETY: `from_utf8` proved `offset..offset + valid_len` is valid UTF-8.
                        #[allow(unsafe_code)]
                        let valid = unsafe {
                            std::str::from_utf8_unchecked(&self.pending[offset..offset + valid_len])
                        };
                        out.push_str(valid);
                        offset += valid_len;
                    }
                    match error.error_len() {
                        Some(invalid_len) => {
                            out.push('\u{FFFD}');
                            offset += invalid_len;
                        }
                        None => {
                            // Incomplete UTF-8 multi-byte sequence at the tail; keep for next chunk.
                            break;
                        }
                    }
                }
            }
        }

        if offset > 0 {
            self.pending.drain(..offset);
        }
        out
    }

    /// Flushes any trailing incomplete UTF-8 sequence at EOF as a single replacement character.
    pub(crate) fn finish(&mut self) -> String {
        if self.pending.is_empty() {
            return String::new();
        }
        self.pending.clear();
        "\u{FFFD}".to_string()
    }
}

/// Minimal `vte::Perform` receiver that tracks whether the parser is currently at a clean Ground boundary.
#[derive(Default)]
struct VteBoundaryTracker {
    in_dcs: bool,
    finished_atom: bool,
    executed_byte: Option<u8>,
}

impl Perform for VteBoundaryTracker {
    fn print(&mut self, _c: char) {
        self.finished_atom = true;
    }

    fn execute(&mut self, byte: u8) {
        self.executed_byte = Some(byte);
    }

    fn hook(&mut self, _params: &Params, _intermediates: &[u8], _ignore: bool, _action: char) {
        self.in_dcs = true;
    }

    fn unhook(&mut self) {
        self.in_dcs = false;
        self.finished_atom = true;
    }

    fn osc_dispatch(&mut self, _params: &[&[u8]], _bell_terminated: bool) {
        self.finished_atom = true;
    }

    fn csi_dispatch(
        &mut self,
        _params: &Params,
        _intermediates: &[u8],
        _ignore: bool,
        _action: char,
    ) {
        self.finished_atom = true;
    }

    fn esc_dispatch(&mut self, _intermediates: &[u8], _ignore: bool, _byte: u8) {
        self.finished_atom = true;
    }
}

/// Advances `parser` across `byte` and returns whether the parser remains inside an active escape or UTF-8 sequence.
fn step_vte_boundary(
    parser: &mut Parser,
    tracker: &mut VteBoundaryTracker,
    in_sequence: bool,
    byte: u8,
) -> bool {
    // DEL (0x7F) in Ground is ignored without invoking a `Perform` callback.
    if !in_sequence && byte == 0x7F {
        return false;
    }
    tracker.finished_atom = false;
    tracker.executed_byte = None;
    parser.advance(tracker, &[byte]);
    // Per VT500, C0 controls executed inside an active CSI/OSC sequence do NOT leave the sequence
    // unless CAN (0x18) or SUB (0x1A) explicitly cancels it back to Ground.
    let executed_ground = tracker
        .executed_byte
        .is_some_and(|b| !in_sequence || matches!(b, 0x18 | 0x1A));
    // ESC (0x1B) always transitions the VT500 state machine into Escape, even when exiting OSC/DCS.
    byte == 0x1B || tracker.in_dcs || (!tracker.finished_atom && !executed_ground)
}

/// Pure in-memory bounded UTF-8 scrollback buffer enforcing both line and byte ceilings simultaneously.
/// Never touches disk or SQLite (per ADR 0003 & ADR 0008).
pub struct ScrollbackBuffer {
    bytes: VecDeque<u8>,
    newline_count: usize,
    max_lines: usize,
    max_bytes: usize,
    truncated: bool,
}

impl ScrollbackBuffer {
    /// Creates an empty scrollback buffer enforcing `max_lines` and `max_bytes`.
    pub fn new(max_lines: usize, max_bytes: usize) -> Self {
        Self {
            bytes: VecDeque::new(),
            newline_count: 0,
            max_lines: max_lines.max(1),
            max_bytes,
            truncated: false,
        }
    }

    /// Appends valid UTF-8 output and evicts oldest content whenever line or byte limits are exceeded.
    pub fn push(&mut self, text: &str) {
        if text.is_empty() {
            return;
        }
        if self.max_bytes == 0 {
            self.truncated = true;
            return;
        }
        let raw = text.as_bytes();
        self.newline_count += raw.iter().filter(|&&b| b == b'\n').count();
        self.bytes.extend(raw);
        self.enforce_bounds();
    }

    /// Clears all retained scrollback bytes and resets truncation metadata.
    pub fn clear(&mut self) {
        self.bytes.clear();
        self.newline_count = 0;
        self.truncated = false;
    }

    /// Returns the full retained valid UTF-8 scrollback snapshot and whether earlier history was evicted.
    pub fn snapshot(&self) -> (String, bool) {
        let mut owned = Vec::with_capacity(self.bytes.len());
        let (first, second) = self.bytes.as_slices();
        owned.extend_from_slice(first);
        owned.extend_from_slice(second);
        let text = String::from_utf8(owned)
            .unwrap_or_else(|error| String::from_utf8_lossy(error.as_bytes()).into_owned());
        (text, self.truncated)
    }

    /// Returns a bounded tail snapshot of at most `max_bytes` aligned to valid UTF-8 and `vte` escape boundaries.
    pub fn tail_snapshot(&self, max_bytes: usize) -> (String, bool) {
        if self.bytes.len() <= max_bytes {
            return self.snapshot();
        }
        if max_bytes == 0 {
            return (String::new(), true);
        }

        let target_drop = self.bytes.len() - max_bytes;
        // Look back up to `MAX_ESCAPE_SKIP_BYTES` so `vte` enters any escape sequence that spans `target_drop`.
        let lookback_start = target_drop.saturating_sub(MAX_ESCAPE_SKIP_BYTES);
        let window_len = self.bytes.len() - lookback_start;
        let mut window = Vec::with_capacity(window_len);
        for &byte in self.bytes.iter().skip(lookback_start) {
            window.push(byte);
        }

        // Align the lookback start to a valid UTF-8 codepoint boundary (at most 3 bytes).
        let mut scan_offset = 0usize;
        while scan_offset < window.len() && is_utf8_continuation(window[scan_offset]) {
            scan_offset += 1;
        }

        let min_cut = target_drop - lookback_start;
        let mut parser = Parser::new();
        let mut tracker = VteBoundaryTracker::default();
        let mut in_sequence = false;

        let mut index = scan_offset;
        while index < min_cut {
            in_sequence = step_vte_boundary(&mut parser, &mut tracker, in_sequence, window[index]);
            index += 1;
        }

        let mut skipped = 0usize;
        while in_sequence && index < window.len() && skipped < MAX_ESCAPE_SKIP_BYTES {
            in_sequence = step_vte_boundary(&mut parser, &mut tracker, in_sequence, window[index]);
            index += 1;
            skipped += 1;
        }

        while index < window.len() && is_utf8_continuation(window[index]) {
            index += 1;
        }

        let tail = &window[index..];
        let text = String::from_utf8(tail.to_vec())
            .unwrap_or_else(|error| String::from_utf8_lossy(error.as_bytes()).into_owned());
        (text, true)
    }

    /// Returns the current retained UTF-8 byte length.
    pub fn len_bytes(&self) -> usize {
        self.bytes.len()
    }

    /// Returns the current logical line count (trailing `\n` closes its line without creating an extra blank line).
    pub fn line_count(&self) -> usize {
        if self.bytes.is_empty() {
            return 0;
        }
        if self.bytes.back() == Some(&b'\n') {
            self.newline_count
        } else {
            self.newline_count + 1
        }
    }

    /// Returns whether any earlier output has been evicted due to line or byte limits.
    pub fn truncated(&self) -> bool {
        self.truncated
    }

    /// Enforces both the byte ceiling and logical line ceiling, preserving UTF-8 and escape integrity.
    fn enforce_bounds(&mut self) {
        if self.bytes.len() > self.max_bytes {
            let min_drop = self.bytes.len() - self.max_bytes;
            self.drop_front_safely(min_drop);
        }
        let current_lines = self.line_count();
        if current_lines > self.max_lines {
            let lines_to_drop = current_lines - self.max_lines;
            let drop_len = self.find_nth_newline_end(lines_to_drop);
            if drop_len > 0 {
                self.drop_front_safely(drop_len);
            }
        }
    }

    /// Finds the byte offset immediately after the `n`-th `b'\n'` from the front of the buffer.
    fn find_nth_newline_end(&self, n: usize) -> usize {
        let mut seen = 0usize;
        for (idx, &byte) in self.bytes.iter().enumerate() {
            if byte == b'\n' {
                seen += 1;
                if seen == n {
                    return idx + 1;
                }
            }
        }
        self.bytes.len()
    }

    /// Drops at least `min_drop` bytes from the front, using `vte` to finish any split UTF-8
    /// codepoint or CSI/OSC/DCS/ESC control sequence before resuming replay.
    fn drop_front_safely(&mut self, min_drop: usize) {
        if min_drop == 0 || self.bytes.is_empty() {
            return;
        }
        self.truncated = true;
        let clamped_min = min_drop.min(self.bytes.len());
        let mut parser = Parser::new();
        let mut tracker = VteBoundaryTracker::default();
        let mut in_sequence = false;

        // Advance `vte` across the mandatory dropped prefix.
        for _ in 0..clamped_min {
            if let Some(byte) = self.bytes.pop_front() {
                if byte == b'\n' {
                    self.newline_count = self.newline_count.saturating_sub(1);
                }
                in_sequence = step_vte_boundary(&mut parser, &mut tracker, in_sequence, byte);
            }
        }

        // If the cut landed inside a multi-byte UTF-8 char or escape sequence, consume its tail
        // until `vte` returns to Ground so replayed scrollback starts in a clean terminal state.
        let mut skipped = 0usize;
        while in_sequence && skipped < MAX_ESCAPE_SKIP_BYTES {
            let Some(byte) = self.bytes.pop_front() else {
                break;
            };
            if byte == b'\n' {
                self.newline_count = self.newline_count.saturating_sub(1);
            }
            in_sequence = step_vte_boundary(&mut parser, &mut tracker, in_sequence, byte);
            skipped += 1;
        }

        // Re-align UTF-8 boundary in case an unterminated escape hit `MAX_ESCAPE_SKIP_BYTES`.
        while let Some(&front) = self.bytes.front() {
            if is_utf8_continuation(front) {
                self.bytes.pop_front();
            } else {
                break;
            }
        }
    }
}

/// Returns whether `byte` is a UTF-8 continuation byte (`10xx_xxxx`).
fn is_utf8_continuation(byte: u8) -> bool {
    (byte & 0b1100_0000) == 0b1000_0000
}
