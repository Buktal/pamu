//! Claude Code adapter: locates the system Node and the user-installed Claude CLI, spawns the
//! SDK bridge (`packages/claude-bridge/`) on demand, and exchanges commands and events over stdio
//! NDJSON; the bridge workspace package keeps its own build entry and ships with the desktop app.

mod bridge_events;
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
    time::Duration,
};

use tokio::{
    sync::mpsc,
    time::{Instant, sleep_until},
};

use pamu_adapter_support::{failure::CliProbeError, session, stdio::JsonProcess};
use pamu_platform::{paths as platform_paths, process};
use pamu_provider_api::{
    ExternalSessionLockStatus, ForkNativeSessionRequest, ForkNativeSessionResult,
    NativeSessionHistory, NativeSessionListPage, NativeSessionListRequest, NativeSessionOpError,
    ProviderAdapter, ProviderCatalog, ProviderCommand, ProviderDescription, ProviderError,
    ProviderEvent, ProviderFuture, ProviderKind, ProviderSession, ProviderStatus,
    ResolvedProviderLaunch, SessionContext, WorkspaceSessionTrustPolicy,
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
            capabilities: ProviderKind::Claude.baseline_capabilities(),
        }
    }

    fn probe(&self, launch: ResolvedProviderLaunch) -> ProviderFuture<ProviderStatus> {
        let bridge = self.bridge.clone();
        Box::pin(async move { probe::run_probe(&bridge, launch).await })
    }

    fn list_catalog(
        &self,
        workspace: PathBuf,
        launch: ResolvedProviderLaunch,
    ) -> ProviderFuture<Result<ProviderCatalog, ProviderError>> {
        let bridge = self.bridge.clone();
        Box::pin(async move { run_catalog_probe(&bridge, workspace, launch).await })
    }

    fn fork_native_session(
        &self,
        request: ForkNativeSessionRequest,
        launch: ResolvedProviderLaunch,
    ) -> ProviderFuture<Result<ForkNativeSessionResult, NativeSessionOpError>> {
        let bridge = self.bridge.clone();
        Box::pin(async move { fork::run_fork_native_session(&bridge, request, launch).await })
    }

    /// Lists discoverable Claude Code native sessions via bounded local pre-reads and SDK `listSessions`.
    fn list_native_sessions(
        &self,
        request: NativeSessionListRequest,
        launch: ResolvedProviderLaunch,
    ) -> ProviderFuture<Result<NativeSessionListPage, NativeSessionOpError>> {
        let bridge = self.bridge.clone();
        Box::pin(async move { sessions::run_list_native_sessions(&bridge, request, launch).await })
    }

    /// Reads normalized read-only conversation history for one Claude native session.
    fn read_native_session_history(
        &self,
        native_session: String,
        workspace: Option<PathBuf>,
        launch: ResolvedProviderLaunch,
    ) -> ProviderFuture<Result<NativeSessionHistory, NativeSessionOpError>> {
        let bridge = self.bridge.clone();
        Box::pin(async move {
            sessions::run_read_native_session_history(&bridge, native_session, workspace, launch)
                .await
        })
    }

    /// Checks whether a Claude native session is held by a live external non-Pamu CLI process.
    fn check_native_session_external_lock(
        &self,
        native_session: String,
        _workspace: Option<PathBuf>,
        launch: ResolvedProviderLaunch,
    ) -> ProviderFuture<Result<ExternalSessionLockStatus, NativeSessionOpError>> {
        Box::pin(async move {
            tokio::task::spawn_blocking(move || {
                sessions::check_native_session_external_lock(&native_session, &launch)
            })
            .await
            .map_err(|err| NativeSessionOpError::Io(format!("External lock scan failed: {err}")))
        })
    }

    fn continuation_identity(&self, launch: &ResolvedProviderLaunch) -> Option<String> {
        Some(env::continuation_identity(launch))
    }

    /// Reads optional local `.claude.json` cached quota windows on explicit user refresh (zero polling).
    fn refresh_quota_windows(
        &self,
        launch: ResolvedProviderLaunch,
    ) -> ProviderFuture<Option<Vec<pamu_provider_api::QuotaWindowSlot>>> {
        Box::pin(async move {
            tokio::task::spawn_blocking(move || probe::read_cached_quota_windows(&launch))
                .await
                .ok()
                .flatten()
        })
    }

    fn connect(
        &self,
        context: SessionContext,
    ) -> ProviderFuture<Result<ProviderSession, ProviderError>> {
        let bridge = self.bridge.clone();
        Box::pin(async move {
            let paths = locate(&bridge, &context.launch).await?;
            let trust_guard = trust::materialize_restricted_settings_file(&context.workspace_trust)
                .map_err(ProviderError::InvalidConfig)?;
            let mut command = process::command(&paths.node);
            command
                .arg(bridge)
                .arg(paths.claude)
                .current_dir(context.workspace);
            env::apply_claude_env(&mut command, &context.launch);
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
            let mut bridge = JsonProcess::spawn_with_secrets(
                command,
                context.launch.runtime.secret_values.clone(),
            )
            .map_err(ProviderError::ConnectionFailed)?;
            let mut init_frame = serde_json::json!({
                "type": "initSession",
                "permissionMode": context.permission_mode,
                "modelId": context.model_id,
                "reasoningEffort": context.reasoning_effort,
            });
            if let Some(mcp_servers) =
                trust::build_claude_mcp_servers_value(&context.workspace_trust)
            {
                init_frame["mcpServers"] = mcp_servers;
            }
            if let Err(err) = bridge.send(&init_frame).await {
                bridge.close().await;
                return Err(ProviderError::Protocol(err));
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
    launch: ResolvedProviderLaunch,
) -> Result<ProviderCatalog, ProviderError> {
    let untrusted_policy = WorkspaceSessionTrustPolicy::default();
    let trust_guard = trust::materialize_restricted_settings_file(&untrusted_policy)
        .map_err(ProviderError::InvalidConfig)?;
    let mut command =
        sessions::build_bridge_command(bridge, "--catalog", Some(&workspace), &launch)
            .await
            .map_err(|err| ProviderError::ConnectionFailed(err.to_string()))?;
    command.env(
        trust::CLAUDE_SETTING_SOURCES_ENV,
        trust::setting_sources_env_value(&untrusted_policy),
    );
    if let Some(ref guard) = trust_guard {
        command.env(trust::CLAUDE_RESTRICTED_SETTINGS_FILE_ENV, guard.path());
    }
    let parsed = sessions::run_bridge_json_command_with_timeout(
        command,
        None,
        Duration::from_secs(15),
        "Claude model catalog lookup timed out",
        &launch.runtime.secret_values,
    )
    .await
    .map_err(|err| ProviderError::Protocol(err.to_string()))?;
    let mut catalog = match parsed.get("catalog") {
        Some(catalog_value) if !catalog_value.is_null() => {
            serde_json::from_value::<ProviderCatalog>(catalog_value.clone()).map_err(|_| {
                ProviderError::Protocol(
                    "Claude catalog probe returned an unparseable catalog payload".into(),
                )
            })?
        }
        _ => ProviderCatalog::default(),
    };
    pamu_adapter_support::models::merge_custom_models(
        &mut catalog.models,
        env::custom_models(&launch),
    );
    Ok(catalog)
}

/// Resolves the Claude CLI executable path from typed config, fallback `executable_path`, `PATH`, or `~/.local/bin`.
pub(crate) fn resolve_claude_binary(
    launch: &ResolvedProviderLaunch,
) -> Result<PathBuf, CliProbeError> {
    let configured = env::configured_binary_path(launch);
    let fallbacks: Vec<PathBuf> = platform_paths::local_bin_dir().into_iter().collect();
    process::resolve_executable_with_fallbacks(
        "claude",
        configured.as_deref(),
        &fallbacks,
        claude_entry,
    )
    .map_err(CliProbeError::from)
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
            "Claude SDK requires Node.js 18.14 or newer (found {version})"
        )));
    }
    Ok((node, version))
}

