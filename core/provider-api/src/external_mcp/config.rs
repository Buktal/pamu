//! Secret-free external MCP server configuration contracts, explicit capacity bounds,
//! validation helpers, and the `ExternalMcpResolver` runtime dependency-inversion seam.
//!
//! Plaintext credentials NEVER appear in serialized `ExternalMcpServerConfig`; they are stored
//! in `InstanceSecretStore` behind 1:1 `sec_*` handles and hydrated strictly in memory inside
//! `ResolvedExternalMcpServer` immediately before opening an upstream MCP connection.

use std::collections::HashSet;

use serde::{Deserialize, Serialize};

use crate::{
    MAX_ENV_VAR_VALUE_BYTES, ProviderEnvVarEntry, is_valid_secret_ref,
    validate_provider_env_entries,
};

/// Maximum UTF-8 byte length permitted for one non-sensitive HTTP header value.
pub const MAX_HTTP_HEADER_VALUE_BYTES: usize = MAX_ENV_VAR_VALUE_BYTES;

/// Stable internal MCP server ID injected into eligible Pamu thread sessions.
pub const INTERNAL_PAMU_MCP_SERVER_ID: &str = "internal:pamu";

/// Canonical server name exposed to Pamu's internal threads for self-delegation and workbench tools.
pub const INTERNAL_PAMU_MCP_SERVER_NAME: &str = "pamu";

/// CLI subcommand invoking Pamu's windowless single-binary MCP stdio bridge.
pub const PAMU_MCP_SUBCOMMAND: &str = "mcp";

/// Prefix marking ephemeral per-thread Bearer tokens restricted exclusively to internal Listener A.
pub const INTERNAL_MCP_TOKEN_PREFIX: &str = "pamu_int_";

/// Prefix identifying scoped Listener A outbound gateway Bearer tokens (rejected on Listener B and `/mcp`).
pub const OUTBOUND_GATEWAY_TOKEN_PREFIX: &str = "pamu_gw_";

/// Path prefix for Listener A's outbound OAuth 2.1 credential-injection gateway.
pub const OUTBOUND_OAUTH_GATEWAY_PREFIX: &str = "/mcp/up/";

/// CLI flag instructing `pamu mcp` to proxy NDJSON stdio onto a Pamu loopback HTTP endpoint.
pub const PAMU_MCP_HTTP_PROXY_FLAG: &str = "--http-proxy";

/// Environment variable carrying the per-thread Bearer token into `pamu mcp --http-proxy <url>`.
pub const PAMU_MCP_PROXY_TOKEN_ENV: &str = "PAMU_MCP_PROXY_TOKEN";

/// CLI subcommand invoking Pamu's on-demand windowless strict-schema MCP compatibility shim.
pub const PAMU_MCP_COMPAT_SHIM_SUBCOMMAND: &str = "mcp-compat-shim";

/// Environment variable passing JSON-encoded HTTP headers into `pamu mcp-compat-shim --http/--sse`.
pub const PAMU_MCP_SHIM_HEADERS_ENV: &str = "PAMU_MCP_SHIM_HEADERS_JSON";

/// Upper bound on user-level external MCP server definitions persisted in `settings.json`.
pub const MAX_USER_EXTERNAL_MCP_SERVERS: usize = 64;

/// Upper bound on external MCP server declarations discovered per workspace (e.g. `.mcp.json`).
pub const MAX_WORKSPACE_EXTERNAL_MCP_SERVERS: usize = 64;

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

/// Shared startup deadline in milliseconds for external MCP probe (`initialize`, paginated `tools/list`, and initial `list_changed`).
pub const EXTERNAL_MCP_PROBE_TIMEOUT_MS: u64 = 20_000;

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
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Deserialize, Serialize, specta::Type)]
#[serde(rename_all = "snake_case")]
pub enum ExternalMcpTransportKind {
    Stdio,
    StreamableHttp,
    Sse,
}

