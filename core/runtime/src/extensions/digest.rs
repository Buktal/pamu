//! Canonical SHA-256 declaration digest helpers, URL credential/query stripping for redacted
//! review projections, and resolver-backed secret scrubbing for external MCP diagnostics.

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

/// Strips embedded userinfo credentials, query parameters, and fragments from a URL before
/// exposing a workspace MCP declaration to the frontend review modal.
pub fn redact_declaration_url(raw: &str) -> String {
    let trimmed = raw.trim();
    if let Ok(mut parsed) = url::Url::parse(trimmed) {
        let had_no_path = parsed
            .as_str()
            .find("://")
            .and_then(|pos| trimmed.get(pos + 3..))
            .is_some_and(|after| {
                !after
                    .split(['?', '#'])
                    .next()
                    .unwrap_or_default()
                    .contains('/')
            });
        let _ = parsed.set_username("");
        let _ = parsed.set_password(None);
        parsed.set_query(None);
        parsed.set_fragment(None);
        let serialized = parsed.to_string();
        if had_no_path && serialized.ends_with('/') {
            return serialized.trim_end_matches('/').to_string();
        }
        return serialized;
    }
    let head = trimmed.split(['?', '#']).next().unwrap_or_default();
    if let Some((scheme, rest)) = head.split_once("://") {
        let (authority, suffix) = match rest.find('/') {
            Some(idx) => (&rest[..idx], &rest[idx..]),
            None => (rest, ""),
        };
        let sanitized_authority = authority
            .rsplit_once('@')
            .map(|(_, host)| host)
            .unwrap_or(authority);
        return format!("{scheme}://{sanitized_authority}{suffix}");
    }
    head.to_string()
}

/// Scrubs text against both active external MCP secrets from `resolver` and global secret patterns.
pub fn scrub_text_with_external_mcp_resolver(
    input: &str,
    resolver: &dyn ExternalMcpResolver,
) -> String {
    let active_secrets = resolver.collect_active_secret_values();
    redact_secrets_with_values(input, &active_secrets)
}
