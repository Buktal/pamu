//! Authenticated HTTP endpoint validation, lightweight connection probing, and model discovery
//! for provider instances configured in API Key mode (Claude, Codex, OpenCode, Pi).
//! Enforces strict URL validation, bounded timeouts and body sizes, JSON model-payload verification,
//! and zero raw API key leakage across `Debug` output and error messages.

use std::{
    collections::HashSet, error::Error as _, fmt, net::SocketAddr, sync::Arc, time::Duration,
};

use pamu_platform::http::{
    BoundedHttpError, build_no_redirect_http_client_with_dns_resolver, is_loopback_url,
    read_bounded_response,
};
use pamu_provider_api::{
    ModelInfo, ProviderAuthStatus, ProviderError, lookup_env_non_empty,
    redaction::redact_secrets_with_values,
};
use serde_json::Value;
use url::Url;

/// Bounded timeout for one API-key endpoint connection or model-list probe.
const API_ENDPOINT_PROBE_TIMEOUT: Duration = Duration::from_secs(10);

/// Maximum response body size read from `/models` or `/v1/models` (2 MiB).
const API_ENDPOINT_MAX_RESPONSE_BYTES: usize = 2 * 1024 * 1024;

/// Default official Anthropic API base URL.
const DEFAULT_ANTHROPIC_BASE_URL: &str = "https://api.anthropic.com";

/// Default official OpenAI API base URL.
const DEFAULT_OPENAI_BASE_URL: &str = "https://api.openai.com/v1";

/// Default OpenRouter OpenAI-compatible API base URL.
const DEFAULT_OPENROUTER_BASE_URL: &str = "https://openrouter.ai/api/v1";

/// Default DeepSeek OpenAI-compatible API base URL.
const DEFAULT_DEEPSEEK_BASE_URL: &str = "https://api.deepseek.com/v1";

/// Wire protocol spoken by a configured API-key endpoint.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ApiProtocol {
    Anthropic,
    OpenAi,
}

/// Validated API-key endpoint configuration resolved from a provider instance's environment.
#[derive(Clone, PartialEq, Eq)]
pub struct ConfiguredApiEndpoint {
    pub protocol: ApiProtocol,
    pub api_key_env: String,
    pub api_key: String,
    pub models_url: Url,
    pub auth_label: String,
    pub model_prefix: Option<&'static str>,
    pub use_bearer_for_anthropic: bool,
}

impl fmt::Debug for ConfiguredApiEndpoint {
    /// Formats endpoint metadata while strictly redacting `api_key`.
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ConfiguredApiEndpoint")
            .field("protocol", &self.protocol)
            .field("api_key_env", &self.api_key_env)
            .field("api_key", &"[REDACTED]")
            .field("models_url", &self.models_url.as_str())
            .field("auth_label", &self.auth_label)
            .field("model_prefix", &self.model_prefix)
            .finish()
    }
}

/// Structured, secret-free failure returned during API-key endpoint validation or probing.
#[derive(Clone, Debug, PartialEq, Eq, thiserror::Error)]
pub enum ApiEndpointError {
    #[error("Invalid API Base URL: must start with http:// or https:// and include a valid host")]
    InvalidBaseUrl,
    #[error("API key is required")]
    MissingApiKey,
    #[error("API authentication failed (HTTP {0})")]
    Unauthorized(u16),
    #[error("API endpoint returned HTTP {0}")]
    HttpStatus(u16),
    #[error("Timed out connecting to API endpoint")]
    Timeout,
    #[error("Could not connect to API endpoint")]
    ConnectFailed,
    #[error("API endpoint returned an unexpected response")]
    UnexpectedResponse,
    #[error("API endpoint response exceeded size limit")]
    ResponseTooLarge,
}

impl ApiEndpointError {
    /// Converts this endpoint probe failure into a typed `ProviderError`.
    pub fn into_provider_error(self) -> ProviderError {
        match self {
            Self::InvalidBaseUrl => ProviderError::InvalidConfig(self.to_string()),
            Self::MissingApiKey | Self::Unauthorized(_) => {
                ProviderError::AuthFailed(self.to_string())
            }
            Self::HttpStatus(_) | Self::UnexpectedResponse | Self::ResponseTooLarge => {
                ProviderError::Protocol(self.to_string())
            }
            Self::Timeout | Self::ConnectFailed => {
                ProviderError::ConnectionFailed(self.to_string())
            }
        }
    }
}