/// Maximum number of OAuth scopes configured on a remote external MCP server.
pub const MAX_EXTERNAL_MCP_OAUTH_SCOPES: usize = 32;

/// Maximum length in characters of an OAuth client ID or individual scope value.
pub const MAX_EXTERNAL_MCP_OAUTH_FIELD_LEN: usize = 256;

/// OAuth 2.1 sign-in state for user-managed remote external MCP servers.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Deserialize, Serialize, specta::Type)]
#[serde(rename_all = "snake_case")]
pub enum McpOAuthStatus {
    SignedOut,
    SigningIn,
    SignedIn,
    Expired,
}

/// Persisted, secret-free authentication configuration for remote external MCP transports.
#[derive(Clone, Debug, Default, PartialEq, Eq, Deserialize, Serialize, specta::Type)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ExternalMcpAuthConfig {
    #[default]
    None,
    #[serde(rename_all = "camelCase")]
    Bearer {
        #[serde(default)]
        token_secret_ref: Option<String>,
    },
    CustomHeaders,
    #[serde(rename = "oauth", rename_all = "camelCase")]
    OAuth {
        #[serde(default)]
        client_id: Option<String>,
        #[serde(default)]
        client_secret_ref: Option<String>,
        #[serde(default)]
        scopes: Vec<String>,
        #[serde(default)]
        credentials_secret_ref: Option<String>,
    },
}

