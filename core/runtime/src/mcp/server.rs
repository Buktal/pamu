//! Macro-free `rmcp::ServerHandler` and dynamic `ToolRouter` mounting Pamu's 5 core
//! orchestration tools, dynamic `ServerInfo::instructions`, inbound quoted-key unwrapping,
//! and metadata-only scrubbed tracing logs.

use std::{
    sync::{Arc, Mutex as StdMutex},
    time::Instant,
};

use rmcp::{
    ErrorData as McpError, ServerHandler,
    handler::server::{
        router::tool::{ToolRoute, ToolRouter},
        tool::ToolCallContext,
    },
    model::{
        CallToolRequestParams, CallToolResponse, Implementation, InitializeRequestParams,
        InitializeResult, ListToolsResult, PaginatedRequestParams, ServerCapabilities,
        ServerConfig, Tool,
    },
    service::{RequestContext, RoleServer},
};

use crate::mcp::{
    config::{McpInvocationScope, normalize_caller_label},
    schema::unwrap_quoted_argument_keys,
    state::McpCore,
    tools_agents, tools_control, tools_delegate, tools_wait, workbench,
};

/// Per-connection or per-scope MCP server session wrapping shared `Arc<McpCore>` and a
/// macro-free dynamic `ToolRouter`.
pub struct McpServerSession {
    pub(crate) core: Arc<McpCore>,
    pub(crate) scope: McpInvocationScope,
    negotiated_client_name: StdMutex<Option<String>>,
    router: ToolRouter<Self>,
}

impl McpServerSession {
    /// Creates a new MCP server session for `scope`, mounting the 5 core orchestration tools for
    /// external scopes and additionally merging the 5 curated workbench tools for internal scopes.
    pub fn new(core: Arc<McpCore>, scope: McpInvocationScope) -> Self {
        let mut router = build_core_tool_router();
        if !scope.is_external() {
            router.merge(workbench::build_workbench_tool_router());
        }
        Self {
            core,
            scope,
            negotiated_client_name: StdMutex::new(None),
            router,
        }
    }

    /// Resolves the effective caller label from explicit scope metadata, per-request `_meta`,
    /// or handshake `clientInfo.name`.
    pub(crate) fn effective_caller_label(
        &self,
        ctx: &RequestContext<RoleServer>,
    ) -> Option<String> {
        let meta_name = ctx
            .meta
            .client_info()
            .and_then(|info| normalize_caller_label(&info.name));
        let peer_name = ctx
            .peer
            .peer_info()
            .and_then(|info| normalize_caller_label(&info.client_info.name));
        let handshake_name = self
            .negotiated_client_name
            .lock()
            .expect("lock poisoned")
            .clone();
        self.scope.normalized_label(
            meta_name
                .as_deref()
                .or(handshake_name.as_deref())
                .or(peer_name.as_deref()),
        )
    }

    /// Builds concise dynamic operational instructions advertised in `ServerInfo::instructions`.
    fn dynamic_instructions(&self) -> String {
        let policy = self.core.policy_provider.local_mcp_settings();
        let ceiling = self.scope.effective_ceiling(&policy, None);
        let worktree_note = if policy.default_use_worktree {
            "Managed Worktree isolation + Workspace Checkpoints are enabled by default for Git workspaces."
        } else {
            "Managed Worktree isolation is optional (pass use_worktree: true to isolate changes)."
        };
        let scope_note = match &self.scope {
            McpInvocationScope::ExternalClient { .. } => {
                "External MCP scope: approvals always route to the Pamu desktop interaction dock."
            }
            McpInvocationScope::InternalThread { .. } => {
                "Internal thread scope: never target self or ancestor threads; curated workbench tools (pamu_scheduled_tasks, pamu_worktree_checkpoint_status, pamu_browser_preview_*) are also enabled."
            }
            McpInvocationScope::InternalSubagent { .. } => {
                "Internal subagent scope: recursive pamu_delegate/pamu_ask calls are disabled (max depth 1) and never target self or ancestor threads."
            }
        };
        format!(
            "Pamu local MCP orchestrator. Start with `pamu_list_agents` to discover ready provider instances, default models, and registered workspaces. \
Use `pamu_ask` for single-shot stateless read-only questions (workspace optional; auto-archived on finish). \
Use `pamu_delegate` for stateful or write tasks in registered workspaces (supports `idempotency_key` retries and `wait_ms: 0` parallel fan-out). \
Use `pamu_wait_tasks` (`any`/`all`, `since_cursor`, `wait_ms <= 150000`) to await tasks with 15s progress heartbeats, and `pamu_task_control` to inspect paginated details (<= 8 KiB) or cancel turns. \
Active permission ceiling: `{}`. {} {}",
            ceiling.as_str(),
            worktree_note,
            scope_note,
        )
    }
}