/// Upper bound on models extracted from one `/models` payload within the 2 MiB response cap.
pub(crate) const MAX_API_DISCOVERED_MODELS: usize = 2_000;

/// Returns true when `ip` is link-local, unspecified, or cloud-metadata SSRF target,
/// while keeping loopback and RFC 1918 private LAN addresses allowed for local inference servers.
fn is_blocked_api_ip(ip: std::net::IpAddr) -> bool {
    const ALIBABA_IMDS_V4: std::net::Ipv4Addr = std::net::Ipv4Addr::new(100, 100, 100, 200);
    const AZURE_WIRESERVER_V4: std::net::Ipv4Addr = std::net::Ipv4Addr::new(168, 63, 129, 16);
    const AWS_IMDS_V6: std::net::Ipv6Addr =
        std::net::Ipv6Addr::new(0xfd00, 0x0ec2, 0, 0, 0, 0, 0, 0x0254);

    match ip {
        std::net::IpAddr::V4(v4) => {
            v4.octets()[0] == 0
                || v4.is_link_local()
                || v4 == ALIBABA_IMDS_V4
                || v4 == AZURE_WIRESERVER_V4
        }
        std::net::IpAddr::V6(v6) => {
            if v6.is_unspecified() || v6.is_unicast_link_local() || v6 == AWS_IMDS_V6 {
                return true;
            }
            if let Some(mapped) = v6.to_ipv4_mapped() {
                return is_blocked_api_ip(std::net::IpAddr::V4(mapped));
            }
            if !v6.is_loopback()
                && let Some(compat) = v6.to_ipv4()
            {
                return is_blocked_api_ip(std::net::IpAddr::V4(compat));
            }
            let segs = v6.segments();
            // RFC 2765 IPv4-translated IPv6 prefix (`::ffff:0:0:0/96`).
            if segs[0..4] == [0, 0, 0, 0] && segs[4] == 0xffff && segs[5] == 0 {
                let embedded =
                    std::net::Ipv4Addr::from(((segs[6] as u32) << 16) | (segs[7] as u32));
                return is_blocked_api_ip(std::net::IpAddr::V4(embedded));
            }
            // RFC 6052 well-known NAT64 prefix (`64:ff9b::/96`).
            if segs[0] == 0x0064
                && segs[1] == 0xff9b
                && segs[2] == 0
                && segs[3] == 0
                && segs[4] == 0
                && segs[5] == 0
            {
                let embedded =
                    std::net::Ipv4Addr::from(((segs[6] as u32) << 16) | (segs[7] as u32));
                return is_blocked_api_ip(std::net::IpAddr::V4(embedded));
            }
            // RFC 8215 local-use NAT64 prefix (`64:ff9b:1::/48`).
            if segs[0] == 0x0064 && segs[1] == 0xff9b && segs[2] == 0x0001 {
                return true;
            }
            // 6to4 prefix (`2002::/16`) embeds an IPv4 address in segments 1..=2.
            if segs[0] == 0x2002 {
                let embedded =
                    std::net::Ipv4Addr::from(((segs[1] as u32) << 16) | (segs[2] as u32));
                return is_blocked_api_ip(std::net::IpAddr::V4(embedded));
            }
            // Teredo prefix (`2001:0000::/32`) embeds server IPv4 in segments 2..=3 and inverted client IPv4 in 6..=7.
            if segs[0] == 0x2001 && segs[1] == 0x0000 {
                let server = std::net::Ipv4Addr::from(((segs[2] as u32) << 16) | (segs[3] as u32));
                let client =
                    std::net::Ipv4Addr::from(!(((segs[6] as u32) << 16) | (segs[7] as u32)));
                return is_blocked_api_ip(std::net::IpAddr::V4(server))
                    || is_blocked_api_ip(std::net::IpAddr::V4(client));
            }
            false
        }
    }
}

