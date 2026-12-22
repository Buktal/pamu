//! Provider adapter trait, session connection context, provider settings, capabilities,
//! model/slash-command catalog contracts, and structured availability/auth probe status types.

use std::{fmt, future::Future, path::PathBuf, pin::Pin};

use serde::{Deserialize, Serialize};
use tokio::sync::mpsc;
use ts_rs::TS;

use crate::{
    CONTRACTS_FILE,
    instances::{ProviderDriverConfig, ResolvedRuntimeContext},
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

/// Adapter interface describing capabilities, probing availability for instance settings,
/// and opening or resuming a native session for a thread.
pub trait ProviderAdapter: Send + Sync {
    /// Returns static identity, capability flags, and server-URL support for this provider.
    fn description(&self) -> ProviderDescription;

    /// Probes executable launchability, authentication status, and optional runtime diagnostics.
    fn probe(&self, settings: ProviderSettings) -> ProviderFuture<ProviderStatus>;

    /// Opens or resumes a native provider session for the specified thread context.
    fn connect(&self, context: SessionContext) -> ProviderFuture<Result<ProviderSession, String>>;

    /// Normalizes instance settings: an empty server URL counts as unset, and providers without
    /// server-URL support reject non-empty values. Adapters override for protocol-specific rules.
    fn normalize_settings(
        &self,
        mut settings: ProviderSettings,
    ) -> Result<ProviderSettings, String> {
        match settings.server_url.as_deref() {
            Some(url) if !url.trim().is_empty() => {
                if !self.description().supports_server_url {
                    return Err("此 Provider 不支持服务地址".into());
                }
            }
            _ => settings.server_url = None,
        }
        Ok(settings)
    }

    /// Classifies workspace ownership on normalized settings: local directories are canonicalized
    /// and existence-checked by the runtime, while remote directories only need to be non-empty.
    fn workspace_binding(&self, _settings: &ProviderSettings) -> WorkspaceBinding {
        WorkspaceBinding::Local
    }

    /// Discovers available models and native slash commands on demand for one workspace and instance.
    fn list_catalog(
        &self,
        _workspace: PathBuf,
        _settings: ProviderSettings,
    ) -> ProviderFuture<Result<ProviderCatalog, String>> {
        Box::pin(async { Ok(ProviderCatalog::default()) })
    }

    /// Reads a lightweight persisted disk catalog cache without spawning external provider processes.
    fn load_cached_catalog(&self, _settings: &ProviderSettings) -> Option<ProviderCatalog> {
        None
    }

    /// Lists external native sessions discoverable for this provider instance under optional workspace filtering.
    fn list_native_sessions(
        &self,
        _request: NativeSessionListRequest,
        _settings: ProviderSettings,
    ) -> ProviderFuture<Result<NativeSessionListPage, NativeSessionOpError>> {
        Box::pin(async { Err(NativeSessionOpError::Unsupported) })
    }

    /// Reads bounded read-only historical turns from an external native session for import.
    fn read_native_session_history(
        &self,
        _native_session: String,
        _workspace: Option<PathBuf>,
        _settings: ProviderSettings,
    ) -> ProviderFuture<Result<NativeSessionHistory, NativeSessionOpError>> {
        Box::pin(async { Err(NativeSessionOpError::Unsupported) })
    }

    /// Forks an existing native session immediately via the provider's native protocol.
    fn fork_native_session(
        &self,
        _request: ForkNativeSessionRequest,
        _settings: ProviderSettings,
    ) -> ProviderFuture<Result<ForkNativeSessionResult, NativeSessionOpError>> {
        Box::pin(async { Err(NativeSessionOpError::Unsupported) })
    }

    /// Checks whether an external CLI process currently holds an active lock on `native_session`.
    fn check_native_session_external_lock(
        &self,
        _native_session: String,
        _workspace: Option<PathBuf>,
        _settings: ProviderSettings,
    ) -> ProviderFuture<Result<ExternalSessionLockStatus, NativeSessionOpError>> {
        Box::pin(async { Ok(ExternalSessionLockStatus::Free) })
    }

    /// Returns a deterministic native session store identity key when two instances of the same
    /// provider share an underlying native session store and can resume directly without handoff.
    fn continuation_identity(&self, _settings: &ProviderSettings) -> Option<String> {
        None
    }

    /// Reads on-demand quota windows when explicitly requested by the user (zero background polling).
    fn refresh_quota_windows(
        &self,
        _settings: ProviderSettings,
    ) -> ProviderFuture<Option<Vec<crate::usage::QuotaWindowSlot>>> {
        Box::pin(async { None })
    }

    /// Executes an adapter-native authentication method (such as ACP `authenticate(methodId)`).
    fn authenticate(
        &self,
        _method_id: String,
        _settings: ProviderSettings,
    ) -> ProviderFuture<Result<ProviderAuthStatus, String>> {
        Box::pin(async { Err("此 Provider 不支持协议内建认证".into()) })
    }
}

/// Ownership semantics of a thread workspace path after settings normalization.
#[derive(Debug, PartialEq, Eq)]
pub enum WorkspaceBinding {
    Local,
    Remote,
}

/// Workspace untrusted-repo guard policy and authorized external MCP servers resolved by the
/// runtime before opening a provider session. Defaults to untrusted (`workspace_extensions_trusted
/// = false`) with no external MCP servers so unknown states fail closed.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct WorkspaceSessionTrustPolicy {
    pub workspace_extensions_trusted: bool,
    pub disabled_workspace_mcp_names: Vec<String>,
    pub external_mcp_servers: Vec<crate::ResolvedExternalMcpServer>,
    pub external_mcp_fingerprint: String,
}

