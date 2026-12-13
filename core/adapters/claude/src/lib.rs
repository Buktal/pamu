//! Claude Code adapter: locates the system Node and the user-installed Claude CLI, spawns the
//! SDK bridge under `bridge/` on demand, and exchanges commands and events over stdio NDJSON;
//! the bridge subproject keeps its own build entry and ships with the desktop package.

mod env;
mod fork;
mod probe;
mod sessions;
mod trust;

#[cfg(test)]
mod tests;
use std::{
    fs::File,
    path::{Path, PathBuf},
    process::Stdio,
    time::Duration,
};

use serde_json::Value;
use tokio::{
    sync::mpsc,
    time::{Instant, sleep_until, timeout},
};

use pamu_adapter_support::{
    process::{self, CliProbeError, JsonProcess},
    session,
};
use pamu_provider_api::{
    ExternalSessionLockStatus, ForkNativeSessionRequest, ForkNativeSessionResult,
    NativeSessionHistory, NativeSessionListPage, NativeSessionListRequest, NativeSessionOpError,
    ProviderAdapter, ProviderCapabilities, ProviderCatalog, ProviderCommand, ProviderDescription,
    ProviderEvent, ProviderFuture, ProviderSession, ProviderSettings, ProviderStatus,
    SessionContext, WorkspaceSessionTrustPolicy,
};

pub struct ClaudeAdapter {
    bridge: PathBuf,
}

pub(crate) struct Paths {
    pub(crate) claude: PathBuf,
    pub(crate) node: PathBuf,
}

impl ClaudeAdapter {
    pub fn new(bridge: PathBuf) -> Self {
        Self { bridge }
    }
}

impl ProviderAdapter for ClaudeAdapter {
    fn description(&self) -> ProviderDescription {
        ProviderDescription {
            id: "claude",
            name: "Claude Code",
            supports_server_url: false,
            capabilities: ProviderCapabilities {
                text_streaming: true,
                tool_progress: true,
                interrupt: true,
                approval: true,
                question: true,
                resume: true,
                image_inline: true,
                pdf_inline: true,
                max_inline_attachment_bytes: Some(28 * 1024 * 1024),
                max_inline_total_bytes: Some(28 * 1024 * 1024),
                model_catalog: true,
                slash_commands: true,
                hot_switch_model: true,
                hot_switch_permission: true,
                compact: true,
                compact_custom_instructions: true,
                fork_session: true,
                fork_at_turn: true,
                list_native_sessions: true,
                subagents: true,
                subagent_cancel: true,
                context_usage: true,
                dynamic_capabilities: false,
            },
        }
    }

    fn probe(&self, settings: ProviderSettings) -> ProviderFuture<ProviderStatus> {
        let bridge = self.bridge.clone();
        Box::pin(async move { probe::run_probe(&bridge, settings).await })
    }

    fn list_catalog(
        &self,
        workspace: PathBuf,
        settings: ProviderSettings,
    ) -> ProviderFuture<Result<ProviderCatalog, String>> {
        let bridge = self.bridge.clone();
        Box::pin(async move { run_catalog_probe(&bridge, workspace, settings).await })
    }

    fn fork_native_session(
        &self,
        request: ForkNativeSessionRequest,
        settings: ProviderSettings,
    ) -> ProviderFuture<Result<ForkNativeSessionResult, NativeSessionOpError>> {
        let bridge = self.bridge.clone();
        Box::pin(async move { fork::run_fork_native_session(&bridge, request, settings).await })
    }

    /// Lists discoverable Claude Code native sessions via bounded local pre-reads and SDK `listSessions`.
    fn list_native_sessions(
        &self,
        request: NativeSessionListRequest,
        settings: ProviderSettings,
    ) -> ProviderFuture<Result<NativeSessionListPage, NativeSessionOpError>> {
        let bridge = self.bridge.clone();
        Box::pin(
            async move { sessions::run_list_native_sessions(&bridge, request, settings).await },
        )
    }

    /// Reads normalized read-only conversation history for one Claude native session.
    fn read_native_session_history(
        &self,
        native_session: String,
        workspace: Option<PathBuf>,
        settings: ProviderSettings,
    ) -> ProviderFuture<Result<NativeSessionHistory, NativeSessionOpError>> {
        let bridge = self.bridge.clone();
        Box::pin(async move {
            sessions::run_read_native_session_history(&bridge, native_session, workspace, settings)
                .await
        })
    }

    /// Checks whether a Claude native session is held by a live external non-Pamu CLI process.
    fn check_native_session_external_lock(
        &self,
        native_session: String,
        _workspace: Option<PathBuf>,
        settings: ProviderSettings,
    ) -> ProviderFuture<Result<ExternalSessionLockStatus, NativeSessionOpError>> {
        Box::pin(async move {
            Ok(sessions::check_native_session_external_lock(
                &native_session,
                &settings,
            ))
        })
    }

