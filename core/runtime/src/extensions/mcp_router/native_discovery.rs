//! Read-only discovery of provider-native MCP configurations (Claude, Codex, OpenCode, Antigravity)
//! and deterministic 3-level conflict governance (User > Workspace; Pamu vs Native dedup/override).
//!
//! Strictly read-only: NEVER writes, patches, or deletes any user-owned provider config file.

use std::{
    collections::{BTreeMap, HashMap},
    fs,
    path::Path,
};

use pamu_provider_api::{
    ExternalMcpServerConfig, ExternalMcpTransportConfig, ExternalMcpTransportKind,
};
use serde_json::Value;

use crate::extensions::{
    McpConflictState, McpServerSource, McpServerState, McpServerStatus, WorkspaceMcpDeclaration,
    compute_declaration_digest, redact_declaration_url,
};

/// Maximum native provider config file size scanned (1 MiB).
const MAX_NATIVE_CONFIG_BYTES: u64 = 1024 * 1024;

/// One read-only native MCP server discovered from a provider's own config file.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ProviderNativeMcpEntry {
    pub provider: String,
    pub name: String,
    pub source_label: String,
    pub source_path: String,
    pub transport_kind: ExternalMcpTransportKind,
    pub fingerprint: String,
}

/// Discovers read-only native MCP configurations from user-global provider config files.
pub fn discover_provider_native_mcps(
    home_dir: Option<&Path>,
    active_driver: Option<&str>,
) -> Vec<ProviderNativeMcpEntry> {
    let Some(home) = home_dir else {
        return Vec::new();
    };
    let mut entries = Vec::new();
    let want = |driver: &str| active_driver.is_none_or(|d| d.is_empty() || d == driver);

    if want("claude") {
        scan_json_mcp_map(
            &home.join(".claude.json"),
            "mcpServers",
            "claude",
            "Claude (~/.claude.json)",
            &mut entries,
        );
        scan_json_mcp_map(
            &home.join(".claude").join("settings.json"),
            "mcpServers",
            "claude",
            "Claude (~/.claude/settings.json)",
            &mut entries,
        );
    }
    if want("codex") {
        scan_codex_toml_mcps(
            &home.join(".codex").join("config.toml"),
            "Codex (~/.codex/config.toml)",
            &mut entries,
        );
    }
    if want("opencode") {
        scan_json_mcp_map(
            &home.join(".config").join("opencode").join("opencode.json"),
            "mcp",
            "opencode",
            "OpenCode (~/.config/opencode/opencode.json)",
            &mut entries,
        );
    }
    if want("antigravity") {
        scan_json_mcp_map(
            &home.join(".gemini").join("settings.json"),
            "mcpServers",
            "antigravity",
            "Antigravity (~/.gemini/settings.json)",
            &mut entries,
        );
    }

    // Deduplicate identical `(provider, name)` entries keeping first-seen precedence.
    let mut seen = BTreeMap::new();
    let mut deduped = Vec::new();
    for entry in entries {
        let key = (entry.provider.clone(), entry.name.to_ascii_lowercase());
        if seen.insert(key, ()).is_none() {
            deduped.push(entry);
        }
    }
    deduped
}

/// Computes a stable conflict-comparison fingerprint for a user-level Pamu MCP config.
pub fn fingerprint_user_mcp_config(config: &ExternalMcpServerConfig) -> String {
    let payload = match &config.transport {
        ExternalMcpTransportConfig::Stdio {
            command, args, cwd, ..
        } => serde_json::json!({
            "kind": "stdio",
            "command": command.trim(),
            "args": args,
            "cwd": cwd.as_deref().map(str::trim),
        }),
        ExternalMcpTransportConfig::StreamableHttp { url, .. } => serde_json::json!({
            "kind": "streamable_http",
            "url": redact_declaration_url(url),
        }),
        ExternalMcpTransportConfig::Sse { url, .. } => serde_json::json!({
            "kind": "sse",
            "url": redact_declaration_url(url),
        }),
    };
    compute_declaration_digest(payload.to_string().as_bytes())
}