/// Validates an API Base URL (http/https only, non-empty host, no control chars, userinfo, query,
/// fragment, unspecified/link-local/IMDS IPs, or well-known cloud metadata hostnames).
pub fn validate_api_base_url(raw: &str) -> Result<Url, ApiEndpointError> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed
            .chars()
            .any(|ch| ch.is_ascii_control() || ch.is_whitespace())
    {
        return Err(ApiEndpointError::InvalidBaseUrl);
    }
    let parsed = Url::parse(trimmed).map_err(|_| ApiEndpointError::InvalidBaseUrl)?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return Err(ApiEndpointError::InvalidBaseUrl);
    }
    if !parsed.has_host() || parsed.host_str().is_none_or(str::is_empty) {
        return Err(ApiEndpointError::InvalidBaseUrl);
    }
    if !parsed.username().is_empty()
        || parsed.password().is_some()
        || parsed.query().is_some()
        || parsed.fragment().is_some()
    {
        return Err(ApiEndpointError::InvalidBaseUrl);
    }
    match parsed.host() {
        Some(url::Host::Ipv4(v4)) if is_blocked_api_ip(std::net::IpAddr::V4(v4)) => {
            return Err(ApiEndpointError::InvalidBaseUrl);
        }
        Some(url::Host::Ipv6(v6)) if is_blocked_api_ip(std::net::IpAddr::V6(v6)) => {
            return Err(ApiEndpointError::InvalidBaseUrl);
        }
        Some(url::Host::Domain(domain)) => {
            let lower = domain.trim_end_matches('.').to_ascii_lowercase();
            if matches!(
                lower.as_str(),
                "metadata.google.internal" | "metadata.goog" | "metadata.azure.internal"
            ) {
                return Err(ApiEndpointError::InvalidBaseUrl);
            }
        }
        _ => {}
    }
    Ok(parsed)
}

/// Builds the concrete `/models` or `/v1/models` endpoint URL from a validated base URL and protocol.
pub fn build_models_endpoint_url(
    base_url: &Url,
    protocol: ApiProtocol,
) -> Result<Url, ApiEndpointError> {
    let mut url = base_url.clone();
    let trimmed_path = url.path().trim_end_matches('/');
    let next_path = match protocol {
        ApiProtocol::Anthropic => {
            if trimmed_path.ends_with("/v1/models") || trimmed_path.ends_with("/models") {
                trimmed_path.to_string()
            } else if trimmed_path.ends_with("/v1") {
                format!("{trimmed_path}/models")
            } else if trimmed_path.is_empty() {
                "/v1/models".to_string()
            } else {
                format!("{trimmed_path}/v1/models")
            }
        }
        ApiProtocol::OpenAi => {
            if trimmed_path.ends_with("/models") {
                trimmed_path.to_string()
            } else if trimmed_path.is_empty() {
                "/v1/models".to_string()
            } else {
                format!("{trimmed_path}/models")
            }
        }
    };
    url.set_path(&next_path);
    Ok(url)
}

/// Resolves a Claude instance's API-key endpoint when `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`,
/// or `ANTHROPIC_BASE_URL` is configured on the instance; returns `None` in official login mode.
pub fn resolve_claude_api_endpoint(
    environment: &[(String, String)],
) -> Option<Result<ConfiguredApiEndpoint, ApiEndpointError>> {
    let api_key = lookup_env_non_empty(environment, "ANTHROPIC_API_KEY");
    let auth_token = lookup_env_non_empty(environment, "ANTHROPIC_AUTH_TOKEN");
    let base_url_raw = lookup_env_non_empty(environment, "ANTHROPIC_BASE_URL");
    if api_key.is_none() && auth_token.is_none() && base_url_raw.is_none() {
        return None;
    }
    let (api_key_env, key_value, use_bearer) = match (api_key, auth_token) {
        (Some(val), _) => ("ANTHROPIC_API_KEY", val, false),
        (None, Some(val)) => ("ANTHROPIC_AUTH_TOKEN", val, true),
        (None, None) => return Some(Err(ApiEndpointError::MissingApiKey)),
    };
    let parsed_base =
        match validate_api_base_url(base_url_raw.unwrap_or(DEFAULT_ANTHROPIC_BASE_URL)) {
            Ok(url) => url,
            Err(err) => return Some(Err(err)),
        };
    let models_url = match build_models_endpoint_url(&parsed_base, ApiProtocol::Anthropic) {
        Ok(url) => url,
        Err(err) => return Some(Err(err)),
    };
    Some(Ok(ConfiguredApiEndpoint {
        protocol: ApiProtocol::Anthropic,
        api_key_env: api_key_env.to_string(),
        api_key: key_value.trim().to_string(),
        models_url,
        auth_label: "Anthropic API Key".to_string(),
        model_prefix: None,
        use_bearer_for_anthropic: use_bearer,
    }))
}