/// Context needed to open a session: workspace, instance settings, optional native session ID,
/// initial execution settings (permission mode, optional model and reasoning effort), and
/// resolved workspace trust guard policy.
pub struct SessionContext {
    pub workspace: PathBuf,
    pub settings: ProviderSettings,
    pub native_session: Option<String>,
    pub permission_mode: PermissionMode,
    pub model_id: Option<String>,
    pub reasoning_effort: Option<String>,
    pub workspace_trust: WorkspaceSessionTrustPolicy,
}

/// An open native session exposing a command sink and an ordered event stream.
pub struct ProviderSession {
    pub commands: mpsc::Sender<ProviderCommand>,
    pub events: mpsc::Receiver<ProviderEvent>,
}

/// Secret-free provider connection settings serialized across IPC and SQLite, paired with an
/// ephemeral `runtime` context hydrated server-side immediately before invoking an adapter.
#[derive(Clone, Default, Deserialize, Serialize, TS, specta::Type)]
#[specta(skip_attr = "ts")]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct ProviderSettings {
    pub provider: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub instance_id: Option<String>,
    #[ts(type = "string | null")]
    pub executable_path: Option<PathBuf>,
    pub server_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub driver_config: Option<ProviderDriverConfig>,
    /// Server-side hydrated secrets, environment variables, and `data_dir`.
    /// Never serialized to JSON, SQLite, or IPC, and redacted in `Debug`.
    #[serde(skip)]
    #[ts(skip)]
    pub runtime: ResolvedRuntimeContext,
}

impl ProviderSettings {
    /// Builds minimal provider settings targeting `provider` with no path or runtime overrides.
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

    /// Returns a secret-free copy with `runtime` cleared for persistence or IPC responses.
    pub fn sanitized(&self) -> Self {
        Self {
            provider: self.provider.clone(),
            instance_id: self.instance_id.clone(),
            executable_path: self.executable_path.clone(),
            server_url: self.server_url.clone(),
            driver_config: self
                .driver_config
                .as_ref()
                .map(ProviderDriverConfig::without_secret_refs),
            runtime: ResolvedRuntimeContext::default(),
        }
    }
}

impl fmt::Debug for ProviderSettings {
    /// Formats settings using the redacted `Debug` implementation of `runtime`.
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ProviderSettings")
            .field("provider", &self.provider)
            .field("instance_id", &self.instance_id)
            .field("executable_path", &self.executable_path)
            .field("server_url", &self.server_url)
            .field("driver_config", &self.driver_config)
            .field("runtime", &self.runtime)
            .finish()
    }
}

// Static or session-negotiated capability flags advertised by a provider adapter.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Deserialize, Serialize, TS, specta::Type)]
#[non_exhaustive]
#[specta(skip_attr = "ts")]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct ProviderCapabilities {
    pub text_streaming: bool,
    #[serde(default)]
    pub tool_progress: bool,
    pub interrupt: bool,
    pub approval: bool,
    pub question: bool,
    pub resume: bool,
    pub image_inline: bool,
    pub pdf_inline: bool,
    #[ts(type = "number | null")]
    pub max_inline_attachment_bytes: Option<u64>,
    #[ts(type = "number | null")]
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
    pub dynamic_capabilities: bool,
}

