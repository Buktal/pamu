//! Extension seam separating generic local-command ACP execution from vendor-specific
//! ACP flavor crates (such as `pamu-adapter-antigravity`).

use std::{
    any::Any,
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};

use agent_client_protocol::{
    Client,
    schema::ProtocolVersion,
    v1::schema::{
        AgentCapabilities, AuthMethod, AuthMethodId, AuthenticateRequest, ClientCapabilities,
        ElicitationCapabilities, ElicitationFormCapabilities, InitializeRequest,
    },
};
use tokio::time::timeout;

use pamu_adapter_support::{failure::CliProbeError, stdio::spawn_piped};
use pamu_platform::{paths as platform_paths, process};
use pamu_provider_api::{
    AcpAuthMethodInfo, AcpAuthMethodKind, AcpSourceKind, PermissionMode, ProviderAuthStatus,
    ProviderCapabilities, ProviderCatalog, ProviderDriverConfig, ProviderDriverKind, ProviderError,
    ProviderFuture, ProviderStatus, ProviderUnavailableKind, ResolvedProviderLaunch,
    SlashCommandInfo,
};

use crate::{HANDSHAKE, transport};

/// Inline image caps advertised when an ACP peer negotiates `promptCapabilities.image = true`.
pub const ACP_MAX_INLINE_IMAGE_BYTES: u64 = 20 * 1024 * 1024;
pub const ACP_MAX_INLINE_TOTAL_BYTES: u64 = 50 * 1024 * 1024;

/// Concrete executable, literal argument vector, and environment mutations for spawning an ACP subprocess.
/// Carries an optional RAII `temp_guard` dropped after the subprocess exits (used by Antigravity run-temp cleanup).
#[derive(Clone, Debug)]
pub struct ResolvedAcpCommand {
    pub executable: PathBuf,
    pub args: Vec<String>,
    pub env_set: Vec<(String, String)>,
    pub env_remove: Vec<String>,
    pub temp_guard: Option<Arc<dyn Any + Send + Sync>>,
}

/// Extension hook allowing vendor flavors (e.g. Antigravity) to customize discovery, probing,
/// environment isolation, catalog refresh, runtime mode memory, and capability refinement while
/// sharing the ACP v1 session engine.
pub trait AcpFlavor: Send + Sync {
    /// Returns the registered provider driver identifier (e.g. `"acp"` or `"antigravity"`).
    fn id(&self) -> &'static str;

    /// Returns the human-readable driver display name.
    fn name(&self) -> &'static str;

    /// Returns the honest static capability baseline advertised before a live `initialize` handshake.
    fn baseline_capabilities(&self) -> ProviderCapabilities;

    /// Resolves the concrete executable, literal argument vector, and process environment for `launch`.
    fn resolve_command(
        &self,
        launch: &ResolvedProviderLaunch,
    ) -> Result<ResolvedAcpCommand, CliProbeError>;

    /// Probes availability, version, auth status, and optional negotiated capabilities for `launch`.
    fn probe(&self, launch: ResolvedProviderLaunch) -> ProviderFuture<ProviderStatus>;

    /// Optional flavor-specific catalog probe (returns `None` to use the generic ACP catalog probe).
    fn list_catalog(
        &self,
        _workspace: PathBuf,
        _launch: ResolvedProviderLaunch,
    ) -> Option<ProviderFuture<Result<ProviderCatalog, ProviderError>>> {
        None
    }

    /// Reads a lightweight local disk catalog cache without spawning an ACP subprocess.
    fn load_cached_catalog(&self, _launch: &ResolvedProviderLaunch) -> Option<ProviderCatalog> {
        None
    }

    /// Optional flavor hook invoked when a live ACP session observes models or slash commands.
    fn on_catalog_observed(&self, _launch: &ResolvedProviderLaunch, _catalog: &ProviderCatalog) {}

    /// Optional flavor hook invoked when ACP `session/new` or `session/resume` reports advertised mode IDs.
    fn on_session_modes_observed(&self, _launch: &ResolvedProviderLaunch, _modes: &[String]) {}

