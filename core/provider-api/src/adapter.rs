//! Provider adapter trait, typed `ProviderError`, session connection context, separated
//! persisted `ProviderLaunchSpec` and in-memory `ResolvedProviderLaunch`, capabilities,
//! model/slash-command catalog contracts, and structured availability/auth probe status types.

use std::{future::Future, path::PathBuf, pin::Pin};

use serde::{Deserialize, Serialize};
use tokio::sync::mpsc;

use crate::{
    instances::{ProviderConfig, ResolvedRuntimeContext},
    protocol::{ProviderCommand, ProviderEvent},
    session_ops::{
        ExternalSessionLockStatus, ForkNativeSessionRequest, ForkNativeSessionResult,
        NativeSessionHistory, NativeSessionListPage, NativeSessionListRequest,
        NativeSessionOpError,
    },
    turn::PermissionMode,
};

/// Boxed `Send` future returned by async `ProviderAdapter` trait methods.
pub type ProviderFuture<T> = Pin<Box<dyn Future<Output = T> + Send>>;

/// Typed failure returned by [`ProviderAdapter`] operations (`connect`, `normalize_settings`,
/// `list_catalog`, `authenticate`), replacing untyped string errors across the adapter seam.
#[derive(Clone, Debug, PartialEq, Eq, thiserror::Error)]
pub enum ProviderError {
    #[error("This provider does not support a server URL")]
    UnsupportedServerUrl,
    #[error("{0}")]
    InvalidServerUrl(String),
    #[error("{0}")]
    InvalidConfig(String),
    #[error("{0}")]
    ExecutableNotFound(String),
    #[error("{0}")]
    AuthFailed(String),
    #[error("{0}")]
    ConnectionFailed(String),
    #[error("{0}")]
    Protocol(String),
    #[error("{0}")]
    UnsupportedAuthMethod(String),
}

/// Adapter interface describing capabilities, probing availability for a resolved launch,
/// and opening or resuming a native session for a thread.
pub trait ProviderAdapter: Send + Sync {
    /// Returns static identity, capability flags, and server-URL support for this provider.
    fn description(&self) -> ProviderDescription;

    /// Probes executable launchability, authentication status, and optional runtime diagnostics.
    fn probe(&self, launch: ResolvedProviderLaunch) -> ProviderFuture<ProviderStatus>;

    /// Opens or resumes a native provider session for the specified thread context.
    fn connect(
        &self,
        context: SessionContext,
    ) -> ProviderFuture<Result<ProviderSession, ProviderError>>;

    /// Normalizes a persisted launch spec: an empty server URL counts as unset, and providers
    /// without server-URL support reject non-empty values. Adapters override for protocol rules.
    fn normalize_settings(
        &self,
        mut spec: ProviderLaunchSpec,
    ) -> Result<ProviderLaunchSpec, ProviderError> {
        match spec.server_url.as_deref() {
            Some(url) if !url.trim().is_empty() => {
                if !self.description().supports_server_url {
                    return Err(ProviderError::UnsupportedServerUrl);
                }
            }
            _ => spec.server_url = None,
        }
        Ok(spec)
    }

    /// Classifies workspace ownership on a normalized launch spec: local directories are
    /// canonicalized and existence-checked by the runtime, while remote directories only need to be non-empty.
    fn workspace_binding(&self, _spec: &ProviderLaunchSpec) -> WorkspaceBinding {
        WorkspaceBinding::Local
    }

    /// Discovers available models and native slash commands on demand for one workspace and instance.
    fn list_catalog(
        &self,
        _workspace: PathBuf,
        _launch: ResolvedProviderLaunch,
    ) -> ProviderFuture<Result<ProviderCatalog, ProviderError>> {
        Box::pin(async { Ok(ProviderCatalog::default()) })
    }

    /// Reads a lightweight persisted disk catalog cache without spawning external provider processes.
    fn load_cached_catalog(&self, _launch: &ResolvedProviderLaunch) -> Option<ProviderCatalog> {
        None
    }

    /// Returns whether this adapter persists an instance-level disk catalog cache across workspaces.
    fn persists_instance_catalog_cache(&self) -> bool {
        false
    }

