//! Pure in-memory bounded scrollback ring buffer (10,000 lines or 4 MiB UTF-8, whichever hits first)
//! plus an incremental UTF-8 byte-stream decoder for chunked PTY reads.
//! Front eviction strictly preserves UTF-8 codepoint boundaries and skips incomplete leading
//! ANSI CSI/OSC/ESC control sequences so snapshot replay never corrupts terminal state.

use std::collections::VecDeque;

/// Maximum extra bytes scanned past a cut point when skipping an unterminated OSC/DCS sequence.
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

/// Minimal ANSI/VT escape parser state used during front eviction to detect whether a cut landed
/// inside an active escape sequence (ESC, CSI, OSC, DCS/APC/PM/SOS, or charset designation).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum EscapeState {
    Ground,
    Escape,
    Csi,
    Osc,
    OscEsc,
    StringSeq,
    StringSeqEsc,
    Charset,
}

impl EscapeState {
    /// Advances the escape parser by one byte and returns the resulting state.
    fn step(self, byte: u8) -> Self {
        match self {
            Self::Ground => match byte {
                0x1B => Self::Escape,
                // 8-bit C1 CSI / OSC / DCS controls in raw streams.
                0x9B => Self::Csi,
                0x9D => Self::Osc,
                0x90 | 0x98 | 0x9E | 0x9F => Self::StringSeq,
                _ => Self::Ground,
            },
            Self::Escape => match byte {
                b'[' => Self::Csi,
                b']' => Self::Osc,
                b'P' | b'X' | b'^' | b'_' => Self::StringSeq,
                b'(' | b')' | b'*' | b'+' | b'-' | b'.' | b'/' | b'#' => Self::Charset,
                0x1B => Self::Escape,
                // Intermediate bytes stay in Escape until a final byte arrives.
                0x20..=0x2F => Self::Escape,
                _ => Self::Ground,
            },
            Self::Charset => Self::Ground,
            Self::Csi => match byte {
                0x1B => Self::Escape,
                // CSI final byte terminates the sequence.
                0x40..=0x7E => Self::Ground,
                // Parameter / intermediate bytes continue CSI; control bytes other than ESC terminate safely.
                0x20..=0x3F => Self::Csi,
                _ => Self::Ground,
            },
            Self::Osc => match byte {
                0x07 | 0x9C => Self::Ground,
                0x1B => Self::OscEsc,
                _ => Self::Osc,
            },
            Self::OscEsc => match byte {
                b'\\' => Self::Ground,
                0x1B => Self::Escape,
                _ => Self::Escape.step(byte),
            },
            Self::StringSeq => match byte {
                0x9C => Self::Ground,
                0x1B => Self::StringSeqEsc,
                _ => Self::StringSeq,
            },
            Self::StringSeqEsc => match byte {
                b'\\' => Self::Ground,
                0x1B => Self::Escape,
                _ => Self::Escape.step(byte),
            },
        }
    }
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

    /// Returns the retained valid UTF-8 scrollback snapshot and whether earlier history was evicted.
    pub fn snapshot(&self) -> (String, bool) {
        let mut owned = Vec::with_capacity(self.bytes.len());
        let (first, second) = self.bytes.as_slices();
        owned.extend_from_slice(first);
        owned.extend_from_slice(second);
        let text = String::from_utf8(owned)
            .unwrap_or_else(|error| String::from_utf8_lossy(error.as_bytes()).into_owned());
        (text, self.truncated)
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

    /// Drops at least `min_drop` bytes from the front, advancing to the next valid UTF-8 codepoint
    /// boundary and skipping the remainder of any CSI/OSC/ESC control sequence split by the cut.
    fn drop_front_safely(&mut self, min_drop: usize) {
        if min_drop == 0 || self.bytes.is_empty() {
            return;
        }
        self.truncated = true;
        let clamped_min = min_drop.min(self.bytes.len());
        let mut state = EscapeState::Ground;

        // Advance parser state across the mandatory dropped prefix.
        for _ in 0..clamped_min {
            if let Some(byte) = self.bytes.pop_front() {
                if byte == b'\n' {
                    self.newline_count = self.newline_count.saturating_sub(1);
                }
                state = state.step(byte);
            }
        }

        // First align to a valid UTF-8 codepoint boundary so we never split a multi-byte character.
        while let Some(&front) = self.bytes.front() {
            if is_utf8_continuation(front) {
                let byte = self.bytes.pop_front().unwrap();
                state = state.step(byte);
            } else {
                break;
            }
        }

        // If the cut landed inside an active escape sequence (CSI/OSC/ESC/DCS), consume its tail
        // until the parser returns to Ground so replayed scrollback starts in a clean terminal state.
        let mut skipped = 0usize;
        while state != EscapeState::Ground && skipped < MAX_ESCAPE_SKIP_BYTES {
            let Some(byte) = self.bytes.pop_front() else {
                break;
            };
            if byte == b'\n' {
                self.newline_count = self.newline_count.saturating_sub(1);
            }
            state = state.step(byte);
            skipped += 1;
        }

        // Re-align UTF-8 boundary in case an OSC/string skip stopped after a partial multi-byte char.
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
