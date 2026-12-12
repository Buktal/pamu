//! Read-only `.mcp.json` workspace declaration scanner, canonical SHA-256 declaration digest,
//! backend-redacted review projection, native provider workspace config notices, and Fail-Closed
//! `WorkspaceSessionTrustPolicy` evaluation for untrusted repositories.
//!
//! Enforces the 64-server per-workspace cap (`MAX_WORKSPACE_EXTERNAL_MCP_SERVERS`), isolates
//! malformed entries into diagnostics without failing sibling entries, strips URL credentials/query
//! parameters and all env/header plaintext values in redacted review JSON, and never follows
//! symlinks or junctions escaping the workspace root.

use std::{
    collections::{BTreeMap, BTreeSet},
    fs,
    path::Path,
};

use pamu_provider_api::{
    ExternalMcpTransportKind, MAX_WORKSPACE_EXTERNAL_MCP_SERVERS, WorkspaceSessionTrustPolicy,
};
use serde::Serialize;
use serde_json::{Map, Value};

use crate::{
    extensions::{
        ExtensionDiscoveryDiagnostic, McpConflictState, McpServerSource, McpServerState,
        McpServerStatus, WorkspaceExtensionKind, WorkspaceExtensionOverride,
        WorkspaceExtensionTrustRecord, WorkspaceExtensionTrustStatus, WorkspaceNativeConfigNotice,
        compute_declaration_digest, redact_declaration_url,
    },
    storage::Store,
};

/// Maximum raw `.mcp.json` file size read from a workspace (1 MiB) to bound parsing memory.
const MAX_WORKSPACE_MCP_FILE_BYTES: u64 = 1024 * 1024;

/// Placeholder replacing plaintext environment variable and HTTP header values in review projections.
const REDACTED_PLACEHOLDER: &str = "[REDACTED]";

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
    pub declaration_digest: String,
    pub redacted_declaration_json: String,
}

/// Complete outcome of scanning one execution root's `.mcp.json`.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct DiscoveredWorkspaceMcp {
    pub declarations: Vec<WorkspaceMcpDeclaration>,
    /// All server names declared in `.mcp.json` (including invalid/overflow entries) so untrusted
    /// workspaces still explicitly disable every name in provider guard configs.
    pub all_declared_names: Vec<String>,
    pub truncated: bool,
    pub diagnostics: Vec<ExtensionDiscoveryDiagnostic>,
}

/// Deterministic structure serialized to canonical JSON for SHA-256 declaration digest computation.
#[derive(Serialize)]
struct CanonicalWorkspaceMcpDigestInput<'a> {
    name: &'a str,
    transport_kind: ExternalMcpTransportKind,
    command: Option<&'a str>,
    args: &'a [String],
    cwd: Option<&'a str>,
    url: Option<&'a str>,
    env: &'a BTreeMap<String, String>,
    headers: &'a BTreeMap<String, String>,
}

