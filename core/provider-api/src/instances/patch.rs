//! Secret-safe instance patch DTOs, runtime hydration context, validation helpers,
//! and deterministic non-secret configuration fingerprinting.

use std::{collections::HashSet, fmt, path::PathBuf};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use ts_rs::TS;

use super::{
    AcpDistributionKind, MAX_ACP_COMMAND_ARGS, MAX_CONFIG_PATH_LEN, MAX_CUSTOM_MODELS_PER_INSTANCE,
    MAX_DISPLAY_NAME_CHARS, MAX_ENV_VAR_NAME_LEN, MAX_ENV_VARS_PER_INSTANCE, MAX_INSTANCE_ID_LEN,
    ProviderAccentColor, ProviderDriverConfig, ProviderDriverKind, ProviderInstanceConfig,
    SECRET_REF_PREFIX, default_true,
};
use crate::{CONTRACTS_FILE, ProviderLaunchSpec, ResolvedProviderLaunch};

/// One persisted environment variable binding on a provider instance.
/// Sensitive entries NEVER store plaintext `value`; they carry only an opaque `secret_ref`.
#[derive(Clone, Debug, Default, PartialEq, Eq, Deserialize, Serialize, TS, specta::Type)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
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
#[derive(Clone, Default, PartialEq, Eq, Deserialize, Serialize, TS, specta::Type)]
#[serde(
    tag = "action",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
#[ts(export_to = CONTRACTS_FILE)]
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
#[derive(Clone, PartialEq, Eq, Deserialize, Serialize, TS, specta::Type)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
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
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize, TS, specta::Type)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct CreateProviderInstanceInput {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    pub driver: ProviderDriverKind,
    pub display_name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub accent_color: Option<ProviderAccentColor>,
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(default)]
    pub environment: Vec<ProviderEnvVarPatch>,
    pub config: ProviderDriverConfig,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub api_key: Option<SecretFieldPatch>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub server_password: Option<SecretFieldPatch>,
}

/// Request payload for updating an existing provider instance via host IPC.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize, TS, specta::Type)]
#[specta(skip_attr = "ts")]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct UpdateProviderInstanceInput {
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub display_name: Option<String>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        with = "crate::util::double_option"
    )]
    #[ts(optional, type = "ProviderAccentColor | null")]
    pub accent_color: Option<Option<ProviderAccentColor>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub enabled: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub environment: Option<Vec<ProviderEnvVarPatch>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub config: Option<ProviderDriverConfig>,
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

/// Validates one persisted `ProviderInstanceConfig` for bounds, driver match, env safety, and secret-ref format.
pub fn validate_provider_instance_config(instance: &ProviderInstanceConfig) -> Result<(), String> {
    if !is_valid_instance_id(&instance.id) {
        return Err("Provider 实例 ID 格式无效".into());
    }
    let trimmed_name = instance.display_name.trim();
    if trimmed_name.is_empty()
        || trimmed_name.chars().count() > MAX_DISPLAY_NAME_CHARS
        || trimmed_name.chars().any(char::is_control)
    {
        return Err("Provider 实例名称无效或超过 64 个字符".into());
    }
    if instance.config.driver() != instance.driver {
        return Err("Provider 实例配置与驱动类型不匹配".into());
    }
    if instance.builtin_default
        && instance.driver.default_instance_id() != Some(instance.id.as_str())
    {
        return Err("内置默认实例标识不匹配".into());
    }
    if instance.environment.len() > MAX_ENV_VARS_PER_INSTANCE {
        return Err("单个 Provider 实例的环境变量数量超过上限".into());
    }
    let mut env_names = HashSet::new();
    for entry in &instance.environment {
        if !is_valid_env_var_name(&entry.name) {
            return Err(format!("环境变量名无效：{}", entry.name));
        }
        if !env_names.insert(entry.name.to_ascii_uppercase()) {
            return Err(format!("存在重复的环境变量：{}", entry.name));
        }
        if entry.sensitive {
            if entry.value.is_some() {
                return Err("敏感环境变量禁止以明文保存在设置中".into());
            }
            if let Some(secret_ref) = entry.secret_ref.as_deref()
                && !is_valid_secret_ref(secret_ref)
            {
                return Err("敏感环境变量凭据引用无效".into());
            }
        } else {
            if entry.secret_ref.is_some() {
                return Err("非敏感环境变量不应携带凭据引用".into());
            }
            if entry
                .value
                .as_deref()
                .is_some_and(|v| v.contains('\0') || v.len() > 8192)
            {
                return Err(format!(
                    "环境变量值包含非法字符或超过长度上限：{}",
                    entry.name
                ));
            }
        }
    }
    if !is_valid_optional_text(instance.last_model_id.as_deref(), 256) {
        return Err("默认模型标识无效".into());
    }
    if !is_valid_optional_text(instance.last_reasoning_effort.as_deref(), 64) {
        return Err("默认推理强度标识无效".into());
    }
    validate_driver_config(&instance.config)
}

