//! CRUD input patch DTOs, in-memory hydrated external MCP server models, and the
//! `ExternalMcpResolver` dependency-inversion port implemented by the desktop host.

use std::fmt;

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::{ProviderEnvVarPatch, SecretFieldPatch, SessionMcpPolicy};

use super::{ExternalMcpServerConfig, McpOAuthStatus, default_true};

/// One in-memory hydrated environment entry for a stdio external MCP server, carrying a
/// structured `sensitive` flag so adapters avoid error-prone substring matching on secret values.
#[derive(Clone, PartialEq, Eq)]
pub struct HydratedMcpEnvEntry {
    pub name: String,
    pub value: String,
    pub sensitive: bool,
}

impl HydratedMcpEnvEntry {
    /// Constructs a non-sensitive hydrated environment entry.
    pub fn plain(name: impl Into<String>, value: impl Into<String>) -> Self {
        Self {
            name: name.into(),
            value: value.into(),
            sensitive: false,
        }
    }

    /// Constructs a sensitive hydrated environment entry that must stay redacted/env-forwarded.
    pub fn secret(name: impl Into<String>, value: impl Into<String>) -> Self {
        Self {
            name: name.into(),
            value: value.into(),
            sensitive: true,
        }
    }
}

impl fmt::Debug for HydratedMcpEnvEntry {
    /// Redacts environment values in debug formatting so hydrated secrets never enter logs.
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("HydratedMcpEnvEntry")
            .field("name", &self.name)
            .field("sensitive", &self.sensitive)
            .field("value", &"[REDACTED]")
            .finish()
    }
}

/// Patch payload describing one HTTP header entry during external MCP server creation or update.
/// Shares the exact optional `value` / `secret` credential patch shape with `ProviderEnvVarPatch`.
#[derive(Clone, PartialEq, Eq, Deserialize, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct ExternalMcpHeaderPatch {
    pub name: String,
    #[serde(default)]
    pub sensitive: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub value: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub secret: Option<SecretFieldPatch>,
}

impl fmt::Debug for ExternalMcpHeaderPatch {
    /// Formats header patches without ever printing sensitive plaintext values.
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ExternalMcpHeaderPatch")
            .field("name", &self.name)
            .field("sensitive", &self.sensitive)
            .field(
                "value",
                &self
                    .sensitive
                    .then_some("[REDACTED]")
                    .or(self.value.as_deref()),
            )
            .field("secret", &self.secret)
            .finish()
    }
}

/// Authentication patch payload accepted when creating or updating a remote external MCP server.
#[derive(Clone, Debug, Default, PartialEq, Eq, Deserialize, Serialize, specta::Type)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ExternalMcpAuthPatch {
    #[default]
    None,
    #[serde(rename_all = "camelCase")]
    Bearer {
        #[serde(default)]
        token: SecretFieldPatch,
    },
    CustomHeaders,
    #[serde(rename = "oauth", rename_all = "camelCase")]
    OAuth {
        #[serde(default)]
        client_id: Option<String>,
        #[serde(default)]
        client_secret: SecretFieldPatch,
        #[serde(default)]
        scopes: Vec<String>,
    },
}

/// Shared remote transport write-time patch fields reused by Streamable HTTP and SSE inputs.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct ExternalMcpRemoteTransportInput {
    pub url: String,
    #[serde(default)]
    pub headers: Vec<ExternalMcpHeaderPatch>,
    #[serde(default)]
    pub auth: ExternalMcpAuthPatch,
}

/// Transport configuration input accepted when creating or updating a user-level external MCP server.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize, specta::Type)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ExternalMcpTransportInput {
    #[serde(rename_all = "camelCase")]
    Stdio {
        command: String,
        #[serde(default)]
        args: Vec<String>,
        #[serde(default)]
        env: Vec<ProviderEnvVarPatch>,
    },
    StreamableHttp(ExternalMcpRemoteTransportInput),
    Sse(ExternalMcpRemoteTransportInput),
}

