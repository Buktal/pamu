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

use pamu_platform::process::{ManagedChild, ManagedSpawnError};
use pamu_provider_api::{
    ExternalMcpResolveError, ExternalMcpResolver, ExternalMcpTransportKind,
    HydratedExternalMcpRemoteTransport, HydratedExternalMcpTransport, HydratedMcpEnvEntry,
    ResolvedExternalMcpServer,
};
use reqwest::header::{HeaderName, HeaderValue};
use rmcp::{
    ServiceExt,
    model::Tool,
    transport::streamable_http_client::{
        StreamableHttpClientTransport, StreamableHttpClientTransportConfig,
    },
};
use tokio::{
    io::AsyncReadExt,
    process::{ChildStdin, ChildStdout},
    sync::Mutex,
    time::timeout,
};
use uuid::Uuid;

use crate::{
    extensions::{
        McpFailureDiagnostic, McpFailureKind, McpFailureStage, McpToolSummary,
        WorkspaceMcpDeclaration, scrub_text_with_external_mcp_resolver,
    },
    redaction::{is_sensitive_key, redact_secrets_with_values},
};

pub use super::env_expand::{EnvExpandError, expand_resolved_server};
use super::stderr_ring::StderrRingBuffer;

/// Scoped redaction context passed through probe helpers to build scrubbed failure diagnostics.
#[derive(Clone, Copy)]
pub(super) struct ErrCtx<'a> {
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
    pub(super) fn simple(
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
        HydratedExternalMcpTransport::StreamableHttp(_) => ExternalMcpTransportKind::StreamableHttp,
        HydratedExternalMcpTransport::Sse(_) => ExternalMcpTransportKind::Sse,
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
    resolver
        .resolve_for_connection(server_id)
        .map_err(|err| match err {
            ExternalMcpResolveError::MissingCredentials { message, .. } => ctx.simple(
                McpFailureKind::MissingCredentials,
                McpFailureStage::ConfigValidation,
                message,
            ),
            ExternalMcpResolveError::InvalidConfig(msg) => ctx.simple(
                McpFailureKind::InvalidConfig,
                McpFailureStage::ConfigValidation,
                msg,
            ),
        })
}

/// Expands placeholders in `server`, returning a scrubbed `MissingEnvVar` or `InvalidConfig` diagnostic on failure.
pub fn expand_server_for_connect(
    server: &ResolvedExternalMcpServer,
    resolver: &dyn ExternalMcpResolver,
) -> Result<ResolvedExternalMcpServer, McpFailureDiagnostic> {
    let ctx = ErrCtx {
        secrets: &server.secret_values,
        resolver,
    };
    expand_resolved_server(server).map_err(|err| match err {
        EnvExpandError::MissingVars(missing) => ctx.fail(
            McpFailureKind::MissingEnvVar,
            McpFailureStage::EnvExpansion,
            format!(
                "Missing required environment variable(s): {}",
                missing.join(", ")
            ),
            missing,
            None,
        ),
        EnvExpandError::InvalidUrl(msg) => ctx.simple(
            McpFailureKind::InvalidConfig,
            McpFailureStage::ConfigValidation,
            msg,
        ),
    })
}