/// Scans `<execution_root>/.mcp.json` safely with symlink escape guard, 64-entry cap, and per-entry isolation.
pub fn discover_workspace_mcp_declarations(execution_root: &Path) -> DiscoveredWorkspaceMcp {
    let mut result = DiscoveredWorkspaceMcp::default();
    let mcp_path = execution_root.join(".mcp.json");
    let meta = match fs::symlink_metadata(&mcp_path) {
        Ok(meta) => meta,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return result,
        Err(err) => {
            result.diagnostics.push(ExtensionDiscoveryDiagnostic {
                code: "workspace_mcp_unreadable".into(),
                severity: "warning".into(),
                path: Some(".mcp.json".into()),
                message: format!("Unable to inspect .mcp.json: {err}"),
            });
            return result;
        }
    };

    if !is_within_workspace_boundary(execution_root, &mcp_path, meta.file_type().is_symlink()) {
        result.diagnostics.push(ExtensionDiscoveryDiagnostic {
            code: "symlink_escape".into(),
            severity: "warning".into(),
            path: Some(".mcp.json".into()),
            message: "Skipped .mcp.json because it resolves outside the workspace boundary".into(),
        });
        return result;
    }

    let file_meta = match fs::metadata(&mcp_path) {
        Ok(m) if m.is_file() => m,
        Ok(_) => return result,
        Err(err) => {
            result.diagnostics.push(ExtensionDiscoveryDiagnostic {
                code: "workspace_mcp_unreadable".into(),
                severity: "warning".into(),
                path: Some(".mcp.json".into()),
                message: format!("Unable to read .mcp.json metadata: {err}"),
            });
            return result;
        }
    };

    if file_meta.len() > MAX_WORKSPACE_MCP_FILE_BYTES {
        result.diagnostics.push(ExtensionDiscoveryDiagnostic {
            code: "workspace_mcp_too_large".into(),
            severity: "warning".into(),
            path: Some(".mcp.json".into()),
            message: "Skipped .mcp.json because it exceeds the 1 MiB size bound".into(),
        });
        return result;
    }

    let raw = match fs::read_to_string(&mcp_path) {
        Ok(content) => content,
        Err(err) => {
            result.diagnostics.push(ExtensionDiscoveryDiagnostic {
                code: "workspace_mcp_unreadable".into(),
                severity: "warning".into(),
                path: Some(".mcp.json".into()),
                message: format!("Unable to read .mcp.json: {err}"),
            });
            return result;
        }
    };

    let parsed: Value = match serde_json::from_str(&raw) {
        Ok(value) => value,
        Err(err) => {
            result.diagnostics.push(ExtensionDiscoveryDiagnostic {
                code: "workspace_mcp_parse_failed".into(),
                severity: "warning".into(),
                path: Some(".mcp.json".into()),
                message: format!("Failed to parse .mcp.json: {err}"),
            });
            return result;
        }
    };

    let Some(servers_obj) = parsed.get("mcpServers").and_then(Value::as_object) else {
        if parsed.get("mcpServers").is_some() {
            result.diagnostics.push(ExtensionDiscoveryDiagnostic {
                code: "workspace_mcp_parse_failed".into(),
                severity: "warning".into(),
                path: Some(".mcp.json".into()),
                message: "Field 'mcpServers' in .mcp.json must be a JSON object".into(),
            });
        }
        return result;
    };

    // Sort keys deterministically so truncation and digests are reproducible across platforms.
    let sorted_entries: BTreeMap<&String, &Value> = servers_obj.iter().collect();
    for (name, entry_val) in sorted_entries {
        let trimmed = name.trim();
        if trimmed.is_empty() {
            result.diagnostics.push(ExtensionDiscoveryDiagnostic {
                code: "workspace_mcp_entry_invalid".into(),
                severity: "warning".into(),
                path: Some(".mcp.json".into()),
                message: "Skipped workspace MCP entry with an empty server name".into(),
            });
            continue;
        }
        result.all_declared_names.push(trimmed.to_string());
        if result.declarations.len() >= MAX_WORKSPACE_EXTERNAL_MCP_SERVERS {
            if !result.truncated {
                result.truncated = true;
                result.diagnostics.push(ExtensionDiscoveryDiagnostic {
                    code: "workspace_mcp_limit_reached".into(),
                    severity: "warning".into(),
                    path: Some(".mcp.json".into()),
                    message: format!(
                        "Workspace .mcp.json declares more than {MAX_WORKSPACE_EXTERNAL_MCP_SERVERS} servers; extra entries were omitted"
                    ),
                });
            }
            continue;
        }
        match parse_workspace_mcp_entry(trimmed, entry_val) {
            Ok(decl) => result.declarations.push(decl),
            Err(message) => result.diagnostics.push(ExtensionDiscoveryDiagnostic {
                code: "workspace_mcp_entry_invalid".into(),
                severity: "warning".into(),
                path: Some(format!(".mcp.json#{trimmed}")),
                message,
            }),
        }
    }

    result
}

/// Evaluates trust status for one workspace declaration against persisted trust rows.
pub fn evaluate_declaration_trust_status(
    trusts: &[WorkspaceExtensionTrustRecord],
    kind: WorkspaceExtensionKind,
    item_key: &str,
    current_digest: &str,
) -> WorkspaceExtensionTrustStatus {
    match trusts
        .iter()
        .find(|row| row.extension_kind == kind && row.item_key == item_key)
    {
        Some(row) if row.declaration_digest == current_digest => {
            WorkspaceExtensionTrustStatus::Trusted
        }
        Some(_) => WorkspaceExtensionTrustStatus::StaleDigest,
        None => WorkspaceExtensionTrustStatus::Untrusted,
    }
}

