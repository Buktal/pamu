//! CRUD input patch DTOs, in-memory hydrated external MCP server models, and the
//! `ExternalMcpResolver` dependency-inversion port implemented by the desktop host.

use std::fmt;

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use ts_rs::TS;

use crate::{CONTRACTS_FILE, ProviderEnvVarPatch, SecretFieldPatch};

use super::{ExternalMcpServerConfig, default_true};

/// Patch payload describing one HTTP header entry during external MCP server creation or update.
#[derive(Clone, PartialEq, Eq, Deserialize, Serialize, TS, specta::Type)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct ExternalMcpHeaderPatch {
    pub name: String,
    #[serde(default)]
    pub sensitive: bool,
    #[serde(default)]
    pub value: Option<String>,
    #[serde(default)]
    pub secret: SecretFieldPatch,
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
#[derive(Clone, Debug, Default, PartialEq, Eq, Deserialize, Serialize, TS, specta::Type)]
#[serde(tag = "kind", rename_all = "snake_case")]
#[ts(export_to = CONTRACTS_FILE)]
pub enum ExternalMcpAuthPatch {
    #[default]
    None,
    #[serde(rename_all = "camelCase")]
    Bearer {
        #[serde(default)]
        token: SecretFieldPatch,
    },
    CustomHeaders,
    #[serde(rename = "oauth2", rename_all = "camelCase")]
    OAuth2 {
        #[serde(default)]
        client_id: Option<String>,
        #[serde(default)]
        authorization_url: Option<String>,
        #[serde(default)]
        token_url: Option<String>,
        #[serde(default)]
        scopes: Vec<String>,
    },
}

/// Transport configuration input accepted when creating or updating a user-level external MCP server.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize, TS, specta::Type)]
#[serde(tag = "type", rename_all = "snake_case")]
#[ts(export_to = CONTRACTS_FILE)]
pub enum ExternalMcpTransportInput {
    #[serde(rename_all = "camelCase")]
    Stdio {
        command: String,
        #[serde(default)]
        args: Vec<String>,
        #[serde(default)]
        cwd: Option<String>,
        #[serde(default)]
        env: Vec<ProviderEnvVarPatch>,
    },
    #[serde(rename_all = "camelCase")]
    StreamableHttp {
        url: String,
        #[serde(default)]
        headers: Vec<ExternalMcpHeaderPatch>,
        #[serde(default)]
        auth: ExternalMcpAuthPatch,
    },
    #[serde(rename_all = "camelCase")]
    Sse {
        url: String,
        #[serde(default)]
        headers: Vec<ExternalMcpHeaderPatch>,
        #[serde(default)]
        auth: ExternalMcpAuthPatch,
    },
}

/// Payload accepted by desktop IPC to create a new user-level external MCP server.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize, TS, specta::Type)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct CreateExternalMcpServerInput {
    #[serde(default)]
    #[ts(optional = nullable)]
    pub id: Option<String>,
    pub name: String,
    #[serde(default = "default_true")]
    pub enabled: bool,
    pub transport: ExternalMcpTransportInput,
}

/// Payload accepted by desktop IPC to update an existing user-level external MCP server.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize, TS, specta::Type)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct UpdateExternalMcpServerInput {
    pub id: String,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub name: Option<String>,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub enabled: Option<bool>,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub transport: Option<ExternalMcpTransportInput>,
}

/// In-memory hydrated transport parameters used exclusively by the host-side external MCP router
/// right before establishing an upstream connection. Never serialized or exported across IPC.
#[derive(Clone, PartialEq, Eq)]
pub enum HydratedExternalMcpTransport {
    Stdio {
        command: String,
        args: Vec<String>,
        cwd: Option<String>,
        env: Vec<(String, String)>,
    },
    StreamableHttp {
        url: String,
        headers: Vec<(String, String)>,
        bearer_token: Option<String>,
    },
    Sse {
        url: String,
        headers: Vec<(String, String)>,
        bearer_token: Option<String>,
    },
}

