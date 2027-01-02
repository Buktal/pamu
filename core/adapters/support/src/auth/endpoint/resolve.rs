//! API-key endpoint types, error taxonomy, environment resolution, and model endpoint URL builders
//! shared across Claude, Codex, OpenCode, and Pi adapters.

use std::{collections::HashSet, fmt};

use pamu_provider_api::{ProviderError, lookup_env_non_empty};
use url::Url;

use super::security::validate_api_base_url;

/// Upper bound on candidate model-list URLs attempted during one endpoint probe.
const MAX_MODEL_ENDPOINT_CANDIDATES: usize = 8;

/// Authentication header strategy for one candidate model-list URL.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum CandidateAuth {
    ProtocolDefault,
    AnthropicWithBearerFallback,
    OpenAiBearer,
}

/// Candidate URL paired with its authentication header strategy for multi-path fallback probing.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct ModelsCandidate {
    pub url: Url,
    pub auth: CandidateAuth,
}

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

/// Default TCP port used by local Ollama servers.
const OLLAMA_DEFAULT_PORT: u16 = 11434;

/// Returns whether `url` targets a local loopback Ollama endpoint (`localhost`, `127.0.0.0/8`,
/// or `[::1]` on Ollama's default port `11434`, or carrying an `/ollama` path segment).
pub fn is_loopback_ollama_endpoint(url: &Url) -> bool {
    if !pamu_platform::http::is_loopback_url(url) {
        return false;
    }
    url.port() == Some(OLLAMA_DEFAULT_PORT)
        || url
            .path_segments()
            .is_some_and(|mut segs| segs.any(|seg| seg.eq_ignore_ascii_case("ollama")))
}

/// Returns the auth label used for a keyless local loopback endpoint.
fn keyless_loopback_auth_label(url: &Url) -> &'static str {
    if is_loopback_ollama_endpoint(url) {
        "Ollama (Local)"
    } else {
        "Local API Endpoint"
    }
}

/// Builds a validated OpenAI-compatible `ConfiguredApiEndpoint` from a parsed base URL and key.
fn build_openai_endpoint(
    api_key_env: &str,
    api_key: String,
    base_url: Url,
    auth_label: String,
    model_prefix: Option<&'static str>,
) -> Result<ConfiguredApiEndpoint, ApiEndpointError> {
    let models_url = build_models_endpoint_url(&base_url, ApiProtocol::OpenAi)?;
    Ok(ConfiguredApiEndpoint {
        protocol: ApiProtocol::OpenAi,
        api_key_env: api_key_env.to_string(),
        api_key,
        base_url,
        models_url,
        auth_label,
        model_prefix,
        use_bearer_for_anthropic: false,
    })
}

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
    pub base_url: Url,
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
            .field("base_url", &self.base_url.as_str())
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

/// Returns true when `segment` is an API version segment such as `v1`, `v3`, `v4`, or `v1beta`.
pub(super) fn is_version_segment(segment: &str) -> bool {
    let lower = segment.to_ascii_lowercase();
    let Some(rest) = lower.strip_prefix('v') else {
        return false;
    };
    let digits = rest.bytes().take_while(u8::is_ascii_digit).count();
    if digits == 0 {
        return false;
    }
    let suffix = &rest[digits..];
    suffix.is_empty()
        || suffix == "alpha"
        || suffix == "beta"
        || suffix
            .strip_prefix("alpha")
            .or_else(|| suffix.strip_prefix("beta"))
            .is_some_and(|tail| !tail.is_empty() && tail.bytes().all(|b| b.is_ascii_digit()))
}

/// Returns true when the final non-empty path segment of `trimmed_path` is a `/v{N}` version segment.
pub(super) fn ends_with_version_segment(trimmed_path: &str) -> bool {
    trimmed_path
        .rsplit('/')
        .next()
        .is_some_and(is_version_segment)
}

/// Builds the primary `/models` or `/v1/models` endpoint URL from a validated base URL and protocol.
pub fn build_models_endpoint_url(
    base_url: &Url,
    protocol: ApiProtocol,
) -> Result<Url, ApiEndpointError> {
    let mut url = base_url.clone();
    let trimmed_path = url.path().trim_end_matches('/');
    let next_path = if trimmed_path.ends_with("/models") {
        trimmed_path.to_string()
    } else if trimmed_path.is_empty() {
        "/v1/models".to_string()
    } else if ends_with_version_segment(trimmed_path) {
        format!("{trimmed_path}/models")
    } else {
        match protocol {
            ApiProtocol::Anthropic => format!("{trimmed_path}/v1/models"),
            ApiProtocol::OpenAi => format!("{trimmed_path}/models"),
        }
    };
    url.set_path(&next_path);
    Ok(url)
}

/// Builds ordered deduplicated candidate model-list URLs for `base_url` and `protocol`,
/// supporting `/v{N}` version segments and stripping compatibility subpaths on 404/405 fallback.
pub fn build_models_candidate_urls(base_url: &Url, protocol: ApiProtocol) -> Vec<Url> {
    build_models_candidates(base_url, protocol)
        .into_iter()
        .map(|candidate| candidate.url)
        .collect()
}

