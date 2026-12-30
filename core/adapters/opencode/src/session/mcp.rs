//! Native OpenCode 2.x external MCP payload construction, registration error surfacing,
//! and per-origin serialized remote-server MCP reference counting / isolation notices.

use std::{
    collections::{BTreeSet, HashMap},
    num::NonZeroUsize,
    pin::pin,
    sync::{Arc, Mutex},
};

use futures_util::stream::{self, StreamExt};
use lru::LruCache;

use pamu_adapter_support::session;
use pamu_provider_api::{
    HydratedExternalMcpTransport, MAX_USER_EXTERNAL_MCP_SERVERS,
    MAX_WORKSPACE_EXTERNAL_MCP_SERVERS, ProviderEvent, ProviderNotice, ResolvedExternalMcpServer,
    SessionContext, redaction::redact_secrets_with_values,
};
use reqwest::Method;
use serde_json::json;
use tokio::sync::mpsc;
use uuid::Uuid;

use crate::http::Endpoint;

/// Maximum number of remote server endpoints retained in FIFO order for MCP state reconciliation.
pub(crate) const MAX_REMOTE_MCP_REGISTRY_ENDPOINTS: usize = 64;

/// Maximum tracked external MCP server names stored per remote endpoint origin.
pub(crate) const MAX_REMOTE_MCP_SERVERS_PER_ENDPOINT: usize =
    MAX_USER_EXTERNAL_MCP_SERVERS + MAX_WORKSPACE_EXTERNAL_MCP_SERVERS;

/// Maximum number of concurrent OpenCode MCP registration or disconnect HTTP requests in flight.
pub(crate) const MAX_CONCURRENT_MCP_HTTP_REQUESTS: usize = 8;

/// Bounded LRU registry mapping each remote OpenCode server origin to previously registered MCP names,
/// active per-session leases, and per-origin async reconciliation locks.
#[derive(Debug)]
pub(crate) struct RemoteMcpRegistryState {
    pub(crate) entries: LruCache<String, BTreeSet<String>>,
    active_sessions: HashMap<String, HashMap<Uuid, BTreeSet<String>>>,
    origin_locks: HashMap<String, Arc<tokio::sync::Mutex<()>>>,
}

impl Default for RemoteMcpRegistryState {
    /// Creates an empty registry bounded by `MAX_REMOTE_MCP_REGISTRY_ENDPOINTS`.
    fn default() -> Self {
        Self {
            entries: LruCache::new(
                NonZeroUsize::new(MAX_REMOTE_MCP_REGISTRY_ENDPOINTS)
                    .expect("non-zero remote MCP registry endpoint cap"),
            ),
            active_sessions: HashMap::new(),
            origin_locks: HashMap::new(),
        }
    }
}

impl RemoteMcpRegistryState {
    /// Returns cloned previously tracked server names for `origin` without altering LRU order.
    pub(crate) fn tracked_for(&self, origin: &str) -> BTreeSet<String> {
        self.entries.peek(origin).cloned().unwrap_or_default()
    }

    /// Updates or removes tracked MCP names for `origin` under deterministic LRU & per-origin caps.
    pub(crate) fn update(&mut self, origin: &str, names: BTreeSet<String>) {
        if names.is_empty() {
            self.entries.pop(origin);
            return;
        }
        let bounded: BTreeSet<String> = names
            .into_iter()
            .take(MAX_REMOTE_MCP_SERVERS_PER_ENDPOINT)
            .collect();
        self.entries.put(origin.to_string(), bounded);
    }

