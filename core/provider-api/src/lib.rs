//! Provider contracts: the interfaces, commands, events, and shared interaction types that
//! the orchestration core and protocol adapters jointly depend on. The contract crate has no
//! protocol or persistence dependencies; Cargo enforces the dependency direction, with the
//! core and adapters meeting only here.

mod adapter;
pub mod external_mcp;
pub mod instances;
mod interactions;
mod protocol;
pub mod redaction;
mod session_ops;
mod text_generation;
mod tools;
mod turn;
pub mod usage;
pub mod util;

#[cfg(test)]
mod tests;

pub use adapter::{
    AcpAuthMethodInfo, AcpAuthMethodKind, ModelInfo, ProviderAdapter, ProviderAuthStatus,
    ProviderCapabilities, ProviderCatalog, ProviderCatalogSnapshot, ProviderDescription,
    ProviderDiagnosticCode, ProviderDiagnosticItem, ProviderDiagnosticSeverity, ProviderError,
    ProviderFuture, ProviderLaunchSpec, ProviderSession, ProviderStatus, ProviderUnavailableKind,
    ResolvedProviderLaunch, SessionContext, SessionMcpPolicy, SlashCommandInfo, SlashCommandSource,
    WorkspaceBinding,
};
pub use external_mcp::{
    CreateExternalMcpServerInput, DefaultExternalMcpResolver, EXTERNAL_MCP_PING_TIMEOUT_MS,
    EXTERNAL_MCP_PROBE_MAX_CONCURRENCY, EXTERNAL_MCP_PROBE_TIMEOUT_MS,
    EXTERNAL_MCP_STDERR_MAX_BYTES, ExternalMcpAuthConfig, ExternalMcpAuthPatch,
    ExternalMcpConfigError, ExternalMcpHeaderEntry, ExternalMcpHeaderPatch,
    ExternalMcpRemoteTransportConfig, ExternalMcpRemoteTransportInput, ExternalMcpResolveError,
    ExternalMcpResolver, ExternalMcpServerConfig, ExternalMcpTransportConfig,
    ExternalMcpTransportInput, ExternalMcpTransportKind, HydratedExternalMcpRemoteTransport,
    HydratedExternalMcpTransport, HydratedMcpEnvEntry, INTERNAL_MCP_TOKEN_PREFIX,
    INTERNAL_PAMU_MCP_SERVER_ID, INTERNAL_PAMU_MCP_SERVER_NAME, MAX_EXTERNAL_MCP_ARGS,
    MAX_EXTERNAL_MCP_ENV_VARS, MAX_EXTERNAL_MCP_HEADER_NAME_LEN, MAX_EXTERNAL_MCP_HEADERS,
    MAX_EXTERNAL_MCP_ID_LEN, MAX_EXTERNAL_MCP_NAME_CHARS, MAX_EXTERNAL_MCP_OAUTH_FIELD_LEN,
    MAX_EXTERNAL_MCP_OAUTH_SCOPES, MAX_EXTERNAL_MCP_URL_LEN, MAX_PROJECT_RULE_PREVIEW_BYTES,
    MAX_SKILL_DESCRIPTION_CHARS, MAX_USER_EXTERNAL_MCP_SERVERS, MAX_WORKSPACE_EXTERNAL_MCP_SERVERS,
    MAX_WORKSPACE_PROJECT_RULES, MAX_WORKSPACE_SKILLS, McpOAuthStatus,
    OUTBOUND_GATEWAY_TOKEN_PREFIX, OUTBOUND_OAUTH_GATEWAY_PREFIX, PAMU_MCP_COMPAT_SHIM_SUBCOMMAND,
    PAMU_MCP_HTTP_PROXY_FLAG, PAMU_MCP_PROXY_TOKEN_ENV, PAMU_MCP_SHIM_HEADERS_ENV,
    PAMU_MCP_SUBCOMMAND, ResolvedExternalMcpServer, UpdateExternalMcpServerInput,
    compute_external_mcp_fingerprint, compute_session_mcp_policy_hash, is_valid_external_mcp_id,
    is_valid_header_name, is_valid_remote_mcp_url_template, validate_external_mcp_config,
};
pub use instances::{
    ALL_PROVIDER_KINDS, AcpDistributionKind, AcpInstanceConfig, AcpRegistryLaunchHint,
    AcpSourceKind, AntigravityAuthEvent, AntigravityAuthMethod, AntigravityInstanceConfig,
    BUILTIN_PROVIDER_KINDS, ClaudeInstanceConfig, CodexInstanceConfig, CreateProviderInstanceInput,
    CustomModelConfig, CustomModelPricing, DryRunApiCredential, InstancePricingPolicy,
    InstanceResolveError, MAX_ACP_COMMAND_ARGS, MAX_CONFIG_PATH_LEN,
    MAX_CUSTOM_MODEL_EFFORT_LEVELS, MAX_CUSTOM_MODELS_PER_INSTANCE, MAX_DISPLAY_NAME_CHARS,
    MAX_ENV_VAR_NAME_LEN, MAX_ENV_VAR_VALUE_BYTES, MAX_ENV_VARS_PER_INSTANCE, MAX_INSTANCE_ID_LEN,
    MAX_MODEL_PREFERENCES_PER_INSTANCE, MAX_PROVIDER_INSTANCES, OpenCodeInstanceConfig,
    PROVIDER_CONNECTION_SLOW_LATENCY_MS, PiInstanceConfig, ProviderAccentColor, ProviderConfig,
    ProviderConfigValidationError, ProviderConnectionAuthMode, ProviderConnectionTestStatus,
    ProviderEnvVarEntry, ProviderEnvVarPatch, ProviderInstanceConfig, ProviderInstanceDescriptor,
    ProviderInstanceResolver, ProviderKind, ResolvedProviderInstance, ResolvedRuntimeContext,
    SECRET_REF_PREFIX, SecretFieldPatch, TestProviderConnectionInput, TestProviderConnectionResult,
    UpdateProviderInstanceInput, compute_config_fingerprint, default_builtin_instances,
    is_loopback_endpoint_url, is_valid_cost_multiplier_bps, is_valid_env_var_name,
    is_valid_instance_id, is_valid_secret_ref, lookup_env, lookup_env_non_empty,
    validate_provider_env_entries, validate_provider_instance_config,
};
pub use interactions::{
    Interaction, InteractionOption, InteractionOptionKind, InteractionReply, InteractionRequest,
    Question, QuestionAnswer, QuestionTextFormat,
};
pub use protocol::{ProviderCommand, ProviderEvent, ProviderNotice};
pub use session_ops::{
    CompactionTrigger, ContextUsage, ExternalSessionLockStatus, ForkNativeSessionRequest,
    ForkNativeSessionResult, ImportedToolSummary, ImportedTurnRecord, MAX_IMPORTED_TOOLS_PER_TURN,
    NATIVE_SESSION_FILE_TIMEOUT_MS, NATIVE_SESSION_IMPORT_MAX_BYTES,
    NATIVE_SESSION_IMPORT_MAX_TURNS, NATIVE_SESSION_META_MAX_BYTES, NATIVE_SESSION_META_MAX_LINES,
    NATIVE_SESSION_SCAN_MAX_TOTAL, NATIVE_SESSION_SCAN_PAGE_SIZE, NATIVE_SESSION_SCAN_TIMEOUT_MS,
    NativeSessionHistory, NativeSessionListPage, NativeSessionListRequest, NativeSessionOpError,
    NativeSessionSummary, SubagentItemDelta, SubagentItemKind, SubagentLifecycleUpdate,
    SubagentOrigin, SubagentStatus, apply_history_import_budget, clamp_imported_turn_to_bytes,
    imported_turn_utf8_bytes,
};
pub use text_generation::{
    TEXT_GENERATION_MAX_OUTPUT_BYTES, TEXT_GENERATION_MAX_PROMPT_BYTES, TEXT_GENERATION_TIMEOUT_MS,
    TextGenerationRequest, TextGenerationResult,
};
pub use tools::{APPROVAL_COMMAND_JSON_KEYS, classify_tool_kind, classify_tool_kind_with_hint};
pub use turn::{
    ExecutionPlan, FailureCategory, FailureDetail, INLINE_CODE_COMMENT_INSTRUCTIONS,
    MAX_TURN_SKILLS, PermissionMode, PlanStep, PlanStepStatus, ProviderFailure, SkillReference,
    ToolCallStatus, ToolKind, TurnAttachmentDelivery, TurnAttachmentMeta, TurnAttachmentSource,
    TurnInput, TurnStatus, WorkspaceReference, WorkspaceReferenceKind,
};
pub use usage::{
    CostConfidence, DEFAULT_COST_MULTIPLIER_BPS, DEFAULT_PRICING_CATALOG_URL,
    MAX_COST_MULTIPLIER_BPS, MAX_CUSTOM_MODEL_RATE_NANODOLLARS_PER_MILLION,
    MIN_COST_MULTIPLIER_BPS, PRICING_CATALOG_MAX_BYTES, PRICING_CATALOG_TTL_SECS,
    PRICING_CATALOG_URL_ENV_VAR, PRICING_FETCH_TIMEOUT_SECS, PRICING_SYNC_COOLDOWN_SECS,
    QUOTA_WINDOWS_MAX_SLOTS, QuotaWindowSlot, TurnUsageReport, USAGE_RAW_MAX_ROWS,
    USAGE_RAW_RETENTION_DAYS, USAGE_THREAD_RANKING_LIMIT, strip_model_version_suffix,
};
