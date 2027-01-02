//! On-demand windowless `pamu mcp-compat-shim` stdio wrapper activated strictly for direct-pass-through
//! Google Antigravity external MCP servers whose probe detected incompatible tool schemas
//! (missing array `items` or Go RE2-incompatible `pattern` regexes).
//!
//! Normalizes `tools/list` responses in flight using Pamu's shared `normalize_tools_list_jsonrpc_value`
//! without altering non-`tools/list` traffic. Diagnostics write strictly to stderr.

use std::{io, process::Stdio};

use futures_util::StreamExt;
use pamu_agent_runtime::{
    extensions::PAMU_MCP_SHIM_HEADERS_ENV, mcp::normalize_tools_list_jsonrpc_value,
};
use pamu_platform::{
    http::{is_loopback_url, shared_loopback_http_client, shared_no_redirect_http_client},
    process::ManagedChild,
};
use serde_json::{Value, json};
use tokio::io::{AsyncRead, AsyncWrite, BufReader};

use crate::mcp_host::{
    bridge::JSONRPC_DISCONNECTED_CODE,
    compat_shim_sse::run_sse_compat_shim,
    framing::{
        BRIDGE_UPSTREAM_POST_HEADER_TIMEOUT, BoundedSseEventParser, MAX_BRIDGE_LINE_BYTES,
        SameOriginRequestError, format_scrubbed_http_error, read_bounded_http_text,
        read_bounded_ndjson_line, send_same_origin_request, write_ndjson_line,
    },
};

/// Maximum manual same-origin redirects allowed in `--http` / `--sse` compat shim modes.
pub(super) const MAX_SHIM_SAME_ORIGIN_REDIRECTS: usize = 3;

/// Parsed CLI invocation for `pamu mcp-compat-shim`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum CompatShimMode {
    Stdio { command: String, args: Vec<String> },
    Http { url: String },
    Sse { url: String },
}

/// Parses argv following `pamu mcp-compat-shim`.
pub fn parse_compat_shim_args(args: &[String]) -> Result<CompatShimMode, String> {
    match args.first().map(String::as_str) {
        Some("--stdio") => {
            let tail = match args.get(1).map(String::as_str) {
                Some("--") => &args[2..],
                _ => &args[1..],
            };
            let Some((cmd, rest)) = tail.split_first() else {
                return Err("--stdio requires a command after '--'".into());
            };
            Ok(CompatShimMode::Stdio {
                command: cmd.clone(),
                args: rest.to_vec(),
            })
        }
        Some("--http") => {
            let Some(url) = args.get(1).map(String::as_str) else {
                return Err("--http requires a URL argument".into());
            };
            Ok(CompatShimMode::Http {
                url: url.to_string(),
            })
        }
        Some("--sse") => {
            let Some(url) = args.get(1).map(String::as_str) else {
                return Err("--sse requires a URL argument".into());
            };
            Ok(CompatShimMode::Sse {
                url: url.to_string(),
            })
        }
        _ => Err("Expected --stdio -- <cmd> [args...], --http <url>, or --sse <url>".into()),
    }
}

/// Windowless entrypoint invoked by `pamu mcp-compat-shim` before Tauri GUI initialization.
pub fn run_compat_shim_subcommand(args: &[String]) -> i32 {
    let mode = match parse_compat_shim_args(args) {
        Ok(mode) => mode,
        Err(err) => {
            eprintln!("pamu mcp-compat-shim: {err}");
            return 1;
        }
    };
    let runtime = match tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
    {
        Ok(rt) => rt,
        Err(err) => {
            eprintln!("pamu mcp-compat-shim: failed to initialize async runtime: {err}");
            return 1;
        }
    };
    runtime.block_on(async move {
        let (reader, writer) = rmcp::transport::io::stdio_pipes();
        let headers = load_shim_headers_from_env();
        let outcome = match mode {
            CompatShimMode::Stdio { command, args } => {
                run_stdio_process_compat_shim(reader, writer, &command, &args).await
            }
            CompatShimMode::Http { url } => {
                run_http_compat_shim(reader, writer, &url, &headers).await
            }
            CompatShimMode::Sse { url } => {
                run_sse_compat_shim(reader, writer, &url, &headers).await
            }
        };
        match outcome {
            Ok(()) => 0,
            Err(err) => {
                eprintln!("pamu mcp-compat-shim: terminated with error: {err}");
                1
            }
        }
    })
}