    /// Selects the target ACP `session/set_mode` identifier for `permission_mode`.
    /// Defaults to `read_only_mode` under `PermissionMode::ReadOnly` and `default_mode` otherwise.
    fn preferred_acp_session_mode(
        &self,
        _launch: &ResolvedProviderLaunch,
        permission_mode: PermissionMode,
        default_mode: Option<&str>,
        read_only_mode: Option<&str>,
    ) -> Option<String> {
        if permission_mode == PermissionMode::ReadOnly {
            read_only_mode.map(str::to_string)
        } else {
            default_mode.map(str::to_string)
        }
    }

    /// Optional flavor hook refining negotiated capabilities after ACP `initialize`.
    fn refine_capabilities(
        &self,
        negotiated: ProviderCapabilities,
        _agent_caps: &AgentCapabilities,
    ) -> ProviderCapabilities {
        negotiated
    }

    /// Optional flavor hook reading on-demand quota windows on explicit user refresh (zero polling).
    fn refresh_quota_windows(
        &self,
        _launch: ResolvedProviderLaunch,
    ) -> Option<ProviderFuture<Option<Vec<pamu_provider_api::QuotaWindowSlot>>>> {
        None
    }
}

/// Reads optional ACP `initialize` `_meta` extension capability for native subagent updates.
fn extract_acp_subagent_caps(agent_caps: &AgentCapabilities) -> bool {
    let Some(meta) = agent_caps.meta.as_ref() else {
        return false;
    };
    let entry = meta
        .get("subagents")
        .or_else(|| meta.get("extensions").and_then(|ext| ext.get("subagents")));
    match entry {
        Some(serde_json::Value::Bool(enabled)) => *enabled,
        Some(serde_json::Value::Object(obj)) => obj
            .get("enabled")
            .and_then(serde_json::Value::as_bool)
            .unwrap_or(true),
        _ => false,
    }
}

/// Computes honest runtime capabilities from a flavor baseline plus ACP `initialize` `AgentCapabilities`.
pub fn negotiate_initialize_capabilities(
    baseline: ProviderCapabilities,
    agent_caps: &AgentCapabilities,
) -> ProviderCapabilities {
    let image_inline = agent_caps.prompt_capabilities.image;
    let resume = agent_caps.load_session || agent_caps.session_capabilities.resume.is_some();
    let fork_session = baseline.fork_session || agent_caps.session_capabilities.fork.is_some();
    let list_native_sessions =
        baseline.list_native_sessions || (agent_caps.session_capabilities.list.is_some() && resume);
    let ext_subagents = extract_acp_subagent_caps(agent_caps);
    ProviderCapabilities {
        text_streaming: true,
        tool_progress: baseline.tool_progress,
        interrupt: true,
        approval: true,
        question: baseline.question,
        resume,
        image_inline,
        pdf_inline: false,
        max_inline_attachment_bytes: image_inline.then_some(ACP_MAX_INLINE_IMAGE_BYTES),
        max_inline_total_bytes: image_inline.then_some(ACP_MAX_INLINE_TOTAL_BYTES),
        model_catalog: baseline.model_catalog,
        slash_commands: baseline.slash_commands,
        hot_switch_model: baseline.hot_switch_model,
        hot_switch_permission: baseline.hot_switch_permission,
        compact: baseline.compact,
        compact_custom_instructions: baseline.compact_custom_instructions,
        fork_session,
        fork_at_turn: baseline.fork_at_turn,
        list_native_sessions,
        subagents: baseline.subagents || ext_subagents,
        subagent_cancel: false,
        context_usage: baseline.context_usage,
        dynamic_capabilities: baseline.dynamic_capabilities,
    }
}

