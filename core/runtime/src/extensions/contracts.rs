//! Cross-layer DTO contracts for project rules, skills, workspace extension trust & overrides,
//! and external MCP server status, conflict governance, and probe diagnostics.

use std::fmt;

use pamu_provider_api::{ExternalMcpServerConfig, ExternalMcpTransportKind};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

/// Kind of workspace-declared extension tracked in `workspace_extension_trusts` and overrides.
#[derive(
    Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord, Deserialize, Serialize, specta::Type,
)]
#[serde(rename_all = "snake_case")]
pub enum WorkspaceExtensionKind {
    McpServer,
    ProjectHook,
    ProjectConfig,
    ProjectExtension,
    Skill,
}

impl WorkspaceExtensionKind {
    /// Returns the canonical `snake_case` SQLite/wire identifier for this extension kind.
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::McpServer => "mcp_server",
            Self::ProjectHook => "project_hook",
            Self::ProjectConfig => "project_config",
            Self::ProjectExtension => "project_extension",
            Self::Skill => "skill",
        }
    }

    /// Parses a persisted SQLite `extension_kind` string back into a typed `WorkspaceExtensionKind`.
    pub fn parse(raw: &str) -> Option<Self> {
        match raw {
            "mcp_server" => Some(Self::McpServer),
            "project_hook" => Some(Self::ProjectHook),
            "project_config" => Some(Self::ProjectConfig),
            "project_extension" => Some(Self::ProjectExtension),
            "skill" => Some(Self::Skill),
            _ => None,
        }
    }
}

/// Effective trust status computed for a discovered workspace extension declaration.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Deserialize, Serialize, specta::Type)]
#[serde(rename_all = "snake_case")]
pub enum WorkspaceExtensionTrustStatus {
    Untrusted,
    Trusted,
    StaleDigest,
    Revoked,
}

/// Persisted trust grant anchored to a parent workspace and SHA-256 declaration digest.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceExtensionTrustRecord {
    pub workspace_id: Uuid,
    pub extension_kind: WorkspaceExtensionKind,
    pub extension_key: String,
    pub declaration_digest: String,
    pub granted_at: i64,
    pub updated_at: i64,
}

/// Persisted workspace-level enable/disable override for an external MCP or extension item.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceExtensionOverride {
    pub workspace_id: Uuid,
    pub extension_kind: WorkspaceExtensionKind,
    pub extension_key: String,
    pub is_enabled: bool,
    pub updated_at: i64,
}

/// Scope origin of a discovered project rule file.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Deserialize, Serialize, specta::Type)]
#[serde(rename_all = "snake_case")]
pub enum ProjectRuleScope {
    UserGlobal,
    RepoRoot,
    Subdirectory,
    LocalUncommitted,
}

/// Effectiveness attribution of a project rule relative to the selected provider instance.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Deserialize, Serialize, specta::Type)]
#[serde(rename_all = "snake_case")]
pub enum ProjectRuleEffectiveness {
    Active,
    OtherProvider,
    Unreadable,
}

/// Read-only metadata and bounded preview for one discovered project rule file.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct ProjectRuleEntry {
    pub id: String,
    pub title: String,
    pub scope: ProjectRuleScope,
    pub effectiveness: ProjectRuleEffectiveness,
    pub recognized_by: Vec<String>,
    pub display_path: String,
    pub relative_path: Option<String>,
    pub workspace_id: Option<Uuid>,
    pub size_bytes: u64,
    pub truncated: bool,
    pub preview: Option<String>,
    pub diagnostic: Option<String>,
}

/// Scope origin of a discovered skill entry.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Deserialize, Serialize, specta::Type)]
#[serde(rename_all = "snake_case")]
pub enum SkillScope {
    UserGlobal,
    Workspace,
    ProviderNative,
}

/// Default `true` helper for `SkillEntry::user_invocable`.
const fn default_user_invocable() -> bool {
    true
}

/// Read-only metadata for one discovered skill (`SKILL.md` or provider-native).
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct SkillEntry {
    pub id: String,
    pub name: String,
    pub description: String,
    pub description_truncated: bool,
    pub scope: SkillScope,
    pub source_label: String,
    pub display_path: Option<String>,
    pub relative_path: Option<String>,
    pub workspace_id: Option<Uuid>,
    pub shadowed_by_workspace: bool,
    pub shadows_user_global: bool,
    #[serde(default)]
    pub disabled_in_workspace: bool,
    #[serde(default = "default_user_invocable")]
    pub user_invocable: bool,
    #[serde(default)]
    pub user_invocation_only: bool,
    pub recognized_by: Vec<String>,
}

/// Origin scanner domain for a workspace extensions discovery diagnostic.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Deserialize, Serialize, specta::Type)]
#[serde(rename_all = "snake_case")]
pub enum ExtensionDiagnosticDomain {
    Rule,
    Skill,
    Mcp,
}

/// Severity classification for a workspace extensions discovery diagnostic.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Deserialize, Serialize, specta::Type)]
#[serde(rename_all = "snake_case")]
pub enum ExtensionDiagnosticSeverity {
    Warning,
    Error,
}

