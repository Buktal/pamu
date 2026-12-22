//! Secret-free external MCP server configuration contracts, explicit capacity bounds,
//! validation helpers, and the `ExternalMcpResolver` runtime dependency-inversion seam.
//!
//! Plaintext credentials NEVER appear in serialized `ExternalMcpServerConfig`; they are stored
//! in `InstanceSecretStore` behind 1:1 `sec_*` handles and hydrated strictly in memory inside
//! `ResolvedExternalMcpServer` immediately before opening an upstream MCP connection.

use std::collections::HashSet;

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::{
    CONTRACTS_FILE, ProviderEnvVarEntry, is_valid_env_var_name, is_valid_instance_id,
    is_valid_secret_ref,
};

/// Upper bound on user-level external MCP server definitions persisted in `settings.json`.
pub const MAX_USER_EXTERNAL_MCP_SERVERS: usize = 64;

/// Upper bound on external MCP server declarations discovered per workspace (e.g. `.mcp.json`).
pub const MAX_WORKSPACE_EXTERNAL_MCP_SERVERS: usize = 64;

/// Upper bound on persisted workspace extension trust records per parent workspace.
pub const MAX_WORKSPACE_EXTENSION_TRUST_RECORDS: usize = 256;

/// Upper bound on discovered project rule files per workspace.
pub const MAX_WORKSPACE_PROJECT_RULES: usize = 32;

/// Maximum UTF-8 bytes read per project rule file preview (100 KiB).
pub const MAX_PROJECT_RULE_PREVIEW_BYTES: usize = 100 * 1024;

/// Upper bound on discovered skills per workspace.
pub const MAX_WORKSPACE_SKILLS: usize = 128;

/// Maximum character length retained for a skill's summary description.
pub const MAX_SKILL_DESCRIPTION_CHARS: usize = 250;

/// Maximum ring-tail byte capacity retained for external MCP diagnostic stderr (4 KiB).
pub const EXTERNAL_MCP_STDERR_MAX_BYTES: usize = 4 * 1024;

/// Timeout in milliseconds for external MCP explicit probe / initialize / `tools/list`.
pub const EXTERNAL_MCP_PROBE_TIMEOUT_MS: u64 = 30_000;

/// Timeout in milliseconds for external MCP liveness `ping` probe on an active connection.
pub const EXTERNAL_MCP_PING_TIMEOUT_MS: u64 = 5_000;

/// Maximum number of concurrent external MCP probes allowed globally.
pub const EXTERNAL_MCP_PROBE_MAX_CONCURRENCY: usize = 4;

/// Maximum length in characters of an external MCP server identifier.
pub const MAX_EXTERNAL_MCP_ID_LEN: usize = 64;

/// Maximum character count of an external MCP server display/protocol name.
pub const MAX_EXTERNAL_MCP_NAME_CHARS: usize = 64;

/// Maximum number of literal command arguments on a stdio external MCP server.
pub const MAX_EXTERNAL_MCP_ARGS: usize = 128;

/// Maximum number of environment variables configured on a stdio external MCP server.
pub const MAX_EXTERNAL_MCP_ENV_VARS: usize = 64;

/// Maximum number of HTTP headers configured on a remote external MCP server.
pub const MAX_EXTERNAL_MCP_HEADERS: usize = 64;

/// Maximum length in bytes of a remote external MCP endpoint URL.
pub const MAX_EXTERNAL_MCP_URL_LEN: usize = 2048;

/// Maximum length in bytes of an HTTP header name.
pub const MAX_EXTERNAL_MCP_HEADER_NAME_LEN: usize = 128;

/// Helper returning `true` for serde defaults on enabled flags.
pub(super) const fn default_true() -> bool {
    true
}

/// Supported upstream transport protocols for external MCP servers.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Deserialize, Serialize, TS, specta::Type)]
#[serde(rename_all = "snake_case")]
#[ts(export_to = CONTRACTS_FILE)]
pub enum ExternalMcpTransportKind {
    Stdio,
    StreamableHttp,
    Sse,
}

