//! Claude Code untrusted-workspace guard settings materializer.
//! Writes a `0600` (owner-read/write) temporary settings JSON file disabling discovered workspace
//! `.mcp.json` servers, project hooks, the 5 shell helpers, and project env overrides whenever a
//! workspace is not explicitly trusted, and removes the file automatically on session drop.

use std::{
    fs::OpenOptions,
    io::Write,
    path::{Path, PathBuf},
    sync::atomic::{AtomicU64, Ordering},
    time::{SystemTime, UNIX_EPOCH},
};

use pamu_provider_api::WorkspaceSessionTrustPolicy;
use serde_json::{Map, Value, json};

static NEXT_TEMP_SEQ: AtomicU64 = AtomicU64::new(1);

/// Env var telling the Claude SDK bridge which `settingSources` list to load (`"user"` vs `"user,project,local"`).
pub(crate) const CLAUDE_SETTING_SOURCES_ENV: &str = "PAMU_CLAUDE_SETTING_SOURCES";

/// Env var pointing the Claude SDK bridge to a temporary restricted `--settings` JSON file.
pub(crate) const CLAUDE_RESTRICTED_SETTINGS_FILE_ENV: &str = "PAMU_CLAUDE_RESTRICTED_SETTINGS_FILE";

/// RAII handle owning a temporary restricted Claude settings JSON file removed automatically on drop.
pub(crate) struct ClaudeTrustSettingsGuard {
    path: PathBuf,
}

impl ClaudeTrustSettingsGuard {
    /// Returns the filesystem path of the materialized restricted settings JSON file.
    pub(crate) fn path(&self) -> &Path {
        &self.path
    }
}

impl Drop for ClaudeTrustSettingsGuard {
    /// Removes the temporary restricted settings file when the Claude session finishes.
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.path);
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

/// Materializes the restricted settings JSON payload to a `0600` temp file when required by `policy`.
pub(crate) fn materialize_restricted_settings_file(
    policy: &WorkspaceSessionTrustPolicy,
) -> Result<Option<ClaudeTrustSettingsGuard>, String> {
    let Some(payload) = build_restricted_settings_payload(policy) else {
        return Ok(None);
    };
    let serialized = serde_json::to_vec_pretty(&payload)
        .map_err(|err| format!("无法序列化 Claude 受限安全配置：{err}"))?;
    let seq = NEXT_TEMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let pid = std::process::id();
    let path =
        std::env::temp_dir().join(format!("pamu-claude-restricted-{pid}-{nanos}-{seq}.json"));
    write_restricted_file(&path, &serialized)
        .map_err(|err| format!("无法写入 Claude 受限安全配置文件：{err}"))?;
    Ok(Some(ClaudeTrustSettingsGuard { path }))
}

/// Writes `bytes` to `path` creating a new file with `0600` permissions on Unix platforms.
fn write_restricted_file(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options.open(path)?;
    file.write_all(bytes)?;
    file.flush()
}
