//! Secret-safe instance patch DTOs, runtime hydration context, validation helpers,
//! and deterministic non-secret configuration fingerprinting.

use std::{
    collections::{HashMap, HashSet},
    fmt,
    path::PathBuf,
};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use super::{
    AcpDistributionKind, CustomModelConfig, InstancePricingPolicy, MAX_ACP_COMMAND_ARGS,
    MAX_CONFIG_PATH_LEN, MAX_CUSTOM_MODEL_EFFORT_LEVELS, MAX_CUSTOM_MODELS_PER_INSTANCE,
    MAX_DISPLAY_NAME_CHARS, MAX_ENV_VAR_NAME_LEN, MAX_ENV_VARS_PER_INSTANCE, MAX_INSTANCE_ID_LEN,
    MAX_MODEL_PREFERENCES_PER_INSTANCE, ProviderAccentColor, ProviderConfig,
    ProviderInstanceConfig, ProviderKind, SECRET_REF_PREFIX, default_true,
    is_valid_cost_multiplier_bps, pricing::validate_custom_model_pricing,
};
use crate::{ProviderLaunchSpec, ResolvedProviderLaunch};

/// Maximum UTF-8 byte length permitted for one non-sensitive environment variable value.
pub const MAX_ENV_VAR_VALUE_BYTES: usize = 8192;

/// Validates `ProviderEnvVarEntry` records against count, naming, uniqueness, secret-safety, and byte caps.
pub fn validate_provider_env_entries(
    entries: &[ProviderEnvVarEntry],
    max_entries: usize,
    subject: &str,
) -> Result<(), String> {
    if entries.len() > max_entries {
        return Err(format!(
            "{subject} environment variable count cannot exceed {max_entries}"
        ));
    }
    let mut seen_names = HashSet::with_capacity(entries.len());
    for entry in entries {
        if !is_valid_env_var_name(&entry.name) {
            return Err(format!("Invalid environment variable name: {}", entry.name));
        }
        if !seen_names.insert(entry.name.to_ascii_uppercase()) {
            return Err(format!(
                "Duplicate environment variable name: {}",
                entry.name
            ));
        }
        if entry.sensitive {
            if entry.value.is_some() {
                return Err(format!(
                    "Sensitive environment variable {} must not store plaintext value",
                    entry.name
                ));
            }
            if let Some(secret_ref) = entry.secret_ref.as_deref()
                && !is_valid_secret_ref(secret_ref)
            {
                return Err(format!(
                    "Invalid secret reference on sensitive environment variable {}",
                    entry.name
                ));
            }
        } else {
            if entry.secret_ref.is_some() {
                return Err(format!(
                    "Non-sensitive environment variable {} must not carry a secret reference",
                    entry.name
                ));
            }
            if entry
                .value
                .as_deref()
                .is_some_and(|v| v.contains('\0') || v.len() > MAX_ENV_VAR_VALUE_BYTES)
            {
                return Err(format!(
                    "Environment variable {} contains NUL byte or exceeds max length",
                    entry.name
                ));
            }
        }
    }
    Ok(())
}

/// One persisted environment variable binding on a provider instance.
/// Sensitive entries NEVER store plaintext `value`; they carry only an opaque `secret_ref`.
#[derive(Clone, Debug, Default, PartialEq, Eq, Deserialize, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct ProviderEnvVarEntry {
    pub name: String,
    #[serde(default)]
    pub sensitive: bool,
    #[serde(default)]
    pub value: Option<String>,
    #[serde(default)]
    pub secret_ref: Option<String>,
}

/// Three-state patch payload for sensitive fields (`apiKey`, `serverPassword`, sensitive env vars)
/// so edits preserve existing stored secrets unless explicitly replaced or cleared.
#[derive(Clone, Default, PartialEq, Eq, Deserialize, Serialize, specta::Type)]
#[serde(
    tag = "action",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum SecretFieldPatch {
    #[default]
    Keep,
    Set {
        value: String,
    },
    Clear,
}

impl fmt::Debug for SecretFieldPatch {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Keep => write!(f, "SecretFieldPatch::Keep"),
            Self::Set { .. } => write!(f, "SecretFieldPatch::Set([REDACTED])"),
            Self::Clear => write!(f, "SecretFieldPatch::Clear"),
        }
    }
}

