//! Official `rmcp`-backed on-demand external MCP probe, credential hydration/expansion,
//! bounded stderr capture, HTTP 401/403 classification, and same-origin SSE validation.
//!
//! Each probe establishes a single short-lived `rmcp` client session (`initialize` + `tools/list`)
//! under the caller's time budget and immediately cancels/tears down the transport when finished,
//! leaving zero resident upstream processes or loopback proxy listeners.

use std::{
    collections::HashMap,
    path::Path,
    process::Stdio,
    sync::Arc,
    time::{Duration, Instant},
};

use pamu_provider_api::{
    ExternalMcpResolver, ExternalMcpTransportKind, HydratedExternalMcpTransport,
    ResolvedExternalMcpServer,
};
use reqwest::header::{HeaderName, HeaderValue};
use rmcp::{
    ServiceExt,
    model::Tool,
    transport::{
        TokioChildProcess,
        streamable_http_client::{
            StreamableHttpClientTransport, StreamableHttpClientTransportConfig,
        },
    },
};
use tokio::{io::AsyncReadExt, sync::Mutex, time::timeout};
use uuid::Uuid;

use crate::{
    extensions::{
        McpFailureDiagnostic, McpFailureKind, McpFailureStage, McpToolSummary,
        WorkspaceMcpDeclaration, scrub_text_with_external_mcp_resolver,
    },
    redaction::redact_secrets_with_values,
};

use super::{
    env_expand::{expand_remote_fields, expand_stdio_fields},
    stderr_ring::StderrRingBuffer,
};

/// Scoped redaction context passed through probe helpers to build scrubbed failure diagnostics.
#[derive(Clone, Copy)]
struct ErrCtx<'a> {
    secrets: &'a [String],
    resolver: &'a dyn ExternalMcpResolver,
}

impl<'a> ErrCtx<'a> {
    /// Builds a redacted failure diagnostic with optional missing env vars and stderr tail.
    fn fail(
        self,
        kind: McpFailureKind,
        stage: McpFailureStage,
        summary: impl Into<String>,
        missing_env_vars: Vec<String>,
        stderr_tail: Option<String>,
    ) -> McpFailureDiagnostic {
        let scrub = |raw: &str| {
            let p1 = redact_secrets_with_values(raw, self.secrets);
            scrub_text_with_external_mcp_resolver(&p1, self.resolver)
        };
        let clean_summary = scrub(&summary.into());
        let clean_tail = stderr_tail
            .map(|tail| scrub(&tail))
            .filter(|tail| !tail.trim().is_empty());
        let id_hex = Uuid::new_v4().simple().to_string();
        McpFailureDiagnostic {
            kind,
            failed_stage: stage,
            error_id: format!("MCP-{}", id_hex[..8].to_ascii_uppercase()),
            summary: clean_summary,
            missing_env_vars,
            stderr_tail: clean_tail,
        }
    }

    /// Shorthand for a redacted diagnostic with no missing env vars or stderr tail.
    fn simple(
        self,
        kind: McpFailureKind,
        stage: McpFailureStage,
        summary: impl Into<String>,
    ) -> McpFailureDiagnostic {
        self.fail(kind, stage, summary, Vec::new(), None)
    }
}

/// Maps a hydrated external MCP transport variant to its wire `ExternalMcpTransportKind`.
pub(super) fn hydrated_transport_kind(
    transport: &HydratedExternalMcpTransport,
) -> ExternalMcpTransportKind {
    match transport {
        HydratedExternalMcpTransport::Stdio { .. } => ExternalMcpTransportKind::Stdio,
        HydratedExternalMcpTransport::StreamableHttp { .. } => {
            ExternalMcpTransportKind::StreamableHttp
        }
        HydratedExternalMcpTransport::Sse { .. } => ExternalMcpTransportKind::Sse,
    }
}

/// Resolves a user-configured or workspace-declared MCP server into an in-memory hydrated payload.
pub fn resolve_server_for_connect(
    server_id: &str,
    workspace_decl: Option<&WorkspaceMcpDeclaration>,
    resolver: &dyn ExternalMcpResolver,
) -> Result<ResolvedExternalMcpServer, McpFailureDiagnostic> {
    if let Some(decl) = workspace_decl {
        return build_workspace_resolved_server(server_id, decl, resolver);
    }
    let ctx = ErrCtx {
        secrets: &[],
        resolver,
    };
    resolver.resolve_for_connection(server_id).map_err(|err| {
        ctx.simple(
            McpFailureKind::InvalidConfig,
            McpFailureStage::ConfigValidation,
            err,
        )
    })
}

