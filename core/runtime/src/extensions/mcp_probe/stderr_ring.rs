//! Bounded 4 KiB ANSI-stripped, secret-scrubbed stderr ring-tail buffer for external MCP servers.
//!
//! When output exceeds `EXTERNAL_MCP_STDERR_MAX_BYTES` (4 KiB), the oldest truncated prefix up to
//! the next line boundary is discarded so a credential or secret token can never be split across
//! the ring cutoff and evade secret redaction.

use pamu_provider_api::{EXTERNAL_MCP_STDERR_MAX_BYTES, ExternalMcpResolver};

use crate::{
    extensions::scrub_text_with_external_mcp_resolver, redaction::redact_secrets_with_values,
};

/// Bounded ring-tail buffer retaining the newest valid UTF-8 diagnostic stderr lines (<= 4 KiB).
/// Retains a persistent `vte::Parser` across chunks so multi-byte UTF-8 characters and ANSI escape
/// sequences split across pipe read boundaries decode cleanly without leaking escape fragments.
#[derive(Default)]
pub struct StderrRingBuffer {
    parser: vte::Parser,
    bytes: Vec<u8>,
    truncated: bool,
}

impl std::fmt::Debug for StderrRingBuffer {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("StderrRingBuffer")
            .field("bytes_len", &self.bytes.len())
            .field("truncated", &self.truncated)
            .finish()
    }
}

impl StderrRingBuffer {
    /// Appends raw stderr bytes, enforcing the 4 KiB tail cap and discarding any split head line.
    pub fn push_bytes(&mut self, chunk: &[u8]) {
        if chunk.is_empty() {
            return;
        }
        let mut collector = AnsiStripCollector(String::with_capacity(chunk.len()));
        for segment in chunk.split_inclusive(|&byte| byte == b'\n') {
            let before_len = collector.0.len();
            self.parser.advance(&mut collector, segment);
            // If an unterminated escape sequence (e.g. OSC/DCS without BEL/ST) swallowed a newline,
            // reset the parser so subsequent diagnostic stderr lines are not lost.
            if segment.ends_with(b"\n") && !collector.0[before_len..].ends_with('\n') {
                self.parser = vte::Parser::new();
                collector.0.push('\n');
            }
        }
        if collector.0.is_empty() {
            return;
        }
        self.bytes.extend_from_slice(collector.0.as_bytes());
        if self.bytes.len() > EXTERNAL_MCP_STDERR_MAX_BYTES {
            self.truncated = true;
            let excess = self.bytes.len() - EXTERNAL_MCP_STDERR_MAX_BYTES;
            // Advance past any partial UTF-8 lead bytes and drop the partial first line so no
            // secret token can be bisected across the 4 KiB ring boundary.
            let mut cut = excess;
            while cut < self.bytes.len() && (self.bytes[cut] & 0b1100_0000) == 0b1000_0000 {
                cut += 1;
            }
            if let Some(rel_nl) = self.bytes[cut..].iter().position(|&b| b == b'\n') {
                cut += rel_nl + 1;
            } else {
                // Single unbroken line longer than 4 KiB: discard entire overlong line to avoid
                // retaining a half-sliced credential token.
                cut = self.bytes.len();
            }
            self.bytes.drain(..cut);
        }
    }

    /// Returns whether older stderr output was dropped due to the 4 KiB capacity bound.
    pub fn was_truncated(&self) -> bool {
        self.truncated
    }

    /// Renders the retained tail scrubbed against both `extra_secrets` and `resolver` secrets.
    pub fn render_redacted(
        &self,
        extra_secrets: &[String],
        resolver: &dyn ExternalMcpResolver,
    ) -> Option<String> {
        let raw = String::from_utf8_lossy(&self.bytes);
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            return None;
        }
        let pass1 = redact_secrets_with_values(trimmed, extra_secrets);
        let pass2 = scrub_text_with_external_mcp_resolver(&pass1, resolver);
        let final_text = pass2.trim();
        (!final_text.is_empty()).then(|| final_text.to_string())
    }
}

#[derive(Default)]
struct AnsiStripCollector(String);

impl vte::Perform for AnsiStripCollector {
    fn print(&mut self, ch: char) {
        self.0.push(ch);
    }

    fn execute(&mut self, byte: u8) {
        if matches!(byte, b'\n' | b'\t') {
            self.0.push(byte as char);
        }
    }
}

/// Strips ANSI CSI/OSC/DCS/ESC sequences and carriage returns from `input` via `vte::Parser`.
pub fn strip_ansi_sequences(input: &str) -> String {
    let mut parser = vte::Parser::new();
    let mut collector = AnsiStripCollector(String::with_capacity(input.len()));
    parser.advance(&mut collector, input.as_bytes());
    collector.0
}
