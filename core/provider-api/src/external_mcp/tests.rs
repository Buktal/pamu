//! Unit tests for external MCP config validation, secret-ref ownership, and Debug redaction.

#![allow(clippy::too_many_lines)]

use crate::{ProviderEnvVarEntry, external_mcp::*};

/// Verifies valid stdio and remote external MCP configs pass validation and report owned secret refs.
#[test]
fn validates_stdio_and_remote_configs_and_collects_secret_refs() {
    let stdio = ExternalMcpServerConfig {
        id: "github-local".into(),
        name: "GitHub".into(),
        enabled: true,
        transport: ExternalMcpTransportConfig::Stdio {
            command: "npx".into(),
            args: vec!["-y".into(), "@modelcontextprotocol/server-github".into()],
            cwd: None,
            env: vec![
                ProviderEnvVarEntry {
                    name: "GITHUB_TOKEN".into(),
                    sensitive: true,
                    value: None,
                    secret_ref: Some("sec_0123456789abcdef0123456789abcdef".into()),
                },
                ProviderEnvVarEntry {
                    name: "LOG_LEVEL".into(),
                    sensitive: false,
                    value: Some("info".into()),
                    secret_ref: None,
                },
            ],
        },
    };
    validate_external_mcp_config(&stdio).unwrap();
    assert_eq!(
        stdio.owned_secret_refs(),
        vec!["sec_0123456789abcdef0123456789abcdef"]
    );
    assert!(stdio.without_secret_refs().owned_secret_refs().is_empty());

    let remote = ExternalMcpServerConfig {
        id: "linear-http".into(),
        name: "Linear".into(),
        enabled: true,
        transport: ExternalMcpTransportConfig::StreamableHttp(ExternalMcpRemoteTransportConfig {
            url: "https://mcp.linear.app/sse".into(),
            headers: vec![ExternalMcpHeaderEntry {
                name: "X-Workspace-Key".into(),
                sensitive: true,
                value: None,
                secret_ref: Some("sec_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa".into()),
            }],
            auth: ExternalMcpAuthConfig::Bearer {
                token_secret_ref: Some("sec_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb".into()),
            },
        }),
    };
    validate_external_mcp_config(&remote).unwrap();
    assert_eq!(
        remote.owned_secret_refs(),
        vec![
            "sec_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
            "sec_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        ]
    );
}

/// Verifies sensitive env vars or headers carrying plaintext values are rejected by validation.
#[test]
fn rejects_plaintext_values_in_sensitive_fields_and_invalid_urls() {
    let bad_env = ExternalMcpServerConfig {
        id: "bad-env".into(),
        name: "Bad".into(),
        enabled: true,
        transport: ExternalMcpTransportConfig::Stdio {
            command: "node".into(),
            args: vec![],
            cwd: None,
            env: vec![ProviderEnvVarEntry {
                name: "API_KEY".into(),
                sensitive: true,
                value: Some("sk-plaintext-leak".into()),
                secret_ref: None,
            }],
        },
    };
    assert!(validate_external_mcp_config(&bad_env).is_err());

    let bad_url = ExternalMcpServerConfig {
        id: "bad-url".into(),
        name: "Bad URL".into(),
        enabled: true,
        transport: ExternalMcpTransportConfig::Sse(ExternalMcpRemoteTransportConfig {
            url: "file:///etc/passwd".into(),
            headers: vec![],
            auth: ExternalMcpAuthConfig::None,
        }),
    };
    assert!(validate_external_mcp_config(&bad_url).is_err());
}

/// Verifies `Debug` formatting of `ResolvedExternalMcpServer` never leaks hydrated secrets.
#[test]
fn debug_formatting_redacts_hydrated_external_mcp_secrets() {
    let resolved = ResolvedExternalMcpServer {
        id: "secret-srv".into(),
        name: "SecretSrv".into(),
        enabled: true,
        transport: HydratedExternalMcpTransport::StreamableHttp(
            HydratedExternalMcpRemoteTransport {
                url: "https://user:super-url-pass@example.com/mcp?api_key=query-secret".into(),
                headers: vec![("X-Api-Key".into(), "header-secret-987654".into())],
                bearer_token: Some("bearer-secret-123456".into()),
            },
        ),
        secret_values: vec!["header-secret-987654".into(), "bearer-secret-123456".into()],
    };
    let rendered = format!("{resolved:?}");
    assert!(!rendered.contains("super-url-pass"));
    assert!(!rendered.contains("query-secret"));
    assert!(!rendered.contains("header-secret-987654"));
    assert!(!rendered.contains("bearer-secret-123456"));
    assert!(rendered.contains("X-Api-Key"));
    assert!(rendered.contains("[REDACTED]"));
}

/// Verifies merged `StreamableHttp`/`Sse` variants preserve flat internally-tagged JSON wire format
/// and `ExternalMcpHeaderPatch` uses optional `secret` matching `ProviderEnvVarPatch`.
#[test]
fn merged_remote_transport_and_header_patch_preserve_flat_wire_format() {
    let input = ExternalMcpTransportInput::StreamableHttp(ExternalMcpRemoteTransportInput {
        url: "https://mcp.example.com".into(),
        headers: vec![ExternalMcpHeaderPatch {
            name: "X-Custom".into(),
            sensitive: false,
            value: Some("ok".into()),
            secret: None,
        }],
        auth: ExternalMcpAuthPatch::None,
    });
    let json = serde_json::to_string(&input).unwrap();
    assert!(json.contains("\"type\":\"streamable_http\""));
    assert!(json.contains("\"url\":\"https://mcp.example.com\""));
    assert!(!json.contains("\"secret\""));
    let roundtrip: ExternalMcpTransportInput = serde_json::from_str(&json).unwrap();
    assert_eq!(roundtrip, input);
}

/// Verifies `validate_external_mcp_config` rejects combining `Bearer` auth with any ASCII
/// case-insensitive custom `Authorization` HTTP header to prevent duplicate headers.
#[test]
fn validate_remote_transport_rejects_bearer_with_case_insensitive_authorization_header() {
    for header_name in ["authorization", "Authorization", "AUTHORIZATION"] {
        let cfg = ExternalMcpServerConfig {
            id: "remote-dup-auth".into(),
            name: "Remote Auth".into(),
            enabled: true,
            transport: ExternalMcpTransportConfig::StreamableHttp(
                ExternalMcpRemoteTransportConfig {
                    url: "https://mcp.example.com/rpc".into(),
                    headers: vec![ExternalMcpHeaderEntry {
                        name: header_name.into(),
                        sensitive: false,
                        value: Some("Basic stale".into()),
                        secret_ref: None,
                    }],
                    auth: ExternalMcpAuthConfig::Bearer {
                        token_secret_ref: Some("sec_token123".into()),
                    },
                },
            ),
        };
        let err = validate_external_mcp_config(&cfg)
            .expect_err("bearer auth with custom authorization header must be rejected");
        assert!(
            err.to_string()
                .to_ascii_lowercase()
                .contains("authorization"),
            "unexpected validation error for {header_name}: {err}"
        );
    }
}

/// Verifies `is_valid_external_mcp_id` matches `[a-z0-9][a-z0-9_-]{0,63}` including leading digits.
#[test]
fn external_mcp_id_validation_matches_regex_contract() {
    assert!(is_valid_external_mcp_id("123-mcp"));
    assert!(is_valid_external_mcp_id("a_b-1"));
    assert!(is_valid_external_mcp_id("0"));
    assert!(is_valid_external_mcp_id(&"a".repeat(64)));

    assert!(!is_valid_external_mcp_id(""));
    assert!(!is_valid_external_mcp_id("BadId"));
    assert!(!is_valid_external_mcp_id("-leading-dash"));
    assert!(!is_valid_external_mcp_id("_leading_underscore"));
    assert!(!is_valid_external_mcp_id("bad.dot"));
    assert!(!is_valid_external_mcp_id(&"a".repeat(65)));
}
