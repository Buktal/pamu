//! Authenticated HTTP endpoint validation, lightweight connection probing, and model discovery
//! for provider instances configured in API Key mode (Claude, Codex, OpenCode, Pi).
//! Enforces strict URL validation, bounded timeouts and body sizes, JSON model-payload verification,
//! and zero raw API key leakage across `Debug` output and error messages.

use std::fmt;

use pamu_platform::http::is_loopback_url;
use pamu_provider_api::{ProviderError, lookup_env_non_empty};
use url::Url;

pub use super::endpoint_probe::{
    probe_api_endpoint_auth, probe_api_endpoint_models, probe_api_endpoints_auth,
    probe_api_endpoints_models,
};

/// Default official Anthropic API base URL.
const DEFAULT_ANTHROPIC_BASE_URL: &str = "https://api.anthropic.com";

/// Default official OpenAI API base URL.
const DEFAULT_OPENAI_BASE_URL: &str = "https://api.openai.com/v1";

/// Default OpenRouter OpenAI-compatible API base URL.
const DEFAULT_OPENROUTER_BASE_URL: &str = "https://openrouter.ai/api/v1";

/// Default DeepSeek OpenAI-compatible API base URL.
const DEFAULT_DEEPSEEK_BASE_URL: &str = "https://api.deepseek.com/v1";

/// Canonical `(api_key_env, base_url_env)` pairs supported by Pamu's API Key endpoint resolver.
/// Verified against `apps/desktop/ui/features/providers/config/providerPresets.ts` in automated tests.
pub const API_ENDPOINT_ENV_PAIRS: &[(&str, &str)] = &[
    ("ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL"),
    ("ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL"),
    ("OPENAI_API_KEY", "OPENAI_BASE_URL"),
    ("OPENROUTER_API_KEY", "OPENROUTER_BASE_URL"),
    ("DEEPSEEK_API_KEY", "DEEPSEEK_BASE_URL"),
];

/// Static descriptor for one OpenAI-compatible provider slot in multi-provider instances.
struct OpenAiSlotSpec {
    api_key_env: &'static str,
    base_url_env: &'static str,
    default_base_url: &'static str,
    model_prefix: &'static str,
}

