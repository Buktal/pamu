//! Comment-preserving, `.bak`-backed atomic single-entry MCP configuration writer and preview
//! generator for supported external AI coding clients (Google Antigravity, Claude Code, Codex,
//! and Cursor). Uses `jsonc-parser` CST for JSON/JSONC and `toml_edit` for TOML so user comments,
//! formatting, and sibling server entries remain undisturbed.

use std::{
    fs, io,
    path::{Path, PathBuf},
};

use jsonc_parser::{
    ParseOptions,
    cst::{CstInputValue, CstRootNode},
};
use pamu_agent_runtime::host_contracts::{
    LocalMcpClientConfigFormat, LocalMcpClientConfigPreview, LocalMcpClientConfigWriteResult,
    LocalMcpClientTarget,
};
use pamu_platform::fs_atomic::{
    BoundedFileReadError, read_bounded_regular_file, write_bytes_atomic,
};
use pamu_provider_api::INTERNAL_PAMU_MCP_SERVER_NAME;

/// Upper bound on external client config file size accepted for read-modify-write (4 MiB).
pub const MAX_LOCAL_MCP_CLIENT_CONFIG_BYTES: u64 = 4 * 1024 * 1024;

/// Typed error returned when inspecting or safely updating an external client MCP config file.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum ClientConfigError {
    #[error("Could not resolve user home directory for external client config path")]
    HomeDirUnavailable,
    #[error("External client config file exceeds the 4 MiB safety limit")]
    FileTooLarge,
    #[error("External client config path is not a regular file")]
    NotRegularFile,
    #[error("External client config file is not valid UTF-8")]
    InvalidUtf8,
    #[error("Failed to parse existing {format} config file: {reason}")]
    ParseFailed {
        format: &'static str,
        reason: String,
    },
    #[error("Existing {format} config has an invalid structure: {reason}")]
    InvalidStructure {
        format: &'static str,
        reason: String,
    },
    #[error("Failed to read or write external client config file: {0}")]
    Io(String),
}

/// Returns the serialization format used by `client`.
pub const fn client_config_format(client: LocalMcpClientTarget) -> LocalMcpClientConfigFormat {
    match client {
        LocalMcpClientTarget::Antigravity
        | LocalMcpClientTarget::ClaudeCode
        | LocalMcpClientTarget::Cursor => LocalMcpClientConfigFormat::Json,
        LocalMcpClientTarget::Codex => LocalMcpClientConfigFormat::Toml,
    }
}

/// Resolves the default user-level MCP config file path for `client` using ambient home/env vars.
pub fn resolve_client_config_path(
    client: LocalMcpClientTarget,
) -> Result<PathBuf, ClientConfigError> {
    let home =
        pamu_platform::paths::user_home_dir().ok_or(ClientConfigError::HomeDirUnavailable)?;
    let env_dir = |key: &str| {
        std::env::var_os(key)
            .map(PathBuf::from)
            .filter(|path| !path.as_os_str().is_empty())
    };
    Ok(resolve_client_config_path_with_roots(
        client,
        &home,
        env_dir("CLAUDE_CONFIG_DIR").as_deref(),
        env_dir("CODEX_HOME").as_deref(),
    ))
}

/// Pure path resolver parameterized by home and optional client-specific env overrides for tests.
pub fn resolve_client_config_path_with_roots(
    client: LocalMcpClientTarget,
    home: &Path,
    claude_config_dir: Option<&Path>,
    codex_home: Option<&Path>,
) -> PathBuf {
    match client {
        LocalMcpClientTarget::Antigravity => home
            .join(".gemini")
            .join("antigravity")
            .join("mcp_config.json"),
        LocalMcpClientTarget::ClaudeCode => match claude_config_dir {
            Some(dir) => dir.join(".claude.json"),
            None => home.join(".claude.json"),
        },
        LocalMcpClientTarget::Codex => match codex_home {
            Some(dir) => dir.join("config.toml"),
            None => home.join(".codex").join("config.toml"),
        },
        LocalMcpClientTarget::Cursor => home.join(".cursor").join("mcp.json"),
    }
}

/// Selects portable `"pamu"` when user-level `PATH` registration is active and unshadowed,
/// otherwise falling back to the absolute stable executable path.
pub fn select_stdio_command(portable_mcp_ready: bool, fallback_executable: &Path) -> String {
    if portable_mcp_ready {
        pamu_platform::cli_path::CLI_COMMAND_NAME.to_string()
    } else {
        dunce::simplified(fallback_executable)
            .to_string_lossy()
            .into_owned()
    }
}

/// Resolves the stdio MCP command for `pamu mcp` configs: returns portable `"pamu"` when
/// user-level `PATH` registration is installed and unshadowed, falling back to the stable
/// absolute executable path (`$APPIMAGE` on Linux AppImage, simplified `current_exe()` elsewhere).
pub fn resolve_stdio_command_path_for(product_name: &str, data_dir: &Path) -> String {
    if let Ok(inspection) = pamu_platform::cli_path::inspect_cli_path(product_name, data_dir) {
        return select_stdio_command(
            inspection.portable_mcp_ready,
            Path::new(&inspection.target_executable),
        );
    }
    pamu_platform::cli_path::resolve_stable_executable_path()
        .map(|exe| exe.to_string_lossy().into_owned())
        .unwrap_or_else(|_| pamu_platform::cli_path::CLI_COMMAND_NAME.to_string())
}