    /// Lists external native sessions discoverable for this provider instance under optional workspace filtering.
    fn list_native_sessions(
        &self,
        _request: NativeSessionListRequest,
        _launch: ResolvedProviderLaunch,
    ) -> ProviderFuture<Result<NativeSessionListPage, NativeSessionOpError>> {
        Box::pin(async { Err(NativeSessionOpError::Unsupported) })
    }

    /// Reads bounded read-only historical turns from an external native session for import.
    fn read_native_session_history(
        &self,
        _native_session_id: String,
        _workspace: Option<PathBuf>,
        _launch: ResolvedProviderLaunch,
    ) -> ProviderFuture<Result<NativeSessionHistory, NativeSessionOpError>> {
        Box::pin(async { Err(NativeSessionOpError::Unsupported) })
    }

    /// Forks an existing native session immediately via the provider's native protocol.
    fn fork_native_session(
        &self,
        _request: ForkNativeSessionRequest,
        _launch: ResolvedProviderLaunch,
    ) -> ProviderFuture<Result<ForkNativeSessionResult, NativeSessionOpError>> {
        Box::pin(async { Err(NativeSessionOpError::Unsupported) })
    }

    /// Checks whether an external CLI process currently holds an active lock on `native_session`.
    fn check_native_session_external_lock(
        &self,
        _native_session_id: String,
        _workspace: Option<PathBuf>,
        _launch: ResolvedProviderLaunch,
    ) -> ProviderFuture<Result<ExternalSessionLockStatus, NativeSessionOpError>> {
        Box::pin(async { Ok(ExternalSessionLockStatus::Free) })
    }

    /// Returns a deterministic native session store identity key when two instances of the same
    /// provider share an underlying native session store and can resume directly without handoff.
    fn continuation_identity(&self, _launch: &ResolvedProviderLaunch) -> Option<String> {
        None
    }

    /// Reads on-demand quota windows when explicitly requested by the user (zero background polling).
    fn refresh_quota_windows(
        &self,
        _launch: ResolvedProviderLaunch,
    ) -> ProviderFuture<Option<Vec<crate::usage::QuotaWindowSlot>>> {
        Box::pin(async { None })
    }

    /// Executes an adapter-native authentication method (such as ACP `authenticate(methodId)`).
    fn authenticate(
        &self,
        _method_id: String,
        _launch: ResolvedProviderLaunch,
    ) -> ProviderFuture<Result<ProviderAuthStatus, ProviderError>> {
        Box::pin(async {
            Err(ProviderError::UnsupportedAuthMethod(
                "This provider does not support built-in protocol authentication".into(),
            ))
        })
    }

    /// Returns whether injecting a per-session Pamu external MCP server overrides a provider-native
    /// server entry of the same name instead of coexisting alongside it.
    fn overrides_native_mcp_by_name(&self) -> bool {
        false
    }

    /// Returns whether this provider rejects relaxed MCP tool JSON Schemas (such as arrays missing
    /// `items` or non-RE2 regex patterns) and therefore needs on-demand schema normalization.
    fn requires_strict_mcp_tool_schema(&self) -> bool {
        false
    }

    /// Returns an adapter-owned isolated profile/config directory for native extension discovery, if any.
    fn native_config_dir(&self, _launch: &ResolvedProviderLaunch) -> Option<PathBuf> {
        None
    }

    /// Runs a stateless, zero-tool, non-persisted auxiliary text generation call.
    fn generate_text(
        &self,
        _request: crate::TextGenerationRequest,
        _launch: ResolvedProviderLaunch,
    ) -> ProviderFuture<Result<crate::TextGenerationResult, ProviderError>> {
        Box::pin(async {
            Err(ProviderError::Protocol(
                "This provider does not support stateless text generation".into(),
            ))
        })
    }

    /// Releases any adapter-owned idle background processes or pools during runtime shutdown.
    fn shutdown(&self) -> ProviderFuture<()> {
        Box::pin(async {})
    }
}

/// Ownership semantics of a thread workspace path after settings normalization.
#[derive(Debug, PartialEq, Eq)]
pub enum WorkspaceBinding {
    Local,
    Remote,
}

