//! Authenticated HTTP probing for provider API-key endpoints with multi-candidate fallback,
//! zero-token TTFB measurement, bounded Anthropic cursor pagination, and shared timeout budgets.

use std::{collections::HashSet, time::Duration};

use pamu_provider_api::{
    CustomModelConfig, ModelInfo, ProviderAuthStatus, ProviderConnectionTestStatus, ProviderError,
    TestProviderConnectionResult,
};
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
        ApiEndpointError, ApiProtocol, CandidateAuth, ConfiguredApiEndpoint, ModelsCandidate,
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

/// Controls whether probing fetches only the first valid page (auth/dry-run check) or full catalog.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum ProbeMode {
    AuthOnly,
    FullCatalog,
}

/// Internal probe outcome preserving TTFB and HTTP status for dry-run connection testing
/// while keeping exact `ApiEndpointError` parity for catalog discovery callers.
enum EndpointProbeOutcome {
    Connected {
        models: Vec<ModelInfo>,
        latency_ms: u64,
        http_status: u16,
    },
    ModelsUnsupported {
        latency_ms: u64,
        http_status: u16,
    },
    Unauthorized {
        latency_ms: u64,
        http_status: u16,
    },
    HttpError {
        latency_ms: u64,
        http_status: u16,
    },
    BodyError {
        latency_ms: u64,
        http_status: u16,
        error: ApiEndpointError,
    },
    TransportError(ApiEndpointError),
}

/// Outcome of probing one candidate `/models` URL across its ordered wire auth header modes.
enum CandidateAttempt {
    NotFound { http_status: u16, latency_ms: u64 },
    Finished(EndpointProbeOutcome),
}

impl EndpointProbeOutcome {
    /// Converts a probe outcome into the catalog discovery `Result<Vec<ModelInfo>, ApiEndpointError>`.
    fn into_models_result(self) -> Result<Vec<ModelInfo>, ApiEndpointError> {
        match self {
            Self::Connected { models, .. } => Ok(models),
            Self::ModelsUnsupported { http_status, .. } | Self::HttpError { http_status, .. } => {
                Err(ApiEndpointError::HttpStatus(http_status))
            }
            Self::Unauthorized { http_status, .. } => {
                Err(ApiEndpointError::Unauthorized(http_status))
            }
            Self::BodyError { error, .. } | Self::TransportError(error) => Err(error),
        }
    }

    /// Converts a probe outcome into the structured secret-free dry-run connection test result.
    fn into_connection_result(self) -> TestProviderConnectionResult {
        match self {
            Self::Connected {
                models,
                latency_ms,
                http_status,
            } => TestProviderConnectionResult::connected(
                latency_ms,
                http_status,
                models.len().min(u32::MAX as usize) as u32,
            ),
            Self::ModelsUnsupported {
                latency_ms,
                http_status,
            } => TestProviderConnectionResult::models_unsupported(latency_ms, http_status),
            Self::Unauthorized {
                latency_ms,
                http_status,
            } => TestProviderConnectionResult::unauthorized(latency_ms, http_status),
            Self::HttpError {
                latency_ms,
                http_status,
            } => TestProviderConnectionResult::http_error(latency_ms, http_status),
            Self::BodyError {
                latency_ms,
                http_status,
                error,
            } => match error {
                ApiEndpointError::Timeout => TestProviderConnectionResult::without_http(
                    ProviderConnectionTestStatus::Timeout,
                ),
                ApiEndpointError::ConnectFailed => TestProviderConnectionResult::without_http(
                    ProviderConnectionTestStatus::Unreachable,
                ),
                _ => TestProviderConnectionResult::unexpected_response(latency_ms, http_status),
            },
            Self::TransportError(error) => map_transport_error_to_result(error),
        }
    }
}