/// Resolves a Codex instance's API-key endpoint when `OPENAI_API_KEY` or `OPENAI_BASE_URL`
/// is configured on the instance; returns `None` in official ChatGPT login mode.
pub fn resolve_codex_api_endpoint(
    environment: &[(String, String)],
) -> Option<Result<ConfiguredApiEndpoint, ApiEndpointError>> {
    let api_key = lookup_env_non_empty(environment, "OPENAI_API_KEY");
    let base_url_raw = lookup_env_non_empty(environment, "OPENAI_BASE_URL");
    if api_key.is_none() && base_url_raw.is_none() {
        return None;
    }
    let Some(key_value) = api_key else {
        return Some(Err(ApiEndpointError::MissingApiKey));
    };
    let parsed_base = match validate_api_base_url(base_url_raw.unwrap_or(DEFAULT_OPENAI_BASE_URL)) {
        Ok(url) => url,
        Err(err) => return Some(Err(err)),
    };
    let models_url = match build_models_endpoint_url(&parsed_base, ApiProtocol::OpenAi) {
        Ok(url) => url,
        Err(err) => return Some(Err(err)),
    };
    Some(Ok(ConfiguredApiEndpoint {
        protocol: ApiProtocol::OpenAi,
        api_key_env: "OPENAI_API_KEY".to_string(),
        api_key: key_value.trim().to_string(),
        models_url,
        auth_label: "OpenAI API Key".to_string(),
        model_prefix: None,
        use_bearer_for_anthropic: false,
    }))
}

/// Resolves an OpenCode or Pi instance's API-key endpoint when managed API credentials or Base URLs
/// are configured on the instance; returns `None` when relying on local `auth.json` / CLI defaults.
pub fn resolve_multi_provider_api_endpoint(
    environment: &[(String, String)],
    prefix_models: bool,
) -> Option<Result<ConfiguredApiEndpoint, ApiEndpointError>> {
    let anthropic_url = lookup_env_non_empty(environment, "ANTHROPIC_BASE_URL");
    let anthropic_key = lookup_env_non_empty(environment, "ANTHROPIC_API_KEY");
    let anthropic_token = lookup_env_non_empty(environment, "ANTHROPIC_AUTH_TOKEN");
    let openai_url = lookup_env_non_empty(environment, "OPENAI_BASE_URL");
    let openai_key = lookup_env_non_empty(environment, "OPENAI_API_KEY");
    let openrouter_key = lookup_env_non_empty(environment, "OPENROUTER_API_KEY");
    let deepseek_key = lookup_env_non_empty(environment, "DEEPSEEK_API_KEY");

    let has_anthropic_cred = anthropic_key.is_some() || anthropic_token.is_some();
    let has_anthropic = anthropic_url.is_some() || has_anthropic_cred;
    let has_openai_cred =
        openai_key.is_some() || openrouter_key.is_some() || deepseek_key.is_some();
    let has_openai = openai_url.is_some() || has_openai_cred;

    if !has_anthropic && !has_openai {
        return None;
    }

    if has_anthropic_cred || (has_anthropic && !has_openai_cred) {
        return resolve_claude_api_endpoint(environment).map(|res| {
            res.map(|mut ep| {
                if prefix_models {
                    ep.model_prefix = Some("anthropic");
                }
                ep
            })
        });
    }

    let (api_key_env, key_value, resolved_base, prefix) = if let Some(val) = openai_key {
        (
            "OPENAI_API_KEY",
            val,
            openai_url.unwrap_or(DEFAULT_OPENAI_BASE_URL),
            "openai",
        )
    } else if let Some(val) = openrouter_key {
        (
            "OPENROUTER_API_KEY",
            val,
            lookup_env_non_empty(environment, "OPENROUTER_BASE_URL")
                .unwrap_or(DEFAULT_OPENROUTER_BASE_URL),
            "openrouter",
        )
    } else if let Some(val) = deepseek_key {
        (
            "DEEPSEEK_API_KEY",
            val,
            lookup_env_non_empty(environment, "DEEPSEEK_BASE_URL")
                .unwrap_or(DEFAULT_DEEPSEEK_BASE_URL),
            "deepseek",
        )
    } else {
        return Some(Err(ApiEndpointError::MissingApiKey));
    };

    let parsed_base = match validate_api_base_url(resolved_base) {
        Ok(url) => url,
        Err(err) => return Some(Err(err)),
    };
    let models_url = match build_models_endpoint_url(&parsed_base, ApiProtocol::OpenAi) {
        Ok(url) => url,
        Err(err) => return Some(Err(err)),
    };
    Some(Ok(ConfiguredApiEndpoint {
        protocol: ApiProtocol::OpenAi,
        api_key_env: api_key_env.to_string(),
        api_key: key_value.trim().to_string(),
        models_url,
        auth_label: format!("API Key ({api_key_env})"),
        model_prefix: prefix_models.then_some(prefix),
        use_bearer_for_anthropic: false,
    }))
}