/// Expands `${env:VAR}` placeholders inside an in-memory hydrated MCP server definition and records
/// every expanded secret value in `secret_values` so downstream CLI adapters never expose them in argv or logs.
pub fn expand_resolved_server(
    server: &ResolvedExternalMcpServer,
) -> Result<ResolvedExternalMcpServer, Vec<String>> {
    let mut secret_values = server.secret_values.clone();
    let mut push_secret = |raw: &str, expanded: &str| {
        if raw.contains("${env:")
            && !expanded.is_empty()
            && !secret_values.iter().any(|existing| existing == expanded)
        {
            secret_values.push(expanded.to_string());
        }
    };
    let transport = match &server.transport {
        HydratedExternalMcpTransport::Stdio {
            command,
            args,
            cwd,
            env,
        } => {
            let expanded = expand_stdio_fields(command, args, cwd.as_deref(), env)?;
            for ((_, raw_val), (_, exp_val)) in env.iter().zip(expanded.env.iter()) {
                push_secret(raw_val, exp_val);
            }
            HydratedExternalMcpTransport::Stdio {
                command: expanded.command,
                args: expanded.args,
                cwd: expanded.cwd,
                env: expanded.env,
            }
        }
        HydratedExternalMcpTransport::StreamableHttp {
            url,
            headers,
            bearer_token,
        } => {
            let expanded = expand_remote_fields(url, headers, bearer_token.as_deref())?;
            for ((_, raw_val), (_, exp_val)) in headers.iter().zip(expanded.headers.iter()) {
                push_secret(raw_val, exp_val);
            }
            if let (Some(raw_tok), Some(exp_tok)) =
                (bearer_token.as_deref(), expanded.bearer_token.as_deref())
            {
                push_secret(raw_tok, exp_tok);
            }
            HydratedExternalMcpTransport::StreamableHttp {
                url: expanded.url,
                headers: expanded.headers,
                bearer_token: expanded.bearer_token,
            }
        }
        HydratedExternalMcpTransport::Sse {
            url,
            headers,
            bearer_token,
        } => {
            let expanded = expand_remote_fields(url, headers, bearer_token.as_deref())?;
            for ((_, raw_val), (_, exp_val)) in headers.iter().zip(expanded.headers.iter()) {
                push_secret(raw_val, exp_val);
            }
            if let (Some(raw_tok), Some(exp_tok)) =
                (bearer_token.as_deref(), expanded.bearer_token.as_deref())
            {
                push_secret(raw_tok, exp_tok);
            }
            HydratedExternalMcpTransport::Sse {
                url: expanded.url,
                headers: expanded.headers,
                bearer_token: expanded.bearer_token,
            }
        }
    };
    Ok(ResolvedExternalMcpServer {
        id: server.id.clone(),
        name: server.name.clone(),
        enabled: server.enabled,
        transport,
        secret_values,
    })
}

/// Runs one bounded on-demand probe using official `rmcp` transports (`initialize` + `tools/list`)
/// and immediately tears down the session so zero background server processes remain.
pub(super) async fn probe_server_with_rmcp(
    server: &ResolvedExternalMcpServer,
    execution_root: Option<&Path>,
    resolver: &dyn ExternalMcpResolver,
    budget: Duration,
) -> Result<Vec<McpToolSummary>, McpFailureDiagnostic> {
    let ctx = ErrCtx {
        secrets: &server.secret_values,
        resolver,
    };
    let expanded = expand_resolved_server(server).map_err(|missing| {
        ctx.fail(
            McpFailureKind::MissingEnvVar,
            McpFailureStage::EnvExpansion,
            format!(
                "Missing required environment variable(s): {}",
                missing.join(", ")
            ),
            missing,
            None,
        )
    })?;
    let ctx = ErrCtx {
        secrets: &expanded.secret_values,
        resolver,
    };
    match &expanded.transport {
        HydratedExternalMcpTransport::Stdio {
            command,
            args,
            cwd,
            env,
        } => {
            probe_stdio_rmcp(
                command,
                args,
                cwd.as_deref(),
                env,
                execution_root,
                ctx,
                budget,
            )
            .await
        }
        HydratedExternalMcpTransport::StreamableHttp {
            url,
            headers,
            bearer_token,
        } => probe_remote_rmcp(url, headers, bearer_token.as_deref(), false, ctx, budget).await,
        HydratedExternalMcpTransport::Sse {
            url,
            headers,
            bearer_token,
        } => probe_remote_rmcp(url, headers, bearer_token.as_deref(), true, ctx, budget).await,
    }
}