    /// Returns the per-origin async mutex serializing remote MCP HTTP mutations for `origin`.
    fn origin_lock(&mut self, origin: &str) -> Arc<tokio::sync::Mutex<()>> {
        self.origin_locks.retain(|key, lock| {
            self.entries.contains(key)
                || self.active_sessions.contains_key(key)
                || Arc::strong_count(lock) > 1
        });
        self.origin_locks
            .entry(origin.to_string())
            .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(())))
            .clone()
    }

    /// Records `lease_id`'s active configured MCP set on `origin`, merges newly registered names,
    /// and returns previously tracked names that are unreferenced by every active session on `origin`.
    fn bind_session_and_diff(
        &mut self,
        origin: &str,
        lease_id: Uuid,
        configured: &BTreeSet<String>,
        registered: &BTreeSet<String>,
    ) -> Vec<String> {
        let previous = self.tracked_for(origin);
        self.active_sessions
            .entry(origin.to_string())
            .or_default()
            .insert(lease_id, configured.clone());

        let mut active_union = BTreeSet::new();
        if let Some(sessions) = self.active_sessions.get(origin) {
            for names in sessions.values() {
                active_union.extend(names.iter().cloned());
            }
        }

        let mut merged_known = previous.clone();
        merged_known.extend(registered.iter().cloned());
        self.update(origin, merged_known);

        previous.difference(&active_union).cloned().collect()
    }

    /// Removes successfully disconnected remote MCP server names from tracked state on `origin`.
    fn record_disconnect_results(
        &mut self,
        origin: &str,
        attempted: &[String],
        unsynced: &[String],
    ) {
        let mut next = self.tracked_for(origin);
        for name in attempted {
            if !unsynced.iter().any(|failed| failed == name) {
                next.remove(name);
            }
        }
        self.update(origin, next);
    }

    /// Releases an active session lease from `origin` when the session drops.
    fn release_session(&mut self, origin: &str, lease_id: Uuid) {
        if let Some(sessions) = self.active_sessions.get_mut(origin) {
            sessions.remove(&lease_id);
            if sessions.is_empty() {
                self.active_sessions.remove(origin);
            }
        }
    }
}

/// Thread-safe remote MCP coordination registry pairing fast synchronous state access with
/// per-origin async locks so concurrent sessions never drop updates or tear down active peers.
#[derive(Debug, Default)]
pub(crate) struct RemoteMcpRegistry {
    state: Mutex<RemoteMcpRegistryState>,
}

impl RemoteMcpRegistry {
    /// Returns the per-origin async lock serializing HTTP registration and disconnect calls.
    fn origin_lock(&self, origin: &str) -> Arc<tokio::sync::Mutex<()>> {
        self.state
            .lock()
            .expect("opencode remote MCP registry poisoned")
            .origin_lock(origin)
    }

    /// Binds `lease_id` to `configured` on `origin` and returns unreferenced names eligible for disconnect.
    fn bind_session_and_diff(
        &self,
        origin: &str,
        lease_id: Uuid,
        configured: &BTreeSet<String>,
        registered: &BTreeSet<String>,
    ) -> Vec<String> {
        self.state
            .lock()
            .expect("opencode remote MCP registry poisoned")
            .bind_session_and_diff(origin, lease_id, configured, registered)
    }

    /// Commits disconnect outcomes into bounded tracked state for `origin`.
    fn record_disconnect_results(&self, origin: &str, attempted: &[String], unsynced: &[String]) {
        self.state
            .lock()
            .expect("opencode remote MCP registry poisoned")
            .record_disconnect_results(origin, attempted, unsynced);
    }

    /// Releases a session lease from `origin`.
    fn release_session(&self, origin: &str, lease_id: Uuid) {
        self.state
            .lock()
            .expect("opencode remote MCP registry poisoned")
            .release_session(origin, lease_id);
    }
}

/// RAII lease keeping a remote session's configured MCP server names pinned in `RemoteMcpRegistry`
/// until the session disconnects or is dropped.
pub(crate) struct RemoteMcpLease {
    registry: Arc<RemoteMcpRegistry>,
    origin: String,
    lease_id: Uuid,
}

impl Drop for RemoteMcpLease {
    /// Automatically unregisters this session's active MCP ownership when the session exits.
    fn drop(&mut self) {
        self.registry.release_session(&self.origin, self.lease_id);
    }
}