/// Refines negotiated ACP capabilities using advertised native slash commands from `AvailableCommandsUpdate`.
pub fn refine_capabilities_with_slash_commands(
    mut caps: ProviderCapabilities,
    commands: &[SlashCommandInfo],
) -> ProviderCapabilities {
    if !commands.is_empty() {
        caps.slash_commands = true;
    }
    for command in commands {
        let normalized = command.name.trim().trim_start_matches('/');
        if normalized.eq_ignore_ascii_case("compact") {
            caps.compact = true;
            if command
                .argument_hint
                .as_deref()
                .is_some_and(|hint| !hint.trim().is_empty())
            {
                caps.compact_custom_instructions = true;
            }
        }
    }
    caps
}

/// Resolves a user-supplied executable path or bare command name on `PATH` / `~/.local/bin`.
pub fn resolve_acp_entry(path: &Path) -> Option<PathBuf> {
    process::native_entry(path)
        .or_else(|| process::node_script_entry(path))
        .or_else(|| process::cmd_shim_entry(path))
}

/// Resolves a custom command string that may be either a file path or a bare command name in `PATH`.
pub(crate) fn resolve_local_command_path(raw: &str) -> Result<PathBuf, CliProbeError> {
    let cleaned = process::sanitize_configured_path(Some(Path::new(raw)))
        .ok_or_else(|| "请填写有效的本地 ACP 可执行命令路径".to_string())?;
    let looks_like_path = cleaned.is_absolute()
        || cleaned.components().count() > 1
        || raw.contains('/')
        || raw.contains('\\');
    if looks_like_path {
        return resolve_acp_entry(&cleaned).ok_or_else(|| CliProbeError {
            kind: ProviderUnavailableKind::ExecutableNotFound,
            message: format!("找不到可执行的 ACP 命令：{}", cleaned.display()),
        });
    }
    let fallbacks: Vec<PathBuf> = platform_paths::local_bin_dir().into_iter().collect();
    let name = cleaned
        .to_str()
        .ok_or_else(|| "ACP 命令名称无法用 UTF-8 表示".to_string())?;
    process::resolve_executable_with_fallbacks(name, None, &fallbacks, resolve_acp_entry)
        .map_err(CliProbeError::from)
}

/// Applies resolved literal args, env removals, and env additions onto a `tokio::process::Command`.
pub fn build_spawn_command(
    resolved: &ResolvedAcpCommand,
    workspace: Option<&Path>,
) -> Result<tokio::process::Command, String> {
    let mut command = process::cli_command(&resolved.executable)?;
    command.args(&resolved.args);
    if let Some(dir) = workspace {
        command.current_dir(dir);
    }
    for key in &resolved.env_remove {
        command.env_remove(key);
    }
    for (key, value) in &resolved.env_set {
        command.env(key, value);
    }
    Ok(command)
}

/// Conservative baseline capabilities for generic ACP local instances prior to `initialize` handshake.
pub const GENERIC_ACP_BASELINE_CAPABILITIES: ProviderCapabilities =
    ProviderDriverKind::Acp.baseline_capabilities();

/// Generic ACP flavor executing arbitrary user-configured `local` commands with literal argument arrays.
/// Official registry entries (`AcpSourceKind::Registry`) are dispatched by the registry flavor.
pub struct GenericLocalFlavor;