/// Payload accepted by desktop IPC to create a new user-level external MCP server.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct CreateExternalMcpServerInput {
    #[serde(default)]
    pub id: Option<String>,
    pub name: String,
    #[serde(default = "default_true")]
    pub enabled: bool,
    pub transport: ExternalMcpTransportInput,
}

/// Payload accepted by desktop IPC to update an existing user-level external MCP server.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct UpdateExternalMcpServerInput {
    pub id: String,
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub enabled: Option<bool>,
    #[serde(default)]
    pub transport: Option<ExternalMcpTransportInput>,
}

/// Shared hydrated remote transport parameters reused by Streamable HTTP and SSE connections.
#[derive(Clone, PartialEq, Eq)]
pub struct HydratedExternalMcpRemoteTransport {
    pub url: String,
    pub headers: Vec<(String, String)>,
    pub bearer_token: Option<String>,
}

impl HydratedExternalMcpRemoteTransport {
    /// Returns the trimmed non-empty Bearer token when configured.
    pub fn effective_bearer_token(&self) -> Option<&str> {
        self.bearer_token
            .as_deref()
            .map(str::trim)
            .filter(|token| !token.is_empty())
    }

    /// Yields custom headers with case-insensitive `Authorization` stripped whenever Bearer auth is active.
    pub fn effective_custom_headers(&self) -> impl Iterator<Item = (&str, &str)> {
        let has_bearer = self.effective_bearer_token().is_some();
        self.headers
            .iter()
            .filter(move |(k, _)| !(has_bearer && k.eq_ignore_ascii_case("authorization")))
            .map(|(k, v)| (k.as_str(), v.as_str()))
    }

    /// Builds final HTTP headers combining `effective_custom_headers()` with `Authorization: Bearer <token>`.
    pub fn resolved_http_headers(&self) -> Vec<(String, String)> {
        let mut out: Vec<(String, String)> = self
            .effective_custom_headers()
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect();
        if let Some(token) = self.effective_bearer_token() {
            out.push(("Authorization".to_string(), format!("Bearer {token}")));
        }
        out
    }
}

/// In-memory hydrated transport parameters used exclusively by the host-side external MCP router
/// right before establishing an upstream connection. Never serialized or exported across IPC.
#[derive(Clone, PartialEq, Eq)]
pub enum HydratedExternalMcpTransport {
    Stdio {
        command: String,
        args: Vec<String>,
        env: Vec<HydratedMcpEnvEntry>,
    },
    StreamableHttp(HydratedExternalMcpRemoteTransport),
    Sse(HydratedExternalMcpRemoteTransport),
}

impl fmt::Debug for HydratedExternalMcpTransport {
    /// Formats transport metadata while redacting all env values, header values, and bearer tokens.
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Stdio { command, args, env } => {
                let env_keys: Vec<&str> = env.iter().map(|entry| entry.name.as_str()).collect();
                f.debug_struct("Stdio")
                    .field("command", command)
                    .field("args_len", &args.len())
                    .field("env_keys", &env_keys)
                    .finish()
            }
            Self::StreamableHttp(remote) => debug_hydrated_remote(f, "StreamableHttp", remote),
            Self::Sse(remote) => debug_hydrated_remote(f, "Sse", remote),
        }
    }
}

/// Renders one hydrated remote transport variant while redacting header values and bearer token.
fn debug_hydrated_remote(
    f: &mut fmt::Formatter<'_>,
    variant: &str,
    remote: &HydratedExternalMcpRemoteTransport,
) -> fmt::Result {
    let header_keys: Vec<&str> = remote.headers.iter().map(|(k, _)| k.as_str()).collect();
    f.debug_struct(variant)
        .field("url_present", &!remote.url.is_empty())
        .field("header_keys", &header_keys)
        .field(
            "bearer_token",
            &remote.bearer_token.as_ref().map(|_| "[REDACTED]"),
        )
        .finish()
}

