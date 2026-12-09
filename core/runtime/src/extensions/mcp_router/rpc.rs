//! Downstream JSON-RPC 2.0 dispatch and on-demand upstream hydration for `ExternalMcpRouter`.
//!
//! Verifies per-session ephemeral Bearer tokens in constant time, enforces real-time revocation
//! immediately before forwarding `tools/call`, and hydrates user/workspace server configs in
//! memory only.

use std::{
    collections::HashMap,
    future::Future,
    path::Path,
    pin::Pin,
    sync::{Arc, Mutex as StdMutex},
    time::Duration,
};
use uuid::Uuid;

use pamu_provider_api::{
    EXTERNAL_MCP_PROBE_TIMEOUT_MS, ExternalMcpResolver, ExternalMcpTransportKind,
    HydratedExternalMcpTransport, ResolvedExternalMcpServer,
};
use serde_json::{Value, json};

use crate::{
    extensions::{
        McpFailureDiagnostic, McpFailureKind, McpFailureStage, McpServerStatus,
        WorkspaceMcpDeclaration,
    },
    model::ActiveMcpToolCallSummary,
};

/// RAII guard unregistering an in-flight external MCP tool invocation on completion, error, or cancellation.
struct InFlightMcpCallGuard {
    registry: Arc<StdMutex<HashMap<String, ActiveMcpToolCallSummary>>>,
    call_id: String,
}

impl InFlightMcpCallGuard {
    /// Registers one in-flight external MCP tool invocation and returns its auto-cleaning drop guard.
    fn enter(
        registry: Arc<StdMutex<HashMap<String, ActiveMcpToolCallSummary>>>,
        server_id: &str,
        server_name: &str,
        tool_name: &str,
    ) -> Self {
        let call_id = Uuid::new_v4().to_string();
        registry
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .insert(
                call_id.clone(),
                ActiveMcpToolCallSummary {
                    call_id: call_id.clone(),
                    server_id: server_id.to_string(),
                    server_name: server_name.to_string(),
                    tool_name: tool_name.to_string(),
                },
            );
        Self { registry, call_id }
    }
}

impl Drop for InFlightMcpCallGuard {
    /// Removes the tracked MCP tool call regardless of whether the future completed, failed, or was dropped.
    fn drop(&mut self) {
        self.registry
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .remove(&self.call_id);
    }
}

use super::{
    downstream::{DownstreamRpcHandler, constant_time_eq},
    router::{AuthorizedSessionMcpServer, ExternalMcpRouter, UpstreamPoolKey},
    upstream::{PooledToolSpec, UpstreamMcpClient, make_failure},
};

/// Default timeout budget for a routed `tools/call` forwarded to an upstream MCP server.
const ROUTED_TOOL_CALL_TIMEOUT: Duration = Duration::from_secs(30);

impl ExternalMcpRouter {
    /// Ensures one authorized server in a session is connected and returns its upstream client + tools.
    async fn ensure_connected_for_session(
        &self,
        execution_root: Option<&Path>,
        execution_root_key: &str,
        server: &AuthorizedSessionMcpServer,
    ) -> Result<(Arc<UpstreamMcpClient>, Vec<PooledToolSpec>), McpFailureDiagnostic> {
        let pool_key = UpstreamPoolKey {
            server_id: server.server_id.clone(),
            execution_root_key: execution_root_key.to_string(),
        };
        {
            let pool = self.pool.lock().await;
            if let Some(entry) = pool.get(&pool_key)
                && entry.status == McpServerStatus::Connected
                && entry.config_digest == server.config_digest
                && let Some(client) = entry.client.as_ref()
            {
                return Ok((Arc::clone(client), entry.tools.clone()));
            }
        }
        let resolver = self.resolver();
        let resolved = resolve_server_for_connect(
            &server.server_id,
            server.workspace_declaration.as_ref(),
            resolver.as_ref(),
        )?;
        let transport_kind = hydrated_transport_kind(&resolved.transport);
        let budget = Duration::from_millis(EXTERNAL_MCP_PROBE_TIMEOUT_MS);
        let client = Arc::new(
            UpstreamMcpClient::connect(&resolved, execution_root, resolver.as_ref(), budget)
                .await?,
        );
        let tools = match client.list_tools(budget, resolver.as_ref()).await {
            Ok(tools) => tools,
            Err(err) => {
                client.close().await;
                self.record_pool_failure(&pool_key, &resolved.name, transport_kind, err.clone())
                    .await;
                return Err(err);
            }
        };
        self.store_connected_entry(
            pool_key,
            server.server_id.clone(),
            resolved.name,
            transport_kind,
            Arc::clone(&client),
            tools.clone(),
            server.config_digest.clone(),
        )
        .await;
        Ok((client, tools))
    }