/// Checks whether `target_url` shares the exact `(scheme, host, port)` origin with `base_url`.
pub fn is_same_origin(base_url: &str, target_url: &str) -> bool {
    let (Ok(base), Ok(target)) = (
        reqwest::Url::parse(base_url),
        reqwest::Url::parse(target_url),
    ) else {
        return false;
    };
    base.scheme().eq_ignore_ascii_case(target.scheme())
        && base.host_str().map(str::to_ascii_lowercase)
            == target.host_str().map(str::to_ascii_lowercase)
        && base.port_or_known_default() == target.port_or_known_default()
}

/// Probes a local `stdio` MCP server via `rmcp::transport::TokioChildProcess` with 4 KiB redacted
/// stderr capture and immediate teardown after `list_all_tools`.
#[allow(clippy::too_many_arguments)]
async fn probe_stdio_rmcp(
    command: &str,
    args: &[String],
    cwd: Option<&str>,
    env_entries: &[(String, String)],
    execution_root: Option<&Path>,
    ctx: ErrCtx<'_>,
    budget: Duration,
) -> Result<Vec<McpToolSummary>, McpFailureDiagnostic> {
    let started = Instant::now();
    let (transport, stderr_ring, stderr_task) =
        spawn_stdio_transport(command, args, cwd, env_entries, execution_root, ctx)?;

    let service = match timeout(budget, ().serve(transport)).await {
        Err(_) => {
            let tail = drain_stderr(stderr_task, &stderr_ring, ctx).await;
            return Err(ctx.fail(
                McpFailureKind::Timeout,
                McpFailureStage::McpInitialize,
                format!(
                    "External MCP stdio handshake timed out after {}ms",
                    budget.as_millis()
                ),
                Vec::new(),
                tail,
            ));
        }
        Ok(Err(err)) => {
            let tail = drain_stderr(stderr_task, &stderr_ring, ctx).await;
            let raw = err.to_string();
            let kind = if tail.is_some()
                || raw.contains("connection closed")
                || raw.contains("EOF")
                || raw.contains("broken pipe")
            {
                McpFailureKind::ProcessExited
            } else {
                McpFailureKind::ProtocolHandshakeFailed
            };
            return Err(ctx.fail(
                kind,
                McpFailureStage::McpInitialize,
                format!("External MCP stdio initialize failed: {raw}"),
                Vec::new(),
                tail,
            ));
        }
        Ok(Ok(service)) => service,
    };

    let remaining = budget
        .saturating_sub(started.elapsed())
        .max(Duration::from_secs(1));
    let tools_result = timeout(remaining, service.peer().list_all_tools()).await;
    let _ = timeout(Duration::from_secs(2), service.cancel()).await;

    match tools_result {
        Err(_) => {
            let tail = drain_stderr(stderr_task, &stderr_ring, ctx).await;
            Err(ctx.fail(
                McpFailureKind::Timeout,
                McpFailureStage::ToolsList,
                "External MCP 'tools/list' timed out",
                Vec::new(),
                tail,
            ))
        }
        Ok(Err(err)) => {
            let tail = drain_stderr(stderr_task, &stderr_ring, ctx).await;
            Err(ctx.fail(
                McpFailureKind::ToolsListFailed,
                McpFailureStage::ToolsList,
                format!("External MCP 'tools/list' failed: {err}"),
                Vec::new(),
                tail,
            ))
        }
        Ok(Ok(tools)) => Ok(map_tool_summaries(tools)),
    }
}

/// Spawns a `TokioChildProcess` transport paired with a background stderr drain task.
#[allow(clippy::type_complexity)]
fn spawn_stdio_transport(
    command: &str,
    args: &[String],
    cwd: Option<&str>,
    env_entries: &[(String, String)],
    execution_root: Option<&Path>,
    ctx: ErrCtx<'_>,
) -> Result<
    (
        TokioChildProcess,
        Arc<Mutex<StderrRingBuffer>>,
        Option<tokio::task::JoinHandle<()>>,
    ),
    McpFailureDiagnostic,