/// Performs a real, bounded-timeout authenticated probe against `endpoint` and returns
/// `Authenticated` on a valid JSON models response or `Unauthenticated` with a redacted detail.
pub async fn probe_api_endpoint_auth(
    endpoint: &ConfiguredApiEndpoint,
    secret_values: &[String],
) -> ProviderAuthStatus {
    match probe_api_endpoint_models(endpoint, secret_values).await {
        Ok(_) => ProviderAuthStatus::Authenticated {
            label: Some(endpoint.auth_label.clone()),
            account: None,
        },
        Err(error) => ProviderAuthStatus::Unauthenticated {
            detail: Some(error.to_string()),
        },
    }
}

/// Sentinel error surfaced by `SafeApiEndpointDnsResolver` when DNS returns a blocked SSRF address.
#[derive(Debug)]
struct BlockedApiEndpointIpError;

impl fmt::Display for BlockedApiEndpointIpError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("resolved endpoint IP address is blocked")
    }
}

impl std::error::Error for BlockedApiEndpointIpError {}

/// DNS resolver validating every resolved IP against `is_blocked_api_ip` at connect time to prevent
/// DNS rebinding TOCTOU. Note: when a user-configured HTTP/SOCKS proxy resolves DNS remotely,
/// `validate_api_base_url` still guards literal IPs and known cloud metadata hostnames.
struct SafeApiEndpointDnsResolver;

impl reqwest::dns::Resolve for SafeApiEndpointDnsResolver {
    fn resolve(&self, name: reqwest::dns::Name) -> reqwest::dns::Resolving {
        let host = name.as_str().to_string();
        Box::pin(async move {
            let addrs: Vec<SocketAddr> = tokio::time::timeout(
                Duration::from_secs(2),
                tokio::net::lookup_host((host.as_str(), 0)),
            )
            .await
            .map_err(|_| -> Box<dyn std::error::Error + Send + Sync> {
                Box::new(std::io::Error::new(
                    std::io::ErrorKind::TimedOut,
                    "DNS resolution timed out",
                ))
            })?
            .map_err(|err| -> Box<dyn std::error::Error + Send + Sync> { Box::new(err) })?
            .collect();
            if addrs.is_empty() {
                return Err(Box::new(std::io::Error::new(
                    std::io::ErrorKind::NotFound,
                    "DNS resolution returned no addresses",
                ))
                    as Box<dyn std::error::Error + Send + Sync>);
            }
            if addrs.iter().any(|addr| is_blocked_api_ip(addr.ip())) {
                return Err(
                    Box::new(BlockedApiEndpointIpError) as Box<dyn std::error::Error + Send + Sync>
                );
            }
            let iter: reqwest::dns::Addrs = Box::new(addrs.into_iter());
            Ok(iter)
        })
    }
}