/// Persisted, secret-free authentication configuration for remote external MCP transports.
/// Reserves an `oauth2` discriminated variant for future OAuth 2.1 interactive authorization.
#[derive(Clone, Debug, Default, PartialEq, Eq, Deserialize, Serialize, TS, specta::Type)]
#[serde(tag = "kind", rename_all = "snake_case")]
#[ts(export_to = CONTRACTS_FILE)]
pub enum ExternalMcpAuthConfig {
    #[default]
    None,
    #[serde(rename_all = "camelCase")]
    Bearer {
        #[serde(default)]
        token_secret_ref: Option<String>,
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

/// Persisted HTTP header entry on a remote external MCP server.
/// Sensitive headers store only `secret_ref` (`sec_*`) and keep `value` strictly `None`.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize, TS, specta::Type)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct ExternalMcpHeaderEntry {
    pub name: String,
    #[serde(default)]
    pub sensitive: bool,
    #[serde(default)]
    pub value: Option<String>,
    #[serde(default)]
    pub secret_ref: Option<String>,
}

/// Shared persisted, secret-free remote endpoint definition reused by Streamable HTTP and SSE transports.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize, TS, specta::Type)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct ExternalMcpRemoteTransportConfig {
    pub url: String,
    #[serde(default)]
    pub headers: Vec<ExternalMcpHeaderEntry>,
    #[serde(default)]
    pub auth: ExternalMcpAuthConfig,
}

impl ExternalMcpRemoteTransportConfig {
    /// Returns a copy with all opaque `secret_ref` handles stripped from headers and auth.
    pub fn without_secret_refs(&self) -> Self {
        Self {
            url: self.url.clone(),
            headers: strip_header_secret_refs(&self.headers),
            auth: strip_auth_secret_ref(&self.auth),
        }
    }
}

/// Persisted, secret-free transport definition for one external MCP server.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize, TS, specta::Type)]
#[serde(tag = "type", rename_all = "snake_case")]
#[ts(export_to = CONTRACTS_FILE)]
pub enum ExternalMcpTransportConfig {
    #[serde(rename_all = "camelCase")]
    Stdio {
        command: String,
        #[serde(default)]
        args: Vec<String>,
        #[serde(default)]
        cwd: Option<String>,
        #[serde(default)]
        env: Vec<ProviderEnvVarEntry>,
    },
    StreamableHttp(ExternalMcpRemoteTransportConfig),
    Sse(ExternalMcpRemoteTransportConfig),
}

impl ExternalMcpTransportConfig {
    /// Returns the coarse transport kind discriminant for this configuration.
    pub const fn kind(&self) -> ExternalMcpTransportKind {
        match self {
            Self::Stdio { .. } => ExternalMcpTransportKind::Stdio,
            Self::StreamableHttp(_) => ExternalMcpTransportKind::StreamableHttp,
            Self::Sse(_) => ExternalMcpTransportKind::Sse,
        }
    }

    /// Returns a copy with all opaque `secret_ref` handles cleared for sanitized projections.
    pub fn without_secret_refs(&self) -> Self {
        match self {
            Self::Stdio {
                command,
                args,
                cwd,
                env,
            } => Self::Stdio {
                command: command.clone(),
                args: args.clone(),
                cwd: cwd.clone(),
                env: env
                    .iter()
                    .map(|entry| ProviderEnvVarEntry {
                        name: entry.name.clone(),
                        sensitive: entry.sensitive,
                        value: if entry.sensitive {
                            None
                        } else {
                            entry.value.clone()
                        },
                        secret_ref: None,
                    })
                    .collect(),
            },
            Self::StreamableHttp(remote) => Self::StreamableHttp(remote.without_secret_refs()),
            Self::Sse(remote) => Self::Sse(remote.without_secret_refs()),
        }
    }
}

/// Persisted, secret-free user-level external MCP server definition stored in `settings.json`.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize, TS, specta::Type)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct ExternalMcpServerConfig {
    pub id: String,
    pub name: String,
    #[serde(default = "default_true")]
    pub enabled: bool,
    pub transport: ExternalMcpTransportConfig,
}

impl ExternalMcpServerConfig {
    /// Collects every opaque `sec_*` reference owned by this server across auth, headers, and env.
    pub fn owned_secret_refs(&self) -> Vec<String> {
        let mut refs = Vec::new();
        match &self.transport {
            ExternalMcpTransportConfig::Stdio { env, .. } => {
                for entry in env {
                    if let Some(secret_ref) = &entry.secret_ref {
                        refs.push(secret_ref.clone());
                    }
                }
            }
            ExternalMcpTransportConfig::StreamableHttp(remote)
            | ExternalMcpTransportConfig::Sse(remote) => {
                if let ExternalMcpAuthConfig::Bearer {
                    token_secret_ref: Some(secret_ref),
                } = &remote.auth
                {
                    refs.push(secret_ref.clone());
                }
                for entry in &remote.headers {
                    if let Some(secret_ref) = &entry.secret_ref {
                        refs.push(secret_ref.clone());
                    }
                }
            }
        }
        refs
    }

    /// Returns a copy with all `secret_ref` handles stripped.
    pub fn without_secret_refs(&self) -> Self {
        Self {
            id: self.id.clone(),
            name: self.name.clone(),
            enabled: self.enabled,
            transport: self.transport.without_secret_refs(),
        }
    }