/// Computes a stable conflict-comparison fingerprint for a workspace `.mcp.json` declaration.
pub fn fingerprint_workspace_mcp(decl: &WorkspaceMcpDeclaration) -> String {
    let payload = match decl.transport_kind {
        ExternalMcpTransportKind::Stdio => serde_json::json!({
            "kind": "stdio",
            "command": decl.command.as_deref().map(str::trim),
            "args": &decl.args,
            "cwd": decl.cwd.as_deref().map(str::trim),
        }),
        ExternalMcpTransportKind::StreamableHttp => serde_json::json!({
            "kind": "streamable_http",
            "url": decl.url.as_deref().map(redact_declaration_url),
        }),
        ExternalMcpTransportKind::Sse => serde_json::json!({
            "kind": "sse",
            "url": decl.url.as_deref().map(redact_declaration_url),
        }),
    };
    compute_declaration_digest(payload.to_string().as_bytes())
}

/// Returns whether `active_driver` natively overrides a provider-native MCP server entry of the
/// same name when Pamu injects its per-session server definition.
fn driver_overrides_native_by_name(active_driver: Option<&str>) -> bool {
    matches!(active_driver, Some("codex" | "opencode"))
}

/// Applies honest conflict classification across User Pamu, Workspace `.mcp.json`, and
/// Provider Native MCP server projections:
/// 1. User Pamu > Workspace `.mcp.json` (workspace duplicate -> `ShadowedByUser`).
/// 2. Pamu vs Provider Native with identical fingerprint -> `DedupedIdentical`.
/// 3. Pamu vs Provider Native with same name and differing config:
///    - On providers supporting per-name override (`codex`, `opencode`): Pamu `OverridingNative`,
///      native `ShadowedByPamu` (`enabled = false`).
///    - On all other providers: both sides are honestly marked `CoexistsWithNative` (`enabled = true`)
///      instead of pretending cross-provider native suppression occurred.
pub fn reconcile_conflict_states(
    states: &mut Vec<McpServerState>,
    pamu_fingerprints: &HashMap<String, String>,
    native_entries: &[ProviderNativeMcpEntry],
    active_driver: Option<&str>,
) {
    let supports_override = driver_overrides_native_by_name(active_driver);
    let mut native_by_name: HashMap<String, &ProviderNativeMcpEntry> = HashMap::new();
    for native in native_entries {
        native_by_name
            .entry(native.name.to_ascii_lowercase())
            .or_insert(native);
    }

    let mut user_names = BTreeMap::new();
    for state in states.iter() {
        if state.source == McpServerSource::UserPamu {
            user_names.insert(state.name.to_ascii_lowercase(), state.id.clone());
        }
    }

    let mut pamu_effective_by_name: HashMap<String, (String, bool)> = HashMap::new();
    for state in states.iter_mut() {
        let lower = state.name.to_ascii_lowercase();
        if state.source == McpServerSource::WorkspaceDeclaration && user_names.contains_key(&lower)
        {
            state.conflict_state = McpConflictState::ShadowedByUser;
            continue;
        }
        let is_pamu_active = state.enabled && state.status != McpServerStatus::Untrusted;
        let fp = pamu_fingerprints
            .get(&state.id)
            .cloned()
            .unwrap_or_default();
        if let Some(native) = native_by_name.get(&lower)
            && is_pamu_active
        {
            if !fp.is_empty() && fp == native.fingerprint {
                state.conflict_state = McpConflictState::DedupedIdentical;
            } else if supports_override {
                state.conflict_state = McpConflictState::OverridingNative;
            } else {
                state.conflict_state = McpConflictState::CoexistsWithNative;
            }
            pamu_effective_by_name.insert(lower, (fp, true));
        }
    }

    for native in native_entries {
        let lower = native.name.to_ascii_lowercase();
        let conflict_state = match pamu_effective_by_name.get(&lower) {
            Some((pamu_fp, true)) if !pamu_fp.is_empty() && pamu_fp == &native.fingerprint => {
                McpConflictState::DedupedIdentical
            }
            Some((_, true)) if supports_override => McpConflictState::ShadowedByPamu,
            Some((_, true)) => McpConflictState::CoexistsWithNative,
            _ => McpConflictState::None,
        };
        let native_enabled = matches!(
            conflict_state,
            McpConflictState::None | McpConflictState::CoexistsWithNative
        );
        states.push(McpServerState {
            id: format!("native:{}:{}", native.provider, native.name),
            name: native.name.clone(),
            source: McpServerSource::ProviderNative,
            source_label: native.source_label.clone(),
            source_path: Some(native.source_path.clone()),
            transport_kind: native.transport_kind,
            enabled: native_enabled,
            status: McpServerStatus::Disconnected,
            trust_status: None,
            declaration_digest: None,
            redacted_declaration_json: None,
            conflict_state,
            tool_count: None,
            tools: Vec::new(),
            last_diagnostic: None,
        });
    }
}