/// Per-session external MCP payload, explicitly disabled workspace `.mcp.json` server names,
/// native `.mcp.json` server names (so Claude avoids duplicating native `.mcp.json` servers while
/// delivering `.cursor/mcp.json` and `.vscode/mcp.json` servers), and internal subagent
/// anti-recursion flag resolved by the runtime before opening a session.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct SessionMcpPolicy {
    pub disabled_workspace_mcp_names: Vec<String>,
    pub native_mcp_json_names: Vec<String>,
    pub external_mcp_servers: Vec<crate::ResolvedExternalMcpServer>,
    pub external_mcp_fingerprint: String,
    pub is_subagent: bool,
}

/// Context needed to open a session: workspace, hydrated launch parameters, optional native session ID,
/// initial execution settings (permission mode, optional model and reasoning effort), and
/// resolved workspace external MCP session policy.
pub struct SessionContext {
    pub workspace: PathBuf,
    pub launch: ResolvedProviderLaunch,
    pub native_session_id: Option<String>,
    pub permission_mode: PermissionMode,
    pub model_id: Option<String>,
    pub reasoning_effort: Option<String>,
    pub workspace_trust: SessionMcpPolicy,
}

/// An open native session exposing a command sink and an ordered event stream.
pub struct ProviderSession {
    pub commands: mpsc::Sender<ProviderCommand>,
    pub events: mpsc::Receiver<ProviderEvent>,
}

/// Secret-free provider launch specification serialized across IPC and SQLite.
/// Plaintext credentials and ephemeral runtime hydration context never live on this type.
#[derive(Clone, Debug, Default, PartialEq, Eq, Deserialize, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct ProviderLaunchSpec {
    pub provider: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub instance_id: Option<String>,
    pub executable_path: Option<PathBuf>,
    pub server_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider_config: Option<ProviderConfig>,
}

impl ProviderLaunchSpec {
    /// Builds a minimal launch spec targeting `provider` with no path or config overrides.
    pub fn new(provider: impl Into<String>) -> Self {
        Self {
            provider: provider.into(),
            ..Self::default()
        }
    }

    /// Returns the effective canonical instance identifier, falling back to `provider`.
    pub fn effective_instance_id(&self) -> &str {
        self.instance_id
            .as_deref()
            .map(str::trim)
            .filter(|id| !id.is_empty())
            .unwrap_or(&self.provider)
    }

    /// Returns a secret-free copy with all opaque `secret_ref` handles stripped from `provider_config`.
    pub fn sanitized(&self) -> Self {
        Self {
            provider: self.provider.clone(),
            instance_id: self.instance_id.clone(),
            executable_path: self.executable_path.clone(),
            server_url: self.server_url.clone(),
            provider_config: self
                .provider_config
                .as_ref()
                .map(ProviderConfig::without_secret_refs),
        }
    }

    /// Pairs this spec with hydrated server-side `runtime` context into an in-memory launch.
    pub fn with_runtime(self, runtime: ResolvedRuntimeContext) -> ResolvedProviderLaunch {
        ResolvedProviderLaunch {
            spec: self,
            runtime,
        }
    }

    /// Promotes this spec into an in-memory launch with an empty default `ResolvedRuntimeContext`.
    pub fn into_launch(self) -> ResolvedProviderLaunch {
        self.with_runtime(ResolvedRuntimeContext::default())
    }
}

/// In-memory provider launch pairing a secret-free [`ProviderLaunchSpec`] with server-side
/// hydrated [`ResolvedRuntimeContext`]. Never serialized to JSON, SQLite, or IPC; `Debug`
/// redacts all credential values via `ResolvedRuntimeContext`.
#[derive(Clone, Debug, Default)]
pub struct ResolvedProviderLaunch {
    pub spec: ProviderLaunchSpec,
    pub runtime: ResolvedRuntimeContext,
}

impl ResolvedProviderLaunch {
    /// Builds an in-memory launch targeting `provider` with empty runtime context.
    pub fn new(provider: impl Into<String>) -> Self {
        ProviderLaunchSpec::new(provider).into_launch()
    }

    /// Wraps a `ProviderLaunchSpec` with empty runtime context.
    pub fn from_spec(spec: ProviderLaunchSpec) -> Self {
        spec.into_launch()
    }

