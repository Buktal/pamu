//! Unified External MCP Control Plane (`ExternalMcpRouter`) lifecycle and pool management.
//!
//! Coordinates pooled upstream MCP connections, per-session loopback endpoints protected by
//! ephemeral Bearer tokens, 4-way probe concurrency capping, millisecond revocation & process
//! tree reclamation, live status overlays, and redacted diagnostic snapshots.

use std::{
    collections::{HashMap, HashSet},
    path::{Path, PathBuf},
    sync::{
        Arc, RwLock as StdRwLock,
        atomic::{AtomicUsize, Ordering},
    },
    time::{Duration, Instant},
};

use pamu_provider_api::{
    EXTERNAL_MCP_PING_TIMEOUT_MS, EXTERNAL_MCP_PROBE_MAX_CONCURRENCY,
    EXTERNAL_MCP_PROBE_TIMEOUT_MS, ExternalMcpResolver, ExternalMcpTransportKind,
    InjectedMcpRouterEndpoint,
};
use serde::{Deserialize, Serialize};
use tokio::sync::{Mutex, Semaphore, broadcast};
use uuid::Uuid;

use crate::extensions::{
    ExternalMcpExitSummaryProvider, McpFailureDiagnostic, McpProbeResult, McpServerSource,
    McpServerState, McpServerStatus, McpToolSummary, WorkspaceMcpDeclaration,
};

use super::{
    downstream::{DownstreamRpcHandler, LoopbackMcpServer, materialize_stdio_bridge_script},
    rpc::{hydrated_transport_kind, resolve_server_for_connect},
    upstream::{PooledToolSpec, UpstreamMcpClient},
};

/// Pool key uniquely identifying one upstream MCP runtime instance by server ID and execution root.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub(super) struct UpstreamPoolKey {
    pub(super) server_id: String,
    pub(super) execution_root_key: String,
}

/// Authorized server specification attached to a downstream provider session.
#[derive(Clone)]
pub struct AuthorizedSessionMcpServer {
    pub server_id: String,
    pub server_name: String,
    pub source: McpServerSource,
    pub config_digest: String,
    pub workspace_declaration: Option<WorkspaceMcpDeclaration>,
}

/// Live or failed runtime entry cached in the router pool for one `(server_id, execution_root_key)`.
pub(super) struct PooledUpstreamEntry {
    pub(super) server_id: String,
    pub(super) server_name: String,
    pub(super) transport_kind: ExternalMcpTransportKind,
    pub(super) status: McpServerStatus,
    pub(super) client: Option<Arc<UpstreamMcpClient>>,
    pub(super) tools: Vec<PooledToolSpec>,
    pub(super) last_diagnostic: Option<McpFailureDiagnostic>,
    pub(super) config_digest: String,
}

/// Active downstream session binding keyed by its random ephemeral Bearer token.
pub(super) struct SessionRouterBinding {
    pub(super) thread_id: Option<Uuid>,
    pub(super) workspace_id: Option<Uuid>,
    pub(super) execution_root: Option<PathBuf>,
    pub(super) execution_root_key: String,
    pub(super) servers: HashMap<String, AuthorizedSessionMcpServer>,
    pub(super) revoked: bool,
}

/// Secret-free diagnostic snapshot of one external MCP server for `external_mcp.redacted.json`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiagnosticExternalMcpSnapshot {
    pub server_id: String,
    pub server_name: String,
    pub transport_kind: ExternalMcpTransportKind,
    pub status: McpServerStatus,
    pub tool_count: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_diagnostic: Option<McpFailureDiagnostic>,
}

/// Unified host-side external MCP router owned by `AgentRuntime`.
pub struct ExternalMcpRouter {
    resolver: StdRwLock<Arc<dyn ExternalMcpResolver>>,
    probe_semaphore: Arc<Semaphore>,
    pub(super) pool: Mutex<HashMap<UpstreamPoolKey, PooledUpstreamEntry>>,
    pub(super) sessions: StdRwLock<HashMap<String, SessionRouterBinding>>,
    pub(super) in_flight_calls:
        Arc<std::sync::Mutex<HashMap<String, crate::model::ActiveMcpToolCallSummary>>>,
    server: Mutex<Option<LoopbackMcpServer>>,
    list_changed_tx: broadcast::Sender<String>,
    active_count: AtomicUsize,
}

