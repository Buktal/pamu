//! Read-only `.mcp.json` workspace declaration scanner and per-session disabled workspace MCP
//! evaluation.
//!
//! Enforces the 64-server per-workspace cap (`MAX_WORKSPACE_EXTERNAL_MCP_SERVERS`), isolates
//! malformed entries into diagnostics without failing sibling entries, follows local non-network
//! symlinks or Windows NTFS junctions, and blocks UNC/network paths and cyclic links.

use std::{
    collections::{BTreeMap, BTreeSet},
    fs,
    path::{Path, PathBuf},
};

use pamu_platform::{
    fs_atomic::{BoundedFileReadError, read_bounded_regular_file},
    paths::{LocalPathError, resolve_local_canonical_path, resolve_local_canonical_path_from_base},
};
use pamu_provider_api::{
    ExternalMcpServerConfig, ExternalMcpTransportKind, MAX_WORKSPACE_EXTERNAL_MCP_SERVERS,
    SessionMcpPolicy,
};
use serde_json::{Map, Value};

use crate::extensions::{
    ExtensionDiagnosticDomain, ExtensionDiagnosticSeverity, ExtensionDiscoveryDiagnostic,
    McpConflictState, McpServerSource, McpServerState, McpServerStatus, WorkspaceExtensionKind,
    WorkspaceExtensionOverride, diagnostics::local_path_error_diagnostic,
};

/// Maximum raw `.mcp.json` file size read from a workspace (1 MiB) to bound parsing memory.
const MAX_WORKSPACE_MCP_FILE_BYTES: u64 = 1024 * 1024;

/// Resolves `<execution_root>/.mcp.json` under the read-only local non-network boundary,
/// allowing local symlinks/junctions while blocking UNC/network paths and cyclic links.
fn resolve_local_workspace_mcp_path(
    execution_root: &Path,
    diagnostics: &mut Vec<ExtensionDiscoveryDiagnostic>,
) -> Option<PathBuf> {
    let (canonical_root, _) = match resolve_local_canonical_path(execution_root) {
        Ok(res) => res,
        Err(LocalPathError::NetworkPath) => {
            diagnostics.push(mcp_diagnostic(
                "symlink_escape",
                ExtensionDiagnosticSeverity::Warning,
                Some(".mcp.json".into()),
                "Skipped .mcp.json because execution root targets a network/UNC path",
            ));
            return None;
        }
        Err(_) => return None,
    };

    let mcp_path = canonical_root.join(".mcp.json");
    if let Err(err) = fs::symlink_metadata(&mcp_path) {
        if err.kind() != std::io::ErrorKind::NotFound {
            diagnostics.push(mcp_diagnostic(
                "workspace_mcp_unreadable",
                ExtensionDiagnosticSeverity::Warning,
                Some(".mcp.json".into()),
                format!("Unable to inspect .mcp.json: {err}"),
            ));
        }
        return None;
    }

    match resolve_local_canonical_path_from_base(&canonical_root, Path::new(".mcp.json")) {
        Ok((target, _)) => Some(target),
        Err(err) => {
            diagnostics.push(local_path_error_diagnostic(
                ExtensionDiagnosticDomain::Mcp,
                Some(".mcp.json".into()),
                &err,
                "workspace_mcp_unreadable",
                ExtensionDiagnosticSeverity::Warning,
                ".mcp.json",
            ));
            None
        }
    }
}

/// Canonical workspace `.mcp.json` server declaration parsed from disk.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct WorkspaceMcpDeclaration {
    pub name: String,
    pub transport_kind: ExternalMcpTransportKind,
    pub command: Option<String>,
    pub args: Vec<String>,
    pub cwd: Option<String>,
    pub url: Option<String>,
    pub env: BTreeMap<String, String>,
    pub headers: BTreeMap<String, String>,
}

/// Complete outcome of scanning one execution root's `.mcp.json`.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct DiscoveredWorkspaceMcp {
    pub declarations: Vec<WorkspaceMcpDeclaration>,
    /// All server names declared in `.mcp.json` (including invalid/overflow entries) so disabled
    /// or unparseable names are tracked deterministically.
    pub all_declared_names: Vec<String>,
    pub truncated: bool,
    pub diagnostics: Vec<ExtensionDiscoveryDiagnostic>,
}

/// Builds a typed workspace MCP discovery diagnostic entry.
fn mcp_diagnostic(
    code: &str,
    severity: ExtensionDiagnosticSeverity,
    path: Option<String>,
    message: impl Into<String>,
) -> ExtensionDiscoveryDiagnostic {
    ExtensionDiscoveryDiagnostic {
        domain: ExtensionDiagnosticDomain::Mcp,
        code: code.into(),
        severity,
        path,
        message: message.into(),
    }
}

