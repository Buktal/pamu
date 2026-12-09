//! Upstream external MCP clients (`Stdio`, `StreamableHttp`, and compatible `Sse`).
//!
//! Spawns `stdio` servers via `ManagedChild` (OS-verified Job Object / PGID process tree) with
//! bounded 4 KiB redacted stderr capture and `${env:VAR}` pre-flight validation. Hydrated
//! credentials live strictly inside process memory and are scrubbed from all diagnostics.

use std::{
    path::Path,
    process::Stdio,
    sync::{
        Arc,
        atomic::{AtomicU64, Ordering},
    },
    time::Duration,
};

use pamu_adapter_support::process::ManagedChild;
use pamu_provider_api::{
    ExternalMcpResolver, HydratedExternalMcpTransport, ResolvedExternalMcpServer,
};
use serde_json::{Value, json};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    process::{ChildStdin, ChildStdout},
    sync::Mutex,
    time::timeout,
};
use uuid::Uuid;

use crate::{
    extensions::{
        McpFailureDiagnostic, McpFailureKind, McpFailureStage, McpToolSummary,
        scrub_text_with_external_mcp_resolver,
    },
    redaction::redact_secrets_with_values,
};

use super::{
    env_expand::{expand_remote_fields, expand_stdio_fields},
    remote::RemoteUpstream,
    stderr_ring::StderrRingBuffer,
};

/// MCP protocol version advertised during `initialize`.
const MCP_PROTOCOL_VERSION: &str = "2024-11-05";

/// One upstream MCP tool combining its UI summary and full JSON `inputSchema`.
#[derive(Clone, Debug)]
pub struct PooledToolSpec {
    pub summary: McpToolSummary,
    pub input_schema: Value,
}

/// Active upstream MCP connection supporting `tools/list`, `tools/call`, `ping`, and clean teardown.
pub enum UpstreamMcpClient {
    Stdio(Box<StdioUpstream>),
    Remote(RemoteUpstream),
}

/// Live local `stdio` MCP subprocess managed under `ManagedChild` with 4 KiB redacted stderr tail.
pub struct StdioUpstream {
    child: Mutex<ManagedChild>,
    io: Mutex<StdioIo>,
    stderr: Arc<Mutex<StderrRingBuffer>>,
    secret_values: Vec<String>,
    next_id: AtomicU64,
}

struct StdioIo {
    stdin: ChildStdin,
    stdout: BufReader<ChildStdout>,
}

impl UpstreamMcpClient {
    /// Connects to `server`, runs MCP `initialize` + `notifications/initialized`, and returns the live client.
    pub async fn connect(
        server: &ResolvedExternalMcpServer,
        execution_root: Option<&Path>,
        resolver: &dyn ExternalMcpResolver,
        budget: Duration,
    ) -> Result<Self, McpFailureDiagnostic> {
        let client = Self::open_transport(server, execution_root, resolver, budget).await?;
        let init_params = json!({
            "protocolVersion": MCP_PROTOCOL_VERSION,
            "capabilities": {},
            "clientInfo": { "name": "pamu", "version": env!("CARGO_PKG_VERSION") }
        });
        if let Err(err) = client
            .rpc_call(
                "initialize",
                init_params,
                McpFailureStage::McpInitialize,
                budget,
                resolver,
            )
            .await
        {
            client.close().await;
            return Err(err);
        }
        let _ = client
            .notify(
                "notifications/initialized",
                json!({}),
                Duration::from_secs(2),
            )
            .await;
        Ok(client)
    }

    /// Expands `${env:VAR}` placeholders and opens the configured upstream transport without handshake.
    async fn open_transport(
        server: &ResolvedExternalMcpServer,
        execution_root: Option<&Path>,
        resolver: &dyn ExternalMcpResolver,
        budget: Duration,
    ) -> Result<Self, McpFailureDiagnostic> {
        let env_err = |missing: Vec<String>| {
            make_failure(
                McpFailureKind::MissingEnvVar,
                McpFailureStage::EnvExpansion,
                format!(
                    "Missing required environment variable(s): {}",
                    missing.join(", ")
                ),
                missing,
                None,
                &server.secret_values,
                resolver,
            )
        };
        match &server.transport {
            HydratedExternalMcpTransport::Stdio {
                command,
                args,
                cwd,
                env,
            } => {
                let expanded =
                    expand_stdio_fields(command, args, cwd.as_deref(), env).map_err(env_err)?;
                let upstream = StdioUpstream::spawn(
                    &expanded.command,
                    &expanded.args,
                    expanded.cwd.as_deref(),
                    &expanded.env,
                    execution_root,
                    server.secret_values.clone(),
                    resolver,
                )?;
                Ok(Self::Stdio(Box::new(upstream)))
            }
            HydratedExternalMcpTransport::StreamableHttp {
                url,
                headers,
                bearer_token,
            }
            | HydratedExternalMcpTransport::Sse {
                url,
                headers,
                bearer_token,
            } => {
                let is_sse = matches!(server.transport, HydratedExternalMcpTransport::Sse { .. });
                let expanded =
                    expand_remote_fields(url, headers, bearer_token.as_deref()).map_err(env_err)?;
                let upstream = RemoteUpstream::connect(
                    expanded.url,
                    expanded.headers,
                    expanded.bearer_token,
                    server.secret_values.clone(),
                    is_sse,
                    budget,
                    resolver,
                )
                .await?;
                Ok(Self::Remote(upstream))
            }
        }
    }