/// Write-time environment variable patch item accepted by create/update instance commands.
#[derive(Clone, PartialEq, Eq, Deserialize, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct ProviderEnvVarPatch {
    pub name: String,
    #[serde(default)]
    pub sensitive: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub value: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub secret: Option<SecretFieldPatch>,
}

impl fmt::Debug for ProviderEnvVarPatch {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ProviderEnvVarPatch")
            .field("name", &self.name)
            .field("sensitive", &self.sensitive)
            .field(
                "value",
                &if self.sensitive {
                    Some("[REDACTED]")
                } else {
                    self.value.as_deref()
                },
            )
            .field("secret", &self.secret)
            .finish()
    }
}

/// Request payload for creating a new custom or multi-account provider instance via host IPC.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct CreateProviderInstanceInput {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    pub provider_kind: ProviderKind,
    pub display_name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub accent_color: Option<ProviderAccentColor>,
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(default)]
    pub environment: Vec<ProviderEnvVarPatch>,
    pub config: ProviderConfig,
    #[serde(default)]
    pub hidden_models: Vec<String>,
    #[serde(default)]
    pub favorite_models: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cost_multiplier_bps: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub api_key: Option<SecretFieldPatch>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub server_password: Option<SecretFieldPatch>,
}

/// Request payload for updating an existing provider instance via host IPC.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct UpdateProviderInstanceInput {
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub display_name: Option<String>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        with = "crate::util::double_option"
    )]
    #[specta(optional, type = Option<ProviderAccentColor>)]
    pub accent_color: Option<Option<ProviderAccentColor>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub enabled: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub environment: Option<Vec<ProviderEnvVarPatch>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub config: Option<ProviderConfig>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hidden_models: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub favorite_models: Option<Vec<String>>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        with = "crate::util::double_option"
    )]
    #[specta(optional, type = Option<u32>)]
    pub cost_multiplier_bps: Option<Option<u32>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub api_key: Option<SecretFieldPatch>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub server_password: Option<SecretFieldPatch>,
}

/// Ephemeral launch metadata hydrated from the local ACP Registry cache for `AcpSourceKind::Registry`.
/// Keeps `pamu-adapter-acp` decoupled from runtime/host registry storage while resolving user-PATH CLIs.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct AcpRegistryLaunchHint {
    pub executable_candidates: Vec<String>,
    pub default_args: Vec<String>,
    pub default_env: Vec<(String, String)>,
}

/// Ephemeral in-memory runtime context hydrated server-side by `ProviderInstanceResolver`
/// right before probing, listing catalogs, or opening a session.
/// NEVER serialized to JSON, SQLite, IPC, or plaintext debug logs.
#[derive(Clone, Default)]
pub struct ResolvedRuntimeContext {
    /// Resolved non-secret and secret environment variables injected into spawned subprocesses.
    pub environment: Vec<(String, String)>,
    /// Resolved OpenCode external server Basic Auth password (memory-only).
    pub server_password: Option<String>,
    /// Resolved Google Antigravity API key (memory-only).
    pub api_key: Option<String>,
    /// Pamu user data directory (`<data_dir>`) for isolated profiles, version caches, and temp dirs.
    pub data_dir: Option<PathBuf>,
    /// Deterministic non-secret fingerprint distinguishing instance configs in catalog caches.
    pub config_fingerprint: Option<String>,
    /// Active plaintext secret values owned by this instance so runtime redactors scrub reflections.
    pub secret_values: Vec<String>,
    /// Optional ACP Registry launch metadata hydrated by the host for `AcpSourceKind::Registry`.
    pub acp_registry_launch: Option<AcpRegistryLaunchHint>,
}

/// Returns the last value bound to `name` (ASCII case-insensitive) in an env list, preserving empty strings.
pub fn lookup_env<'a>(entries: &'a [(String, String)], name: &str) -> Option<&'a str> {
    entries
        .iter()
        .rev()
        .find(|(key, _)| key.eq_ignore_ascii_case(name))
        .map(|(_, value)| value.as_str())
}

/// Returns the last value bound to `name` (ASCII case-insensitive) if trimmed non-empty;
/// a trailing empty override returns `None` instead of surfacing an earlier entry.
pub fn lookup_env_non_empty<'a>(entries: &'a [(String, String)], name: &str) -> Option<&'a str> {
    lookup_env(entries, name)
        .map(str::trim)
        .filter(|value| !value.is_empty())
}

