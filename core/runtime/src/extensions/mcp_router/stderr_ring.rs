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
#[derive(Clone, Debug, Default)]
pub struct StderrRingBuffer {
    bytes: Vec<u8>,
    truncated: bool,
}

impl StderrRingBuffer {
    /// Appends raw stderr bytes, enforcing the 4 KiB tail cap and discarding any split head line.
    pub fn push_bytes(&mut self, chunk: &[u8]) {
        if chunk.is_empty() {
            return;
        }
        let cleaned = strip_ansi_sequences(&String::from_utf8_lossy(chunk));
        if cleaned.is_empty() {
            return;
        }
        self.bytes.extend_from_slice(cleaned.as_bytes());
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

/// Strips ANSI CSI (`ESC [ ...`) and OSC (`ESC ] ... BEL/ST`) control sequences from `input`.
pub fn strip_ansi_sequences(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut chars = input.chars().peekable();
    while let Some(ch) = chars.next() {
        if ch == '\x1b' {
            match chars.peek().copied() {
                Some('[') => {
                    chars.next();
                    for next in chars.by_ref() {
                        if ('@'..='~').contains(&next) {
                            break;
                        }
                    }
                }
                Some(']') => {
                    chars.next();
                    while let Some(next) = chars.next() {
                        if next == '\x07' {
                            break;
                        }
                        if next == '\x1b' && chars.peek() == Some(&'\\') {
                            chars.next();
                            break;
                        }
                    }
                }
                Some(_) => {
                    chars.next();
                }
                None => {}
            }
            continue;
        }
        if ch == '\r' {
            continue;
        }
        out.push(ch);
    }
    out
}