/// Builds the read-only monospace snippet showing Pamu's single entry for `client`.
pub fn build_client_config_snippet(
    client: LocalMcpClientTarget,
    command: &str,
    args: &[&str],
) -> String {
    match client_config_format(client) {
        LocalMcpClientConfigFormat::Json => {
            let value = serde_json::json!({
                "mcpServers": {
                    INTERNAL_PAMU_MCP_SERVER_NAME: {
                        "command": command,
                        "args": args,
                    }
                }
            });
            serde_json::to_string_pretty(&value).expect("valid JSON snippet")
        }
        LocalMcpClientConfigFormat::Toml => {
            let mut doc = toml_edit::DocumentMut::new();
            let mut servers = toml_edit::Table::new();
            servers.set_implicit(true);
            let mut entry = toml_edit::Table::new();
            entry["command"] = toml_edit::value(command);
            let mut arr = toml_edit::Array::new();
            for arg in args {
                arr.push(*arg);
            }
            entry["args"] = toml_edit::value(arr);
            servers.insert(INTERNAL_PAMU_MCP_SERVER_NAME, toml_edit::Item::Table(entry));
            doc.insert("mcp_servers", toml_edit::Item::Table(servers));
            doc.to_string().trim_end().to_string()
        }
    }
}

/// Generates a read-only preview of Pamu's entry and detects whether `config_path` already has it.
pub fn preview_client_config_at(
    client: LocalMcpClientTarget,
    config_path: &Path,
    command: &str,
    args: &[&str],
) -> LocalMcpClientConfigPreview {
    let format = client_config_format(client);
    let snippet = build_client_config_snippet(client, command, args);
    let already_configured = detect_existing_pamu_entry(format, config_path);
    LocalMcpClientConfigPreview {
        client,
        config_path: config_path.to_string_lossy().into_owned(),
        format,
        snippet,
        already_configured,
    }
}

/// Atomically upserts Pamu's single entry at `config_path`, preserving all existing comments and
/// sibling entries and writing an exact `.bak` sibling backup before modifying an existing file.
pub fn write_client_config_at(
    client: LocalMcpClientTarget,
    config_path: &Path,
    command: &str,
    args: &[&str],
) -> Result<LocalMcpClientConfigWriteResult, ClientConfigError> {
    let format = client_config_format(client);
    let existing_bytes = read_optional_existing_config(config_path)?;
    let existing_text = match &existing_bytes {
        Some(bytes) => {
            Some(std::str::from_utf8(bytes).map_err(|_| ClientConfigError::InvalidUtf8)?)
        }
        None => None,
    };

    let updated_text = match format {
        LocalMcpClientConfigFormat::Json => merge_jsonc_pamu_entry(existing_text, command, args)?,
        LocalMcpClientConfigFormat::Toml => merge_toml_pamu_entry(existing_text, command, args)?,
    };

    if let Some(parent) = config_path.parent()
        && !parent.as_os_str().is_empty()
    {
        fs::create_dir_all(parent).map_err(|err| ClientConfigError::Io(err.to_string()))?;
    }

    let backup_path = if let Some(original_bytes) = existing_bytes.as_deref() {
        let bak_path = build_backup_path(config_path);
        write_bytes_atomic(&bak_path, original_bytes)
            .map_err(|err| ClientConfigError::Io(err.to_string()))?;
        Some(bak_path.to_string_lossy().into_owned())
    } else {
        None
    };

    write_bytes_atomic(config_path, updated_text.as_bytes())
        .map_err(|err| ClientConfigError::Io(err.to_string()))?;

    Ok(LocalMcpClientConfigWriteResult {
        client,
        config_path: config_path.to_string_lossy().into_owned(),
        backup_path,
        created: existing_bytes.is_none(),
    })
}

/// Computes the `.bak` sibling backup path (`<filename>.bak`) in the same directory as `path`.
pub fn build_backup_path(path: &Path) -> PathBuf {
    let mut os_str = path.as_os_str().to_os_string();
    os_str.push(".bak");
    PathBuf::from(os_str)
}

/// Reads an existing regular config file under `MAX_LOCAL_MCP_CLIENT_CONFIG_BYTES`, or `None` if absent.
fn read_optional_existing_config(path: &Path) -> Result<Option<Vec<u8>>, ClientConfigError> {
    match read_bounded_regular_file(path, MAX_LOCAL_MCP_CLIENT_CONFIG_BYTES) {
        Ok(bytes) => Ok(Some(bytes)),
        Err(BoundedFileReadError::Io(err)) if err.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(BoundedFileReadError::TooLarge) => Err(ClientConfigError::FileTooLarge),
        Err(BoundedFileReadError::NotRegularFile) => Err(ClientConfigError::NotRegularFile),
        Err(BoundedFileReadError::Io(err)) => Err(ClientConfigError::Io(err.to_string())),
    }
}

