//! Shared-deadline MCP probe session executor covering `initialize`, paginated `tools/list`,
//! and initial `notifications/tools/list_changed` refresh with guaranteed `clear_tools()` cleanup
//! on timeout and Antigravity schema-incompatibility detection.

use std::{
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};

use rmcp::{
    ClientHandler, RoleClient, ServiceExt,
    model::{ClientConfig, PaginatedRequestParams, Tool},
    service::{NotificationContext, Peer, RunningService},
    transport::IntoTransport,
};
use tokio::{
    sync::Notify,
    time::{Instant, timeout, timeout_at},
};

use crate::{extensions::McpToolSummary, mcp::detect_antigravity_schema_incompatibilities};

/// Maximum number of `tools/list` pages accepted during a single probe to prevent cursor loops.
const MAX_PROBE_TOOL_PAGES: usize = 64;

/// Bounded settle window waiting for an initial `tools/list_changed` notification when a server
/// advertises `tools.listChanged = true` and returns an empty initial tool list.
const INITIAL_LIST_CHANGED_SETTLE: Duration = Duration::from_millis(120);

/// Successful probe output carrying summarized tools and Antigravity schema compatibility status.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(in crate::extensions) struct ProbeOutcome {
    pub tools: Vec<McpToolSummary>,
    pub needs_antigravity_schema_compat: bool,
}

/// Stage-classified failure returned by [`run_shared_deadline_probe`].
#[derive(Debug)]
pub(super) enum ProbeSessionError {
    InitializeTimeout,
    InitializeFailed(String),
    ToolsListTimeout,
    ToolsListFailed(String),
}

/// Mutable accumulator holding tools across paginated `tools/list` pages.
/// Guarantees zero partial tools survive timeout or refresh reset via [`Self::clear_tools`].
#[derive(Default)]
struct ProbeToolAccumulator {
    tools: Vec<Tool>,
}

impl ProbeToolAccumulator {
    /// Clears any partially collected tools (called on timeout, failure, or `list_changed` reset).
    fn clear_tools(&mut self) {
        self.tools.clear();
    }

    /// Appends one page of tools returned by `tools/list`.
    fn extend(&mut self, page: Vec<Tool>) {
        self.tools.extend(page);
    }

    /// Returns whether no tools have been accumulated yet.
    fn is_empty(&self) -> bool {
        self.tools.is_empty()
    }

    /// Consumes the accumulated tools, returning summaries and Antigravity incompatibility status.
    fn finish(self) -> ProbeOutcome {
        let needs_antigravity_schema_compat =
            detect_antigravity_schema_incompatibilities(&self.tools);
        let tools = self
            .tools
            .into_iter()
            .map(|tool| McpToolSummary {
                name: tool.name.into_owned(),
                description: tool.description.map(|d| d.into_owned()),
            })
            .collect();
        ProbeOutcome {
            tools,
            needs_antigravity_schema_compat,
        }
    }
}

/// Lightweight `rmcp::ClientHandler` observing initial `notifications/tools/list_changed` events.
#[derive(Clone, Default)]
struct ProbeClientHandler {
    list_changed: Arc<AtomicBool>,
    list_changed_notify: Arc<Notify>,
}

impl ProbeClientHandler {
    /// Returns and clears whether a `tools/list_changed` notification was observed.
    fn take_list_changed(&self) -> bool {
        self.list_changed.swap(false, Ordering::AcqRel)
    }

    /// Waits up to `wait` (clamped by `deadline`) for an initial `tools/list_changed` notification.
    async fn wait_for_initial_list_changed(&self, deadline: Instant) -> bool {
        let notified = self.list_changed_notify.notified();
        tokio::pin!(notified);
        notified.as_mut().enable();
        if self.take_list_changed() {
            return true;
        }
        let now = Instant::now();
        let Some(remaining) = deadline.checked_duration_since(now) else {
            return false;
        };
        let window = remaining.min(INITIAL_LIST_CHANGED_SETTLE);
        if window.is_zero() {
            return false;
        }
        let _ = timeout(window, notified).await;
        self.take_list_changed()
    }
}

impl ClientHandler for ProbeClientHandler {
    /// Returns default client handshake info for read-only MCP probing.
    fn get_info(&self) -> ClientConfig {
        ClientConfig::default()
    }