    /// Clears all persisted `secret_ref` handles on this server and returns the number cleared.
    pub fn clear_secret_refs(&mut self) -> usize {
        let count = self.owned_secret_refs().len();
        if count == 0 {
            return 0;
        }
        self.transport = self.transport.without_secret_refs();
        count
    }
}

/// Validates an external MCP server identifier (`[a-z0-9][a-z0-9_-]{0,63}`).
pub fn is_valid_external_mcp_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= MAX_EXTERNAL_MCP_ID_LEN && is_valid_instance_id(id)
}

/// Validates an HTTP header name against RFC 7230 token characters without CR/LF or whitespace.
pub fn is_valid_header_name(name: &str) -> bool {
    if name.is_empty() || name.len() > MAX_EXTERNAL_MCP_HEADER_NAME_LEN {
        return false;
    }
    name.bytes().all(|b| {
        b.is_ascii_alphanumeric()
            || matches!(
                b,
                b'!' | b'#'
                    | b'$'
                    | b'%'
                    | b'&'
                    | b'\''
                    | b'*'
                    | b'+'
                    | b'-'
                    | b'.'
                    | b'^'
                    | b'_'
                    | b'`'
                    | b'|'
                    | b'~'
            )
    })
}

/// Validates a persisted user-level external MCP server configuration and its secret-ref invariants.
pub fn validate_external_mcp_config(config: &ExternalMcpServerConfig) -> Result<(), String> {
    if !is_valid_external_mcp_id(&config.id) {
        return Err("Invalid external MCP server ID".into());
    }
    let trimmed_name = config.name.trim();
    if trimmed_name.is_empty()
        || trimmed_name.chars().count() > MAX_EXTERNAL_MCP_NAME_CHARS
        || trimmed_name.contains('\0')
        || trimmed_name.contains('\n')
        || trimmed_name.contains('\r')
    {
        return Err("External MCP server name must be 1..=64 printable characters".into());
    }
    match &config.transport {
        ExternalMcpTransportConfig::Stdio {
            command,
            args,
            cwd,
            env,
        } => validate_stdio_transport(command, args, cwd.as_deref(), env),
        ExternalMcpTransportConfig::StreamableHttp(remote)
        | ExternalMcpTransportConfig::Sse(remote) => {
            validate_remote_transport(&remote.url, &remote.headers, &remote.auth)
        }
    }
}

/// Validates stdio command, arguments, optional cwd, and secret-free environment variable list.
fn validate_stdio_transport(
    command: &str,
    args: &[String],
    cwd: Option<&str>,
    env: &[ProviderEnvVarEntry],
) -> Result<(), String> {
    let trimmed_cmd = command.trim();
    if trimmed_cmd.is_empty()
        || trimmed_cmd.len() > 1024
        || trimmed_cmd.contains('\0')
        || trimmed_cmd.contains('\n')
        || trimmed_cmd.contains('\r')
    {
        return Err("Stdio external MCP server command must be non-empty".into());
    }
    if args.len() > MAX_EXTERNAL_MCP_ARGS {
        return Err(format!(
            "External MCP server args cannot exceed {MAX_EXTERNAL_MCP_ARGS}"
        ));
    }
    if args
        .iter()
        .any(|arg| arg.contains('\0') || arg.len() > 4096)
    {
        return Err("External MCP server argument contains NUL byte or exceeds max length".into());
    }
    if let Some(dir) = cwd
        && (dir.len() > 4096 || dir.contains('\0') || dir.contains('\n') || dir.contains('\r'))
    {
        return Err("External MCP server cwd contains invalid control characters".into());
    }
    if env.len() > MAX_EXTERNAL_MCP_ENV_VARS {
        return Err(format!(
            "External MCP server env vars cannot exceed {MAX_EXTERNAL_MCP_ENV_VARS}"
        ));
    }
    let mut seen_names = HashSet::new();
    for entry in env {
        if !is_valid_env_var_name(&entry.name) {
            return Err(format!("Invalid environment variable name: {}", entry.name));
        }
        if !seen_names.insert(entry.name.to_ascii_uppercase()) {
            return Err(format!(
                "Duplicate environment variable name: {}",
                entry.name
            ));
        }
        if entry.sensitive {
            if entry.value.is_some() {
                return Err(format!(
                    "Sensitive env var {} must not store plaintext value",
                    entry.name
                ));
            }
            if let Some(secret_ref) = &entry.secret_ref
                && !is_valid_secret_ref(secret_ref)
            {
                return Err(format!("Invalid secretRef on env var {}", entry.name));
            }
        } else {
            if entry.secret_ref.is_some() {
                return Err(format!(
                    "Non-sensitive env var {} must not carry secretRef",
                    entry.name
                ));
            }
            if entry
                .value
                .as_deref()
                .is_some_and(|v| v.contains('\0') || v.len() > 8192)
            {
                return Err(format!(
                    "Non-sensitive env var {} contains NUL byte or exceeds max length",
                    entry.name
                ));
            }
        }
    }
    Ok(())
}