/// Spawns a child stdio MCP server via `ManagedChild` and normalizes its `tools/list` responses.
async fn run_stdio_process_compat_shim<R, W>(
    client_in: R,
    client_out: W,
    command: &str,
    args: &[String],
) -> io::Result<()>
where
    R: AsyncRead + Unpin,
    W: AsyncWrite + Unpin,
{
    let resolved = pamu_platform::process::resolve_command_for_spawn(command, None)
        .ok_or_else(|| io::Error::new(io::ErrorKind::NotFound, format!("Not found: {command}")))?;
    let mut cmd = pamu_platform::process::cli_command(&resolved)
        .map_err(|err| io::Error::other(format!("Failed preparing shim child: {err}")))?;
    cmd.args(args)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit());
    let mut child = ManagedChild::spawn(cmd)
        .map_err(|err| io::Error::other(format!("Failed spawning shim child: {err}")))?;
    let child_stdin = child
        .take_stdin()
        .ok_or_else(|| io::Error::other("Missing child stdin pipe"))?;
    let child_stdout = child
        .take_stdout()
        .ok_or_else(|| io::Error::other("Missing child stdout pipe"))?;
    let result =
        run_stdio_stream_compat_shim(client_in, client_out, child_stdin, child_stdout).await;
    let _ = child.kill_tree().await;
    result
}

/// Pumps NDJSON between `(client_in, client_out)` and `(upstream_in, upstream_out)`, normalizing
/// every `tools/list` JSON-RPC response for Google Antigravity compatibility.
pub async fn run_stdio_stream_compat_shim<CI, CO, UI, UO>(
    client_in: CI,
    mut client_out: CO,
    mut upstream_in: UI,
    upstream_out: UO,
) -> io::Result<()>
where
    CI: AsyncRead + Unpin,
    CO: AsyncWrite + Unpin,
    UI: AsyncWrite + Unpin,
    UO: AsyncRead + Unpin,
{
    let mut client_reader = BufReader::new(client_in);
    let mut upstream_reader = BufReader::new(upstream_out);
    let mut client_scratch = Vec::new();
    let mut upstream_scratch = Vec::new();

    loop {
        tokio::select! {
            inbound = read_bounded_ndjson_line(&mut client_reader, &mut client_scratch, MAX_BRIDGE_LINE_BYTES) => {
                let Some(line) = inbound? else {
                    break;
                };
                let trimmed = line.trim();
                if trimmed.is_empty() {
                    continue;
                }
                write_ndjson_line(&mut upstream_in, trimmed).await?;
            }
            outbound = read_bounded_ndjson_line(&mut upstream_reader, &mut upstream_scratch, MAX_BRIDGE_LINE_BYTES) => {
                let Some(line) = outbound? else {
                    break;
                };
                let trimmed = line.trim();
                if trimmed.is_empty() {
                    continue;
                }
                let normalized = normalize_json_string_for_antigravity(trimmed);
                write_ndjson_line(&mut client_out, &normalized).await?;
            }
        }
    }
    Ok(())
}