    /// Handles an authenticated downstream JSON-RPC request for `bearer_token`.
    async fn dispatch_downstream_rpc(&self, bearer_token: &str, payload: Value) -> Option<Value> {
        let id = payload.get("id").cloned();
        let method = payload.get("method").and_then(Value::as_str).unwrap_or("");
        let params = payload.get("params").cloned().unwrap_or_else(|| json!({}));

        if method == "notifications/initialized" || id.is_none() {
            return None;
        }
        let req_id = id.unwrap();

        match method {
            "initialize" => Some(json!({
                "jsonrpc": "2.0",
                "id": req_id,
                "result": {
                    "protocolVersion": "2024-11-05",
                    "capabilities": { "tools": { "listChanged": true } },
                    "serverInfo": { "name": "pamu-mcp-router", "version": env!("CARGO_PKG_VERSION") }
                }
            })),
            "ping" => Some(json!({ "jsonrpc": "2.0", "id": req_id, "result": {} })),
            "tools/list" => Some(
                self.handle_downstream_tools_list(bearer_token, req_id)
                    .await,
            ),
            "tools/call" => Some(
                self.handle_downstream_tools_call(bearer_token, req_id, params)
                    .await,
            ),
            _ => Some(json!({
                "jsonrpc": "2.0",
                "id": req_id,
                "error": { "code": -32601, "message": format!("Method not found: {method}") }
            })),
        }
    }

    /// Aggregates `tools/list` across all currently authorized & enabled servers for `bearer_token`.
    async fn handle_downstream_tools_list(&self, bearer_token: &str, req_id: Value) -> Value {
        let snapshot = {
            let sessions = self
                .sessions
                .read()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            sessions.get(bearer_token).filter(|b| !b.revoked).map(|b| {
                (
                    b.execution_root.clone(),
                    b.execution_root_key.clone(),
                    b.servers.values().cloned().collect::<Vec<_>>(),
                )
            })
        };
        let Some((exec_root, root_key, servers)) = snapshot else {
            return json!({
                "jsonrpc": "2.0",
                "id": req_id,
                "error": { "code": -32001, "message": "Session token revoked" }
            });
        };

        let mut all_tools = Vec::new();
        for srv in servers {
            if let Ok((_client, tools)) = self
                .ensure_connected_for_session(exec_root.as_deref(), &root_key, &srv)
                .await
            {
                for tool in tools {
                    let exposed_name = format!("{}__{}", srv.server_name, tool.summary.name);
                    all_tools.push(json!({
                        "name": exposed_name,
                        "description": tool.summary.description.unwrap_or_default(),
                        "inputSchema": tool.input_schema
                    }));
                }
            }
        }
        json!({
            "jsonrpc": "2.0",
            "id": req_id,
            "result": { "tools": all_tools }
        })
    }

    /// Re-verifies real-time authorization and forwards `tools/call` to the target upstream server.
    async fn handle_downstream_tools_call(
        &self,
        bearer_token: &str,
        req_id: Value,
        params: Value,
    ) -> Value {
        let raw_name = params
            .get("name")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim();
        let arguments = params
            .get("arguments")
            .cloned()
            .unwrap_or_else(|| json!({}));
        let Some((server_name, tool_name)) = raw_name.split_once("__") else {
            return json!({
                "jsonrpc": "2.0",
                "id": req_id,
                "error": { "code": -32602, "message": format!("Unknown MCP tool '{raw_name}'") }
            });
        };

        let target = {
            let sessions = self
                .sessions
                .read()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            sessions
                .get(bearer_token)
                .filter(|b| !b.revoked)
                .and_then(|b| {
                    b.servers
                        .values()
                        .find(|s| s.server_name == server_name)
                        .cloned()
                        .map(|srv| (b.execution_root.clone(), b.execution_root_key.clone(), srv))
                })
        };

        let Some((exec_root, root_key, srv)) = target else {
            return json!({
                "jsonrpc": "2.0",
                "id": req_id,
                "error": { "code": -32001, "message": format!("External MCP server '{server_name}' was revoked or disabled") }
            });
        };

        let resolver = self.resolver();
        let (client, _) = match self
            .ensure_connected_for_session(exec_root.as_deref(), &root_key, &srv)
            .await
        {
            Ok(pair) => pair,
            Err(diag) => {
                return json!({
                    "jsonrpc": "2.0",
                    "id": req_id,
                    "error": { "code": -32002, "message": diag.summary }
                });
            }
        };

        // Re-check revocation one more time right before invoking upstream tool!
        let still_allowed = {
            let sessions = self
                .sessions
                .read()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            sessions
                .get(bearer_token)
                .is_some_and(|b| !b.revoked && b.servers.contains_key(&srv.server_id))
        };
        if !still_allowed {
            return json!({
                "jsonrpc": "2.0",
                "id": req_id,
                "error": { "code": -32001, "message": format!("External MCP server '{server_name}' was revoked or disabled") }
            });
        }

        let _in_flight_guard = InFlightMcpCallGuard::enter(
            Arc::clone(&self.in_flight_calls),
            &srv.server_id,
            &srv.server_name,
            tool_name,
        );

        match client
            .call_tool(
                tool_name,
                arguments,
                ROUTED_TOOL_CALL_TIMEOUT,
                resolver.as_ref(),
            )
            .await
        {
            Ok(result) => json!({ "jsonrpc": "2.0", "id": req_id, "result": result }),
            Err(diag) => json!({
                "jsonrpc": "2.0",
                "id": req_id,
                "error": { "code": -32002, "message": diag.summary }
            }),
        }
    }
}

