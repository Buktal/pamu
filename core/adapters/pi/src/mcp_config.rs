//! Temporary `0600` MCP server config and registration-failure report materializer for Pi RPC
//! sessions. Resolves Windows `.cmd`/`.bat` shims via `resolve_command_for_spawn` before writing
//! authorized internal and external MCP descriptors to private temp files auto-removed on drop.

use std::{ffi::OsStr, io::Write, path::Path};

use pamu_platform::{fs_atomic::read_bounded_regular_file, process};
use pamu_provider_api::{
    HydratedExternalMcpTransport, HydratedMcpEnvEntry, INTERNAL_PAMU_MCP_SERVER_ID,
    SessionMcpPolicy, redaction::redact_secrets_with_values,
};
use serde_json::{Map, Value, json};
use tempfile::NamedTempFile;

/// Env var passing the private `0600` MCP server config file path into Pi's embedded extension.
pub(crate) const MCP_CONFIG_FILE_ENV: &str = "PAMU_PI_MCP_CONFIG_FILE";

/// Maximum failure report JSON size read back from Pi's embedded MCP discovery extension (128 KiB).
const MAX_FAILURE_REPORT_BYTES: u64 = 128 * 1024;

/// Maximum number of per-server MCP registration failure notices surfaced per session startup.
const MAX_MCP_FAILURE_NOTICES: usize = 64;

/// RAII handle owning private `0600` Pi MCP config and failure-report files deleted on drop.
pub(crate) struct PiMcpConfigGuard {
    file: NamedTempFile,
    failure_report: NamedTempFile,
}

impl PiMcpConfigGuard {
    /// Returns the filesystem path of the materialized private MCP config file.
    pub(crate) fn path(&self) -> &Path {
        self.file.path()
    }

    /// Reads and secret-redacts any per-server MCP discovery failures recorded during Pi startup.
    pub(crate) fn read_registration_failures(
        &self,
        secret_values: &[String],
    ) -> Vec<(String, String)> {
        let Ok(bytes) =
            read_bounded_regular_file(self.failure_report.path(), MAX_FAILURE_REPORT_BYTES)
        else {
            return Vec::new();
        };
        if bytes.is_empty() {
            return Vec::new();
        }
        let Ok(parsed) = serde_json::from_slice::<Value>(&bytes) else {
            return Vec::new();
        };
        let Some(entries) = parsed.get("failures").and_then(Value::as_array) else {
            return Vec::new();
        };
        entries
            .iter()
            .take(MAX_MCP_FAILURE_NOTICES)
            .filter_map(|item| {
                let server_name = item
                    .get("serverName")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())?;
                let raw_detail = item
                    .get("detail")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .unwrap_or("MCP server registration failed");
                let detail = redact_secrets_with_values(raw_detail, secret_values);
                Some((server_name.to_string(), detail))
            })
            .collect()
    }
}

/// Resolves a Stdio MCP command via `resolve_command_for_spawn`, unwrapping Windows `.cmd`/`.bat`
/// Node shims directly into `(node_exe, [script_path, ...args])` to avoid `cmd.exe` spawn failures.
pub(crate) fn resolve_stdio_spawn_command(
    command: &str,
    args: &[String],
    server_env: &[HydratedMcpEnvEntry],
    instance_path_env: Option<&OsStr>,
) -> (String, Vec<String>) {
    let custom_path = server_env
        .iter()
        .find(|entry| {
            if cfg!(windows) {
                entry.name.eq_ignore_ascii_case("PATH")
            } else {
                entry.name == "PATH"
            }
        })
        .map(|entry| OsStr::new(entry.value.as_str()))
        .or(instance_path_env);

    let Some(resolved) = process::resolve_command_for_spawn(command, custom_path) else {
        return (command.to_string(), args.to_vec());
    };
    if process::is_node_script(&resolved) {
        let node = process::resolve_command_for_spawn("node", custom_path)
            .or_else(|| process::resolve_executable("node", None, process::native_entry).ok())
            .map(|p| p.to_string_lossy().into_owned())
            .unwrap_or_else(|| "node".to_string());
        let mut unwrapped_args = Vec::with_capacity(args.len() + 1);
        unwrapped_args.push(resolved.to_string_lossy().into_owned());
        unwrapped_args.extend(args.iter().cloned());
        return (node, unwrapped_args);
    }
    (resolved.to_string_lossy().into_owned(), args.to_vec())
}

/// Builds the JSON payload listing authorized MCP servers for Pi's embedded extension.
/// Returns `None` when `policy.external_mcp_servers` is empty.
pub(crate) fn build_pi_mcp_config_payload(
    policy: &SessionMcpPolicy,
    instance_path_env: Option<&OsStr>,
    failure_report_path: Option<&Path>,
) -> Option<Value> {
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
                    let (spawn_cmd, spawn_args) =
                        resolve_stdio_spawn_command(command, args, env, instance_path_env);
                    let env_map: Map<String, Value> = env
                        .iter()
                        .map(|entry| (entry.name.clone(), Value::String(entry.value.clone())))
                        .collect();
                    json!({
                        "type": "stdio",
                        "command": spawn_cmd,
                        "args": spawn_args,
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
    let mut payload = json!({ "servers": servers });
    if let Some(report_path) = failure_report_path {
        payload["failureReportPath"] = Value::String(report_path.to_string_lossy().into_owned());
    }
    Some(payload)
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

/// Materializes `policy.external_mcp_servers` into a `0600` temporary JSON file paired with a
/// private `0600` failure-report temp file via `tempfile`.
pub(crate) fn materialize_pi_mcp_config(
    policy: &SessionMcpPolicy,
    instance_path_env: Option<&OsStr>,
) -> Result<Option<PiMcpConfigGuard>, String> {
    if policy.external_mcp_servers.is_empty() {
        return Ok(None);
    }
    let failure_report = tempfile::Builder::new()
        .prefix("pamu-pi-mcp-failures-")
        .suffix(".json")
        .tempfile()
        .map_err(|err| format!("Failed to create Pi MCP failure report file: {err}"))?;
    let Some(payload) =
        build_pi_mcp_config_payload(policy, instance_path_env, Some(failure_report.path()))
    else {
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
    Ok(Some(PiMcpConfigGuard {
        file,
        failure_report,
    }))
}
