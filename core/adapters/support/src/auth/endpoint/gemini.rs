//! Authenticated Google Gemini `/v1beta/models` remote model discovery with bounded pagination,
//! header-based API key delivery (`x-goog-api-key`), chat-model filtering, and SSRF protection.

use std::{collections::HashSet, fmt, time::Duration};

use pamu_provider_api::{
    ModelInfo, ProviderConnectionTestStatus, TestProviderConnectionResult, lookup_env_non_empty,
};
use serde_json::Value;
use tokio::time::Instant;
use url::Url;

use super::{
    payload::{
        MAX_API_DISCOVERED_MODELS, MAX_API_MODEL_PAGES, extract_context_window,
        extract_effort_capabilities, extract_supports_tools, extract_supports_vision,
        is_non_chat_model,
    },
    probe::{map_transport_error_to_result, remaining_until},
    resolve::{ApiEndpointError, ends_with_version_segment},
    security::{
        API_ENDPOINT_PROBE_TIMEOUT, build_probe_http_client, classify_reqwest_error,
        read_bounded_probe_body, validate_api_base_url,
    },
};

/// Default official Google Gemini API base URL.
const DEFAULT_GEMINI_BASE_URL: &str = "https://generativelanguage.googleapis.com";

/// Validated Google Gemini API endpoint configuration for remote `/v1beta/models` discovery.
#[derive(Clone, PartialEq, Eq)]
pub struct GeminiApiEndpoint {
    pub api_key: String,
    pub base_url: Url,
    pub models_url: Url,
}

impl fmt::Debug for GeminiApiEndpoint {
    /// Formats Gemini endpoint metadata while strictly redacting `api_key`.
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("GeminiApiEndpoint")
            .field("api_key", &"[REDACTED]")
            .field("base_url", &self.base_url.as_str())
            .field("models_url", &self.models_url.as_str())
            .finish()
    }
}

/// Builds the concrete Gemini models list URL (`/v1beta/models` or `<version>/models`) from `base_url`.
pub fn build_gemini_models_url(base_url: &Url) -> Url {
    let mut url = base_url.clone();
    let trimmed = url.path().trim_end_matches('/');
    let next_path = if trimmed.ends_with("/models") {
        trimmed.to_string()
    } else if trimmed.is_empty() {
        "/v1beta/models".to_string()
    } else if ends_with_version_segment(trimmed) {
        format!("{trimmed}/models")
    } else {
        format!("{trimmed}/v1beta/models")
    };
    url.set_path(&next_path);
    url
}

/// Resolves a validated Gemini API endpoint from an explicit API key (or `GEMINI_API_KEY` env var)
/// and optional `GOOGLE_GEMINI_BASE_URL` / `GEMINI_BASE_URL` override; returns `None` without a key.
pub fn resolve_gemini_api_endpoint(
    api_key: Option<&str>,
    environment: &[(String, String)],
) -> Option<Result<GeminiApiEndpoint, ApiEndpointError>> {
    let key = api_key
        .map(str::trim)
        .filter(|val| !val.is_empty())
        .or_else(|| lookup_env_non_empty(environment, "GEMINI_API_KEY"))?;

    let base_raw = lookup_env_non_empty(environment, "GOOGLE_GEMINI_BASE_URL")
        .or_else(|| lookup_env_non_empty(environment, "GEMINI_BASE_URL"))
        .unwrap_or(DEFAULT_GEMINI_BASE_URL);
    let base_url = match validate_api_base_url(base_raw) {
        Ok(url) => url,
        Err(err) => return Some(Err(err)),
    };
    let models_url = build_gemini_models_url(&base_url);
    Some(Ok(GeminiApiEndpoint {
        api_key: key.to_string(),
        base_url,
        models_url,
    }))
}

/// Runs a single-page zero-token `GET /v1beta/models` dry-run probe measuring TTFB (`latency_ms`)
/// and distinguishing `Connected`, `ModelsEndpointUnsupported` (`404`/`405`), `Unauthorized`, and errors.
pub async fn probe_gemini_api_connection(
    endpoint: &GeminiApiEndpoint,
    secret_values: &[String],
) -> TestProviderConnectionResult {
    probe_gemini_api_connection_within(endpoint, secret_values, API_ENDPOINT_PROBE_TIMEOUT).await
}