impl fmt::Debug for HydratedExternalMcpTransport {
    /// Formats transport metadata while redacting all env values, header values, and bearer tokens.
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Stdio {
                command,
                args,
                cwd,
                env,
            } => {
                let env_keys: Vec<&str> = env.iter().map(|(k, _)| k.as_str()).collect();
                f.debug_struct("Stdio")
                    .field("command", command)
                    .field("args_len", &args.len())
                    .field("cwd", cwd)
                    .field("env_keys", &env_keys)
                    .finish()
            }
            Self::StreamableHttp {
                url,
                headers,
                bearer_token,
            } => {
                let header_keys: Vec<&str> = headers.iter().map(|(k, _)| k.as_str()).collect();
                f.debug_struct("StreamableHttp")
                    .field("url_present", &!url.is_empty())
                    .field("header_keys", &header_keys)
                    .field("bearer_token", &bearer_token.as_ref().map(|_| "[REDACTED]"))
                    .finish()
            }
            Self::Sse {
                url,
                headers,
                bearer_token,
            } => {
                let header_keys: Vec<&str> = headers.iter().map(|(k, _)| k.as_str()).collect();
                f.debug_struct("Sse")
                    .field("url_present", &!url.is_empty())
                    .field("header_keys", &header_keys)
                    .field("bearer_token", &bearer_token.as_ref().map(|_| "[REDACTED]"))
                    .finish()
            }
        }
    }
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
            HydratedExternalMcpTransport::Stdio {
                command,
                args,
                cwd,
                env,
            } => {
                hasher.update(b"stdio");
                feed(&mut hasher, b"cmd:", command);
                for arg in args {
                    feed(&mut hasher, b"arg:", arg);
                }
                if let Some(dir) = cwd {
                    feed(&mut hasher, b"cwd:", dir);
                }
                let mut sorted_env = env.clone();
                sorted_env.sort();
                for (k, v) in sorted_env {
                    feed(&mut hasher, b"ek:", &k);
                    feed(&mut hasher, b"ev:", &v);
                }
            }
            HydratedExternalMcpTransport::StreamableHttp {
                url,
                headers,
                bearer_token,
            } => {
                hasher.update(b"http");
                feed(&mut hasher, b"url:", url);
                let mut sorted_headers = headers.clone();
                sorted_headers.sort();
                for (k, v) in sorted_headers {
                    feed(&mut hasher, b"hk:", &k);
                    feed(&mut hasher, b"hv:", &v);
                }
                if let Some(tok) = bearer_token {
                    feed(&mut hasher, b"tok:", tok);
                }
            }
            HydratedExternalMcpTransport::Sse {
                url,
                headers,
                bearer_token,
            } => {
                hasher.update(b"sse");
                feed(&mut hasher, b"url:", url);
                let mut sorted_headers = headers.clone();
                sorted_headers.sort();
                for (k, v) in sorted_headers {
                    feed(&mut hasher, b"hk:", &k);
                    feed(&mut hasher, b"hv:", &v);
                }
                if let Some(tok) = bearer_token {
                    feed(&mut hasher, b"tok:", tok);
                }
            }
        }
    }
    crate::util::format_hex_lower(&hasher.finalize())
}

/// Typed failure returned by `ExternalMcpResolver::resolve_for_connection` when hydration fails.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ExternalMcpResolveError {
    MissingCredentials {
        missing_fields: Vec<String>,
        message: String,
    },
    InvalidConfig(String),
}

impl std::fmt::Display for ExternalMcpResolveError {
    /// Renders the underlying resolution error message.
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::MissingCredentials { message, .. } | Self::InvalidConfig(message) => {
                f.write_str(message)
            }
        }
    }
}

impl std::error::Error for ExternalMcpResolveError {}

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
    fn collect_active_secret_values(&self) -> Vec<String>;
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
    fn collect_active_secret_values(&self) -> Vec<String> {
        Vec::new()
    }
}