impl ResolvedRuntimeContext {
    /// Returns the last configured value for `name` (case-insensitive), preserving empty overrides.
    pub fn env_value(&self, name: &str) -> Option<&str> {
        lookup_env(&self.environment, name)
    }

    /// Returns the last configured trimmed non-empty value for `name` (case-insensitive).
    pub fn env_value_non_empty(&self, name: &str) -> Option<&str> {
        lookup_env_non_empty(&self.environment, name)
    }
}

impl fmt::Debug for ResolvedRuntimeContext {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let env_keys: Vec<&str> = self
            .environment
            .iter()
            .map(|(key, _)| key.as_str())
            .collect();
        f.debug_struct("ResolvedRuntimeContext")
            .field("environment_keys", &env_keys)
            .field(
                "server_password",
                &self.server_password.as_ref().map(|_| "[REDACTED]"),
            )
            .field("api_key", &self.api_key.as_ref().map(|_| "[REDACTED]"))
            .field("data_dir", &self.data_dir)
            .field("config_fingerprint", &self.config_fingerprint)
            .field("secret_count", &self.secret_values.len())
            .field("acp_registry_launch", &self.acp_registry_launch)
            .finish()
    }
}

/// Typed failure returned by [`ProviderInstanceResolver::resolve`], eliminating secondary
/// `exists()` lookups when classifying missing, disabled, or invalid/unhydratable instances.
#[derive(Clone, Debug, PartialEq, Eq, thiserror::Error)]
pub enum InstanceResolveError {
    #[error("找不到指定的 Provider 实例：{0}")]
    NotFound(String),
    #[error("Provider 实例（{0}）当前已禁用，请先在设置中启用后再发送消息")]
    Disabled(String),
    #[error("{0}")]
    Invalid(String),
}

/// Resolved snapshot of one configured provider instance returned by `ProviderInstanceResolver`.
#[derive(Clone, Debug)]
pub struct ResolvedProviderInstance {
    pub instance_id: String,
    pub display_name: String,
    pub accent_color: Option<ProviderAccentColor>,
    pub enabled: bool,
    /// Secret-free launch spec suitable for SQLite thread persistence and UI responses.
    pub sanitized_spec: ProviderLaunchSpec,
    /// Full in-memory launch with hydrated secrets, environment, and `data_dir`.
    pub runtime_launch: ResolvedProviderLaunch,
}

/// Secret-free summary descriptor of one configured provider instance used by runtime status views.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ProviderInstanceDescriptor {
    pub instance_id: String,
    pub display_name: String,
    pub provider: String,
    pub enabled: bool,
}

/// Host-supplied seam resolving an `instance_id` into secret-free metadata and hydrated runtime launch.
/// Keeps `pamu-agent-runtime` decoupled from `settings.json` and `InstanceSecretStore`.
pub trait ProviderInstanceResolver: Send + Sync {
    /// Resolves `instance_id`, returning a typed [`InstanceResolveError`] on missing/disabled/invalid state.
    fn resolve(&self, instance_id: &str) -> Result<ResolvedProviderInstance, InstanceResolveError>;

    /// Checks whether `instance_id` currently exists in the host's configured instance table.
    fn exists(&self, instance_id: &str) -> bool {
        !matches!(
            self.resolve(instance_id),
            Err(InstanceResolveError::NotFound(_))
        )
    }

    /// Lists secret-free metadata for all configured provider instances without hydrating secrets.
    fn list_descriptors(&self) -> Vec<ProviderInstanceDescriptor> {
        Vec::new()
    }

    /// Resolves secret-free pricing overrides and loopback endpoint status for `instance_id`
    /// without accessing OS credential vaults.
    fn resolve_pricing_policy(&self, _instance_id: &str) -> Option<InstancePricingPolicy> {
        None
    }

    /// Lists secret-free pricing policies for all configured instances without accessing OS secrets.
    fn list_pricing_policies(&self) -> HashMap<String, InstancePricingPolicy> {
        HashMap::new()
    }
}

/// Validates an instance identifier against `^[a-zA-Z][a-zA-Z0-9_-]*$` with max length 64.
pub fn is_valid_instance_id(id: &str) -> bool {
    let bytes = id.as_bytes();
    !bytes.is_empty()
        && bytes.len() <= MAX_INSTANCE_ID_LEN
        && bytes[0].is_ascii_alphabetic()
        && bytes
            .iter()
            .all(|byte| byte.is_ascii_alphanumeric() || *byte == b'-' || *byte == b'_')
}

