//! Host-independent inbound MCP protocol core, macro-free dynamic tool routing, five core
//! orchestration tools (`pamu_list_agents`, `pamu_ask`, `pamu_delegate`, `pamu_wait_tasks`,
//! `pamu_task_control`), five curated internal workbench tools, host toolkit seams, and security
//! governance boundaries.

mod config;
mod delegate_dispatch;
mod host_toolkit;
mod payload;
mod schema;
mod server;
mod state;
mod tools_agents;
mod tools_control;
mod tools_delegate;
mod tools_wait;
mod workbench;

#[cfg(test)]
mod tests;

pub use self::config::{
    LocalMcpPolicyProvider, MCP_CURSOR_TRACKER_CAPACITY, MCP_DEFAULT_INSPECT_PAGE_LIMIT,
    MCP_EPHEMERAL_WORKTREE_TRACK_CAPACITY, MCP_IDEMPOTENCY_LRU_CAPACITY, MCP_INSPECT_MAX_BYTES,
    MCP_MAX_INSPECT_PAGE_LIMIT, MCP_MAX_PARENT_DEPTH, MCP_PROGRESS_INTERVAL_MS, MCP_WAIT_MAX_MS,
    MCP_WAIT_MAX_TASKS, McpCoreTiming, McpInvocationScope, StaticLocalMcpPolicyProvider,
    clamp_permission_mode, permission_mode_rank,
};
pub use self::host_toolkit::{
    BrowserPreviewConsoleError, BrowserPreviewConsoleErrorsSnapshot, BrowserPreviewDomSummary,
    BrowserPreviewTabInfo, HostToolkitProvider, INTERNAL_PAMU_MCP_SERVER_ID,
    INTERNAL_PAMU_MCP_SERVER_NAME, InternalMcpBridge, MCP_BROWSER_CONSOLE_DEFAULT_LIMIT,
    MCP_BROWSER_CONSOLE_HARD_LIMIT, MCP_BROWSER_DOM_DEFAULT_MAX_CHARS,
    MCP_BROWSER_DOM_HARD_MAX_CHARS, NoopHostToolkitProvider, is_pamu_self_mcp_server,
};
pub use self::schema::{
    SchemaValidationError, detect_antigravity_schema_incompatibilities, is_re2_compatible_pattern,
    normalize_antigravity_tool_schema, normalize_tools_list_jsonrpc_value,
    unwrap_quoted_argument_keys, validate_antigravity_tool_schema,
};
pub use self::server::{McpServerSession, build_core_tool_router};
pub use self::state::McpCore;
pub use self::workbench::build_workbench_tool_router;