/// Isolated discovery or parsing diagnostic attached to a workspace extensions snapshot.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct ExtensionDiscoveryDiagnostic {
    pub domain: ExtensionDiagnosticDomain,
    pub code: String,
    pub severity: ExtensionDiagnosticSeverity,
    pub path: Option<String>,
    pub message: String,
}

/// Origin category of an external MCP server shown in Settings and Composer popovers.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Deserialize, Serialize, specta::Type)]
#[serde(rename_all = "snake_case")]
pub enum McpServerSource {
    UserPamu,
    WorkspaceDeclaration,
    ProviderNative,
}

/// Structured live lifecycle status of an external MCP server.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Deserialize, Serialize, specta::Type)]
#[serde(rename_all = "snake_case")]
pub enum McpServerStatus {
    Untrusted,
    Disabled,
    Disconnected,
    Connecting,
    Connected,
    Failed,
}

/// Structured machine-readable classification of an external MCP failure.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Deserialize, Serialize, specta::Type)]
#[serde(rename_all = "snake_case")]
pub enum McpFailureKind {
    CommandNotFound,
    MissingCredentials,
    MissingEnvVar,
    InvalidConfig,
    Timeout,
    ProtocolHandshakeFailed,
    ToolsListFailed,
    NetworkUnreachable,
    HttpUnauthorized,
    ProcessExited,
    Revoked,
    InternalError,
}

/// Execution stage at which an external MCP connection or probe failed.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Deserialize, Serialize, specta::Type)]
#[serde(rename_all = "snake_case")]
pub enum McpFailureStage {
    ConfigValidation,
    EnvExpansion,
    ProcessSpawn,
    TransportConnect,
    McpInitialize,
    ToolsList,
    Ping,
    ToolCall,
}

/// Conflict-governance outcome for an external MCP server entry.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Deserialize, Serialize, specta::Type)]
#[serde(rename_all = "snake_case")]
pub enum McpConflictState {
    None,
    DedupedIdentical,
    OverridingNative,
    CoexistsWithNative,
    ShadowedByUser,
    ShadowedByPamu,
}

/// Structured, fully redacted diagnostic detail for a failed external MCP server or probe.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct McpFailureDiagnostic {
    pub kind: McpFailureKind,
    pub failed_stage: McpFailureStage,
    pub error_id: String,
    pub summary: String,
    pub missing_env_vars: Vec<String>,
    pub stderr_tail: Option<String>,
}

/// Summary of one MCP tool returned by `tools/list`.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct McpToolSummary {
    pub name: String,
    pub description: Option<String>,
}

/// One extracted key-value entry (env var or HTTP header) from a provider-native MCP config.
/// Preserves `${env:VAR}` references and blanks detected literal credentials (`redacted = true`).
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct NativeMcpKeyValueEntry {
    pub name: String,
    pub value: Option<String>,
    pub sensitive: bool,
    pub redacted: bool,
}

/// Secret-free extracted configuration preview for one read-only provider-native MCP entry.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct NativeMcpImportPreview {
    pub provider: String,
    pub source_name: String,
    pub source_label: String,
    pub source_path: String,
    pub transport_kind: ExternalMcpTransportKind,
    pub command: Option<String>,
    pub args: Vec<String>,
    pub cwd: Option<String>,
    pub url: Option<String>,
    pub env: Vec<NativeMcpKeyValueEntry>,
    pub headers: Vec<NativeMcpKeyValueEntry>,
    pub redacted_fields: Vec<String>,
    pub overrides_native_on_same_name: bool,
}

/// Conflict resolution strategy when importing a provider-native MCP server into Pamu.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Deserialize, Serialize, specta::Type)]
#[serde(rename_all = "snake_case")]
pub enum NativeMcpImportConflictStrategy {
    #[default]
    FailOnConflict,
    OverwriteExisting,
}

/// Explicit user-provided credential or `${env:VAR}` value supplied during native MCP import.
#[derive(Clone, PartialEq, Eq, Deserialize, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct NativeMcpSecretFill {
    pub name: String,
    pub value: String,
    #[serde(default = "default_import_true")]
    pub sensitive: bool,
}

impl fmt::Debug for NativeMcpSecretFill {
    /// Redacts secret fill values in debug formatting so credentials never reach logs.
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("NativeMcpSecretFill")
            .field("name", &self.name)
            .field("value", &"[REDACTED]")
            .field("sensitive", &self.sensitive)
            .finish()
    }
}

/// Serde default returning `true` for enabled/sensitive import flags.
const fn default_import_true() -> bool {
    true
}

/// Request payload for `shell_import_native_mcp_server` one-click native MCP import.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct ImportNativeMcpServerRequest {
    pub provider: String,
    pub source_name: String,
    #[serde(default)]
    pub target_name: Option<String>,
    #[serde(default = "default_import_true")]
    pub enabled: bool,
    #[serde(default)]
    pub conflict_strategy: NativeMcpImportConflictStrategy,
    #[serde(default)]
    pub env_fills: Vec<NativeMcpSecretFill>,
    #[serde(default)]
    pub header_fills: Vec<NativeMcpSecretFill>,
}

