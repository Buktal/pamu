//! Workspace extensions domain facade covering project rules, skills, workspace extension trust
//! & overrides, external MCP status/probe contracts, declaration digests, and resolver-backed scrubbing.

mod contracts;
mod coordinator;
mod digest;
pub mod mcp_probe;
mod project_trust;
pub mod rules;
mod session_mcp;
pub mod skills;
pub mod workspace_mcp;

#[cfg(test)]
mod tests;

pub use contracts::{
    ExtensionDiagnosticDomain, ExtensionDiagnosticSeverity, ExtensionDiscoveryDiagnostic,
    GetWorkspaceExtensionsRequest, GrantWorkspaceExtensionTrustRequest,
    ImportNativeMcpServerRequest, ImportNativeMcpServerResult, McpConflictState,
    McpFailureDiagnostic, McpFailureKind, McpFailureStage, McpProbeResult, McpServerSource,
    McpServerState, McpServerStatus, McpToolSummary, NativeMcpImportConflictStrategy,
    NativeMcpImportPreview, NativeMcpKeyValueEntry, NativeMcpSecretFill, ProbeExternalMcpRequest,
    ProjectRuleEffectiveness, ProjectRuleEntry, ProjectRuleScope,
    RevokeWorkspaceExtensionTrustRequest, SetWorkspaceExtensionOverrideRequest, SkillEntry,
    SkillScope, TrustWorkspaceExtensionItem, WorkspaceExtensionKind, WorkspaceExtensionOverride,
    WorkspaceExtensionTrustRecord, WorkspaceExtensionTrustStatus, WorkspaceExtensionsSnapshot,
    WorkspaceNativeConfigNotice,
};
pub use coordinator::DisabledUserSkillsProvider;
pub use coordinator::MAX_EXTENSIONS_DISCOVERY_CACHE_ENTRIES;
pub(crate) use coordinator::{
    ExtensionProviderPolicy, ExtensionsCoordinator, NoopDisabledUserSkillsProvider,
    apply_disabled_workspace_skills,
};
pub use digest::{
    compute_declaration_digest, is_valid_declaration_digest, scrub_text_with_external_mcp_resolver,
};
pub use mcp_probe::{
    DiagnosticExternalMcpSnapshot, ExternalMcpProber,
    native_discovery::{
        ProviderNativeMcpEntry, discover_provider_native_mcps, fingerprint_user_mcp_config,
        fingerprint_workspace_mcp, reconcile_conflict_states,
    },
    native_import::{
        build_native_import_preview, build_native_mcp_import_input, is_safe_env_reference_value,
        resolve_native_mcp_import_input,
    },
    probe::is_same_origin,
    stderr_ring::StderrRingBuffer,
};
pub use project_trust::{compute_workspace_project_config_digest, discover_native_config_notices};
pub use rules::{DiscoveredProjectRules, USER_GLOBAL_RULE_RELATIVE_PATHS, discover_project_rules};
pub(crate) use session_mcp::PreparedSessionMcps;
pub use skills::{
    DiscoveredSkills, USER_GLOBAL_SKILL_ROOT_RELATIVE_PATHS, append_provider_native_skills_bounded,
    discover_skills, resolve_verified_skill_path,
};
pub use workspace_mcp::{
    DiscoveredWorkspaceMcp, WorkspaceMcpDeclaration, compute_untrusted_digest,
    discover_workspace_mcp_declarations, evaluate_declaration_trust_status,
    evaluate_workspace_session_trust_policy, project_user_mcp_state, project_workspace_mcp_states,
};
