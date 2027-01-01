//! Three lightweight read-only browser preview perception MCP tools backed by the host-injected
//! `HostToolkitProvider` seam (no frontend viewport bounds required):
//! - `pamu_browser_preview_status`: open preview tabs, active tab ID, URLs, and titles
//! - `pamu_browser_preview_dom_summary`: bounded read-only DOM text summary
//! - `pamu_browser_preview_console_errors`: bounded console and uncaught runtime error log.

use rmcp::{
    ErrorData as McpError,
    handler::server::tool::ToolCallContext,
    model::{CallToolResponse, Tool, ToolAnnotations},
};
use serde::Deserialize;
use serde_json::{Map, Value, json};

use crate::mcp::{
    config::MCP_INSPECT_MAX_BYTES,
    delegate_dispatch::trim_non_empty,
    host_toolkit::{
        MCP_BROWSER_CONSOLE_DEFAULT_LIMIT, MCP_BROWSER_CONSOLE_HARD_LIMIT,
        MCP_BROWSER_DOM_DEFAULT_MAX_CHARS, MCP_BROWSER_DOM_HARD_MAX_CHARS,
    },
    payload::{
        ToolResult, fit_bounded_list_payload, fit_json_object_to_budget, tool_err, tool_ok_json,
        truncate_utf8_bytes,
    },
    schema::object_schema,
    server::McpServerSession,
    workbench::{require_internal_workbench_access, unwrap_tool_response},
};

/// Returns the Antigravity-safe MCP tool descriptor for `pamu_browser_preview_status`.
pub(super) fn browser_preview_status_tool() -> Tool {
    Tool::new(
        "pamu_browser_preview_status",
        "Inspect currently open Pamu built-in browser preview tabs, active tab ID, URLs, and page titles (read-only, no viewport bounds required).",
        object_schema(
            json!({
                "tab_id": {
                    "type": "string",
                    "description": "Optional browser preview tab ID to filter to one specific tab."
                }
            }),
            &[],
        ),
    )
    .with_annotations(
        ToolAnnotations::new()
            .read_only(true)
            .destructive(false)
            .idempotent(true)
            .open_world(false),
    )
}

/// Returns the Antigravity-safe MCP tool descriptor for `pamu_browser_preview_dom_summary`.
pub(super) fn browser_preview_dom_summary_tool() -> Tool {
    Tool::new(
        "pamu_browser_preview_dom_summary",
        "Read a lightweight bounded DOM text summary, document title, readyState, and URL from the active (or specified) Pamu browser preview tab.",
        object_schema(
            json!({
                "tab_id": {
                    "type": "string",
                    "description": "Optional browser preview tab ID. Omit to inspect the most recently active open tab."
                },
                "max_chars": {
                    "type": "integer",
                    "description": "Maximum characters of visible DOM text summary to return (100..=4000, default 2000)."
                }
            }),
            &[],
        ),
    )
    .with_annotations(
        ToolAnnotations::new()
            .read_only(true)
            .destructive(false)
            .idempotent(true)
            .open_world(false),
    )
}

/// Returns the Antigravity-safe MCP tool descriptor for `pamu_browser_preview_console_errors`.
pub(super) fn browser_preview_console_errors_tool() -> Tool {
    Tool::new(
        "pamu_browser_preview_console_errors",
        "Read captured console errors and uncaught page runtime errors from the active (or specified) Pamu browser preview tab.",
        object_schema(
            json!({
                "tab_id": {
                    "type": "string",
                    "description": "Optional browser preview tab ID. Omit to inspect the most recently active open tab."
                },
                "limit": {
                    "type": "integer",
                    "description": "Maximum error entries to return (1..=50, default 20)."
                }
            }),
            &[],
        ),
    )
    .with_annotations(
        ToolAnnotations::new()
            .read_only(true)
            .destructive(false)
            .idempotent(true)
            .open_world(false),
    )
}

/// Deserialized parameters for `pamu_browser_preview_status`.
#[derive(Debug, Deserialize)]
struct BrowserStatusParams {
    #[serde(default)]
    tab_id: Option<String>,
}

/// Deserialized parameters for `pamu_browser_preview_dom_summary`.
#[derive(Debug, Deserialize)]
struct BrowserDomSummaryParams {
    #[serde(default)]
    tab_id: Option<String>,
    #[serde(default)]
    max_chars: Option<usize>,
}

/// Deserialized parameters for `pamu_browser_preview_console_errors`.
#[derive(Debug, Deserialize)]
struct BrowserConsoleErrorsParams {
    #[serde(default)]
    tab_id: Option<String>,
    #[serde(default)]
    limit: Option<usize>,
}

/// Handles `pamu_browser_preview_status` via `McpCore::host_toolkit`.
pub(super) async fn handle_browser_preview_status(
    mut ctx: ToolCallContext<'_, McpServerSession>,
) -> Result<CallToolResponse, McpError> {
    let session = ctx.service;
    let res = dispatch_browser_preview_status(session, ctx.arguments.take()).await;
    Ok(unwrap_tool_response(res))
}

