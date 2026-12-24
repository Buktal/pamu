//! OpenCode 2.x HTTP transport, UTF-8 Basic authentication, 1.x rejection diagnostics,
//! and URL/response helpers. Local process pooling lives in `local_server.rs` and SSE framing
//! lives in `sse.rs`.

use std::{path::PathBuf, sync::Arc, time::Duration};

use reqwest::{Client, Method, Response, StatusCode, Url};
use serde_json::Value;

use pamu_adapter_support::{auth::format_provider_list, failure::CliProbeError};
use pamu_platform::{
    http::{
        BoundedHttpError, read_bounded_response, shared_loopback_http_client,
        shared_no_redirect_http_client,
    },
    process,
};
use pamu_provider_api::{
    ProviderAuthStatus, ProviderConfig, ProviderDiagnosticItem, ProviderDiagnosticSeverity,
    ProviderLaunchSpec, ProviderUnavailableKind, redaction::redact_secrets_with_values,
    util::encode_base64,
};

use crate::sse::Sse;

const MAX_ERROR_BODY_BYTES: usize = 64 * 1024;
const MAX_PROBE_BODY_BYTES: usize = 64 * 1024;
const MAX_JSON_BODY_BYTES: usize = 32 * 1024 * 1024;

/// Reads an HTTP response body into memory while enforcing a hard byte cap via `pamu_platform`.
async fn read_bounded_body(
    response: Response,
    status: u16,
    max_bytes: usize,
) -> Result<Vec<u8>, HttpError> {
    read_bounded_response(response, max_bytes)
        .await
        .map_err(|err| match err {
            BoundedHttpError::TooLarge { max_bytes, .. } => HttpError {
                status: Some(status),
                message: format!("OpenCode response body exceeded {max_bytes}-byte limit"),
            },
            BoundedHttpError::Stream(stream_err) => HttpError {
                status: None,
                message: describe_transport_error(&stream_err),
            },
            other => HttpError {
                status: None,
                message: other.to_string(),
            },
        })
}

/// Diagnostic code emitted whenever a local CLI or remote server reports OpenCode 1.x.
pub(crate) const LEGACY_V1_DIAGNOSTIC_CODE: &str = "opencode_v1_unsupported";

/// Structured probe failure distinguishing OpenCode 1.x rejection from generic transport or auth errors.
#[derive(Clone, Debug)]
pub(crate) struct ProbeError {
    pub(crate) kind: ProviderUnavailableKind,
    pub(crate) message: String,
    pub(crate) diagnostics: Option<Vec<ProviderDiagnosticItem>>,
}

impl ProbeError {
    /// Builds a generic controlled probe error without extra structured diagnostics.
    pub(crate) fn message(text: impl Into<String>) -> Self {
        Self {
            kind: ProviderUnavailableKind::Other,
            message: text.into(),
            diagnostics: None,
        }
    }

    /// Builds a probe error preserving the structured unavailability kind of a typed CLI failure.
    pub(crate) fn from_cli_error(error: impl Into<CliProbeError>) -> Self {
        let error = error.into();
        Self {
            kind: error.kind,
            message: error.message,
            diagnostics: None,
        }
    }

    /// Builds a deterministic OpenCode 1.x upgrade error with a structured diagnostic item.
    pub(crate) fn legacy_v1(detected_version: &str, is_remote: bool) -> Self {
        let target = if is_remote {
            "remote OpenCode server"
        } else {
            "local OpenCode CLI"
        };
        let message = format!(
            "Detected unsupported OpenCode 1.x ({detected_version}) on {target}; upgrade to OpenCode 2.x (run `opencode upgrade` or update via the official installer)"
        );
        let detail = if is_remote {
            format!(
                "Remote server version {detected_version} uses the 1.x protocol; Pamu requires OpenCode 2.x native HTTP/SSE."
            )
        } else {
            format!(
                "Executable version {detected_version} uses the 1.x protocol; Pamu requires OpenCode 2.x."
            )
        };
        Self {
            kind: ProviderUnavailableKind::Other,
            message: message.clone(),
            diagnostics: Some(vec![ProviderDiagnosticItem {
                code: LEGACY_V1_DIAGNOSTIC_CODE.into(),
                severity: ProviderDiagnosticSeverity::Error,
                summary: message,
                detail: Some(detail),
            }]),
        }
    }
}