/// Validates an environment variable name against `^[a-zA-Z_][a-zA-Z0-9_]*$` with max length 128.
pub fn is_valid_env_var_name(name: &str) -> bool {
    let bytes = name.as_bytes();
    !bytes.is_empty()
        && bytes.len() <= MAX_ENV_VAR_NAME_LEN
        && (bytes[0].is_ascii_alphabetic() || bytes[0] == b'_')
        && bytes
            .iter()
            .all(|byte| byte.is_ascii_alphanumeric() || *byte == b'_')
}

/// Validates an opaque `secretRef` handle (`sec_` followed by 8..=60 lowercase ASCII `[a-z0-9_-]`).
/// Strictly prevents directory traversal or path injection inside `<data_dir>/secrets/`.
pub fn is_valid_secret_ref(secret_ref: &str) -> bool {
    let Some(rest) = secret_ref.strip_prefix(SECRET_REF_PREFIX) else {
        return false;
    };
    (8..=60).contains(&rest.len())
        && rest.bytes().all(|byte| {
            byte.is_ascii_lowercase() || byte.is_ascii_digit() || matches!(byte, b'_' | b'-')
        })
}

/// Checks whether a bounded single-line optional string (path, project ID, model ID, etc.) is valid.
fn is_valid_optional_text(value: Option<&str>, max_len: usize) -> bool {
    value.is_none_or(|raw| {
        let trimmed = raw.trim();
        !trimmed.is_empty()
            && raw.len() <= max_len
            && !raw.chars().any(|ch| matches!(ch, '\0' | '\r' | '\n'))
    })
}

/// Typed validation error returned when a persisted `ProviderInstanceConfig` violates bounds or safety rules.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
#[error("{0}")]
pub struct ProviderConfigValidationError(String);

impl ProviderConfigValidationError {
    /// Wraps a controlled English validation diagnostic message.
    fn new(message: impl Into<String>) -> Self {
        Self(message.into())
    }
}

/// Validates one persisted `ProviderInstanceConfig` for bounds, provider match, env safety, and secret-ref format.
pub fn validate_provider_instance_config(
    instance: &ProviderInstanceConfig,
) -> Result<(), ProviderConfigValidationError> {
    if !is_valid_instance_id(&instance.id) {
        return Err(ProviderConfigValidationError::new(
            "Invalid provider instance ID format",
        ));
    }
    let trimmed_name = instance.display_name.trim();
    if trimmed_name.is_empty()
        || trimmed_name.chars().count() > MAX_DISPLAY_NAME_CHARS
        || trimmed_name.chars().any(char::is_control)
    {
        return Err(ProviderConfigValidationError::new(
            "Provider instance display name is empty, contains control characters, or exceeds 64 characters",
        ));
    }
    if instance.config.provider_kind() != instance.provider_kind {
        return Err(ProviderConfigValidationError::new(
            "Provider instance config does not match provider kind",
        ));
    }
    if instance.builtin_default
        && instance.provider_kind.default_instance_id() != Some(instance.id.as_str())
    {
        return Err(ProviderConfigValidationError::new(
            "Built-in default instance identifier mismatch",
        ));
    }
    validate_provider_env_entries(
        &instance.environment,
        MAX_ENV_VARS_PER_INSTANCE,
        "Provider instance",
    )
    .map_err(ProviderConfigValidationError::new)?;
    if !is_valid_optional_text(instance.last_model_id.as_deref(), 256) {
        return Err(ProviderConfigValidationError::new(
            "Invalid default model identifier",
        ));
    }
    if !is_valid_optional_text(instance.last_reasoning_effort.as_deref(), 64) {
        return Err(ProviderConfigValidationError::new(
            "Invalid default reasoning effort identifier",
        ));
    }
    validate_model_preference_list(&instance.hidden_models, "hidden")?;
    validate_model_preference_list(&instance.favorite_models, "favorite")?;
    if let Some(bps) = instance.cost_multiplier_bps
        && !is_valid_cost_multiplier_bps(bps)
    {
        return Err(ProviderConfigValidationError::new(
            "Provider instance cost multiplier must be between 100 and 1000000 basis points",
        ));
    }
    validate_provider_config(&instance.config)
}

