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

/// Descriptor of one supported workspace MCP declaration file in precedence order.
struct WorkspaceMcpFileSpec {
    rel_path: &'static str,
    root_keys: &'static [&'static str],
}

/// Workspace MCP config files scanned in strict precedence order (`.mcp.json` > `.cursor/mcp.json` > `.vscode/mcp.json`).
const WORKSPACE_MCP_FILE_SPECS: &[WorkspaceMcpFileSpec] = &[
    WorkspaceMcpFileSpec {
        rel_path: ".mcp.json",
        root_keys: &["mcpServers"],
    },
    WorkspaceMcpFileSpec {
        rel_path: ".cursor/mcp.json",
        root_keys: &["mcpServers"],
    },
    WorkspaceMcpFileSpec {
        rel_path: ".vscode/mcp.json",
        root_keys: &["servers", "mcpServers"],
    },
];

/// Resolves `<canonical_root>/<rel_path>` under the read-only local non-network boundary,
/// allowing local symlinks/junctions while blocking UNC/network paths and cyclic links.
fn resolve_local_workspace_mcp_file(
    canonical_root: &Path,
    rel_path: &str,
    diagnostics: &mut Vec<ExtensionDiscoveryDiagnostic>,
) -> Option<PathBuf> {
    let mcp_path = canonical_root.join(rel_path);
    if let Err(err) = fs::symlink_metadata(&mcp_path) {
        if err.kind() != std::io::ErrorKind::NotFound {
            diagnostics.push(mcp_diagnostic(
                "workspace_mcp_unreadable",
                ExtensionDiagnosticSeverity::Warning,
                Some(rel_path.into()),
                format!("Unable to inspect {rel_path}: {err}"),
            ));
        }
        return None;
    }

    match resolve_local_canonical_path_from_base(canonical_root, Path::new(rel_path)) {
        Ok((target, _)) => Some(target),
        Err(err) => {
            diagnostics.push(local_path_error_diagnostic(
                ExtensionDiagnosticDomain::Mcp,
                Some(rel_path.into()),
                &err,
                "workspace_mcp_unreadable",
                ExtensionDiagnosticSeverity::Warning,
                rel_path,
            ));
            None
        }
    }
}

/// Canonical workspace MCP server declaration parsed from disk (`.mcp.json`, `.cursor/mcp.json`, or `.vscode/mcp.json`).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct WorkspaceMcpDeclaration {
    pub name: String,
    pub source_path: String,
    pub transport_kind: ExternalMcpTransportKind,
    pub command: Option<String>,
    pub args: Vec<String>,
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

/// Reads and validates `<canonical_root>/<rel_path>` safely under the read-only local boundary.
fn read_validated_workspace_mcp_json(
    canonical_root: &Path,
    rel_path: &str,
    diagnostics: &mut Vec<ExtensionDiscoveryDiagnostic>,
) -> Option<Value> {
    let resolved_path = resolve_local_workspace_mcp_file(canonical_root, rel_path, diagnostics)?;

    let bytes = match read_bounded_regular_file(&resolved_path, MAX_WORKSPACE_MCP_FILE_BYTES) {
        Ok(bytes) => bytes,
        Err(BoundedFileReadError::NotRegularFile) => return None,
        Err(BoundedFileReadError::TooLarge) => {
            diagnostics.push(mcp_diagnostic(
                "workspace_mcp_too_large",
                ExtensionDiagnosticSeverity::Warning,
                Some(rel_path.into()),
                format!("Skipped {rel_path} because it exceeds the 1 MiB size bound"),
            ));
            return None;
        }
        Err(BoundedFileReadError::Io(err)) => {
            diagnostics.push(mcp_diagnostic(
                "workspace_mcp_unreadable",
                ExtensionDiagnosticSeverity::Warning,
                Some(rel_path.into()),
                format!("Unable to read {rel_path}: {err}"),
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
                Some(rel_path.into()),
                format!("Unable to decode {rel_path} as UTF-8: {err}"),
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
                Some(rel_path.into()),
                format!("Failed to parse {rel_path}: {err}"),
            ));
            None
        }
    }
}