/// Result of calling an OpenCode 2.x JSON API endpoint, carrying status code on non-2xx responses.
#[derive(Debug)]
pub(crate) struct HttpError {
    pub(crate) status: Option<u16>,
    pub(crate) message: String,
}

impl HttpError {
    /// Converts this transport or status error into a plain user-facing message.
    pub(crate) fn into_message(self) -> String {
        self.message
    }
}

/// Authenticated OpenCode 2.x HTTP and SSE client handle.
#[derive(Clone)]
pub(crate) struct Endpoint {
    client: Client,
    url: Url,
    authorization: Option<String>,
    secret_values: Arc<Vec<String>>,
    pub(crate) is_external: bool,
}

impl Endpoint {
    /// Constructs an external OpenCode 2.x endpoint from a validated URL, optional password, and secrets.
    pub(crate) fn external(
        url: &str,
        password: Option<&str>,
        secret_values: &[String],
    ) -> Result<Self, String> {
        let url = parse_server_url(url)?;
        Self::new(url, password, true, secret_values)
    }

    /// Constructs a local or external OpenCode 2.x endpoint with UTF-8 Basic auth when configured.
    pub(crate) fn new(
        url: Url,
        password: Option<&str>,
        is_external: bool,
        secret_values: &[String],
    ) -> Result<Self, String> {
        let client = if !is_external || is_loopback_url(&url) {
            shared_loopback_http_client()
        } else {
            shared_no_redirect_http_client()
        };
        let authorization = password
            .filter(|value| !value.is_empty())
            .map(utf8_basic_auth);
        let mut combined_secrets = Vec::with_capacity(secret_values.len() + 2);
        if let Some(pwd) = password.filter(|value| !value.is_empty()) {
            combined_secrets.push(pwd.to_string());
        }
        if let Some(ref auth_header) = authorization {
            combined_secrets.push(auth_header.clone());
        }
        combined_secrets.extend(secret_values.iter().cloned());
        Ok(Self {
            client,
            url,
            authorization,
            secret_values: Arc::new(combined_secrets),
            is_external,
        })
    }

    /// Returns all secret values associated with this endpoint for redacting logs and error responses.
    pub(crate) fn secret_values(&self) -> &[String] {
        &self.secret_values
    }

    /// Returns the credential-, query-, and fragment-free server origin plus normalized base path.
    pub(crate) fn sanitized_origin(&self) -> String {
        let scheme = self.url.scheme();
        let host = self.url.host_str().unwrap_or("localhost");
        let base_path = self.url.path().trim_end_matches('/');
        match self.url.port() {
            Some(port) => format!("{scheme}://{host}:{port}{base_path}"),
            None => format!("{scheme}://{host}{base_path}"),
        }
    }

    /// Builds an authenticated HTTP request for the given path segments and optional query pairs.
    fn request(
        &self,
        method: Method,
        parts: &[&str],
        query: &[(&str, &str)],
    ) -> reqwest::RequestBuilder {
        let mut url = self.url.clone();
        url.path_segments_mut()
            .expect("HTTP URL")
            .pop_if_empty()
            .extend(parts);
        if !query.is_empty() {
            let mut pairs = url.query_pairs_mut();
            for (key, value) in query {
                pairs.append_pair(key, value);
            }
        }
        let mut request = self.client.request(method, url);
        if let Some(auth) = self.authorization.as_deref() {
            request = request.header("authorization", auth);
        }
        request
    }

    /// Executes an OpenCode 2.x JSON API call and unwraps an optional top-level `data` envelope.
    pub(crate) async fn call(
        &self,
        method: Method,
        parts: &[&str],
        body: Option<Value>,
    ) -> Result<Value, String> {
        self.call_raw(method, parts, &[], body, Duration::from_secs(15))
            .await
            .map(unwrap_data_envelope)
            .map_err(HttpError::into_message)
    }