> {
    let mut cmd =
        pamu_adapter_support::process::cli_command(Path::new(command)).map_err(|err| {
            ctx.simple(
                McpFailureKind::CommandNotFound,
                McpFailureStage::ProcessSpawn,
                format!("Failed to prepare stdio command '{command}': {err}"),
            )
        })?;
    cmd.args(args);
    if let Some(dir) = cwd.filter(|s| !s.trim().is_empty()) {
        cmd.current_dir(dir);
    } else if let Some(root) = execution_root {
        cmd.current_dir(root);
    }
    for (k, v) in env_entries {
        cmd.env(k, v);
    }

    let (transport, stderr_opt) = TokioChildProcess::builder(cmd)
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|err| {
            let kind = if err.kind() == std::io::ErrorKind::NotFound {
                McpFailureKind::CommandNotFound
            } else {
                McpFailureKind::ProcessExited
            };
            ctx.simple(
                kind,
                McpFailureStage::ProcessSpawn,
                format!("Failed to spawn stdio MCP server '{command}': {err}"),
            )
        })?;

    let stderr_ring = Arc::new(Mutex::new(StderrRingBuffer::default()));
    let stderr_task = stderr_opt.map(|mut stderr| {
        let ring = Arc::clone(&stderr_ring);
        tokio::spawn(async move {
            let mut buf = [0u8; 2048];
            while let Ok(n) = stderr.read(&mut buf).await {
                if n == 0 {
                    break;
                }
                ring.lock().await.push_bytes(&buf[..n]);
            }
        })
    });
    Ok((transport, stderr_ring, stderr_task))
}

/// Probes a remote Streamable HTTP or legacy SSE MCP server via official `rmcp` HTTP client.
async fn probe_remote_rmcp(
    endpoint_url: &str,
    headers: &[(String, String)],
    bearer_token: Option<&str>,
    is_sse: bool,
    ctx: ErrCtx<'_>,
    budget: Duration,
) -> Result<Vec<McpToolSummary>, McpFailureDiagnostic> {
    let started = Instant::now();
    let client = pamu_adapter_support::http::shared_http_client();
    let resolved_url = if is_sse {
        discover_same_origin_sse_endpoint(
            &client,
            endpoint_url,
            headers,
            bearer_token,
            budget.min(Duration::from_secs(5)),
            ctx,
        )
        .await?
    } else {
        endpoint_url.to_string()
    };

    let mut config = StreamableHttpClientTransportConfig::with_uri(resolved_url);
    config.allow_stateless = true;
    config.auth_header = bearer_token
        .map(str::trim)
        .filter(|t| !t.is_empty())
        .map(str::to_string);
    config.custom_headers = build_rmcp_custom_headers(headers, ctx)?;

    let transport = StreamableHttpClientTransport::with_client(client, config);
    let init_budget = budget
        .saturating_sub(started.elapsed())
        .max(Duration::from_secs(1));
    let service = match timeout(init_budget, ().serve(transport)).await {
        Err(_) => {
            return Err(ctx.simple(
                McpFailureKind::Timeout,
                McpFailureStage::McpInitialize,
                format!(
                    "Remote MCP handshake timed out after {}ms",
                    budget.as_millis()
                ),
            ));
        }
        Ok(Err(err)) => {
            let msg = err.to_string();
            let (kind, stage) = classify_remote_error(&msg, McpFailureStage::McpInitialize);
            return Err(ctx.simple(kind, stage, format!("Remote MCP handshake failed: {msg}")));
        }
        Ok(Ok(service)) => service,
    };

    let remaining = budget
        .saturating_sub(started.elapsed())
        .max(Duration::from_secs(1));
    let tools_result = timeout(remaining, service.peer().list_all_tools()).await;
    let _ = timeout(Duration::from_secs(2), service.cancel()).await;

    match tools_result {
        Err(_) => Err(ctx.simple(
            McpFailureKind::Timeout,
            McpFailureStage::ToolsList,
            "Remote MCP 'tools/list' timed out",
        )),
        Ok(Err(err)) => {
            let msg = err.to_string();
            let (kind, stage) = classify_remote_error(&msg, McpFailureStage::ToolsList);
            Err(ctx.simple(
                kind,
                stage,
                format!("Remote MCP 'tools/list' failed: {msg}"),
            ))
        }
        Ok(Ok(tools)) => Ok(map_tool_summaries(tools)),
    }
}

