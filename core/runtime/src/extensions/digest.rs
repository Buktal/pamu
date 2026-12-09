//! Canonical SHA-256 declaration digest helpers, URL credential/query stripping for redacted
//! review projections, and resolver-backed secret scrubbing for external MCP diagnostics.

use pamu_provider_api::ExternalMcpResolver;
use sha2::{Digest, Sha256};

use crate::redaction::redact_secrets_with_values;

/// Length in hex characters of a lowercase SHA-256 declaration digest.
pub const SHA256_HEX_LEN: usize = 64;

/// Computes a deterministic lowercase hex SHA-256 digest over canonical UTF-8 declaration bytes.
pub fn compute_declaration_digest(canonical_bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(canonical_bytes);
    let bytes = hasher.finalize();
    let mut out = String::with_capacity(SHA256_HEX_LEN);
    for byte in bytes {
        use std::fmt::Write as _;
        let _ = write!(&mut out, "{byte:02x}");
    }
    out
}

/// Validates that `digest` is a well-formed 64-character lowercase hexadecimal SHA-256 string.
pub fn is_valid_declaration_digest(digest: &str) -> bool {
    digest.len() == SHA256_HEX_LEN
        && digest
            .bytes()
            .all(|byte| byte.is_ascii_digit() || matches!(byte, b'a'..=b'f'))
}

/// Strips embedded userinfo credentials, query parameters, and fragments from a URL before
/// exposing a workspace MCP declaration to the frontend review modal.
pub fn redact_declaration_url(raw: &str) -> String {
    let trimmed = raw.trim();
    let Some(scheme_pos) = trimmed.find("://") else {
        return trimmed
            .split(['?', '#'])
            .next()
            .unwrap_or_default()
            .to_string();
    };
    let scheme = &trimmed[..scheme_pos + 3];
    let after_scheme = &trimmed[scheme_pos + 3..];
    let without_query_or_frag = after_scheme.split(['?', '#']).next().unwrap_or_default();
    let (authority, path) = match without_query_or_frag.find('/') {
        Some(slash) => (
            &without_query_or_frag[..slash],
            &without_query_or_frag[slash..],
        ),
        None => (without_query_or_frag, ""),
    };
    let sanitized_authority = match authority.rfind('@') {
        Some(at_pos) => &authority[at_pos + 1..],
        None => authority,
    };
    format!("{scheme}{sanitized_authority}{path}")
}

/// Scrubs text against both active external MCP secrets from `resolver` and global secret patterns.
pub fn scrub_text_with_external_mcp_resolver(
    input: &str,
    resolver: &dyn ExternalMcpResolver,
) -> String {
    let active_secrets = resolver.collect_active_secret_values();
    redact_secrets_with_values(input, &active_secrets)
}