    /// Records `notifications/tools/list_changed` so the probe refreshes under the shared deadline.
    fn on_tool_list_changed(
        &self,
        _context: NotificationContext<RoleClient>,
    ) -> impl std::future::Future<Output = ()> + Send + '_ {
        self.list_changed.store(true, Ordering::Release);
        self.list_changed_notify.notify_waiters();
        std::future::ready(())
    }
}

/// Executes `initialize`, paginated `tools/list`, and initial `notifications/tools/list_changed`
/// refresh under a single shared `deadline`, calling `clear_tools()` on timeout or failure.
pub(super) async fn run_shared_deadline_probe<T, E, A>(
    transport: T,
    deadline: Instant,
) -> Result<ProbeOutcome, ProbeSessionError>
where
    T: IntoTransport<RoleClient, E, A>,
    E: std::error::Error + Send + Sync + 'static,
{
    let handler = ProbeClientHandler::default();
    let service: RunningService<RoleClient, ProbeClientHandler> =
        match timeout_at(deadline, handler.clone().serve(transport)).await {
            Err(_) => return Err(ProbeSessionError::InitializeTimeout),
            Ok(Err(err)) => return Err(ProbeSessionError::InitializeFailed(err.to_string())),
            Ok(Ok(service)) => service,
        };

    let advertises_list_changed = service
        .peer_info()
        .and_then(|info| {
            info.capabilities
                .tools
                .as_ref()
                .and_then(|tools| tools.list_changed)
        })
        .unwrap_or(false);

    let mut accumulator = ProbeToolAccumulator::default();
    let outcome = collect_tools_with_initial_refresh(
        service.peer(),
        &handler,
        &mut accumulator,
        advertises_list_changed,
        deadline,
    )
    .await;

    let _ = timeout(Duration::from_secs(2), service.cancel()).await;
    match outcome {
        Ok(()) => Ok(accumulator.finish()),
        Err(err) => {
            accumulator.clear_tools();
            Err(err)
        }
    }
}

/// Fetches all paginated `tools/list` pages and performs one bounded refresh if `list_changed` fires.
async fn collect_tools_with_initial_refresh(
    peer: &Peer<RoleClient>,
    handler: &ProbeClientHandler,
    accumulator: &mut ProbeToolAccumulator,
    advertises_list_changed: bool,
    deadline: Instant,
) -> Result<(), ProbeSessionError> {
    fetch_paginated_tools_before_deadline(peer, accumulator, deadline).await?;

    let needs_refresh = handler.take_list_changed()
        || (advertises_list_changed
            && accumulator.is_empty()
            && handler.wait_for_initial_list_changed(deadline).await);

    if needs_refresh {
        accumulator.clear_tools();
        fetch_paginated_tools_before_deadline(peer, accumulator, deadline).await?;
    }
    Ok(())
}

/// Pages through `tools/list` cursors strictly before `deadline`, clearing partial tools on error.
async fn fetch_paginated_tools_before_deadline(
    peer: &Peer<RoleClient>,
    accumulator: &mut ProbeToolAccumulator,
    deadline: Instant,
) -> Result<(), ProbeSessionError> {
    let mut cursor: Option<String> = None;
    for _ in 0..MAX_PROBE_TOOL_PAGES {
        if Instant::now() >= deadline {
            accumulator.clear_tools();
            return Err(ProbeSessionError::ToolsListTimeout);
        }
        let params = cursor
            .take()
            .map(|next| PaginatedRequestParams::default().with_cursor(Some(next)));
        match timeout_at(deadline, peer.list_tools(params)).await {
            Err(_) => {
                accumulator.clear_tools();
                return Err(ProbeSessionError::ToolsListTimeout);
            }
            Ok(Err(err)) => {
                accumulator.clear_tools();
                return Err(ProbeSessionError::ToolsListFailed(err.to_string()));
            }
            Ok(Ok(result)) => {
                accumulator.extend(result.tools);
                match result.next_cursor {
                    Some(next) if !next.is_empty() => cursor = Some(next),
                    _ => return Ok(()),
                }
            }
        }
    }
    accumulator.clear_tools();
    Err(ProbeSessionError::ToolsListFailed(format!(
        "External MCP 'tools/list' exceeded {MAX_PROBE_TOOL_PAGES}-page pagination limit"
    )))
}