/// Scans `<execution_root>/.mcp.json`, `.cursor/mcp.json`, and `.vscode/mcp.json` under the
/// read-only local boundary with deterministic precedence, 64-entry cap, and per-entry isolation.
pub fn discover_workspace_mcp_declarations(execution_root: &Path) -> DiscoveredWorkspaceMcp {
    let mut result = DiscoveredWorkspaceMcp::default();
    let (canonical_root, _) = match resolve_local_canonical_path(execution_root) {
        Ok(res) => res,
        Err(LocalPathError::NetworkPath) => {
            result.diagnostics.push(mcp_diagnostic(
                "symlink_escape",
                ExtensionDiagnosticSeverity::Warning,
                Some(".mcp.json".into()),
                "Skipped workspace MCP discovery because execution root targets a network/UNC path",
            ));
            return result;
        }
        Err(_) => return result,
    };

    let mut seen_cross_file_ci = BTreeSet::new();
    for spec in WORKSPACE_MCP_FILE_SPECS {
        scan_workspace_mcp_file(&canonical_root, spec, &mut seen_cross_file_ci, &mut result);
    }
    result
}

/// Parses one workspace MCP JSON file and merges entries into `result` honoring higher-precedence names.
fn scan_workspace_mcp_file(
    canonical_root: &Path,
    spec: &WorkspaceMcpFileSpec,
    seen_cross_file_ci: &mut BTreeSet<String>,
    result: &mut DiscoveredWorkspaceMcp,
) {
    let Some(parsed) =
        read_validated_workspace_mcp_json(canonical_root, spec.rel_path, &mut result.diagnostics)
    else {
        return;
    };

    let mut seen_in_file_ci = BTreeSet::new();
    for root_key in spec.root_keys {
        let Some(raw_section) = parsed.get(*root_key) else {
            continue;
        };
        let Some(servers_obj) = raw_section.as_object() else {
            result.diagnostics.push(mcp_diagnostic(
                "workspace_mcp_parse_failed",
                ExtensionDiagnosticSeverity::Warning,
                Some(spec.rel_path.into()),
                format!(
                    "Field '{root_key}' in {} must be a JSON object",
                    spec.rel_path
                ),
            ));
            continue;
        };
        merge_workspace_mcp_section(
            spec.rel_path,
            servers_obj,
            &mut seen_in_file_ci,
            seen_cross_file_ci,
            result,
        );
    }
}