/// Runs a single-page Gemini dry-run connection probe under an explicit total `timeout` budget.
pub(super) async fn probe_gemini_api_connection_within(
    endpoint: &GeminiApiEndpoint,
    secret_values: &[String],
    timeout: Duration,
) -> TestProviderConnectionResult {
    let deadline = Instant::now() + timeout;
    let client = match build_probe_http_client(&endpoint.base_url, timeout) {
        Ok(client) => client,
        Err(err) => return map_transport_error_to_result(err),
    };
    let remaining = match remaining_until(deadline) {
        Ok(rem) => rem,
        Err(err) => return map_transport_error_to_result(err),
    };
    let started = Instant::now();
    let response = match tokio::time::timeout(
        remaining,
        client
            .get(endpoint.models_url.clone())
            .header(reqwest::header::ACCEPT, "application/json")
            .header("x-goog-api-key", &endpoint.api_key)
            .timeout(remaining)
            .send(),
    )
    .await
    {
        Ok(Ok(resp)) => resp,
        Ok(Err(err)) => {
            return map_transport_error_to_result(classify_reqwest_error(
                &err,
                &endpoint.api_key,
                secret_values,
            ));
        }
        Err(_) => {
            return TestProviderConnectionResult::without_http(
                ProviderConnectionTestStatus::Timeout,
            );
        }
    };
    let latency_ms = started.elapsed().as_millis().min(u64::MAX as u128) as u64;
    let status = response.status();
    let code = status.as_u16();
    if matches!(code, 404 | 405) {
        return TestProviderConnectionResult::models_unsupported(latency_ms, code);
    }
    if matches!(code, 401 | 403) {
        return TestProviderConnectionResult::unauthorized(latency_ms, code);
    }
    if !status.is_success() {
        return TestProviderConnectionResult::http_error(latency_ms, code);
    }

    let body = match remaining_until(deadline) {
        Ok(rem) => match read_bounded_probe_body(response, rem).await {
            Ok(bytes) => bytes,
            Err(ApiEndpointError::Timeout) => {
                return TestProviderConnectionResult::without_http(
                    ProviderConnectionTestStatus::Timeout,
                );
            }
            Err(ApiEndpointError::ConnectFailed) => {
                return TestProviderConnectionResult::without_http(
                    ProviderConnectionTestStatus::Unreachable,
                );
            }
            Err(_) => return TestProviderConnectionResult::unexpected_response(latency_ms, code),
        },
        Err(_) => {
            return TestProviderConnectionResult::without_http(
                ProviderConnectionTestStatus::Timeout,
            );
        }
    };
    let Ok(payload) = serde_json::from_slice::<Value>(&body) else {
        return TestProviderConnectionResult::unexpected_response(latency_ms, code);
    };
    let mut models = Vec::new();
    let mut seen_ids = HashSet::new();
    if append_gemini_models_page(&payload, &mut models, &mut seen_ids).is_err() {
        return TestProviderConnectionResult::unexpected_response(latency_ms, code);
    }
    TestProviderConnectionResult::connected(
        latency_ms,
        code,
        models.len().min(u32::MAX as usize) as u32,
    )
}

/// Fetches chat-capable Gemini models from `endpoint.models_url` using `x-goog-api-key`,
/// bounded `nextPageToken` pagination (`<= 10` pages), shared timeout, and 2 MiB body cap.
pub async fn probe_gemini_api_models(
    endpoint: &GeminiApiEndpoint,
    secret_values: &[String],
) -> Result<Vec<ModelInfo>, ApiEndpointError> {
    probe_gemini_api_models_within(endpoint, secret_values, API_ENDPOINT_PROBE_TIMEOUT).await
}