/// Queries `endpoint.models_url` with the configured API key and bounded timeout/body size,
/// validating the HTTP status and JSON model list payload without leaking credentials.
pub async fn probe_api_endpoint_models(
    endpoint: &ConfiguredApiEndpoint,
    secret_values: &[String],
) -> Result<Vec<ModelInfo>, ApiEndpointError> {
    let client = build_no_redirect_http_client_with_dns_resolver(
        is_loopback_url(&endpoint.models_url),
        API_ENDPOINT_PROBE_TIMEOUT,
        Arc::new(SafeApiEndpointDnsResolver),
    )
    .map_err(|_| ApiEndpointError::ConnectFailed)?;

    let mut request = client
        .get(endpoint.models_url.clone())
        .header(reqwest::header::ACCEPT, "application/json")
        .timeout(API_ENDPOINT_PROBE_TIMEOUT);

    request = match endpoint.protocol {
        ApiProtocol::Anthropic => {
            let req = request.header("anthropic-version", "2023-06-01");
            if endpoint.use_bearer_for_anthropic {
                req.bearer_auth(&endpoint.api_key)
            } else {
                req.header("x-api-key", &endpoint.api_key)
            }
        }
        ApiProtocol::OpenAi => request.bearer_auth(&endpoint.api_key),
    };

    let response = tokio::time::timeout(API_ENDPOINT_PROBE_TIMEOUT, request.send())
        .await
        .map_err(|_| ApiEndpointError::Timeout)?
        .map_err(|err| classify_reqwest_error(&err, &endpoint.api_key, secret_values))?;

    let status = response.status();
    if matches!(status.as_u16(), 401 | 403) {
        return Err(ApiEndpointError::Unauthorized(status.as_u16()));
    }
    if !status.is_success() {
        return Err(ApiEndpointError::HttpStatus(status.as_u16()));
    }

    let body = tokio::time::timeout(
        API_ENDPOINT_PROBE_TIMEOUT,
        read_bounded_response(response, API_ENDPOINT_MAX_RESPONSE_BYTES),
    )
    .await
    .map_err(|_| ApiEndpointError::Timeout)?
    .map_err(|err| match err {
        BoundedHttpError::Timeout => ApiEndpointError::Timeout,
        BoundedHttpError::TooLarge { .. } => ApiEndpointError::ResponseTooLarge,
        BoundedHttpError::HttpStatus(code) => ApiEndpointError::HttpStatus(code),
        BoundedHttpError::Request(_) | BoundedHttpError::Stream(_) => {
            ApiEndpointError::ConnectFailed
        }
    })?;

    let parsed: Value =
        serde_json::from_slice(&body).map_err(|_| ApiEndpointError::UnexpectedResponse)?;
    parse_models_payload(&parsed, endpoint.model_prefix)
}

/// Classifies a `reqwest::Error` into a secret-free `ApiEndpointError`, logging a redacted diagnostic.
fn classify_reqwest_error(
    error: &reqwest::Error,
    api_key: &str,
    secret_values: &[String],
) -> ApiEndpointError {
    let mut source = error.source();
    while let Some(err) = source {
        if err.is::<BlockedApiEndpointIpError>() {
            return ApiEndpointError::InvalidBaseUrl;
        }
        source = err.source();
    }
    let mut secrets = secret_values.to_vec();
    if !api_key.is_empty() {
        secrets.push(api_key.to_string());
    }
    let scrubbed = redact_secrets_with_values(&error.to_string(), &secrets);
    log::debug!("api endpoint probe failed: {scrubbed}");
    if error.is_timeout() {
        ApiEndpointError::Timeout
    } else {
        ApiEndpointError::ConnectFailed
    }
}

/// Parses an Anthropic or OpenAI-compatible JSON `/models` payload into normalized `ModelInfo` items.
fn parse_models_payload(
    payload: &Value,
    model_prefix: Option<&str>,
) -> Result<Vec<ModelInfo>, ApiEndpointError> {
    let entries = payload
        .get("data")
        .and_then(Value::as_array)
        .or_else(|| payload.get("models").and_then(Value::as_array))
        .ok_or(ApiEndpointError::UnexpectedResponse)?;

    let mut seen = HashSet::new();
    let mut models = Vec::with_capacity(entries.len().min(MAX_API_DISCOVERED_MODELS));
    for entry in entries {
        if models.len() >= MAX_API_DISCOVERED_MODELS {
            break;
        }
        let Some(raw_id) = entry
            .get("id")
            .or_else(|| entry.get("model"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|id| !id.is_empty())
        else {
            continue;
        };
        let id = match model_prefix {
            Some(prefix) if !raw_id.contains('/') => format!("{prefix}/{raw_id}"),
            _ => raw_id.to_string(),
        };
        if !seen.insert(id.to_ascii_lowercase()) {
            continue;
        }
        let display_name = entry
            .get("display_name")
            .or_else(|| entry.get("displayName"))
            .or_else(|| entry.get("name"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|name| !name.is_empty())
            .map(str::to_string)
            .unwrap_or_else(|| id.clone());
        let description = entry
            .get("description")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|desc| !desc.is_empty())
            .map(str::to_string);
        let context_window = entry
            .get("context_window")
            .or_else(|| entry.get("contextWindow"))
            .or_else(|| entry.get("context_length"))
            .or_else(|| entry.get("max_context_tokens"))
            .and_then(Value::as_u64)
            .filter(|val| *val > 0);
        let supports_vision = entry
            .get("supports_vision")
            .or_else(|| entry.get("supportsVision"))
            .and_then(Value::as_bool)
            .unwrap_or(false);
        models.push(ModelInfo {
            id,
            display_name,
            description,
            supports_vision,
            effort_levels: Vec::new(),
            default_effort: None,
            context_window,
        });
    }
    Ok(models)
}