    /// Pairs `spec` with hydrated `runtime` context.
    pub fn with_runtime(spec: ProviderLaunchSpec, runtime: ResolvedRuntimeContext) -> Self {
        Self { spec, runtime }
    }

    /// Returns the effective canonical instance identifier, falling back to `spec.provider`.
    pub fn effective_instance_id(&self) -> &str {
        self.spec.effective_instance_id()
    }
}

// Static or session-negotiated capability flags advertised by a provider adapter.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Deserialize, Serialize, specta::Type)]
#[non_exhaustive]
#[serde(rename_all = "camelCase")]
pub struct ProviderCapabilities {
    pub text_streaming: bool,
    #[serde(default)]
    pub tool_progress: bool,
    pub interrupt: bool,
    #[serde(default)]
    pub steer: bool,
    pub approval: bool,
    pub question: bool,
    pub resume: bool,
    pub image_inline: bool,
    pub pdf_inline: bool,
    pub max_inline_attachment_bytes: Option<u64>,
    pub max_inline_total_bytes: Option<u64>,
    pub model_catalog: bool,
    pub slash_commands: bool,
    pub hot_switch_model: bool,
    pub hot_switch_permission: bool,
    #[serde(default)]
    pub compact: bool,
    #[serde(default)]
    pub compact_custom_instructions: bool,
    #[serde(default)]
    pub fork_session: bool,
    #[serde(default)]
    pub fork_at_turn: bool,
    #[serde(default)]
    pub list_native_sessions: bool,
    #[serde(default)]
    pub subagents: bool,
    #[serde(default)]
    pub subagent_cancel: bool,
    #[serde(default)]
    pub context_usage: bool,
    #[serde(default)]
    pub external_mcp: bool,
    #[serde(default)]
    pub dynamic_capabilities: bool,
}

/// One model advertised by a provider catalog, including optional vision, tool-calling,
/// and reasoning effort metadata.
#[derive(Clone, Debug, Default, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct ModelInfo {
    pub id: String,
    pub display_name: String,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub supports_vision: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub supports_tools: Option<bool>,
    #[serde(default)]
    pub effort_levels: Vec<String>,
    #[serde(default)]
    pub default_effort: Option<String>,
    #[serde(default)]
    pub context_window: Option<u64>,
}

/// Origin of a slash command entry surfaced in the composer `/` completion popover.
#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "snake_case")]
pub enum SlashCommandSource {
    #[default]
    Native,
    Local,
}

/// One slash command advertised by a provider or provided locally by the desktop UI.
#[derive(Clone, Debug, Default, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct SlashCommandInfo {
    pub name: String,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub argument_hint: Option<String>,
    #[serde(default)]
    pub source: SlashCommandSource,
}

/// Raw models and native slash commands returned by a provider adapter catalog probe.
#[derive(Clone, Debug, Default, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct ProviderCatalog {
    #[serde(default)]
    pub models: Vec<ModelInfo>,
    #[serde(default)]
    pub slash_commands: Vec<SlashCommandInfo>,
}

/// Cached per-(provider instance, workspace) catalog snapshot returned to the desktop UI.
#[derive(Clone, Debug, Default, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct ProviderCatalogSnapshot {
    pub models: Vec<ModelInfo>,
    pub slash_commands: Vec<SlashCommandInfo>,
    pub fetched_at: Option<i64>,
    pub stale: bool,
    pub error: Option<String>,
}

// Static descriptor identifying a registered provider adapter and its baseline capabilities.
#[derive(Clone, Copy, Debug, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct ProviderDescription {
    pub id: &'static str,
    pub name: &'static str,
    pub capabilities: ProviderCapabilities,
    pub supports_server_url: bool,
}

/// Account authentication status reported independently of CLI launchability.
/// Keeps unknown or unsupported probes distinct from confirmed unauthenticated states.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize, specta::Type)]
#[serde(
    tag = "status",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum ProviderAuthStatus {
    Authenticated {
        label: Option<String>,
        account: Option<String>,
    },
    Unauthenticated {
        detail: Option<String>,
    },
    NotRequired {
        label: Option<String>,
    },
    Unknown {
        detail: Option<String>,
    },
}