impl ExternalMcpRouter {
    /// Creates a new router backed by `resolver` with global probe concurrency capped at 4.
    pub fn new(resolver: Arc<dyn ExternalMcpResolver>) -> Arc<Self> {
        let (list_changed_tx, _) = broadcast::channel(64);
        Arc::new(Self {
            resolver: StdRwLock::new(resolver),
            probe_semaphore: Arc::new(Semaphore::new(EXTERNAL_MCP_PROBE_MAX_CONCURRENCY)),
            pool: Mutex::new(HashMap::new()),
            sessions: StdRwLock::new(HashMap::new()),
            in_flight_calls: Arc::new(std::sync::Mutex::new(HashMap::new())),
            server: Mutex::new(None),
            list_changed_tx,
            active_count: AtomicUsize::new(0),
        })
    }

    /// Replaces the `ExternalMcpResolver` used for in-memory secret hydration and redaction.
    pub fn set_resolver(&self, resolver: Arc<dyn ExternalMcpResolver>) {
        let mut guard = self
            .resolver
            .write()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        *guard = resolver;
    }

    /// Returns a cloned handle to the current `ExternalMcpResolver`.
    pub fn resolver(&self) -> Arc<dyn ExternalMcpResolver> {
        self.resolver
            .read()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone()
    }

    /// Ensures the loopback `127.0.0.1` Streamable HTTP server is bound and returns its `/mcp` URL.
    pub async fn ensure_loopback_url(self: &Arc<Self>) -> Result<String, String> {
        let mut guard = self.server.lock().await;
        if let Some(existing) = guard.as_ref() {
            return Ok(existing.mcp_url());
        }
        let handler: Arc<dyn DownstreamRpcHandler> = self.clone();
        let started = LoopbackMcpServer::start(handler, self.list_changed_tx.clone()).await?;
        let url = started.mcp_url();
        *guard = Some(started);
        Ok(url)
    }