const MULTI_PROVIDER_OPENAI_SLOTS: &[OpenAiSlotSpec] = &[
    OpenAiSlotSpec {
        api_key_env: "OPENAI_API_KEY",
        base_url_env: "OPENAI_BASE_URL",
        default_base_url: DEFAULT_OPENAI_BASE_URL,
        model_prefix: "openai",
    },
    OpenAiSlotSpec {
        api_key_env: "OPENROUTER_API_KEY",
        base_url_env: "OPENROUTER_BASE_URL",
        default_base_url: DEFAULT_OPENROUTER_BASE_URL,
        model_prefix: "openrouter",
    },
    OpenAiSlotSpec {
        api_key_env: "DEEPSEEK_API_KEY",
        base_url_env: "DEEPSEEK_BASE_URL",
        default_base_url: DEFAULT_DEEPSEEK_BASE_URL,
        model_prefix: "deepseek",
    },
];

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
pub(super) fn is_blocked_api_ip(ip: std::net::IpAddr) -> bool {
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
/// Permits keyless access when `ANTHROPIC_BASE_URL` points to a loopback address (e.g. Ollama).
pub fn resolve_claude_api_endpoint(
    environment: &[(String, String)],
) -> Option<Result<ConfiguredApiEndpoint, ApiEndpointError>> {
    let api_key = lookup_env_non_empty(environment, "ANTHROPIC_API_KEY");
    let auth_token = lookup_env_non_empty(environment, "ANTHROPIC_AUTH_TOKEN");
    let base_url_raw = lookup_env_non_empty(environment, "ANTHROPIC_BASE_URL");
    if api_key.is_none() && auth_token.is_none() && base_url_raw.is_none() {
        return None;
    }
    let parsed_base =
        match validate_api_base_url(base_url_raw.unwrap_or(DEFAULT_ANTHROPIC_BASE_URL)) {
            Ok(url) => url,
            Err(err) => return Some(Err(err)),
        };
    let (api_key_env, key_value, use_bearer, auth_label) = match (api_key, auth_token) {
        (Some(val), _) => ("ANTHROPIC_API_KEY", val.trim(), false, "Anthropic API Key"),
        (None, Some(val)) => (
            "ANTHROPIC_AUTH_TOKEN",
            val.trim(),
            true,
            "Anthropic API Key",
        ),
        (None, None) if is_loopback_url(&parsed_base) => {
            ("ANTHROPIC_BASE_URL", "", false, "Local API Endpoint")
        }
        (None, None) => return Some(Err(ApiEndpointError::MissingApiKey)),
    };
    let models_url = match build_models_endpoint_url(&parsed_base, ApiProtocol::Anthropic) {
        Ok(url) => url,
        Err(err) => return Some(Err(err)),
    };
    Some(Ok(ConfiguredApiEndpoint {
        protocol: ApiProtocol::Anthropic,
        api_key_env: api_key_env.to_string(),
        api_key: key_value.to_string(),
        models_url,
        auth_label: auth_label.to_string(),
        model_prefix: None,
        use_bearer_for_anthropic: use_bearer,
    }))
}

/// Resolves one OpenAI-compatible provider slot, allowing keyless access for loopback base URLs.
fn resolve_openai_slot(
    environment: &[(String, String)],
    api_key_env: &str,
    base_url_env: &str,
    default_base_url: &str,
    auth_label: &str,
    model_prefix: Option<&'static str>,
) -> Option<Result<ConfiguredApiEndpoint, ApiEndpointError>> {
    let api_key = lookup_env_non_empty(environment, api_key_env);
    let base_url_raw = lookup_env_non_empty(environment, base_url_env);
    if api_key.is_none() && base_url_raw.is_none() {
        return None;
    }
    let parsed_base = match validate_api_base_url(base_url_raw.unwrap_or(default_base_url)) {
        Ok(url) => url,
        Err(err) => return Some(Err(err)),
    };
    let (key_value, label) = match api_key {
        Some(val) => (val.trim().to_string(), auth_label.to_string()),
        None if is_loopback_url(&parsed_base) => (String::new(), "Local API Endpoint".to_string()),
        None => return Some(Err(ApiEndpointError::MissingApiKey)),
    };
    let models_url = match build_models_endpoint_url(&parsed_base, ApiProtocol::OpenAi) {
        Ok(url) => url,
        Err(err) => return Some(Err(err)),
    };
    Some(Ok(ConfiguredApiEndpoint {
        protocol: ApiProtocol::OpenAi,
        api_key_env: api_key_env.to_string(),
        api_key: key_value,
        models_url,
        auth_label: label,
        model_prefix,
        use_bearer_for_anthropic: false,
    }))
}

/// Resolves a Codex instance's API-key endpoint when `OPENAI_API_KEY` or `OPENAI_BASE_URL`
/// is configured on the instance; returns `None` in official ChatGPT login mode.
pub fn resolve_codex_api_endpoint(
    environment: &[(String, String)],
) -> Option<Result<ConfiguredApiEndpoint, ApiEndpointError>> {
    resolve_openai_slot(
        environment,
        "OPENAI_API_KEY",
        "OPENAI_BASE_URL",
        DEFAULT_OPENAI_BASE_URL,
        "OpenAI API Key",
        None,
    )
}

/// Resolves all configured API-key or keyless-loopback endpoints for a multi-provider instance
/// (OpenCode, Pi) without short-circuiting secondary providers. Returns `Ok(vec![])` when relying
/// strictly on local `auth.json` / CLI defaults.
pub fn resolve_multi_provider_api_endpoints(
    environment: &[(String, String)],
    prefix_models: bool,
) -> Result<Vec<ConfiguredApiEndpoint>, ApiEndpointError> {
    let mut resolved = Vec::new();
    let mut first_invalid_url: Option<ApiEndpointError> = None;
    let mut saw_missing_key = false;

    if let Some(anthropic_res) = resolve_claude_api_endpoint(environment) {
        match anthropic_res {
            Ok(mut ep) => {
                if prefix_models {
                    ep.model_prefix = Some("anthropic");
                }
                resolved.push(ep);
            }
            Err(ApiEndpointError::MissingApiKey) => saw_missing_key = true,
            Err(err) => {
                if first_invalid_url.is_none() {
                    first_invalid_url = Some(err);
                }
            }
        }
    }

    for slot in MULTI_PROVIDER_OPENAI_SLOTS {
        let label = format!("API Key ({})", slot.api_key_env);
        let prefix = prefix_models.then_some(slot.model_prefix);
        if let Some(res) = resolve_openai_slot(
            environment,
            slot.api_key_env,
            slot.base_url_env,
            slot.default_base_url,
            &label,
            prefix,
        ) {
            match res {
                Ok(ep) => resolved.push(ep),
                Err(ApiEndpointError::MissingApiKey) => saw_missing_key = true,
                Err(err) => {
                    if first_invalid_url.is_none() {
                        first_invalid_url = Some(err);
                    }
                }
            }
        }
    }

    if let Some(err) = first_invalid_url {
        return Err(err);
    }
    if !resolved.is_empty() {
        return Ok(resolved);
    }
    if saw_missing_key {
        return Err(ApiEndpointError::MissingApiKey);
    }
    Ok(Vec::new())
}