/// Merges one JSON server map (`mcpServers` or `servers`) in deterministic key order.
fn merge_workspace_mcp_section(
    rel_path: &str,
    servers_obj: &Map<String, Value>,
    seen_in_file_ci: &mut BTreeSet<String>,
    seen_cross_file_ci: &mut BTreeSet<String>,
    result: &mut DiscoveredWorkspaceMcp,
) {
    let sorted_entries: BTreeMap<&String, &Value> = servers_obj.iter().collect();
    for (name, entry_val) in sorted_entries {
        let trimmed = name.trim();
        if trimmed.is_empty() {
            result.diagnostics.push(mcp_diagnostic(
                "workspace_mcp_entry_invalid",
                ExtensionDiagnosticSeverity::Warning,
                Some(rel_path.into()),
                "Skipped workspace MCP entry with an empty server name",
            ));
            continue;
        }
        let lower = trimmed.to_ascii_lowercase();
        if seen_cross_file_ci.contains(&lower) && !seen_in_file_ci.contains(&lower) {
            // Higher-precedence workspace MCP file already declared this server name.
            continue;
        }
        if name.as_str() != trimmed || !seen_in_file_ci.insert(lower.clone()) {
            result.all_declared_names.push(trimmed.to_string());
            result.diagnostics.push(mcp_diagnostic(
                "workspace_mcp_entry_invalid",
                ExtensionDiagnosticSeverity::Warning,
                Some(format!("{rel_path}#{trimmed}")),
                "Skipped workspace MCP entry with untrimmed or duplicate server name",
            ));
            continue;
        }
        seen_cross_file_ci.insert(lower);
        result.all_declared_names.push(trimmed.to_string());
        if result.declarations.len() >= MAX_WORKSPACE_EXTERNAL_MCP_SERVERS {
            if !result.truncated {
                result.truncated = true;
                result.diagnostics.push(mcp_diagnostic(
                    "workspace_mcp_limit_reached",
                    ExtensionDiagnosticSeverity::Warning,
                    Some(rel_path.into()),
                    format!(
                        "Workspace MCP declarations exceed {MAX_WORKSPACE_EXTERNAL_MCP_SERVERS} servers; extra entries were omitted"
                    ),
                ));
            }
            continue;
        }
        match parse_workspace_mcp_entry(trimmed, rel_path, entry_val) {
            Ok(decl) => result.declarations.push(decl),
            Err(message) => result.diagnostics.push(mcp_diagnostic(
                "workspace_mcp_entry_invalid",
                ExtensionDiagnosticSeverity::Warning,
                Some(format!("{rel_path}#{trimmed}")),
                message,
            )),
        }
    }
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
                source_label: decl.source_path.clone(),
                source_path: Some(decl.source_path.clone()),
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

/// Evaluates `SessionMcpPolicy` for one workspace execution root, collecting ONLY
/// `.mcp.json` server names explicitly disabled via `workspace_extension_overrides` or
/// shadowed by an effectively enabled `UserPamu` MCP server. Unparsed or over-limit
/// `.mcp.json` entries stay out of `disabled_workspace_mcp_names` so native loaders pass them through.
pub fn evaluate_workspace_session_trust_policy(
    execution_root: &Path,
    overrides: &[WorkspaceExtensionOverride],
    enabled_user_names: &BTreeSet<String>,
) -> SessionMcpPolicy {
    let discovered = discover_workspace_mcp_declarations(execution_root);
    let mut disabled = Vec::new();
    for name in &discovered.all_declared_names {
        let shadowed = enabled_user_names.contains(&name.to_ascii_lowercase());
        let explicitly_disabled = overrides
            .iter()
            .find(|entry| {
                entry.extension_kind == WorkspaceExtensionKind::McpServer
                    && entry.extension_key == *name
            })
            .is_some_and(|entry| !entry.is_enabled);
        if shadowed || explicitly_disabled {
            disabled.push(name.clone());
        }
    }

    SessionMcpPolicy {
        disabled_workspace_mcp_names: disabled,
        external_mcp_servers: Vec::new(),
        external_mcp_fingerprint: String::new(),
    }
}

/// Parses and validates one entry inside a workspace MCP server map.
fn parse_workspace_mcp_entry(
    name: &str,
    source_path: &str,
    value: &Value,
) -> Result<WorkspaceMcpDeclaration, String> {
    let obj = value
        .as_object()
        .ok_or_else(|| format!("MCP server '{name}' must be a JSON object"))?;

    let raw_type = obj
        .get("type")
        .or_else(|| obj.get("transport"))
        .and_then(Value::as_str)
        .map(|s| s.trim().to_ascii_lowercase());

    let command = optional_trimmed_string(obj, "command")?;
    let url = match optional_trimmed_string(obj, "url")? {
        Some(value) => Some(value),
        None => match optional_trimmed_string(obj, "httpUrl")? {
            Some(value) => Some(value),
            None => optional_trimmed_string(obj, "serverUrl")?,
        },
    };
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
            if !pamu_provider_api::is_valid_remote_mcp_url_template(u, true) {
                return Err(format!(
                    "Remote MCP server '{name}' URL must be a valid http:// or https:// URL or template"
                ));
            }
        }
    }

    Ok(WorkspaceMcpDeclaration {
        name: name.to_string(),
        source_path: source_path.to_string(),
        transport_kind,
        command,
        args,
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