/// Outcome returned by `shell_import_native_mcp_server`.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct ImportNativeMcpServerResult {
    pub server: ExternalMcpServerConfig,
    pub overwritten_existing: bool,
    pub redacted_fields_remaining: Vec<String>,
}

/// Passive, secret-free status snapshot for one external MCP server.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct McpServerState {
    pub id: String,
    pub name: String,
    pub source: McpServerSource,
    pub source_label: String,
    pub source_path: Option<String>,
    pub transport_kind: ExternalMcpTransportKind,
    pub enabled: bool,
    pub status: McpServerStatus,
    pub trust_status: Option<WorkspaceExtensionTrustStatus>,
    pub declaration_digest: Option<String>,
    pub redacted_declaration_json: Option<String>,
    pub conflict_state: McpConflictState,
    pub tool_count: Option<usize>,
    pub tools: Vec<McpToolSummary>,
    pub last_diagnostic: Option<McpFailureDiagnostic>,
    #[serde(default)]
    pub native_import_preview: Option<NativeMcpImportPreview>,
}

/// Result returned by an explicit `agent_probe_external_mcp` request.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct McpProbeResult {
    pub server_id: String,
    pub status: McpServerStatus,
    pub tool_count: usize,
    pub tools: Vec<McpToolSummary>,
    pub latency_ms: u64,
    pub diagnostic: Option<McpFailureDiagnostic>,
}

/// Read-only risk notice emitted when a workspace holds native provider config files that
/// the underlying protocol cannot block programmatically when untrusted.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceNativeConfigNotice {
    pub provider: String,
    pub relative_path: String,
    pub summary: String,
}

/// Unified read-only snapshot of project rules, skills, external MCP servers, and diagnostics
/// for either User Global scope (`workspace_id == None`) or a registered workspace / worktree.
#[derive(Clone, Debug, Default, PartialEq, Eq, Deserialize, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceExtensionsSnapshot {
    pub workspace_id: Option<Uuid>,
    pub execution_root: Option<String>,
    pub is_managed_worktree: bool,
    pub provider_instance_id: Option<String>,
    #[serde(default)]
    pub active_provider: Option<String>,
    pub provider_supports_external_mcp: bool,
    pub rules: Vec<ProjectRuleEntry>,
    pub rules_truncated: bool,
    pub skills: Vec<SkillEntry>,
    pub skills_truncated: bool,
    pub mcp_servers: Vec<McpServerState>,
    pub workspace_mcp_truncated: bool,
    pub native_config_notices: Vec<WorkspaceNativeConfigNotice>,
    pub diagnostics: Vec<ExtensionDiscoveryDiagnostic>,
    pub untrusted_count: usize,
    pub failed_mcp_count: usize,
    pub untrusted_digest: String,
}

/// Request payload for `agent_get_workspace_extensions`.
#[derive(Clone, Debug, Default, PartialEq, Eq, Deserialize, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct GetWorkspaceExtensionsRequest {
    #[serde(default)]
    pub workspace_id: Option<Uuid>,
    #[serde(default)]
    pub worktree_path: Option<String>,
    #[serde(default)]
    pub provider_instance_id: Option<String>,
    #[serde(default)]
    pub force_refresh: bool,
}

/// Single item payload inside `GrantWorkspaceExtensionTrustRequest`.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct TrustWorkspaceExtensionItem {
    pub extension_kind: WorkspaceExtensionKind,
    pub extension_key: String,
    pub declaration_digest: String,
}

/// Request payload for granting single or batch digest-anchored trust on a workspace (or its worktree).
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct GrantWorkspaceExtensionTrustRequest {
    pub workspace_id: Uuid,
    #[serde(default)]
    pub worktree_path: Option<String>,
    pub items: Vec<TrustWorkspaceExtensionItem>,
}

/// Request payload for revoking one extension item or all extensions (`extension_key == None`) in a workspace.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct RevokeWorkspaceExtensionTrustRequest {
    pub workspace_id: Uuid,
    #[serde(default)]
    pub worktree_path: Option<String>,
    #[serde(default)]
    pub extension_kind: Option<WorkspaceExtensionKind>,
    #[serde(default)]
    pub extension_key: Option<String>,
}

/// Request payload for toggling a workspace-level external MCP / extension enable override.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct SetWorkspaceExtensionOverrideRequest {
    pub workspace_id: Uuid,
    #[serde(default)]
    pub worktree_path: Option<String>,
    pub extension_kind: WorkspaceExtensionKind,
    pub extension_key: String,
    pub is_enabled: bool,
}

/// Request payload for explicitly probing an authorized and enabled external MCP server.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct ProbeExternalMcpRequest {
    pub server_id: String,
    #[serde(default)]
    pub workspace_id: Option<Uuid>,
    #[serde(default)]
    pub worktree_path: Option<String>,
}