/// Reads and validates `<execution_root>/.mcp.json` safely under the read-only local boundary.
fn read_validated_workspace_mcp_json(
    execution_root: &Path,
    diagnostics: &mut Vec<ExtensionDiscoveryDiagnostic>,
) -> Option<Value> {
    let resolved_path = resolve_local_workspace_mcp_path(execution_root, diagnostics)?;

    let bytes = match read_bounded_regular_file(&resolved_path, MAX_WORKSPACE_MCP_FILE_BYTES) {
        Ok(bytes) => bytes,
        Err(BoundedFileReadError::NotRegularFile) => return None,
        Err(BoundedFileReadError::TooLarge) => {
            diagnostics.push(mcp_diagnostic(
                "workspace_mcp_too_large",
                ExtensionDiagnosticSeverity::Warning,
                Some(".mcp.json".into()),
                "Skipped .mcp.json because it exceeds the 1 MiB size bound",
            ));
            return None;
        }
        Err(BoundedFileReadError::Io(err)) => {
            diagnostics.push(mcp_diagnostic(
                "workspace_mcp_unreadable",
                ExtensionDiagnosticSeverity::Warning,
                Some(".mcp.json".into()),
                format!("Unable to read .mcp.json: {err}"),
            ));
            return None;
        }
    };
    let raw = match String::from_utf8(bytes) {
        Ok(content) => content,
        Err(err) => {
            diagnostics.push(mcp_diagnostic(
                "workspace_mcp_unreadable",
                ExtensionDiagnosticSeverity::Warning,
                Some(".mcp.json".into()),
                format!("Unable to decode .mcp.json as UTF-8: {err}"),
            ));
            return None;
        }
    };

    match serde_json::from_str(&raw) {
        Ok(value) => Some(value),
        Err(err) => {
            diagnostics.push(mcp_diagnostic(
                "workspace_mcp_parse_failed",
                ExtensionDiagnosticSeverity::Warning,
                Some(".mcp.json".into()),
                format!("Failed to parse .mcp.json: {err}"),
            ));
            None
        }
    }
}

/// Scans `<execution_root>/.mcp.json` under the read-only local boundary with 64-entry cap and per-entry isolation.
pub fn discover_workspace_mcp_declarations(execution_root: &Path) -> DiscoveredWorkspaceMcp {
    let mut result = DiscoveredWorkspaceMcp::default();
    let Some(parsed) = read_validated_workspace_mcp_json(execution_root, &mut result.diagnostics)
    else {
        return result;
    };

    let Some(servers_obj) = parsed.get("mcpServers").and_then(Value::as_object) else {
        if parsed.get("mcpServers").is_some() {
            result.diagnostics.push(mcp_diagnostic(
                "workspace_mcp_parse_failed",
                ExtensionDiagnosticSeverity::Warning,
                Some(".mcp.json".into()),
                "Field 'mcpServers' in .mcp.json must be a JSON object",
            ));
        }
        return result;
    };

    // Sort keys deterministically so truncation and digests are reproducible across platforms.
    let sorted_entries: BTreeMap<&String, &Value> = servers_obj.iter().collect();
    let mut seen_trimmed = BTreeSet::new();
    for (name, entry_val) in sorted_entries {
        let trimmed = name.trim();
        if trimmed.is_empty() {
            result.diagnostics.push(mcp_diagnostic(
                "workspace_mcp_entry_invalid",
                ExtensionDiagnosticSeverity::Warning,
                Some(".mcp.json".into()),
                "Skipped workspace MCP entry with an empty server name",
            ));
            continue;
        }
        result.all_declared_names.push(trimmed.to_string());
        if name.as_str() != trimmed || !seen_trimmed.insert(trimmed.to_string()) {
            result.diagnostics.push(mcp_diagnostic(
                "workspace_mcp_entry_invalid",
                ExtensionDiagnosticSeverity::Warning,
                Some(format!(".mcp.json#{trimmed}")),
                "Skipped workspace MCP entry with untrimmed or duplicate server name",
            ));
            continue;
        }
        if result.declarations.len() >= MAX_WORKSPACE_EXTERNAL_MCP_SERVERS {
            if !result.truncated {
                result.truncated = true;
                result.diagnostics.push(mcp_diagnostic(
                    "workspace_mcp_limit_reached",
                    ExtensionDiagnosticSeverity::Warning,
                    Some(".mcp.json".into()),
                    format!(
                        "Workspace .mcp.json declares more than {MAX_WORKSPACE_EXTERNAL_MCP_SERVERS} servers; extra entries were omitted"
                    ),
                ));
            }
            continue;
        }
        match parse_workspace_mcp_entry(trimmed, entry_val) {
            Ok(decl) => result.declarations.push(decl),
            Err(message) => result.diagnostics.push(mcp_diagnostic(
                "workspace_mcp_entry_invalid",
                ExtensionDiagnosticSeverity::Warning,
                Some(format!(".mcp.json#{trimmed}")),
                message,
            )),
        }
    }

    result
}

