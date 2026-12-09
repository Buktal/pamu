//! OpenCode 2.x HTTP transport, UTF-8 Basic authentication, 1.x rejection diagnostics,
//! and URL/response helpers. Local process pooling lives in `local_server.rs` and SSE framing
//! lives in `sse.rs`.

use std::{path::PathBuf, time::Duration};

use reqwest::{Client, Method, Response, StatusCode, Url};
use serde_json::Value;

use pamu_adapter_support::process;
use pamu_provider_api::{
    ProviderDiagnosticItem, ProviderDiagnosticSeverity, ProviderDriverConfig, ProviderSettings,
    ProviderUnavailableKind, util::encode_base64,
};

use crate::sse::Sse;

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
    pub(crate) fn from_cli_error(error: process::CliProbeError) -> Self {
        Self {
            kind: error.kind,
            message: error.message,
            diagnostics: None,
        }
    }

    /// Builds a deterministic OpenCode 1.x upgrade error with a structured diagnostic item.
    pub(crate) fn legacy_v1(detected_version: &str, is_remote: bool) -> Self {
        let target = if is_remote {
            "远端 OpenCode 服务"
        } else {
            "本机 OpenCode CLI"
        };
        let message = format!(
            "检测到 {target} 为不受支持的 OpenCode 1.x（{detected_version}），请升级至 OpenCode 2.x（可运行 `opencode upgrade` 或在 Pamu 设置中一键升级）"
        );
        let detail = if is_remote {
            format!(
                "远端服务版本 {detected_version} 属于 1.x 协议代际，Pamu 仅支持 OpenCode 2.x 原生 HTTP/SSE 协议。"
            )
        } else {
            format!(
                "当前可执行文件版本 {detected_version} 属于 1.x 协议代际，Pamu 仅支持 OpenCode 2.x。"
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
    pub(crate) is_external: bool,
}

impl Endpoint {
    /// Constructs an external OpenCode 2.x endpoint from a validated URL and optional password.
    pub(crate) fn external(url: &str, password: Option<&str>) -> Result<Self, String> {
        let url = parse_server_url(url)?;
        Self::new(url, password, true)
    }

    /// Constructs a local or external OpenCode 2.x endpoint with UTF-8 Basic auth when configured.
    pub(crate) fn new(url: Url, password: Option<&str>, is_external: bool) -> Result<Self, String> {
        let mut builder = Client::builder()
            .connect_timeout(Duration::from_secs(3))
            .redirect(reqwest::redirect::Policy::none());
        if !is_external || is_loopback_url(&url) {
            builder = builder.no_proxy();
        }
        let client = builder.build().map_err(|error| error.to_string())?;
        let authorization = password
            .filter(|value| !value.is_empty())
            .map(utf8_basic_auth);
        Ok(Self {
            client,
            url,
            authorization,
            is_external,
        })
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
                message: "OpenCode 服务拒绝了认证密码，请检查服务密码配置".into(),
            });
        }
        if !status.is_success() {
            let body_text = response.text().await.unwrap_or_default();
            let detail = extract_error_body_message(&body_text);
            let message = match detail {
                Some(text) => format!("OpenCode 返回 HTTP {}：{text}", status.as_u16()),
                None => format!("OpenCode 返回 HTTP {}", status.as_u16()),
            };
            return Err(HttpError {
                status: Some(status.as_u16()),
                message,
            });
        }
        if status == StatusCode::NO_CONTENT {
            return Ok(Value::Null);
        }
        let bytes = response.bytes().await.map_err(|error| HttpError {
            status: None,
            message: describe_transport_error(&error),
        })?;
        if bytes.is_empty() {
            return Ok(Value::Null);
        }
        serde_json::from_slice(&bytes).map_err(|_| HttpError {
            status: Some(status.as_u16()),
            message: "OpenCode 返回了无法解析的 JSON 响应".into(),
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
                "OpenCode 服务拒绝了认证密码，请检查服务密码配置",
            ));
        }

        if status.is_success() && is_json_content_type(&response) {
            if let Ok(value) = response.json::<Value>().await
                && let Some(version) = extract_version_field(&value)
            {
                return validate_v2_semver(version, self.is_external);
            }
        } else if status.is_server_error() {
            return Err(ProbeError::message(format!(
                "OpenCode 服务返回 HTTP {}",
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
                "OpenCode 服务返回 HTTP {}",
                status.as_u16()
            )));
        }
        Err(ProbeError::message(
            "目标服务不是受支持的 OpenCode 2.x 服务",
        ))
    }

    /// Probes the legacy `/global/health` signature strictly to detect and reject OpenCode 1.x servers.
    async fn detect_legacy_v1_server(&self) -> Option<String> {
        let response = self
            .request(Method::GET, &["global", "health"], &[])
            .timeout(Duration::from_secs(3))
            .send()
            .await
            .ok()?;
        if !response.status().is_success() || !is_json_content_type(&response) {
            return None;
        }
        let value = response.json::<Value>().await.ok()?;
        let version = extract_version_field(&value)?;
        let major = parse_semver_major(version)?;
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
        .map_err(|_| "OpenCode 事件订阅超时".to_string())?
        .map_err(|error| describe_transport_error(&error))?;

        let status = response.status();
        if status == StatusCode::UNAUTHORIZED {
            return Err("OpenCode 服务拒绝了认证密码，请检查服务密码配置".into());
        }
        if !status.is_success() {
            return Err(format!("OpenCode 返回 HTTP {}", status.as_u16()));
        }
        if !response
            .headers()
            .get("content-type")
            .and_then(|value| value.to_str().ok())
            .is_some_and(|value| value.to_ascii_lowercase().starts_with("text/event-stream"))
        {
            return Err("OpenCode 未返回事件流".into());
        }
        Ok(Sse::new(response))
    }
}