impl AcpFlavor for GenericLocalFlavor {
    /// Returns the registered driver identifier for generic local ACP instances.
    fn id(&self) -> &'static str {
        "acp"
    }

    /// Returns the display name for generic local ACP instances.
    fn name(&self) -> &'static str {
        "Generic ACP"
    }

    /// Returns the conservative pre-negotiation capability baseline for generic ACP peers.
    fn baseline_capabilities(&self) -> ProviderCapabilities {
        GENERIC_ACP_BASELINE_CAPABILITIES
    }

    /// Resolves the configured local command or ACP Registry user-PATH CLI, literal args, and env.
    fn resolve_command(
        &self,
        launch: &ResolvedProviderLaunch,
    ) -> Result<ResolvedAcpCommand, CliProbeError> {
        match &launch.spec.driver_config {
            Some(ProviderDriverConfig::Acp(cfg)) if cfg.source == AcpSourceKind::Registry => {
                resolve_registry_acp_command(cfg, launch)
            }
            Some(ProviderDriverConfig::Acp(cfg)) => {
                let cmd = cfg
                    .command_path
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string)
                    .or_else(|| {
                        launch
                            .spec
                            .executable_path
                            .as_deref()
                            .and_then(|p| p.to_str())
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .map(str::to_string)
                    })
                    .ok_or_else(|| "请为通用 ACP 实例配置本地可执行命令".to_string())?;
                let executable = resolve_local_command_path(&cmd)?;
                Ok(ResolvedAcpCommand {
                    executable,
                    args: cfg.command_args.clone(),
                    env_set: launch.runtime.environment.clone(),
                    env_remove: Vec::new(),
                    temp_guard: None,
                })
            }
            _ => {
                let cmd = launch
                    .spec
                    .executable_path
                    .as_deref()
                    .and_then(|p| p.to_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string)
                    .ok_or_else(|| "请为通用 ACP 实例配置本地可执行命令".to_string())?;
                let executable = resolve_local_command_path(&cmd)?;
                Ok(ResolvedAcpCommand {
                    executable,
                    args: Vec::new(),
                    env_set: launch.runtime.environment.clone(),
                    env_remove: Vec::new(),
                    temp_guard: None,
                })
            }
        }
    }

    /// Probes generic ACP readiness via a short-lived `initialize` handshake and returns
    /// decoupled CLI availability, auth status, advertised `authMethods`, and negotiated capabilities.
    fn probe(&self, launch: ResolvedProviderLaunch) -> ProviderFuture<ProviderStatus> {
        let baseline = self.baseline_capabilities();
        let resolved = self.resolve_command(&launch);
        Box::pin(async move {
            let resolved = match resolved {
                Ok(cmd) => cmd,
                Err(error) => return ProviderStatus::unavailable_kind(error.kind, error.message),
            };
            match probe_via_initialize(&resolved, baseline).await {
                Ok(handshake) => {
                    let auth = derive_acp_auth_status(&handshake.auth_methods, &resolved.env_set);
                    ProviderStatus::Available {
                        version: handshake.version,
                        executable_path: Some(resolved.executable),
                        auth,
                        diagnostics: None,
                        capabilities: Some(handshake.capabilities),
                        auth_methods: (!handshake.auth_methods.is_empty())
                            .then_some(handshake.auth_methods),
                    }
                }
                Err(error) => ProviderStatus::unavailable_kind(error.kind, error.message),
            }
        })
    }
}

/// Resolves an `AcpSourceKind::Registry` instance: prefers explicit `command_path`, otherwise
/// discovers the user's system CLI by registry candidate names or `agent_id` on `PATH` / `~/.local/bin`.
fn resolve_registry_acp_command(
    cfg: &pamu_provider_api::AcpInstanceConfig,
    launch: &ResolvedProviderLaunch,
) -> Result<ResolvedAcpCommand, CliProbeError> {
    let agent_id = cfg
        .agent_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| CliProbeError::other("ACP Registry 实例缺少 agentId 配置"))?;

    let explicit_cmd = cfg
        .command_path
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .or_else(|| {
            launch
                .spec
                .executable_path
                .as_deref()
                .and_then(|p| p.to_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
        });

    let hint = launch.runtime.acp_registry_launch.as_ref();
    let executable = if let Some(cmd) = explicit_cmd {
        resolve_local_command_path(&cmd)?
    } else {
        let mut candidates: Vec<String> = hint
            .map(|h| h.executable_candidates.clone())
            .unwrap_or_default();
        if !candidates.iter().any(|c| c.eq_ignore_ascii_case(agent_id)) {
            candidates.push(agent_id.to_string());
        }
        if let Some(stripped) = agent_id.strip_suffix("-acp")
            && !candidates.iter().any(|c| c.eq_ignore_ascii_case(stripped))
        {
            candidates.push(stripped.to_string());
        }
        candidates
            .iter()
            .find_map(|name| resolve_local_command_path(name).ok())
            .ok_or_else(|| CliProbeError {
                kind: ProviderUnavailableKind::NotOnPath,
                message: format!(
                    "未在本机环境检测到 ACP 智能体 {agent_id} 的 CLI，请前往「智能体市场」安装或检查 PATH"
                ),
            })?
    };

    let args = if !cfg.command_args.is_empty() {
        cfg.command_args.clone()
    } else {
        hint.map(|h| h.default_args.clone()).unwrap_or_default()
    };

    let mut env_set = hint.map(|h| h.default_env.clone()).unwrap_or_default();
    for (key, value) in &launch.runtime.environment {
        if let Some(existing) = env_set.iter_mut().find(|(k, _)| k == key) {
            existing.1 = value.clone();
        } else {
            env_set.push((key.clone(), value.clone()));
        }
    }

    Ok(ResolvedAcpCommand {
        executable,
        args,
        env_set,
        env_remove: Vec::new(),
        temp_guard: None,
    })
}

