//! Workspace extensions domain facade covering project rules, skills, workspace extension
//! overrides, external MCP status/probe contracts, declaration digests, and resolver-backed scrubbing.

mod config_roots;
mod contracts;
mod coordinator;
mod diagnostics;
pub mod mcp_probe;
pub mod rules;
mod scrub;
mod session_mcp;
pub mod skills;
pub mod workspace_mcp;

#[cfg(test)]
mod tests;

pub use config_roots::ProviderConfigRoots;
pub use contracts::{
    ExtensionDiagnosticDomain, ExtensionDiagnosticSeverity, ExtensionDiscoveryDiagnostic,
    GetWorkspaceExtensionsRequest, ImportLocalSkillRequest, ImportLocalSkillResult,
    ImportNativeMcpServerRequest, ImportNativeMcpServerResult, InstallRemoteSkillRequest,
    McpConflictState, McpFailureDiagnostic, McpFailureKind, McpFailureStage, McpOAuthStatus,
    McpProbeResult, McpServerSource, McpServerState, McpServerStatus, McpToolSummary,
    NativeMcpImportConflictStrategy, NativeMcpImportPreview, NativeMcpKeyValueEntry,
    NativeMcpSecretFill, ProbeExternalMcpRequest, ProjectRuleEffectiveness, ProjectRuleEntry,
    ProjectRuleScope, RemoteSkillCatalogItem, SearchRemoteSkillsRequest, SearchRemoteSkillsResult,
    SetWorkspaceExtensionOverrideRequest, SkillConflictEntry, SkillConflictReason, SkillEntry,
    SkillManageScope, SkillMutationStatus, SkillScope, SkillSyncMethod, SkillSyncTargetOutcome,
    SyncSkillRequest, UninstallSkillRequest, UninstallSkillResult, WorkspaceExtensionKind,
    WorkspaceExtensionOverride, WorkspaceExtensionsSnapshot,
};
pub use coordinator::DisabledUserSkillsProvider;
pub use coordinator::{EXTENSIONS_DISCOVERY_CACHE_TTL_MS, MAX_EXTENSIONS_DISCOVERY_CACHE_ENTRIES};
pub(crate) use coordinator::{
    ExtensionProviderPolicy, ExtensionsCoordinator, NoopDisabledUserSkillsProvider,
    apply_disabled_workspace_skills,
};
pub use mcp_probe::{
    DiagnosticExternalMcpSnapshot, ExternalMcpProber,
    native_discovery::{
        ProviderNativeMcpEntry, discover_provider_native_mcps,
        discover_provider_native_mcps_with_diagnostics, discover_provider_native_mcps_with_roots,
        fingerprint_user_mcp_config, fingerprint_workspace_mcp, reconcile_conflict_states,
    },
    native_import::{
        build_native_import_preview, build_native_mcp_import_input, is_safe_env_reference_value,
        resolve_native_mcp_import_input, resolve_native_mcp_import_input_with_roots,
    },
    probe::is_same_origin,
    stderr_ring::StderrRingBuffer,
};
pub use rules::{
    DiscoveredProjectRules, USER_GLOBAL_RULE_RELATIVE_PATHS, discover_project_rules,
    discover_project_rules_with_roots, resolve_verified_user_rule_path_with_roots,
};
pub use scrub::scrub_text_with_external_mcp_resolver;
pub(crate) use session_mcp::PreparedSessionMcps;
pub use session_mcp::{MCP_COMPAT_SHIM_SUBCOMMAND, PAMU_MCP_SHIM_HEADERS_ENV};
pub use skills::{
    CLI_SKILL_SYNC_MATRIX, CliSkillSyncSpec, DEFAULT_SKILLS_REGISTRY_URL, DiscoveredSkills,
    HostPlatform, MAX_MANAGED_SKILL_RECORDS, MAX_SKILL_ARCHIVE_BYTES, MAX_SKILL_DIRECTORY_DEPTH,
    MAX_SKILL_FILES, MAX_SKILL_UNPACKED_BYTES, ParsedRemoteSkillSource, RedirectScope,
    RemoteHttpTransport, RemoteSkillHost, ReqwestRemoteTransport,
    SKILLS_REGISTRY_MAX_RESPONSE_BYTES, SKILLS_REGISTRY_MAX_RESULTS,
    SKILLS_REGISTRY_SEARCH_TIMEOUT_MS, SKILLS_REGISTRY_URL_ENV_VAR,
    SKILLS_REMOTE_ARCHIVE_TIMEOUT_MS, SKILLS_REMOTE_MAX_REDIRECTS, SkillSyncStrategy,
    USER_GLOBAL_SKILL_ROOT_RELATIVE_PATHS, append_provider_native_skills_bounded, discover_skills,
    discover_skills_with_roots, discover_skills_with_roots_and_manifest, hash_skill_directory,
    import_local_skill_for_platform, import_local_skill_with_roots,
    install_remote_skill_for_platform_and_transport, install_remote_skill_with_roots,
    is_ssrf_blocked_ip, parse_remote_skill_source, resolve_verified_skill_path,
    resolve_verified_skill_path_with_roots, search_remote_skills,
    search_remote_skills_with_transport, sync_canonical_skill_for_platform,
    sync_canonical_skill_with_roots, uninstall_canonical_skill_for_platform,
    uninstall_canonical_skill_with_roots,
};
pub use workspace_mcp::{
    DiscoveredWorkspaceMcp, WorkspaceMcpDeclaration, discover_workspace_mcp_declarations,
    evaluate_workspace_session_trust_policy, project_user_mcp_state, project_workspace_mcp_states,
};
