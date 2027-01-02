//! Claude Code subprocess locator, catalog probe, and live NDJSON bridge session loop.

use std::{
    fs::File,
    num::NonZeroUsize,
    path::{Path, PathBuf},
    sync::{Mutex as StdMutex, OnceLock},
    time::{Duration, SystemTime},
};

use tokio::{
    sync::mpsc,
    time::{Instant, sleep_until},
};

use pamu_adapter_support::{failure::CliProbeError, session, stdio::JsonProcess};
use pamu_platform::{paths as platform_paths, process};
use pamu_provider_api::{
    ProviderCatalog, ProviderCommand, ProviderError, ProviderEvent, ProviderSession,
    ResolvedProviderLaunch, SessionContext,
};

use crate::{bridge_events, env, mcp_overrides, sessions};

/// Resolved system Node.js and Claude CLI paths required to spawn the SDK bridge.
pub(crate) struct Paths {
    pub(crate) claude: PathBuf,
    pub(crate) node: PathBuf,
}

/// Minimum Node.js `(major, minor, patch)` required by the Claude Agent SDK bridge.
pub(crate) const CLAUDE_MIN_NODE_VERSION: (u64, u64, u64) = (18, 14, 0);

/// Spawns one live Claude SDK bridge session, sends `initSession`, and starts the NDJSON loop.
pub(crate) async fn connect_bridge(
    bridge: PathBuf,
    context: SessionContext,
) -> Result<ProviderSession, ProviderError> {
    let paths = locate(&bridge, &context.launch).await?;
    let trust_guard = mcp_overrides::materialize_restricted_settings_file(&context.workspace_trust)
        .map_err(ProviderError::InvalidConfig)?;
    let mut command = process::command(&paths.node);
    command
        .arg(bridge)
        .arg(paths.claude)
        .current_dir(context.workspace);
    env::apply_claude_env(&mut command, &context.launch);
    prepend_node_dir_to_path(&mut command, &paths.node, &context.launch);
    if let Some(ref guard) = trust_guard {
        command.env(
            mcp_overrides::CLAUDE_RESTRICTED_SETTINGS_FILE_ENV,
            guard.path(),
        );
    } else {
        command.env_remove(mcp_overrides::CLAUDE_RESTRICTED_SETTINGS_FILE_ENV);
    }
    command.env_remove(mcp_overrides::CLAUDE_MCP_SERVERS_ENV);
    if let Some(session) = context.native_session_id {
        command.arg(session);
    }
    let mut bridge =
        JsonProcess::spawn_with_secrets(command, context.launch.runtime.secret_values.clone())
            .map_err(ProviderError::ConnectionFailed)?;
    let mut init_frame = serde_json::json!({
        "type": "initSession",
        "permissionMode": context.permission_mode,
        "modelId": context.model_id,
        "reasoningEffort": context.reasoning_effort,
    });
    if let Some(mcp_servers) =
        mcp_overrides::build_claude_mcp_servers_value(&context.workspace_trust)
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
}

/// Maximum entries retained in the process-wide verified Node.js version cache.
pub(crate) const MAX_NODE_VERSION_CACHE_ENTRIES: usize = 16;

/// Bounded catalog probe timeout kept above the bridge's internal 20 s timeout.
const CLAUDE_CATALOG_PROBE_TIMEOUT: Duration = Duration::from_secs(25);