impl DownstreamRpcHandler for ExternalMcpRouter {
    /// Validates `bearer_token` in constant time against active non-revoked sessions.
    fn is_valid_token(&self, bearer_token: &str) -> bool {
        let sessions = self
            .sessions
            .read()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        sessions
            .iter()
            .any(|(tok, binding)| !binding.revoked && constant_time_eq(tok, bearer_token))
    }

    /// Forwards one authenticated downstream JSON-RPC request to `ExternalMcpRouter`.
    fn handle_rpc(
        &self,
        bearer_token: String,
        payload: Value,
    ) -> Pin<Box<dyn Future<Output = Option<Value>> + Send + '_>> {
        Box::pin(async move { self.dispatch_downstream_rpc(&bearer_token, payload).await })
    }
}

/// Extracts the coarse transport discriminant from a hydrated in-memory MCP transport.
pub(super) const fn hydrated_transport_kind(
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

/// Resolves either a workspace `.mcp.json` declaration or a user Pamu server into a hydrated
/// in-memory `ResolvedExternalMcpServer` immediately before opening an upstream connection.
pub(super) fn resolve_server_for_connect(
    server_id: &str,
    workspace_decl: Option<&WorkspaceMcpDeclaration>,
    resolver: &dyn ExternalMcpResolver,
) -> Result<ResolvedExternalMcpServer, McpFailureDiagnostic> {
    if let Some(decl) = workspace_decl {
        let mut secret_values: Vec<String> = decl
            .env
            .values()
            .chain(decl.headers.values())
            .filter(|v| !v.is_empty())
            .cloned()
            .collect();
        secret_values.sort();
        secret_values.dedup();
        let transport = match decl.transport_kind {
            ExternalMcpTransportKind::Stdio => HydratedExternalMcpTransport::Stdio {
                command: decl.command.clone().unwrap_or_default(),
                args: decl.args.clone(),
                cwd: decl.cwd.clone(),
                env: decl
                    .env
                    .iter()
                    .map(|(k, v)| (k.clone(), v.clone()))
                    .collect(),
            },
            ExternalMcpTransportKind::StreamableHttp => {
                HydratedExternalMcpTransport::StreamableHttp {
                    url: decl.url.clone().unwrap_or_default(),
                    headers: decl
                        .headers
                        .iter()
                        .map(|(k, v)| (k.clone(), v.clone()))
                        .collect(),
                    bearer_token: None,
                }
            }
            ExternalMcpTransportKind::Sse => HydratedExternalMcpTransport::Sse {
                url: decl.url.clone().unwrap_or_default(),
                headers: decl
                    .headers
                    .iter()
                    .map(|(k, v)| (k.clone(), v.clone()))
                    .collect(),
                bearer_token: None,
            },
        };
        return Ok(ResolvedExternalMcpServer {
            id: server_id.to_string(),
            name: decl.name.clone(),
            enabled: true,
            transport,
            secret_values,
        });
    }

    resolver.resolve_for_connection(server_id).map_err(|err| {
        make_failure(
            McpFailureKind::InvalidConfig,
            McpFailureStage::ConfigValidation,
            format!("Failed to resolve external MCP server '{server_id}': {err}"),
            Vec::new(),
            None,
            &[],
            resolver,
        )
    })
}