/// Queries open browser preview tabs and formats a bounded status receipt.
async fn dispatch_browser_preview_status(
    session: &McpServerSession,
    raw_args: Option<Map<String, Value>>,
) -> ToolResult<CallToolResponse> {
    let _policy = require_internal_workbench_access(session)?;
    let params: BrowserStatusParams =
        serde_json::from_value(Value::Object(raw_args.unwrap_or_default())).map_err(|err| {
            tool_err(
                "invalid_request",
                format!("Invalid pamu_browser_preview_status parameters: {err}"),
                None,
            )
        })?;
    let tab_filter = trim_non_empty(params.tab_id.as_deref());
    let tabs = session
        .core
        .host_toolkit
        .browser_preview_status(tab_filter)
        .await
        .map_err(|err| tool_err("browser_preview_unavailable", err, None))?;

    let active_tab_id = tabs
        .iter()
        .find(|tab| tab.is_active)
        .map(|tab| tab.tab_id.clone());
    let items: Vec<Value> = tabs
        .into_iter()
        .map(|tab| {
            json!({
                "tab_id": tab.tab_id,
                "url": tab.url,
                "title": tab.title,
                "is_active": tab.is_active,
            })
        })
        .collect();
    let mut obj = Map::new();
    obj.insert(
        "active_tab_id".to_string(),
        active_tab_id.map(Value::String).unwrap_or(Value::Null),
    );
    obj.insert("tab_count".to_string(), Value::from(items.len() as u64));
    obj.insert("items".to_string(), Value::Array(items));
    fit_bounded_list_payload(&mut obj, "items", Some("tab_count"));
    Ok(tool_ok_json(Value::Object(obj)))
}

/// Handles `pamu_browser_preview_dom_summary` via `McpCore::host_toolkit`.
pub(super) async fn handle_browser_preview_dom_summary(
    mut ctx: ToolCallContext<'_, McpServerSession>,
) -> Result<CallToolResponse, McpError> {
    let session = ctx.service;
    let res = dispatch_browser_preview_dom_summary(session, ctx.arguments.take()).await;
    Ok(unwrap_tool_response(res))
}

/// Extracts a read-only DOM text summary bounded to `<= 4000` chars and `<= 8 KiB` JSON.
async fn dispatch_browser_preview_dom_summary(
    session: &McpServerSession,
    raw_args: Option<Map<String, Value>>,
) -> ToolResult<CallToolResponse> {
    let _policy = require_internal_workbench_access(session)?;
    let params: BrowserDomSummaryParams =
        serde_json::from_value(Value::Object(raw_args.unwrap_or_default())).map_err(|err| {
            tool_err(
                "invalid_request",
                format!("Invalid pamu_browser_preview_dom_summary parameters: {err}"),
                None,
            )
        })?;
    let tab_filter = trim_non_empty(params.tab_id.as_deref());
    let max_chars = params
        .max_chars
        .unwrap_or(MCP_BROWSER_DOM_DEFAULT_MAX_CHARS)
        .clamp(100, MCP_BROWSER_DOM_HARD_MAX_CHARS);

    let summary = session
        .core
        .host_toolkit
        .browser_preview_dom_summary(tab_filter, max_chars)
        .await
        .map_err(|err| tool_err("browser_preview_unavailable", err, None))?;

    let mut obj = Map::new();
    obj.insert("tab_id".to_string(), Value::String(summary.tab_id));
    obj.insert("url".to_string(), Value::String(summary.url));
    obj.insert("title".to_string(), Value::String(summary.title));
    obj.insert(
        "ready_state".to_string(),
        Value::String(summary.ready_state),
    );
    obj.insert(
        "text_summary".to_string(),
        Value::String(summary.text_summary),
    );
    obj.insert("truncated".to_string(), Value::Bool(summary.truncated));
    fit_json_object_to_budget(&mut obj, "text_summary", MCP_INSPECT_MAX_BYTES);
    Ok(tool_ok_json(Value::Object(obj)))
}

/// Handles `pamu_browser_preview_console_errors` via `McpCore::host_toolkit`.
pub(super) async fn handle_browser_preview_console_errors(
    mut ctx: ToolCallContext<'_, McpServerSession>,
) -> Result<CallToolResponse, McpError> {
    let session = ctx.service;
    let res = dispatch_browser_preview_console_errors(session, ctx.arguments.take()).await;
    Ok(unwrap_tool_response(res))
}

/// Extracts bounded console and page errors from the target or active browser preview tab.
async fn dispatch_browser_preview_console_errors(
    session: &McpServerSession,
    raw_args: Option<Map<String, Value>>,
) -> ToolResult<CallToolResponse> {
    let _policy = require_internal_workbench_access(session)?;
    let params: BrowserConsoleErrorsParams =
        serde_json::from_value(Value::Object(raw_args.unwrap_or_default())).map_err(|err| {
            tool_err(
                "invalid_request",
                format!("Invalid pamu_browser_preview_console_errors parameters: {err}"),
                None,
            )
        })?;
    let tab_filter = trim_non_empty(params.tab_id.as_deref());
    let limit = params
        .limit
        .unwrap_or(MCP_BROWSER_CONSOLE_DEFAULT_LIMIT)
        .clamp(1, MCP_BROWSER_CONSOLE_HARD_LIMIT);

    let snapshot = session
        .core
        .host_toolkit
        .browser_preview_console_errors(tab_filter, limit)
        .await
        .map_err(|err| tool_err("browser_preview_unavailable", err, None))?;

    let items: Vec<Value> = snapshot
        .errors
        .into_iter()
        .take(limit)
        .map(|entry| {
            json!({
                "level": entry.level,
                "message": truncate_utf8_bytes(&entry.message, 512).0,
                "source": entry.source.as_deref().map(|s| truncate_utf8_bytes(s, 256).0),
                "timestamp_ms": entry.timestamp_ms,
            })
        })
        .collect();
    let mut obj = Map::new();
    obj.insert("tab_id".to_string(), Value::String(snapshot.tab_id));
    obj.insert("url".to_string(), Value::String(snapshot.url));
    obj.insert("error_count".to_string(), Value::from(items.len() as u64));
    obj.insert("truncated".to_string(), Value::Bool(snapshot.truncated));
    obj.insert("items".to_string(), Value::Array(items));
    fit_bounded_list_payload(&mut obj, "items", Some("error_count"));
    Ok(tool_ok_json(Value::Object(obj)))
}