/// Discovers Claude models from the configured Anthropic API endpoint in API Key mode,
/// or runs the Claude SDK bridge in standalone `--catalog` mode in official login mode.
pub(crate) async fn run_catalog_probe(
    bridge: &Path,
    workspace: PathBuf,
    launch: ResolvedProviderLaunch,
) -> Result<ProviderCatalog, ProviderError> {
    if let Some(endpoint_result) =
        pamu_adapter_support::auth::resolve_claude_api_endpoint(&launch.runtime.environment)
    {
        let endpoint = endpoint_result.map_err(|err| err.into_provider_error())?;
        let mut models = pamu_adapter_support::auth::probe_api_endpoint_models(
            &endpoint,
            &launch.runtime.secret_values,
        )
        .await
        .map_err(|err| err.into_provider_error())?;
        pamu_adapter_support::models::merge_custom_models(&mut models, env::custom_models(&launch));
        return Ok(ProviderCatalog {
            models,
            slash_commands: Vec::new(),
        });
    }

    let command = sessions::build_bridge_command(bridge, "--catalog", Some(&workspace), &launch)
        .await
        .map_err(|err| ProviderError::ConnectionFailed(err.to_string()))?;
    let parsed = sessions::run_bridge_json_command_with_timeout(
        command,
        None,
        CLAUDE_CATALOG_PROBE_TIMEOUT,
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

/// Returns whether a parsed Node.js version string satisfies the Claude SDK `>= 18.14` floor.
pub(crate) fn is_supported_node_version(version: &str) -> bool {
    let (major, minor, patch) = CLAUDE_MIN_NODE_VERSION;
    process::is_semver_at_least(version, major, minor, patch)
}

pub(crate) type NodeVersionCacheKey = (PathBuf, u64, Option<SystemTime>);

/// Creates a bounded LRU cache retaining verified Node.js version checks.
pub(crate) fn new_node_version_cache() -> lru::LruCache<NodeVersionCacheKey, String> {
    lru::LruCache::new(
        NonZeroUsize::new(MAX_NODE_VERSION_CACHE_ENTRIES).expect("non-zero node version cache cap"),
    )
}

/// Inserts a verified Node.js version entry into the bounded LRU cache.
pub(crate) fn insert_node_version_cache_entry(
    cache: &mut lru::LruCache<NodeVersionCacheKey, String>,
    key: NodeVersionCacheKey,
    version: String,
) {
    cache.put(key, version);
}

/// Returns the bounded process-wide cache of verified Node.js versions keyed by file metadata.
fn node_version_cache() -> &'static StdMutex<lru::LruCache<NodeVersionCacheKey, String>> {
    static CACHE: OnceLock<StdMutex<lru::LruCache<NodeVersionCacheKey, String>>> = OnceLock::new();
    CACHE.get_or_init(|| StdMutex::new(new_node_version_cache()))
}

/// Prepends the verified Node.js directory onto child `PATH` so SDK `executable: "node"` uses it.
pub(crate) fn prepend_node_dir_to_path(
    command: &mut tokio::process::Command,
    node_path: &Path,
    launch: &ResolvedProviderLaunch,
) {
    let Some(node_dir) = node_path.parent() else {
        return;
    };
    let base_path = launch
        .runtime
        .env_value_non_empty("PATH")
        .map(std::ffi::OsString::from)
        .or_else(pamu_platform::login_shell_env::effective_path_env)
        .unwrap_or_default();
    let mut dirs = vec![node_dir.to_path_buf()];
    dirs.extend(std::env::split_paths(&base_path).filter(|dir| dir != node_dir));
    if let Ok(joined) = std::env::join_paths(dirs) {
        command.env("PATH", joined);
    }
}

/// Structured failure returned while resolving or verifying the system Node.js runtime.
pub(crate) enum NodeRuntimeError {
    Missing(CliProbeError),
    TooOld { message: String },
    ProbeFailed(CliProbeError),
}

impl NodeRuntimeError {
    /// Returns the human-readable diagnostic summary for this failure.
    pub(crate) fn message(&self) -> &str {
        match self {
            Self::Missing(err) | Self::ProbeFailed(err) => &err.message,
            Self::TooOld { message } => message,
        }
    }

    /// Converts into a generic `CliProbeError` for session launch paths.
    pub(crate) fn into_probe_error(self) -> CliProbeError {
        match self {
            Self::Missing(err) | Self::ProbeFailed(err) => err,
            Self::TooOld { message } => CliProbeError::other(message),
        }
    }
}

/// Structured failure returned while verifying the bundled Claude SDK bridge file.
pub(crate) enum BridgeFileError {
    Missing(String),
    Unreadable(String),
}

impl BridgeFileError {
    /// Returns the human-readable diagnostic summary for this failure.
    pub(crate) fn message(&self) -> &str {
        match self {
            Self::Missing(msg) | Self::Unreadable(msg) => msg,
        }
    }
}

/// Resolves Node.js using an optional instance `PATH` override and caches verified versions by
/// `(canonical_path, size, modified_time)`.
pub(crate) async fn resolve_node_runtime_for_launch(
    launch: &ResolvedProviderLaunch,
) -> Result<(PathBuf, String), NodeRuntimeError> {
    let custom_path = launch
        .runtime
        .env_value_non_empty("PATH")
        .map(std::ffi::OsStr::new);
    let node = match custom_path {
        Some(path_env) => {
            process::resolve_command_for_spawn("node", Some(path_env)).ok_or_else(|| {
                NodeRuntimeError::Missing(CliProbeError {
                    kind: pamu_provider_api::ProviderUnavailableKind::NotOnPath,
                    message: "Node.js runtime (`node`) not found on PATH".into(),
                })
            })?
        }
        None => process::resolve_executable("node", None, process::native_entry)
            .map_err(|err| NodeRuntimeError::Missing(CliProbeError::from(err)))?,
    };
    let canonical = dunce::canonicalize(&node).unwrap_or_else(|_| node.clone());
    let cache_key = std::fs::metadata(&canonical)
        .ok()
        .map(|meta| (canonical.clone(), meta.len(), meta.modified().ok()));
    if let Some(ref key) = cache_key
        && let Some(cached) = node_version_cache()
            .lock()
            .expect("node version cache poisoned")
            .get(key)
            .cloned()
    {
        return Ok((node, cached));
    }
    let version = process::read_version(process::probe_command(&node), "Node.js")
        .await
        .map_err(|err| NodeRuntimeError::ProbeFailed(CliProbeError::from(err)))?;
    if !is_supported_node_version(&version) {
        return Err(NodeRuntimeError::TooOld {
            message: format!("Claude SDK requires Node.js 18.14 or newer (found {version})"),
        });
    }
    if let Some(key) = cache_key {
        let mut guard = node_version_cache()
            .lock()
            .expect("node version cache poisoned");
        insert_node_version_cache_entry(&mut guard, key, version.clone());
    }
    Ok((node, version))
}

/// Verifies the bundled Claude SDK bridge file exists and can be opened for reading.
pub(crate) fn check_bridge_file(bridge: &Path) -> Result<(), BridgeFileError> {
    if !bridge.is_file() {
        return Err(BridgeFileError::Missing(
            "Claude SDK bridge file is missing".into(),
        ));
    }
    File::open(bridge)
        .map_err(|_| BridgeFileError::Unreadable("Could not read Claude SDK bridge file".into()))?;
    Ok(())
}

/// Resolves all three Claude runtime dependencies (CLI binary, Node 18.14+, and bundled SDK bridge).
pub(crate) async fn locate(
    bridge: &Path,
    launch: &ResolvedProviderLaunch,
) -> Result<Paths, ProviderError> {
    let claude = resolve_claude_binary(launch)?;
    let (node, _node_version) = resolve_node_runtime_for_launch(launch)
        .await
        .map_err(NodeRuntimeError::into_probe_error)?;
    check_bridge_file(bridge)
        .map_err(|err| ProviderError::ExecutableNotFound(err.message().to_string()))?;
    Ok(Paths { claude, node })
}

/// Resolves a candidate Claude CLI path across Node scripts, Windows shims, npm/winget layouts, and native executables.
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

/// Drives the live bidirectional command/event loop over the spawned Claude SDK bridge subprocess.
async fn run_bridge(
    mut bridge: JsonProcess,
    mut commands: mpsc::Receiver<ProviderCommand>,
    events: mpsc::Sender<ProviderEvent>,
    _trust_guard: Option<mcp_overrides::ClaudeMcpOverridesGuard>,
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