    /// Executes an OpenCode 2.x JSON API call with query parameters and preserves HTTP status codes.
    pub(crate) async fn call_raw(
        &self,
        method: Method,
        parts: &[&str],
        query: &[(&str, &str)],
        body: Option<Value>,
        budget: Duration,
    ) -> Result<Value, HttpError> {
        let mut request = self.request(method, parts, query).timeout(budget);
        if let Some(body) = body {
            request = request.json(&body);
        }
        let response = request.send().await.map_err(|error| HttpError {
            status: None,
            message: describe_transport_error(&error),
        })?;
        let status = response.status();
        if status == StatusCode::UNAUTHORIZED {
            return Err(HttpError {
                status: Some(401),
                message: "OpenCode server rejected the authentication password; check the server password setting".into(),
            });
        }
        if !status.is_success() {
            let body_bytes = read_bounded_body(response, status.as_u16(), MAX_ERROR_BODY_BYTES)
                .await
                .unwrap_or_default();
            let body_text = String::from_utf8_lossy(&body_bytes);
            let detail = extract_error_body_message(&body_text, &self.secret_values);
            let message = match detail {
                Some(text) => format!("OpenCode returned HTTP {}: {text}", status.as_u16()),
                None => format!("OpenCode returned HTTP {}", status.as_u16()),
            };
            return Err(HttpError {
                status: Some(status.as_u16()),
                message,
            });
        }
        if status == StatusCode::NO_CONTENT {
            return Ok(Value::Null);
        }
        let bytes = read_bounded_body(response, status.as_u16(), MAX_JSON_BODY_BYTES).await?;
        if bytes.is_empty() {
            return Ok(Value::Null);
        }
        serde_json::from_slice(&bytes).map_err(|_| HttpError {
            status: Some(status.as_u16()),
            message: "OpenCode returned an unparseable JSON response".into(),
        })
    }

    /// Verifies that the target server is OpenCode 2.x via `GET /api/info`, and checks `/global/health`
    /// solely to produce a clear upgrade-to-2.x diagnostic when a legacy 1.x server answers.
    pub(crate) async fn probe_v2_version(&self) -> Result<String, ProbeError> {
        let response = self
            .request(Method::GET, &["api", "info"], &[])
            .timeout(Duration::from_secs(5))
            .send()
            .await
            .map_err(|error| ProbeError::message(describe_transport_error(&error)))?;

        let status = response.status();
        if status == StatusCode::UNAUTHORIZED {
            return Err(ProbeError::message(
                "OpenCode server rejected the authentication password; check the server password setting",
            ));
        }

        if status.is_success() && is_json_content_type(&response) {
            if let Ok(bytes) =
                read_bounded_body(response, status.as_u16(), MAX_PROBE_BODY_BYTES).await
                && let Ok(value) = serde_json::from_slice::<Value>(&bytes)
                && let Some(version) = extract_version_field(&value)
            {
                return validate_v2_semver(version, self.is_external);
            }
        } else if status.is_server_error() {
            return Err(ProbeError::message(format!(
                "OpenCode server returned HTTP {}",
                status.as_u16()
            )));
        }

        // Only when `/api/info` did not answer with OpenCode 2.x JSON, check the 1.x signature
        // so users running an outdated 1.x server receive an explicit upgrade-to-2.x diagnostic.
        if let Some(legacy_version) = self.detect_legacy_v1_server().await {
            return Err(ProbeError::legacy_v1(&legacy_version, self.is_external));
        }

        if !status.is_success() {
            return Err(ProbeError::message(format!(
                "OpenCode server returned HTTP {}",
                status.as_u16()
            )));
        }
        Err(ProbeError::message(
            "Target server is not a supported OpenCode 2.x server",
        ))
    }

    /// Probes remote OpenCode 2.x configured provider credentials via `GET /api/provider`.
    pub(crate) async fn probe_auth_status(&self) -> ProviderAuthStatus {
        match self
            .call_raw(
                Method::GET,
                &["api", "provider"],
                &[],
                None,
                Duration::from_secs(3),
            )
            .await
        {
            Ok(payload) => parse_remote_provider_auth(&payload),
            Err(error) if error.status == Some(401) => ProviderAuthStatus::Unauthenticated {
                detail: Some(error.message),
            },
            Err(_) => ProviderAuthStatus::Unknown { detail: None },
        }
    }

    /// Probes the legacy `/global/health` signature strictly to detect and reject OpenCode 1.x servers.
    async fn detect_legacy_v1_server(&self) -> Option<String> {
        let response = self
            .request(Method::GET, &["global", "health"], &[])
            .timeout(Duration::from_secs(3))
            .send()
            .await
            .ok()?;
        let status = response.status();
        if !status.is_success() || !is_json_content_type(&response) {
            return None;
        }
        let bytes = read_bounded_body(response, status.as_u16(), MAX_PROBE_BODY_BYTES)
            .await
            .ok()?;
        let value = serde_json::from_slice::<Value>(&bytes).ok()?;
        let version = extract_version_field(&value)?;
        let (major, _, _) = process::parse_semver_tuple(version)?;
        (major < 2).then(|| version.to_string())
    }