/// Pumps NDJSON stdin/stdout over direct HTTP POSTs while enforcing same-origin redirects and
/// normalizing `tools/list` JSON / SSE responses for Google Antigravity compatibility.
pub async fn run_http_compat_shim<R, W>(
    reader: R,
    mut writer: W,
    target_url: &str,
    headers: &[(String, String)],
) -> io::Result<()>
where
    R: AsyncRead + Unpin,
    W: AsyncWrite + Unpin,
{
    let initial_url = reqwest::Url::parse(target_url.trim())
        .map_err(|err| io::Error::new(io::ErrorKind::InvalidInput, err.to_string()))?;
    let client = if is_loopback_url(&initial_url) {
        shared_loopback_http_client()
    } else {
        shared_no_redirect_http_client()
    };
    let mut buf_reader = BufReader::new(reader);
    let mut scratch = Vec::new();
    let mut session_id: Option<String> = None;

    while let Some(raw_line) =
        read_bounded_ndjson_line(&mut buf_reader, &mut scratch, MAX_BRIDGE_LINE_BYTES).await?
    {
        let trimmed = raw_line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let parsed: Value = match serde_json::from_str(trimmed) {
            Ok(val) => val,
            Err(_) => continue,
        };
        let request_id = parsed
            .as_object()
            .and_then(|map| map.get("id"))
            .filter(|id| !id.is_null())
            .cloned();

        match stream_shim_http_post(
            &client,
            &initial_url,
            headers,
            session_id.as_deref(),
            trimmed,
            &mut writer,
        )
        .await
        {
            Ok(next_sid) => {
                if let Some(sid) = next_sid {
                    session_id = Some(sid);
                }
            }
            Err(err) => {
                if let Some(id) = request_id {
                    let frame = json!({
                        "jsonrpc": "2.0",
                        "id": id,
                        "error": {
                            "code": JSONRPC_DISCONNECTED_CODE,
                            "message": format!("Pamu MCP compat shim error: {err}")
                        }
                    });
                    if let Ok(encoded) = serde_json::to_string(&frame) {
                        write_ndjson_line(&mut writer, &encoded).await?;
                    }
                }
            }
        }
    }
    Ok(())
}

/// Executes one POST with manual same-origin 307/308-only redirects and a 180 s header timeout.
async fn send_shim_http_post(
    client: &reqwest::Client,
    initial_url: &reqwest::Url,
    headers: &[(String, String)],
    session_id: Option<&str>,
    body: &str,
) -> Result<reqwest::Response, String> {
    let (_, resp) = send_same_origin_request(
        client,
        reqwest::Method::POST,
        initial_url,
        MAX_SHIM_SAME_ORIGIN_REDIRECTS,
        BRIDGE_UPSTREAM_POST_HEADER_TIMEOUT,
        |mut req| {
            req = req
                .header("Content-Type", "application/json")
                .header("Accept", "application/json, text/event-stream")
                .body(body.to_string());
            for (name, value) in headers {
                req = req.header(name.as_str(), value.as_str());
            }
            if let Some(sid) = session_id {
                req = req.header("Mcp-Session-Id", sid);
            }
            req
        },
    )
    .await
    .map_err(|err| match err {
        SameOriginRequestError::RedirectBlocked(msg) | SameOriginRequestError::Transport(msg) => {
            msg
        }
    })?;
    Ok(resp)
}