    /// Returns whether this upstream is a local `stdio` child process.
    pub fn is_stdio(&self) -> bool {
        matches!(self, Self::Stdio(_))
    }

    /// Returns the OS PID of a local `stdio` child process, if still running.
    pub async fn stdio_pid(&self) -> Option<u32> {
        match self {
            Self::Stdio(stdio) => stdio.child.lock().await.id(),
            Self::Remote(_) => None,
        }
    }

    /// Fetches MCP tool definitions (including full JSON `inputSchema`) via `tools/list`.
    pub async fn list_tools(
        &self,
        budget: Duration,
        resolver: &dyn ExternalMcpResolver,
    ) -> Result<Vec<PooledToolSpec>, McpFailureDiagnostic> {
        let result = self
            .rpc_call(
                "tools/list",
                json!({}),
                McpFailureStage::ToolsList,
                budget,
                resolver,
            )
            .await?;
        let tools = result
            .get("tools")
            .and_then(Value::as_array)
            .map(|arr| {
                arr.iter()
                    .filter_map(|item| {
                        let name = item.get("name")?.as_str()?.trim();
                        if name.is_empty() {
                            return None;
                        }
                        let description = item
                            .get("description")
                            .and_then(Value::as_str)
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .map(str::to_string);
                        let input_schema = item
                            .get("inputSchema")
                            .filter(|v| v.is_object())
                            .cloned()
                            .unwrap_or_else(|| json!({ "type": "object" }));
                        Some(PooledToolSpec {
                            summary: McpToolSummary {
                                name: name.to_string(),
                                description,
                            },
                            input_schema,
                        })
                    })
                    .collect()
            })
            .unwrap_or_default();
        Ok(tools)
    }

    /// Executes an MCP tool invocation via `tools/call`.
    pub async fn call_tool(
        &self,
        name: &str,
        arguments: Value,
        budget: Duration,
        resolver: &dyn ExternalMcpResolver,
    ) -> Result<Value, McpFailureDiagnostic> {
        self.rpc_call(
            "tools/call",
            json!({ "name": name, "arguments": arguments }),
            McpFailureStage::ToolCall,
            budget,
            resolver,
        )
        .await
    }

    /// Sends a lightweight MCP `ping` liveness check within `budget`.
    pub async fn ping(
        &self,
        budget: Duration,
        resolver: &dyn ExternalMcpResolver,
    ) -> Result<(), McpFailureDiagnostic> {
        let _ = self
            .rpc_call("ping", json!({}), McpFailureStage::Ping, budget, resolver)
            .await?;
        Ok(())
    }

    /// Cleanly terminates the upstream child process tree (if stdio) so zero orphans remain.
    pub async fn close(&self) {
        if let Self::Stdio(stdio) = self {
            let _ = stdio.child.lock().await.kill_tree().await;
        }
    }

    /// Sends one JSON-RPC 2.0 request and awaits its correlated response within `budget`.
    async fn rpc_call(
        &self,
        method: &str,
        params: Value,
        stage: McpFailureStage,
        budget: Duration,
        resolver: &dyn ExternalMcpResolver,
    ) -> Result<Value, McpFailureDiagnostic> {
        match self {
            Self::Stdio(stdio) => {
                stdio
                    .rpc_call(method, params, stage, budget, resolver)
                    .await
            }
            Self::Remote(remote) => {
                remote
                    .rpc_call(method, params, stage, budget, resolver)
                    .await
            }
        }
    }

    /// Sends a one-way JSON-RPC notification without waiting for a response.
    async fn notify(&self, method: &str, params: Value, budget: Duration) -> Result<(), ()> {
        match self {
            Self::Stdio(stdio) => stdio.notify(method, params, budget).await,
            Self::Remote(remote) => remote.notify(method, params, budget).await,
        }
    }
}