/// Probes an external MCP server via `rmcp` (`initialize` + `tools/list`) and tears down immediately.
pub(in crate::extensions) async fn probe_server_with_rmcp(
    server: &ResolvedExternalMcpServer,
    execution_root: Option<&Path>,
    resolver: &dyn ExternalMcpResolver,
    budget: Duration,
) -> Result<Vec<McpToolSummary>, McpFailureDiagnostic> {
    let expanded = expand_server_for_connect(server, resolver)?;
    let ctx = ErrCtx {
        secrets: &expanded.secret_values,
        resolver,
    };
    match &expanded.transport {
        HydratedExternalMcpTransport::Stdio { command, args, env } => {
            probe_stdio_rmcp(command, args, env, execution_root, ctx, budget).await
        }
        HydratedExternalMcpTransport::StreamableHttp(remote) => {
            probe_remote_rmcp(remote, false, ctx, budget).await
        }
        HydratedExternalMcpTransport::Sse(remote) => {
            probe_remote_rmcp(remote, true, ctx, budget).await
        }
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

/// Probes a local stdio MCP server via `ManagedChild` and tears down the process tree after `tools/list`.
async fn probe_stdio_rmcp(
    command: &str,
    args: &[String],
    env_entries: &[HydratedMcpEnvEntry],
    execution_root: Option<&Path>,
    ctx: ErrCtx<'_>,
    budget: Duration,
) -> Result<Vec<McpToolSummary>, McpFailureDiagnostic> {
    let started = Instant::now();
    let (mut child, transport, stderr_ring, stderr_task) =
        spawn_stdio_transport(command, args, env_entries, execution_root, ctx)?;

    let service = match timeout(budget, ().serve(transport)).await {
        Err(_) => {
            let _ = child.kill_tree().await;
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
            let _ = child.kill_tree().await;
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
    let _ = child.kill_tree().await;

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

/// Resolves a stdio MCP command against `execution_root` when it is a relative path containing separators.
pub(in crate::extensions) fn resolve_stdio_command_for_root(
    command: &str,
    custom_path: Option<&std::ffi::OsStr>,
    execution_root: Option<&Path>,
) -> Option<std::path::PathBuf> {
    let trimmed = command.trim();
    if let Some(root) = execution_root
        && (trimmed.contains('/') || trimmed.contains('\\'))
        && !Path::new(trimmed).is_absolute()
    {
        let joined = root.join(trimmed);
        return pamu_platform::process::resolve_command_for_spawn(
            &joined.to_string_lossy(),
            custom_path,
        );
    }
    pamu_platform::process::resolve_command_for_spawn(command, custom_path)
}

/// Spawns a `ManagedChild` stdio transport paired with a background stderr drain task.
#[expect(
    clippy::type_complexity,
    reason = "probe helper returns structured diagnostic tuple internally"
)]
fn spawn_stdio_transport(
    command: &str,
    args: &[String],
    env_entries: &[HydratedMcpEnvEntry],
    execution_root: Option<&Path>,
    ctx: ErrCtx<'_>,
) -> Result<
    (
        ManagedChild,
        (ChildStdout, ChildStdin),
        Arc<Mutex<StderrRingBuffer>>,
        Option<tokio_util::task::AbortOnDropHandle<()>>,
    ),
    McpFailureDiagnostic,
> {
    let custom_path = env_entries
        .iter()
        .rev()
        .find(|entry| entry.name.eq_ignore_ascii_case("PATH") && !entry.value.is_empty())
        .map(|entry| std::ffi::OsStr::new(entry.value.as_str()));
    let resolved = resolve_stdio_command_for_root(command, custom_path, execution_root)
        .ok_or_else(|| {
            ctx.simple(
                McpFailureKind::CommandNotFound,
                McpFailureStage::ProcessSpawn,
                format!("Stdio MCP server command not found: '{command}'"),
            )
        })?;
    let mut cmd = pamu_platform::process::cli_command(&resolved).map_err(|err| {
        ctx.simple(
            McpFailureKind::CommandNotFound,
            McpFailureStage::ProcessSpawn,
            format!("Failed to prepare stdio command '{command}': {err}"),
        )
    })?;
    cmd.args(args)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    if let Some(root) = execution_root {
        cmd.current_dir(root);
    }
    for entry in env_entries {
        cmd.env(&entry.name, &entry.value);
    }

    let mut child = ManagedChild::spawn_classified(cmd).map_err(|err| match err {
        ManagedSpawnError::Io(io_err) => {
            let kind = if io_err.kind() == std::io::ErrorKind::NotFound {
                McpFailureKind::CommandNotFound
            } else {
                McpFailureKind::ProcessExited
            };
            ctx.simple(
                kind,
                McpFailureStage::ProcessSpawn,
                format!("Failed to spawn stdio MCP server '{command}': {io_err}"),
            )
        }
        ManagedSpawnError::CapReached(msg) => ctx.simple(
            McpFailureKind::ProcessExited,
            McpFailureStage::ProcessSpawn,
            msg,
        ),
    })?;

    let stdin = child.take_stdin().ok_or_else(|| {
        ctx.simple(
            McpFailureKind::ProcessExited,
            McpFailureStage::ProcessSpawn,
            format!("Stdio MCP server '{command}' is missing stdin pipe"),
        )
    })?;
    let stdout = child.take_stdout().ok_or_else(|| {
        ctx.simple(
            McpFailureKind::ProcessExited,
            McpFailureStage::ProcessSpawn,
            format!("Stdio MCP server '{command}' is missing stdout pipe"),
        )
    })?;
    let stderr_opt = child.take_stderr();

    let stderr_ring = Arc::new(Mutex::new(StderrRingBuffer::default()));
    let stderr_task = stderr_opt.map(|mut stderr| {
        let ring = Arc::clone(&stderr_ring);
        tokio_util::task::AbortOnDropHandle::new(tokio::spawn(async move {
            let mut buf = [0u8; 2048];
            while let Ok(n) = stderr.read(&mut buf).await {
                if n == 0 {
                    break;
                }
                ring.lock().await.push_bytes(&buf[..n]);
            }
        }))
    });
    Ok((child, (stdout, stdin), stderr_ring, stderr_task))
}

/// Probes a remote Streamable HTTP or legacy 2024 SSE MCP server via official `rmcp` transport.
async fn probe_remote_rmcp(
    remote: &pamu_provider_api::HydratedExternalMcpRemoteTransport,
    is_sse: bool,
    ctx: ErrCtx<'_>,
    budget: Duration,
) -> Result<Vec<McpToolSummary>, McpFailureDiagnostic> {
    let started = Instant::now();
    let is_loopback = reqwest::Url::parse(&remote.url)
        .ok()
        .is_some_and(|parsed| pamu_platform::http::is_loopback_url(&parsed));
    let client = if is_loopback {
        pamu_platform::http::shared_loopback_same_origin_redirect_http_client()
    } else {
        pamu_platform::http::shared_same_origin_redirect_http_client()
    };
    if is_sse {
        let transport = super::legacy_sse::LegacySseTransport::connect(
            client,
            remote,
            budget.min(Duration::from_secs(15)),
            ctx,
        )
        .await?;
        let remaining = budget
            .saturating_sub(started.elapsed())
            .max(Duration::from_secs(1));
        return run_remote_probe_session(transport, remaining, ctx).await;
    }

    let mut config = StreamableHttpClientTransportConfig::with_uri(remote.url.as_str());
    config.allow_stateless = true;
    config.auth_header = remote.effective_bearer_token().map(str::to_string);
    config.custom_headers = build_rmcp_custom_headers(remote.effective_custom_headers(), ctx)?;

    let transport = StreamableHttpClientTransport::with_client(client, config);
    run_remote_probe_session(transport, budget, ctx).await
}

/// Runs `initialize` + `list_all_tools` + bounded teardown on an already-constructed `rmcp` transport.
async fn run_remote_probe_session<T, E, A>(
    transport: T,
    budget: Duration,
    ctx: ErrCtx<'_>,
) -> Result<Vec<McpToolSummary>, McpFailureDiagnostic>
where
    T: rmcp::transport::IntoTransport<rmcp::RoleClient, E, A>,
    E: std::error::Error + Send + Sync + 'static,
{
    let started = Instant::now();
    let service = match timeout(budget, ().serve(transport)).await {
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
pub(super) fn build_rmcp_custom_headers<'a>(
    headers: impl IntoIterator<Item = (&'a str, &'a str)>,
    ctx: ErrCtx<'_>,
) -> Result<HashMap<HeaderName, HeaderValue>, McpFailureDiagnostic> {
    let mut map = HashMap::new();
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
    let is_redirect_status = ["301", "302", "303", "307", "308"].iter().any(|code| {
        lower.contains(code)
            && (lower.contains("status")
                || lower.contains("unexpected server response")
                || lower.contains("http "))
    });
    if lower.contains("redirect") || is_redirect_status {
        return (
            McpFailureKind::InvalidConfig,
            McpFailureStage::TransportConnect,
        );
    }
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

/// Waits briefly for the stderr drain task and returns the redacted 4 KiB stderr tail if non-empty.
async fn drain_stderr(
    stderr_task: Option<tokio_util::task::AbortOnDropHandle<()>>,
    ring: &Arc<Mutex<StderrRingBuffer>>,
    ctx: ErrCtx<'_>,
) -> Option<String> {
    if let Some(task) = stderr_task {
        let _ = timeout(Duration::from_millis(250), task).await;
    }
    ring.lock().await.render_redacted(ctx.secrets, ctx.resolver)
}

/// Converts a workspace `.mcp.json` declaration into a hydrated `ResolvedExternalMcpServer`.
pub(crate) fn build_workspace_resolved_server(
    server_id: &str,
    decl: &WorkspaceMcpDeclaration,
    resolver: &dyn ExternalMcpResolver,
) -> Result<ResolvedExternalMcpServer, McpFailureDiagnostic> {
    let env_vec: Vec<HydratedMcpEnvEntry> = decl
        .env
        .iter()
        .map(|(k, v)| HydratedMcpEnvEntry {
            name: k.clone(),
            value: v.clone(),
            sensitive: is_sensitive_key(k),
        })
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
        .filter(|entry| entry.sensitive)
        .map(|entry| entry.value.clone())
        .chain(
            headers_vec
                .iter()
                .filter(|(k, _)| is_sensitive_key(k))
                .map(|(_, v)| v.clone()),
        )
        .filter(|v| !v.is_empty() && !v.contains("${"))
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
    let transport =
        match decl.transport_kind {
            ExternalMcpTransportKind::Stdio => HydratedExternalMcpTransport::Stdio {
                command: decl.command.clone().ok_or_else(|| {
                    missing_field("Workspace stdio MCP server is missing 'command'")
                })?,
                args: decl.args.clone(),
                env: env_vec,
            },
            ExternalMcpTransportKind::StreamableHttp => {
                HydratedExternalMcpTransport::StreamableHttp(HydratedExternalMcpRemoteTransport {
                    url: decl.url.clone().ok_or_else(|| {
                        missing_field("Workspace HTTP MCP server is missing 'url'")
                    })?,
                    headers: headers_vec,
                    bearer_token,
                })
            }
            ExternalMcpTransportKind::Sse => {
                HydratedExternalMcpTransport::Sse(HydratedExternalMcpRemoteTransport {
                    url: decl.url.clone().ok_or_else(|| {
                        missing_field("Workspace SSE MCP server is missing 'url'")
                    })?,
                    headers: headers_vec,
                    bearer_token,
                })
            }
        };
    Ok(ResolvedExternalMcpServer {
        id: server_id.to_string(),
        name: decl.name.clone(),
        enabled: true,
        transport,
        secret_values,
    })
}