/// Maps a pre-response `ApiEndpointError` into its structured `TestProviderConnectionResult`.
pub(super) fn map_transport_error_to_result(
    error: ApiEndpointError,
) -> TestProviderConnectionResult {
    match error {
        ApiEndpointError::InvalidBaseUrl => {
            TestProviderConnectionResult::without_http(ProviderConnectionTestStatus::InvalidBaseUrl)
        }
        ApiEndpointError::MissingApiKey => {
            TestProviderConnectionResult::without_http(ProviderConnectionTestStatus::MissingApiKey)
        }
        ApiEndpointError::Timeout => {
            TestProviderConnectionResult::without_http(ProviderConnectionTestStatus::Timeout)
        }
        ApiEndpointError::ConnectFailed => {
            TestProviderConnectionResult::without_http(ProviderConnectionTestStatus::Unreachable)
        }
        ApiEndpointError::Unauthorized(code) => TestProviderConnectionResult {
            status: ProviderConnectionTestStatus::Unauthorized,
            latency_ms: None,
            http_status: Some(code),
            model_count: None,
        },
        ApiEndpointError::HttpStatus(code) => TestProviderConnectionResult {
            status: ProviderConnectionTestStatus::HttpError,
            latency_ms: None,
            http_status: Some(code),
            model_count: None,
        },
        ApiEndpointError::UnexpectedResponse | ApiEndpointError::ResponseTooLarge => {
            TestProviderConnectionResult::without_http(
                ProviderConnectionTestStatus::UnexpectedResponse,
            )
        }
    }
}

