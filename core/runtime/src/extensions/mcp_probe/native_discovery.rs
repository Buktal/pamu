//! Read-only discovery of provider-native and external IDE MCP configurations (Claude, Codex,
//! OpenCode, Antigravity, Cursor, Windsurf, VS Code) and deterministic conflict governance.
//!
//! Strictly read-only: NEVER writes, patches, or deletes any user-owned provider or IDE config file.

use std::{
    collections::{BTreeMap, BTreeSet, HashMap},
    fmt,
    path::Path,
};

use pamu_provider_api::{
    ExternalMcpServerConfig, ExternalMcpTransportConfig, ExternalMcpTransportKind,
    redaction::{UrlRedactionPolicy, redact_url},
};
use serde_json::Value;

use crate::extensions::{
    ExtensionDiscoveryDiagnostic, McpConflictState, McpServerSource, McpServerState,
    McpServerStatus, ProviderConfigRoots, WorkspaceMcpDeclaration,
};

use super::{
    ide_discovery::{is_ide_mcp_provider, scan_user_global_ide_mcps},
    native_import::build_native_import_preview,
};

/// Maximum native provider config file size scanned (1 MiB).
pub(super) const MAX_NATIVE_CONFIG_BYTES: u64 = 1024 * 1024;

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
    pub has_cwd: bool,
    pub native_enabled: bool,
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
            .field("has_cwd", &self.has_cwd)
            .field("native_enabled", &self.native_enabled)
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

/// Discovers read-only native MCP configurations from default user-global provider config files.
pub fn discover_provider_native_mcps(
    home_dir: Option<&Path>,
    active_provider: Option<&str>,
) -> Vec<ProviderNativeMcpEntry> {
    let roots = ProviderConfigRoots::from_home(home_dir);
    discover_provider_native_mcps_with_roots(&roots, active_provider)
}

/// Discovers read-only native MCP configurations using resolved per-instance provider config roots
/// (never scanning auth-isolated `shadow_home_path`).
pub fn discover_provider_native_mcps_with_roots(
    roots: &ProviderConfigRoots,
    active_provider: Option<&str>,
) -> Vec<ProviderNativeMcpEntry> {
    discover_provider_native_mcps_with_diagnostics(roots, active_provider).0
}

/// Discovers read-only native and user-global IDE MCP configurations alongside isolated warnings
/// for malformed IDE config files.
pub fn discover_provider_native_mcps_with_diagnostics(
    roots: &ProviderConfigRoots,
    active_provider: Option<&str>,
) -> (
    Vec<ProviderNativeMcpEntry>,
    Vec<ExtensionDiscoveryDiagnostic>,
) {
    let mut entries = Vec::new();
    let mut diagnostics = Vec::new();
    let want = |provider: &str| active_provider.is_none_or(|p| p.is_empty() || p == provider);
    let want_ide = |ide: &str| {
        active_provider.is_none_or(|p| p.is_empty() || p == ide || !is_ide_mcp_provider(p))
    };

    if want("claude")
        && let Some(claude_dir) = roots.effective_claude_dir()
    {
        if roots.claude_config_dir.is_some() {
            // Isolated `CLAUDE_CONFIG_DIR` / `home_path`: never probe parent or default `~/.claude.json`.
            scan_json_mcp_map(
                &claude_dir.join(".claude.json"),
                "mcpServers",
                "claude",
                "Claude (.claude.json)",
                &mut entries,
            );
        } else if let Some(home) = roots.home_dir.as_ref() {
            scan_json_mcp_map(
                &home.join(".claude.json"),
                "mcpServers",
                "claude",
                "Claude (~/.claude.json)",
                &mut entries,
            );
        }
        scan_json_mcp_map(
            &claude_dir.join("settings.json"),
            "mcpServers",
            "claude",
            "Claude (settings.json)",
            &mut entries,
        );
    }
    if want("codex")
        && let Some(codex_dir) = roots.effective_codex_dir()
    {
        scan_codex_toml_mcps(
            &codex_dir.join("config.toml"),
            "Codex (config.toml)",
            &mut entries,
        );
    }
    if want("opencode")
        && let Some(opencode_dir) = roots.effective_opencode_dir()
    {
        scan_json_mcp_map(
            &opencode_dir.join("opencode.json"),
            "mcp",
            "opencode",
            "OpenCode (opencode.json)",
            &mut entries,
        );
    }
    if want("antigravity") {
        if let Some(profile_dir) = roots.antigravity_profile_dir.as_ref() {
            scan_json_mcp_map(
                &profile_dir.join("config").join("mcp_config.json"),
                "mcpServers",
                "antigravity",
                "Antigravity (mcp_config.json)",
                &mut entries,
            );
        } else if let Some(home) = roots.home_dir.as_ref() {
            scan_json_mcp_map(
                &home.join(".gemini").join("settings.json"),
                "mcpServers",
                "antigravity",
                "Antigravity (~/.gemini/settings.json)",
                &mut entries,
            );
        }
    }
    scan_user_global_ide_mcps(roots, want_ide, &mut entries, &mut diagnostics);

    // Deduplicate identical `(provider, name)` entries keeping first-seen precedence.
    let mut seen = BTreeMap::new();
    let mut deduped = Vec::new();
    for entry in entries {
        let key = (entry.provider.clone(), entry.name.to_ascii_lowercase());
        if seen.insert(key, ()).is_none() {
            deduped.push(entry);
        }
    }
    (deduped, diagnostics)
}