/// Reads a JSON provider config file and extracts entries under `root_key` (`mcpServers` or `mcp`).
fn scan_json_mcp_map(
    path: &Path,
    root_key: &str,
    provider: &str,
    source_label: &str,
    out: &mut Vec<ProviderNativeMcpEntry>,
) {
    let Ok(meta) = fs::metadata(path) else {
        return;
    };
    if !meta.is_file() || meta.len() > MAX_NATIVE_CONFIG_BYTES {
        return;
    }
    let Ok(raw) = fs::read_to_string(path) else {
        return;
    };
    let Ok(parsed) = serde_json::from_str::<Value>(&raw) else {
        return;
    };
    let Some(map) = parsed.get(root_key).and_then(Value::as_object) else {
        return;
    };
    for (name, val) in map {
        let Some(obj) = val.as_object() else {
            continue;
        };
        // Support both standard string `command` + `args` and OpenCode's `command: [cmd, ...args]` array.
        let (command, array_args): (Option<String>, Vec<String>) = match obj.get("command") {
            Some(Value::String(s)) => {
                let trimmed = s.trim();
                (
                    (!trimmed.is_empty()).then(|| trimmed.to_string()),
                    Vec::new(),
                )
            }
            Some(Value::Array(arr)) => {
                let parts: Vec<String> = arr
                    .iter()
                    .filter_map(Value::as_str)
                    .map(str::to_string)
                    .collect();
                if let Some((first, rest)) = parts.split_first() {
                    let trimmed = first.trim();
                    (
                        (!trimmed.is_empty()).then(|| trimmed.to_string()),
                        rest.to_vec(),
                    )
                } else {
                    (None, Vec::new())
                }
            }
            _ => (None, Vec::new()),
        };
        let url = obj.get("url").and_then(Value::as_str).map(str::trim);
        let raw_type = obj
            .get("type")
            .and_then(Value::as_str)
            .map(|s| s.trim().to_ascii_lowercase());
        let transport_kind = match raw_type.as_deref() {
            Some("sse") => ExternalMcpTransportKind::Sse,
            Some("http" | "remote" | "streamable_http" | "streamable-http") => {
                ExternalMcpTransportKind::StreamableHttp
            }
            _ if command.is_some() => ExternalMcpTransportKind::Stdio,
            _ if url.is_some() => ExternalMcpTransportKind::StreamableHttp,
            _ => continue,
        };
        let explicit_args: Vec<String> = obj
            .get("args")
            .and_then(Value::as_array)
            .map(|arr| {
                arr.iter()
                    .filter_map(Value::as_str)
                    .map(str::to_string)
                    .collect()
            })
            .unwrap_or_default();
        let args = if explicit_args.is_empty() {
            array_args
        } else {
            explicit_args
        };
        let cwd = obj.get("cwd").and_then(Value::as_str).map(str::trim);
        let fp_payload = match transport_kind {
            ExternalMcpTransportKind::Stdio => serde_json::json!({
                "kind": "stdio",
                "command": command,
                "args": args,
                "cwd": cwd,
            }),
            ExternalMcpTransportKind::StreamableHttp => serde_json::json!({
                "kind": "streamable_http",
                "url": url.map(redact_declaration_url),
            }),
            ExternalMcpTransportKind::Sse => serde_json::json!({
                "kind": "sse",
                "url": url.map(redact_declaration_url),
            }),
        };
        out.push(ProviderNativeMcpEntry {
            provider: provider.to_string(),
            name: name.clone(),
            source_label: source_label.to_string(),
            source_path: path.to_string_lossy().into_owned(),
            transport_kind,
            fingerprint: compute_declaration_digest(fp_payload.to_string().as_bytes()),
        });
    }
}