/// Checks whether a required single-line string contains non-whitespace text within bounds and no control chars.
fn is_valid_required_label(raw: &str, max_len: usize) -> bool {
    let trimmed = raw.trim();
    !trimmed.is_empty() && raw.len() <= max_len && !raw.chars().any(char::is_control)
}

/// Validates a bounded, case-insensitively deduplicated list of hidden or favorite model identifiers.
fn validate_model_preference_list(
    ids: &[String],
    label: &str,
) -> Result<(), ProviderConfigValidationError> {
    if ids.len() > MAX_MODEL_PREFERENCES_PER_INSTANCE {
        return Err(ProviderConfigValidationError::new(format!(
            "Model {label} preference count exceeds limit"
        )));
    }
    let mut seen = HashSet::with_capacity(ids.len());
    for id in ids {
        if !is_valid_required_label(id, 256) {
            return Err(ProviderConfigValidationError::new(format!(
                "Invalid model identifier in {label} preferences"
            )));
        }
        if !seen.insert(id.trim().to_ascii_lowercase()) {
            return Err(ProviderConfigValidationError::new(format!(
                "Duplicate model identifier in {label} preferences"
            )));
        }
    }
    Ok(())
}

/// Validates structured custom model entries, capabilities, uniqueness, and bounds for one instance.
fn validate_custom_models(
    models: &[CustomModelConfig],
) -> Result<(), ProviderConfigValidationError> {
    if models.len() > MAX_CUSTOM_MODELS_PER_INSTANCE {
        return Err(ProviderConfigValidationError::new(
            "Custom model count exceeds limit",
        ));
    }
    let mut seen_ids = HashSet::with_capacity(models.len());
    for model in models {
        let trimmed_id = model.id.trim();
        if !is_valid_required_label(&model.id, 256) || trimmed_id.eq_ignore_ascii_case("default") {
            return Err(ProviderConfigValidationError::new(
                "Invalid custom model identifier",
            ));
        }
        if !seen_ids.insert(trimmed_id.to_ascii_lowercase()) {
            return Err(ProviderConfigValidationError::new(
                "Duplicate custom model identifier",
            ));
        }
        if let Some(display_name) = model.display_name.as_deref()
            && !is_valid_required_label(display_name, 128)
        {
            return Err(ProviderConfigValidationError::new(
                "Invalid custom model display name",
            ));
        }
        if model.effort_levels.len() > MAX_CUSTOM_MODEL_EFFORT_LEVELS {
            return Err(ProviderConfigValidationError::new(
                "Custom model effort level count exceeds limit",
            ));
        }
        let mut seen_efforts = HashSet::with_capacity(model.effort_levels.len());
        for level in &model.effort_levels {
            if !is_valid_required_label(level, 32) {
                return Err(ProviderConfigValidationError::new(
                    "Invalid custom model effort level",
                ));
            }
            if !seen_efforts.insert(level.trim().to_ascii_lowercase()) {
                return Err(ProviderConfigValidationError::new(
                    "Duplicate custom model effort level",
                ));
            }
        }
        if let Some(default_effort) = model.default_effort.as_deref() {
            if !is_valid_required_label(default_effort, 32) {
                return Err(ProviderConfigValidationError::new(
                    "Invalid custom model default effort",
                ));
            }
            if !seen_efforts.is_empty()
                && !seen_efforts.contains(&default_effort.trim().to_ascii_lowercase())
            {
                return Err(ProviderConfigValidationError::new(
                    "Custom model default effort must be listed in effort levels",
                ));
            }
        }
        validate_custom_model_pricing(&model.pricing)
            .map_err(ProviderConfigValidationError::new)?;
    }
    Ok(())
}