    fn continuation_identity(&self, settings: &ProviderSettings) -> Option<String> {
        Some(env::continuation_identity(settings))
    }

    /// Reads optional local `.claude.json` cached quota windows on explicit user refresh (zero polling).
    fn refresh_quota_windows(
        &self,
        settings: ProviderSettings,
    ) -> ProviderFuture<Option<Vec<pamu_provider_api::QuotaWindowSlot>>> {
        Box::pin(async move { probe::read_cached_quota_windows(&settings) })
    }

    fn connect(&self, context: SessionContext) -> ProviderFuture<Result<ProviderSession, String>> {
        let bridge = self.bridge.clone();
        Box::pin(async move {
            let paths = locate(&bridge, &context.settings).await?;
            let trust_guard =
                trust::materialize_restricted_settings_file(&context.workspace_trust)?;
            let mut command = process::command(&paths.node);
            command
                .arg(bridge)
                .arg(paths.claude)
                .current_dir(context.workspace);
            env::apply_claude_env(&mut command, &context.settings);
            command.env(
                trust::CLAUDE_SETTING_SOURCES_ENV,
                trust::setting_sources_env_value(&context.workspace_trust),
            );
            if let Some(ref guard) = trust_guard {
                command.env(trust::CLAUDE_RESTRICTED_SETTINGS_FILE_ENV, guard.path());
            } else {
                command.env_remove(trust::CLAUDE_RESTRICTED_SETTINGS_FILE_ENV);
            }
            command.env_remove(trust::CLAUDE_MCP_SERVERS_ENV);
            if let Some(session) = context.native_session {
                command.arg(session);
            }
            let mut bridge = JsonProcess::spawn(command)?;
            if let Some(mcp_servers) =
                trust::build_claude_mcp_servers_value(&context.workspace_trust)
            {
                let init_frame = serde_json::json!({
                    "type": "initMcpServers",
                    "mcpServers": mcp_servers,
                });
                if let Err(err) = bridge.send(&init_frame).await {
                    bridge.close().await;
                    return Err(err);
                }
            }
            let (session, input, output) = session::session_channels();
            tokio::spawn(run_bridge(bridge, input, output, trust_guard));
            Ok(session)
        })
    }
}

/// Runs the Claude SDK bridge in standalone `--catalog` mode to discover models and slash commands on demand.
async fn run_catalog_probe(
    bridge: &Path,
    workspace: PathBuf,
    settings: ProviderSettings,
) -> Result<ProviderCatalog, String> {
    let paths = locate(bridge, &settings).await?;
    let untrusted_policy = WorkspaceSessionTrustPolicy::default();
    let trust_guard = trust::materialize_restricted_settings_file(&untrusted_policy)?;
    let mut command = process::command(&paths.node);
    command
        .arg(bridge)
        .arg(&paths.claude)
        .arg("--catalog")
        .current_dir(workspace)
        .stdin(Stdio::null());
    env::apply_claude_env(&mut command, &settings);
    command.env(
        trust::CLAUDE_SETTING_SOURCES_ENV,
        trust::setting_sources_env_value(&untrusted_policy),
    );
    if let Some(ref guard) = trust_guard {
        command.env(trust::CLAUDE_RESTRICTED_SETTINGS_FILE_ENV, guard.path());
    }
    let output = timeout(Duration::from_secs(15), command.output())
        .await
        .map_err(|_| "Claude 模型目录查询超时".to_string())?
        .map_err(|error| format!("无法启动 Claude 目录查询：{error}"))?;
    let stdout = String::from_utf8_lossy(&output.stdout);
    let last_line = stdout
        .lines()
        .rev()
        .map(str::trim)
        .find(|line| !line.is_empty())
        .ok_or_else(|| "Claude 目录查询未返回有效结果".to_string())?;
    let parsed: Value = serde_json::from_str(last_line)
        .map_err(|_| "Claude 目录查询返回了无法解析的响应".to_string())?;
    if parsed.get("ok").and_then(Value::as_bool) != Some(true) {
        return Err(parsed
            .get("error")
            .and_then(Value::as_str)
            .map(str::to_string)
            .unwrap_or_else(|| "Claude 目录查询失败".to_string()));
    }
    let mut catalog = match parsed.get("catalog") {
        Some(catalog_value) if !catalog_value.is_null() => {
            serde_json::from_value::<ProviderCatalog>(catalog_value.clone())
                .map_err(|_| "Claude 目录查询返回了无法解析的目录结构".to_string())?
        }
        _ => ProviderCatalog::default(),
    };
    env::merge_custom_models(&mut catalog.models, env::custom_models(&settings));
    Ok(catalog)
}

