//! Read-only discovery of user-global external IDE MCP configurations (Cursor, Windsurf, VS Code)
//! with bounded 1 MiB file reads and isolated `ExtensionDiscoveryDiagnostic` warnings.
//!
//! Strictly read-only: NEVER writes, patches, or deletes any user-owned IDE config file.

use std::path::Path;

use serde_json::Value;

use crate::extensions::{
    ExtensionDiagnosticDomain, ExtensionDiagnosticSeverity, ExtensionDiscoveryDiagnostic,
    ProviderConfigRoots,
};

use super::native_discovery::{
    MAX_NATIVE_CONFIG_BYTES, ProviderNativeMcpEntry, parse_json_mcp_entry,
};

/// Returns whether `provider` identifies an external IDE config source rather than a Pamu agent.
pub(super) fn is_ide_mcp_provider(provider: &str) -> bool {
    matches!(provider, "cursor" | "windsurf" | "vscode")
}

/// Scans read-only user-global Cursor, Windsurf, and VS Code MCP config files with isolated warnings.
pub(super) fn scan_user_global_ide_mcps(
    roots: &ProviderConfigRoots,
    want_ide: impl Fn(&str) -> bool,
    entries: &mut Vec<ProviderNativeMcpEntry>,
    diagnostics: &mut Vec<ExtensionDiscoveryDiagnostic>,
) {
    if want_ide("cursor")
        && let Some(home) = roots.home_dir.as_ref()
    {
        scan_ide_json_mcp_maps(
            &home.join(".cursor").join("mcp.json"),
            &["mcpServers"],
            "cursor",
            "Cursor (~/.cursor/mcp.json)",
            entries,
            diagnostics,
        );
    }
    if want_ide("windsurf")
        && let Some(home) = roots.home_dir.as_ref()
    {
        scan_ide_json_mcp_maps(
            &home
                .join(".codeium")
                .join("windsurf")
                .join("mcp_config.json"),
            &["mcpServers"],
            "windsurf",
            "Windsurf (~/.codeium/windsurf/mcp_config.json)",
            entries,
            diagnostics,
        );
    }
    if want_ide("vscode")
        && let Some(vscode_dir) = roots.effective_vscode_user_dir()
    {
        scan_ide_json_mcp_maps(
            &vscode_dir.join("mcp.json"),
            &["servers", "mcpServers"],
            "vscode",
            "VS Code (mcp.json)",
            entries,
            diagnostics,
        );
    }
}

/// Reads an external IDE JSON MCP config file, extracting `root_keys` and isolating parse/read warnings.
fn scan_ide_json_mcp_maps(
    path: &Path,
    root_keys: &[&str],
    provider: &str,
    source_label: &str,
    out: &mut Vec<ProviderNativeMcpEntry>,
    diagnostics: &mut Vec<ExtensionDiscoveryDiagnostic>,
) {
    let Some(parsed) = read_ide_mcp_json(path, source_label, diagnostics) else {
        return;
    };
    for root_key in root_keys {
        let Some(section) = parsed.get(*root_key) else {
            continue;
        };
        let Some(map) = section.as_object() else {
            push_ide_mcp_warning(
                diagnostics,
                "native_mcp_parse_failed",
                path,
                format!("Field '{root_key}' in {source_label} must be a JSON object"),
            );
            continue;
        };
        for (name, val) in map {
            if let Some(obj) = val.as_object()
                && let Some(entry) = parse_json_mcp_entry(name, obj, path, provider, source_label)
            {
                out.push(entry);
            }
        }
    }
}

/// Reads and parses a bounded local non-network IDE JSON config file, emitting isolated warnings.
fn read_ide_mcp_json(
    path: &Path,
    source_label: &str,
    diagnostics: &mut Vec<ExtensionDiscoveryDiagnostic>,
) -> Option<Value> {
    crate::extensions::diagnostics::read_bounded_local_json(
        path,
        crate::extensions::diagnostics::BoundedLocalReadSpec {
            domain: ExtensionDiagnosticDomain::Mcp,
            code_prefix: "native_mcp",
            display_path: Some(path.display().to_string()),
            source_label,
            max_bytes: MAX_NATIVE_CONFIG_BYTES,
        },
        Some(diagnostics),
    )
}

/// Appends one isolated warning diagnostic for a malformed or unreadable IDE MCP config file.
fn push_ide_mcp_warning(
    diagnostics: &mut Vec<ExtensionDiscoveryDiagnostic>,
    code: &str,
    path: &Path,
    message: String,
) {
    diagnostics.push(ExtensionDiscoveryDiagnostic {
        domain: ExtensionDiagnosticDomain::Mcp,
        code: code.into(),
        severity: ExtensionDiagnosticSeverity::Warning,
        path: Some(path.to_string_lossy().into_owned()),
        message,
    });
}
