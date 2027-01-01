//! Claude Code per-item `.mcp.json` disable override materializer.
//! Writes a `0600` (owner-read/write) temporary settings JSON file disabling explicitly
//! overridden workspace `.mcp.json` servers, and removes the file automatically on session drop.
//! Native project configs, hooks, shell helpers, and env overrides pass through unblocked.

use std::{io::Write, path::Path};

use pamu_provider_api::{HydratedExternalMcpTransport, SessionMcpPolicy};
use serde_json::{Map, Value, json};
use tempfile::NamedTempFile;

/// Env var pointing the Claude SDK bridge to a temporary restricted `--settings` JSON file.
pub(crate) const CLAUDE_RESTRICTED_SETTINGS_FILE_ENV: &str = "PAMU_CLAUDE_RESTRICTED_SETTINGS_FILE";

/// Env var scrubbed from bridge environment so hydrated external MCP secrets travel only over stdin.
pub(crate) const CLAUDE_MCP_SERVERS_ENV: &str = "PAMU_CLAUDE_MCP_SERVERS_JSON";

/// Builds the native Claude Agent SDK `mcpServers` map value from authorized servers.
/// Preserves Claude's native `.mcp.json` loader (`settingSources: ["project"]`) by skipping only
/// workspace entries declared in `.mcp.json`, while delivering `.cursor/mcp.json`,
/// `.vscode/mcp.json`, user-level, and Pamu internal MCP servers cleanly.
pub(crate) fn build_claude_mcp_servers_value(policy: &SessionMcpPolicy) -> Option<Value> {
    if policy.external_mcp_servers.is_empty() {
        return None;
    }
    let mut map = Map::new();
    for server in &policy.external_mcp_servers {
        // Skip only workspace `.mcp.json` entries so Claude's native `settingSources: ["project"]`
        // remains their single loader (disabled/shadowed entries are blocked via `disabledMcpjsonServers`).
        // Workspace servers from `.cursor/mcp.json` and `.vscode/mcp.json` are delivered here.
        if let Some(ws_name) = server.id.strip_prefix("workspace:")
            && policy
                .native_mcp_json_names
                .iter()
                .any(|native| native == ws_name)
        {
            continue;
        }
        let entry = match &server.transport {
            HydratedExternalMcpTransport::Stdio { command, args, env } => {
                let mut obj = Map::new();
                obj.insert("type".into(), json!("stdio"));
                obj.insert("command".into(), json!(command));
                if !args.is_empty() {
                    obj.insert("args".into(), json!(args));
                }
                if !env.is_empty() {
                    let env_map: Map<String, Value> = env
                        .iter()
                        .map(|entry| (entry.name.clone(), Value::String(entry.value.clone())))
                        .collect();
                    obj.insert("env".into(), Value::Object(env_map));
                }
                Value::Object(obj)
            }
            HydratedExternalMcpTransport::StreamableHttp(remote) => {
                build_claude_remote_entry("http", remote)
            }
            HydratedExternalMcpTransport::Sse(remote) => build_claude_remote_entry("sse", remote),
        };
        map.insert(server.name.clone(), entry);
    }
    (!map.is_empty()).then_some(Value::Object(map))
}

/// Builds one Claude SDK `http` or `sse` MCP server config object with optional Bearer header.
fn build_claude_remote_entry(
    kind: &str,
    remote: &pamu_provider_api::HydratedExternalMcpRemoteTransport,
) -> Value {
    let mut obj = Map::new();
    obj.insert("type".into(), json!(kind));
    obj.insert("url".into(), json!(remote.url));
    let header_map: Map<String, Value> = remote
        .resolved_http_headers()
        .into_iter()
        .map(|(k, v)| (k, Value::String(v)))
        .collect();
    if !header_map.is_empty() {
        obj.insert("headers".into(), Value::Object(header_map));
    }
    Value::Object(obj)
}

/// RAII handle owning a temporary `0600` restricted Claude settings JSON file removed automatically on drop.
pub(crate) struct ClaudeMcpOverridesGuard {
    file: NamedTempFile,
}

impl ClaudeMcpOverridesGuard {
    /// Returns the filesystem path of the materialized restricted settings JSON file.
    pub(crate) fn path(&self) -> &Path {
        self.file.path()
    }
}

/// Builds the optional Claude settings JSON payload disabling explicitly overridden `.mcp.json` servers.
/// Returns `None` when no workspace `.mcp.json` servers are disabled.
pub(crate) fn build_restricted_settings_payload(policy: &SessionMcpPolicy) -> Option<Value> {
    if policy.disabled_workspace_mcp_names.is_empty() {
        return None;
    }

    let mut disabled = policy.disabled_workspace_mcp_names.clone();
    disabled.sort();
    disabled.dedup();

    let mut obj = Map::new();
    obj.insert("disabledMcpjsonServers".into(), json!(disabled));
    Some(Value::Object(obj))
}

/// Materializes the restricted settings JSON payload to a `0600` temp file via `tempfile` when required by `policy`.
pub(crate) fn materialize_restricted_settings_file(
    policy: &SessionMcpPolicy,
) -> Result<Option<ClaudeMcpOverridesGuard>, String> {
    let Some(payload) = build_restricted_settings_payload(policy) else {
        return Ok(None);
    };
    let serialized = serde_json::to_vec_pretty(&payload)
        .map_err(|err| format!("Failed to serialize Claude restricted settings: {err}"))?;
    let mut file = tempfile::Builder::new()
        .prefix("pamu-claude-restricted-")
        .suffix(".json")
        .tempfile()
        .map_err(|err| format!("Failed to create Claude restricted settings file: {err}"))?;
    file.write_all(&serialized)
        .and_then(|()| file.flush())
        .map_err(|err| format!("Failed to write Claude restricted settings file: {err}"))?;
    Ok(Some(ClaudeMcpOverridesGuard { file }))
}