/// Projects discovered workspace `.mcp.json` entries into passive `McpServerState` records.
pub fn project_workspace_mcp_states(
    declarations: &[WorkspaceMcpDeclaration],
    trusts: &[WorkspaceExtensionTrustRecord],
    overrides: &[WorkspaceExtensionOverride],
    user_server_names: &BTreeSet<String>,
) -> Vec<McpServerState> {
    declarations
        .iter()
        .map(|decl| {
            let trust_status = evaluate_declaration_trust_status(
                trusts,
                WorkspaceExtensionKind::McpServer,
                &decl.name,
                &decl.declaration_digest,
            );
            let enabled = overrides
                .iter()
                .find(|entry| {
                    entry.extension_kind == WorkspaceExtensionKind::McpServer
                        && entry.item_key == decl.name
                })
                .is_none_or(|entry| entry.enabled);
            let conflict_state = if user_server_names.contains(&decl.name.to_ascii_lowercase()) {
                McpConflictState::ShadowedByUser
            } else {
                McpConflictState::None
            };
            let status = if trust_status != WorkspaceExtensionTrustStatus::Trusted {
                McpServerStatus::Untrusted
            } else if !enabled {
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
                trust_status: Some(trust_status),
                declaration_digest: Some(decl.declaration_digest.clone()),
                redacted_declaration_json: Some(decl.redacted_declaration_json.clone()),
                conflict_state,
                tool_count: None,
                tools: Vec::new(),
                last_diagnostic: None,
            }
        })
        .collect()
}

/// Computes a deterministic SHA-256 summary over all untrusted/stale workspace items for UI badge dismissal.
pub fn compute_untrusted_digest(states: &[McpServerState]) -> String {
    let mut parts: Vec<String> = states
        .iter()
        .filter(|s| {
            s.source == McpServerSource::WorkspaceDeclaration
                && s.trust_status != Some(WorkspaceExtensionTrustStatus::Trusted)
        })
        .map(|s| {
            format!(
                "{}:{}:{:?}",
                s.name,
                s.declaration_digest.as_deref().unwrap_or_default(),
                s.trust_status
            )
        })
        .collect();
    if parts.is_empty() {
        return String::new();
    }
    parts.sort_unstable();
    compute_declaration_digest(parts.join("\n").as_bytes())
}

/// Evaluates the Fail-Closed `WorkspaceSessionTrustPolicy` for one workspace execution root.
/// Any storage/corruption error forces untrusted mode and disables all discovered `.mcp.json` servers.
pub fn evaluate_workspace_session_trust_policy(
    execution_root: &Path,
    trusts_result: Result<&[WorkspaceExtensionTrustRecord], ()>,
    overrides_result: Result<&[WorkspaceExtensionOverride], ()>,
) -> WorkspaceSessionTrustPolicy {
    let discovered = discover_workspace_mcp_declarations(execution_root);
    let (Ok(trusts), Ok(overrides)) = (trusts_result, overrides_result) else {
        return WorkspaceSessionTrustPolicy {
            workspace_extensions_trusted: false,
            disabled_workspace_mcp_names: discovered.all_declared_names,
            external_mcp_servers: Vec::new(),
            external_mcp_fingerprint: String::new(),
        };
    };

    let mut disabled = Vec::new();
    let mut valid_by_name: BTreeMap<&str, &WorkspaceMcpDeclaration> = BTreeMap::new();
    for decl in &discovered.declarations {
        valid_by_name.insert(decl.name.as_str(), decl);
    }

    for name in &discovered.all_declared_names {
        let Some(decl) = valid_by_name.get(name.as_str()) else {
            disabled.push(name.clone());
            continue;
        };
        let trusted = evaluate_declaration_trust_status(
            trusts,
            WorkspaceExtensionKind::McpServer,
            &decl.name,
            &decl.declaration_digest,
        ) == WorkspaceExtensionTrustStatus::Trusted;
        let enabled = overrides
            .iter()
            .find(|entry| {
                entry.extension_kind == WorkspaceExtensionKind::McpServer
                    && entry.item_key == decl.name
            })
            .is_none_or(|entry| entry.enabled);
        if !trusted || !enabled {
            disabled.push(name.clone());
        }
    }

    // Project-level non-MCP extensions (hooks, shell helpers, project configs, Pi extensions)
    // require an explicit digest-anchored project trust grant and zero untrusted `.mcp.json` entries.
    let project_digest = compute_workspace_project_config_digest(execution_root);
    let has_project_grant = trusts.iter().any(|row| {
        matches!(
            row.extension_kind,
            WorkspaceExtensionKind::ProjectConfig
                | WorkspaceExtensionKind::ProjectHook
                | WorkspaceExtensionKind::ProjectExtension
        ) && row.declaration_digest == project_digest
    });
    let workspace_extensions_trusted = has_project_grant && disabled.is_empty();

    WorkspaceSessionTrustPolicy {
        workspace_extensions_trusted,
        disabled_workspace_mcp_names: disabled,
        external_mcp_servers: Vec::new(),
        external_mcp_fingerprint: String::new(),
    }
}