/// Lightweight read-only parser for `[mcp_servers.<name>]` sections in `~/.codex/config.toml`.
fn scan_codex_toml_mcps(path: &Path, source_label: &str, out: &mut Vec<ProviderNativeMcpEntry>) {
    let Ok(meta) = fs::metadata(path) else {
        return;
    };
    if !meta.is_file() || meta.len() > MAX_NATIVE_CONFIG_BYTES {
        return;
    }
    let Ok(raw) = fs::read_to_string(path) else {
        return;
    };
    let mut current_name: Option<String> = None;
    let mut command: Option<String> = None;
    let mut args: Vec<String> = Vec::new();
    let mut cwd: Option<String> = None;
    let mut url: Option<String> = None;

    let flush = |name: Option<String>,
                 cmd: Option<String>,
                 cmd_args: Vec<String>,
                 cmd_cwd: Option<String>,
                 u: Option<String>,
                 out: &mut Vec<ProviderNativeMcpEntry>| {
        let Some(name) = name else {
            return;
        };
        let (kind, payload) = if let Some(cmd_str) = cmd {
            (
                ExternalMcpTransportKind::Stdio,
                serde_json::json!({ "kind": "stdio", "command": cmd_str, "args": cmd_args, "cwd": cmd_cwd }),
            )
        } else if let Some(u_str) = u {
            (
                ExternalMcpTransportKind::StreamableHttp,
                serde_json::json!({ "kind": "streamable_http", "url": redact_declaration_url(&u_str) }),
            )
        } else {
            return;
        };
        out.push(ProviderNativeMcpEntry {
            provider: "codex".into(),
            name,
            source_label: source_label.to_string(),
            source_path: path.to_string_lossy().into_owned(),
            transport_kind: kind,
            fingerprint: compute_declaration_digest(payload.to_string().as_bytes()),
        });
    };

    for line in raw.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        if trimmed.starts_with('[') && trimmed.ends_with(']') {
            flush(
                current_name.take(),
                command.take(),
                std::mem::take(&mut args),
                cwd.take(),
                url.take(),
                out,
            );
            let header = &trimmed[1..trimmed.len() - 1].trim();
            if let Some(rest) = header.strip_prefix("mcp_servers.") {
                let server_name = rest
                    .split('.')
                    .next()
                    .unwrap_or("")
                    .trim_matches('"')
                    .trim();
                if !server_name.is_empty() && !rest.contains('.') {
                    current_name = Some(server_name.to_string());
                }
            }
            continue;
        }
        if current_name.is_some()
            && let Some((k, v)) = trimmed.split_once('=')
        {
            let key = k.trim();
            let raw_val = v.trim();
            if key == "args" && raw_val.starts_with('[') && raw_val.ends_with(']') {
                args = serde_json::from_str::<Vec<String>>(raw_val).unwrap_or_default();
                continue;
            }
            let val = raw_val.trim_matches('"').trim_matches('\'');
            if key == "command" && !val.is_empty() {
                command = Some(val.to_string());
            } else if key == "cwd" && !val.is_empty() {
                cwd = Some(val.to_string());
            } else if key == "url" && !val.is_empty() {
                url = Some(val.to_string());
            }
        }
    }
    flush(current_name, command, args, cwd, url, out);
}