    /// Opens the OpenCode 2.x SSE event stream at `GET /api/event`.
    pub(crate) async fn events(&self) -> Result<Sse, String> {
        let response = tokio::time::timeout(
            Duration::from_secs(15),
            self.request(Method::GET, &["api", "event"], &[])
                .header("accept", "text/event-stream")
                .send(),
        )
        .await
        .map_err(|_| "OpenCode event stream subscription timed out".to_string())?
        .map_err(|error| describe_transport_error(&error))?;

        let status = response.status();
        if status == StatusCode::UNAUTHORIZED {
            return Err("OpenCode server rejected the authentication password; check the server password setting".into());
        }
        if !status.is_success() {
            return Err(format!("OpenCode returned HTTP {}", status.as_u16()));
        }
        if !response
            .headers()
            .get("content-type")
            .and_then(|value| value.to_str().ok())
            .is_some_and(|value| value.to_ascii_lowercase().starts_with("text/event-stream"))
        {
            return Err("OpenCode did not return an event stream".into());
        }
        Ok(Sse::new(response, self.secret_values.clone()))
    }
}

/// Parses an OpenCode 2.x `GET /api/provider` response into a structured `ProviderAuthStatus`.
pub(crate) fn parse_remote_provider_auth(payload: &Value) -> ProviderAuthStatus {
    // OpenCode 2.x may return `{ connected: [...], all: [...] }` or `{ data: [...] }` or `[...]`.
    if let Some(connected) = payload.get("connected").and_then(Value::as_array) {
        let names: Vec<String> = connected
            .iter()
            .filter_map(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned)
            .collect();
        return if names.is_empty() {
            ProviderAuthStatus::Unauthenticated { detail: None }
        } else {
            ProviderAuthStatus::Authenticated {
                label: Some(format_provider_list(&names)),
                account: None,
            }
        };
    }

    let Some(entries) = payload
        .get("data")
        .and_then(Value::as_array)
        .or_else(|| payload.as_array())
    else {
        return ProviderAuthStatus::Unknown { detail: None };
    };
    if entries.is_empty() {
        return ProviderAuthStatus::Unauthenticated { detail: None };
    }

    let has_explicit_flag = entries.iter().any(|entry| {
        entry.get("connected").is_some()
            || entry.get("authenticated").is_some()
            || entry.get("configured").is_some()
    });
    let mut names = Vec::new();
    for entry in entries {
        let is_active = if has_explicit_flag {
            entry["connected"].as_bool().unwrap_or(false)
                || entry["authenticated"].as_bool().unwrap_or(false)
                || entry["configured"].as_bool().unwrap_or(false)
        } else {
            true
        };
        if !is_active {
            continue;
        }
        let label = entry["name"]
            .as_str()
            .or_else(|| entry["id"].as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty());
        if let Some(name) = label {
            names.push(name.to_string());
        }
    }

    if names.is_empty() {
        ProviderAuthStatus::Unauthenticated { detail: None }
    } else {
        ProviderAuthStatus::Authenticated {
            label: Some(format_provider_list(&names)),
            account: None,
        }
    }
}

/// Validates and normalizes an external OpenCode server URL (credential-, query-, and fragment-free HTTP/HTTPS).
pub(crate) fn parse_server_url(raw: &str) -> Result<Url, String> {
    let url = Url::parse(raw.trim()).map_err(|_| "Invalid server URL format".to_string())?;
    if !matches!(url.scheme(), "http" | "https")
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
        || url.host_str().is_none()
    {
        return Err(
            "Server URL must be an HTTP/HTTPS URL without credentials, query parameters, or fragments"
                .into(),
        );
    }
    Ok(url)
}

/// Extracts the effective OpenCode external server URL from typed `provider_config` or top-level spec.
pub(crate) fn effective_server_url(spec: &ProviderLaunchSpec) -> Option<&str> {
    let from_driver = match spec.provider_config.as_ref() {
        Some(ProviderConfig::OpenCode(cfg)) => cfg.server_url.as_deref(),
        _ => None,
    };
    from_driver
        .or(spec.server_url.as_deref())
        .map(str::trim)
        .filter(|value| !value.is_empty())
}

