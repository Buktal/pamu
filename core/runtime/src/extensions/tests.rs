//! Unit tests for workspace extension declaration digests, URL redaction, and `ExternalMcpResolver`
//! host-independent memory hydration + global redaction integration.

use pamu_provider_api::{
    ExternalMcpAuthConfig, ExternalMcpResolver, ExternalMcpServerConfig,
    ExternalMcpTransportConfig, HydratedExternalMcpTransport, ResolvedExternalMcpServer,
};

use super::{
    compute_declaration_digest, is_valid_declaration_digest, redact_declaration_url,
    scrub_text_with_external_mcp_resolver,
};

/// Host-independent in-memory `ExternalMcpResolver` test double verifying runtime decoupling.
struct StubExternalMcpResolver {
    config: ExternalMcpServerConfig,
    bearer_secret: String,
    header_secret: String,
}

impl ExternalMcpResolver for StubExternalMcpResolver {
    fn list_configs(&self) -> Vec<ExternalMcpServerConfig> {
        vec![self.config.clone()]
    }

    fn resolve_for_connection(&self, server_id: &str) -> Result<ResolvedExternalMcpServer, String> {
        if server_id != self.config.id {
            return Err("not found".into());
        }
        Ok(ResolvedExternalMcpServer {
            id: self.config.id.clone(),
            name: self.config.name.clone(),
            enabled: self.config.enabled,
            transport: HydratedExternalMcpTransport::StreamableHttp {
                url: "https://mcp.example.com/v1".into(),
                headers: vec![("X-Custom-Key".into(), self.header_secret.clone())],
                bearer_token: Some(self.bearer_secret.clone()),
            },
            secret_values: vec![self.bearer_secret.clone(), self.header_secret.clone()],
        })
    }

    fn collect_active_secret_values(&self) -> Vec<String> {
        vec![self.bearer_secret.clone(), self.header_secret.clone()]
    }
}

/// Verifies SHA-256 declaration digests are deterministic, lowercase 64-hex, and sensitive to single-byte edits.
#[test]
fn declaration_digest_is_deterministic_and_detects_single_byte_change() {
    let d1 = compute_declaration_digest(br#"{"command":"node","args":["a.js"]}"#);
    let d2 = compute_declaration_digest(br#"{"command":"node","args":["a.js"]}"#);
    let d3 = compute_declaration_digest(br#"{"command":"node","args":["b.js"]}"#);

    assert_eq!(d1, d2);
    assert_ne!(d1, d3);
    assert!(is_valid_declaration_digest(&d1));
    assert!(!is_valid_declaration_digest("not-a-digest"));
    assert!(!is_valid_declaration_digest(&d1.to_uppercase()));
}

/// Verifies URL redaction strips userinfo credentials, query parameters, and fragments cleanly.
#[test]
fn redacts_userinfo_query_and_fragment_from_declaration_urls() {
    assert_eq!(
        redact_declaration_url(
            "https://alice:top-secret-pw@mcp.example.com:8443/v1/sse?api_key=abc&token=xyz#frag"
        ),
        "https://mcp.example.com:8443/v1/sse"
    );
    assert_eq!(
        redact_declaration_url("http://127.0.0.1:4100/mcp"),
        "http://127.0.0.1:4100/mcp"
    );
}

/// Verifies host-independent runtime hydration and global redaction scrubbing via `ExternalMcpResolver`.
#[test]
fn external_mcp_resolver_hydrates_in_memory_and_feeds_global_redaction() {
    let resolver = StubExternalMcpResolver {
        config: ExternalMcpServerConfig {
            id: "corp-mcp".into(),
            name: "Corp MCP".into(),
            enabled: true,
            transport: ExternalMcpTransportConfig::StreamableHttp {
                url: "https://mcp.example.com/v1".into(),
                headers: vec![],
                auth: ExternalMcpAuthConfig::Bearer {
                    token_secret_ref: Some("sec_0123456789abcdef0123456789abcdef".into()),
                },
            },
        },
        bearer_secret: "opaque-mcp-bearer-99112233".into(),
        header_secret: "opaque-mcp-header-44556677".into(),
    };

    // Passive list exposes only opaque secret_ref, never plaintext values.
    let listed = serde_json::to_string(&resolver.list_configs()).unwrap();
    assert!(!listed.contains("opaque-mcp-bearer-99112233"));
    assert!(!listed.contains("opaque-mcp-header-44556677"));

    // On-demand connection resolution hydrates values strictly in memory.
    let resolved = resolver.resolve_for_connection("corp-mcp").unwrap();
    assert_eq!(resolved.secret_values.len(), 2);

    // Active secret values are scrubbed from diagnostic stderr and logs.
    let raw_stderr = "upstream rejected opaque-mcp-bearer-99112233 and opaque-mcp-header-44556677";
    let scrubbed = scrub_text_with_external_mcp_resolver(raw_stderr, &resolver);
    assert!(!scrubbed.contains("opaque-mcp-bearer-99112233"));
    assert!(!scrubbed.contains("opaque-mcp-header-44556677"));
    assert_eq!(scrubbed, "upstream rejected [REDACTED] and [REDACTED]");
}

/// Verifies `SKILL.md` frontmatter rejects YAML alias bombs (OOM protection) and ignores indented `---`.
#[test]
fn skill_frontmatter_rejects_yaml_alias_bomb_and_preserves_indented_dashes() {
    let alias_bomb = "\
---
a: &a [\"lol\", \"lol\", \"lol\", \"lol\"]
b: &b [*a, *a, *a, *a]
c: &c [*b, *b, *b, *b]
name: evil
---
body";
    let err = crate::extensions::skills::parse_skill_frontmatter(alias_bomb, "fallback")
        .err()
        .expect("YAML alias bomb must be rejected");
    assert!(err.contains("aliases"));

    let indented_dash = "\
---
name: safe-skill
description: |
  First line
  ---
  Second line
---
body";
    let meta = crate::extensions::skills::parse_skill_frontmatter(indented_dash, "fallback")
        .expect("indented --- inside block scalar must not prematurely close frontmatter");
    assert_eq!(meta.name, "safe-skill");
    assert!(meta.description.contains("Second line"));
}