/// Validates driver-specific configuration bounds and opaque secret references.
fn validate_driver_config(config: &ProviderDriverConfig) -> Result<(), String> {
    let check_models = |models: &[String]| -> Result<(), String> {
        if models.len() > MAX_CUSTOM_MODELS_PER_INSTANCE {
            return Err("自定义模型数量超过上限".into());
        }
        for model in models {
            if !is_valid_optional_text(Some(model.as_str()), 256) {
                return Err("自定义模型标识无效".into());
            }
        }
        Ok(())
    };

    match config {
        ProviderDriverConfig::Claude(cfg) => {
            if !is_valid_optional_text(cfg.binary_path.as_deref(), MAX_CONFIG_PATH_LEN)
                || !is_valid_optional_text(cfg.home_path.as_deref(), MAX_CONFIG_PATH_LEN)
            {
                return Err("Claude 实例路径配置无效".into());
            }
            check_models(&cfg.custom_models)
        }
        ProviderDriverConfig::Codex(cfg) => {
            if !is_valid_optional_text(cfg.binary_path.as_deref(), MAX_CONFIG_PATH_LEN)
                || !is_valid_optional_text(cfg.home_path.as_deref(), MAX_CONFIG_PATH_LEN)
                || !is_valid_optional_text(cfg.shadow_home_path.as_deref(), MAX_CONFIG_PATH_LEN)
            {
                return Err("Codex 实例路径配置无效".into());
            }
            check_models(&cfg.custom_models)
        }
        ProviderDriverConfig::Antigravity(cfg) => {
            if !is_valid_optional_text(cfg.binary_path.as_deref(), MAX_CONFIG_PATH_LEN)
                || !is_valid_optional_text(cfg.gcp_project.as_deref(), 256)
                || !is_valid_optional_text(cfg.gcp_location.as_deref(), 128)
            {
                return Err("Antigravity 实例配置无效".into());
            }
            if let Some(secret_ref) = cfg.api_key_secret_ref.as_deref()
                && !is_valid_secret_ref(secret_ref)
            {
                return Err("Antigravity API Key 凭据引用无效".into());
            }
            check_models(&cfg.custom_models)
        }
        ProviderDriverConfig::OpenCode(cfg) => {
            if !is_valid_optional_text(cfg.binary_path.as_deref(), MAX_CONFIG_PATH_LEN)
                || !is_valid_optional_text(cfg.server_url.as_deref(), MAX_CONFIG_PATH_LEN)
            {
                return Err("OpenCode 实例配置无效".into());
            }
            if let Some(secret_ref) = cfg.server_password_secret_ref.as_deref()
                && !is_valid_secret_ref(secret_ref)
            {
                return Err("OpenCode 服务密码凭据引用无效".into());
            }
            check_models(&cfg.custom_models)
        }
        ProviderDriverConfig::Pi(cfg) => {
            if !is_valid_optional_text(cfg.binary_path.as_deref(), MAX_CONFIG_PATH_LEN)
                || !is_valid_optional_text(cfg.launch_args.as_deref(), MAX_CONFIG_PATH_LEN)
            {
                return Err("Pi 实例配置无效".into());
            }
            check_models(&cfg.custom_models)
        }
        ProviderDriverConfig::Acp(cfg) => {
            if !is_valid_optional_text(cfg.agent_id.as_deref(), 128)
                || !is_valid_optional_text(cfg.command_path.as_deref(), MAX_CONFIG_PATH_LEN)
                || !is_valid_optional_text(cfg.auth_method_id.as_deref(), 128)
            {
                return Err("通用 ACP 实例配置无效".into());
            }
            if cfg.command_args.len() > MAX_ACP_COMMAND_ARGS {
                return Err("通用 ACP 启动参数数量超过上限".into());
            }
            for arg in &cfg.command_args {
                if arg.len() > MAX_CONFIG_PATH_LEN || arg.contains('\0') {
                    return Err("通用 ACP 启动参数包含非法字符或超长".into());
                }
            }
            check_models(&cfg.custom_models)
        }
    }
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

/// Computes a deterministic non-secret SHA-256 hex fingerprint for an instance's persisted config + env descriptors.
/// Used by Rust and TS catalog caches so config edits immediately invalidate stale cache entries.
pub fn compute_config_fingerprint(
    driver: ProviderDriverKind,
    config: &ProviderDriverConfig,
    environment: &[ProviderEnvVarEntry],
) -> String {
    let mut hasher = Sha256::new();
    feed_hash_bytes(&mut hasher, driver.as_str().as_bytes());
    match config {
        ProviderDriverConfig::Claude(cfg) => {
            feed_hash_bytes(&mut hasher, b"claude");
            feed_hash_opt(&mut hasher, cfg.binary_path.as_deref());
            feed_hash_opt(&mut hasher, cfg.home_path.as_deref());
            feed_hash_vec(&mut hasher, &cfg.custom_models);
        }
        ProviderDriverConfig::Codex(cfg) => {
            feed_hash_bytes(&mut hasher, b"codex");
            feed_hash_opt(&mut hasher, cfg.binary_path.as_deref());
            feed_hash_opt(&mut hasher, cfg.home_path.as_deref());
            feed_hash_opt(&mut hasher, cfg.shadow_home_path.as_deref());
            feed_hash_vec(&mut hasher, &cfg.custom_models);
        }
        ProviderDriverConfig::Antigravity(cfg) => {
            feed_hash_bytes(&mut hasher, b"antigravity");
            feed_hash_opt(&mut hasher, cfg.binary_path.as_deref());
            feed_hash_bytes(&mut hasher, format!("{:?}", cfg.auth_method).as_bytes());
            feed_hash_opt(&mut hasher, cfg.api_key_secret_ref.as_deref());
            feed_hash_opt(&mut hasher, cfg.gcp_project.as_deref());
            feed_hash_opt(&mut hasher, cfg.gcp_location.as_deref());
            feed_hash_vec(&mut hasher, &cfg.custom_models);
        }
        ProviderDriverConfig::OpenCode(cfg) => {
            feed_hash_bytes(&mut hasher, b"opencode");
            feed_hash_opt(&mut hasher, cfg.binary_path.as_deref());
            feed_hash_opt(&mut hasher, cfg.server_url.as_deref());
            feed_hash_opt(&mut hasher, cfg.server_password_secret_ref.as_deref());
            feed_hash_vec(&mut hasher, &cfg.custom_models);
        }
        ProviderDriverConfig::Pi(cfg) => {
            feed_hash_bytes(&mut hasher, b"pi");
            feed_hash_opt(&mut hasher, cfg.binary_path.as_deref());
            feed_hash_opt(&mut hasher, cfg.launch_args.as_deref());
            feed_hash_vec(&mut hasher, &cfg.custom_models);
        }
        ProviderDriverConfig::Acp(cfg) => {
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
            feed_hash_vec(&mut hasher, &cfg.custom_models);
        }
    }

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
