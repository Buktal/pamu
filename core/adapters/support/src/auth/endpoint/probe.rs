//! Authenticated HTTP probing for provider API-key endpoints with multi-candidate fallback,
//! bounded Anthropic cursor pagination, and shared timeout budgets.

use std::{collections::HashSet, time::Duration};

use pamu_provider_api::{ModelInfo, ProviderAuthStatus};
use reqwest::{Client, Response};
use serde_json::Value;
use tokio::time::Instant;
use url::Url;

use super::{
    ollama::{discover_loopback_ollama_models, enrich_loopback_models_with_ollama},
    payload::{
        MAX_API_DISCOVERED_MODELS, MAX_API_MODEL_PAGES, append_models_from_payload,
        extract_anthropic_next_cursor,
    },
    resolve::{
        ApiEndpointError, ApiProtocol, CandidateAuth, ConfiguredApiEndpoint,
        build_models_candidates,
    },
    security::{
        API_ENDPOINT_PROBE_TIMEOUT, build_probe_http_client, classify_reqwest_error,
        read_bounded_probe_body,
    },
};

/// Active wire auth mode chosen for one winning `/models` candidate URL.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum ResolvedRequestAuth {
    AnthropicKey,
    AnthropicBearer,
    OpenAiBearer,
}

/// Controls whether probing fetches only the first valid page (auth check) or the full catalog.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum ProbeMode {
    AuthOnly,
    FullCatalog,
}

/// Performs a real, bounded-timeout authenticated probe against `endpoint` and returns
/// `Authenticated` on a valid JSON models response or `Unauthenticated` with a redacted detail.
pub async fn probe_api_endpoint_auth(
    endpoint: &ConfiguredApiEndpoint,
    secret_values: &[String],
) -> ProviderAuthStatus {
    match probe_api_endpoint_with_mode(
        endpoint,
        secret_values,
        API_ENDPOINT_PROBE_TIMEOUT,
        ProbeMode::AuthOnly,
    )
    .await
    {
        Ok(_) => ProviderAuthStatus::Authenticated {
            label: Some(endpoint.auth_label.clone()),
            account: None,
        },
        Err(error) => ProviderAuthStatus::Unauthenticated {
            detail: Some(error.to_string()),
        },
    }
}

/// Queries `endpoint` with multi-candidate 404/405 fallback, bounded Anthropic cursor pagination,
/// shared timeout budget, and 2 MiB body cap without leaking credentials.
pub async fn probe_api_endpoint_models(
    endpoint: &ConfiguredApiEndpoint,
    secret_values: &[String],
) -> Result<Vec<ModelInfo>, ApiEndpointError> {
    probe_api_endpoint_models_within(endpoint, secret_values, API_ENDPOINT_PROBE_TIMEOUT).await
}

/// Executes full endpoint model discovery under an explicit total `timeout` budget.
pub(super) async fn probe_api_endpoint_models_within(
    endpoint: &ConfiguredApiEndpoint,
    secret_values: &[String],
    timeout: Duration,
) -> Result<Vec<ModelInfo>, ApiEndpointError> {
    probe_api_endpoint_with_mode(endpoint, secret_values, timeout, ProbeMode::FullCatalog).await
}

/// Core probe driver handling candidate fallback and optional Anthropic cursor pagination.
async fn probe_api_endpoint_with_mode(
    endpoint: &ConfiguredApiEndpoint,
    secret_values: &[String],
    timeout: Duration,
    mode: ProbeMode,
) -> Result<Vec<ModelInfo>, ApiEndpointError> {
    let deadline = Instant::now() + timeout;
    let client = build_probe_http_client(&endpoint.base_url, timeout)?;
    let candidates = build_models_candidates(&endpoint.base_url, endpoint.protocol);

    let mut last_not_found_status: Option<u16> = None;
    for candidate in candidates {
        let auth_modes = request_auth_attempts(endpoint, candidate.auth);
        let mut candidate_not_found = false;
        let mut last_unauth_status: Option<u16> = None;

        for auth_mode in auth_modes {
            let response = send_models_get(
                &client,
                &candidate.url,
                auth_mode,
                &endpoint.api_key,
                secret_values,
                deadline,
            )
            .await?;
            let status = response.status();
            let code = status.as_u16();

            if matches!(code, 404 | 405) {
                last_not_found_status = Some(code);
                candidate_not_found = true;
                break;
            }
            if matches!(code, 401 | 403) {
                last_unauth_status = Some(code);
                continue;
            }
            if !status.is_success() {
                return Err(ApiEndpointError::HttpStatus(code));
            }

            let parsed = parse_json_response(response, deadline).await?;
            let mut models = Vec::new();
            let mut seen = HashSet::new();
            append_models_from_payload(&parsed, endpoint.model_prefix, &mut models, &mut seen)?;

            if mode == ProbeMode::FullCatalog && endpoint.protocol == ApiProtocol::Anthropic {
                paginate_anthropic_models(
                    &client,
                    &candidate.url,
                    auth_mode,
                    endpoint,
                    secret_values,
                    deadline,
                    extract_anthropic_next_cursor(&parsed),
                    &mut models,
                    &mut seen,
                )
                .await?;
            }
            if mode == ProbeMode::FullCatalog && endpoint.protocol == ApiProtocol::OpenAi {
                enrich_loopback_models_with_ollama(
                    &endpoint.base_url,
                    endpoint.model_prefix,
                    &mut models,
                    deadline,
                )
                .await;
            }
            return Ok(models);
        }

        if let Some(code) = last_unauth_status
            && !candidate_not_found
        {
            return Err(ApiEndpointError::Unauthorized(code));
        }
    }

    if endpoint.protocol == ApiProtocol::OpenAi
        && let Some(ollama_models) = discover_loopback_ollama_models(
            &endpoint.base_url,
            endpoint.model_prefix,
            mode == ProbeMode::FullCatalog,
            deadline,
        )
        .await
    {
        return Ok(ollama_models);
    }

    Err(ApiEndpointError::HttpStatus(
        last_not_found_status.unwrap_or(404),
    ))
}