/// Severity classification for one structured provider readiness diagnostic item.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize, specta::Type)]
#[serde(rename_all = "lowercase")]
pub enum ProviderDiagnosticSeverity {
    Info,
    Warning,
    Error,
}

/// Strongly typed machine code identifying a structured provider readiness diagnostic item.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Deserialize, Serialize, specta::Type)]
#[serde(rename_all = "snake_case")]
pub enum ProviderDiagnosticCode {
    ClaudeNodeReady,
    ClaudeNodeMissing,
    ClaudeNodeTooOld,
    ClaudeNodeError,
    ClaudeBridgeReady,
    ClaudeBridgeMissing,
    ClaudeBridgeUnreadable,
    ClaudeCliReady,
    ClaudeCliMissing,
    ClaudeCliError,
    #[serde(rename = "opencode_v1_unsupported")]
    OpenCodeV1Unsupported,
    PiInvalidLaunchArgs,
    CodexShadowHome,
    CodexShadowLink,
}

/// Structured readiness diagnostic emitted by provider probes (e.g. Claude Node/Bridge/CLI checks,
/// OpenCode 1.x upgrade guidance, Pi launchArgs validation, or Codex shadow-home warnings).
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct ProviderDiagnosticItem {
    pub code: ProviderDiagnosticCode,
    pub severity: ProviderDiagnosticSeverity,
    pub summary: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

/// Structured classification of an `Unavailable` provider probe outcome, produced where the
/// failure message is formatted so the frontend branches on machine data instead of matching display text.
#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub enum ProviderUnavailableKind {
    /// A custom executable path was configured but no runnable CLI exists at it.
    ExecutableNotFound,
    /// No executable was configured and the CLI name was not found on `PATH`.
    NotOnPath,
    /// An executable resolved but failed to launch or answer its version probe.
    LaunchFailed,
    /// Any other unavailability (protocol handshake, prerequisite tooling, or timeout).
    Other,
}

/// Standard authentication mechanism category advertised by an ACP agent during handshake.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Deserialize, Serialize, specta::Type)]
#[serde(rename_all = "snake_case")]
pub enum AcpAuthMethodKind {
    Agent,
    Terminal,
    EnvVar,
}

/// Structured description of one authentication method reported by an ACP agent.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct AcpAuthMethodInfo {
    pub id: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    pub kind: AcpAuthMethodKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub env_var_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub command_hint: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub terminal_command: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub terminal_args: Option<Vec<String>>,
}

/// Probe result separating CLI executable availability from account login status.
/// Only `Available` carries version, resolved path, independent auth state, optional auth methods,
/// and optional negotiated capabilities.
#[derive(Clone, Debug, Serialize, specta::Type)]
#[serde(
    tag = "status",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum ProviderStatus {
    Available {
        version: String,
        executable_path: Option<PathBuf>,
        auth: ProviderAuthStatus,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        diagnostics: Option<Vec<ProviderDiagnosticItem>>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        capabilities: Option<ProviderCapabilities>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        auth_methods: Option<Vec<AcpAuthMethodInfo>>,
    },
    Unavailable {
        kind: ProviderUnavailableKind,
        reason: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        diagnostics: Option<Vec<ProviderDiagnosticItem>>,
    },
}

impl ProviderStatus {
    /// Builds a basic `Available` status without extra diagnostics or capability overrides.
    pub fn available(
        version: impl Into<String>,
        executable_path: Option<PathBuf>,
        auth: ProviderAuthStatus,
    ) -> Self {
        Self::Available {
            version: version.into(),
            executable_path,
            auth,
            diagnostics: None,
            capabilities: None,
            auth_methods: None,
        }
    }

    /// Builds a basic `Unavailable` status without structured diagnostic items, classifying as `Other`.
    pub fn unavailable(reason: impl Into<String>) -> Self {
        Self::unavailable_kind(ProviderUnavailableKind::Other, reason)
    }

    /// Builds an `Unavailable` status with an explicit structured unavailability classification.
    pub fn unavailable_kind(kind: ProviderUnavailableKind, reason: impl Into<String>) -> Self {
        Self::Unavailable {
            kind,
            reason: reason.into(),
            diagnostics: None,
        }
    }
}
