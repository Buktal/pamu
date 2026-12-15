//! Native OpenCode 2.x external MCP payload construction, registration error surfacing,
//! and remote-server MCP state synchronization / isolation notices.

use std::collections::{BTreeSet, HashMap, VecDeque};

use pamu_adapter_support::session;
use pamu_provider_api::{
    HydratedExternalMcpTransport, MAX_USER_EXTERNAL_MCP_SERVERS,
    MAX_WORKSPACE_EXTERNAL_MCP_SERVERS, ProviderEvent, ProviderNotice, ResolvedExternalMcpServer,
    SessionContext,
};
use reqwest::Method;
use serde_json::json;
use tokio::sync::mpsc;

use crate::{RemoteMcpRegistry, http::Endpoint};

/// Maximum number of remote server endpoints retained in FIFO order for MCP state reconciliation.
pub(crate) const MAX_REMOTE_MCP_REGISTRY_ENDPOINTS: usize = 64;

/// Maximum tracked external MCP server names stored per remote endpoint origin.
pub(crate) const MAX_REMOTE_MCP_SERVERS_PER_ENDPOINT: usize =
    MAX_USER_EXTERNAL_MCP_SERVERS + MAX_WORKSPACE_EXTERNAL_MCP_SERVERS;

/// Bounded FIFO registry mapping each remote OpenCode server URL to previously registered MCP names.
#[derive(Debug, Default)]
pub(crate) struct RemoteMcpRegistryState {
    order: VecDeque<String>,
    entries: HashMap<String, BTreeSet<String>>,
}

impl RemoteMcpRegistryState {
    /// Returns cloned previously tracked server names for `origin`, if present.
    pub(crate) fn tracked_for(&self, origin: &str) -> BTreeSet<String> {
        self.entries.get(origin).cloned().unwrap_or_default()
    }

    /// Updates or removes tracked MCP names for `origin` under deterministic FIFO & per-origin caps.
    pub(crate) fn update(&mut self, origin: &str, names: BTreeSet<String>) {
        if names.is_empty() {
            self.entries.remove(origin);
            self.order.retain(|item| item != origin);
            return;
        }
        let bounded: BTreeSet<String> = names
            .into_iter()
            .take(MAX_REMOTE_MCP_SERVERS_PER_ENDPOINT)
            .collect();
        if !self.entries.contains_key(origin) {
            while self.entries.len() >= MAX_REMOTE_MCP_REGISTRY_ENDPOINTS {
                let Some(evicted) = self.order.pop_front() else {
                    break;
                };
                self.entries.remove(&evicted);
            }
            self.order.push_back(origin.to_string());
        }
        self.entries.insert(origin.to_string(), bounded);
    }

    /// Returns the count of currently tracked remote server origins.
    #[cfg(test)]
    pub(crate) fn len(&self) -> usize {
        self.entries.len()
    }
}

/// Builds a native OpenCode 2.x `POST /api/mcp` registration payload preserving `server.name`.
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
                    .map(|(k, v)| (k.clone(), serde_json::Value::String(v.clone())))
                    .collect();
                config.insert("environment".into(), serde_json::Value::Object(env_map));
            }
            json!({
                "name": server.name,
                "config": serde_json::Value::Object(config),
            })
        }
        HydratedExternalMcpTransport::StreamableHttp {
            url,
            headers,
            bearer_token,
        }
        | HydratedExternalMcpTransport::Sse {
            url,
            headers,
            bearer_token,
        } => {
            let mut config = serde_json::Map::new();
            config.insert("type".into(), json!("remote"));
            config.insert("url".into(), json!(url));
            config.insert("enabled".into(), json!(true));
            let mut header_map: serde_json::Map<String, serde_json::Value> = headers
                .iter()
                .map(|(k, v)| (k.clone(), serde_json::Value::String(v.clone())))
                .collect();
            if let Some(token) = bearer_token.as_deref().filter(|t| !t.is_empty()) {
                header_map.insert(
                    "Authorization".into(),
                    serde_json::Value::String(format!("Bearer {token}")),
                );
            }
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

/// Registers configured external MCP servers, reconciles previously attached servers on remote
/// endpoints, and emits structured notices on failures or remote cross-session MCP sharing.
pub(super) async fn sync_external_mcp_servers(
    api: &Endpoint,
    context: &SessionContext,
    events: &mpsc::Sender<ProviderEvent>,
    remote_mcp_registry: &RemoteMcpRegistry,
) -> Result<(), String> {
    let mut configured_names = BTreeSet::new();
    let mut registered_names = BTreeSet::new();
    for mcp_server in &context.workspace_trust.external_mcp_servers {
        configured_names.insert(mcp_server.name.clone());
        let payload = build_opencode_mcp_payload(mcp_server);
        match api.call(Method::POST, &["api", "mcp"], Some(payload)).await {
            Ok(_) => {
                registered_names.insert(mcp_server.name.clone());
            }
            Err(detail) => {
                log::warn!(
                    "Failed to register OpenCode external MCP server '{}': {detail}",
                    mcp_server.name
                );
                session::emit(
                    events,
                    "OpenCode",
                    ProviderEvent::Notice {
                        turn_id: None,
                        notice: ProviderNotice::ExternalMcpRegistrationFailed {
                            server_name: mcp_server.name.clone(),
                            detail,
                        },
                    },
                )
                .await?;
            }
        }
    }

    if api.is_external {
        sync_remote_mcp_state(
            api,
            context,
            events,
            remote_mcp_registry,
            &configured_names,
            registered_names,
        )
        .await?;
    }
    Ok(())
}

/// Disconnects previously attached remote MCP servers no longer configured on this session,
/// updates bounded endpoint tracking, and surfaces shared remote MCP isolation notices.
async fn sync_remote_mcp_state(
    api: &Endpoint,
    context: &SessionContext,
    events: &mpsc::Sender<ProviderEvent>,
    remote_mcp_registry: &RemoteMcpRegistry,
    configured_names: &BTreeSet<String>,
    registered_names: BTreeSet<String>,
) -> Result<(), String> {
    let origin = api.sanitized_origin();
    let previous = {
        let guard = remote_mcp_registry.lock().await;
        guard.tracked_for(&origin)
    };
    let removed_names: Vec<String> = previous.difference(configured_names).cloned().collect();
    let mut unsynced_servers = Vec::new();
    for removed in &removed_names {
        if let Err(err) = api
            .call(Method::POST, &["api", "mcp", removed, "disconnect"], None)
            .await
        {
            log::warn!(
                "Failed to disconnect disabled remote OpenCode MCP server '{removed}' on {origin}: {err}"
            );
            unsynced_servers.push(removed.clone());
        }
    }
    {
        let mut next_tracked = registered_names;
        next_tracked.extend(unsynced_servers.iter().cloned());
        let mut guard = remote_mcp_registry.lock().await;
        guard.update(&origin, next_tracked);
    }
    if !context.workspace_trust.external_mcp_servers.is_empty()
        || !context
            .workspace_trust
            .disabled_workspace_mcp_names
            .is_empty()
        || !removed_names.is_empty()
        || !unsynced_servers.is_empty()
    {
        session::emit(
            events,
            "OpenCode",
            ProviderEvent::Notice {
                turn_id: None,
                notice: ProviderNotice::RemoteMcpIsolationNotice {
                    server_url: origin,
                    unsynced_servers,
                },
            },
        )
        .await?;
    }
    Ok(())
}