impl StdioUpstream {
    /// Spawns a local stdio MCP server under `ManagedChild` and attaches a 4 KiB stderr collector.
    fn spawn(
        command: &str,
        args: &[String],
        cwd: Option<&str>,
        env_entries: &[(String, String)],
        execution_root: Option<&Path>,
        secret_values: Vec<String>,
        resolver: &dyn ExternalMcpResolver,
    ) -> Result<Self, McpFailureDiagnostic> {
        let mut cmd = pamu_adapter_support::process::cli_command(Path::new(command))
            .unwrap_or_else(|_| pamu_adapter_support::process::command(Path::new(command)));
        cmd.args(args)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        if let Some(dir) = cwd.map(str::trim).filter(|d| !d.is_empty()) {
            cmd.current_dir(dir);
        } else if let Some(root) = execution_root {
            cmd.current_dir(root);
        }
        for (k, v) in env_entries {
            cmd.env(k, v);
        }

        let mut child = ManagedChild::spawn(cmd).map_err(|err| {
            let kind = classify_spawn_error(&err);
            make_failure(
                kind,
                McpFailureStage::ProcessSpawn,
                format!("Failed to launch MCP stdio command '{command}': {err}"),
                Vec::new(),
                None,
                &secret_values,
                resolver,
            )
        })?;

        let stdin = child.take_stdin().ok_or_else(|| {
            make_failure(
                McpFailureKind::InternalError,
                McpFailureStage::ProcessSpawn,
                "Failed to attach stdin pipe to MCP server".into(),
                Vec::new(),
                None,
                &secret_values,
                resolver,
            )
        })?;
        let stdout = child.take_stdout().ok_or_else(|| {
            make_failure(
                McpFailureKind::InternalError,
                McpFailureStage::ProcessSpawn,
                "Failed to attach stdout pipe to MCP server".into(),
                Vec::new(),
                None,
                &secret_values,
                resolver,
            )
        })?;
        let stderr_ring = Arc::new(Mutex::new(StderrRingBuffer::default()));
        if let Some(mut stderr_pipe) = child.take_stderr() {
            let ring = Arc::clone(&stderr_ring);
            tokio::spawn(async move {
                let mut buf = [0u8; 1024];
                loop {
                    match stderr_pipe.read(&mut buf).await {
                        Ok(0) | Err(_) => break,
                        Ok(n) => ring.lock().await.push_bytes(&buf[..n]),
                    }
                }
            });
        }

        Ok(Self {
            child: Mutex::new(child),
            io: Mutex::new(StdioIo {
                stdin,
                stdout: BufReader::new(stdout),
            }),
            stderr: stderr_ring,
            secret_values,
            next_id: AtomicU64::new(1),
        })
    }

    /// Sends a JSON-RPC request over stdio and waits for the matching ID frame within `budget`.
    async fn rpc_call(
        &self,
        method: &str,
        params: Value,
        stage: McpFailureStage,
        budget: Duration,
        resolver: &dyn ExternalMcpResolver,
    ) -> Result<Value, McpFailureDiagnostic> {
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let frame = json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": method,
            "params": params,
        });
        let mut line = serde_json::to_string(&frame).unwrap_or_default();
        line.push('\n');

        let mut io = self.io.lock().await;
        let result = timeout(budget, async {
            io.stdin
                .write_all(line.as_bytes())
                .await
                .map_err(|e| format!("write failed: {e}"))?;
            io.stdin
                .flush()
                .await
                .map_err(|e| format!("flush failed: {e}"))?;

            let mut buf = String::new();
            loop {
                buf.clear();
                let n = io
                    .stdout
                    .read_line(&mut buf)
                    .await
                    .map_err(|e| format!("read failed: {e}"))?;
                if n == 0 {
                    return Err("EOF: MCP server process exited unexpectedly".to_string());
                }
                let trimmed = buf.trim();
                if trimmed.is_empty() {
                    continue;
                }
                let Ok(parsed) = serde_json::from_str::<Value>(trimmed) else {
                    continue;
                };
                if parsed.get("id").and_then(Value::as_u64) == Some(id) {
                    return Ok(parsed);
                }
            }
        })
        .await;

        let stderr_tail = self
            .stderr
            .lock()
            .await
            .render_redacted(&self.secret_values, resolver);

        match result {
            Err(_) => Err(make_failure(
                McpFailureKind::Timeout,
                stage,
                format!(
                    "MCP request '{method}' timed out after {}ms",
                    budget.as_millis()
                ),
                Vec::new(),
                stderr_tail,
                &self.secret_values,
                resolver,
            )),
            Ok(Err(err)) => {
                let kind = if err.contains("EOF") || err.contains("Broken pipe") {
                    McpFailureKind::ProcessExited
                } else {
                    failure_kind_for_stage(stage)
                };
                Err(make_failure(
                    kind,
                    stage,
                    format!("MCP request '{method}' failed: {err}"),
                    Vec::new(),
                    stderr_tail,
                    &self.secret_values,
                    resolver,
                ))
            }
            Ok(Ok(parsed)) => unpack_rpc_response(
                parsed,
                method,
                stage,
                stderr_tail,
                &self.secret_values,
                resolver,
            ),
        }
    }

    /// Sends one JSON-RPC notification over stdio.
    async fn notify(&self, method: &str, params: Value, budget: Duration) -> Result<(), ()> {
        let frame = json!({
            "jsonrpc": "2.0",
            "method": method,
            "params": params,
        });
        let mut line = serde_json::to_string(&frame).map_err(|_| ())?;
        line.push('\n');
        let mut io = self.io.lock().await;
        timeout(budget, async {
            io.stdin.write_all(line.as_bytes()).await.map_err(|_| ())?;
            io.stdin.flush().await.map_err(|_| ())
        })
        .await
        .map_err(|_| ())?
    }
}

