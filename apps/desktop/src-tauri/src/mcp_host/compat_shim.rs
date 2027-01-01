//! On-demand windowless `pamu mcp-compat-shim` stdio wrapper activated strictly for direct-pass-through
//! Google Antigravity external MCP servers whose probe detected incompatible tool schemas
//! (missing array `items` or Go RE2-incompatible `pattern` regexes).
//!
//! Normalizes `tools/list` responses in flight using Pamu's shared `normalize_tools_list_jsonrpc_value`
//! without altering non-`tools/list` traffic. Diagnostics write strictly to stderr.

use std::{collections::HashSet, io, process::Stdio};

use futures_util::StreamExt;
use http::StatusCode;
use pamu_agent_runtime::{
    extensions::{PAMU_MCP_SHIM_HEADERS_ENV, is_same_origin},
    mcp::normalize_tools_list_jsonrpc_value,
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
        BRIDGE_UPSTREAM_HEADER_TIMEOUT, BoundedSseEventParser, MAX_BRIDGE_LINE_BYTES,
        format_scrubbed_http_error, read_bounded_http_text, read_bounded_ndjson_line,
        write_ndjson_line,
    },
};

/// Maximum tracked in-flight `tools/list` JSON-RPC request IDs.
pub(super) const MAX_TRACKED_TOOLS_LIST_IDS: usize = 1024;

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
    let mut pending_tools_list_ids: HashSet<String> = HashSet::new();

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
                if let Ok(parsed) = serde_json::from_str::<Value>(trimmed)
                    && let Some(id_key) = extract_tools_list_request_id(&parsed)
                {
                    if pending_tools_list_ids.len() >= MAX_TRACKED_TOOLS_LIST_IDS {
                        pending_tools_list_ids.clear();
                    }
                    pending_tools_list_ids.insert(id_key);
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
                let normalized = normalize_ndjson_response_line(trimmed, &mut pending_tools_list_ids);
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
        let is_tools_list = extract_tools_list_request_id(&parsed).is_some();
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
            is_tools_list,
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

/// Executes one POST with manual same-origin 307/308-only redirects and a 30 s header timeout.
async fn send_shim_http_post(
    client: &reqwest::Client,
    initial_url: &reqwest::Url,
    headers: &[(String, String)],
    session_id: Option<&str>,
    body: &str,
) -> Result<reqwest::Response, String> {
    let mut current_url = initial_url.clone();
    for hop in 0..=MAX_SHIM_SAME_ORIGIN_REDIRECTS {
        let mut req = client
            .post(current_url.clone())
            .header("Content-Type", "application/json")
            .header("Accept", "application/json, text/event-stream")
            .body(body.to_string());
        for (name, value) in headers {
            req = req.header(name.as_str(), value.as_str());
        }
        if let Some(sid) = session_id {
            req = req.header("Mcp-Session-Id", sid);
        }
        let resp = tokio::time::timeout(BRIDGE_UPSTREAM_HEADER_TIMEOUT, req.send())
            .await
            .map_err(|_| "Timed out waiting for upstream MCP HTTP headers".to_string())?
            .map_err(|err| err.to_string())?;
        if resp.status().is_redirection() {
            if hop == MAX_SHIM_SAME_ORIGIN_REDIRECTS {
                return Err("Too many same-origin redirects".into());
            }
            if !matches!(
                resp.status(),
                StatusCode::TEMPORARY_REDIRECT | StatusCode::PERMANENT_REDIRECT
            ) {
                return Err(format!(
                    "Blocked HTTP {} redirect on JSON-RPC POST",
                    resp.status().as_u16()
                ));
            }
            let loc = resp
                .headers()
                .get(reqwest::header::LOCATION)
                .and_then(|v| v.to_str().ok())
                .ok_or_else(|| "Redirect missing Location header".to_string())?;
            let next = current_url.join(loc).map_err(|err| err.to_string())?;
            if !is_same_origin(initial_url.as_str(), next.as_str()) {
                return Err("Cross-origin redirect blocked".into());
            }
            current_url = next;
            continue;
        }
        return Ok(resp);
    }
    Err("Redirect limit exceeded".into())
}

/// Posts one JSON-RPC payload and streams SSE `data:` frames incrementally onto `writer`.
async fn stream_shim_http_post<W: AsyncWrite + Unpin>(
    client: &reqwest::Client,
    initial_url: &reqwest::Url,
    headers: &[(String, String)],
    session_id: Option<&str>,
    body: &str,
    normalize_tools_list: bool,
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
                let out = if normalize_tools_list {
                    normalize_json_string_for_antigravity(&ev.data)
                } else {
                    ev.data
                };
                write_ndjson_line(writer, &out)
                    .await
                    .map_err(|err| err.to_string())?;
            }
        }
        if let Some(ev) = parser.finish().map_err(str::to_string)? {
            let out = if normalize_tools_list {
                normalize_json_string_for_antigravity(&ev.data)
            } else {
                ev.data
            };
            write_ndjson_line(writer, &out)
                .await
                .map_err(|err| err.to_string())?;
        }
        return Ok(next_sid);
    }
    let text = read_bounded_http_text(resp, MAX_BRIDGE_LINE_BYTES).await?;
    let trimmed = text.trim();
    if !trimmed.is_empty() {
        let out = if normalize_tools_list {
            normalize_json_string_for_antigravity(trimmed)
        } else {
            trimmed.to_string()
        };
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

/// Normalizes an NDJSON response line when its ID matches a tracked `tools/list` request or it
/// carries a `result.tools` payload.
pub(super) fn normalize_ndjson_response_line(
    line: &str,
    pending_ids: &mut HashSet<String>,
) -> String {
    let Ok(mut parsed) = serde_json::from_str::<Value>(line) else {
        return line.to_string();
    };
    let matched_id = parsed
        .as_object()
        .and_then(|map| map.get("id"))
        .and_then(canonical_id_key)
        .is_some_and(|key| pending_ids.remove(&key));
    let has_tools_result = parsed
        .as_object()
        .and_then(|map| map.get("result"))
        .and_then(Value::as_object)
        .and_then(|res| res.get("tools"))
        .is_some_and(Value::is_array);
    if (matched_id || has_tools_result)
        && normalize_tools_list_jsonrpc_value(&mut parsed)
        && let Ok(encoded) = serde_json::to_string(&parsed)
    {
        return encoded;
    }
    line.to_string()
}

/// Normalizes a JSON string when it parses as a `tools/list` JSON-RPC response.
fn normalize_json_string_for_antigravity(raw: &str) -> String {
    if let Ok(mut parsed) = serde_json::from_str::<Value>(raw)
        && normalize_tools_list_jsonrpc_value(&mut parsed)
        && let Ok(encoded) = serde_json::to_string(&parsed)
    {
        return encoded;
    }
    raw.to_string()
}

/// Extracts a canonical ID string if `value` is a JSON-RPC `tools/list` request.
pub(super) fn extract_tools_list_request_id(value: &Value) -> Option<String> {
    let obj = value.as_object()?;
    if obj.get("method").and_then(Value::as_str) != Some("tools/list") {
        return None;
    }
    obj.get("id").and_then(canonical_id_key)
}

/// Canonicalizes a JSON-RPC request/response `id` into a lookup key.
fn canonical_id_key(id: &Value) -> Option<String> {
    if id.is_null() {
        return None;
    }
    serde_json::to_string(id).ok()
}

/// Loads optional HTTP headers passed into `pamu mcp-compat-shim` via `PAMU_MCP_SHIM_HEADERS_JSON`.
fn load_shim_headers_from_env() -> Vec<(String, String)> {
    std::env::var(PAMU_MCP_SHIM_HEADERS_ENV)
        .ok()
        .and_then(|raw| serde_json::from_str::<Vec<(String, String)>>(&raw).ok())
        .unwrap_or_default()
}