    /// Registers or updates a per-session random ephemeral Bearer token scoped strictly to `allowed_servers`.
    /// Reuses an existing active token for the same `(thread_id, execution_root_key)` in-place so repeated
    /// turns never leak tokens and newly enabled/added servers take effect immediately.
    /// Returns `Ok(None)` when `allowed_servers` is empty so untrusted workspaces receive no endpoint.
    pub async fn open_session_endpoint(
        self: &Arc<Self>,
        thread_id: Option<Uuid>,
        workspace_id: Option<Uuid>,
        execution_root: Option<PathBuf>,
        execution_root_key: String,
        allowed_servers: Vec<AuthorizedSessionMcpServer>,
    ) -> Result<Option<InjectedMcpRouterEndpoint>, String> {
        if allowed_servers.is_empty() {
            if let Some(tid) = thread_id {
                let mut sessions = self
                    .sessions
                    .write()
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                sessions.retain(|_, b| b.thread_id != Some(tid));
            }
            return Ok(None);
        }
        let url = self.ensure_loopback_url().await?;
        let mut servers = HashMap::new();
        for item in allowed_servers {
            servers.insert(item.server_id.clone(), item);
        }

        let token = {
            let mut sessions = self
                .sessions
                .write()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            let reusable_token = thread_id.and_then(|tid| {
                sessions
                    .iter()
                    .find(|(_, b)| {
                        !b.revoked
                            && b.thread_id == Some(tid)
                            && b.execution_root_key == execution_root_key
                    })
                    .map(|(tok, _)| tok.clone())
            });

            if let Some(existing_tok) = reusable_token {
                if let Some(binding) = sessions.get_mut(&existing_tok) {
                    let prev_keys: HashSet<&str> =
                        binding.servers.keys().map(String::as_str).collect();
                    let next_keys: HashSet<&str> = servers.keys().map(String::as_str).collect();
                    let changed = prev_keys != next_keys;
                    binding.servers = servers;
                    if changed {
                        let _ = self.list_changed_tx.send(existing_tok.clone());
                    }
                }
                existing_tok
            } else {
                // Purge any stale/revoked binding previously owned by this thread before inserting.
                if let Some(tid) = thread_id {
                    sessions.retain(|_, b| b.thread_id != Some(tid));
                }
                let fresh = format!("{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple());
                sessions.insert(
                    fresh.clone(),
                    SessionRouterBinding {
                        thread_id,
                        workspace_id,
                        execution_root,
                        execution_root_key,
                        servers,
                        revoked: false,
                    },
                );
                fresh
            }
        };
        let (stdio_cmd, stdio_args) = match materialize_stdio_bridge_script() {
            Ok(path) => (
                Some("node".into()),
                vec![path.to_string_lossy().into_owned()],
            ),
            Err(_) => (None, Vec::new()),
        };
        Ok(Some(InjectedMcpRouterEndpoint {
            server_name: "pamu".into(),
            url,
            bearer_token: token,
            stdio_bridge_command: stdio_cmd,
            stdio_bridge_args: stdio_args,
        }))
    }

    /// Subscribes to `notifications/tools/list_changed` broadcast signals (used in tests & SSE).
    pub fn subscribe_list_changed(&self) -> broadcast::Receiver<String> {
        self.list_changed_tx.subscribe()
    }

    /// Immediately revokes matching workspace MCP servers across active sessions, broadcasts
    /// `notifications/tools/list_changed`, and terminates unreferenced upstream `stdio` trees.
    pub async fn revoke_workspace_servers(&self, workspace_id: Uuid, item_key: Option<&str>) {
        let target_server_id = item_key.map(|k| format!("workspace:{k}"));
        {
            let mut sessions = self
                .sessions
                .write()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            for (token, binding) in sessions.iter_mut() {
                if binding.workspace_id != Some(workspace_id) {
                    continue;
                }
                let before = binding.servers.len();
                match target_server_id.as_deref() {
                    Some(id) => {
                        binding.servers.remove(id);
                    }
                    None => {
                        binding
                            .servers
                            .retain(|_, srv| srv.source != McpServerSource::WorkspaceDeclaration);
                    }
                }
                if binding.servers.len() != before {
                    if binding.servers.is_empty() {
                        binding.revoked = true;
                    }
                    let _ = self.list_changed_tx.send(token.clone());
                }
            }
        }
        self.reclaim_unreferenced_upstreams(target_server_id.as_deref(), true)
            .await;
    }

    /// Immediately disables one server (`server_id`) across sessions (optionally scoped to one
    /// workspace), broadcasts `notifications/tools/list_changed`, and reclaims unreferenced trees.
    pub async fn disable_server(&self, workspace_id: Option<Uuid>, server_id: &str) {
        let workspace_prefixed = format!("workspace:{server_id}");
        {
            let mut sessions = self
                .sessions
                .write()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            for (token, binding) in sessions.iter_mut() {
                if let Some(ws_id) = workspace_id
                    && binding.workspace_id != Some(ws_id)
                {
                    continue;
                }
                let removed_direct = binding.servers.remove(server_id).is_some();
                let removed_ws = binding.servers.remove(&workspace_prefixed).is_some();
                if removed_direct || removed_ws {
                    if binding.servers.is_empty() {
                        binding.revoked = true;
                    }
                    let _ = self.list_changed_tx.send(token.clone());
                }
            }
        }
        self.reclaim_unreferenced_upstreams(Some(server_id), false)
            .await;
        self.reclaim_unreferenced_upstreams(Some(&workspace_prefixed), false)
            .await;
    }

    /// Explicitly probes an authorized and enabled server under the global 4-way concurrency cap.
    /// Runs a 5s `ping` if already connected, or a 30s staged connect/`initialize`/`tools/list`.
    pub async fn probe_server(
        &self,
        server_id: &str,
        execution_root: Option<&Path>,
        execution_root_key: &str,
        workspace_decl: Option<&WorkspaceMcpDeclaration>,
    ) -> McpProbeResult {
        let _permit = self
            .probe_semaphore
            .acquire()
            .await
            .expect("probe semaphore stays open");
        let started = Instant::now();
        let resolver = self.resolver();
        let pool_key = UpstreamPoolKey {
            server_id: server_id.to_string(),
            execution_root_key: execution_root_key.to_string(),
        };

        // Fast path: if already connected, run a 5s `ping` liveness check.
        let existing_client = {
            let pool = self.pool.lock().await;
            pool.get(&pool_key)
                .filter(|entry| entry.status == McpServerStatus::Connected)
                .and_then(|entry| {
                    let summaries: Vec<McpToolSummary> =
                        entry.tools.iter().map(|t| t.summary.clone()).collect();
                    entry.client.clone().map(|c| (c, summaries))
                })
        };
        if let Some((client, tools)) = existing_client {
            return self
                .probe_connected_client(
                    &pool_key,
                    server_id,
                    client,
                    tools,
                    resolver.as_ref(),
                    started,
                )
                .await;
        }

        self.probe_cold_server(
            pool_key,
            server_id,
            execution_root,
            workspace_decl,
            resolver.as_ref(),
            started,
        )
        .await
    }

    /// Executes the 5s `ping` fast-path for an already-connected pooled upstream client.
    async fn probe_connected_client(
        &self,
        pool_key: &UpstreamPoolKey,
        server_id: &str,
        client: Arc<UpstreamMcpClient>,
        tools: Vec<McpToolSummary>,
        resolver: &dyn ExternalMcpResolver,
        started: Instant,
    ) -> McpProbeResult {
        let ping_budget = Duration::from_millis(EXTERNAL_MCP_PING_TIMEOUT_MS);
        match client.ping(ping_budget, resolver).await {
            Ok(()) => McpProbeResult {
                server_id: server_id.to_string(),
                status: McpServerStatus::Connected,
                tool_count: tools.len(),
                tools,
                latency_ms: started.elapsed().as_millis() as u64,
                diagnostic: None,
            },
            Err(diag) => {
                client.close().await;
                self.record_pool_failure(
                    pool_key,
                    server_id,
                    ExternalMcpTransportKind::Stdio,
                    diag.clone(),
                )
                .await;
                failed_probe_result(server_id, started, diag)
            }
        }
    }

    /// Executes the 30s cold-start staged connect, `initialize`, and `tools/list` probe.
    async fn probe_cold_server(
        &self,
        pool_key: UpstreamPoolKey,
        server_id: &str,
        execution_root: Option<&Path>,
        workspace_decl: Option<&WorkspaceMcpDeclaration>,
        resolver: &dyn ExternalMcpResolver,
        started: Instant,
    ) -> McpProbeResult {
        let resolved = match resolve_server_for_connect(server_id, workspace_decl, resolver) {
            Ok(server) => server,
            Err(diag) => {
                self.record_pool_failure(
                    &pool_key,
                    server_id,
                    ExternalMcpTransportKind::Stdio,
                    diag.clone(),
                )
                .await;
                return failed_probe_result(server_id, started, diag);
            }
        };

        let transport_kind = hydrated_transport_kind(&resolved.transport);
        let probe_budget = Duration::from_millis(EXTERNAL_MCP_PROBE_TIMEOUT_MS);
        let client =
            match UpstreamMcpClient::connect(&resolved, execution_root, resolver, probe_budget)
                .await
            {
                Ok(client) => Arc::new(client),
                Err(diag) => {
                    self.record_pool_failure(
                        &pool_key,
                        &resolved.name,
                        transport_kind,
                        diag.clone(),
                    )
                    .await;
                    return failed_probe_result(server_id, started, diag);
                }
            };

        let remaining = probe_budget
            .saturating_sub(started.elapsed())
            .max(Duration::from_secs(1));
        match client.list_tools(remaining, resolver).await {
            Ok(tools) => {
                let count = tools.len();
                let summaries: Vec<McpToolSummary> =
                    tools.iter().map(|t| t.summary.clone()).collect();
                self.store_connected_entry(
                    pool_key,
                    server_id.to_string(),
                    resolved.name,
                    transport_kind,
                    Arc::clone(&client),
                    tools,
                    workspace_decl
                        .map(|d| d.declaration_digest.clone())
                        .unwrap_or_default(),
                )
                .await;
                McpProbeResult {
                    server_id: server_id.to_string(),
                    status: McpServerStatus::Connected,
                    tool_count: count,
                    tools: summaries,
                    latency_ms: started.elapsed().as_millis() as u64,
                    diagnostic: None,
                }
            }
            Err(diag) => {
                client.close().await;
                self.record_pool_failure(&pool_key, &resolved.name, transport_kind, diag.clone())
                    .await;
                failed_probe_result(server_id, started, diag)
            }
        }
    }

    /// Overlays live cached connection statuses, tools, and failure diagnostics onto passive
    /// `McpServerState` rows without ever spawning disconnected, untrusted, or disabled servers.
    pub async fn overlay_live_states(
        &self,
        execution_root_key: &str,
        states: &mut [McpServerState],
    ) {
        let pool = self.pool.lock().await;
        for state in states.iter_mut() {
            if state.status == McpServerStatus::Untrusted
                || state.status == McpServerStatus::Disabled
            {
                continue;
            }
            let key = UpstreamPoolKey {
                server_id: state.id.clone(),
                execution_root_key: execution_root_key.to_string(),
            };
            let entry = pool.get(&key).or_else(|| {
                // Fall back to global-scoped probe entry for user servers probed from User Global view.
                pool.get(&UpstreamPoolKey {
                    server_id: state.id.clone(),
                    execution_root_key: String::new(),
                })
            });
            if let Some(cached) = entry {
                state.status = cached.status;
                if cached.status == McpServerStatus::Connected {
                    state.tool_count = Some(cached.tools.len());
                    state.tools = cached.tools.iter().map(|t| t.summary.clone()).collect();
                    state.last_diagnostic = None;
                } else if cached.status == McpServerStatus::Failed {
                    state.last_diagnostic = cached.last_diagnostic.clone();
                }
            }
        }
    }

    /// Returns secret-free diagnostic snapshots of pooled external MCP servers for bundle export.
    pub async fn diagnostic_snapshots(&self) -> Vec<DiagnosticExternalMcpSnapshot> {
        let pool = self.pool.lock().await;
        let mut out: Vec<DiagnosticExternalMcpSnapshot> = pool
            .values()
            .map(|entry| DiagnosticExternalMcpSnapshot {
                server_id: entry.server_id.clone(),
                server_name: entry.server_name.clone(),
                transport_kind: entry.transport_kind,
                status: entry.status,
                tool_count: entry.tools.len(),
                last_diagnostic: entry.last_diagnostic.clone(),
            })
            .collect();
        out.sort_by(|a, b| a.server_id.cmp(&b.server_id));
        out
    }

    /// Returns the OS PID of a live pooled stdio server (used by tests to verify zero orphans).
    pub async fn live_stdio_pid(&self, server_id: &str, execution_root_key: &str) -> Option<u32> {
        let client = {
            let pool = self.pool.lock().await;
            pool.get(&UpstreamPoolKey {
                server_id: server_id.to_string(),
                execution_root_key: execution_root_key.to_string(),
            })
            .and_then(|entry| entry.client.clone())
        }?;
        client.stdio_pid().await
    }

    /// Shuts down the loopback server, revokes all sessions, and terminates all upstream trees.
    pub async fn shutdown(&self) {
        {
            let mut sessions = self
                .sessions
                .write()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            sessions.clear();
        }
        if let Some(server) = self.server.lock().await.take() {
            server.shutdown();
        }
        let clients: Vec<Arc<UpstreamMcpClient>> = {
            let mut pool = self.pool.lock().await;
            pool.drain().filter_map(|(_, entry)| entry.client).collect()
        };
        for client in clients {
            client.close().await;
        }
        self.active_count.store(0, Ordering::Release);
    }

    /// Stores a connected upstream client in the pool and updates the live count metric.
    #[allow(clippy::too_many_arguments)]
    pub(super) async fn store_connected_entry(
        &self,
        key: UpstreamPoolKey,
        server_id: String,
        server_name: String,
        transport_kind: ExternalMcpTransportKind,
        client: Arc<UpstreamMcpClient>,
        tools: Vec<PooledToolSpec>,
        config_digest: String,
    ) {
        let replaced = {
            let mut pool = self.pool.lock().await;
            let prev = pool.insert(
                key,
                PooledUpstreamEntry {
                    server_id,
                    server_name,
                    transport_kind,
                    status: McpServerStatus::Connected,
                    client: Some(client),
                    tools,
                    last_diagnostic: None,
                    config_digest,
                },
            );
            let live = pool
                .values()
                .filter(|e| e.status == McpServerStatus::Connected && e.client.is_some())
                .count();
            self.active_count.store(live, Ordering::Release);
            prev.and_then(|e| e.client)
        };
        if let Some(old) = replaced {
            old.close().await;
        }
    }

    /// Records a failed diagnostic in the pool and updates live count.
    pub(super) async fn record_pool_failure(
        &self,
        key: &UpstreamPoolKey,
        server_name: &str,
        transport_kind: ExternalMcpTransportKind,
        diagnostic: McpFailureDiagnostic,
    ) {
        let replaced = {
            let mut pool = self.pool.lock().await;
            let prev = pool.insert(
                key.clone(),
                PooledUpstreamEntry {
                    server_id: key.server_id.clone(),
                    server_name: server_name.to_string(),
                    transport_kind,
                    status: McpServerStatus::Failed,
                    client: None,
                    tools: Vec::new(),
                    last_diagnostic: Some(diagnostic),
                    config_digest: String::new(),
                },
            );
            let live = pool
                .values()
                .filter(|e| e.status == McpServerStatus::Connected && e.client.is_some())
                .count();
            self.active_count.store(live, Ordering::Release);
            prev.and_then(|e| e.client)
        };
        if let Some(old) = replaced {
            old.close().await;
        }
    }

    /// Terminates and removes pooled upstream entries no longer referenced by any active session
    /// for the same `(server_id, execution_root_key)`.
    async fn reclaim_unreferenced_upstreams(
        &self,
        target_server_id: Option<&str>,
        workspace_only: bool,
    ) {
        let still_referenced: HashSet<UpstreamPoolKey> = {
            let sessions = self
                .sessions
                .read()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            let mut set = HashSet::new();
            for binding in sessions.values() {
                if binding.revoked {
                    continue;
                }
                for id in binding.servers.keys() {
                    set.insert(UpstreamPoolKey {
                        server_id: id.clone(),
                        execution_root_key: binding.execution_root_key.clone(),
                    });
                }
            }
            set
        };

        let to_close: Vec<Arc<UpstreamMcpClient>> = {
            let mut pool = self.pool.lock().await;
            let keys_to_remove: Vec<UpstreamPoolKey> = pool
                .keys()
                .filter(|key| {
                    if still_referenced.contains(*key) {
                        return false;
                    }
                    if let Some(target) = target_server_id {
                        return key.server_id == target;
                    }
                    if workspace_only {
                        return key.server_id.starts_with("workspace:");
                    }
                    true
                })
                .cloned()
                .collect();
            let mut clients = Vec::new();
            for key in keys_to_remove {
                if let Some(entry) = pool.remove(&key)
                    && let Some(client) = entry.client
                {
                    clients.push(client);
                }
            }
            let live = pool
                .values()
                .filter(|e| e.status == McpServerStatus::Connected && e.client.is_some())
                .count();
            self.active_count.store(live, Ordering::Release);
            clients
        };

        for client in to_close {
            client.close().await;
        }
    }
}

impl ExternalMcpExitSummaryProvider for ExternalMcpRouter {
    /// Returns the number of currently live connected upstream external MCP servers.
    fn active_mcp_servers(&self) -> usize {
        self.active_count.load(Ordering::Acquire)
    }

    /// Returns a deterministically sorted snapshot of all currently in-flight external MCP tool calls.
    fn active_mcp_tool_calls(&self) -> Vec<crate::model::ActiveMcpToolCallSummary> {
        let mut items: Vec<_> = self
            .in_flight_calls
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .values()
            .cloned()
            .collect();
        items.sort_by(|a, b| a.call_id.cmp(&b.call_id));
        items
    }
}

/// Constructs a failed `McpProbeResult` with zero tools and recorded latency.
fn failed_probe_result(
    server_id: &str,
    started: Instant,
    diagnostic: McpFailureDiagnostic,
) -> McpProbeResult {
    McpProbeResult {
        server_id: server_id.to_string(),
        status: McpServerStatus::Failed,
        tool_count: 0,
        tools: Vec::new(),
        latency_ms: started.elapsed().as_millis() as u64,
        diagnostic: Some(diagnostic),
    }
}