/// Unpacks a JSON-RPC 2.0 response `result` or constructs a redacted `McpFailureDiagnostic`.
pub(super) fn unpack_rpc_response(
    parsed: Value,
    method: &str,
    stage: McpFailureStage,
    stderr_tail: Option<String>,
    secret_values: &[String],
    resolver: &dyn ExternalMcpResolver,
) -> Result<Value, McpFailureDiagnostic> {
    if let Some(err_obj) = parsed.get("error") {
        let msg = err_obj
            .get("message")
            .and_then(Value::as_str)
            .unwrap_or("JSON-RPC error");
        return Err(make_failure(
            failure_kind_for_stage(stage),
            stage,
            format!("MCP '{method}' returned error: {msg}"),
            Vec::new(),
            stderr_tail,
            secret_values,
            resolver,
        ));
    }
    Ok(parsed.get("result").cloned().unwrap_or(Value::Null))
}

/// Maps a spawn error message to `CommandNotFound` vs `InternalError`.
fn classify_spawn_error(err: &str) -> McpFailureKind {
    let lower = err.to_ascii_lowercase();
    if lower.contains("not found")
        || lower.contains("os error 2")
        || lower.contains("系统找不到指定的文件")
        || lower.contains("program not found")
        || lower.contains("no such file")
    {
        McpFailureKind::CommandNotFound
    } else {
        McpFailureKind::InternalError
    }
}

/// Maps a failure stage to its default structured `McpFailureKind`.
pub(super) const fn failure_kind_for_stage(stage: McpFailureStage) -> McpFailureKind {
    match stage {
        McpFailureStage::ConfigValidation => McpFailureKind::InvalidConfig,
        McpFailureStage::EnvExpansion => McpFailureKind::MissingEnvVar,
        McpFailureStage::ProcessSpawn => McpFailureKind::CommandNotFound,
        McpFailureStage::TransportConnect => McpFailureKind::NetworkUnreachable,
        McpFailureStage::McpInitialize => McpFailureKind::ProtocolHandshakeFailed,
        McpFailureStage::ToolsList => McpFailureKind::ToolsListFailed,
        McpFailureStage::Ping | McpFailureStage::ToolCall => McpFailureKind::InternalError,
    }
}

/// Constructs a fully redacted `McpFailureDiagnostic` stamped with a stable `MCP-*` Error ID.
pub fn make_failure(
    kind: McpFailureKind,
    failed_stage: McpFailureStage,
    summary: String,
    missing_env_vars: Vec<String>,
    stderr_tail: Option<String>,
    secret_values: &[String],
    resolver: &dyn ExternalMcpResolver,
) -> McpFailureDiagnostic {
    let short_id = &Uuid::new_v4().simple().to_string()[..8].to_ascii_uppercase();
    let scrubbed_summary = scrub_text_with_external_mcp_resolver(
        &redact_secrets_with_values(&summary, secret_values),
        resolver,
    );
    let scrubbed_stderr = stderr_tail.and_then(|raw| {
        let mut ring = StderrRingBuffer::default();
        ring.push_bytes(raw.as_bytes());
        ring.render_redacted(secret_values, resolver)
    });
    McpFailureDiagnostic {
        kind,
        failed_stage,
        error_id: format!("MCP-{short_id}"),
        summary: scrubbed_summary,
        missing_env_vars,
        stderr_tail: scrubbed_stderr,
    }
}
