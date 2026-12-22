//! Read-only discovery of provider-native MCP configurations (Claude, Codex, OpenCode, Antigravity)
//! and deterministic 3-level conflict governance (User > Workspace; Pamu vs Native dedup/override).
//!
//! Strictly read-only: NEVER writes, patches, or deletes any user-owned provider config file.

use std::{
    collections::{BTreeMap, HashMap},
    fmt,
    path::Path,
};

use pamu_provider_api::{
    ExternalMcpServerConfig, ExternalMcpTransportConfig, ExternalMcpTransportKind,
    redaction::{UrlRedactionPolicy, redact_url},
};
use serde_json::Value;

use crate::extensions::{
    McpConflictState, McpServerSource, McpServerState, McpServerStatus, WorkspaceMcpDeclaration,
    compute_declaration_digest,
};

use super::native_import::build_native_import_preview;

/// Maximum native provider config file size scanned (1 MiB).
const MAX_NATIVE_CONFIG_BYTES: u64 = 1024 * 1024;

/// One read-only native MCP server discovered from a provider's own config file.
#[derive(Clone, PartialEq, Eq)]
pub struct ProviderNativeMcpEntry {
    pub provider: String,
    pub name: String,
    pub source_label: String,
    pub source_path: String,
    pub transport_kind: ExternalMcpTransportKind,
    pub command: Option<String>,
    pub args: Vec<String>,
    pub cwd: Option<String>,
    pub url: Option<String>,
    pub env: BTreeMap<String, String>,
    pub headers: BTreeMap<String, String>,
    pub fingerprint: String,
}

impl fmt::Debug for ProviderNativeMcpEntry {
    /// Redacts raw URL, args, env, and header values so native file secrets never enter logs.
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ProviderNativeMcpEntry")
            .field("provider", &self.provider)
            .field("name", &self.name)
            .field("source_label", &self.source_label)
            .field("source_path", &self.source_path)
            .field("transport_kind", &self.transport_kind)
            .field("command", &self.command)
            .field("args_len", &self.args.len())
            .field("cwd", &self.cwd)
            .field(
                "url",
                &self
                    .url
                    .as_deref()
                    .map(|url| redact_url(url, UrlRedactionPolicy::ExtensionDeclaration)),
            )
            .field("env_len", &self.env.len())
            .field("headers_len", &self.headers.len())
            .field("fingerprint", &self.fingerprint)
            .finish()
    }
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
        ExternalMcpTransportConfig::StreamableHttp(remote) => serde_json::json!({
            "kind": "streamable_http",
            "url": redact_url(&remote.url, UrlRedactionPolicy::ExtensionDeclaration),
        }),
        ExternalMcpTransportConfig::Sse(remote) => serde_json::json!({
            "kind": "sse",
            "url": redact_url(&remote.url, UrlRedactionPolicy::ExtensionDeclaration),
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
            "url": decl
                .url
                .as_deref()
                .map(|url| redact_url(url, UrlRedactionPolicy::ExtensionDeclaration)),
        }),
        ExternalMcpTransportKind::Sse => serde_json::json!({
            "kind": "sse",
            "url": decl
                .url
                .as_deref()
                .map(|url| redact_url(url, UrlRedactionPolicy::ExtensionDeclaration)),
        }),
    };
    compute_declaration_digest(payload.to_string().as_bytes())
}

/// Returns whether `active_driver` natively overrides a provider-native MCP server entry of the
/// same name when Pamu injects its per-session server definition.
pub(super) fn driver_overrides_native_by_name(active_driver: Option<&str>) -> bool {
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
            native_import_preview: Some(build_native_import_preview(native)),
        });
    }
}

/// Inserts a key-value pair into `map` if no ASCII case-insensitive matching key exists,
/// or replaces the existing entry when `overwrite` is true.
fn insert_ci_entry(
    map: &mut BTreeMap<String, String>,
    key: String,
    value: String,
    overwrite: bool,
) {
    let existing = map
        .keys()
        .find(|existing_key| existing_key.eq_ignore_ascii_case(&key))
        .cloned();
    match existing {
        Some(prev_key) if overwrite => {
            map.remove(&prev_key);
            map.insert(key, value);
        }
        Some(_) => {}
        None => {
            map.insert(key, value);
        }
    }
}

