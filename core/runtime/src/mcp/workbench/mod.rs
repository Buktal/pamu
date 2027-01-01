//! Curated internal workbench MCP tool router mounting 5 internal-only tools via
//! `ToolRoute::new_dyn`: local scheduled task management, Managed Worktree & Workspace Checkpoint
//! status, and 3 lightweight read-only browser preview perception tools.

mod browser;
mod schedules;
mod worktrees;

use rmcp::{
    handler::server::{
        router::tool::{ToolRoute, ToolRouter},
        tool::ToolCallContext,
    },
    model::CallToolResponse,
};

use crate::{
    host_contracts::LocalMcpSettings,
    mcp::{
        payload::{ToolResult, tool_err},
        server::McpServerSession,
    },
};

/// Builds the macro-free dynamic `ToolRouter` containing Pamu's 5 curated internal workbench tools.
pub fn build_workbench_tool_router() -> ToolRouter<McpServerSession> {
    ToolRouter::new()
        .with_route(ToolRoute::new_dyn(
            schedules::scheduled_tasks_tool(),
            |ctx: ToolCallContext<'_, McpServerSession>| {
                Box::pin(schedules::handle_scheduled_tasks(ctx))
            },
        ))
        .with_route(ToolRoute::new_dyn(
            worktrees::worktree_checkpoint_status_tool(),
            |ctx: ToolCallContext<'_, McpServerSession>| {
                Box::pin(worktrees::handle_worktree_checkpoint_status(ctx))
            },
        ))
        .with_route(ToolRoute::new_dyn(
            browser::browser_preview_status_tool(),
            |ctx: ToolCallContext<'_, McpServerSession>| {
                Box::pin(browser::handle_browser_preview_status(ctx))
            },
        ))
        .with_route(ToolRoute::new_dyn(
            browser::browser_preview_dom_summary_tool(),
            |ctx: ToolCallContext<'_, McpServerSession>| {
                Box::pin(browser::handle_browser_preview_dom_summary(ctx))
            },
        ))
        .with_route(ToolRoute::new_dyn(
            browser::browser_preview_console_errors_tool(),
            |ctx: ToolCallContext<'_, McpServerSession>| {
                Box::pin(browser::handle_browser_preview_console_errors(ctx))
            },
        ))
}

/// Verifies that the caller holds an internal scope and that internal agent collaboration is enabled.
pub(super) fn require_internal_workbench_access(
    session: &McpServerSession,
) -> ToolResult<LocalMcpSettings> {
    if session.scope.is_external() {
        return Err(tool_err(
            "forbidden_scope",
            "Workbench MCP tools are restricted to internal Pamu threads.",
            None,
        ));
    }
    let policy = session.core.policy_provider.local_mcp_settings();
    if !policy.internal_agent_bridge_enabled {
        return Err(tool_err(
            "local_mcp_disabled",
            "Internal agent collaboration is currently disabled in Pamu settings.",
            None,
        ));
    }
    Ok(policy)
}

/// Rejects invalid UUID strings with a stable `invalid_request` tool error.
pub(super) fn parse_uuid_arg(raw: &str, field: &str) -> ToolResult<uuid::Uuid> {
    uuid::Uuid::parse_str(raw.trim()).map_err(|_| {
        tool_err(
            "invalid_request",
            format!("{field} must be a valid UUID string."),
            None,
        )
    })
}

/// Trims an optional argument and rejects missing or whitespace-only values with `invalid_request`.
pub(super) fn require_non_empty_arg<'a>(raw: Option<&'a str>, field: &str) -> ToolResult<&'a str> {
    raw.map(str::trim).filter(|v| !v.is_empty()).ok_or_else(|| {
        tool_err(
            "invalid_request",
            format!("{field} is required and cannot be empty."),
            None,
        )
    })
}

/// Maps `Result<CallToolResponse, Box<CallToolResponse>>` into `CallToolResponse`.
pub(super) fn unwrap_tool_response(res: ToolResult<CallToolResponse>) -> CallToolResponse {
    match res {
        Ok(resp) => resp,
        Err(resp) => *resp,
    }
}