impl ProviderCapabilities {
    /// Applies explicit field overrides onto a baseline capability set for dynamic protocol negotiation or fixtures.
    pub fn with_overrides(mut self, apply: impl FnOnce(&mut Self)) -> Self {
        apply(&mut self);
        self
    }
}

/// One model advertised by a provider catalog, including optional vision capability and reasoning effort levels.
#[derive(Clone, Debug, Default, Deserialize, PartialEq, Eq, Serialize, TS, specta::Type)]
#[specta(skip_attr = "ts")]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct ModelInfo {
    pub id: String,
    pub display_name: String,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub supports_vision: bool,
    #[serde(default)]
    pub effort_levels: Vec<String>,
    #[serde(default)]
    pub default_effort: Option<String>,
    #[serde(default)]
    #[ts(type = "number | null")]
    pub context_window: Option<u64>,
}

/// Origin of a slash command entry surfaced in the composer `/` completion popover.
#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Eq, Serialize, TS, specta::Type)]
#[serde(rename_all = "snake_case")]
#[ts(export_to = CONTRACTS_FILE)]
pub enum SlashCommandSource {
    #[default]
    Native,
    Local,
}

/// One slash command advertised by a provider or provided locally by the desktop UI.
#[derive(Clone, Debug, Default, Deserialize, PartialEq, Eq, Serialize, TS, specta::Type)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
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
#[derive(Clone, Debug, Default, Deserialize, PartialEq, Eq, Serialize, TS, specta::Type)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct ProviderCatalog {
    #[serde(default)]
    pub models: Vec<ModelInfo>,
    #[serde(default)]
    pub slash_commands: Vec<SlashCommandInfo>,
}

/// Cached per-(provider instance, workspace) catalog snapshot returned to the desktop UI.
#[derive(Clone, Debug, Default, Deserialize, PartialEq, Eq, Serialize, TS, specta::Type)]
#[specta(skip_attr = "ts")]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct ProviderCatalogSnapshot {
    pub models: Vec<ModelInfo>,
    pub slash_commands: Vec<SlashCommandInfo>,
    #[ts(type = "number | null")]
    pub fetched_at: Option<i64>,
    pub stale: bool,
    pub error: Option<String>,
}

// Static descriptor identifying a registered provider adapter and its baseline capabilities.
#[derive(Clone, Copy, Debug, Serialize, TS, specta::Type)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct ProviderDescription {
    pub id: &'static str,
    pub name: &'static str,
    pub capabilities: ProviderCapabilities,
    pub supports_server_url: bool,
}

/// Account authentication status reported independently of CLI launchability.
/// Keeps unknown or unsupported probes distinct from confirmed unauthenticated states.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS, specta::Type)]
#[serde(
    tag = "status",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
#[ts(export_to = CONTRACTS_FILE)]
pub enum ProviderAuthStatus {
    Authenticated {
        label: Option<String>,
        account: Option<String>,
    },
    Unauthenticated {
        detail: Option<String>,
    },
    Unknown {
        detail: Option<String>,
    },
}

/// Severity classification for one structured provider readiness diagnostic item.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize, TS, specta::Type)]
#[serde(rename_all = "lowercase")]
#[ts(export_to = CONTRACTS_FILE)]
pub enum ProviderDiagnosticSeverity {
    Info,
    Warning,
    Error,
}

/// Structured readiness diagnostic emitted by provider probes (e.g. Claude Node/Bridge/CLI checks,
/// OpenCode 1.x upgrade guidance, Pi launchArgs validation, or Antigravity profile warnings).
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize, TS, specta::Type)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct ProviderDiagnosticItem {
    pub code: String,
    pub severity: ProviderDiagnosticSeverity,
    pub summary: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

/// Structured classification of an `Unavailable` provider probe outcome, produced where the
/// failure message is formatted so the frontend branches on machine data instead of matching display text.
#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize, TS, specta::Type)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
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
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Deserialize, Serialize, TS, specta::Type)]
#[serde(rename_all = "snake_case")]
#[ts(export_to = CONTRACTS_FILE)]
pub enum AcpAuthMethodKind {
    Agent,
    Terminal,
    EnvVar,
}

/// Structured description of one authentication method reported by an ACP agent.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize, TS, specta::Type)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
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
#[derive(Clone, Debug, Serialize, TS, specta::Type)]
#[specta(skip_attr = "ts")]
#[serde(
    tag = "status",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
#[ts(export_to = CONTRACTS_FILE)]
pub enum ProviderStatus {
    Available {
        version: String,
        #[ts(type = "string | null")]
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