/// Validates and normalizes an external OpenCode server URL (credential-, query-, and fragment-free HTTP/HTTPS).
pub(crate) fn parse_server_url(raw: &str) -> Result<Url, String> {
    let url = Url::parse(raw.trim()).map_err(|_| "服务地址格式无效".to_string())?;
    if !matches!(url.scheme(), "http" | "https")
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
        || url.host_str().is_none()
    {
        return Err("服务地址仅支持不含凭据与参数的 HTTP/HTTPS 地址".into());
    }
    Ok(url)
}

/// Extracts the effective OpenCode external server URL from typed `driver_config` or top-level settings.
pub(crate) fn effective_server_url(settings: &ProviderSettings) -> Option<&str> {
    let from_driver = match settings.driver_config.as_ref() {
        Some(ProviderDriverConfig::OpenCode(cfg)) => cfg.server_url.as_deref(),
        _ => None,
    };
    from_driver
        .or(settings.server_url.as_deref())
        .map(str::trim)
        .filter(|value| !value.is_empty())
}

/// Extracts the effective OpenCode binary path override from typed `driver_config` or top-level settings.
pub(crate) fn effective_binary_path(settings: &ProviderSettings) -> Option<PathBuf> {
    let from_driver = match settings.driver_config.as_ref() {
        Some(ProviderDriverConfig::OpenCode(cfg)) => cfg
            .binary_path
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(PathBuf::from),
        _ => None,
    };
    from_driver.or_else(|| settings.executable_path.clone())
}

/// Validates that a version string parses as semver with major >= 2; rejects 1.x with upgrade guidance.
pub(crate) fn validate_v2_semver(version: &str, is_remote: bool) -> Result<String, ProbeError> {
    let trimmed = version.trim();
    match parse_semver_major(trimmed) {
        Some(major) if major >= 2 => Ok(trimmed.to_string()),
        Some(_) => Err(ProbeError::legacy_v1(trimmed, is_remote)),
        None => Err(ProbeError::message(format!(
            "无法识别 OpenCode 版本：{trimmed}"
        ))),
    }
}

/// Parses the major semver number from a CLI or API version string (e.g. `2.2.5`, `v1.18.32`).
fn parse_semver_major(version: &str) -> Option<u64> {
    version.split_whitespace().find_map(|word| {
        let cleaned = word.trim_start_matches('v').trim_start_matches('V');
        let (major, rest) = cleaned.split_once('.')?;
        if rest.is_empty() || !rest.as_bytes()[0].is_ascii_digit() {
            return None;
        }
        major.parse::<u64>().ok()
    })
}

/// Encodes `opencode:<password>` as UTF-8 HTTP Basic Authorization header value.
fn utf8_basic_auth(password: &str) -> String {
    format!(
        "Basic {}",
        encode_base64(format!("opencode:{password}").as_bytes())
    )
}

/// Checks whether a `Url` targets a loopback host so local requests bypass external proxies.
fn is_loopback_url(url: &Url) -> bool {
    matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"))
        || url.host_str().is_some_and(|host| host.starts_with("127."))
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

/// Unwraps `{ "data": ... }` when the response contains solely an envelope without peer fields like `id`.
fn unwrap_data_envelope(value: Value) -> Value {
    if value.get("id").is_none()
        && let Some(data) = value.get("data").cloned()
    {
        return data;
    }
    value
}

/// Extracts a concise error message from a non-2xx JSON body without reflecting raw HTML or secrets.
fn extract_error_body_message(body: &str) -> Option<String> {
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
            return Some(msg.to_string());
        }
    }
    None
}

/// Produces a URL- and credential-free transport failure message from a `reqwest::Error`.
pub(crate) fn describe_transport_error(error: &reqwest::Error) -> String {
    if error.is_timeout() {
        return "连接 OpenCode 服务超时".into();
    }
    if error.is_connect() {
        return "无法连接到 OpenCode 服务".into();
    }
    "OpenCode 网络请求失败".into()
}