/// Evaluates a Fail-Closed `WorkspaceSessionTrustPolicy` directly against SQLite `store`
/// for one thread's optional parent `workspace_id` and physical `execution_root`.
pub(crate) fn resolve_store_workspace_trust_policy(
    store: &Store,
    workspace_id: Option<uuid::Uuid>,
    execution_root: &Path,
) -> WorkspaceSessionTrustPolicy {
    let Some(ws_id) = workspace_id else {
        return evaluate_workspace_session_trust_policy(execution_root, Err(()), Err(()));
    };
    let trusts = store.list_workspace_extension_trusts(ws_id);
    let overrides = store.list_workspace_extension_overrides(ws_id);
    evaluate_workspace_session_trust_policy(
        execution_root,
        trusts.as_deref().map_err(|_| ()),
        overrides.as_deref().map_err(|_| ()),
    )
}

/// Computes a deterministic SHA-256 digest over native project config files inside `execution_root`.
pub fn compute_workspace_project_config_digest(execution_root: &Path) -> String {
    const CONFIG_PATHS: &[&str] = &[
        ".claude/settings.json",
        ".claude/settings.local.json",
        ".codex/config.toml",
        "opencode.json",
        ".opencode/opencode.json",
        ".pi/settings.json",
        ".gemini/settings.json",
    ];
    let mut payload = String::new();
    for rel in CONFIG_PATHS {
        let full = execution_root.join(rel);
        if let Ok(meta) = fs::symlink_metadata(&full)
            && is_within_workspace_boundary(execution_root, &full, meta.file_type().is_symlink())
            && let Ok(bytes) = fs::read(&full)
        {
            payload.push_str(rel);
            payload.push(':');
            payload.push_str(&compute_declaration_digest(&bytes));
            payload.push('\n');
        }
    }
    compute_declaration_digest(payload.as_bytes())
}