/// Computes a stable conflict-comparison fingerprint for a user-level Pamu MCP config.
pub fn fingerprint_user_mcp_config(config: &ExternalMcpServerConfig) -> String {
    let payload = match &config.transport {
        ExternalMcpTransportConfig::Stdio { command, args, .. } => serde_json::json!({
            "kind": "stdio",
            "command": command.trim(),
            "args": args,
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
    pamu_provider_api::util::sha256_hex(payload.to_string().as_bytes())
}

/// Computes a stable conflict-comparison fingerprint for a workspace `.mcp.json` declaration.
pub fn fingerprint_workspace_mcp(decl: &WorkspaceMcpDeclaration) -> String {
    let payload = match decl.transport_kind {
        ExternalMcpTransportKind::Stdio => serde_json::json!({
            "kind": "stdio",
            "command": decl.command.as_deref().map(str::trim),
            "args": &decl.args,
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
    pamu_provider_api::util::sha256_hex(payload.to_string().as_bytes())
}

/// Applies honest conflict classification across User Pamu, Workspace `.mcp.json`, and
/// Provider Native MCP server projections driven solely by adapter capability declarations:
/// 1. Only enabled User Pamu servers shadow Workspace `.mcp.json` (`ShadowedByUser`).
/// 2. Only enabled native entries participate in conflict/dedup classification.
/// 3. Differing same-name configs become `OverridingNative`/`ShadowedByPamu` or `CoexistsWithNative`.
pub fn reconcile_conflict_states(
    states: &mut Vec<McpServerState>,
    pamu_fingerprints: &HashMap<String, String>,
    native_entries: &[ProviderNativeMcpEntry],
    active_overrides_native_by_name: bool,
    native_override_providers: &BTreeSet<String>,
) {
    let supports_override = active_overrides_native_by_name;
    let mut native_by_name: HashMap<String, &ProviderNativeMcpEntry> = HashMap::new();
    for native in native_entries
        .iter()
        .filter(|entry| entry.native_enabled && !is_ide_mcp_provider(&entry.provider))
    {
        native_by_name
            .entry(native.name.to_ascii_lowercase())
            .or_insert(native);
    }

    let mut enabled_user_names = BTreeSet::new();
    for state in states.iter() {
        if state.source == McpServerSource::UserPamu && state.enabled {
            enabled_user_names.insert(state.name.to_ascii_lowercase());
        }
    }

    let mut pamu_effective_by_name: HashMap<String, (String, bool)> = HashMap::new();
    for state in states.iter_mut() {
        let lower = state.name.to_ascii_lowercase();
        if state.source == McpServerSource::WorkspaceDeclaration {
            state.conflict_state = if enabled_user_names.contains(&lower) {
                McpConflictState::ShadowedByUser
            } else {
                McpConflictState::None
            };
            if state.conflict_state == McpConflictState::ShadowedByUser {
                continue;
            }
        }
        let is_pamu_active = state.enabled;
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

    append_native_mcp_states(
        states,
        native_entries,
        &pamu_effective_by_name,
        supports_override,
        native_override_providers,
    );
}

/// Appends read-only provider-native MCP server projections with reconciled conflict metadata.
fn append_native_mcp_states(
    states: &mut Vec<McpServerState>,
    native_entries: &[ProviderNativeMcpEntry],
    pamu_effective_by_name: &HashMap<String, (String, bool)>,
    supports_override: bool,
    native_override_providers: &BTreeSet<String>,
) {
    for native in native_entries {
        let lower = native.name.to_ascii_lowercase();
        let (conflict_state, native_enabled, status) = if !native.native_enabled {
            (McpConflictState::None, false, McpServerStatus::Disabled)
        } else if is_ide_mcp_provider(&native.provider) {
            (McpConflictState::None, true, McpServerStatus::Disconnected)
        } else {
            let cs = match pamu_effective_by_name.get(&lower) {
                Some((pamu_fp, true)) if !pamu_fp.is_empty() && pamu_fp == &native.fingerprint => {
                    McpConflictState::DedupedIdentical
                }
                Some((_, true)) if supports_override => McpConflictState::ShadowedByPamu,
                Some((_, true)) => McpConflictState::CoexistsWithNative,
                _ => McpConflictState::None,
            };
            let enabled = matches!(
                cs,
                McpConflictState::None | McpConflictState::CoexistsWithNative
            );
            (cs, enabled, McpServerStatus::Disconnected)
        };
        states.push(McpServerState {
            id: format!("native:{}:{}", native.provider, native.name),
            name: native.name.clone(),
            source: McpServerSource::ProviderNative,
            source_label: native.source_label.clone(),
            source_path: Some(native.source_path.clone()),
            transport_kind: native.transport_kind,
            enabled: native_enabled,
            status,
            conflict_state,
            tool_count: None,
            tools: Vec::new(),
            last_diagnostic: None,
            native_import_preview: Some(build_native_import_preview(
                native,
                native_override_providers.contains(native.provider.as_str()),
            )),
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
pub(super) fn parse_json_mcp_entry(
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
        .or_else(|| obj.get("serverUrl"))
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
    let has_cwd = obj
        .get("cwd")
        .and_then(Value::as_str)
        .is_some_and(|s| !s.trim().is_empty());
    let native_enabled = obj
        .get("enabled")
        .and_then(Value::as_bool)
        .unwrap_or_else(|| {
            !obj.get("disabled")
                .and_then(Value::as_bool)
                .unwrap_or(false)
        });
    let env = extract_json_string_map(obj, &["env", "environment"]);
    let headers = extract_json_string_map(obj, &["headers"]);
    let fp_payload = match transport_kind {
        ExternalMcpTransportKind::Stdio => serde_json::json!({
            "kind": "stdio",
            "command": command,
            "args": args,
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
        has_cwd,
        native_enabled,
        url,
        env,
        headers,
        fingerprint: pamu_provider_api::util::sha256_hex(fp_payload.to_string().as_bytes()),
    })
}

/// Reads a JSON provider config file via the shared local-only bounded JSON helper.
fn scan_json_mcp_map(
    path: &Path,
    root_key: &str,
    provider: &str,
    source_label: &str,
    out: &mut Vec<ProviderNativeMcpEntry>,
) {
    let Some(parsed) = crate::extensions::diagnostics::read_bounded_local_json(
        path,
        crate::extensions::diagnostics::BoundedLocalReadSpec {
            domain: crate::extensions::ExtensionDiagnosticDomain::Mcp,
            code_prefix: "native_mcp",
            display_path: Some(path.display().to_string()),
            source_label,
            max_bytes: MAX_NATIVE_CONFIG_BYTES,
        },
        None,
    ) else {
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
    let has_cwd = toml_trimmed_string(table, "cwd").is_some();
    let native_enabled = table
        .get("enabled")
        .and_then(toml::Value::as_bool)
        .unwrap_or(true);
    let url = toml_trimmed_string(table, "url");

    let (kind, payload) = if let Some(cmd_str) = command.as_deref() {
        (
            ExternalMcpTransportKind::Stdio,
            serde_json::json!({ "kind": "stdio", "command": cmd_str, "args": args }),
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
        has_cwd,
        native_enabled,
        url,
        env,
        headers,
        fingerprint: pamu_provider_api::util::sha256_hex(payload.to_string().as_bytes()),
    })
}

/// Fault-tolerant read-only parser for `[mcp_servers.<name>]` sections in `~/.codex/config.toml`.
fn scan_codex_toml_mcps(path: &Path, source_label: &str, out: &mut Vec<ProviderNativeMcpEntry>) {
    let Some(raw) = crate::extensions::diagnostics::read_bounded_local_text(
        path,
        crate::extensions::diagnostics::BoundedLocalReadSpec {
            domain: crate::extensions::ExtensionDiagnosticDomain::Mcp,
            code_prefix: "native_mcp",
            display_path: Some(path.display().to_string()),
            source_label,
            max_bytes: MAX_NATIVE_CONFIG_BYTES,
        },
        None,
    ) else {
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