/// Persisted HTTP header entry on a remote external MCP server.
/// Sensitive headers store only `secret_ref` (`sec_*`) and keep `value` strictly `None`.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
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
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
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
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize, specta::Type)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ExternalMcpTransportConfig {
    #[serde(rename_all = "camelCase")]
    Stdio {
        command: String,
        #[serde(default)]
        args: Vec<String>,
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
            Self::Stdio { command, args, env } => Self::Stdio {
                command: command.clone(),
                args: args.clone(),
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
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct ExternalMcpServerConfig {
    pub id: String,
    pub name: String,
    #[serde(default = "default_true")]
    pub enabled: bool,
    pub transport: ExternalMcpTransportConfig,
}

impl ExternalMcpServerConfig {
    /// Returns whether this user-managed external MCP server uses OAuth 2.1 authentication.
    pub const fn uses_oauth(&self) -> bool {
        matches!(
            &self.transport,
            ExternalMcpTransportConfig::StreamableHttp(remote)
                if matches!(remote.auth, ExternalMcpAuthConfig::OAuth { .. })
        )
    }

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
                match &remote.auth {
                    ExternalMcpAuthConfig::Bearer {
                        token_secret_ref: Some(secret_ref),
                    } => refs.push(secret_ref.clone()),
                    ExternalMcpAuthConfig::OAuth {
                        client_secret_ref,
                        credentials_secret_ref,
                        ..
                    } => {
                        if let Some(secret_ref) = client_secret_ref {
                            refs.push(secret_ref.clone());
                        }
                        if let Some(secret_ref) = credentials_secret_ref {
                            refs.push(secret_ref.clone());
                        }
                    }
                    ExternalMcpAuthConfig::None
                    | ExternalMcpAuthConfig::CustomHeaders
                    | ExternalMcpAuthConfig::Bearer {
                        token_secret_ref: None,
                    } => {}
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
    let bytes = id.as_bytes();
    if bytes.is_empty() || bytes.len() > MAX_EXTERNAL_MCP_ID_LEN {
        return false;
    }
    (bytes[0].is_ascii_lowercase() || bytes[0].is_ascii_digit())
        && bytes[1..]
            .iter()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || *b == b'_' || *b == b'-')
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

/// Typed validation error returned when an `ExternalMcpServerConfig` violates bounds or safety rules.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
#[error("{0}")]
pub struct ExternalMcpConfigError(String);

impl ExternalMcpConfigError {
    /// Wraps a controlled English validation diagnostic message.
    fn new(message: impl Into<String>) -> Self {
        Self(message.into())
    }
}

/// Validates a persisted user-level external MCP server configuration and its secret-ref invariants.
pub fn validate_external_mcp_config(
    config: &ExternalMcpServerConfig,
) -> Result<(), ExternalMcpConfigError> {
    if !is_valid_external_mcp_id(&config.id) {
        return Err(ExternalMcpConfigError::new(
            "Invalid external MCP server ID",
        ));
    }
    let trimmed_name = config.name.trim();
    if trimmed_name.is_empty()
        || trimmed_name.chars().count() > MAX_EXTERNAL_MCP_NAME_CHARS
        || trimmed_name.contains('\0')
        || trimmed_name.contains('\n')
        || trimmed_name.contains('\r')
    {
        return Err(ExternalMcpConfigError::new(
            "External MCP server name must be 1..=64 printable characters",
        ));
    }
    match &config.transport {
        ExternalMcpTransportConfig::Stdio { command, args, env } => {
            validate_stdio_transport(command, args, env)
        }
        ExternalMcpTransportConfig::StreamableHttp(remote) => validate_remote_transport(
            ExternalMcpTransportKind::StreamableHttp,
            &remote.url,
            &remote.headers,
            &remote.auth,
        ),
        ExternalMcpTransportConfig::Sse(remote) => validate_remote_transport(
            ExternalMcpTransportKind::Sse,
            &remote.url,
            &remote.headers,
            &remote.auth,
        ),
    }
}

/// Returns whether `${...}` sits in the authority port position of an HTTP(S) URL template.
fn is_url_port_placeholder_position(prefix: &str, suffix: &str) -> bool {
    if !prefix.ends_with(':') {
        return false;
    }
    let Some((_, authority)) = prefix.split_once("://") else {
        return false;
    };
    !authority.contains(['/', '?', '#'])
        && (suffix.is_empty() || suffix.starts_with(['/', '?', '#']))
}

/// Validates a remote MCP endpoint URL template, permitting `${env:VAR}` (and optionally bare
/// `${VAR}` / `${VAR:-default}` for workspace `.mcp.json` entries) while rejecting whitespace,
/// control characters, oversized values, and non-HTTP(S) schemes.
pub fn is_valid_remote_mcp_url_template(raw: &str, allow_bare_var: bool) -> bool {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.len() > MAX_EXTERNAL_MCP_URL_LEN
        || trimmed
            .chars()
            .any(|ch| ch.is_whitespace() || ch.is_control())
    {
        return false;
    }
    if !trimmed.contains("${") {
        return url::Url::parse(trimmed)
            .is_ok_and(|parsed| matches!(parsed.scheme(), "http" | "https") && parsed.has_host());
    }
    let mut substituted = String::with_capacity(trimmed.len() + 16);
    let mut rest = trimmed;
    let mut index = 0usize;
    while let Some(start) = rest.find("${") {
        substituted.push_str(&rest[..start]);
        let after = &rest[start + 2..];
        let Some(end) = after.find('}') else {
            return false;
        };
        let inner = after[..end].trim();
        let valid_token = if let Some(name) = inner.strip_prefix("env:") {
            !name.trim().is_empty()
        } else if allow_bare_var {
            let var_name = inner
                .split_once(":-")
                .map_or(inner, |(name, _)| name)
                .trim();
            !var_name.is_empty() && crate::is_valid_env_var_name(var_name)
        } else {
            false
        };
        if !valid_token {
            return false;
        }
        let suffix = &after[end + 1..];
        if index == 0 && substituted.is_empty() {
            substituted.push_str("https://placeholder.invalid");
        } else if is_url_port_placeholder_position(&substituted, suffix) {
            substituted.push_str("8080");
        } else {
            substituted.push_str("placeholder");
        }
        index += 1;
        rest = suffix;
    }
    substituted.push_str(rest);
    url::Url::parse(&substituted)
        .is_ok_and(|parsed| matches!(parsed.scheme(), "http" | "https") && parsed.has_host())
}

/// Validates stdio command, arguments, and secret-free environment variable list.
fn validate_stdio_transport(
    command: &str,
    args: &[String],
    env: &[ProviderEnvVarEntry],
) -> Result<(), ExternalMcpConfigError> {
    let trimmed_cmd = command.trim();
    if trimmed_cmd.is_empty()
        || trimmed_cmd.len() > 1024
        || trimmed_cmd.contains('\0')
        || trimmed_cmd.contains('\n')
        || trimmed_cmd.contains('\r')
    {
        return Err(ExternalMcpConfigError::new(
            "Stdio external MCP server command must be non-empty",
        ));
    }
    if args.len() > MAX_EXTERNAL_MCP_ARGS {
        return Err(ExternalMcpConfigError::new(format!(
            "External MCP server args cannot exceed {MAX_EXTERNAL_MCP_ARGS}"
        )));
    }
    if args
        .iter()
        .any(|arg| arg.contains('\0') || arg.len() > 4096)
    {
        return Err(ExternalMcpConfigError::new(
            "External MCP server argument contains NUL byte or exceeds max length",
        ));
    }
    validate_provider_env_entries(env, MAX_EXTERNAL_MCP_ENV_VARS, "External MCP server")
        .map_err(ExternalMcpConfigError::new)
}

/// Validates remote HTTP/SSE endpoint URL, headers, and auth secret references.
fn validate_remote_transport(
    kind: ExternalMcpTransportKind,
    url: &str,
    headers: &[ExternalMcpHeaderEntry],
    auth: &ExternalMcpAuthConfig,
) -> Result<(), ExternalMcpConfigError> {
    if !is_valid_remote_mcp_url_template(url, false) {
        return Err(ExternalMcpConfigError::new(
            "Remote external MCP URL must be a valid http:// or https:// URL",
        ));
    }
    if headers.len() > MAX_EXTERNAL_MCP_HEADERS {
        return Err(ExternalMcpConfigError::new(format!(
            "External MCP server headers cannot exceed {MAX_EXTERNAL_MCP_HEADERS}"
        )));
    }
    let mut seen_headers = HashSet::new();
    for entry in headers {
        if !is_valid_header_name(&entry.name) {
            return Err(ExternalMcpConfigError::new(format!(
                "Invalid HTTP header name: {}",
                entry.name
            )));
        }
        if !seen_headers.insert(entry.name.to_ascii_lowercase()) {
            return Err(ExternalMcpConfigError::new(format!(
                "Duplicate HTTP header name: {}",
                entry.name
            )));
        }
        if entry.sensitive {
            if entry.value.is_some() {
                return Err(ExternalMcpConfigError::new(format!(
                    "Sensitive header {} must not store plaintext value",
                    entry.name
                )));
            }
            if let Some(secret_ref) = &entry.secret_ref
                && !is_valid_secret_ref(secret_ref)
            {
                return Err(ExternalMcpConfigError::new(format!(
                    "Invalid secretRef on header {}",
                    entry.name
                )));
            }
        } else {
            if entry.secret_ref.is_some() {
                return Err(ExternalMcpConfigError::new(format!(
                    "Non-sensitive header {} must not carry secretRef",
                    entry.name
                )));
            }
            if entry.value.as_deref().is_some_and(|v| {
                v.len() > MAX_HTTP_HEADER_VALUE_BYTES
                    || v.contains('\r')
                    || v.contains('\n')
                    || v.contains('\0')
            }) {
                return Err(ExternalMcpConfigError::new(format!(
                    "Header {} contains invalid CR/LF characters or exceeds max length",
                    entry.name
                )));
            }
        }
    }
    match auth {
        ExternalMcpAuthConfig::Bearer { token_secret_ref } => {
            if seen_headers.contains("authorization") {
                return Err(ExternalMcpConfigError::new(
                    "Bearer auth cannot be combined with a custom Authorization HTTP header",
                ));
            }
            if let Some(secret_ref) = token_secret_ref
                && !is_valid_secret_ref(secret_ref)
            {
                return Err(ExternalMcpConfigError::new(
                    "Invalid secretRef on bearer auth token",
                ));
            }
        }
        ExternalMcpAuthConfig::OAuth {
            client_id,
            client_secret_ref,
            scopes,
            credentials_secret_ref,
        } => {
            if kind == ExternalMcpTransportKind::Sse {
                return Err(ExternalMcpConfigError::new(
                    "OAuth 2.1 authentication is supported only for Streamable HTTP remote MCP servers",
                ));
            }
            validate_oauth_auth_config(
                &seen_headers,
                client_id.as_deref(),
                client_secret_ref.as_deref(),
                scopes,
                credentials_secret_ref.as_deref(),
            )?;
        }
        ExternalMcpAuthConfig::None | ExternalMcpAuthConfig::CustomHeaders => {}
    }
    Ok(())
}

/// Validates OAuth 2.1 auth fields, secret references, and absence of conflicting `Authorization` headers.
fn validate_oauth_auth_config(
    seen_headers: &HashSet<String>,
    client_id: Option<&str>,
    client_secret_ref: Option<&str>,
    scopes: &[String],
    credentials_secret_ref: Option<&str>,
) -> Result<(), ExternalMcpConfigError> {
    if seen_headers.contains("authorization") {
        return Err(ExternalMcpConfigError::new(
            "OAuth auth cannot be combined with a custom Authorization HTTP header",
        ));
    }
    if let Some(id) = client_id {
        let trimmed = id.trim();
        if trimmed.is_empty()
            || trimmed.len() > MAX_EXTERNAL_MCP_OAUTH_FIELD_LEN
            || trimmed.chars().any(char::is_control)
        {
            return Err(ExternalMcpConfigError::new(
                "OAuth clientId must be 1..=256 printable characters",
            ));
        }
    }
    if let Some(secret_ref) = client_secret_ref
        && !is_valid_secret_ref(secret_ref)
    {
        return Err(ExternalMcpConfigError::new(
            "Invalid secretRef on OAuth client secret",
        ));
    }
    if let Some(secret_ref) = credentials_secret_ref
        && !is_valid_secret_ref(secret_ref)
    {
        return Err(ExternalMcpConfigError::new(
            "Invalid secretRef on OAuth credentials",
        ));
    }
    if scopes.len() > MAX_EXTERNAL_MCP_OAUTH_SCOPES {
        return Err(ExternalMcpConfigError::new(format!(
            "OAuth scopes cannot exceed {MAX_EXTERNAL_MCP_OAUTH_SCOPES} entries"
        )));
    }
    for scope in scopes {
        let trimmed = scope.trim();
        if trimmed.is_empty()
            || trimmed.len() > MAX_EXTERNAL_MCP_OAUTH_FIELD_LEN
            || trimmed
                .chars()
                .any(|ch| ch.is_whitespace() || ch.is_control())
        {
            return Err(ExternalMcpConfigError::new(
                "OAuth scope entries must be non-empty tokens without whitespace or control characters",
            ));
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

/// Clears all `secret_ref` handles from an auth config while preserving non-secret fields.
fn strip_auth_secret_ref(auth: &ExternalMcpAuthConfig) -> ExternalMcpAuthConfig {
    match auth {
        ExternalMcpAuthConfig::None => ExternalMcpAuthConfig::None,
        ExternalMcpAuthConfig::Bearer { .. } => ExternalMcpAuthConfig::Bearer {
            token_secret_ref: None,
        },
        ExternalMcpAuthConfig::CustomHeaders => ExternalMcpAuthConfig::CustomHeaders,
        ExternalMcpAuthConfig::OAuth {
            client_id, scopes, ..
        } => ExternalMcpAuthConfig::OAuth {
            client_id: client_id.clone(),
            client_secret_ref: None,
            scopes: scopes.clone(),
            credentials_secret_ref: None,
        },
    }
}