/// Structured handshake result returned by `probe_via_initialize`.
#[derive(Clone, Debug)]
pub(crate) struct AcpProbeHandshake {
    pub version: String,
    pub capabilities: ProviderCapabilities,
    pub auth_methods: Vec<AcpAuthMethodInfo>,
}

/// Builds the ACP `InitializeRequest` advertising standard client capabilities including
/// form-based elicitation and `terminal-auth`.
pub fn build_initialize_request() -> InitializeRequest {
    let mut meta = serde_json::Map::new();
    meta.insert("terminal-auth".into(), serde_json::Value::Bool(true));
    let client_caps = ClientCapabilities::default()
        .elicitation(ElicitationCapabilities::new().form(ElicitationFormCapabilities::new()))
        .meta(meta);
    InitializeRequest::new(ProtocolVersion::V1).client_capabilities(client_caps)
}

/// Translates ACP v1 `InitializeResponse::auth_methods` into Pamu's three standard categories
/// (`agent`, `terminal`, `env_var`) without vendor-specific hardcoding.
pub fn extract_acp_auth_methods(
    methods: &[AuthMethod],
    executable: &Path,
) -> Vec<AcpAuthMethodInfo> {
    let exe_display = executable
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("agent");

    methods
        .iter()
        .map(|method| match method {
            AuthMethod::Terminal(t) => {
                let command_hint = if t.args.is_empty() {
                    Some(exe_display.to_string())
                } else {
                    Some(format!("{exe_display} {}", t.args.join(" ")))
                };
                AcpAuthMethodInfo {
                    id: t.id.to_string(),
                    name: t.name.clone(),
                    description: t.description.clone(),
                    kind: AcpAuthMethodKind::Terminal,
                    env_var_name: None,
                    command_hint,
                    terminal_command: Some(executable.to_string_lossy().into_owned()),
                    terminal_args: Some(t.args.clone()),
                }
            }
            AuthMethod::Agent(a) => classify_agent_auth_method(a, executable, exe_display),
            _ => AcpAuthMethodInfo {
                id: method.id().to_string(),
                name: method.name().to_string(),
                description: method.description().map(str::to_string),
                kind: AcpAuthMethodKind::Agent,
                env_var_name: None,
                command_hint: None,
                terminal_command: None,
                terminal_args: None,
            },
        })
        .collect()
}

