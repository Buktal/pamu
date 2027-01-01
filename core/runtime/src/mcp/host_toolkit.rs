//! Host-independent trait seams connecting `pamu-agent-runtime` to desktop host capabilities:
//! - `HostToolkitProvider`: lightweight read-only browser preview perception (URL, DOM text
//!   summary, console errors) without requiring frontend viewport bounds or coupling to Tauri.
//! - `InternalMcpBridge`: lazy Listener A provisioning and instant per-thread Bearer token
//!   revocation plus anti-recursion Pamu-self outbound MCP detection.

use std::{future::Future, pin::Pin};

use pamu_provider_api::{
    HydratedExternalMcpTransport, INTERNAL_MCP_TOKEN_PREFIX, PAMU_MCP_SUBCOMMAND, PermissionMode,
    ResolvedExternalMcpServer,
};
pub use pamu_provider_api::{INTERNAL_PAMU_MCP_SERVER_ID, INTERNAL_PAMU_MCP_SERVER_NAME};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::mcp::config::McpInvocationScope;

/// Default maximum character count returned by `pamu_browser_preview_dom_summary`.
pub const MCP_BROWSER_DOM_DEFAULT_MAX_CHARS: usize = 2_000;

/// Hard upper bound on `max_chars` accepted by `pamu_browser_preview_dom_summary`.
pub const MCP_BROWSER_DOM_HARD_MAX_CHARS: usize = 4_000;

/// Default maximum console error entries returned by `pamu_browser_preview_console_errors`.
pub const MCP_BROWSER_CONSOLE_DEFAULT_LIMIT: usize = 20;

/// Hard upper bound on `limit` accepted by `pamu_browser_preview_console_errors`.
pub const MCP_BROWSER_CONSOLE_HARD_LIMIT: usize = 50;

/// Read-only metadata snapshot for one open native browser preview tab.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct BrowserPreviewTabInfo {
    pub tab_id: String,
    pub url: String,
    pub title: Option<String>,
    pub is_active: bool,
}

/// Lightweight read-only DOM text summary captured from a live browser preview WebView.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct BrowserPreviewDomSummary {
    pub tab_id: String,
    pub url: String,
    pub title: String,
    pub ready_state: String,
    pub text_summary: String,
    pub truncated: bool,
}

/// One bounded console or uncaught runtime error entry captured from a browser preview WebView.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct BrowserPreviewConsoleError {
    pub level: String,
    pub message: String,
    pub source: Option<String>,
    pub timestamp_ms: Option<i64>,
}

/// Read-only console error snapshot captured from a live browser preview WebView.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct BrowserPreviewConsoleErrorsSnapshot {
    pub tab_id: String,
    pub url: String,
    pub errors: Vec<BrowserPreviewConsoleError>,
    pub truncated: bool,
}

/// Host-injected trait seam providing lightweight read-only workbench perception (browser preview
/// URL, DOM text summary, and console errors) without requiring frontend viewport bounds.
pub trait HostToolkitProvider: Send + Sync {
    /// Lists open browser preview tabs and their current URLs without requiring viewport bounds.
    fn browser_preview_status<'a>(
        &'a self,
        tab_id: Option<&'a str>,
    ) -> Pin<Box<dyn Future<Output = Result<Vec<BrowserPreviewTabInfo>, String>> + Send + 'a>>;

    /// Extracts a bounded read-only DOM text summary from the target or most recently active tab.
    fn browser_preview_dom_summary<'a>(
        &'a self,
        tab_id: Option<&'a str>,
        max_chars: usize,
    ) -> Pin<Box<dyn Future<Output = Result<BrowserPreviewDomSummary, String>> + Send + 'a>>;

    /// Reads captured console and page runtime errors from the target or most recently active tab.
    fn browser_preview_console_errors<'a>(
        &'a self,
        tab_id: Option<&'a str>,
        limit: usize,
    ) -> Pin<
        Box<dyn Future<Output = Result<BrowserPreviewConsoleErrorsSnapshot, String>> + Send + 'a>,
    >;
}

/// Default headless `HostToolkitProvider` reporting no open browser preview tabs.
#[derive(Default)]
pub struct NoopHostToolkitProvider;