/// Verifies the bundled Claude SDK bridge file exists and can be opened for reading.
pub(crate) fn check_bridge_file(bridge: &Path) -> Result<(), String> {
    if !bridge.is_file() {
        return Err("Claude SDK bridge file is missing".into());
    }
    File::open(bridge).map_err(|_| "Could not read Claude SDK bridge file".to_string())?;
    Ok(())
}

/// Resolves all three Claude runtime dependencies (CLI binary, Node 18.14+, and bundled SDK bridge).
pub(crate) async fn locate(
    bridge: &Path,
    launch: &ResolvedProviderLaunch,
) -> Result<Paths, ProviderError> {
    let claude = resolve_claude_binary(launch)?;
    let (node, _node_version) = resolve_node_runtime().await?;
    check_bridge_file(bridge).map_err(ProviderError::ExecutableNotFound)?;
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
    let mut translator = bridge_events::BridgeEventTranslator::default();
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
            event = bridge.receive_raw::<serde_json::Value>() => match event {
                Ok(Some(raw_frame)) => {
                    match translator.translate(raw_frame) {
                        Ok(Some(event)) => {
                            if events.send(event).await.is_err() {
                                break "Session closed".into();
                            }
                        }
                        Ok(None) => {}
                        Err(error) => break error,
                    }
                }
                Ok(None) => break bridge.format_error("Claude SDK bridge process exited").await,
                Err(error) => break bridge.format_error(error).await,
            },
            () = sleep_until(deadline), if closing => break "Claude SDK bridge shutdown timed out".into(),
        }
    };
    bridge.close().await;
    let _ = events.send(ProviderEvent::Disconnected { reason }).await;
}