/// Posts one JSON-RPC payload and streams SSE `data:` frames incrementally onto `writer`.
async fn stream_shim_http_post<W: AsyncWrite + Unpin>(
    client: &reqwest::Client,
    initial_url: &reqwest::Url,
    headers: &[(String, String)],
    session_id: Option<&str>,
    body: &str,
    writer: &mut W,
) -> Result<Option<String>, String> {
    let resp = send_shim_http_post(client, initial_url, headers, session_id, body).await?;
    let status = resp.status();
    let next_sid = resp
        .headers()
        .get("mcp-session-id")
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|v| !v.is_empty())
        .map(str::to_string);
    let content_type = resp
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_ascii_lowercase();
    if !status.is_success() {
        let err_text = read_bounded_http_text(resp, MAX_BRIDGE_LINE_BYTES)
            .await
            .unwrap_or_default();
        return Err(format_scrubbed_http_error(status, &err_text));
    }
    if content_type.contains("text/event-stream") {
        let mut parser = BoundedSseEventParser::new(MAX_BRIDGE_LINE_BYTES);
        let mut stream = resp.bytes_stream();
        while let Some(chunk) = stream.next().await {
            let bytes = chunk.map_err(|err| err.to_string())?;
            let events = parser.push_chunk(&bytes).map_err(str::to_string)?;
            for ev in events {
                let out = normalize_json_string_for_antigravity(&ev.data);
                write_ndjson_line(writer, &out)
                    .await
                    .map_err(|err| err.to_string())?;
            }
        }
        if let Some(ev) = parser.finish().map_err(str::to_string)? {
            let out = normalize_json_string_for_antigravity(&ev.data);
            write_ndjson_line(writer, &out)
                .await
                .map_err(|err| err.to_string())?;
        }
        return Ok(next_sid);
    }
    let text = read_bounded_http_text(resp, MAX_BRIDGE_LINE_BYTES).await?;
    let trimmed = text.trim();
    if !trimmed.is_empty() {
        let out = normalize_json_string_for_antigravity(trimmed);
        write_ndjson_line(writer, &out)
            .await
            .map_err(|err| err.to_string())?;
    }
    Ok(next_sid)
}

/// Posts one JSON-RPC payload with bounded reading for legacy SSE inline POST responses.
pub(super) async fn post_shim_http_frame(
    client: &reqwest::Client,
    initial_url: &reqwest::Url,
    headers: &[(String, String)],
    session_id: Option<&str>,
    body: &str,
) -> Result<(Option<String>, Vec<String>), String> {
    let resp = send_shim_http_post(client, initial_url, headers, session_id, body).await?;
    let status = resp.status();
    let next_sid = resp
        .headers()
        .get("mcp-session-id")
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|v| !v.is_empty())
        .map(str::to_string);
    let content_type = resp
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_ascii_lowercase();
    let text = read_bounded_http_text(resp, MAX_BRIDGE_LINE_BYTES).await?;
    if !status.is_success() {
        return Err(format_scrubbed_http_error(status, &text));
    }
    if text.trim().is_empty() {
        return Ok((next_sid, Vec::new()));
    }
    if content_type.contains("text/event-stream") {
        let mut parser = BoundedSseEventParser::new(MAX_BRIDGE_LINE_BYTES);
        let mut events = parser.push_chunk(text.as_bytes()).map_err(str::to_string)?;
        if let Some(tail) = parser.finish().map_err(str::to_string)? {
            events.push(tail);
        }
        return Ok((next_sid, events.into_iter().map(|ev| ev.data).collect()));
    }
    Ok((next_sid, vec![text.trim().to_string()]))
}

/// Normalizes a JSON string (single response or JSON-RPC batch array) when it contains a
/// `tools/list` response whose schemas require Google Antigravity normalization.
pub(super) fn normalize_json_string_for_antigravity(raw: &str) -> String {
    if !raw.contains("\"tools\"") {
        return raw.to_string();
    }
    if let Ok(mut parsed) = serde_json::from_str::<Value>(raw)
        && normalize_tools_list_jsonrpc_value(&mut parsed)
        && let Ok(encoded) = serde_json::to_string(&parsed)
    {
        return encoded;
    }
    raw.to_string()
}

/// Loads optional HTTP headers passed into `pamu mcp-compat-shim` via `PAMU_MCP_SHIM_HEADERS_JSON`.
fn load_shim_headers_from_env() -> Vec<(String, String)> {
    let Ok(raw) = std::env::var(PAMU_MCP_SHIM_HEADERS_ENV) else {
        return Vec::new();
    };
    match serde_json::from_str::<Vec<(String, String)>>(&raw) {
        Ok(headers) => headers,
        Err(err) => {
            eprintln!("pamu mcp-compat-shim: invalid {PAMU_MCP_SHIM_HEADERS_ENV}: {err}");
            Vec::new()
        }
    }
}