/// Classifies an `AuthMethodAgent` entry into `env_var`, `terminal` (legacy `_meta.terminal-auth`), or `agent`.
fn classify_agent_auth_method(
    method: &agent_client_protocol::v1::schema::AuthMethodAgent,
    executable: &Path,
    exe_display: &str,
) -> AcpAuthMethodInfo {
    if let Some(meta) = method.meta.as_ref() {
        if let Some(term) = meta
            .get("terminal-auth")
            .and_then(serde_json::Value::as_object)
        {
            let explicit_cmd = term
                .get("command")
                .and_then(serde_json::Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty());
            let display_cmd = explicit_cmd.unwrap_or(exe_display);
            let resolved_cmd = explicit_cmd
                .map(str::to_string)
                .unwrap_or_else(|| executable.to_string_lossy().into_owned());
            let args: Vec<String> = term
                .get("args")
                .and_then(serde_json::Value::as_array)
                .map(|items| {
                    items
                        .iter()
                        .filter_map(serde_json::Value::as_str)
                        .map(str::to_string)
                        .collect()
                })
                .unwrap_or_default();
            let hint = if args.is_empty() {
                display_cmd.to_string()
            } else {
                format!("{display_cmd} {}", args.join(" "))
            };
            return AcpAuthMethodInfo {
                id: method.id.to_string(),
                name: method.name.clone(),
                description: method.description.clone(),
                kind: AcpAuthMethodKind::Terminal,
                env_var_name: None,
                command_hint: Some(hint),
                terminal_command: Some(resolved_cmd),
                terminal_args: Some(args),
            };
        }

        let env_var = meta
            .get("envVar")
            .or_else(|| meta.get("envVarName"))
            .or_else(|| meta.get("varName"))
            .or_else(|| meta.get("env_var"))
            .and_then(serde_json::Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        let is_env_type = meta
            .get("type")
            .and_then(serde_json::Value::as_str)
            .is_some_and(|t| t.eq_ignore_ascii_case("env_var"));
        if is_env_type || env_var.is_some() {
            return AcpAuthMethodInfo {
                id: method.id.to_string(),
                name: method.name.clone(),
                description: method.description.clone(),
                kind: AcpAuthMethodKind::EnvVar,
                env_var_name: env_var,
                command_hint: None,
                terminal_command: None,
                terminal_args: None,
            };
        }
    }

    AcpAuthMethodInfo {
        id: method.id.to_string(),
        name: method.name.clone(),
        description: method.description.clone(),
        kind: AcpAuthMethodKind::Agent,
        env_var_name: None,
        command_hint: None,
        terminal_command: None,
        terminal_args: None,
    }
}

/// Derives decoupled `ProviderAuthStatus` from advertised `auth_methods` and configured/ambient env vars.
pub fn derive_acp_auth_status(
    auth_methods: &[AcpAuthMethodInfo],
    env_set: &[(String, String)],
) -> ProviderAuthStatus {
    if auth_methods.is_empty() {
        return ProviderAuthStatus::Unknown { detail: None };
    }
    let mut has_interactive_login = false;
    for method in auth_methods {
        match method.kind {
            AcpAuthMethodKind::EnvVar => {
                if let Some(ref var_name) = method.env_var_name {
                    let in_instance = env_set
                        .iter()
                        .any(|(k, v)| k == var_name && !v.trim().is_empty());
                    let in_ambient = std::env::var_os(var_name)
                        .is_some_and(|v| !v.to_string_lossy().trim().is_empty());
                    if in_instance || in_ambient {
                        return ProviderAuthStatus::Authenticated {
                            label: Some(method.name.clone()),
                            account: None,
                        };
                    }
                }
            }
            AcpAuthMethodKind::Terminal | AcpAuthMethodKind::Agent => {
                has_interactive_login = true;
            }
        }
    }
    if has_interactive_login {
        ProviderAuthStatus::Unknown {
            detail: Some("CLI 已就绪，请确认已完成登录或配置对应凭据".into()),
        }
    } else {
        ProviderAuthStatus::Unauthenticated {
            detail: Some("CLI 已就绪，请配置所需环境变量凭据".into()),
        }
    }
}

/// Probes a local or registry ACP command via a short-lived ACP v1 `initialize` handshake to verify
/// protocol readiness, read `agentInfo.version`, extract `authMethods`, and negotiate capabilities.
pub(crate) async fn probe_via_initialize(
    resolved: &ResolvedAcpCommand,
    baseline: ProviderCapabilities,
) -> Result<AcpProbeHandshake, CliProbeError> {
    let command = build_spawn_command(resolved, None).map_err(|message| CliProbeError {
        kind: ProviderUnavailableKind::LaunchFailed,
        message,
    })?;
    let (mut child, stdin, stdout, stderr) =
        spawn_piped(command).map_err(|message| CliProbeError {
            kind: ProviderUnavailableKind::LaunchFailed,
            message,
        })?;
    let peer = transport::bridge(stdin, stdout);

    let handshake = timeout(HANDSHAKE, async {
        Client
            .v1()
            .name("Pamu")
            .connect_with(peer, async |cx| {
                cx.send_request(build_initialize_request())
                    .block_task()
                    .await
            })
            .await
    })
    .await;

    if timeout(Duration::from_secs(2), child.wait()).await.is_err() {
        let _ = child.kill_tree().await;
    }

    match handshake {
        Ok(Ok(response)) => {
            let version = response
                .agent_info
                .as_ref()
                .map(|info| info.version.trim().to_string())
                .filter(|v| !v.is_empty())
                .unwrap_or_else(|| "ACP v1".into());
            let capabilities =
                negotiate_initialize_capabilities(baseline, &response.agent_capabilities);
            let auth_methods =
                extract_acp_auth_methods(&response.auth_methods, &resolved.executable);
            Ok(AcpProbeHandshake {
                version,
                capabilities,
                auth_methods,
            })
        }
        Ok(Err(error)) => Err(CliProbeError::other(
            stderr
                .format_error(format!("ACP 握手探测失败：{error}"), &[])
                .await,
        )),
        Err(_) => Err(CliProbeError::other(
            stderr.format_error("ACP 握手探测超时", &[]).await,
        )),
    }
}

/// Executes standard ACP `authenticate(methodId)` over a short-lived protocol connection.
pub(crate) async fn authenticate_via_acp(
    resolved: &ResolvedAcpCommand,
    method_id: &str,
) -> Result<ProviderAuthStatus, ProviderError> {
    let trimmed = method_id.trim();
    if trimmed.is_empty() {
        return Err(ProviderError::UnsupportedAuthMethod(
            "认证方法 ID 不能为空".into(),
        ));
    }
    let command = build_spawn_command(resolved, None).map_err(ProviderError::ConnectionFailed)?;
    let (mut child, stdin, stdout, stderr) =
        spawn_piped(command).map_err(ProviderError::ConnectionFailed)?;
    let peer = transport::bridge(stdin, stdout);
    let target_method = trimmed.to_string();

    let result = timeout(HANDSHAKE, async {
        Client
            .v1()
            .name("Pamu")
            .connect_with(peer, async |cx| {
                let init = cx
                    .send_request(build_initialize_request())
                    .block_task()
                    .await?;
                if init.auth_methods.iter().any(
                    |m| matches!(m, AuthMethod::Terminal(t) if t.id.to_string() == target_method),
                ) {
                    return Err(agent_client_protocol::Error::invalid_params());
                }
                cx.send_request(AuthenticateRequest::new(AuthMethodId::new(
                    target_method.clone(),
                )))
                .block_task()
                .await?;
                Ok::<(), agent_client_protocol::Error>(())
            })
            .await
    })
    .await;

    if timeout(Duration::from_secs(2), child.wait()).await.is_err() {
        let _ = child.kill_tree().await;
    }

    match result {
        Ok(Ok(())) => Ok(ProviderAuthStatus::Authenticated {
            label: Some(trimmed.to_string()),
            account: None,
        }),
        Ok(Err(err)) => Err(ProviderError::AuthFailed(
            stderr
                .format_error(format!("ACP 协议认证失败：{err}"), &[])
                .await,
        )),
        Err(_) => Err(ProviderError::AuthFailed(
            stderr.format_error("ACP 协议认证超时", &[]).await,
        )),
    }
}