impl HostToolkitProvider for NoopHostToolkitProvider {
    /// Returns an empty browser preview tab list when no desktop host WebView manager is attached.
    fn browser_preview_status<'a>(
        &'a self,
        _tab_id: Option<&'a str>,
    ) -> Pin<Box<dyn Future<Output = Result<Vec<BrowserPreviewTabInfo>, String>> + Send + 'a>> {
        Box::pin(async { Ok(Vec::new()) })
    }

    /// Reports that no browser preview tab is open in headless mode.
    fn browser_preview_dom_summary<'a>(
        &'a self,
        _tab_id: Option<&'a str>,
        _max_chars: usize,
    ) -> Pin<Box<dyn Future<Output = Result<BrowserPreviewDomSummary, String>> + Send + 'a>> {
        Box::pin(async { Err("No browser preview tab is currently open in Pamu.".to_string()) })
    }

    /// Reports that no browser preview tab is open in headless mode.
    fn browser_preview_console_errors<'a>(
        &'a self,
        _tab_id: Option<&'a str>,
        _limit: usize,
    ) -> Pin<
        Box<dyn Future<Output = Result<BrowserPreviewConsoleErrorsSnapshot, String>> + Send + 'a>,
    > {
        Box::pin(async { Err("No browser preview tab is currently open in Pamu.".to_string()) })
    }
}

/// Host seam provisioning lazy internal loopback Listener A bindings and instant per-thread
/// token/session revocation without coupling `pamu-agent-runtime` to HTTP transports or Tauri.
pub trait InternalMcpBridge: Send + Sync {
    /// Returns whether internal agent collaboration is currently enabled in live host policy.
    fn is_internal_bridge_enabled(&self) -> bool;

    /// Returns whether `thread_id` still holds a non-expired internal token matching `ceiling`.
    fn has_active_token(&self, thread_id: Uuid, ceiling: PermissionMode) -> bool;

    /// Lazily starts Listener A if needed and mints a fresh per-thread Bearer token bound to `scope`.
    /// Returns `Ok(None)` when internal collaboration is disabled or `scope` is ineligible.
    fn provision_for_thread<'a>(
        &'a self,
        scope: McpInvocationScope,
    ) -> Pin<Box<dyn Future<Output = Result<Option<ResolvedExternalMcpServer>, String>> + Send + 'a>>;

    /// Immediately revokes any internal Bearer token and closes all active Listener A sessions
    /// and stateless calls belonging to `thread_id`.
    fn revoke_for_thread(&self, thread_id: Uuid);

    /// Returns true if `server` targets Pamu's own Listener A or Listener B endpoint so subagent
    /// stripping removes both internal bindings and manually configured self-loops.
    fn matches_local_mcp_endpoint(&self, _server: &ResolvedExternalMcpServer) -> bool {
        false
    }

    /// Lazily starts Listener A and returns an outbound OAuth 2.1 gateway server descriptor
    /// (`http://127.0.0.1:<port>/mcp/up/<server_id>` with a scoped gateway Bearer token) for
    /// user-managed OAuth external MCP servers. Returns `Ok(None)` when unavailable.
    fn provision_oauth_gateway_server<'a>(
        &'a self,
        _server_id: &'a str,
        _antigravity_compat: bool,
    ) -> Pin<Box<dyn Future<Output = Result<Option<ResolvedExternalMcpServer>, String>> + Send + 'a>>
    {
        Box::pin(async { Ok(None) })
    }
}

/// Returns whether an outbound MCP server descriptor represents Pamu itself and must be stripped
/// from internal subagent sessions to enforce recursion depth <= 1.
pub fn is_pamu_self_mcp_server(server: &ResolvedExternalMcpServer) -> bool {
    if server.id == INTERNAL_PAMU_MCP_SERVER_ID
        || server
            .name
            .eq_ignore_ascii_case(INTERNAL_PAMU_MCP_SERVER_NAME)
    {
        return true;
    }
    match &server.transport {
        HydratedExternalMcpTransport::Stdio { command, args, .. } => {
            let cmd_stem = std::path::Path::new(command)
                .file_stem()
                .and_then(|s| s.to_str())
                .unwrap_or(command);
            cmd_stem.eq_ignore_ascii_case("pamu")
                && args
                    .first()
                    .is_some_and(|arg| arg.trim() == PAMU_MCP_SUBCOMMAND)
        }
        HydratedExternalMcpTransport::StreamableHttp(remote)
        | HydratedExternalMcpTransport::Sse(remote) => {
            remote
                .bearer_token
                .as_deref()
                .is_some_and(|tok| tok.starts_with(INTERNAL_MCP_TOKEN_PREFIX))
                || remote.headers.iter().any(|(name, value)| {
                    name.eq_ignore_ascii_case("authorization")
                        && value.contains(INTERNAL_MCP_TOKEN_PREFIX)
                })
        }
    }
}
