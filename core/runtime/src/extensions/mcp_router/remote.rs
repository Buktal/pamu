//! Remote `StreamableHttp` and legacy `Sse` upstream external MCP client.
//!
//! Hydrated Bearer tokens and custom headers live strictly inside process memory and are
//! scrubbed from all failure diagnostics. Legacy `Sse` endpoints perform an initial `GET`
//! handshake to discover `event: endpoint` POST URLs, falling back cleanly to direct POST.

use std::{
    sync::atomic::{AtomicU64, Ordering},
    time::Duration,
};

use pamu_provider_api::ExternalMcpResolver;
use serde_json::{Value, json};
use tokio::{sync::Mutex, time::timeout};

use crate::extensions::{McpFailureDiagnostic, McpFailureKind, McpFailureStage};

use super::upstream::{failure_kind_for_stage, make_failure, unpack_rpc_response};

/// Live remote `StreamableHttp` / legacy `Sse` MCP client holding hydrated headers in memory only.
pub struct RemoteUpstream {
    client: reqwest::Client,
    endpoint_url: String,
    headers: Vec<(String, String)>,
    bearer_token: Option<String>,
    secret_values: Vec<String>,
    session_id: Mutex<Option<String>>,
    next_id: AtomicU64,
}

impl RemoteUpstream {
    /// Creates an in-memory HTTP/SSE client and resolves legacy SSE `event: endpoint` when `is_sse`.
    pub(super) async fn connect(
        endpoint_url: String,
        headers: Vec<(String, String)>,
        bearer_token: Option<String>,
        secret_values: Vec<String>,
        is_sse: bool,
        budget: Duration,
        resolver: &dyn ExternalMcpResolver,
    ) -> Result<Self, McpFailureDiagnostic> {
        let client = reqwest::Client::builder().build().map_err(|err| {
            make_failure(
                McpFailureKind::InternalError,
                McpFailureStage::TransportConnect,
                format!("Failed to build HTTP client: {err}"),
                Vec::new(),
                None,
                &secret_values,
                resolver,
            )
        })?;
        let resolved_url = if is_sse {
            discover_sse_post_endpoint(
                &client,
                &endpoint_url,
                &headers,
                bearer_token.as_deref(),
                budget.min(Duration::from_secs(3)),
            )
            .await
            .unwrap_or(endpoint_url)
        } else {
            endpoint_url
        };
        Ok(Self {
            client,
            endpoint_url: resolved_url,
            headers,
            bearer_token,
            secret_values,
            session_id: Mutex::new(None),
            next_id: AtomicU64::new(1),
        })
    }

    /// Builds an authenticated JSON-RPC POST request carrying hydrated headers and session ID.
    async fn build_post(&self, body: &Value) -> reqwest::RequestBuilder {
        let mut req = self
            .client
            .post(&self.endpoint_url)
            .header("Accept", "application/json, text/event-stream")
            .header("Content-Type", "application/json");
        if let Some(token) = &self.bearer_token
            && !token.is_empty()
        {
            req = req.header("Authorization", format!("Bearer {token}"));
        }
        for (name, val) in &self.headers {
            req = req.header(name.as_str(), val.as_str());
        }
        if let Some(sid) = self.session_id.lock().await.as_deref() {
            req = req.header("Mcp-Session-Id", sid);
        }
        req.json(body)
    }

