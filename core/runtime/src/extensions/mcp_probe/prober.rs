//! On-demand external MCP probe coordinator (`ExternalMcpProber`) and secret-free probe cache.
//!
//! Coordinates explicit user-triggered connectivity probes under the global 4-way concurrency cap
//! (`EXTERNAL_MCP_PROBE_MAX_CONCURRENCY`) and 20-second shared startup deadline
//! (`EXTERNAL_MCP_PROBE_TIMEOUT_MS`), caches secret-free probe status/tool/diagnostic/Antigravity
//! schema-compat overlays for Settings views and session assembly, and invalidates cached entries
//! immediately on disable or reconfiguration.

use std::{
    num::NonZeroUsize,
    path::Path,
    sync::Arc,
    time::{Duration, Instant},
};

use lru::LruCache;

use pamu_provider_api::{
    EXTERNAL_MCP_PROBE_MAX_CONCURRENCY, EXTERNAL_MCP_PROBE_TIMEOUT_MS, ExternalMcpResolver,
    ExternalMcpTransportKind, ResolvedExternalMcpServer,
};
use serde::{Deserialize, Serialize};
use tokio::sync::{Mutex, Semaphore};
use uuid::Uuid;

use crate::extensions::{
    McpFailureDiagnostic, McpFailureStage, McpProbeResult, McpServerState, McpServerStatus,
    McpToolSummary, WorkspaceMcpDeclaration,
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
    needs_antigravity_schema_compat: bool,
    last_diagnostic: Option<McpFailureDiagnostic>,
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
pub struct ExternalMcpProber {
    resolver: Arc<dyn ExternalMcpResolver>,
    probe_semaphore: Arc<Semaphore>,
    cache: Mutex<LruCache<ProbeCacheKey, CachedProbeEntry>>,
}

impl ExternalMcpProber {
    /// Creates a new probe coordinator backed by `resolver` with 4-way global probe concurrency.
    pub fn new(resolver: Arc<dyn ExternalMcpResolver>) -> Arc<Self> {
        let cap = NonZeroUsize::new(MAX_MCP_PROBE_CACHE_ENTRIES)
            .expect("MCP probe cache capacity must be non-zero");
        Arc::new(Self {
            resolver,
            probe_semaphore: Arc::new(Semaphore::new(EXTERNAL_MCP_PROBE_MAX_CONCURRENCY)),
            cache: Mutex::new(LruCache::new(cap)),
        })
    }

    /// Returns a cloned handle to the configured `ExternalMcpResolver`.
    pub fn resolver(&self) -> Arc<dyn ExternalMcpResolver> {
        Arc::clone(&self.resolver)
    }

    /// Clears cached probe results for a disabled external MCP server within `workspace_id` (or globally if `None`).
    pub async fn disable_server(&self, workspace_id: Option<Uuid>, server_id: &str) {
        let workspace_prefixed = format!("workspace:{server_id}");
        let mut cache = self.cache.lock().await;
        let doomed: Vec<ProbeCacheKey> = cache
            .iter()
            .filter_map(|(k, entry)| {
                if let Some(ws_id) = workspace_id
                    && entry.workspace_id != Some(ws_id)
                {
                    return None;
                }
                (k.server_id == server_id || k.server_id == workspace_prefixed).then(|| k.clone())
            })
            .collect();
        for key in doomed {
            cache.pop(&key);
        }
    }

    /// Explicitly probes an authorized and enabled server under the global 4-way concurrency cap
    /// and 20-second shared startup deadline using `rmcp`, then tears down immediately.
    pub async fn probe_server(
        &self,
        server_id: &str,
        workspace_id: Option<Uuid>,
        execution_root: Option<&Path>,
        execution_root_key: &str,
        workspace_decl: Option<&WorkspaceMcpDeclaration>,
    ) -> McpProbeResult {
        self.probe_server_with_override_and_budget(
            server_id,
            workspace_id,
            execution_root,
            execution_root_key,
            workspace_decl,
            None,
            Duration::from_millis(EXTERNAL_MCP_PROBE_TIMEOUT_MS),
        )
        .await
    }

    /// Probes one server with an optional pre-resolved server override (e.g. Listener A OAuth
    /// gateway endpoint) and explicit shared startup deadline `budget`.
    #[expect(
        clippy::too_many_arguments,
        reason = "probe entrypoint accepts explicit scope, optional workspace declaration, gateway override, and deadline"
    )]
    pub async fn probe_server_with_override_and_budget(
        &self,
        server_id: &str,
        workspace_id: Option<Uuid>,
        execution_root: Option<&Path>,
        execution_root_key: &str,
        workspace_decl: Option<&WorkspaceMcpDeclaration>,
        resolved_override: Option<ResolvedExternalMcpServer>,
        budget: Duration,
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

        let resolved = match resolved_override {
            Some(server) => server,
            None => {
                match resolve_server_for_connect(server_id, workspace_decl, resolver.as_ref()) {
                    Ok(server) => server,
                    Err(diag) => {
                        let (failed_name, failed_transport) = match workspace_decl {
                            Some(decl) => (decl.name.clone(), decl.transport_kind),
                            None => resolver
                                .list_configs()
                                .into_iter()
                                .find(|c| c.id == server_id)
                                .map(|c| (c.name, c.transport.kind()))
                                .unwrap_or_else(|| {
                                    (server_id.to_string(), ExternalMcpTransportKind::Stdio)
                                }),
                        };
                        self.store_failure(
                            key,
                            workspace_id,
                            &failed_name,
                            failed_transport,
                            diag.clone(),
                        )
                        .await;
                        return failed_probe_result(server_id, started, diag);
                    }
                }
            }
        };

        let transport_kind = hydrated_transport_kind(&resolved.transport);
        match probe_server_with_rmcp(&resolved, execution_root, resolver.as_ref(), budget).await {
            Ok(outcome) => {
                let count = outcome.tools.len();
                self.store_connected(
                    key,
                    workspace_id,
                    server_id.to_string(),
                    resolved.name,
                    transport_kind,
                    outcome.tools.clone(),
                    outcome.needs_antigravity_schema_compat,
                )
                .await;
                McpProbeResult {
                    server_id: server_id.to_string(),
                    status: McpServerStatus::Connected,
                    tool_count: count,
                    tools: outcome.tools,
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

    /// Returns whether the latest successful probe for `(execution_root_key, server_id)` detected
    /// Antigravity-incompatible tool schemas (missing array `items` or non-RE2 regexes).
    /// For user-managed (`UserPamu`) servers, falls back across execution roots so probing in one
    /// workspace or worktree activates the compat shim in all other workspaces/worktrees.
    pub async fn needs_antigravity_schema_compat(
        &self,
        execution_root_key: &str,
        server_id: &str,
    ) -> bool {
        let cache = self.cache.lock().await;
        let scoped = ProbeCacheKey {
            server_id: server_id.to_string(),
            execution_root_key: execution_root_key.to_string(),
        };
        if let Some(entry) = cache.peek(&scoped) {
            return entry.status == McpServerStatus::Connected
                && entry.needs_antigravity_schema_compat;
        }
        let global = ProbeCacheKey {
            server_id: server_id.to_string(),
            execution_root_key: String::new(),
        };
        if let Some(entry) = cache.peek(&global) {
            return entry.status == McpServerStatus::Connected
                && entry.needs_antigravity_schema_compat;
        }
        if !server_id.starts_with("workspace:") {
            return cache.iter().any(|(k, entry)| {
                k.server_id == server_id
                    && entry.status == McpServerStatus::Connected
                    && entry.needs_antigravity_schema_compat
            });
        }
        false
    }

    /// Overlays cached probe statuses, discovered tools, and failure diagnostics onto passive
    /// `McpServerState` rows without ever spawning disconnected or disabled servers.
    pub async fn overlay_live_states(
        &self,
        execution_root_key: &str,
        states: &mut [McpServerState],
    ) {
        let mut cache = self.cache.lock().await;
        for state in states.iter_mut() {
            if state.status == McpServerStatus::Disabled {
                continue;
            }
            let key = ProbeCacheKey {
                server_id: state.id.clone(),
                execution_root_key: execution_root_key.to_string(),
            };
            let entry = if cache.contains(&key) {
                cache.get(&key)
            } else {
                cache.get(&ProbeCacheKey {
                    server_id: state.id.clone(),
                    execution_root_key: String::new(),
                })
            };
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
            .iter()
            .map(|(_, entry)| DiagnosticExternalMcpSnapshot {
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
    #[expect(
        clippy::too_many_arguments,
        reason = "internal cache write helper carries explicit secret-free probe fields"
    )]
    async fn store_connected(
        &self,
        key: ProbeCacheKey,
        workspace_id: Option<Uuid>,
        server_id: String,
        server_name: String,
        transport_kind: ExternalMcpTransportKind,
        tools: Vec<McpToolSummary>,
        needs_antigravity_schema_compat: bool,
    ) {
        let mut cache = self.cache.lock().await;
        cache.put(
            key,
            CachedProbeEntry {
                workspace_id,
                server_id,
                server_name,
                transport_kind,
                status: McpServerStatus::Connected,
                tools,
                needs_antigravity_schema_compat,
                last_diagnostic: None,
            },
        );
    }

    /// Records a connection-time hydration or env-expansion failure diagnostic for overlay display.
    pub async fn record_resolution_failure(
        &self,
        workspace_id: Option<Uuid>,
        execution_root_key: String,
        server_id: &str,
        server_name: &str,
        transport_kind: ExternalMcpTransportKind,
        diagnostic: McpFailureDiagnostic,
    ) {
        let key = ProbeCacheKey {
            server_id: server_id.to_string(),
            execution_root_key,
        };
        self.store_failure(key, workspace_id, server_name, transport_kind, diagnostic)
            .await;
    }

    /// Removes a cached resolution-stage failure diagnostic once a server later resolves cleanly.
    pub async fn clear_stale_resolution_failure(&self, execution_root_key: &str, server_id: &str) {
        let key = ProbeCacheKey {
            server_id: server_id.to_string(),
            execution_root_key: execution_root_key.to_string(),
        };
        let mut cache = self.cache.lock().await;
        let is_stale_resolution = cache.peek(&key).is_some_and(|entry| {
            entry.status == McpServerStatus::Failed
                && entry.last_diagnostic.as_ref().is_some_and(|diag| {
                    matches!(
                        diag.failed_stage,
                        McpFailureStage::ConfigValidation | McpFailureStage::EnvExpansion
                    )
                })
        });
        if is_stale_resolution {
            cache.pop(&key);
        }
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
        cache.put(
            key.clone(),
            CachedProbeEntry {
                workspace_id,
                server_id: key.server_id,
                server_name: server_name.to_string(),
                transport_kind,
                status: McpServerStatus::Failed,
                tools: Vec::new(),
                needs_antigravity_schema_compat: false,
                last_diagnostic: Some(diagnostic),
            },
        );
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