/// Validates provider-specific configuration bounds and opaque secret references.
fn validate_provider_config(config: &ProviderConfig) -> Result<(), ProviderConfigValidationError> {
    match config {
        ProviderConfig::Claude(cfg) => {
            if !is_valid_optional_text(cfg.binary_path.as_deref(), MAX_CONFIG_PATH_LEN)
                || !is_valid_optional_text(cfg.home_path.as_deref(), MAX_CONFIG_PATH_LEN)
            {
                return Err(ProviderConfigValidationError::new(
                    "Invalid Claude instance path configuration",
                ));
            }
        }
        ProviderConfig::Codex(cfg) => {
            if !is_valid_optional_text(cfg.binary_path.as_deref(), MAX_CONFIG_PATH_LEN)
                || !is_valid_optional_text(cfg.home_path.as_deref(), MAX_CONFIG_PATH_LEN)
                || !is_valid_optional_text(cfg.shadow_home_path.as_deref(), MAX_CONFIG_PATH_LEN)
            {
                return Err(ProviderConfigValidationError::new(
                    "Invalid Codex instance path configuration",
                ));
            }
        }
        ProviderConfig::Antigravity(cfg) => {
            if !is_valid_optional_text(cfg.binary_path.as_deref(), MAX_CONFIG_PATH_LEN)
                || !is_valid_optional_text(cfg.gcp_project.as_deref(), 256)
                || !is_valid_optional_text(cfg.gcp_location.as_deref(), 128)
            {
                return Err(ProviderConfigValidationError::new(
                    "Invalid Antigravity instance configuration",
                ));
            }
            if let Some(secret_ref) = cfg.api_key_secret_ref.as_deref()
                && !is_valid_secret_ref(secret_ref)
            {
                return Err(ProviderConfigValidationError::new(
                    "Invalid Antigravity API key secret reference",
                ));
            }
        }
        ProviderConfig::OpenCode(cfg) => {
            if !is_valid_optional_text(cfg.binary_path.as_deref(), MAX_CONFIG_PATH_LEN)
                || !is_valid_optional_text(cfg.server_url.as_deref(), MAX_CONFIG_PATH_LEN)
            {
                return Err(ProviderConfigValidationError::new(
                    "Invalid OpenCode instance configuration",
                ));
            }
            if let Some(secret_ref) = cfg.server_password_secret_ref.as_deref()
                && !is_valid_secret_ref(secret_ref)
            {
                return Err(ProviderConfigValidationError::new(
                    "Invalid OpenCode server password secret reference",
                ));
            }
        }
        ProviderConfig::Pi(cfg) => {
            if !is_valid_optional_text(cfg.binary_path.as_deref(), MAX_CONFIG_PATH_LEN)
                || !is_valid_optional_text(cfg.launch_args.as_deref(), MAX_CONFIG_PATH_LEN)
            {
                return Err(ProviderConfigValidationError::new(
                    "Invalid Pi instance configuration",
                ));
            }
        }
        ProviderConfig::Acp(cfg) => {
            if !is_valid_optional_text(cfg.agent_id.as_deref(), 128)
                || !is_valid_optional_text(cfg.command_path.as_deref(), MAX_CONFIG_PATH_LEN)
                || !is_valid_optional_text(cfg.auth_method_id.as_deref(), 128)
            {
                return Err(ProviderConfigValidationError::new(
                    "Invalid generic ACP instance configuration",
                ));
            }
            if cfg.command_args.len() > MAX_ACP_COMMAND_ARGS {
                return Err(ProviderConfigValidationError::new(
                    "Generic ACP command argument count exceeds limit",
                ));
            }
            for arg in &cfg.command_args {
                if arg.len() > MAX_CONFIG_PATH_LEN || arg.contains('\0') {
                    return Err(ProviderConfigValidationError::new(
                        "Generic ACP command argument contains NUL byte or exceeds max length",
                    ));
                }
            }
        }
    }
    validate_custom_models(config.custom_models())
}

// Feeds a byte slice into a SHA-256 hasher with a delimiter byte to prevent boundary collisions.
fn feed_hash_bytes(hasher: &mut Sha256, bytes: &[u8]) {
    hasher.update(bytes);
    hasher.update([0xff]);
}

// Feeds an optional string with a presence tag byte into a SHA-256 hasher.
fn feed_hash_opt(hasher: &mut Sha256, opt: Option<&str>) {
    match opt {
        Some(value) => {
            feed_hash_bytes(hasher, &[1]);
            feed_hash_bytes(hasher, value.as_bytes());
        }
        None => feed_hash_bytes(hasher, &[0]),
    }
}

// Feeds a length-prefixed slice of strings into a SHA-256 hasher.
fn feed_hash_vec(hasher: &mut Sha256, items: &[String]) {
    feed_hash_bytes(hasher, &(items.len() as u64).to_le_bytes());
    for item in items {
        feed_hash_bytes(hasher, item.as_bytes());
    }
}