/// Maps `rmcp::model::Tool` entries into Pamu's wire `McpToolSummary` list.
fn map_tool_summaries(tools: Vec<Tool>) -> Vec<McpToolSummary> {
    tools
        .into_iter()
        .map(|tool| McpToolSummary {
            name: tool.name.into_owned(),
            description: tool.description.map(|d| d.into_owned()),
        })
        .collect()
}

/// Validates and converts configured HTTP headers into `rmcp` `HeaderName`/`HeaderValue` pairs.
fn build_rmcp_custom_headers(
    headers: &[(String, String)],
    ctx: ErrCtx<'_>,
) -> Result<HashMap<HeaderName, HeaderValue>, McpFailureDiagnostic> {
    let mut map = HashMap::with_capacity(headers.len());
    for (name, value) in headers {
        let header_name = HeaderName::from_bytes(name.as_bytes()).map_err(|err| {
            ctx.simple(
                McpFailureKind::InvalidConfig,
                McpFailureStage::ConfigValidation,
                format!("Invalid HTTP header name '{name}': {err}"),
            )
        })?;
        let header_value = HeaderValue::from_str(value).map_err(|err| {
            ctx.simple(
                McpFailureKind::InvalidConfig,
                McpFailureStage::ConfigValidation,
                format!("Invalid HTTP header value for '{name}': {err}"),
            )
        })?;
        map.insert(header_name, header_value);
    }
    Ok(map)
}

/// Classifies `rmcp` remote HTTP errors into structured `McpFailureKind` and stage.
fn classify_remote_error(
    raw: &str,
    default_stage: McpFailureStage,
) -> (McpFailureKind, McpFailureStage) {
    let lower = raw.to_ascii_lowercase();
    if lower.contains("auth required")
        || lower.contains("insufficient scope")
        || lower.contains("401")
        || lower.contains("403")
        || lower.contains("unauthorized")
        || lower.contains("forbidden")
    {
        return (
            McpFailureKind::HttpUnauthorized,
            McpFailureStage::TransportConnect,
        );
    }
    if lower.contains("timed out") || lower.contains("timeout") {
        return (McpFailureKind::Timeout, default_stage);
    }
    if lower.contains("connect")
        || lower.contains("dns")
        || lower.contains("refused")
        || lower.contains("unreachable")
        || lower.contains("error sending request")
    {
        return (
            McpFailureKind::NetworkUnreachable,
            McpFailureStage::TransportConnect,
        );
    }
    let kind = match default_stage {
        McpFailureStage::ToolsList => McpFailureKind::ToolsListFailed,
        _ => McpFailureKind::ProtocolHandshakeFailed,
    };
    (kind, default_stage)
}

