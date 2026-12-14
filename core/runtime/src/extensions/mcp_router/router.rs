//! On-demand external MCP probe coordinator (`ExternalMcpRouter`) and secret-free probe cache.
//!
//! Coordinates explicit user-triggered connectivity probes under the global 4-way concurrency cap
//! (`EXTERNAL_MCP_PROBE_MAX_CONCURRENCY`) and 30-second budget (`EXTERNAL_MCP_PROBE_TIMEOUT_MS`),
//! caches secret-free probe status/tool/diagnostic overlays for Settings views and diagnostic
//! bundles, and invalidates cached entries immediately on trust revocation or disable.

use std::{
    collections::HashMap,
    path::Path,
    sync::{Arc, RwLock as StdRwLock},
    time::{Duration, Instant},
};

use pamu_provider_api::{
    EXTERNAL_MCP_PROBE_MAX_CONCURRENCY, EXTERNAL_MCP_PROBE_TIMEOUT_MS, ExternalMcpResolver,
    ExternalMcpTransportKind,
};
use serde::{Deserialize, Serialize};
use tokio::sync::{Mutex, Semaphore};
use uuid::Uuid;

use crate::extensions::{
    ExternalMcpExitSummaryProvider, McpFailureDiagnostic, McpProbeResult, McpServerState,
    McpServerStatus, McpToolSummary, WorkspaceMcpDeclaration,
};

use super::probe::{hydrated_transport_kind, probe_server_with_rmcp, resolve_server_for_connect};

/// Cache key uniquely identifying one probed MCP server within an execution root scope.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
struct ProbeCacheKey {
    server_id: String,
    execution_root_key: String,
}

/// Maximum number of secret-free probe cache entries retained across workspaces and servers.
const MAX_MCP_PROBE_CACHE_ENTRIES: usize = 256;

/// Secret-free cached outcome of the most recent explicit probe for one server.
struct CachedProbeEntry {
    workspace_id: Option<Uuid>,
    server_id: String,
    server_name: String,
    transport_kind: ExternalMcpTransportKind,
    status: McpServerStatus,
    tools: Vec<McpToolSummary>,
    last_diagnostic: Option<McpFailureDiagnostic>,
    updated_at: Instant,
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

/// Host-side external MCP probe coordinator owned by `AgentRuntime`.
/// Never binds any local HTTP port or keeps resident upstream MCP processes alive.
pub struct ExternalMcpRouter {
    resolver: StdRwLock<Arc<dyn ExternalMcpResolver>>,
    probe_semaphore: Arc<Semaphore>,
    cache: Mutex<HashMap<ProbeCacheKey, CachedProbeEntry>>,
}

impl ExternalMcpRouter {
    /// Creates a new probe coordinator backed by `resolver` with 4-way global probe concurrency.
    pub fn new(resolver: Arc<dyn ExternalMcpResolver>) -> Arc<Self> {
        Arc::new(Self {
            resolver: StdRwLock::new(resolver),
            probe_semaphore: Arc::new(Semaphore::new(EXTERNAL_MCP_PROBE_MAX_CONCURRENCY)),
            cache: Mutex::new(HashMap::new()),
        })
    }

    /// Replaces the `ExternalMcpResolver` used for in-memory secret hydration and redaction.
    pub fn set_resolver(&self, resolver: Arc<dyn ExternalMcpResolver>) {
        let mut guard = self.resolver.write().expect("lock poisoned");
        *guard = resolver;
    }

    /// Returns a cloned handle to the current `ExternalMcpResolver`.
    pub fn resolver(&self) -> Arc<dyn ExternalMcpResolver> {
        self.resolver.read().expect("lock poisoned").clone()
    }

    /// Clears cached probe results for revoked workspace MCP declarations inside `workspace_id`.
    pub async fn revoke_workspace_servers(&self, workspace_id: Uuid, item_key: Option<&str>) {
        let target_id = item_key.map(|key| format!("workspace:{key}"));
        let mut cache = self.cache.lock().await;
        cache.retain(|k, entry| {
            if entry.workspace_id != Some(workspace_id) {
                return true;
            }
            match target_id.as_deref() {
                Some(id) => k.server_id != id,
                None => !k.server_id.starts_with("workspace:"),
            }
        });
    }

    /// Clears cached probe results for a disabled external MCP server within `workspace_id` (or globally if `None`).
    pub async fn disable_server(&self, workspace_id: Option<Uuid>, server_id: &str) {
        let workspace_prefixed = format!("workspace:{server_id}");
        let mut cache = self.cache.lock().await;
        cache.retain(|k, entry| {
            if let Some(ws_id) = workspace_id
                && entry.workspace_id != Some(ws_id)
            {
                return true;
            }
            k.server_id != server_id && k.server_id != workspace_prefixed
        });
    }

