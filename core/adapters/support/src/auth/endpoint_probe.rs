//! Bounded HTTP probing, SSRF-checked DNS resolution, and JSON `/models` payload parsing for
//! configured API-key and keyless loopback endpoints.

use std::{
    collections::HashSet, error::Error as _, fmt, net::SocketAddr, sync::Arc, time::Duration,
};

use pamu_platform::http::{
    BoundedHttpError, build_no_redirect_http_client_with_dns_resolver, is_loopback_url,
    read_bounded_response,
};
use pamu_provider_api::{ModelInfo, ProviderAuthStatus, redaction::redact_secrets_with_values};
use serde_json::Value;

use super::endpoint::{
    ApiEndpointError, ApiProtocol, ConfiguredApiEndpoint, MAX_API_DISCOVERED_MODELS,
    is_blocked_api_ip,
};

/// Bounded timeout for one API-key endpoint connection or model-list probe.
const API_ENDPOINT_PROBE_TIMEOUT: Duration = Duration::from_secs(10);

/// Maximum response body size read from `/models` or `/v1/models` (2 MiB).
const API_ENDPOINT_MAX_RESPONSE_BYTES: usize = 2 * 1024 * 1024;

/// Performs a bounded-timeout probe against one API endpoint: returns `NotRequired` for keyless
/// loopback endpoints, `Authenticated` on 2xx with credentials, `Unknown` on HTTP 404/405
/// (models listing unsupported), and `Unauthenticated` on auth or transport failures.
pub async fn probe_api_endpoint_auth(
    endpoint: &ConfiguredApiEndpoint,
    secret_values: &[String],
) -> ProviderAuthStatus {
    match probe_api_endpoint_models(endpoint, secret_values).await {
        Ok(_) if endpoint.api_key.is_empty() => ProviderAuthStatus::NotRequired {
            label: Some(endpoint.auth_label.clone()),
        },
        Ok(_) => ProviderAuthStatus::Authenticated {
            label: Some(endpoint.auth_label.clone()),
            account: None,
        },
        Err(error @ ApiEndpointError::HttpStatus(404 | 405)) => ProviderAuthStatus::Unknown {
            detail: Some(error.to_string()),
        },
        Err(error) => ProviderAuthStatus::Unauthenticated {
            detail: Some(error.to_string()),
        },
    }
}

/// Probes all configured API endpoints concurrently and aggregates their authentication statuses.
pub async fn probe_api_endpoints_auth(
    endpoints: &[ConfiguredApiEndpoint],
    secret_values: &[String],
) -> ProviderAuthStatus {
    if endpoints.len() == 1 {
        return probe_api_endpoint_auth(&endpoints[0], secret_values).await;
    }
    let mut join_set = tokio::task::JoinSet::new();
    for (idx, ep) in endpoints.iter().cloned().enumerate() {
        let secrets = secret_values.to_vec();
        join_set.spawn(async move { (idx, probe_api_endpoint_auth(&ep, &secrets).await) });
    }
    let mut statuses: Vec<Option<ProviderAuthStatus>> = vec![None; endpoints.len()];
    while let Some(Ok((idx, status))) = join_set.join_next().await {
        statuses[idx] = Some(status);
    }
    aggregate_endpoint_auth_statuses(statuses.into_iter().flatten().collect())
}

/// Combines per-endpoint auth probe results across multi-key provider instances.
fn aggregate_endpoint_auth_statuses(statuses: Vec<ProviderAuthStatus>) -> ProviderAuthStatus {
    let mut auth_labels = Vec::new();
    let mut not_required_label: Option<String> = None;
    let mut first_unknown: Option<ProviderAuthStatus> = None;
    let mut first_unauth: Option<ProviderAuthStatus> = None;

    for status in statuses {
        match status {
            ProviderAuthStatus::Authenticated { label, .. } => {
                if let Some(text) = label {
                    auth_labels.push(text);
                }
            }
            ProviderAuthStatus::NotRequired { label } => {
                if not_required_label.is_none() {
                    not_required_label = label;
                }
            }
            status @ ProviderAuthStatus::Unknown { .. } => {
                if first_unknown.is_none() {
                    first_unknown = Some(status);
                }
            }
            status @ ProviderAuthStatus::Unauthenticated { .. } => {
                if first_unauth.is_none() {
                    first_unauth = Some(status);
                }
            }
        }
    }

    if !auth_labels.is_empty() {
        let label = if auth_labels.len() == 1 {
            auth_labels.pop()
        } else {
            Some(crate::auth::format_provider_list(&auth_labels))
        };
        return ProviderAuthStatus::Authenticated {
            label,
            account: None,
        };
    }
    if not_required_label.is_some() {
        return ProviderAuthStatus::NotRequired {
            label: not_required_label,
        };
    }
    if let Some(unknown) = first_unknown
        && first_unauth.is_none()
    {
        return unknown;
    }
    first_unauth.unwrap_or(ProviderAuthStatus::Unknown { detail: None })
}

/// Queries all configured API endpoints concurrently and returns per-endpoint model lists in order.
pub async fn probe_api_endpoints_models(
    endpoints: &[ConfiguredApiEndpoint],
    secret_values: &[String],
) -> Vec<Result<Vec<ModelInfo>, ApiEndpointError>> {
    if endpoints.len() == 1 {
        return vec![probe_api_endpoint_models(&endpoints[0], secret_values).await];
    }
    let mut join_set = tokio::task::JoinSet::new();
    for (idx, ep) in endpoints.iter().cloned().enumerate() {
        let secrets = secret_values.to_vec();
        join_set.spawn(async move { (idx, probe_api_endpoint_models(&ep, &secrets).await) });
    }
    let mut out: Vec<Option<Result<Vec<ModelInfo>, ApiEndpointError>>> =
        vec![None; endpoints.len()];
    while let Some(Ok((idx, result))) = join_set.join_next().await {
        out[idx] = Some(result);
    }
    out.into_iter()
        .map(|entry| entry.unwrap_or(Err(ApiEndpointError::ConnectFailed)))
        .collect()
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

/// Queries `endpoint.models_url` with the configured API key (when present) and bounded timeout/body
/// size, validating the HTTP status and JSON model list payload without leaking credentials.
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
            if endpoint.api_key.is_empty() {
                req
            } else if endpoint.use_bearer_for_anthropic {
                req.bearer_auth(&endpoint.api_key)
            } else {
                req.header("x-api-key", &endpoint.api_key)
            }
        }
        ApiProtocol::OpenAi => {
            if endpoint.api_key.is_empty() {
                request
            } else {
                request.bearer_auth(&endpoint.api_key)
            }
        }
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

/// Reports whether `raw_id` already starts with `<prefix>/` (case-insensitive) so composite
/// provider model IDs (such as OpenRouter `anthropic/claude-3.7-sonnet`) still receive `<prefix>/`.
fn has_model_prefix(raw_id: &str, prefix: &str) -> bool {
    raw_id.len() > prefix.len()
        && raw_id.as_bytes().get(prefix.len()) == Some(&b'/')
        && raw_id[..prefix.len()].eq_ignore_ascii_case(prefix)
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
            Some(prefix) if !has_model_prefix(raw_id, prefix) => format!("{prefix}/{raw_id}"),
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
