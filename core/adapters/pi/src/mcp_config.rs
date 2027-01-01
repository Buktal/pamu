//! Temporary `0600` MCP server config materializer for Pi RPC sessions.
//! Writes authorized internal and external MCP server descriptors to a private temp file owned by
//! an RAII guard that removes the file automatically on session drop.

use std::{io::Write, path::Path};

use pamu_provider_api::{
    HydratedExternalMcpTransport, INTERNAL_PAMU_MCP_SERVER_ID, SessionMcpPolicy,
};
use serde_json::{Map, Value, json};
use tempfile::NamedTempFile;

/// Env var passing the private `0600` MCP server config file path into Pi's embedded extension.
pub(crate) const MCP_CONFIG_FILE_ENV: &str = "PAMU_PI_MCP_CONFIG_FILE";

/// RAII handle owning a private `0600` Pi MCP config JSON file deleted automatically on drop.
pub(crate) struct PiMcpConfigGuard {
    file: NamedTempFile,
}

impl PiMcpConfigGuard {
    /// Returns the filesystem path of the materialized private MCP config file.
    pub(crate) fn path(&self) -> &Path {
        self.file.path()
    }
}

/// Builds the JSON payload listing authorized MCP servers for Pi's embedded extension.
/// Returns `None` when `policy.external_mcp_servers` is empty.
pub(crate) fn build_pi_mcp_config_payload(policy: &SessionMcpPolicy) -> Option<Value> {
    if policy.external_mcp_servers.is_empty() {
        return None;
    }
    let servers: Vec<Value> = policy
        .external_mcp_servers
        .iter()
        .map(|server| {
            let transport = match &server.transport {
                HydratedExternalMcpTransport::StreamableHttp(remote) => {
                    build_remote_transport_json("http", remote)
                }
                HydratedExternalMcpTransport::Sse(remote) => {
                    build_remote_transport_json("sse", remote)
                }
                HydratedExternalMcpTransport::Stdio { command, args, env } => {
                    let env_map: Map<String, Value> = env
                        .iter()
                        .map(|entry| (entry.name.clone(), Value::String(entry.value.clone())))
                        .collect();
                    json!({
                        "type": "stdio",
                        "command": command,
                        "args": args,
                        "env": env_map,
                    })
                }
            };
            json!({
                "id": server.id,
                "name": server.name,
                "isInternal": server.id == INTERNAL_PAMU_MCP_SERVER_ID,
                "transport": transport,
            })
        })
        .collect();
    Some(json!({ "servers": servers }))
}

/// Serializes one hydrated remote HTTP/SSE transport with merged Bearer and custom headers.
fn build_remote_transport_json(
    kind: &str,
    remote: &pamu_provider_api::HydratedExternalMcpRemoteTransport,
) -> Value {
    let headers: Map<String, Value> = remote
        .resolved_http_headers()
        .into_iter()
        .map(|(k, v)| (k, Value::String(v)))
        .collect();
    json!({
        "type": kind,
        "url": remote.url,
        "headers": headers,
    })
}

/// Materializes `policy.external_mcp_servers` into a `0600` temporary JSON file via `tempfile`.
pub(crate) fn materialize_pi_mcp_config(
    policy: &SessionMcpPolicy,
) -> Result<Option<PiMcpConfigGuard>, String> {
    let Some(payload) = build_pi_mcp_config_payload(policy) else {
        return Ok(None);
    };
    let serialized = serde_json::to_vec(&payload)
        .map_err(|err| format!("Failed to serialize Pi MCP server config: {err}"))?;
    let mut file = tempfile::Builder::new()
        .prefix("pamu-pi-mcp-")
        .suffix(".json")
        .tempfile()
        .map_err(|err| format!("Failed to create Pi MCP server config file: {err}"))?;
    file.write_all(&serialized)
        .and_then(|()| file.flush())
        .map_err(|err| format!("Failed to write Pi MCP server config file: {err}"))?;
    Ok(Some(PiMcpConfigGuard { file }))
}