/// Extracts case-insensitively deduplicated string pairs from JSON object fields (`env`, `headers`, etc.).
fn extract_json_string_map(
    obj: &serde_json::Map<String, Value>,
    keys: &[&str],
) -> BTreeMap<String, String> {
    let mut out = BTreeMap::new();
    for key in keys {
        if let Some(map) = obj.get(*key).and_then(Value::as_object) {
            for (k, v) in map {
                let trimmed = k.trim();
                if let Some(val_str) = v.as_str()
                    && !trimmed.is_empty()
                {
                    insert_ci_entry(&mut out, trimmed.to_string(), val_str.to_string(), false);
                }
            }
        }
    }
    out
}

/// Parses either a standard string `command` + `args` or OpenCode's `command: [cmd, ...args]` array.
fn extract_json_command_and_args(
    obj: &serde_json::Map<String, Value>,
) -> (Option<String>, Vec<String>) {
    let (command, array_args) = match obj.get("command") {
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
    (command, args)
}

/// Parses one JSON MCP object entry into a `ProviderNativeMcpEntry`.
fn parse_json_mcp_entry(
    name: &str,
    obj: &serde_json::Map<String, Value>,
    path: &Path,
    provider: &str,
    source_label: &str,
) -> Option<ProviderNativeMcpEntry> {
    let trimmed_name = name.trim();
    if trimmed_name.is_empty() {
        return None;
    }
    let (command, args) = extract_json_command_and_args(obj);
    let url = obj
        .get("url")
        .or_else(|| obj.get("httpUrl"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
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
        _ => return None,
    };
    let cwd = obj
        .get("cwd")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let env = extract_json_string_map(obj, &["env", "environment"]);
    let headers = extract_json_string_map(obj, &["headers"]);
    let fp_payload = match transport_kind {
        ExternalMcpTransportKind::Stdio => serde_json::json!({
            "kind": "stdio",
            "command": command,
            "args": args,
            "cwd": cwd,
        }),
        ExternalMcpTransportKind::StreamableHttp => serde_json::json!({
            "kind": "streamable_http",
            "url": url
                .as_deref()
                .map(|raw| redact_url(raw, UrlRedactionPolicy::ExtensionDeclaration)),
        }),
        ExternalMcpTransportKind::Sse => serde_json::json!({
            "kind": "sse",
            "url": url
                .as_deref()
                .map(|raw| redact_url(raw, UrlRedactionPolicy::ExtensionDeclaration)),
        }),
    };
    Some(ProviderNativeMcpEntry {
        provider: provider.to_string(),
        name: trimmed_name.to_string(),
        source_label: source_label.to_string(),
        source_path: path.to_string_lossy().into_owned(),
        transport_kind,
        command,
        args,
        cwd,
        url,
        env,
        headers,
        fingerprint: compute_declaration_digest(fp_payload.to_string().as_bytes()),
    })
}

/// Reads a bounded regular native provider config file without TOCTOU metadata races.
fn read_bounded_native_config(path: &Path) -> Option<String> {
    let bytes =
        pamu_platform::fs_atomic::read_bounded_regular_file(path, MAX_NATIVE_CONFIG_BYTES).ok()?;
    String::from_utf8(bytes).ok()
}

/// Reads a JSON provider config file and extracts entries under `root_key` (`mcpServers` or `mcp`).
fn scan_json_mcp_map(
    path: &Path,
    root_key: &str,
    provider: &str,
    source_label: &str,
    out: &mut Vec<ProviderNativeMcpEntry>,
) {
    let Some(raw) = read_bounded_native_config(path) else {
        return;
    };
    let Ok(parsed) = serde_json::from_str::<Value>(&raw) else {
        return;
    };
    let Some(map) = parsed.get(root_key).and_then(Value::as_object) else {
        return;
    };
    for (name, val) in map {
        if let Some(obj) = val.as_object()
            && let Some(entry) = parse_json_mcp_entry(name, obj, path, provider, source_label)
        {
            out.push(entry);
        }
    }
}

/// Reads an optional trimmed non-empty string field from a TOML table.
fn toml_trimmed_string(table: &toml::map::Map<String, toml::Value>, key: &str) -> Option<String> {
    table
        .get(key)
        .and_then(toml::Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string)
}

/// Reads string items from an optional TOML array field, skipping non-string entries gracefully.
fn toml_string_vec(table: &toml::map::Map<String, toml::Value>, key: &str) -> Vec<String> {
    table
        .get(key)
        .and_then(toml::Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(toml::Value::as_str)
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default()
}

/// Inserts string entries from an optional TOML sub-table into `out`, skipping non-string values.
fn collect_toml_string_map(
    table: &toml::map::Map<String, toml::Value>,
    key: &str,
    out: &mut BTreeMap<String, String>,
    overwrite: bool,
) {
    if let Some(sub) = table.get(key).and_then(toml::Value::as_table) {
        for (k, v) in sub {
            let trimmed_key = k.trim();
            if let Some(val_str) = v.as_str()
                && !trimmed_key.is_empty()
            {
                insert_ci_entry(out, trimmed_key.to_string(), val_str.to_string(), overwrite);
            }
        }
    }
}

/// Parses one `[mcp_servers.<name>]` TOML table defensively so malformed sibling fields never drop entries.
fn parse_codex_toml_mcp_entry(
    raw_name: &str,
    table: &toml::map::Map<String, toml::Value>,
    path: &Path,
    source_label: &str,
) -> Option<ProviderNativeMcpEntry> {
    let name = raw_name.trim().to_string();
    if name.is_empty() {
        return None;
    }
    let command = toml_trimmed_string(table, "command");
    let args = toml_string_vec(table, "args");
    let cwd = toml_trimmed_string(table, "cwd");
    let url = toml_trimmed_string(table, "url");

    let (kind, payload) = if let Some(cmd_str) = command.as_deref() {
        (
            ExternalMcpTransportKind::Stdio,
            serde_json::json!({ "kind": "stdio", "command": cmd_str, "args": args, "cwd": cwd }),
        )
    } else {
        let u_str = url.as_deref()?;
        (
            ExternalMcpTransportKind::StreamableHttp,
            serde_json::json!({
                "kind": "streamable_http",
                "url": redact_url(u_str, UrlRedactionPolicy::ExtensionDeclaration),
            }),
        )
    };

    let mut env = BTreeMap::new();
    collect_toml_string_map(table, "env", &mut env, false);
    for var_name in toml_string_vec(table, "env_vars") {
        let trimmed = var_name.trim();
        if !trimmed.is_empty() {
            insert_ci_entry(
                &mut env,
                trimmed.to_string(),
                format!("${{env:{trimmed}}}"),
                false,
            );
        }
    }

    let mut headers = BTreeMap::new();
    collect_toml_string_map(table, "http_headers", &mut headers, false);
    collect_toml_string_map(table, "headers", &mut headers, false);
    if let Some(env_hdrs) = table
        .get("env_http_headers")
        .and_then(toml::Value::as_table)
    {
        for (header_name, val) in env_hdrs {
            let trimmed_hdr = header_name.trim();
            if let Some(env_var) = val.as_str().map(str::trim).filter(|v| !v.is_empty())
                && !trimmed_hdr.is_empty()
            {
                insert_ci_entry(
                    &mut headers,
                    trimmed_hdr.to_string(),
                    format!("${{env:{env_var}}}"),
                    true,
                );
            }
        }
    }
    if let Some(bearer_var) = toml_trimmed_string(table, "bearer_token_env_var") {
        insert_ci_entry(
            &mut headers,
            "Authorization".to_string(),
            format!("Bearer ${{env:{bearer_var}}}"),
            false,
        );
    }

    Some(ProviderNativeMcpEntry {
        provider: "codex".into(),
        name,
        source_label: source_label.to_string(),
        source_path: path.to_string_lossy().into_owned(),
        transport_kind: kind,
        command,
        args,
        cwd,
        url,
        env,
        headers,
        fingerprint: compute_declaration_digest(payload.to_string().as_bytes()),
    })
}

/// Fault-tolerant read-only parser for `[mcp_servers.<name>]` sections in `~/.codex/config.toml`.
fn scan_codex_toml_mcps(path: &Path, source_label: &str, out: &mut Vec<ProviderNativeMcpEntry>) {
    let Some(raw) = read_bounded_native_config(path) else {
        return;
    };
    let Ok(parsed) = toml::from_str::<toml::Value>(&raw) else {
        return;
    };
    let Some(servers) = parsed.get("mcp_servers").and_then(toml::Value::as_table) else {
        return;
    };
    for (raw_name, val) in servers {
        if let Some(table) = val.as_table()
            && let Some(entry) = parse_codex_toml_mcp_entry(raw_name, table, path, source_label)
        {
            out.push(entry);
        }
    }
}