    /// Explicitly probes an authorized and enabled server under the global 4-way concurrency cap
    /// using the official `rmcp` client, then tears down the probe connection immediately.
    pub async fn probe_server(
        &self,
        server_id: &str,
        workspace_id: Option<Uuid>,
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
        let key = ProbeCacheKey {
            server_id: server_id.to_string(),
            execution_root_key: execution_root_key.to_string(),
        };

        let resolved =
            match resolve_server_for_connect(server_id, workspace_decl, resolver.as_ref()) {
                Ok(server) => server,
                Err(diag) => {
                    self.store_failure(
                        key,
                        workspace_id,
                        server_id,
                        ExternalMcpTransportKind::Stdio,
                        diag.clone(),
                    )
                    .await;
                    return failed_probe_result(server_id, started, diag);
                }
            };

        let transport_kind = hydrated_transport_kind(&resolved.transport);
        let budget = Duration::from_millis(EXTERNAL_MCP_PROBE_TIMEOUT_MS);
        match probe_server_with_rmcp(&resolved, execution_root, resolver.as_ref(), budget).await {
            Ok(tools) => {
                let count = tools.len();
                self.store_connected(
                    key,
                    workspace_id,
                    server_id.to_string(),
                    resolved.name,
                    transport_kind,
                    tools.clone(),
                )
                .await;
                McpProbeResult {
                    server_id: server_id.to_string(),
                    status: McpServerStatus::Connected,
                    tool_count: count,
                    tools,
                    latency_ms: started.elapsed().as_millis() as u64,
                    diagnostic: None,
                }
            }
            Err(diag) => {
                self.store_failure(
                    key,
                    workspace_id,
                    &resolved.name,
                    transport_kind,
                    diag.clone(),
                )
                .await;
                failed_probe_result(server_id, started, diag)
            }
        }
    }

    /// Overlays cached probe statuses, discovered tools, and failure diagnostics onto passive
    /// `McpServerState` rows without ever spawning disconnected, untrusted, or disabled servers.
    pub async fn overlay_live_states(
        &self,
        execution_root_key: &str,
        states: &mut [McpServerState],
    ) {
        let cache = self.cache.lock().await;
        for state in states.iter_mut() {
            if state.status == McpServerStatus::Untrusted
                || state.status == McpServerStatus::Disabled
            {
                continue;
            }
            let key = ProbeCacheKey {
                server_id: state.id.clone(),
                execution_root_key: execution_root_key.to_string(),
            };
            let entry = cache.get(&key).or_else(|| {
                cache.get(&ProbeCacheKey {
                    server_id: state.id.clone(),
                    execution_root_key: String::new(),
                })
            });
            if let Some(cached) = entry {
                state.status = cached.status;
                if cached.status == McpServerStatus::Connected {
                    state.tool_count = Some(cached.tools.len());
                    state.tools = cached.tools.clone();
                    state.last_diagnostic = None;
                } else if cached.status == McpServerStatus::Failed {
                    state.last_diagnostic = cached.last_diagnostic.clone();
                }
            }
        }
    }

    /// Returns secret-free diagnostic snapshots of probed external MCP servers for bundle export.
    pub async fn diagnostic_snapshots(&self) -> Vec<DiagnosticExternalMcpSnapshot> {
        let cache = self.cache.lock().await;
        let mut out: Vec<DiagnosticExternalMcpSnapshot> = cache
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

    /// Clears all cached probe metadata on runtime shutdown.
    pub async fn shutdown(&self) {
        self.cache.lock().await.clear();
    }

    /// Records a successful probe result in the bounded secret-free overlay cache.
    async fn store_connected(
        &self,
        key: ProbeCacheKey,
        workspace_id: Option<Uuid>,
        server_id: String,
        server_name: String,
        transport_kind: ExternalMcpTransportKind,
        tools: Vec<McpToolSummary>,
    ) {
        let mut cache = self.cache.lock().await;
        evict_oldest_probe_entry_if_full(&mut cache, &key);
        cache.insert(
            key,
            CachedProbeEntry {
                workspace_id,
                server_id,
                server_name,
                transport_kind,
                status: McpServerStatus::Connected,
                tools,
                last_diagnostic: None,
                updated_at: Instant::now(),
            },
        );
    }

    /// Records a redacted probe failure diagnostic in the bounded overlay cache.
    async fn store_failure(
        &self,
        key: ProbeCacheKey,
        workspace_id: Option<Uuid>,
        server_name: &str,
        transport_kind: ExternalMcpTransportKind,
        diagnostic: McpFailureDiagnostic,
    ) {
        let mut cache = self.cache.lock().await;
        evict_oldest_probe_entry_if_full(&mut cache, &key);
        cache.insert(
            key.clone(),
            CachedProbeEntry {
                workspace_id,
                server_id: key.server_id,
                server_name: server_name.to_string(),
                transport_kind,
                status: McpServerStatus::Failed,
                tools: Vec::new(),
                last_diagnostic: Some(diagnostic),
                updated_at: Instant::now(),
            },
        );
    }
}

/// Evicts the least-recently updated probe entry when `cache` is at capacity for a new key.
fn evict_oldest_probe_entry_if_full(
    cache: &mut HashMap<ProbeCacheKey, CachedProbeEntry>,
    incoming: &ProbeCacheKey,
) {
    if cache.contains_key(incoming) || cache.len() < MAX_MCP_PROBE_CACHE_ENTRIES {
        return;
    }
    if let Some(oldest) = cache
        .iter()
        .min_by_key(|(_, entry)| entry.updated_at)
        .map(|(k, _)| k.clone())
    {
        cache.remove(&oldest);
    }
}

impl ExternalMcpExitSummaryProvider for ExternalMcpRouter {
    /// Returns zero because external MCP servers run natively inside provider sessions without
    /// any host-side resident proxy processes.
    fn active_mcp_servers(&self) -> usize {
        0
    }
}

/// Builds a failed `McpProbeResult` carrying latency and structured redacted diagnostics.
fn failed_probe_result(
    server_id: &str,
    started: Instant,
    diag: McpFailureDiagnostic,
) -> McpProbeResult {
    McpProbeResult {
        server_id: server_id.to_string(),
        status: McpServerStatus::Failed,
        tool_count: 0,
        tools: Vec::new(),
        latency_ms: started.elapsed().as_millis() as u64,
        diagnostic: Some(diag),
    }
}
