//! Resolver-backed secret scrubbing for external MCP diagnostics.

use pamu_provider_api::ExternalMcpResolver;

use crate::redaction::redact_secrets_with_values;

/// Scrubs text against both active external MCP secrets from `resolver` and global secret patterns.
/// Fails closed to `[REDACTED]` for non-empty input when active secrets cannot be loaded from the vault.
pub fn scrub_text_with_external_mcp_resolver(
    input: &str,
    resolver: &dyn ExternalMcpResolver,
) -> String {
    if input.is_empty() {
        return String::new();
    }
    match resolver.collect_active_secret_values() {
        Ok(active_secrets) => redact_secrets_with_values(input, &active_secrets),
        Err(_) => "[REDACTED]".to_string(),
    }
}