    /// Sends an authenticated POST request and classifies timeout/network/auth HTTP responses.
    async fn send_rpc_post(
        &self,
        method: &str,
        body: &Value,
        stage: McpFailureStage,
        budget: Duration,
        resolver: &dyn ExternalMcpResolver,
    ) -> Result<reqwest::Response, McpFailureDiagnostic> {
        let req = self.build_post(body).await;
        let response = match timeout(budget, req.send()).await {
            Err(_) => {
                return Err(make_failure(
                    McpFailureKind::Timeout,
                    stage,
                    format!(
                        "Remote MCP request '{method}' timed out after {}ms",
                        budget.as_millis()
                    ),
                    Vec::new(),
                    None,
                    &self.secret_values,
                    resolver,
                ));
            }
            Ok(Err(err)) => {
                let kind = if err.is_timeout() {
                    McpFailureKind::Timeout
                } else {
                    McpFailureKind::NetworkUnreachable
                };
                return Err(make_failure(
                    kind,
                    McpFailureStage::TransportConnect,
                    format!("Failed to reach remote MCP endpoint: {err}"),
                    Vec::new(),
                    None,
                    &self.secret_values,
                    resolver,
                ));
            }
            Ok(Ok(resp)) => resp,
        };
        if let Some(sid) = response
            .headers()
            .get("mcp-session-id")
            .and_then(|v| v.to_str().ok())
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            *self.session_id.lock().await = Some(sid.to_string());
        }
        let code = response.status().as_u16();
        if code == 401 || code == 403 {
            return Err(make_failure(
                McpFailureKind::HttpUnauthorized,
                McpFailureStage::TransportConnect,
                format!("Remote MCP endpoint rejected authentication (HTTP {code})"),
                Vec::new(),
                None,
                &self.secret_values,
                resolver,
            ));
        }
        Ok(response)
    }

    /// Sends one JSON-RPC 2.0 POST request to the remote MCP endpoint and parses JSON or SSE replies.
    pub(super) async fn rpc_call(
        &self,
        method: &str,
        params: Value,
        stage: McpFailureStage,
        budget: Duration,
        resolver: &dyn ExternalMcpResolver,
    ) -> Result<Value, McpFailureDiagnostic> {
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let body = json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params });
        let response = self
            .send_rpc_post(method, &body, stage, budget, resolver)
            .await?;
        let status = response.status();
        let text = timeout(budget, response.text())
            .await
            .map_err(|_| {
                make_failure(
                    McpFailureKind::Timeout,
                    stage,
                    format!("Timed out reading response body for '{method}'"),
                    Vec::new(),
                    None,
                    &self.secret_values,
                    resolver,
                )
            })?
            .map_err(|err| {
                make_failure(
                    McpFailureKind::NetworkUnreachable,
                    stage,
                    format!("Failed to read remote MCP response: {err}"),
                    Vec::new(),
                    None,
                    &self.secret_values,
                    resolver,
                )
            })?;

        if !status.is_success() {
            return Err(make_failure(
                failure_kind_for_stage(stage),
                stage,
                format!("Remote MCP endpoint returned HTTP {}", status.as_u16()),
                Vec::new(),
                Some(text),
                &self.secret_values,
                resolver,
            ));
        }

        let parsed = parse_json_or_sse_payload(&text, id).ok_or_else(|| {
            make_failure(
                failure_kind_for_stage(stage),
                stage,
                format!("Remote MCP endpoint returned invalid JSON-RPC payload for '{method}'"),
                Vec::new(),
                Some(text),
                &self.secret_values,
                resolver,
            )
        })?;
        unpack_rpc_response(parsed, method, stage, None, &self.secret_values, resolver)
    }

    /// Sends one JSON-RPC notification to the remote endpoint.
    pub(super) async fn notify(
        &self,
        method: &str,
        params: Value,
        budget: Duration,
    ) -> Result<(), ()> {
        let body = json!({ "jsonrpc": "2.0", "method": method, "params": params });
        let req = self.build_post(&body).await;
        let _ = timeout(budget, req.send()).await;
        Ok(())
    }
}

/// Attempts a bounded legacy SSE `GET` handshake to read the initial `event: endpoint` POST URL.
async fn discover_sse_post_endpoint(
    client: &reqwest::Client,
    sse_url: &str,
    headers: &[(String, String)],
    bearer_token: Option<&str>,
    budget: Duration,
) -> Option<String> {
    let mut req = client.get(sse_url).header("Accept", "text/event-stream");
    if let Some(tok) = bearer_token.filter(|t| !t.is_empty()) {
        req = req.header("Authorization", format!("Bearer {tok}"));
    }
    for (k, v) in headers {
        req = req.header(k.as_str(), v.as_str());
    }
    let mut resp = timeout(budget, req.send()).await.ok()?.ok()?;
    if !resp.status().is_success() {
        return None;
    }
    let mut buf = String::new();
    let deadline = tokio::time::Instant::now() + budget;
    while buf.len() < 4096 {
        let rem = deadline.saturating_duration_since(tokio::time::Instant::now());
        if rem.is_zero() {
            break;
        }
        match timeout(rem, resp.chunk()).await {
            Ok(Ok(Some(bytes))) => {
                buf.push_str(&String::from_utf8_lossy(&bytes));
                if let Some(endpoint) = extract_sse_endpoint_data(&buf) {
                    return resolve_relative_endpoint(sse_url, &endpoint);
                }
            }
            _ => break,
        }
    }
    None
}

/// Extracts the `data:` payload of an `event: endpoint` SSE block if complete.
fn extract_sse_endpoint_data(raw: &str) -> Option<String> {
    let mut is_endpoint_event = false;
    for line in raw.lines() {
        let trimmed = line.trim();
        if let Some(ev) = trimmed.strip_prefix("event:") {
            is_endpoint_event = ev.trim() == "endpoint";
        } else if is_endpoint_event && let Some(data) = trimmed.strip_prefix("data:") {
            let value = data.trim();
            if !value.is_empty() {
                return Some(value.to_string());
            }
        }
    }
    None
}

/// Resolves a potentially relative legacy SSE endpoint path against the base SSE URL.
fn resolve_relative_endpoint(base_url: &str, target: &str) -> Option<String> {
    if target.starts_with("http://") || target.starts_with("https://") {
        return Some(target.to_string());
    }
    reqwest::Url::parse(base_url)
        .ok()?
        .join(target)
        .ok()
        .map(|u| u.to_string())
}

/// Parses either direct JSON or `text/event-stream` (`data: {...}`) payload for JSON-RPC `id`.
fn parse_json_or_sse_payload(raw: &str, expected_id: u64) -> Option<Value> {
    let trimmed = raw.trim();
    if let Ok(val) = serde_json::from_str::<Value>(trimmed) {
        return Some(val);
    }
    let mut fallback: Option<Value> = None;
    for line in trimmed.lines() {
        let Some(data) = line.strip_prefix("data:").map(str::trim) else {
            continue;
        };
        if data.is_empty() || data == "[DONE]" {
            continue;
        }
        if let Ok(val) = serde_json::from_str::<Value>(data) {
            if val.get("id").and_then(Value::as_u64) == Some(expected_id) {
                return Some(val);
            }
            if fallback.is_none() {
                fallback = Some(val);
            }
        }
    }
    fallback
}