/// Builds the macro-free dynamic `ToolRouter` containing Pamu's 5 core orchestration tools.
pub fn build_core_tool_router() -> ToolRouter<McpServerSession> {
    ToolRouter::new()
        .with_route(ToolRoute::new_dyn(
            tools_agents::list_agents_tool(),
            |ctx: ToolCallContext<'_, McpServerSession>| {
                Box::pin(tools_agents::handle_list_agents(ctx))
            },
        ))
        .with_route(ToolRoute::new_dyn(
            tools_agents::ask_tool(),
            |ctx: ToolCallContext<'_, McpServerSession>| Box::pin(tools_agents::handle_ask(ctx)),
        ))
        .with_route(ToolRoute::new_dyn(
            tools_delegate::delegate_tool(),
            |ctx: ToolCallContext<'_, McpServerSession>| {
                Box::pin(tools_delegate::handle_delegate(ctx))
            },
        ))
        .with_route(ToolRoute::new_dyn(
            tools_wait::wait_tasks_tool(),
            |ctx: ToolCallContext<'_, McpServerSession>| {
                Box::pin(tools_wait::handle_wait_tasks(ctx))
            },
        ))
        .with_route(ToolRoute::new_dyn(
            tools_control::task_control_tool(),
            |ctx: ToolCallContext<'_, McpServerSession>| {
                Box::pin(tools_control::handle_task_control(ctx))
            },
        ))
}

impl ServerHandler for McpServerSession {
    /// Advertises Pamu server identity, tools capability, and dynamic operational instructions.
    fn get_info(&self) -> ServerConfig {
        let mut config = ServerConfig::new(ServerCapabilities::builder().enable_tools().build())
            .with_instructions(self.dynamic_instructions());
        config.server_info = Implementation::new("pamu", env!("CARGO_PKG_VERSION"));
        config
    }

    /// Records the connecting client's `clientInfo.name` and negotiates the MCP handshake.
    async fn initialize(
        &self,
        request: InitializeRequestParams,
        _context: RequestContext<RoleServer>,
    ) -> Result<InitializeResult, McpError> {
        if let Some(label) = normalize_caller_label(&request.client_info.name) {
            *self.negotiated_client_name.lock().expect("lock poisoned") = Some(label);
        }
        self.negotiate_initialize(&request)
    }

    /// Returns all currently enabled tools sorted deterministically by name.
    async fn list_tools(
        &self,
        _request: Option<PaginatedRequestParams>,
        _context: RequestContext<RoleServer>,
    ) -> Result<ListToolsResult, McpError> {
        Ok(ListToolsResult::with_all_items(self.router.list_all()))
    }

    /// Returns the schema definition for one registered tool by name.
    fn get_tool(&self, name: &str) -> Option<Tool> {
        self.router.get(name).cloned()
    }

    /// Unwraps double-quoted argument keys, emits metadata-only scrubbed tracing logs, and
    /// dispatches to the registered dynamic tool route.
    async fn call_tool(
        &self,
        mut request: CallToolRequestParams,
        context: RequestContext<RoleServer>,
    ) -> Result<CallToolResponse, McpError> {
        if let Some(arguments) = request.arguments.take() {
            request.arguments = Some(unwrap_quoted_argument_keys(arguments));
        }

        let tool_name = request.name.to_string();
        let arg_keys: Vec<String> = request
            .arguments
            .as_ref()
            .map(|map| map.keys().cloned().collect())
            .unwrap_or_default();
        let caller_label = self
            .effective_caller_label(&context)
            .unwrap_or_else(|| "unknown".to_string());
        let started = Instant::now();

        log::info!(
            target: "pamu::mcp",
            "mcp_tool_call_start tool={} scope={} caller={} arg_keys={:?}",
            tool_name,
            self.scope.kind_str(),
            caller_label,
            arg_keys
        );

        let result = self
            .router
            .call(ToolCallContext::new(self, request, context))
            .await;

        let elapsed_ms = started.elapsed().as_millis();
        match &result {
            Ok(CallToolResponse::Complete(call_result)) => {
                let is_error = call_result.is_error.unwrap_or(false);
                let result_bytes: usize = call_result
                    .content
                    .iter()
                    .filter_map(|block| block.as_text().map(|t| t.text.len()))
                    .sum();
                log::info!(
                    target: "pamu::mcp",
                    "mcp_tool_call_finish tool={} scope={} is_error={} elapsed_ms={} result_bytes={}",
                    tool_name,
                    self.scope.kind_str(),
                    is_error,
                    elapsed_ms,
                    result_bytes
                );
            }
            Ok(_) => {
                log::info!(
                    target: "pamu::mcp",
                    "mcp_tool_call_finish tool={} scope={} elapsed_ms={}",
                    tool_name,
                    self.scope.kind_str(),
                    elapsed_ms
                );
            }
            Err(err) => {
                log::warn!(
                    target: "pamu::mcp",
                    "mcp_tool_call_protocol_error tool={} scope={} code={:?} elapsed_ms={}",
                    tool_name,
                    self.scope.kind_str(),
                    err.code,
                    elapsed_ms
                );
            }
        }
        result
    }
}
