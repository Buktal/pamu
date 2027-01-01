//! `AcpFlavor` extension trait, baseline/negotiated capability derivation, and ACP
//! `initialize` request construction shared across generic and vendor ACP flavors.

use std::{any::Any, path::PathBuf, sync::Arc};

use agent_client_protocol::{
    schema::ProtocolVersion,
    v1::schema::{
        AgentCapabilities, ClientCapabilities, ClientSessionCapabilities, ElicitationCapabilities,
        ElicitationFormCapabilities, ElicitationUrlCapabilities, InitializeRequest,
        TokenUsageCapabilities,
    },
};

use pamu_adapter_support::failure::CliProbeError;
use pamu_provider_api::{
    PermissionMode, ProviderCapabilities, ProviderCatalog, ProviderError, ProviderFuture,
    ProviderKind, ProviderStatus, ResolvedProviderLaunch, SlashCommandInfo,
};

/// Inline image caps advertised when an ACP peer negotiates `promptCapabilities.image = true`.
pub const ACP_MAX_INLINE_IMAGE_BYTES: u64 = 20 * 1024 * 1024;
pub const ACP_MAX_INLINE_TOTAL_BYTES: u64 = 50 * 1024 * 1024;

/// Conservative baseline capabilities for generic ACP local instances prior to `initialize` handshake.
pub const GENERIC_ACP_BASELINE_CAPABILITIES: ProviderCapabilities =
    ProviderKind::Acp.baseline_capabilities();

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
/// environment isolation, catalog refresh, and runtime mode memory while sharing the ACP v1 session engine.
pub trait AcpFlavor: Send + Sync {
    /// Returns the registered provider identifier (e.g. `"acp"` or `"antigravity"`).
    fn id(&self) -> &'static str;

    /// Returns the human-readable provider display name.
    fn name(&self) -> &'static str;

    /// Returns the honest static capability baseline advertised before a live `initialize` handshake.
    fn baseline_capabilities(&self) -> ProviderCapabilities;

    /// Returns the bounded timeout used for ACP `initialize` and session setup handshakes.
    fn handshake_timeout(&self) -> std::time::Duration {
        crate::default_handshake_timeout()
    }

    /// Returns an adapter-owned isolated profile/config directory for native extension discovery, if any.
    fn native_config_dir(&self, _launch: &ResolvedProviderLaunch) -> Option<PathBuf> {
        None
    }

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

    /// Returns whether this flavor persists an instance-level disk catalog cache across workspaces.
    fn persists_instance_catalog_cache(&self) -> bool {
        false
    }

    /// Returns whether this flavor enforces strict MCP tool JSON Schema rules (such as array
    /// `items` and Go RE2 regex patterns) requiring on-demand schema normalization.
    fn requires_strict_mcp_tool_schema(&self) -> bool {
        false
    }

    /// Reconciles live-session observed models or slash commands against any flavor-owned cache
    /// and custom models, returning the canonical catalog to emit to the runtime.
    fn reconcile_observed_catalog(
        &self,
        _launch: &ResolvedProviderLaunch,
        observed: ProviderCatalog,
        _active_model_id: Option<&str>,
    ) -> ProviderCatalog {
        observed
    }

    /// Returns flavor-persisted ACP session mode IDs used as fallback when a reopened session
    /// omits advertised modes.
    fn remembered_session_modes(&self, _launch: &ResolvedProviderLaunch) -> Vec<String> {
        Vec::new()
    }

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

    /// Optional flavor hook reading on-demand quota windows on explicit user refresh (zero polling).
    fn refresh_quota_windows(
        &self,
        _launch: ResolvedProviderLaunch,
    ) -> Option<ProviderFuture<Option<Vec<pamu_provider_api::QuotaWindowSlot>>>> {
        None
    }

    /// Escapes flavor-specific inline trigger tokens strictly inside transferred handoff context
    /// at the wire exit without altering stored transcripts or user prompts.
    fn escape_handoff_context<'a>(&self, handoff: &'a str) -> std::borrow::Cow<'a, str> {
        std::borrow::Cow::Borrowed(handoff)
    }
}

/// Evaluates whether an ACP peer supports external MCP server pass-through during `initialize`.
/// ACP v1 supports stdio MCP by default unless a peer explicitly opts out via `_meta`, while
/// advertising `http` or `sse` transport support always implies external MCP support.
fn extract_acp_external_mcp_caps(
    baseline_external_mcp: bool,
    agent_caps: &AgentCapabilities,
) -> bool {
    if agent_caps.mcp_capabilities.http || agent_caps.mcp_capabilities.sse {
        return true;
    }
    if let Some(mcp_meta) = agent_caps.mcp_capabilities.meta.as_ref()
        && let Some(stdio) = mcp_meta.get("stdio").and_then(serde_json::Value::as_bool)
    {
        return stdio;
    }
    if let Some(meta) = agent_caps.meta.as_ref() {
        let entry = meta
            .get("externalMcp")
            .or_else(|| meta.get("external_mcp"))
            .or_else(|| {
                meta.get("extensions")
                    .and_then(|ext| ext.get("externalMcp").or_else(|| ext.get("external_mcp")))
            });
        match entry {
            Some(serde_json::Value::Bool(enabled)) => return *enabled,
            Some(serde_json::Value::Object(obj)) => {
                if let Some(enabled) = obj.get("enabled").and_then(serde_json::Value::as_bool) {
                    return enabled;
                }
            }
            _ => {}
        }
    }
    baseline_external_mcp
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
    mut baseline: ProviderCapabilities,
    agent_caps: &AgentCapabilities,
) -> ProviderCapabilities {
    let image_inline = agent_caps.prompt_capabilities.image;
    let resume = agent_caps.load_session || agent_caps.session_capabilities.resume.is_some();
    let fork_session = baseline.fork_session || agent_caps.session_capabilities.fork.is_some();
    let list_native_sessions =
        baseline.list_native_sessions || (agent_caps.session_capabilities.list.is_some() && resume);
    let ext_subagents = extract_acp_subagent_caps(agent_caps);
    let external_mcp = extract_acp_external_mcp_caps(baseline.external_mcp, agent_caps);
    baseline.text_streaming = true;
    baseline.interrupt = true;
    baseline.approval = true;
    baseline.resume = resume;
    baseline.image_inline = image_inline;
    baseline.pdf_inline = false;
    baseline.max_inline_attachment_bytes = image_inline.then_some(ACP_MAX_INLINE_IMAGE_BYTES);
    baseline.max_inline_total_bytes = image_inline.then_some(ACP_MAX_INLINE_TOTAL_BYTES);
    baseline.fork_session = fork_session;
    baseline.list_native_sessions = list_native_sessions;
    baseline.subagents = baseline.subagents || ext_subagents;
    baseline.subagent_cancel = false;
    baseline.external_mcp = external_mcp;
    baseline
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

/// Builds the ACP `InitializeRequest` advertising standard client capabilities including
/// form- and URL-based elicitation and `terminal-auth`.
pub fn build_initialize_request() -> InitializeRequest {
    let mut meta = serde_json::Map::new();
    meta.insert("terminal-auth".into(), serde_json::Value::Bool(true));
    let client_caps = ClientCapabilities::default()
        .elicitation(
            ElicitationCapabilities::new()
                .form(ElicitationFormCapabilities::new())
                .url(ElicitationUrlCapabilities::new()),
        )
        .session(ClientSessionCapabilities::new().token_usage(TokenUsageCapabilities::new()))
        .meta(meta);
    InitializeRequest::new(ProtocolVersion::V1).client_capabilities(client_caps)
}