/// Fetches Gemini models under an explicit total `timeout` budget.
pub(super) async fn probe_gemini_api_models_within(
    endpoint: &GeminiApiEndpoint,
    secret_values: &[String],
    timeout: Duration,
) -> Result<Vec<ModelInfo>, ApiEndpointError> {
    let deadline = Instant::now() + timeout;
    let client = build_probe_http_client(&endpoint.base_url, timeout)?;

    let mut models = Vec::new();
    let mut seen_ids = HashSet::new();
    let mut seen_tokens = HashSet::new();
    let mut next_token: Option<String> = None;

    for page_idx in 0..MAX_API_MODEL_PAGES {
        if models.len() >= MAX_API_DISCOVERED_MODELS {
            break;
        }
        let mut page_url = endpoint.models_url.clone();
        if let Some(ref token) = next_token {
            page_url
                .query_pairs_mut()
                .clear()
                .append_pair("pageToken", token);
        }

        let remaining = remaining_until(deadline)?;
        let response = tokio::time::timeout(
            remaining,
            client
                .get(page_url)
                .header(reqwest::header::ACCEPT, "application/json")
                .header("x-goog-api-key", &endpoint.api_key)
                .timeout(remaining)
                .send(),
        )
        .await
        .map_err(|_| ApiEndpointError::Timeout)?
        .map_err(|err| classify_reqwest_error(&err, &endpoint.api_key, secret_values))?;

        let status = response.status();
        let code = status.as_u16();
        if matches!(code, 401 | 403) {
            return Err(ApiEndpointError::Unauthorized(code));
        }
        if !status.is_success() {
            return Err(ApiEndpointError::HttpStatus(code));
        }

        let body = read_bounded_probe_body(response, remaining_until(deadline)?).await?;
        let payload: Value =
            serde_json::from_slice(&body).map_err(|_| ApiEndpointError::UnexpectedResponse)?;
        let added = append_gemini_models_page(&payload, &mut models, &mut seen_ids)?;

        let candidate_token = payload
            .get("nextPageToken")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|tok| !tok.is_empty())
            .map(str::to_string);
        match candidate_token {
            Some(token) if (page_idx == 0 || added > 0) && seen_tokens.insert(token.clone()) => {
                next_token = Some(token);
            }
            _ => break,
        }
    }

    Ok(models)
}

/// Parses one Gemini `/v1beta/models` response page and appends normalized chat-capable models.
fn append_gemini_models_page(
    payload: &Value,
    models: &mut Vec<ModelInfo>,
    seen: &mut HashSet<String>,
) -> Result<usize, ApiEndpointError> {
    let entries = payload
        .get("models")
        .and_then(Value::as_array)
        .ok_or(ApiEndpointError::UnexpectedResponse)?;
    let before = models.len();
    for entry in entries {
        if models.len() >= MAX_API_DISCOVERED_MODELS {
            break;
        }
        let Some(raw_name) = entry
            .get("name")
            .or_else(|| entry.get("id"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|name| !name.is_empty())
        else {
            continue;
        };
        let id = raw_name.strip_prefix("models/").unwrap_or(raw_name).trim();
        if id.is_empty() || !supports_generate_content(entry) || is_non_chat_model(entry, id) {
            continue;
        }
        if !seen.insert(id.to_ascii_lowercase()) {
            continue;
        }
        let display_name = entry
            .get("displayName")
            .or_else(|| entry.get("display_name"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .unwrap_or_else(|| id.to_string());
        let description = entry
            .get("description")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        let (effort_levels, default_effort) = extract_effort_capabilities(entry);
        models.push(ModelInfo {
            id: id.to_string(),
            display_name,
            description,
            supports_vision: extract_supports_vision(entry),
            supports_tools: extract_supports_tools(entry),
            effort_levels,
            default_effort,
            context_window: extract_context_window(entry),
        });
    }
    Ok(models.len() - before)
}

/// Reports whether a Gemini model entry supports `generateContent` (when methods are listed).
fn supports_generate_content(entry: &Value) -> bool {
    let Some(methods) = entry
        .get("supportedGenerationMethods")
        .or_else(|| entry.get("supported_generation_methods"))
        .and_then(Value::as_array)
    else {
        return true;
    };
    methods
        .iter()
        .filter_map(Value::as_str)
        .any(|method| method.eq_ignore_ascii_case("generateContent"))
}
