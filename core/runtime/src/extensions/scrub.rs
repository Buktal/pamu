//! Resolver-backed secret scrubbing for external MCP diagnostics.

use pamu_provider_api::ExternalMcpResolver;

use crate::redaction::redact_secrets_with_values;

/// Scrubs text against both active external MCP secrets from `resolver` and global secret patterns.
pub fn scrub_text_with_external_mcp_resolver(
    input: &str,
    resolver: &dyn ExternalMcpResolver,
) -> String {
    let active_secrets = resolver.collect_active_secret_values();
    redact_secrets_with_values(input, &active_secrets)
}