/// Builds ordered candidate URLs paired with auth header strategies for 404/405 fallback probing.
pub(super) fn build_models_candidates(
    base_url: &Url,
    protocol: ApiProtocol,
) -> Vec<ModelsCandidate> {
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    let trimmed_path = base_url.path().trim_end_matches('/');

    let Ok(primary) = build_models_endpoint_url(base_url, protocol) else {
        return out;
    };
    push_candidate(&mut out, &mut seen, primary, CandidateAuth::ProtocolDefault);
    if trimmed_path.ends_with("/models") {
        return out;
    }

    if trimmed_path.is_empty() {
        push_path_candidate(
            &mut out,
            &mut seen,
            base_url,
            "/models",
            CandidateAuth::ProtocolDefault,
        );
    } else if !ends_with_version_segment(trimmed_path) {
        let sibling_path = match protocol {
            ApiProtocol::Anthropic => format!("{trimmed_path}/models"),
            ApiProtocol::OpenAi => format!("{trimmed_path}/v1/models"),
        };
        push_path_candidate(
            &mut out,
            &mut seen,
            base_url,
            &sibling_path,
            CandidateAuth::ProtocolDefault,
        );
    }

    let (stripped_bases, suggest_dashscope) = collect_stripped_compat_bases(trimmed_path);
    let fallback_auth = match protocol {
        ApiProtocol::Anthropic => CandidateAuth::AnthropicWithBearerFallback,
        ApiProtocol::OpenAi => CandidateAuth::ProtocolDefault,
    };
    for prefix in stripped_bases {
        let v1_path = join_models_path(&prefix, "/v1/models");
        let plain_path = join_models_path(&prefix, "/models");
        push_path_candidate(&mut out, &mut seen, base_url, &v1_path, fallback_auth);
        push_path_candidate(&mut out, &mut seen, base_url, &plain_path, fallback_auth);
    }

    if suggest_dashscope || is_dashscope_host(base_url) {
        push_path_candidate(
            &mut out,
            &mut seen,
            base_url,
            "/compatible-mode/v1/models",
            CandidateAuth::OpenAiBearer,
        );
    }

    out
}

/// Strips a trailing `/v{N}` segment if present, then strips known compatibility path suffixes
/// (`/apps/anthropic`, `/api/anthropic`, `/anthropic`, `/coding`) into fallback base prefixes.
fn collect_stripped_compat_bases(trimmed_path: &str) -> (Vec<String>, bool) {
    let base = match trimmed_path.rsplit_once('/') {
        Some((head, seg)) if is_version_segment(seg) => head,
        _ => trimmed_path,
    };
    let lower = base.to_ascii_lowercase();
    let mut bases = Vec::new();
    let mut suggest_dashscope = false;

    if lower.ends_with("/apps/anthropic") {
        bases.push(base[..base.len() - "/apps/anthropic".len()].to_string());
        suggest_dashscope = true;
    } else if lower.ends_with("/api/anthropic") {
        // Prefer retaining `/api` before falling back to origin root.
        bases.push(base[..base.len() - "/anthropic".len()].to_string());
        bases.push(base[..base.len() - "/api/anthropic".len()].to_string());
    } else if lower.ends_with("/anthropic") {
        bases.push(base[..base.len() - "/anthropic".len()].to_string());
    } else if lower.ends_with("/coding") {
        bases.push(base[..base.len() - "/coding".len()].to_string());
    }

    (bases, suggest_dashscope)
}

/// Reports whether `url` targets an Alibaba DashScope host whose OpenAI-compat models live under `/compatible-mode/v1/models`.
fn is_dashscope_host(url: &Url) -> bool {
    url.host_str().is_some_and(|host| {
        let lower = host.trim_end_matches('.').to_ascii_lowercase();
        lower == "dashscope.aliyuncs.com"
            || lower == "dashscope-intl.aliyuncs.com"
            || lower == "dashscope-us.aliyuncs.com"
            || lower.ends_with(".dashscope.aliyuncs.com")
    })
}

/// Joins an optional base path prefix with a rooted models suffix such as `"/v1/models"`.
fn join_models_path(prefix: &str, suffix: &str) -> String {
    let clean = prefix.trim_end_matches('/');
    if clean.is_empty() {
        suffix.to_string()
    } else {
        format!("{clean}{suffix}")
    }
}

/// Clones `base_url` with `path` and pushes a deduplicated bounded candidate.
fn push_path_candidate(
    out: &mut Vec<ModelsCandidate>,
    seen: &mut HashSet<String>,
    base_url: &Url,
    path: &str,
    auth: CandidateAuth,
) {
    let mut url = base_url.clone();
    url.set_path(path);
    push_candidate(out, seen, url, auth);
}

/// Inserts `url` into `out` if unseen and within `MAX_MODEL_ENDPOINT_CANDIDATES`.
fn push_candidate(
    out: &mut Vec<ModelsCandidate>,
    seen: &mut HashSet<String>,
    url: Url,
    auth: CandidateAuth,
) {
    if out.len() >= MAX_MODEL_ENDPOINT_CANDIDATES {
        return;
    }
    if seen.insert(url.as_str().to_string()) {
        out.push(ModelsCandidate { url, auth });
    }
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
        (None, None) if pamu_platform::http::is_loopback_url(&parsed_base) => (
            "ANTHROPIC_BASE_URL",
            "",
            false,
            keyless_loopback_auth_label(&parsed_base),
        ),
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
        base_url: parsed_base,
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
        None if pamu_platform::http::is_loopback_url(&parsed_base) => (
            String::new(),
            keyless_loopback_auth_label(&parsed_base).to_string(),
        ),
        None => return Some(Err(ApiEndpointError::MissingApiKey)),
    };
    Some(build_openai_endpoint(
        api_key_env,
        key_value,
        parsed_base,
        label,
        model_prefix,
    ))
}

/// Resolves a Codex instance's API-key endpoint when `OPENAI_API_KEY` or `OPENAI_BASE_URL`
/// is configured on the instance; returns `None` in official ChatGPT login mode.
/// Permits an empty API key for local loopback endpoints (e.g. Ollama).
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