/// Validates remote HTTP/SSE endpoint URL, headers, and auth secret references.
fn validate_remote_transport(
    url: &str,
    headers: &[ExternalMcpHeaderEntry],
    auth: &ExternalMcpAuthConfig,
) -> Result<(), String> {
    let trimmed = url.trim();
    let parsed_url = url::Url::parse(trimmed).ok();
    let valid_remote_url = parsed_url
        .as_ref()
        .is_some_and(|parsed| matches!(parsed.scheme(), "http" | "https") && parsed.has_host());
    if trimmed.is_empty()
        || trimmed.len() > MAX_EXTERNAL_MCP_URL_LEN
        || trimmed.contains('\0')
        || trimmed.contains('\n')
        || trimmed.contains('\r')
        || !valid_remote_url
    {
        return Err("Remote external MCP URL must be a valid http:// or https:// URL".into());
    }
    if headers.len() > MAX_EXTERNAL_MCP_HEADERS {
        return Err(format!(
            "External MCP server headers cannot exceed {MAX_EXTERNAL_MCP_HEADERS}"
        ));
    }
    let mut seen_headers = HashSet::new();
    for entry in headers {
        if !is_valid_header_name(&entry.name) {
            return Err(format!("Invalid HTTP header name: {}", entry.name));
        }
        if !seen_headers.insert(entry.name.to_ascii_lowercase()) {
            return Err(format!("Duplicate HTTP header name: {}", entry.name));
        }
        if entry.sensitive {
            if entry.value.is_some() {
                return Err(format!(
                    "Sensitive header {} must not store plaintext value",
                    entry.name
                ));
            }
            if let Some(secret_ref) = &entry.secret_ref
                && !is_valid_secret_ref(secret_ref)
            {
                return Err(format!("Invalid secretRef on header {}", entry.name));
            }
        } else {
            if entry.secret_ref.is_some() {
                return Err(format!(
                    "Non-sensitive header {} must not carry secretRef",
                    entry.name
                ));
            }
            if entry.value.as_deref().is_some_and(|v| {
                v.len() > 8192 || v.contains('\r') || v.contains('\n') || v.contains('\0')
            }) {
                return Err(format!(
                    "Header {} contains invalid CR/LF characters or exceeds max length",
                    entry.name
                ));
            }
        }
    }
    if let ExternalMcpAuthConfig::Bearer { token_secret_ref } = auth {
        if seen_headers.contains("authorization") {
            return Err(
                "Bearer auth cannot be combined with a custom Authorization HTTP header".into(),
            );
        }
        if let Some(secret_ref) = token_secret_ref
            && !is_valid_secret_ref(secret_ref)
        {
            return Err("Invalid secretRef on bearer auth token".into());
        }
    }
    Ok(())
}

/// Clears `secret_ref` and sensitive values from a slice of header entries.
fn strip_header_secret_refs(headers: &[ExternalMcpHeaderEntry]) -> Vec<ExternalMcpHeaderEntry> {
    headers
        .iter()
        .map(|entry| ExternalMcpHeaderEntry {
            name: entry.name.clone(),
            sensitive: entry.sensitive,
            value: if entry.sensitive {
                None
            } else {
                entry.value.clone()
            },
            secret_ref: None,
        })
        .collect()
}

/// Clears `token_secret_ref` from an auth config while preserving structural shape.
fn strip_auth_secret_ref(auth: &ExternalMcpAuthConfig) -> ExternalMcpAuthConfig {
    match auth {
        ExternalMcpAuthConfig::None => ExternalMcpAuthConfig::None,
        ExternalMcpAuthConfig::Bearer { .. } => ExternalMcpAuthConfig::Bearer {
            token_secret_ref: None,
        },
        ExternalMcpAuthConfig::CustomHeaders => ExternalMcpAuthConfig::CustomHeaders,
        ExternalMcpAuthConfig::OAuth2 {
            client_id,
            authorization_url,
            token_url,
            scopes,
        } => ExternalMcpAuthConfig::OAuth2 {
            client_id: client_id.clone(),
            authorization_url: authorization_url.clone(),
            token_url: token_url.clone(),
            scopes: scopes.clone(),
        },
    }
}