/// Fetches remaining Anthropic `/models` pages via `after_id` within `MAX_API_MODEL_PAGES`,
/// `MAX_API_DISCOVERED_MODELS`, cursor cycle detection, and the shared `deadline`.
#[expect(
    clippy::too_many_arguments,
    reason = "pagination driver threads shared HTTP client, auth context, deadline, and accumulators"
)]
async fn paginate_anthropic_models(
    client: &Client,
    base_models_url: &Url,
    auth_mode: ResolvedRequestAuth,
    endpoint: &ConfiguredApiEndpoint,
    secret_values: &[String],
    deadline: Instant,
    mut next_cursor: Option<String>,
    models: &mut Vec<ModelInfo>,
    seen: &mut HashSet<String>,
) -> Result<(), ApiEndpointError> {
    let mut seen_cursors = HashSet::new();
    let mut page_count = 1usize;

    while let Some(cursor) = next_cursor {
        if page_count >= MAX_API_MODEL_PAGES
            || models.len() >= MAX_API_DISCOVERED_MODELS
            || !seen_cursors.insert(cursor.clone())
        {
            break;
        }
        let mut page_url = base_models_url.clone();
        page_url
            .query_pairs_mut()
            .clear()
            .append_pair("after_id", &cursor);

        let response = send_models_get(
            client,
            &page_url,
            auth_mode,
            &endpoint.api_key,
            secret_values,
            deadline,
        )
        .await?;
        let status = response.status();
        let code = status.as_u16();
        if matches!(code, 401 | 403) {
            return Err(ApiEndpointError::Unauthorized(code));
        }
        if !status.is_success() {
            return Err(ApiEndpointError::HttpStatus(code));
        }

        let parsed = parse_json_response(response, deadline).await?;
        let added = append_models_from_payload(&parsed, endpoint.model_prefix, models, seen)?;
        page_count += 1;
        if added == 0 {
            break;
        }
        next_cursor = extract_anthropic_next_cursor(&parsed);
    }

    Ok(())
}

/// Reads and parses a bounded JSON HTTP response within `deadline`.
async fn parse_json_response(
    response: Response,
    deadline: Instant,
) -> Result<Value, ApiEndpointError> {
    let remaining = remaining_until(deadline)?;
    let body = read_bounded_probe_body(response, remaining).await?;
    serde_json::from_slice(&body).map_err(|_| ApiEndpointError::UnexpectedResponse)
}

/// Computes the ordered request auth header strategies to attempt for `candidate_auth`.
fn request_auth_attempts(
    endpoint: &ConfiguredApiEndpoint,
    candidate_auth: CandidateAuth,
) -> Vec<ResolvedRequestAuth> {
    match candidate_auth {
        CandidateAuth::OpenAiBearer => vec![ResolvedRequestAuth::OpenAiBearer],
        CandidateAuth::AnthropicWithBearerFallback if !endpoint.use_bearer_for_anthropic => {
            vec![
                ResolvedRequestAuth::AnthropicKey,
                ResolvedRequestAuth::OpenAiBearer,
            ]
        }
        CandidateAuth::ProtocolDefault | CandidateAuth::AnthropicWithBearerFallback => {
            match endpoint.protocol {
                ApiProtocol::Anthropic if endpoint.use_bearer_for_anthropic => {
                    vec![ResolvedRequestAuth::AnthropicBearer]
                }
                ApiProtocol::Anthropic => vec![ResolvedRequestAuth::AnthropicKey],
                ApiProtocol::OpenAi => vec![ResolvedRequestAuth::OpenAiBearer],
            }
        }
    }
}

/// Computes remaining budget before `deadline`, failing fast with `ApiEndpointError::Timeout` at zero.
pub(super) fn remaining_until(deadline: Instant) -> Result<Duration, ApiEndpointError> {
    let remaining = deadline.saturating_duration_since(Instant::now());
    if remaining.is_zero() {
        Err(ApiEndpointError::Timeout)
    } else {
        Ok(remaining)
    }
}

/// Sends a single authenticated `GET` request within `deadline` using `auth_mode`.
async fn send_models_get(
    client: &Client,
    url: &Url,
    auth_mode: ResolvedRequestAuth,
    api_key: &str,
    secret_values: &[String],
    deadline: Instant,
) -> Result<Response, ApiEndpointError> {
    let remaining = remaining_until(deadline)?;
    let mut request = client
        .get(url.clone())
        .header(reqwest::header::ACCEPT, "application/json")
        .timeout(remaining);
    request = match auth_mode {
        ResolvedRequestAuth::AnthropicKey => request
            .header("anthropic-version", "2023-06-01")
            .header("x-api-key", api_key),
        ResolvedRequestAuth::AnthropicBearer => request
            .header("anthropic-version", "2023-06-01")
            .bearer_auth(api_key),
        ResolvedRequestAuth::OpenAiBearer => request.bearer_auth(api_key),
    };
    tokio::time::timeout(remaining, request.send())
        .await
        .map_err(|_| ApiEndpointError::Timeout)?
        .map_err(|err| classify_reqwest_error(&err, api_key, secret_values))
}