/// Builds a native OpenCode 2.x `POST /api/mcp` registration payload preserving `server.name`
/// and stripping case-insensitive duplicate `Authorization` headers when Bearer auth is active.
pub(crate) fn build_opencode_mcp_payload(server: &ResolvedExternalMcpServer) -> serde_json::Value {
    match &server.transport {
        HydratedExternalMcpTransport::Stdio {
            command, args, env, ..
        } => {
            let mut cmd = Vec::with_capacity(1 + args.len());
            cmd.push(command.clone());
            cmd.extend(args.iter().cloned());
            let mut config = serde_json::Map::new();
            config.insert("type".into(), json!("local"));
            config.insert("command".into(), json!(cmd));
            config.insert("enabled".into(), json!(true));
            if !env.is_empty() {
                let env_map: serde_json::Map<String, serde_json::Value> = env
                    .iter()
                    .map(|entry| {
                        (
                            entry.name.clone(),
                            serde_json::Value::String(entry.value.clone()),
                        )
                    })
                    .collect();
                config.insert("environment".into(), serde_json::Value::Object(env_map));
            }
            json!({
                "name": server.name,
                "config": serde_json::Value::Object(config),
            })
        }
        HydratedExternalMcpTransport::StreamableHttp(remote)
        | HydratedExternalMcpTransport::Sse(remote) => {
            let mut config = serde_json::Map::new();
            config.insert("type".into(), json!("remote"));
            config.insert("url".into(), json!(remote.url));
            config.insert("enabled".into(), json!(true));
            let header_map: serde_json::Map<String, serde_json::Value> = remote
                .resolved_http_headers()
                .into_iter()
                .map(|(k, v)| (k, serde_json::Value::String(v)))
                .collect();
            if !header_map.is_empty() {
                config.insert("headers".into(), serde_json::Value::Object(header_map));
            }
            json!({
                "name": server.name,
                "config": serde_json::Value::Object(config),
            })
        }
    }
}

/// Collects all endpoint, launch, and external MCP secret values for redacting logs and error notices.
fn collect_mcp_secrets(api: &Endpoint, context: &SessionContext) -> Vec<String> {
    let mut secrets: Vec<String> = api.secret_values().to_vec();
    secrets.extend(context.launch.runtime.secret_values.iter().cloned());
    for server in &context.workspace_trust.external_mcp_servers {
        secrets.extend(server.secret_values.iter().cloned());
    }
    secrets
}

/// Registers configured external MCP servers, reconciles unreferenced servers on remote endpoints
/// under a per-origin lock, and returns an RAII lease pinning this session's remote MCP ownership.
pub(crate) async fn sync_external_mcp_servers(
    api: &Endpoint,
    context: &SessionContext,
    events: &mpsc::Sender<ProviderEvent>,
    remote_mcp_registry: &Arc<RemoteMcpRegistry>,
) -> Result<Option<RemoteMcpLease>, String> {
    let secrets = collect_mcp_secrets(api, context);
    let origin = api.sanitized_origin();
    let origin_lock = api
        .is_external
        .then(|| remote_mcp_registry.origin_lock(&origin));
    let _origin_guard = match origin_lock.as_ref() {
        Some(lock) => Some(lock.lock().await),
        None => None,
    };

    let configured_names: BTreeSet<String> = context
        .workspace_trust
        .external_mcp_servers
        .iter()
        .map(|mcp_server| mcp_server.name.clone())
        .collect();
    let registration_requests: Vec<(String, serde_json::Value)> = context
        .workspace_trust
        .external_mcp_servers
        .iter()
        .map(|mcp_server| {
            (
                mcp_server.name.clone(),
                build_opencode_mcp_payload(mcp_server),
            )
        })
        .collect();
    let mut registered_names = BTreeSet::new();
    let mut registrations = pin!(
        stream::iter(registration_requests)
            .map(|(server_name, payload)| async move {
                let result = api.call(Method::POST, &["api", "mcp"], Some(payload)).await;
                (server_name, result)
            })
            .buffered(MAX_CONCURRENT_MCP_HTTP_REQUESTS)
    );
    while let Some((server_name, result)) = registrations.next().await {
        match result {
            Ok(_) => {
                registered_names.insert(server_name);
            }
            Err(raw_detail) => {
                let detail = redact_secrets_with_values(&raw_detail, &secrets);
                log::warn!(
                    "Failed to register OpenCode external MCP server '{server_name}': {detail}"
                );
                session::emit(
                    events,
                    "OpenCode",
                    ProviderEvent::Notice {
                        turn_id: None,
                        notice: ProviderNotice::ExternalMcpRegistrationFailed {
                            server_name,
                            detail,
                        },
                    },
                )
                .await?;
            }
        }
    }

    if !api.is_external {
        return Ok(None);
    }

    let lease = sync_remote_mcp_state(
        RemoteMcpSyncContext {
            api,
            origin: &origin,
            context,
            events,
            registry: remote_mcp_registry,
            secrets: &secrets,
        },
        &configured_names,
        &registered_names,
    )
    .await?;
    Ok(Some(lease))
}