/// Resolves the Claude CLI executable path from typed config, fallback `executable_path`, `PATH`, or `~/.local/bin`.
pub(crate) fn resolve_claude_binary(settings: &ProviderSettings) -> Result<PathBuf, CliProbeError> {
    let configured = env::configured_binary_path(settings);
    let fallbacks: Vec<PathBuf> = process::local_bin_dir().into_iter().collect();
    process::resolve_executable_with_fallbacks(
        "claude",
        configured.as_deref(),
        &fallbacks,
        claude_entry,
    )
}

/// Minimum Node.js `(major, minor, patch)` required by the Claude Agent SDK bridge.
pub(crate) const CLAUDE_MIN_NODE_VERSION: (u64, u64, u64) = (18, 14, 0);

/// Returns whether a parsed Node.js version string satisfies the Claude SDK `>= 18.14` floor.
pub(crate) fn is_supported_node_version(version: &str) -> bool {
    let (major, minor, patch) = CLAUDE_MIN_NODE_VERSION;
    process::is_semver_at_least(version, major, minor, patch)
}

/// Resolves system Node.js and verifies it meets the Node 18.14+ minimum required by the Claude Agent SDK.
pub(crate) async fn resolve_node_runtime() -> Result<(PathBuf, String), CliProbeError> {
    let node = process::resolve_executable("node", None, process::native_entry)?;
    let version = process::read_version(process::command(&node), "Node.js").await?;
    if !is_supported_node_version(&version) {
        return Err(CliProbeError::other(format!(
            "Claude SDK 需要 Node.js 18.14 或更新的版本，当前为 {version}"
        )));
    }
    Ok((node, version))
}

/// Verifies the bundled Claude SDK bridge file exists and can be opened for reading.
pub(crate) fn check_bridge_file(bridge: &Path) -> Result<(), String> {
    if !bridge.is_file() {
        return Err("缺少 Claude SDK 桥接文件".into());
    }
    File::open(bridge).map_err(|_| "无法读取 Claude SDK 桥接文件".to_string())?;
    Ok(())
}

/// Resolves all three Claude runtime dependencies (CLI binary, Node 18.14+, and bundled SDK bridge).
pub(crate) async fn locate(bridge: &Path, settings: &ProviderSettings) -> Result<Paths, String> {
    let claude = resolve_claude_binary(settings)?;
    let (node, _node_version) = resolve_node_runtime().await?;
    check_bridge_file(bridge)?;
    Ok(Paths { claude, node })
}

fn claude_entry(path: &Path) -> Option<PathBuf> {
    if let Some(script) = process::node_script_entry(path) {
        return Some(script);
    }
    if let Some(shim_target) = process::cmd_shim_entry(path) {
        return Some(shim_target);
    }
    #[cfg(windows)]
    if path.is_file()
        && path.extension().is_some_and(|extension| {
            extension.eq_ignore_ascii_case("cmd") || extension.eq_ignore_ascii_case("ps1")
        })
    {
        let directory = path.parent()?;
        let npm = directory.join("node_modules/@anthropic-ai/claude-code");
        let winget = directory
            .join("../Packages/Anthropic.ClaudeCode_Microsoft.Winget.Source_8wekyb3d8bbwe");
        return [
            npm.join("bin/claude.exe"),
            npm.join("cli.js"),
            winget.join("claude.exe"),
        ]
        .into_iter()
        .find_map(|candidate| {
            process::native_entry(&candidate).or_else(|| process::node_script_entry(&candidate))
        });
    }
    process::native_entry(path)
}

async fn run_bridge(
    mut bridge: JsonProcess,
    mut commands: mpsc::Receiver<ProviderCommand>,
    events: mpsc::Sender<ProviderEvent>,
    _trust_guard: Option<trust::ClaudeTrustSettingsGuard>,
) {
    let mut closing = false;
    let mut deadline = Instant::now();
    let reason = loop {
        tokio::select! {
            command = commands.recv(), if !closing => {
                let command = command.unwrap_or(ProviderCommand::Shutdown);
                if matches!(command, ProviderCommand::Shutdown) {
                    closing = true;
                    deadline = Instant::now() + Duration::from_secs(5);
                }
                if let Err(error) = bridge.send(&command).await {
                    break error;
                }
            }
            event = bridge.receive::<ProviderEvent>() => match event {
                Ok(Some(event)) => {
                    if events.send(event).await.is_err() {
                        break "会话已关闭".into();
                    }
                }
                Ok(None) => break "Claude SDK 桥接进程已退出".into(),
                Err(error) => break error,
            },
            () = sleep_until(deadline), if closing => break "Claude SDK 桥接进程关闭超时".into(),
        }
    };
    bridge.close().await;
    let _ = events.send(ProviderEvent::Disconnected { reason }).await;
}