/// Projects one persisted secret-free user external MCP server into a passive `McpServerState`.
pub fn project_user_mcp_state(
    config: &ExternalMcpServerConfig,
    overrides: &[WorkspaceExtensionOverride],
) -> McpServerState {
    let effective_enabled = overrides
        .iter()
        .find(|entry| {
            entry.extension_kind == WorkspaceExtensionKind::McpServer
                && entry.extension_key == config.id
        })
        .map_or(config.enabled, |entry| entry.is_enabled);
    let status = if effective_enabled {
        McpServerStatus::Disconnected
    } else {
        McpServerStatus::Disabled
    };
    McpServerState {
        id: config.id.clone(),
        name: config.name.clone(),
        source: McpServerSource::UserPamu,
        source_label: "Pamu".to_string(),
        source_path: None,
        transport_kind: config.transport.kind(),
        enabled: effective_enabled,
        status,
        conflict_state: McpConflictState::None,
        tool_count: None,
        tools: Vec::new(),
        last_diagnostic: None,
        native_import_preview: None,
    }
}

/// Projects discovered workspace `.mcp.json` entries into passive `McpServerState` records.
pub fn project_workspace_mcp_states(
    declarations: &[WorkspaceMcpDeclaration],
    overrides: &[WorkspaceExtensionOverride],
    user_server_names: &BTreeSet<String>,
) -> Vec<McpServerState> {
    declarations
        .iter()
        .map(|decl| {
            let enabled = overrides
                .iter()
                .find(|entry| {
                    entry.extension_kind == WorkspaceExtensionKind::McpServer
                        && entry.extension_key == decl.name
                })
                .is_none_or(|entry| entry.is_enabled);
            let conflict_state = if user_server_names.contains(&decl.name.to_ascii_lowercase()) {
                McpConflictState::ShadowedByUser
            } else {
                McpConflictState::None
            };
            let status = if !enabled {
                McpServerStatus::Disabled
            } else {
                McpServerStatus::Disconnected
            };
            McpServerState {
                id: format!("workspace:{}", decl.name),
                name: decl.name.clone(),
                source: McpServerSource::WorkspaceDeclaration,
                source_label: ".mcp.json".to_string(),
                source_path: Some(".mcp.json".to_string()),
                transport_kind: decl.transport_kind,
                enabled,
                status,
                conflict_state,
                tool_count: None,
                tools: Vec::new(),
                last_diagnostic: None,
                native_import_preview: None,
            }
        })
        .collect()
}

/// Evaluates `SessionMcpPolicy` for one workspace execution root, collecting only
/// `.mcp.json` server names explicitly disabled via `workspace_extension_overrides` or invalid.
pub fn evaluate_workspace_session_trust_policy(
    execution_root: &Path,
    overrides: &[WorkspaceExtensionOverride],
) -> SessionMcpPolicy {
    let discovered = discover_workspace_mcp_declarations(execution_root);
    let mut disabled = Vec::new();
    let valid_names: BTreeSet<&str> = discovered
        .declarations
        .iter()
        .map(|decl| decl.name.as_str())
        .collect();

    for name in &discovered.all_declared_names {
        if !valid_names.contains(name.as_str()) {
            disabled.push(name.clone());
            continue;
        }
        let enabled = overrides
            .iter()
            .find(|entry| {
                entry.extension_kind == WorkspaceExtensionKind::McpServer
                    && entry.extension_key == *name
            })
            .is_none_or(|entry| entry.is_enabled);
        if !enabled {
            disabled.push(name.clone());
        }
    }

    SessionMcpPolicy {
        disabled_workspace_mcp_names: disabled,
        external_mcp_servers: Vec::new(),
        external_mcp_fingerprint: String::new(),
    }
}