/// Borrowed transport, session, and registry handles needed to reconcile remote MCP servers.
struct RemoteMcpSyncContext<'a> {
    api: &'a Endpoint,
    origin: &'a str,
    context: &'a SessionContext,
    events: &'a mpsc::Sender<ProviderEvent>,
    registry: &'a Arc<RemoteMcpRegistry>,
    secrets: &'a [String],
}

/// Pins this session's remote MCP ownership, disconnects only servers unreferenced by every active
/// session on `origin`, updates bounded tracking, and emits shared remote MCP isolation notices.
async fn sync_remote_mcp_state(
    ctx: RemoteMcpSyncContext<'_>,
    configured_names: &BTreeSet<String>,
    registered_names: &BTreeSet<String>,
) -> Result<RemoteMcpLease, String> {
    let lease_id = Uuid::new_v4();
    let removed_names = ctx.registry.bind_session_and_diff(
        ctx.origin,
        lease_id,
        configured_names,
        registered_names,
    );
    let lease = RemoteMcpLease {
        registry: Arc::clone(ctx.registry),
        origin: ctx.origin.to_string(),
        lease_id,
    };

    let mut unsynced_servers = Vec::new();
    let api = ctx.api;
    let mut disconnects = pin!(
        stream::iter(removed_names.clone())
            .map(|removed| async move {
                let result = api
                    .call(Method::POST, &["api", "mcp", &removed, "disconnect"], None)
                    .await;
                (removed, result)
            })
            .buffered(MAX_CONCURRENT_MCP_HTTP_REQUESTS)
    );
    while let Some((removed, result)) = disconnects.next().await {
        if let Err(err) = result {
            let scrubbed = redact_secrets_with_values(&err, ctx.secrets);
            log::warn!(
                "Failed to disconnect disabled remote OpenCode MCP server '{removed}' on {}: {scrubbed}",
                ctx.origin
            );
            unsynced_servers.push(removed);
        }
    }
    ctx.registry
        .record_disconnect_results(ctx.origin, &removed_names, &unsynced_servers);
    for disabled_name in &ctx.context.workspace_trust.disabled_workspace_mcp_names {
        if !registered_names.iter().any(|name| name == disabled_name)
            && !unsynced_servers
                .iter()
                .any(|existing| existing == disabled_name)
        {
            unsynced_servers.push(disabled_name.clone());
        }
    }

    if !ctx.context.workspace_trust.external_mcp_servers.is_empty()
        || !ctx
            .context
            .workspace_trust
            .disabled_workspace_mcp_names
            .is_empty()
        || !removed_names.is_empty()
        || !unsynced_servers.is_empty()
    {
        session::emit(
            ctx.events,
            "OpenCode",
            ProviderEvent::Notice {
                turn_id: None,
                notice: ProviderNotice::RemoteMcpIsolationNotice {
                    server_url: ctx.origin.to_string(),
                    unsynced_servers,
                },
            },
        )
        .await?;
    }
    Ok(lease)
}
