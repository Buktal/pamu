//! Cross-layer DTO contracts for project rules, skills, workspace extension trust & overrides,
//! and external MCP server status, conflict governance, and probe diagnostics.

use std::fmt;

pub use pamu_provider_api::McpOAuthStatus;
use pamu_provider_api::{ExternalMcpServerConfig, ExternalMcpTransportKind};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

/// Kind of workspace-declared extension tracked in `workspace_extension_overrides`.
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
    DiscoveredOnly,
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

/// Target scope for canonical `.agents/skills` import, cross-CLI sync, and uninstall mutations.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Deserialize, Serialize, specta::Type)]
#[serde(rename_all = "snake_case")]
pub enum SkillManageScope {
    UserGlobal,
    Workspace,
}

/// Outcome status of a managed skill import, sync, or uninstall operation.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Deserialize, Serialize, specta::Type)]
#[serde(rename_all = "snake_case")]
pub enum SkillMutationStatus {
    Applied,
    Conflict,
}

/// Reason why a canonical skill directory or CLI sync target refused silent overwrite or removal.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Deserialize, Serialize, specta::Type)]
#[serde(rename_all = "snake_case")]
pub enum SkillConflictReason {
    UnmanagedExisting,
    LocallyModified,
}

/// Structured ownership or local-edit conflict entry surfaced for explicit user confirmation.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct SkillConflictEntry {
    pub provider_id: Option<String>,
    pub display_path: String,
    pub reason: SkillConflictReason,
}

/// Platform transport used to expose a canonical `.agents/skills/<slug>` entry to a CLI provider.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Deserialize, Serialize, specta::Type)]
#[serde(rename_all = "snake_case")]
pub enum SkillSyncMethod {
    Native,
    Symlink,
    Junction,
    Copy,
}

/// Per-CLI sync outcome reported after importing or syncing a canonical `.agents/skills` entry.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct SkillSyncTargetOutcome {
    pub provider_id: String,
    pub method: SkillSyncMethod,
    pub display_path: Option<String>,
}

/// Request payload for `agent_import_local_skill`.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct ImportLocalSkillRequest {
    pub source_path: String,
    pub scope: SkillManageScope,
    #[serde(default)]
    pub workspace_id: Option<Uuid>,
    #[serde(default)]
    pub worktree_path: Option<String>,
    #[serde(default)]
    pub overwrite_conflicts: bool,
}

/// Result returned by `agent_import_local_skill` and `agent_sync_skill`.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct ImportLocalSkillResult {
    pub status: SkillMutationStatus,
    pub skill_slug: String,
    pub skill_name: String,
    pub scope: SkillManageScope,
    pub canonical_path: String,
    pub synced_targets: Vec<SkillSyncTargetOutcome>,
    pub conflicts: Vec<SkillConflictEntry>,
}

/// Request payload for `agent_sync_skill`.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct SyncSkillRequest {
    pub scope: SkillManageScope,
    #[serde(default)]
    pub workspace_id: Option<Uuid>,
    #[serde(default)]
    pub worktree_path: Option<String>,
    pub skill_slug: String,
    #[serde(default)]
    pub overwrite_conflicts: bool,
}

/// Request payload for `agent_uninstall_skill`.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct UninstallSkillRequest {
    pub scope: SkillManageScope,
    #[serde(default)]
    pub workspace_id: Option<Uuid>,
    #[serde(default)]
    pub worktree_path: Option<String>,
    pub skill_slug: String,
    #[serde(default)]
    pub force: bool,
}

/// Result returned by `agent_uninstall_skill`.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct UninstallSkillResult {
    pub status: SkillMutationStatus,
    pub skill_slug: String,
    pub scope: SkillManageScope,
    pub trashed_path: Option<String>,
    pub removed_targets: Vec<String>,
    pub skipped_targets: Vec<String>,
    pub conflicts: Vec<SkillConflictEntry>,
}

/// Request payload for `agent_search_remote_skills`.
#[derive(Clone, Debug, Default, PartialEq, Eq, Deserialize, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct SearchRemoteSkillsRequest {
    pub query: String,
    #[serde(default)]
    pub limit: Option<u32>,
}

/// One validated skill entry returned from the public skills directory (`skills.sh`).
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct RemoteSkillCatalogItem {
    pub id: String,
    pub skill_id: String,
    pub name: String,
    pub description: Option<String>,
    pub source: String,
    pub subpath: Option<String>,
    pub installs: Option<u64>,
    pub url: Option<String>,
}

/// Bounded response returned by `agent_search_remote_skills`.
#[derive(Clone, Debug, Default, PartialEq, Eq, Deserialize, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct SearchRemoteSkillsResult {
    pub query: String,
    pub items: Vec<RemoteSkillCatalogItem>,
    pub truncated: bool,
}

/// Request payload for `agent_install_remote_skill`.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct InstallRemoteSkillRequest {
    pub source: String,
    #[serde(default)]
    pub git_ref: Option<String>,
    #[serde(default)]
    pub subpath: Option<String>,
    #[serde(default)]
    pub skill_id: Option<String>,
    pub scope: SkillManageScope,
    #[serde(default)]
    pub workspace_id: Option<Uuid>,
    #[serde(default)]
    pub worktree_path: Option<String>,
    #[serde(default)]
    pub overwrite_conflicts: bool,
}

/// Metadata for one discovered skill (`SKILL.md` or provider-native).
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
    #[serde(default)]
    pub canonical_slug: Option<String>,
    #[serde(default)]
    pub managed_by_pamu: bool,
    #[serde(default)]
    pub sync_conflicts: Vec<SkillConflictEntry>,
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
    #[serde(default)]
    pub dropped_cwd: bool,
    #[serde(default = "default_import_true")]
    pub native_enabled: bool,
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
    #[serde(default)]
    pub provider_instance_id: Option<String>,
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
    pub conflict_state: McpConflictState,
    pub tool_count: Option<usize>,
    pub tools: Vec<McpToolSummary>,
    pub last_diagnostic: Option<McpFailureDiagnostic>,
    #[serde(default)]
    pub oauth_status: Option<McpOAuthStatus>,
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
    pub diagnostics: Vec<ExtensionDiscoveryDiagnostic>,
    pub failed_mcp_count: usize,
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
