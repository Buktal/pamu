//! Windowless NDJSON Stdio-to-Streamable-HTTP bridge (`pamu mcp --http-proxy <url>`) enabling
//! Stdio-only ACP and Antigravity runtimes to access Pamu's internal loopback Listener A (`/mcp`)
//! and outbound gateway (`/mcp/up/<id>`) without HTTP/SSE transport capabilities.
//!
//! Streams SSE `data:` frames incrementally to stdout as chunks arrive (preserving 15 s
//! `notifications/progress` heartbeats) and executes concurrent bounded forwards so
//! `notifications/cancelled` propagates while long calls are in flight.

use std::{future::Future, io, pin::Pin, sync::Arc};

use tokio::io::{AsyncRead, AsyncWrite};

use crate::mcp_host::framing::{
    BRIDGE_UPSTREAM_POST_HEADER_TIMEOUT, StreamableHttpPumpTransport,
    run_streamable_http_ndjson_pump,
};

pub use pamu_provider_api::{PAMU_MCP_HTTP_PROXY_FLAG, PAMU_MCP_PROXY_TOKEN_ENV};

/// Validates that `raw_url` strictly targets IPv4 loopback `http://127.0.0.1:<port>/mcp...`
/// without userinfo so the stdio proxy can never act as an SSRF relay.
pub fn validate_loopback_proxy_url(raw_url: &str) -> Result<String, String> {
    let trimmed = raw_url.trim();
    let parsed = reqwest::Url::parse(trimmed)
        .map_err(|err| format!("Invalid loopback MCP proxy URL: {err}"))?;
    if parsed.scheme() != "http" {
        return Err("Loopback MCP proxy URL must use http:// scheme".into());
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err("Loopback MCP proxy URL must not contain userinfo".into());
    }
    if parsed.host_str() != Some("127.0.0.1") || parsed.port().is_none() {
        return Err("Loopback MCP proxy URL must target 127.0.0.1:<port>".into());
    }
    let path = parsed.path();
    if path != "/mcp" && !path.starts_with("/mcp/") {
        return Err("Loopback MCP proxy URL path must target /mcp or /mcp/...".into());
    }
    Ok(parsed.to_string())
}

/// Entrypoint invoked by `pamu mcp --http-proxy <url>` prior to Tauri GUI setup.
pub fn run_http_stdio_bridge(raw_url: &str) -> i32 {
    let target_url = match validate_loopback_proxy_url(raw_url) {
        Ok(url) => url,
        Err(err) => {
            eprintln!("pamu mcp --http-proxy: {err}");
            return 1;
        }
    };
    let bearer_token = std::env::var(PAMU_MCP_PROXY_TOKEN_ENV)
        .ok()
        .map(|val| val.trim().to_string())
        .filter(|val| !val.is_empty());
    let runtime = match tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
    {
        Ok(rt) => rt,
        Err(err) => {
            eprintln!("pamu mcp --http-proxy: failed to initialize async runtime: {err}");
            return 1;
        }
    };
    runtime.block_on(async move {
        let (reader, writer) = rmcp::transport::io::stdio_pipes();
        match run_http_ndjson_bridge(reader, writer, target_url, bearer_token).await {
            Ok(()) => 0,
            Err(err) => {
                eprintln!("pamu mcp --http-proxy: terminated with error: {err}");
                1
            }
        }
    })
}

/// Streamable HTTP transport adapter for `pamu mcp --http-proxy` targeting Listener A loopback.
struct LoopbackProxyPumpTransport {
    client: reqwest::Client,
    target_url: String,
    bearer_token: Option<String>,
}

impl StreamableHttpPumpTransport for LoopbackProxyPumpTransport {
    fn error_prefix(&self) -> &'static str {
        "Pamu loopback MCP HTTP bridge error"
    }

    fn send_post(
        &self,
        session_id: Option<String>,
        body: String,
    ) -> Pin<Box<dyn Future<Output = Result<reqwest::Response, String>> + Send + '_>> {
        Box::pin(async move {
            let mut req = self
                .client
                .post(&self.target_url)
                .header("Content-Type", "application/json")
                .header("Accept", "application/json, text/event-stream")
                .body(body);
            if let Some(token) = self.bearer_token.as_deref() {
                req = req.bearer_auth(token);
            }
            if let Some(sid) = session_id.as_deref() {
                req = req.header("Mcp-Session-Id", sid);
            }
            tokio::time::timeout(BRIDGE_UPSTREAM_POST_HEADER_TIMEOUT, req.send())
                .await
                .map_err(|_| "Timed out waiting for loopback MCP HTTP headers".to_string())?
                .map_err(|err| err.to_string())
        })
    }

    fn on_invalid_inbound_json(&self, err: &serde_json::Error) {
        eprintln!("pamu mcp --http-proxy: ignoring invalid JSON frame: {err}");
    }
}

/// Pumps NDJSON JSON-RPC lines from `reader` over Streamable HTTP POSTs to `target_url` and
/// streams JSON/SSE response frames incrementally onto `writer`, preserving `Mcp-Session-Id`.
pub async fn run_http_ndjson_bridge<R, W>(
    reader: R,
    writer: W,
    target_url: String,
    bearer_token: Option<String>,
) -> io::Result<()>
where
    R: AsyncRead + Unpin,
    W: AsyncWrite + Unpin,
{
    let validated_url = validate_loopback_proxy_url(&target_url)
        .map_err(|msg| io::Error::new(io::ErrorKind::InvalidInput, msg))?;
    let transport = Arc::new(LoopbackProxyPumpTransport {
        client: pamu_platform::http::shared_loopback_same_origin_redirect_http_client(),
        target_url: validated_url,
        bearer_token,
    });
    run_streamable_http_ndjson_pump(reader, writer, transport).await
}