/// In-memory resolved external MCP server returned by `ExternalMcpResolver::resolve_for_connection`.
/// Carries active hydrated secret values so the runtime feeds them directly into global redaction.
#[derive(Clone, PartialEq, Eq)]
pub struct ResolvedExternalMcpServer {
    pub id: String,
    pub name: String,
    pub enabled: bool,
    pub transport: HydratedExternalMcpTransport,
    pub secret_values: Vec<String>,
}

impl fmt::Debug for ResolvedExternalMcpServer {
    /// Formats server identity and counts while redacting all hydrated credentials.
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ResolvedExternalMcpServer")
            .field("id", &self.id)
            .field("name", &self.name)
            .field("enabled", &self.enabled)
            .field("transport", &self.transport)
            .field("secret_values_count", &self.secret_values.len())
            .finish()
    }
}

/// Computes a deterministic SHA-256 hex fingerprint over hydrated external MCP servers (including
/// credentials) for session-reuse and OpenCode server-pool isolation. Returns empty when `servers`
/// is empty so untrusted workspaces without user MCP servers share the clean baseline key.
pub fn compute_external_mcp_fingerprint(servers: &[ResolvedExternalMcpServer]) -> String {
    if servers.is_empty() {
        return String::new();
    }
    let mut ordered: Vec<&ResolvedExternalMcpServer> = servers.iter().collect();
    ordered.sort_by(|a, b| a.name.cmp(&b.name).then_with(|| a.id.cmp(&b.id)));
    let mut hasher = Sha256::new();
    let feed = |hasher: &mut Sha256, tag: &[u8], value: &str| {
        hasher.update(tag);
        hasher.update((value.len() as u64).to_le_bytes());
        hasher.update(value.as_bytes());
    };
    for server in ordered {
        feed(&mut hasher, b"id:", &server.id);
        feed(&mut hasher, b"name:", &server.name);
        match &server.transport {
            HydratedExternalMcpTransport::Stdio { command, args, env } => {
                hasher.update(b"stdio");
                feed(&mut hasher, b"cmd:", command);
                for arg in args {
                    feed(&mut hasher, b"arg:", arg);
                }
                let mut sorted_env: Vec<(&str, &str, bool)> = env
                    .iter()
                    .map(|entry| (entry.name.as_str(), entry.value.as_str(), entry.sensitive))
                    .collect();
                sorted_env.sort_unstable();
                for (k, v, sensitive) in sorted_env {
                    feed(&mut hasher, b"ek:", k);
                    feed(&mut hasher, b"ev:", v);
                    hasher.update([u8::from(sensitive)]);
                }
            }
            HydratedExternalMcpTransport::StreamableHttp(remote) => {
                hasher.update(b"http");
                feed_remote_transport_hash(&mut hasher, remote, feed);
            }
            HydratedExternalMcpTransport::Sse(remote) => {
                hasher.update(b"sse");
                feed_remote_transport_hash(&mut hasher, remote, feed);
            }
        }
    }
    crate::util::format_hex_lower(&hasher.finalize())
}

/// Computes a deterministic SHA-256 hex key covering both enabled hydrated external MCP servers
/// and sorted deduplicated `disabled_workspace_mcp_names` for pooled server isolation.
pub fn compute_session_mcp_policy_hash(policy: &SessionMcpPolicy) -> String {
    let ext_fp: std::borrow::Cow<'_, str> = if !policy.external_mcp_fingerprint.is_empty() {
        std::borrow::Cow::Borrowed(policy.external_mcp_fingerprint.as_str())
    } else if !policy.external_mcp_servers.is_empty() {
        std::borrow::Cow::Owned(compute_external_mcp_fingerprint(
            &policy.external_mcp_servers,
        ))
    } else {
        std::borrow::Cow::Borrowed("")
    };
    if ext_fp.is_empty()
        && policy.disabled_workspace_mcp_names.is_empty()
        && policy.native_mcp_json_names.is_empty()
        && !policy.is_subagent
    {
        return String::new();
    }
    let mut disabled = policy.disabled_workspace_mcp_names.clone();
    disabled.sort();
    disabled.dedup();
    let mut native = policy.native_mcp_json_names.clone();
    native.sort();
    native.dedup();
    let mut hasher = Sha256::new();
    hasher.update(b"ext:");
    hasher.update((ext_fp.len() as u64).to_le_bytes());
    hasher.update(ext_fp.as_bytes());
    for name in disabled {
        hasher.update(b"dis:");
        hasher.update((name.len() as u64).to_le_bytes());
        hasher.update(name.as_bytes());
    }
    for name in native {
        hasher.update(b"nat:");
        hasher.update((name.len() as u64).to_le_bytes());
        hasher.update(name.as_bytes());
    }
    if policy.is_subagent {
        hasher.update(b"sub:1");
    }
    crate::util::format_hex_lower(&hasher.finalize())
}