/// Performs a real, bounded-timeout authenticated probe against `endpoint`, returning
/// `NotRequired` for keyless loopback endpoints, `Authenticated` on a valid JSON models response
/// with credentials, `Unknown` when `/models` is unsupported (`404`/`405`) so credentials are not
/// falsely marked verified, and `Unauthenticated` with a redacted detail otherwise.
pub async fn probe_api_endpoint_auth(
    endpoint: &ConfiguredApiEndpoint,
    secret_values: &[String],
) -> ProviderAuthStatus {
    match probe_api_endpoint_core(
        endpoint,
        secret_values,
        API_ENDPOINT_PROBE_TIMEOUT,
        ProbeMode::AuthOnly,
    )
    .await
    {
        EndpointProbeOutcome::Connected { .. } if endpoint.api_key.is_empty() => {
            ProviderAuthStatus::NotRequired {
                label: Some(endpoint.auth_label.clone()),
            }
        }
        EndpointProbeOutcome::Connected { .. } => ProviderAuthStatus::Authenticated {
            label: Some(endpoint.auth_label.clone()),
            account: None,
        },
        EndpointProbeOutcome::ModelsUnsupported { http_status, .. } => {
            ProviderAuthStatus::Unknown {
                detail: Some(format!(
                    "API endpoint returned HTTP {http_status}; /models is unavailable"
                )),
            }
        }
        outcome => {
            let detail = outcome
                .into_models_result()
                .err()
                .map(|error| error.to_string());
            ProviderAuthStatus::Unauthenticated { detail }
        }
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

/// Runs a zero-token dry-run `GET /models` probe measuring TTFB (`latency_ms`) and distinguishing
/// `Connected`, `ModelsEndpointUnsupported` (`404`/`405`), `Unauthorized` (`401`/`403`), and transport errors.
pub async fn probe_api_endpoint_connection(
    endpoint: &ConfiguredApiEndpoint,
    secret_values: &[String],
) -> TestProviderConnectionResult {
    probe_api_endpoint_connection_within(endpoint, secret_values, API_ENDPOINT_PROBE_TIMEOUT).await
}

/// Executes a dry-run connection probe under an explicit total `timeout` budget.
pub(super) async fn probe_api_endpoint_connection_within(
    endpoint: &ConfiguredApiEndpoint,
    secret_values: &[String],
    timeout: Duration,
) -> TestProviderConnectionResult {
    probe_api_endpoint_core(endpoint, secret_values, timeout, ProbeMode::AuthOnly)
        .await
        .into_connection_result()
}

/// Queries `endpoint` with multi-candidate 404/405 fallback, bounded Anthropic cursor pagination,
/// shared timeout budget, and 2 MiB body cap without leaking credentials.
pub async fn probe_api_endpoint_models(
    endpoint: &ConfiguredApiEndpoint,
    secret_values: &[String],
) -> Result<Vec<ModelInfo>, ApiEndpointError> {
    probe_api_endpoint_models_within(endpoint, secret_values, API_ENDPOINT_PROBE_TIMEOUT).await
}

/// Queries remote `/models` for `endpoint` and merges `custom_models`, falling back to
/// `custom_models` alone when `/models` returns `404`/`405` and at least one valid custom model exists.
pub async fn probe_api_endpoint_models_with_custom(
    endpoint: &ConfiguredApiEndpoint,
    secret_values: &[String],
    custom_models: &[CustomModelConfig],
) -> Result<Vec<ModelInfo>, ProviderError> {
    let mut models = match probe_api_endpoint_models(endpoint, secret_values).await {
        Ok(discovered) => discovered,
        Err(err @ ApiEndpointError::HttpStatus(404 | 405)) => {
            let mut fallback = Vec::new();
            crate::models::merge_custom_models(&mut fallback, custom_models);
            if !fallback.is_empty() {
                return Ok(fallback);
            }
            return Err(err.into_provider_error());
        }
        Err(err) => return Err(err.into_provider_error()),
    };
    crate::models::merge_custom_models(&mut models, custom_models);
    Ok(models)
}

/// Executes full endpoint model discovery under an explicit total `timeout` budget.
pub(super) async fn probe_api_endpoint_models_within(
    endpoint: &ConfiguredApiEndpoint,
    secret_values: &[String],
    timeout: Duration,
) -> Result<Vec<ModelInfo>, ApiEndpointError> {
    probe_api_endpoint_core(endpoint, secret_values, timeout, ProbeMode::FullCatalog)
        .await
        .into_models_result()
}

/// Core probe driver handling candidate fallback, TTFB tracking, and optional Anthropic pagination.
async fn probe_api_endpoint_core(
    endpoint: &ConfiguredApiEndpoint,
    secret_values: &[String],
    timeout: Duration,
    mode: ProbeMode,
) -> EndpointProbeOutcome {
    let deadline = Instant::now() + timeout;
    let client = match build_probe_http_client(&endpoint.base_url, timeout) {
        Ok(client) => client,
        Err(err) => return EndpointProbeOutcome::TransportError(err),
    };
    let candidates = build_models_candidates(&endpoint.base_url, endpoint.protocol);

    let mut first_not_found: Option<(u16, u64)> = None;
    for candidate in candidates {
        match probe_single_candidate(&client, endpoint, &candidate, secret_values, deadline, mode)
            .await
        {
            CandidateAttempt::NotFound {
                http_status,
                latency_ms,
            } => {
                first_not_found.get_or_insert((http_status, latency_ms));
            }
            CandidateAttempt::Finished(outcome) => return outcome,
        }
    }

    if endpoint.protocol == ApiProtocol::OpenAi
        && let Some((ollama_models, latency_ms)) = discover_loopback_ollama_models(
            &endpoint.base_url,
            endpoint.model_prefix,
            mode == ProbeMode::FullCatalog,
            deadline,
        )
        .await
    {
        return EndpointProbeOutcome::Connected {
            models: ollama_models,
            latency_ms,
            http_status: 200,
        };
    }

    let (http_status, latency_ms) = first_not_found.unwrap_or((404, 0));
    EndpointProbeOutcome::ModelsUnsupported {
        latency_ms,
        http_status,
    }
}

/// Probes one candidate `/models` URL across its ordered auth modes, measuring TTFB per request.
async fn probe_single_candidate(
    client: &Client,
    endpoint: &ConfiguredApiEndpoint,
    candidate: &ModelsCandidate,
    secret_values: &[String],
    deadline: Instant,
    mode: ProbeMode,
) -> CandidateAttempt {
    let auth_modes = request_auth_attempts(endpoint, candidate.auth);
    let mut last_unauth: Option<(u16, u64)> = None;

    for auth_mode in auth_modes {
        let (response, latency_ms) = match send_models_get(
            client,
            &candidate.url,
            auth_mode,
            &endpoint.api_key,
            secret_values,
            deadline,
        )
        .await
        {
            Ok(pair) => pair,
            Err(err) => {
                return CandidateAttempt::Finished(EndpointProbeOutcome::TransportError(err));
            }
        };
        let status = response.status();
        let code = status.as_u16();

        if matches!(code, 404 | 405) {
            return CandidateAttempt::NotFound {
                http_status: code,
                latency_ms,
            };
        }
        if matches!(code, 401 | 403) {
            last_unauth = Some((code, latency_ms));
            continue;
        }
        if !status.is_success() {
            return CandidateAttempt::Finished(EndpointProbeOutcome::HttpError {
                latency_ms,
                http_status: code,
            });
        }

        let outcome = finalize_success_response(
            client,
            endpoint,
            &candidate.url,
            auth_mode,
            secret_values,
            deadline,
            mode,
            response,
            latency_ms,
            code,
        )
        .await;
        return CandidateAttempt::Finished(outcome);
    }

    if let Some((http_status, latency_ms)) = last_unauth {
        return CandidateAttempt::Finished(EndpointProbeOutcome::Unauthorized {
            latency_ms,
            http_status,
        });
    }
    CandidateAttempt::NotFound {
        http_status: 404,
        latency_ms: 0,
    }
}

/// Parses a 2xx `/models` response and optionally runs full-catalog pagination or Ollama enrichment.
#[expect(
    clippy::too_many_arguments,
    reason = "response finalizer threads HTTP client, auth context, deadline, and measured TTFB"
)]
async fn finalize_success_response(
    client: &Client,
    endpoint: &ConfiguredApiEndpoint,
    candidate_url: &Url,
    auth_mode: ResolvedRequestAuth,
    secret_values: &[String],
    deadline: Instant,
    mode: ProbeMode,
    response: Response,
    latency_ms: u64,
    http_status: u16,
) -> EndpointProbeOutcome {
    let parsed = match parse_json_response(response, deadline).await {
        Ok(value) => value,
        Err(error) => {
            return EndpointProbeOutcome::BodyError {
                latency_ms,
                http_status,
                error,
            };
        }
    };
    let mut models = Vec::new();
    let mut seen = HashSet::new();
    if let Err(error) =
        append_models_from_payload(&parsed, endpoint.model_prefix, &mut models, &mut seen)
    {
        return EndpointProbeOutcome::BodyError {
            latency_ms,
            http_status,
            error,
        };
    }

    if mode == ProbeMode::FullCatalog
        && endpoint.protocol == ApiProtocol::Anthropic
        && let Err(error) = paginate_anthropic_models(
            client,
            candidate_url,
            auth_mode,
            endpoint,
            secret_values,
            deadline,
            extract_anthropic_next_cursor(&parsed),
            &mut models,
            &mut seen,
        )
        .await
    {
        return EndpointProbeOutcome::TransportError(error);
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

    EndpointProbeOutcome::Connected {
        models,
        latency_ms,
        http_status,
    }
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

        let (response, _) = send_models_get(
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

/// Sends a single authenticated `GET` request within `deadline` using `auth_mode`,
/// returning the HTTP response paired with measured TTFB (milliseconds to response headers).
async fn send_models_get(
    client: &Client,
    url: &Url,
    auth_mode: ResolvedRequestAuth,
    api_key: &str,
    secret_values: &[String],
    deadline: Instant,
) -> Result<(Response, u64), ApiEndpointError> {
    let remaining = remaining_until(deadline)?;
    let mut request = client
        .get(url.clone())
        .header(reqwest::header::ACCEPT, "application/json")
        .timeout(remaining);
    request = match auth_mode {
        ResolvedRequestAuth::AnthropicKey => {
            let req = request.header("anthropic-version", "2023-06-01");
            if api_key.is_empty() {
                req
            } else {
                req.header("x-api-key", api_key)
            }
        }
        ResolvedRequestAuth::AnthropicBearer => {
            let req = request.header("anthropic-version", "2023-06-01");
            if api_key.is_empty() {
                req
            } else {
                req.bearer_auth(api_key)
            }
        }
        ResolvedRequestAuth::OpenAiBearer => {
            if api_key.is_empty() {
                request
            } else {
                request.bearer_auth(api_key)
            }
        }
    };
    let started = Instant::now();
    let response = tokio::time::timeout(remaining, request.send())
        .await
        .map_err(|_| ApiEndpointError::Timeout)?
        .map_err(|err| classify_reqwest_error(&err, api_key, secret_values))?;
    let ttfb_ms = started.elapsed().as_millis().min(u64::MAX as u128) as u64;
    Ok((response, ttfb_ms))
}