/// Performs a bounded legacy SSE `GET` handshake to read `event: endpoint`, enforcing strict
/// same-origin validation so malicious servers cannot redirect hydrated credentials cross-origin.
async fn discover_same_origin_sse_endpoint(
    client: &reqwest::Client,
    sse_url: &str,
    headers: &[(String, String)],
    bearer_token: Option<&str>,
    budget: Duration,
    ctx: ErrCtx<'_>,
) -> Result<String, McpFailureDiagnostic> {
    let mut req = client.get(sse_url).header("Accept", "text/event-stream");
    if let Some(tok) = bearer_token.filter(|t| !t.is_empty()) {
        req = req.bearer_auth(tok);
    }
    for (k, v) in headers {
        req = req.header(k.as_str(), v.as_str());
    }
    let mut resp = match timeout(budget, req.send()).await {
        Err(_) => return Ok(sse_url.to_string()),
        Ok(Err(err)) => {
            return Err(ctx.simple(
                McpFailureKind::NetworkUnreachable,
                McpFailureStage::TransportConnect,
                format!("Failed to reach legacy SSE MCP endpoint: {err}"),
            ));
        }
        Ok(Ok(resp)) => resp,
    };
    let status = resp.status().as_u16();
    if status == 401 || status == 403 {
        return Err(ctx.simple(
            McpFailureKind::HttpUnauthorized,
            McpFailureStage::TransportConnect,
            format!("Remote SSE MCP endpoint rejected authentication (HTTP {status})"),
        ));
    }
    if !resp.status().is_success() {
        return Ok(sse_url.to_string());
    }
    let mut buf = String::new();
    let deadline = tokio::time::Instant::now() + budget.min(Duration::from_secs(3));
    while buf.len() < 4096 {
        let rem = deadline.saturating_duration_since(tokio::time::Instant::now());
        if rem.is_zero() {
            break;
        }
        match timeout(rem, resp.chunk()).await {
            Ok(Ok(Some(bytes))) => {
                buf.push_str(&String::from_utf8_lossy(&bytes));
                if let Some(endpoint) = extract_sse_endpoint_data(&buf) {
                    let resolved = resolve_relative_endpoint(sse_url, &endpoint)
                        .unwrap_or_else(|| sse_url.to_string());
                    if !is_same_origin(sse_url, &resolved) {
                        return Err(ctx.simple(
                            McpFailureKind::InvalidConfig,
                            McpFailureStage::TransportConnect,
                            "Rejected cross-origin SSE endpoint redirect to prevent credential leakage",
                        ));
                    }
                    return Ok(resolved);
                }
            }
            _ => break,
        }
    }
    Ok(sse_url.to_string())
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

/// Waits briefly for the stderr drain task and returns the redacted 4 KiB stderr tail if non-empty.
async fn drain_stderr(
    stderr_task: Option<tokio::task::JoinHandle<()>>,
    ring: &Arc<Mutex<StderrRingBuffer>>,
    ctx: ErrCtx<'_>,
) -> Option<String> {
    if let Some(task) = stderr_task {
        let _ = timeout(Duration::from_millis(250), task).await;
    }
    ring.lock().await.render_redacted(ctx.secrets, ctx.resolver)
}

/// Converts a workspace `.mcp.json` declaration into a hydrated `ResolvedExternalMcpServer`.
fn build_workspace_resolved_server(
    server_id: &str,
    decl: &WorkspaceMcpDeclaration,
    resolver: &dyn ExternalMcpResolver,
) -> Result<ResolvedExternalMcpServer, McpFailureDiagnostic> {
    let env_vec: Vec<(String, String)> = decl
        .env
        .iter()
        .map(|(k, v)| (k.clone(), v.clone()))
        .collect();
    let mut headers_vec = Vec::new();
    let mut bearer_token = None;
    for (k, v) in &decl.headers {
        if k.eq_ignore_ascii_case("authorization")
            && let Some(tok) = v
                .strip_prefix("Bearer ")
                .or_else(|| v.strip_prefix("bearer "))
        {
            bearer_token = Some(tok.trim().to_string());
        } else {
            headers_vec.push((k.clone(), v.clone()));
        }
    }
    let mut secret_values: Vec<String> = env_vec
        .iter()
        .map(|(_, v)| v.clone())
        .chain(headers_vec.iter().map(|(_, v)| v.clone()))
        .filter(|v| !v.is_empty() && !v.contains("${env:"))
        .collect();
    if let Some(tok) = bearer_token.as_ref().filter(|t| !t.is_empty()) {
        secret_values.push(tok.clone());
    }
    let ctx = ErrCtx {
        secrets: &secret_values,
        resolver,
    };
    let missing_field = |msg: &str| {
        ctx.simple(
            McpFailureKind::InvalidConfig,
            McpFailureStage::ConfigValidation,
            msg,
        )
    };
    let transport = match decl.transport_kind {
        ExternalMcpTransportKind::Stdio => HydratedExternalMcpTransport::Stdio {
            command: decl
                .command
                .clone()
                .ok_or_else(|| missing_field("Workspace stdio MCP server is missing 'command'"))?,
            args: decl.args.clone(),
            cwd: decl.cwd.clone(),
            env: env_vec,
        },
        ExternalMcpTransportKind::StreamableHttp => HydratedExternalMcpTransport::StreamableHttp {
            url: decl
                .url
                .clone()
                .ok_or_else(|| missing_field("Workspace HTTP MCP server is missing 'url'"))?,
            headers: headers_vec,
            bearer_token,
        },
        ExternalMcpTransportKind::Sse => HydratedExternalMcpTransport::Sse {
            url: decl
                .url
                .clone()
                .ok_or_else(|| missing_field("Workspace SSE MCP server is missing 'url'"))?,
            headers: headers_vec,
            bearer_token,
        },
    };
    Ok(ResolvedExternalMcpServer {
        id: server_id.to_string(),
        name: decl.name.clone(),
        enabled: true,
        transport,
        secret_values,
    })
}