/// Feeds URL, sorted headers, and optional bearer token of a hydrated remote MCP transport into `hasher`.
fn feed_remote_transport_hash(
    hasher: &mut Sha256,
    remote: &HydratedExternalMcpRemoteTransport,
    feed: fn(&mut Sha256, &[u8], &str),
) {
    feed(hasher, b"url:", &remote.url);
    let mut sorted_headers = remote.headers.clone();
    sorted_headers.sort();
    for (k, v) in sorted_headers {
        feed(hasher, b"hk:", &k);
        feed(hasher, b"hv:", &v);
    }
    if let Some(tok) = &remote.bearer_token {
        feed(hasher, b"tok:", tok);
    }
}

/// Typed failure returned by `ExternalMcpResolver::resolve_for_connection` when hydration fails.
#[derive(Clone, Debug, PartialEq, Eq, thiserror::Error)]
pub enum ExternalMcpResolveError {
    #[error("{message}")]
    MissingCredentials {
        missing_fields: Vec<String>,
        message: String,
    },
    #[error("{0}")]
    InvalidConfig(String),
}

/// Host-injected dependency-inversion port supplying user-level external MCP server definitions
/// and on-demand in-memory secret hydration without coupling `core/runtime` to desktop storage.
pub trait ExternalMcpResolver: Send + Sync {
    /// Lists all persisted user-level external MCP configs without hydrating plaintext secrets.
    fn list_configs(&self) -> Vec<ExternalMcpServerConfig>;

    /// Hydrates plaintext credentials strictly in memory immediately before opening an upstream connection.
    fn resolve_for_connection(
        &self,
        server_id: &str,
    ) -> Result<ResolvedExternalMcpServer, ExternalMcpResolveError>;

    /// Collects active non-empty hydrated secret values so the runtime can scrub logs and stderr.
    /// Returns an error when the underlying credential vault cannot be read so callers fail closed.
    fn collect_active_secret_values(&self) -> Result<Vec<String>, ExternalMcpResolveError>;

    /// Returns the passive OAuth 2.1 sign-in status for a user-managed OAuth server, or `None`
    /// for non-OAuth servers and workspace declarations.
    fn oauth_status(&self, _server_id: &str) -> Option<McpOAuthStatus> {
        None
    }
}

/// Built-in no-op `ExternalMcpResolver` used by standalone `AgentRuntime::open` callers.
#[derive(Clone, Debug, Default)]
pub struct DefaultExternalMcpResolver;

impl ExternalMcpResolver for DefaultExternalMcpResolver {
    /// Returns an empty list in standalone mode.
    fn list_configs(&self) -> Vec<ExternalMcpServerConfig> {
        Vec::new()
    }

    /// Always returns not-found in standalone mode without touching disk.
    fn resolve_for_connection(
        &self,
        server_id: &str,
    ) -> Result<ResolvedExternalMcpServer, ExternalMcpResolveError> {
        Err(ExternalMcpResolveError::InvalidConfig(format!(
            "External MCP server '{server_id}' not found"
        )))
    }

    /// Returns no secret values in standalone mode.
    fn collect_active_secret_values(&self) -> Result<Vec<String>, ExternalMcpResolveError> {
        Ok(Vec::new())
    }
}