// Feeds structured custom model definitions into a SHA-256 hasher so metadata edits bust catalog caches.
fn feed_hash_custom_models(hasher: &mut Sha256, models: &[CustomModelConfig]) {
    feed_hash_bytes(hasher, &(models.len() as u64).to_le_bytes());
    for model in models {
        feed_hash_bytes(hasher, model.id.as_bytes());
        feed_hash_opt(hasher, model.display_name.as_deref());
        feed_hash_bytes(hasher, &[u8::from(model.supports_vision)]);
        feed_hash_vec(hasher, &model.effort_levels);
        feed_hash_opt(hasher, model.default_effort.as_deref());
    }
}

/// Computes a deterministic non-secret SHA-256 hex fingerprint for an instance's persisted config + env descriptors.
/// Used by Rust and TS catalog caches so config edits immediately invalidate stale cache entries.
pub fn compute_config_fingerprint(
    provider_kind: ProviderKind,
    config: &ProviderConfig,
    environment: &[ProviderEnvVarEntry],
) -> String {
    let mut hasher = Sha256::new();
    feed_hash_bytes(&mut hasher, provider_kind.as_str().as_bytes());
    match config {
        ProviderConfig::Claude(cfg) => {
            feed_hash_bytes(&mut hasher, b"claude");
            feed_hash_opt(&mut hasher, cfg.binary_path.as_deref());
            feed_hash_opt(&mut hasher, cfg.home_path.as_deref());
        }
        ProviderConfig::Codex(cfg) => {
            feed_hash_bytes(&mut hasher, b"codex");
            feed_hash_opt(&mut hasher, cfg.binary_path.as_deref());
            feed_hash_opt(&mut hasher, cfg.home_path.as_deref());
            feed_hash_opt(&mut hasher, cfg.shadow_home_path.as_deref());
        }
        ProviderConfig::Antigravity(cfg) => {
            feed_hash_bytes(&mut hasher, b"antigravity");
            feed_hash_opt(&mut hasher, cfg.binary_path.as_deref());
            feed_hash_bytes(&mut hasher, format!("{:?}", cfg.auth_method).as_bytes());
            feed_hash_opt(&mut hasher, cfg.api_key_secret_ref.as_deref());
            feed_hash_opt(&mut hasher, cfg.gcp_project.as_deref());
            feed_hash_opt(&mut hasher, cfg.gcp_location.as_deref());
        }
        ProviderConfig::OpenCode(cfg) => {
            feed_hash_bytes(&mut hasher, b"opencode");
            feed_hash_opt(&mut hasher, cfg.binary_path.as_deref());
            feed_hash_opt(&mut hasher, cfg.server_url.as_deref());
            feed_hash_opt(&mut hasher, cfg.server_password_secret_ref.as_deref());
        }
        ProviderConfig::Pi(cfg) => {
            feed_hash_bytes(&mut hasher, b"pi");
            feed_hash_opt(&mut hasher, cfg.binary_path.as_deref());
            feed_hash_opt(&mut hasher, cfg.launch_args.as_deref());
        }
        ProviderConfig::Acp(cfg) => {
            feed_hash_bytes(&mut hasher, b"acp");
            feed_hash_bytes(&mut hasher, format!("{:?}", cfg.source).as_bytes());
            feed_hash_opt(&mut hasher, cfg.agent_id.as_deref());
            feed_hash_opt(&mut hasher, cfg.command_path.as_deref());
            feed_hash_vec(&mut hasher, &cfg.command_args);
            feed_hash_opt(&mut hasher, cfg.auth_method_id.as_deref());
            feed_hash_opt(
                &mut hasher,
                cfg.distribution.map(|d| match d {
                    AcpDistributionKind::Binary => "binary",
                    AcpDistributionKind::Npx => "npx",
                    AcpDistributionKind::Uvx => "uvx",
                }),
            );
        }
    }
    feed_hash_custom_models(&mut hasher, config.custom_models());

    let mut sorted_env: Vec<&ProviderEnvVarEntry> = environment.iter().collect();
    sorted_env.sort_by(|a, b| a.name.cmp(&b.name));
    for entry in sorted_env {
        feed_hash_bytes(&mut hasher, entry.name.as_bytes());
        feed_hash_bytes(&mut hasher, &[u8::from(entry.sensitive)]);
        if entry.sensitive {
            feed_hash_opt(&mut hasher, entry.secret_ref.as_deref());
        } else {
            feed_hash_opt(&mut hasher, entry.value.as_deref());
        }
    }
    crate::util::format_hex_lower(&hasher.finalize()[..8])
}
