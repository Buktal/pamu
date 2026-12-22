//! Claude Code untrusted-workspace guard settings materializer.
//! Writes a `0600` (owner-read/write) temporary settings JSON file disabling discovered workspace
//! `.mcp.json` servers, project hooks, the 5 shell helpers, and project env overrides whenever a
//! workspace is not explicitly trusted, and removes the file automatically on session drop.

use std::{io::Write, path::Path};

use pamu_provider_api::{HydratedExternalMcpTransport, WorkspaceSessionTrustPolicy};
use serde_json::{Map, Value, json};
use tempfile::NamedTempFile;

/// Env var telling the Claude SDK bridge which `settingSources` list to load (`"user"` vs `"user,project,local"`).
pub(crate) const CLAUDE_SETTING_SOURCES_ENV: &str = "PAMU_CLAUDE_SETTING_SOURCES";

/// Env var pointing the Claude SDK bridge to a temporary restricted `--settings` JSON file.
pub(crate) const CLAUDE_RESTRICTED_SETTINGS_FILE_ENV: &str = "PAMU_CLAUDE_RESTRICTED_SETTINGS_FILE";

/// Env var scrubbed from bridge environment so hydrated external MCP secrets travel only over stdin.
pub(crate) const CLAUDE_MCP_SERVERS_ENV: &str = "PAMU_CLAUDE_MCP_SERVERS_JSON";

/// Builds the native Claude Agent SDK `mcpServers` map value from authorized servers.
/// Returns `None` when no external MCP servers are authorized for this session.
pub(crate) fn build_claude_mcp_servers_value(
    policy: &WorkspaceSessionTrustPolicy,
) -> Option<Value> {
    if policy.external_mcp_servers.is_empty() {
        return None;
    }
    let mut map = Map::new();
    for server in &policy.external_mcp_servers {
        let entry = match &server.transport {
            HydratedExternalMcpTransport::Stdio {
                command, args, env, ..
            } => {
                let mut obj = Map::new();
                obj.insert("type".into(), json!("stdio"));
                obj.insert("command".into(), json!(command));
                if !args.is_empty() {
                    obj.insert("args".into(), json!(args));
                }
                if !env.is_empty() {
                    let env_map: Map<String, Value> = env
                        .iter()
                        .map(|(k, v)| (k.clone(), Value::String(v.clone())))
                        .collect();
                    obj.insert("env".into(), Value::Object(env_map));
                }
                Value::Object(obj)
            }
            HydratedExternalMcpTransport::StreamableHttp(remote) => build_claude_remote_entry(
                "http",
                &remote.url,
                &remote.headers,
                remote.bearer_token.as_deref(),
            ),
            HydratedExternalMcpTransport::Sse(remote) => build_claude_remote_entry(
                "sse",
                &remote.url,
                &remote.headers,
                remote.bearer_token.as_deref(),
            ),
        };
        map.insert(server.name.clone(), entry);
    }
    Some(Value::Object(map))
}

/// Builds one Claude SDK `http` or `sse` MCP server config object with optional Bearer header.
fn build_claude_remote_entry(
    kind: &str,
    url: &str,
    headers: &[(String, String)],
    bearer_token: Option<&str>,
) -> Value {
    let mut obj = Map::new();
    obj.insert("type".into(), json!(kind));
    obj.insert("url".into(), json!(url));
    let token = bearer_token.filter(|t| !t.is_empty());
    let mut header_map: Map<String, Value> = headers
        .iter()
        .filter(|(k, _)| !(token.is_some() && k.eq_ignore_ascii_case("authorization")))
        .map(|(k, v)| (k.clone(), Value::String(v.clone())))
        .collect();
    if let Some(token) = token {
        header_map.insert(
            "Authorization".into(),
            Value::String(format!("Bearer {token}")),
        );
    }
    if !header_map.is_empty() {
        obj.insert("headers".into(), Value::Object(header_map));
    }
    Value::Object(obj)
}

/// RAII handle owning a temporary `0600` restricted Claude settings JSON file removed automatically on drop.
pub(crate) struct ClaudeTrustSettingsGuard {
    file: NamedTempFile,
}

impl ClaudeTrustSettingsGuard {
    /// Returns the filesystem path of the materialized restricted settings JSON file.
    pub(crate) fn path(&self) -> &Path {
        self.file.path()
    }
}

/// Returns the comma-separated `settingSources` value for `policy` (`"user"` when untrusted).
pub(crate) fn setting_sources_env_value(policy: &WorkspaceSessionTrustPolicy) -> &'static str {
    if policy.workspace_extensions_trusted {
        "user,project,local"
    } else {
        "user"
    }
}

/// Builds the restricted Claude settings JSON payload enforcing Layer 2 untrusted workspace guards.
/// Returns `None` only when workspace extensions are trusted and no `.mcp.json` servers are disabled.
pub(crate) fn build_restricted_settings_payload(
    policy: &WorkspaceSessionTrustPolicy,
) -> Option<Value> {
    if policy.workspace_extensions_trusted && policy.disabled_workspace_mcp_names.is_empty() {
        return None;
    }

    let mut disabled = policy.disabled_workspace_mcp_names.clone();
    disabled.sort();
    disabled.dedup();

    let mut obj = Map::new();
    obj.insert("disabledMcpjsonServers".into(), json!(disabled));

    if !policy.workspace_extensions_trusted {
        // Block project hooks, the 5 shell helper hooks, and project env overrides.
        obj.insert("disableAllHooks".into(), Value::Bool(true));
        obj.insert("apiKeyHelper".into(), Value::String(String::new()));
        obj.insert("awsCredentialExport".into(), Value::String(String::new()));
        obj.insert("awsAuthRefresh".into(), Value::String(String::new()));
        obj.insert("otelHeadersHelper".into(), Value::String(String::new()));
        obj.insert(
            "statusLine".into(),
            json!({ "type": "command", "command": "" }),
        );
        obj.insert("env".into(), json!({}));
    }

    Some(Value::Object(obj))
}

/// Materializes the restricted settings JSON payload to a `0600` temp file via `tempfile` when required by `policy`.
pub(crate) fn materialize_restricted_settings_file(
    policy: &WorkspaceSessionTrustPolicy,
) -> Result<Option<ClaudeTrustSettingsGuard>, String> {
    let Some(payload) = build_restricted_settings_payload(policy) else {
        return Ok(None);
    };
    let serialized = serde_json::to_vec_pretty(&payload)
        .map_err(|err| format!("无法序列化 Claude 受限安全配置：{err}"))?;
    let mut file = tempfile::Builder::new()
        .prefix("pamu-claude-restricted-")
        .suffix(".json")
        .tempfile()
        .map_err(|err| format!("无法创建 Claude 受限安全配置文件：{err}"))?;
    file.write_all(&serialized)
        .and_then(|()| file.flush())
        .map_err(|err| format!("无法写入 Claude 受限安全配置文件：{err}"))?;
    Ok(Some(ClaudeTrustSettingsGuard { file }))
}