/// Discovers honest read-only notices for native workspace configs when a provider protocol cannot
/// programmatically block them (remote OpenCode, Antigravity, or generic ACP).
pub fn discover_native_config_notices(
    execution_root: &Path,
    active_driver: Option<&str>,
    is_remote_opencode: bool,
) -> Vec<WorkspaceNativeConfigNotice> {
    let mut notices = Vec::new();
    let driver = active_driver.unwrap_or_default();

    if is_remote_opencode {
        notices.push(WorkspaceNativeConfigNotice {
            provider: "opencode".into(),
            relative_path: "opencode.json".into(),
            summary: "Remote OpenCode server controls project config loading; Pamu cannot enforce local OPENCODE_DISABLE_PROJECT_CONFIG on remote instances.".into(),
        });
    }

    let check_acp_files = driver.is_empty() || matches!(driver, "antigravity" | "acp");
    if check_acp_files {
        let candidates: &[(&str, &str, &str)] = &[
            (
                "antigravity",
                ".gemini/settings.json",
                "Workspace contains .gemini/settings.json; Antigravity ACP has no protocol switch to block native workspace config auto-loading.",
            ),
            (
                if driver == "antigravity" {
                    "antigravity"
                } else {
                    "acp"
                },
                ".mcp.json",
                "Pamu does not inject untrusted .mcp.json servers, but some ACP agents may read workspace .mcp.json directly without a client disable flag.",
            ),
        ];
        for (provider, rel, summary) in candidates {
            if driver == "acp" && *provider == "antigravity" {
                continue;
            }
            if execution_root.join(rel).is_file() {
                notices.push(WorkspaceNativeConfigNotice {
                    provider: (*provider).to_string(),
                    relative_path: (*rel).to_string(),
                    summary: (*summary).to_string(),
                });
            }
        }
    }

    notices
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

    let digest_input = CanonicalWorkspaceMcpDigestInput {
        name,
        transport_kind,
        command: command.as_deref(),
        args: &args,
        cwd: cwd.as_deref(),
        url: url.as_deref(),
        env: &env,
        headers: &headers,
    };
    let canonical_bytes = serde_json::to_vec(&digest_input)
        .map_err(|err| format!("Failed to canonicalize MCP server '{name}': {err}"))?;
    let declaration_digest = compute_declaration_digest(&canonical_bytes);
    let redacted_declaration_json = build_redacted_declaration_json(
        transport_kind,
        command.as_deref(),
        &args,
        cwd.as_deref(),
        url.as_deref(),
        &env,
        &headers,
    );

    Ok(WorkspaceMcpDeclaration {
        name: name.to_string(),
        transport_kind,
        command,
        args,
        cwd,
        url,
        env,
        headers,
        declaration_digest,
        redacted_declaration_json,
    })
}

/// Produces pretty-printed backend-redacted JSON hiding all env/header values and URL credentials/query.
fn build_redacted_declaration_json(
    transport_kind: ExternalMcpTransportKind,
    command: Option<&str>,
    args: &[String],
    cwd: Option<&str>,
    url: Option<&str>,
    env: &BTreeMap<String, String>,
    headers: &BTreeMap<String, String>,
) -> String {
    let mut root = Map::new();
    let kind_str = match transport_kind {
        ExternalMcpTransportKind::Stdio => "stdio",
        ExternalMcpTransportKind::StreamableHttp => "streamable_http",
        ExternalMcpTransportKind::Sse => "sse",
    };
    root.insert("type".into(), Value::String(kind_str.into()));
    if let Some(cmd) = command {
        root.insert("command".into(), Value::String(cmd.to_string()));
    }
    if !args.is_empty() {
        let safe_args = args
            .iter()
            .map(|arg| {
                if arg.contains("://") {
                    Value::String(redact_declaration_url(arg))
                } else {
                    Value::String(arg.clone())
                }
            })
            .collect();
        root.insert("args".into(), Value::Array(safe_args));
    }
    if let Some(dir) = cwd {
        root.insert("cwd".into(), Value::String(dir.to_string()));
    }
    if let Some(raw_url) = url {
        root.insert("url".into(), Value::String(redact_declaration_url(raw_url)));
    }
    if !env.is_empty() {
        let mut redacted_env = Map::new();
        for key in env.keys() {
            redacted_env.insert(key.clone(), Value::String(REDACTED_PLACEHOLDER.into()));
        }
        root.insert("env".into(), Value::Object(redacted_env));
    }
    if !headers.is_empty() {
        let mut redacted_headers = Map::new();
        for key in headers.keys() {
            redacted_headers.insert(key.clone(), Value::String(REDACTED_PLACEHOLDER.into()));
        }
        root.insert("headers".into(), Value::Object(redacted_headers));
    }
    serde_json::to_string_pretty(&Value::Object(root)).unwrap_or_else(|_| "{}".into())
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
        out.insert(k.clone(), val_str.to_string());
    }
    Ok(out)
}

/// Verifies `candidate` does not escape `execution_root` via symlink or junction traversal.
fn is_within_workspace_boundary(execution_root: &Path, candidate: &Path, is_symlink: bool) -> bool {
    let Ok(canonical_root) = dunce::canonicalize(execution_root) else {
        return !is_symlink;
    };
    let Ok(canonical_target) = dunce::canonicalize(candidate) else {
        return false;
    };
    canonical_target.starts_with(&canonical_root)
}