/// Returns whether `path` already contains a `pamu` entry without failing preview on unreadable files.
fn detect_existing_pamu_entry(format: LocalMcpClientConfigFormat, path: &Path) -> bool {
    let Ok(Some(bytes)) = read_optional_existing_config(path) else {
        return false;
    };
    let Ok(text) = std::str::from_utf8(&bytes) else {
        return false;
    };
    match format {
        LocalMcpClientConfigFormat::Json => {
            let Ok(root) = CstRootNode::parse(text, &ParseOptions::default()) else {
                return false;
            };
            root.object_value()
                .and_then(|obj| obj.object_value("mcpServers"))
                .and_then(|servers| servers.get(INTERNAL_PAMU_MCP_SERVER_NAME))
                .is_some()
        }
        LocalMcpClientConfigFormat::Toml => {
            let Ok(doc) = text.parse::<toml_edit::DocumentMut>() else {
                return false;
            };
            doc.get("mcp_servers")
                .and_then(toml_edit::Item::as_table_like)
                .and_then(|servers| servers.get(INTERNAL_PAMU_MCP_SERVER_NAME))
                .is_some()
        }
    }
}

/// Merges only `mcpServers.pamu` into a JSON/JSONC document using `jsonc-parser`'s CST,
/// preserving all comments, formatting, and sibling keys verbatim.
fn merge_jsonc_pamu_entry(
    existing: Option<&str>,
    command: &str,
    args: &[&str],
) -> Result<String, ClientConfigError> {
    let source = existing.unwrap_or("");
    let parse_options = ParseOptions::default();
    let root = CstRootNode::parse(source, &parse_options).map_err(|err| {
        ClientConfigError::ParseFailed {
            format: "JSON",
            reason: err.to_string(),
        }
    })?;
    let root_obj =
        root.object_value_or_create()
            .ok_or_else(|| ClientConfigError::InvalidStructure {
                format: "JSON",
                reason: "root value must be a JSON object".to_string(),
            })?;
    let servers = root_obj
        .object_value_or_create("mcpServers")
        .ok_or_else(|| ClientConfigError::InvalidStructure {
            format: "JSON",
            reason: "`mcpServers` must be a JSON object".to_string(),
        })?;

    let entry = CstInputValue::Object(vec![
        (
            "command".to_string(),
            CstInputValue::String(command.to_string()),
        ),
        (
            "args".to_string(),
            CstInputValue::Array(
                args.iter()
                    .map(|arg| CstInputValue::String((*arg).to_string()))
                    .collect(),
            ),
        ),
    ]);
    if let Some(existing_prop) = servers.get(INTERNAL_PAMU_MCP_SERVER_NAME) {
        existing_prop.set_value(entry);
    } else {
        servers.append(INTERNAL_PAMU_MCP_SERVER_NAME, entry);
    }

    let mut rendered = root.to_string();
    if !rendered.ends_with('\n') {
        rendered.push('\n');
    }
    Ok(rendered)
}

/// Merges only `[mcp_servers.pamu]` into a TOML document via `toml_edit`, preserving all existing
/// comments, whitespace, and sibling tables verbatim.
fn merge_toml_pamu_entry(
    existing: Option<&str>,
    command: &str,
    args: &[&str],
) -> Result<String, ClientConfigError> {
    let mut doc = match existing {
        Some(text) => text.parse::<toml_edit::DocumentMut>().map_err(|err| {
            ClientConfigError::ParseFailed {
                format: "TOML",
                reason: err.to_string(),
            }
        })?,
        None => toml_edit::DocumentMut::new(),
    };

    if !doc.contains_key("mcp_servers") {
        let mut servers = toml_edit::Table::new();
        servers.set_implicit(true);
        doc.insert("mcp_servers", toml_edit::Item::Table(servers));
    }
    let servers_table = doc
        .get_mut("mcp_servers")
        .and_then(toml_edit::Item::as_table_like_mut)
        .ok_or_else(|| ClientConfigError::InvalidStructure {
            format: "TOML",
            reason: "`mcp_servers` must be a TOML table".to_string(),
        })?;

    if !servers_table.contains_key(INTERNAL_PAMU_MCP_SERVER_NAME) {
        servers_table.insert(
            INTERNAL_PAMU_MCP_SERVER_NAME,
            toml_edit::Item::Table(toml_edit::Table::new()),
        );
    }
    let entry_table = servers_table
        .get_mut(INTERNAL_PAMU_MCP_SERVER_NAME)
        .and_then(toml_edit::Item::as_table_like_mut)
        .ok_or_else(|| ClientConfigError::InvalidStructure {
            format: "TOML",
            reason: "`mcp_servers.pamu` must be a TOML table".to_string(),
        })?;

    entry_table.insert("command", toml_edit::value(command));
    let mut args_array = toml_edit::Array::new();
    for arg in args {
        args_array.push(*arg);
    }
    entry_table.insert("args", toml_edit::value(args_array));

    let mut rendered = doc.to_string();
    if !rendered.ends_with('\n') {
        rendered.push('\n');
    }
    Ok(rendered)
}
