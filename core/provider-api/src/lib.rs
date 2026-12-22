//! Provider contracts: the interfaces, commands, events, and shared interaction types that
//! the orchestration core and protocol adapters jointly depend on. The contract crate has no
//! protocol or persistence dependencies; Cargo enforces the dependency direction, with the
//! core and adapters meeting only here.

#![forbid(unsafe_code)]

mod adapter;
pub mod external_mcp;
pub mod instances;
mod interactions;
mod protocol;
pub mod redaction;
mod session_ops;
mod tools;
mod turn;
pub mod usage;
pub mod util;

#[cfg(test)]
mod contracts_export;
#[cfg(test)]
mod tests;

/// Contract export file name consumed by `ts-rs` attributes across this crate to emit `packages/contracts/provider.ts`.
pub(crate) const CONTRACTS_FILE: &str = "provider.ts";

pub use adapter::{
    AcpAuthMethodInfo, AcpAuthMethodKind, ModelInfo, ProviderAdapter, ProviderAuthStatus,
    ProviderCapabilities, ProviderCatalog, ProviderCatalogSnapshot, ProviderDescription,
    ProviderDiagnosticItem, ProviderDiagnosticSeverity, ProviderError, ProviderFuture,
    ProviderLaunchSpec, ProviderSession, ProviderStatus, ProviderUnavailableKind,
    ResolvedProviderLaunch, SessionContext, SlashCommandInfo, SlashCommandSource, WorkspaceBinding,
    WorkspaceSessionTrustPolicy,
};
pub use external_mcp::{
    CreateExternalMcpServerInput, DefaultExternalMcpResolver, EXTERNAL_MCP_PING_TIMEOUT_MS,
    EXTERNAL_MCP_PROBE_MAX_CONCURRENCY, EXTERNAL_MCP_PROBE_TIMEOUT_MS,
    EXTERNAL_MCP_STDERR_MAX_BYTES, ExternalMcpAuthConfig, ExternalMcpAuthPatch,
    ExternalMcpHeaderEntry, ExternalMcpHeaderPatch, ExternalMcpRemoteTransportConfig,
    ExternalMcpRemoteTransportInput, ExternalMcpResolveError, ExternalMcpResolver,
    ExternalMcpServerConfig, ExternalMcpTransportConfig, ExternalMcpTransportInput,
    ExternalMcpTransportKind, HydratedExternalMcpRemoteTransport, HydratedExternalMcpTransport,
    MAX_EXTERNAL_MCP_ARGS, MAX_EXTERNAL_MCP_ENV_VARS, MAX_EXTERNAL_MCP_HEADER_NAME_LEN,
    MAX_EXTERNAL_MCP_HEADERS, MAX_EXTERNAL_MCP_ID_LEN, MAX_EXTERNAL_MCP_NAME_CHARS,
    MAX_EXTERNAL_MCP_URL_LEN, MAX_PROJECT_RULE_PREVIEW_BYTES, MAX_SKILL_DESCRIPTION_CHARS,
    MAX_USER_EXTERNAL_MCP_SERVERS, MAX_WORKSPACE_EXTENSION_TRUST_RECORDS,
    MAX_WORKSPACE_EXTERNAL_MCP_SERVERS, MAX_WORKSPACE_PROJECT_RULES, MAX_WORKSPACE_SKILLS,
    ResolvedExternalMcpServer, UpdateExternalMcpServerInput, compute_external_mcp_fingerprint,
    is_valid_external_mcp_id, is_valid_header_name, validate_external_mcp_config,
};
pub use instances::{
    ALL_DRIVER_KINDS, AcpDistributionKind, AcpInstanceConfig, AcpRegistryLaunchHint, AcpSourceKind,
    AntigravityAuthEvent, AntigravityAuthMethod, AntigravityInstanceConfig, BUILTIN_DRIVER_KINDS,
    ClaudeInstanceConfig, CodexInstanceConfig, CreateProviderInstanceInput, InstanceResolveError,
    MAX_ACP_COMMAND_ARGS, MAX_CONFIG_PATH_LEN, MAX_CUSTOM_MODELS_PER_INSTANCE,
    MAX_DISPLAY_NAME_CHARS, MAX_ENV_VAR_NAME_LEN, MAX_ENV_VARS_PER_INSTANCE, MAX_INSTANCE_ID_LEN,
    MAX_PROVIDER_INSTANCES, OpenCodeInstanceConfig, PiInstanceConfig, ProviderAccentColor,
    ProviderDriverConfig, ProviderDriverKind, ProviderEnvVarEntry, ProviderEnvVarPatch,
    ProviderInstanceConfig, ProviderInstanceDescriptor, ProviderInstanceResolver,
    ResolvedProviderInstance, ResolvedRuntimeContext, SECRET_REF_PREFIX, SecretFieldPatch,
    UpdateProviderInstanceInput, compute_config_fingerprint, default_builtin_instances,
    is_valid_env_var_name, is_valid_instance_id, is_valid_secret_ref,
    validate_provider_instance_config,
};
pub use interactions::{
    Interaction, InteractionOption, InteractionReply, InteractionRequest, Question, QuestionAnswer,
    QuestionTextFormat,
};
pub use protocol::{ProviderCommand, ProviderEvent, ProviderNotice};
pub use session_ops::{
    CompactionTrigger, ContextUsage, ExternalSessionLockStatus, ForkNativeSessionRequest,
    ForkNativeSessionResult, ImportedToolSummary, ImportedTurnRecord,
    NATIVE_SESSION_FILE_TIMEOUT_MS, NATIVE_SESSION_META_MAX_BYTES, NATIVE_SESSION_META_MAX_LINES,
    NATIVE_SESSION_SCAN_MAX_TOTAL, NATIVE_SESSION_SCAN_PAGE_SIZE, NATIVE_SESSION_SCAN_TIMEOUT_MS,
    NativeSessionHistory, NativeSessionListPage, NativeSessionListRequest, NativeSessionOpError,
    NativeSessionSummary, SubagentItemDelta, SubagentItemKind, SubagentLifecycleUpdate,
    SubagentOrigin, SubagentStatus,
};
pub use tools::{classify_tool_kind, classify_tool_kind_with_hint};
pub use turn::{
    ExecutionPlan, FailureCategory, FailureDetail, PermissionMode, PlanStep, PlanStepStatus,
    ProviderFailure, ToolCallStatus, ToolKind, TurnAttachmentDelivery, TurnAttachmentMeta,
    TurnAttachmentSource, TurnInput, TurnStatus, WorkspaceReference, WorkspaceReferenceKind,
};
pub use usage::{
    CostConfidence, DEFAULT_PRICING_CATALOG_URL, PRICING_CATALOG_MAX_BYTES,
    PRICING_CATALOG_TTL_SECS, PRICING_CATALOG_URL_ENV_VAR, PRICING_FETCH_TIMEOUT_SECS,
    PRICING_SYNC_COOLDOWN_SECS, QUOTA_WINDOWS_MAX_SLOTS, QuotaWindowSlot, TurnUsageReport,
    USAGE_RAW_MAX_ROWS, USAGE_RAW_RETENTION_DAYS, USAGE_THREAD_RANKING_LIMIT,
};