/// Parses and validates one entry inside `.mcp.json`'s `mcpServers` map.
fn parse_workspace_mcp_entry(name: &str, value: &Value) -> Result<WorkspaceMcpDeclaration, String> {
    let obj = value
        .as_object()
        .ok_or_else(|| format!("MCP server '{name}' must be a JSON object"))?;

    let raw_type = obj
        .get("type")
        .or_else(|| obj.get("transport"))
        .and_then(Value::as_str)
        .map(|s| s.trim().to_ascii_lowercase());

    let command = optional_trimmed_string(obj, "command")?;
    let url = optional_trimmed_string(obj, "url")?;
    let cwd = optional_trimmed_string(obj, "cwd")?;
    let args = parse_string_array(obj.get("args"), name, "args")?;
    let env = parse_string_map(obj.get("env"), name, "env")?;
    let headers = parse_string_map(obj.get("headers"), name, "headers")?;

    let transport_kind = match raw_type.as_deref() {
        Some("stdio") => ExternalMcpTransportKind::Stdio,
        Some("http" | "streamable_http" | "streamable-http" | "streamablehttp") => {
            ExternalMcpTransportKind::StreamableHttp
        }
        Some("sse") => ExternalMcpTransportKind::Sse,
        Some(other) => {
            return Err(format!(
                "MCP server '{name}' has unsupported transport type '{other}'"
            ));
        }
        None if command.is_some() => ExternalMcpTransportKind::Stdio,
        None if url.is_some() => ExternalMcpTransportKind::StreamableHttp,
        None => {
            return Err(format!(
                "MCP server '{name}' must specify either 'command' or 'url'"
            ));
        }
    };

    match transport_kind {
        ExternalMcpTransportKind::Stdio => {
            if command.is_none() {
                return Err(format!(
                    "Stdio MCP server '{name}' is missing required 'command'"
                ));
            }
        }
        ExternalMcpTransportKind::StreamableHttp | ExternalMcpTransportKind::Sse => {
            let Some(u) = url.as_deref() else {
                return Err(format!(
                    "Remote MCP server '{name}' is missing required 'url'"
                ));
            };
            if !(u.starts_with("http://") || u.starts_with("https://")) {
                return Err(format!(
                    "Remote MCP server '{name}' URL must start with http:// or https://"
                ));
            }
        }
    }

    Ok(WorkspaceMcpDeclaration {
        name: name.to_string(),
        transport_kind,
        command,
        args,
        cwd,
        url,
        env,
        headers,
    })
}

/// Extracts an optional trimmed non-empty string field, rejecting non-string values.
fn optional_trimmed_string(
    obj: &Map<String, Value>,
    field: &str,
) -> Result<Option<String>, String> {
    match obj.get(field) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(raw)) => {
            let trimmed = raw.trim();
            if trimmed.contains('\0') {
                return Err(format!("Field '{field}' contains invalid NUL character"));
            }
            Ok((!trimmed.is_empty()).then(|| trimmed.to_string()))
        }
        Some(_) => Err(format!("Field '{field}' must be a string")),
    }
}

/// Extracts a string array field (e.g. `args`), rejecting malformed non-string elements.
fn parse_string_array(
    value: Option<&Value>,
    server: &str,
    field: &str,
) -> Result<Vec<String>, String> {
    let Some(val) = value else {
        return Ok(Vec::new());
    };
    if val.is_null() {
        return Ok(Vec::new());
    }
    let arr = val
        .as_array()
        .ok_or_else(|| format!("Field '{field}' on MCP server '{server}' must be an array"))?;
    let mut out = Vec::with_capacity(arr.len());
    for item in arr {
        let s = item.as_str().ok_or_else(|| {
            format!("Field '{field}' on MCP server '{server}' must contain only strings")
        })?;
        if s.contains('\0') {
            return Err(format!(
                "Field '{field}' on MCP server '{server}' contains invalid NUL character"
            ));
        }
        out.push(s.to_string());
    }
    Ok(out)
}

/// Extracts a sorted string map (`env` or `headers`), rejecting non-string values.
fn parse_string_map(
    value: Option<&Value>,
    server: &str,
    field: &str,
) -> Result<BTreeMap<String, String>, String> {
    let Some(val) = value else {
        return Ok(BTreeMap::new());
    };
    if val.is_null() {
        return Ok(BTreeMap::new());
    }
    let obj = val
        .as_object()
        .ok_or_else(|| format!("Field '{field}' on MCP server '{server}' must be an object"))?;
    let mut out = BTreeMap::new();
    for (k, v) in obj {
        let val_str = v.as_str().ok_or_else(|| {
            format!("Field '{field}.{k}' on MCP server '{server}' must be a string")
        })?;
        let bad_char = |s: &str| {
            s.contains('\0') || (field == "headers" && (s.contains('\r') || s.contains('\n')))
        };
        if bad_char(k) || bad_char(val_str) {
            return Err(format!(
                "Field '{field}.{k}' on MCP server '{server}' contains invalid control character"
            ));
        }
        out.insert(k.clone(), val_str.to_string());
    }
    Ok(out)
}