/// Extracts the effective OpenCode binary path override from typed `provider_config` or top-level spec.
pub(crate) fn effective_binary_path(spec: &ProviderLaunchSpec) -> Option<PathBuf> {
    let from_driver = match spec.provider_config.as_ref() {
        Some(ProviderConfig::OpenCode(cfg)) => cfg
            .binary_path
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(PathBuf::from),
        _ => None,
    };
    from_driver.or_else(|| spec.executable_path.clone())
}

/// Validates that a version string parses as semver with major >= 2; rejects 1.x with upgrade guidance.
pub(crate) fn validate_v2_semver(version: &str, is_remote: bool) -> Result<String, ProbeError> {
    let trimmed = version.trim();
    match process::parse_semver_tuple(trimmed) {
        Some((major, _, _)) if major >= 2 => Ok(trimmed.to_string()),
        Some(_) => Err(ProbeError::legacy_v1(trimmed, is_remote)),
        None => Err(ProbeError::message(format!(
            "Unrecognized OpenCode version: {trimmed}"
        ))),
    }
}

/// Encodes `opencode:<password>` as UTF-8 HTTP Basic Authorization header value.
fn utf8_basic_auth(password: &str) -> String {
    format!(
        "Basic {}",
        encode_base64(format!("opencode:{password}").as_bytes())
    )
}

/// Checks whether a `Url` targets a true loopback host (`localhost`, `127.0.0.0/8`, or `::1`)
/// so local requests bypass external proxies without misclassifying domains like `127.example.com`.
pub(crate) fn is_loopback_url(url: &Url) -> bool {
    match url.host() {
        Some(url::Host::Ipv4(ip)) => ip.is_loopback(),
        Some(url::Host::Ipv6(ip)) => ip.is_loopback(),
        Some(url::Host::Domain(domain)) => domain.eq_ignore_ascii_case("localhost"),
        None => false,
    }
}

/// Checks whether an HTTP response declares a JSON `Content-Type` header.
fn is_json_content_type(response: &Response) -> bool {
    response
        .headers()
        .get("content-type")
        .and_then(|value| value.to_str().ok())
        .is_some_and(|value| {
            value
                .split(';')
                .next()
                .map(str::trim)
                .is_some_and(|media| media.eq_ignore_ascii_case("application/json"))
        })
}

/// Extracts `version` from top-level or `data.version` JSON fields.
fn extract_version_field(value: &Value) -> Option<&str> {
    value["version"]
        .as_str()
        .or_else(|| value["data"]["version"].as_str())
        .map(str::trim)
        .filter(|text| !text.is_empty())
}

/// Returns the inner `data` payload when an OpenCode response is a pure `{ "data": ... }` envelope
/// without peer identity fields like `id`.
pub(crate) fn unwrap_data_ref(value: &Value) -> &Value {
    if value.get("id").is_none()
        && let Some(data) = value.get("data")
    {
        return data;
    }
    value
}

/// Unwraps `{ "data": ... }` by value when the response contains solely an envelope without peer fields like `id`.
fn unwrap_data_envelope(value: Value) -> Value {
    if value.get("id").is_none()
        && let Some(data) = value.get("data").cloned()
    {
        return data;
    }
    value
}

/// Extracts and redacts a concise error message from a non-2xx JSON body without reflecting raw HTML or secrets.
pub(crate) fn extract_error_body_message(body: &str, secret_values: &[String]) -> Option<String> {
    let trimmed = body.trim();
    if trimmed.is_empty() {
        return None;
    }
    if let Ok(value) = serde_json::from_str::<Value>(trimmed) {
        let msg = value["message"]
            .as_str()
            .or_else(|| value["error"]["message"].as_str())
            .or_else(|| value["error"].as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty() && !s.eq_ignore_ascii_case("<none>"));
        if let Some(msg) = msg {
            return Some(redact_secrets_with_values(msg, secret_values));
        }
    }
    None
}

/// Produces a URL- and credential-free transport failure message from a `reqwest::Error`.
pub(crate) fn describe_transport_error(error: &reqwest::Error) -> String {
    if error.is_timeout() {
        return "Timed out connecting to OpenCode server".into();
    }
    if error.is_connect() {
        return "Could not connect to OpenCode server".into();
    }
    "OpenCode network request failed".into()
}
