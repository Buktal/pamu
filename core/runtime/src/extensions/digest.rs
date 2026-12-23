//! Canonical SHA-256 declaration digest helpers and resolver-backed secret scrubbing for external MCP diagnostics.

use pamu_provider_api::ExternalMcpResolver;

use crate::redaction::redact_secrets_with_values;

/// Length in hex characters of a lowercase SHA-256 declaration digest.
pub const SHA256_HEX_LEN: usize = 64;

/// Computes a deterministic lowercase hex SHA-256 digest over canonical UTF-8 declaration bytes.
pub fn compute_declaration_digest(canonical_bytes: &[u8]) -> String {
    pamu_provider_api::util::sha256_hex(canonical_bytes)
}

/// Validates that `digest` is a well-formed 64-character lowercase hexadecimal SHA-256 string.
pub fn is_valid_declaration_digest(digest: &str) -> bool {
    digest.len() == SHA256_HEX_LEN
        && digest
            .bytes()
            .all(|byte| byte.is_ascii_digit() || matches!(byte, b'a'..=b'f'))
}

/// Scrubs text against both active external MCP secrets from `resolver` and global secret patterns.
pub fn scrub_text_with_external_mcp_resolver(
    input: &str,
    resolver: &dyn ExternalMcpResolver,
) -> String {
    let active_secrets = resolver.collect_active_secret_values();
    redact_secrets_with_values(input, &active_secrets)
}
