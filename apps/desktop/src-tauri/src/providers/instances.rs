//! Multi-instance provider management service and `DesktopInstanceResolver` implementation of
//! `ProviderInstanceResolver`.
//!
//! Guarantees 1:1 `secretRef` ownership per instance, single-batch atomic vault writes with
//! rollback of newly minted `sec_*` entries if settings persistence fails, and zero plaintext
//! secret exposure in settings or IPC responses.

use std::{collections::HashMap, path::PathBuf, sync::Arc};

use pamu_agent_runtime::CommandFailureCode;
use pamu_provider_api::{
    CreateProviderInstanceInput, InstancePricingPolicy, InstanceResolveError,
    MAX_PROVIDER_INSTANCES, ProviderConfig, ProviderInstanceConfig, ProviderInstanceResolver,
    ProviderLaunchSpec, ResolvedProviderInstance, ResolvedProviderLaunch, ResolvedRuntimeContext,
    UpdateProviderInstanceInput, compute_config_fingerprint, is_valid_instance_id,
    validate_provider_instance_config,
};

use super::instance_patches::{
    generate_instance_id, preserve_provider_secret_refs, stage_provider_secret_patches,
};
use crate::host_store::{
    secret_patches::{SecretPatchError, stage_env_patches},
    secrets::{InstanceSecretStore, SecretBatchPatch, SecretHydrator, SecretStoreError},
    settings::{DesktopSettings, SettingsError, SettingsStore},
    transaction::{
        HostConfigEffects, execute_locked_settings_mutation, execute_two_store_mutation,
    },
};

/// Host implementation of `ProviderInstanceResolver` backed by `SettingsStore` + `InstanceSecretStore`.
pub struct DesktopInstanceResolver {
    data_dir: PathBuf,
    settings: Arc<SettingsStore>,
    secrets: Arc<InstanceSecretStore>,
}

impl DesktopInstanceResolver {
    /// Creates a provider instance resolver bound directly to `settings` and `secrets`.
    pub fn new(
        data_dir: PathBuf,
        settings: Arc<SettingsStore>,
        secrets: Arc<InstanceSecretStore>,
    ) -> Self {
        Self {
            data_dir,
            settings,
            secrets,
        }
    }
}

/// Hydrated in-memory environment variables and credentials resolved for one provider instance.
struct HydratedInstanceSecrets {
    environment: Vec<(String, String)>,
    secret_values: Vec<String>,
    api_key: Option<String>,
    server_password: Option<String>,
}

impl DesktopInstanceResolver {
    /// Hydrates environment entries and driver secrets, failing closed if any `sec_*` ref is missing.
    fn hydrate_instance_secrets(
        instance: &ProviderInstanceConfig,
        secret_map: &std::collections::HashMap<String, zeroize::Zeroizing<String>>,
    ) -> Result<HydratedInstanceSecrets, String> {
        let mut hydrator = SecretHydrator::new(secret_map);
        let mut environment = Vec::with_capacity(instance.environment.len());
        for entry in &instance.environment {
            if entry.sensitive {
                if let Some(val) = hydrator.lookup(entry.secret_ref.as_deref(), &entry.name) {
                    environment.push((entry.name.clone(), val));
                }
            } else if let Some(val) = &entry.value {
                environment.push((entry.name.clone(), val.clone()));
            }
        }

        let api_key = match &instance.config {
            ProviderConfig::Antigravity(cfg) => {
                hydrator.lookup(cfg.api_key_secret_ref.as_deref(), "API Key")
            }
            _ => None,
        };
        let server_password = match &instance.config {
            ProviderConfig::OpenCode(cfg) => {
                hydrator.lookup(cfg.server_password_secret_ref.as_deref(), "服务器密码")
            }
            _ => None,
        };
        let secret_values = hydrator.finish().map_err(|missing_fields| {
            format!(
                "实例凭据缺失（{}），请在设置中重新填写凭据",
                missing_fields.join("、")
            )
        })?;
        Ok(HydratedInstanceSecrets {
            environment,
            secret_values,
            api_key,
            server_password,
        })
    }
}

impl ProviderInstanceResolver for DesktopInstanceResolver {
    /// Resolves `instance_id` into secret-free metadata and in-memory hydrated runtime launch.
    fn resolve(&self, instance_id: &str) -> Result<ResolvedProviderInstance, InstanceResolveError> {
        let current = self.settings.current();
        let instance = current
            .provider_instances
            .get(instance_id)
            .ok_or_else(|| InstanceResolveError::NotFound(instance_id.to_string()))?;

        let secret_refs = instance.owned_secret_refs();
        let secret_map = if secret_refs.is_empty() {
            std::collections::HashMap::new()
        } else {
            crate::host_store::secrets::run_blocking_inline(|| self.secrets.get_many(&secret_refs))
                .map_err(|err| InstanceResolveError::Invalid(err.summary().to_string()))?
        };
        let hydrated = Self::hydrate_instance_secrets(instance, &secret_map)
            .map_err(InstanceResolveError::Invalid)?;

        let fingerprint = compute_config_fingerprint(
            instance.provider_kind,
            &instance.config,
            &instance.environment,
        );
        let executable_path = instance
            .config
            .binary_or_command_path()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(PathBuf::from);
        let server_url = instance
            .config
            .server_url()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);

        let sanitized_spec = ProviderLaunchSpec {
            provider: instance.provider_kind.as_str().to_string(),
            instance_id: Some(instance.id.clone()),
            executable_path: executable_path.clone(),
            server_url: server_url.clone(),
            provider_config: Some(instance.config.without_secret_refs()),
        };

        let acp_registry_launch = crate::host_store::secrets::run_blocking_inline(|| {
            resolve_acp_registry_launch_hint(&self.data_dir, &instance.config)
        });

        let runtime_launch = ResolvedProviderLaunch {
            spec: ProviderLaunchSpec {
                provider: instance.provider_kind.as_str().to_string(),
                instance_id: Some(instance.id.clone()),
                executable_path,
                server_url,
                provider_config: Some(instance.config.clone()),
            },
            runtime: ResolvedRuntimeContext {
                environment: hydrated.environment,
                server_password: hydrated.server_password,
                api_key: hydrated.api_key,
                data_dir: Some(self.data_dir.clone()),
                config_fingerprint: Some(fingerprint),
                secret_values: hydrated.secret_values,
                acp_registry_launch,
            },
        };

        Ok(ResolvedProviderInstance {
            instance_id: instance.id.clone(),
            display_name: instance.display_name.clone(),
            accent_color: instance.accent_color,
            enabled: instance.enabled,
            sanitized_spec,
            runtime_launch,
        })
    }

    /// Returns whether `instance_id` currently exists in the persisted provider instance table.
    fn exists(&self, instance_id: &str) -> bool {
        self.settings
            .current()
            .provider_instances
            .contains_key(instance_id)
    }

    /// Lists secret-free metadata for all configured provider instances without reading OS secrets.
    fn list_descriptors(&self) -> Vec<pamu_provider_api::ProviderInstanceDescriptor> {
        self.settings
            .current()
            .provider_instances
            .values()
            .map(|inst| pamu_provider_api::ProviderInstanceDescriptor {
                instance_id: inst.id.clone(),
                display_name: inst.display_name.clone(),
                provider: inst.provider_kind.as_str().to_string(),
                enabled: inst.enabled,
            })
            .collect()
    }

    /// Resolves secret-free pricing overrides and loopback endpoint status without reading OS secrets.
    fn resolve_pricing_policy(&self, instance_id: &str) -> Option<InstancePricingPolicy> {
        self.settings.with_current(|settings| {
            settings
                .provider_instances
                .get(instance_id)
                .map(InstancePricingPolicy::from_instance_config)
        })
    }

    /// Lists secret-free pricing policies across all configured instances without reading OS secrets.
    fn list_pricing_policies(&self) -> HashMap<String, InstancePricingPolicy> {
        self.settings.with_current(|settings| {
            settings
                .provider_instances
                .iter()
                .map(|(id, inst)| {
                    (
                        id.clone(),
                        InstancePricingPolicy::from_instance_config(inst),
                    )
                })
                .collect()
        })
    }
}

/// Hydrates ephemeral `AcpRegistryLaunchHint` from the local atomic ACP Registry cache when
/// `config` targets `AcpSourceKind::Registry`. Never triggers network I/O on the resolver path.
fn resolve_acp_registry_launch_hint(
    data_dir: &std::path::Path,
    config: &ProviderConfig,
) -> Option<pamu_provider_api::AcpRegistryLaunchHint> {
    let ProviderConfig::Acp(cfg) = config else {
        return None;
    };
    if cfg.source != pamu_provider_api::AcpSourceKind::Registry {
        return None;
    }
    let agent_id = cfg.agent_id.as_deref()?.trim();
    if agent_id.is_empty() {
        return None;
    }
    let entry =
        pamu_agent_runtime::AcpRegistryCache::in_data_dir(data_dir).find_cached_entry(agent_id)?;
    let executable_candidates = pamu_agent_runtime::registry_executable_candidates(&entry);
    let dist = cfg.distribution.or(entry.preferred_distribution);
    let (default_args, default_env) = match dist {
        Some(pamu_provider_api::AcpDistributionKind::Npx) if entry.distribution.npx.is_some() => {
            let npx = entry.distribution.npx.as_ref().expect("checked");
            (npx.args.clone(), npx.env.clone().into_iter().collect())
        }
        Some(pamu_provider_api::AcpDistributionKind::Uvx) if entry.distribution.uvx.is_some() => {
            let uvx = entry.distribution.uvx.as_ref().expect("checked");
            (uvx.args.clone(), uvx.env.clone().into_iter().collect())
        }
        Some(pamu_provider_api::AcpDistributionKind::Binary)
            if entry.distribution.binary.is_some() =>
        {
            let bin = entry.distribution.binary.as_ref().expect("checked");
            (bin.args.clone(), bin.env.clone().into_iter().collect())
        }
        _ => {
            if let Some(npx) = &entry.distribution.npx {
                (npx.args.clone(), npx.env.clone().into_iter().collect())
            } else if let Some(uvx) = &entry.distribution.uvx {
                (uvx.args.clone(), uvx.env.clone().into_iter().collect())
            } else if let Some(bin) = &entry.distribution.binary {
                (bin.args.clone(), bin.env.clone().into_iter().collect())
            } else {
                (Vec::new(), Vec::new())
            }
        }
    };
    Some(pamu_provider_api::AcpRegistryLaunchHint {
        executable_candidates,
        default_args,
        default_env,
    })
}

/// Controlled failure returned by provider instance persistence operations.
#[derive(Debug, PartialEq, Eq)]
pub struct ProviderInstanceStoreError {
    pub code: CommandFailureCode,
    pub message: String,
}

impl ProviderInstanceStoreError {
    /// Creates a structured store failure carrying a stable `CommandFailureCode` and message.
    pub(super) fn new(code: CommandFailureCode, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }

    /// Creates an invalid-configuration failure for provider instance validation errors.
    pub(super) fn invalid(message: impl Into<String>) -> Self {
        Self::new(CommandFailureCode::ProviderInstanceInvalid, message)
    }

    /// Creates a not-found failure for missing provider instance identifiers.
    pub(super) fn not_found(instance_id: &str) -> Self {
        Self::new(
            CommandFailureCode::ProviderInstanceNotFound,
            format!("找不到 Provider 实例：{instance_id}"),
        )
    }
}

impl From<SettingsError> for ProviderInstanceStoreError {
    /// Converts a `SettingsError` preserving its exact `CommandFailureCode`.
    fn from(error: SettingsError) -> Self {
        Self::new(error.code(), error.summary())
    }
}

impl From<SecretStoreError> for ProviderInstanceStoreError {
    /// Converts a `SecretStoreError` preserving its exact `CommandFailureCode` (including `CredentialVaultUnreadable`).
    fn from(error: SecretStoreError) -> Self {
        Self::new(error.code(), error.summary())
    }
}

impl From<SecretPatchError> for ProviderInstanceStoreError {
    /// Converts a shared secret patch validation or vault staging error into a provider store error.
    fn from(error: SecretPatchError) -> Self {
        match error {
            SecretPatchError::InvalidEnvVarName(name) => {
                Self::invalid(format!("环境变量名无效：{name}"))
            }
            SecretPatchError::InvalidHeaderName(name) => {
                Self::invalid(format!("HTTP 请求头名称无效：{name}"))
            }
            SecretPatchError::Store(err) => err.into(),
        }
    }
}

/// Creates a new provider instance, storing all sensitive fields in `InstanceSecretStore` in a
/// single atomic batch and rolling back minted vault entries if settings persistence fails.
pub fn create_instance(
    settings: &SettingsStore,
    secrets: &InstanceSecretStore,
    input: CreateProviderInstanceInput,
) -> Result<(ProviderInstanceConfig, HostConfigEffects), ProviderInstanceStoreError> {
    let (_, saved) = execute_two_store_mutation(
        settings,
        secrets,
        |snapshot| {
            if snapshot.provider_instances.len() >= MAX_PROVIDER_INSTANCES {
                return Err(SettingsError::InstanceLimitReached.into());
            }
            if input.config.provider_kind() != input.provider_kind {
                return Err(ProviderInstanceStoreError::invalid(
                    "Provider 实例配置与驱动类型不匹配",
                ));
            }
            let display_name = input.display_name.trim().to_string();
            let id = match input
                .id
                .as_deref()
                .map(str::trim)
                .filter(|value| !value.is_empty())
            {
                Some(explicit) => {
                    if !is_valid_instance_id(explicit) {
                        return Err(ProviderInstanceStoreError::invalid(
                            "Provider 实例 ID 格式无效",
                        ));
                    }
                    if snapshot.provider_instances.contains_key(explicit) {
                        return Err(ProviderInstanceStoreError::invalid(format!(
                            "Provider 实例 ID 已存在：{explicit}"
                        )));
                    }
                    explicit.to_string()
                }
                None => {
                    generate_instance_id(input.provider_kind.as_str(), &snapshot.provider_instances)
                }
            };

            let mut batch = SecretBatchPatch::default();
            let mut config = input.config.without_secret_refs();
            stage_provider_secret_patches(
                &mut config,
                input.api_key,
                input.server_password,
                &mut batch,
                &mut Vec::new(),
            )?;
            let environment =
                stage_env_patches(&[], input.environment, &mut batch, &mut Vec::new())?;
            let record = ProviderInstanceConfig {
                id,
                provider_kind: input.provider_kind,
                display_name,
                accent_color: input
                    .accent_color
                    .or_else(|| Some(input.provider_kind.default_accent_color())),
                enabled: input.enabled,
                builtin_default: false,
                environment,
                config,
                hidden_models: input
                    .hidden_models
                    .into_iter()
                    .map(|id| id.trim().to_string())
                    .collect(),
                favorite_models: input
                    .favorite_models
                    .into_iter()
                    .map(|id| id.trim().to_string())
                    .collect(),
                cost_multiplier_bps: input.cost_multiplier_bps,
                last_permission_mode: None,
                last_model_id: None,
                last_reasoning_effort: None,
            };
            validate_provider_instance_config(&record)
                .map_err(|err| ProviderInstanceStoreError::invalid(err.to_string()))?;
            Ok((batch, Vec::new(), record))
        },
        |current, _commit, record| {
            if current.provider_instances.len() >= MAX_PROVIDER_INSTANCES {
                return Err(SettingsError::InstanceLimitReached.into());
            }
            if current.provider_instances.contains_key(&record.id) {
                return Err(ProviderInstanceStoreError::invalid(format!(
                    "Provider 实例 ID 已存在：{}",
                    record.id
                )));
            }
            current
                .provider_instances
                .insert(record.id.clone(), record.clone());
            Ok(record)
        },
    )?;
    let effects = HostConfigEffects::default()
        .with_codex_watcher()
        .invalidate_instance(&saved.id);
    Ok((saved, effects))
}

/// Updates an existing provider instance with 3-state secret patch semantics (`Keep` / `Set` / `Clear`).
pub fn update_instance(
    settings: &SettingsStore,
    secrets: &InstanceSecretStore,
    input: UpdateProviderInstanceInput,
) -> Result<(ProviderInstanceConfig, HostConfigEffects), ProviderInstanceStoreError> {
    let (_, saved) = execute_two_store_mutation(
        settings,
        secrets,
        |snapshot| {
            let existing = snapshot
                .provider_instances
                .get(&input.id)
                .cloned()
                .ok_or_else(|| ProviderInstanceStoreError::not_found(&input.id))?;

            let mut batch = SecretBatchPatch::default();
            let mut obsolete_refs = Vec::new();
            let mut updated = existing.clone();
            if let Some(name) = input.display_name {
                updated.display_name = name.trim().to_string();
            }
            if let Some(accent) = input.accent_color {
                updated.accent_color = accent;
            }
            if let Some(enabled) = input.enabled {
                updated.enabled = enabled;
            }
            if let Some(hidden_models) = input.hidden_models {
                updated.hidden_models = hidden_models
                    .into_iter()
                    .map(|id| id.trim().to_string())
                    .collect();
            }
            if let Some(favorite_models) = input.favorite_models {
                updated.favorite_models = favorite_models
                    .into_iter()
                    .map(|id| id.trim().to_string())
                    .collect();
            }
            if let Some(multiplier) = input.cost_multiplier_bps {
                updated.cost_multiplier_bps = multiplier;
            }
            if let Some(incoming_config) = input.config {
                if incoming_config.provider_kind() != existing.provider_kind {
                    return Err(ProviderInstanceStoreError::invalid(
                        "不能更改已有实例的驱动类型",
                    ));
                }
                updated.config = preserve_provider_secret_refs(&existing.config, incoming_config);
            }
            stage_provider_secret_patches(
                &mut updated.config,
                input.api_key,
                input.server_password,
                &mut batch,
                &mut obsolete_refs,
            )?;
            if let Some(env_patches) = input.environment {
                updated.environment = stage_env_patches(
                    &existing.environment,
                    env_patches,
                    &mut batch,
                    &mut obsolete_refs,
                )?;
            }
            validate_provider_instance_config(&updated)
                .map_err(|err| ProviderInstanceStoreError::invalid(err.to_string()))?;
            Ok((batch, obsolete_refs, updated))
        },
        |current, _commit, mut updated| {
            let Some(latest) = current.provider_instances.get(&updated.id) else {
                return Err(ProviderInstanceStoreError::not_found(&updated.id));
            };
            // Preserve runtime-updated turn defaults that may have committed concurrently.
            updated.last_permission_mode = latest.last_permission_mode;
            updated.last_model_id = latest.last_model_id.clone();
            updated.last_reasoning_effort = latest.last_reasoning_effort.clone();
            current
                .provider_instances
                .insert(updated.id.clone(), updated.clone());
            Ok(updated)
        },
    )?;
    let effects = HostConfigEffects::default()
        .with_codex_watcher()
        .invalidate_instance(&saved.id);
    Ok((saved, effects))
}

/// Deletes any configured provider instance and removes all `sec_*` vault entries it owned.
pub fn delete_instance(
    settings: &SettingsStore,
    secrets: &InstanceSecretStore,
    instance_id: &str,
) -> Result<HostConfigEffects, ProviderInstanceStoreError> {
    execute_locked_settings_mutation(settings, || {
        let (_, owned_refs) =
            settings.try_update::<Vec<String>, ProviderInstanceStoreError>(|current| {
                let Some(existing) = current.provider_instances.get(instance_id) else {
                    return Err(ProviderInstanceStoreError::not_found(instance_id));
                };
                let owned = existing.owned_secret_refs();
                current.provider_instances.remove(instance_id);
                if current.default_provider_instance_id.as_deref() == Some(instance_id) {
                    current.default_provider_instance_id = current
                        .provider_instances
                        .values()
                        .find(|inst| inst.enabled)
                        .map(|inst| inst.id.clone());
                }
                Ok(owned)
            })?;
        let _ = secrets.delete_many(&owned_refs);
        Ok(HostConfigEffects::default()
            .with_codex_watcher()
            .invalidate_instance(instance_id))
    })
}

/// Persists or clears the default active provider instance identifier in `settings.json`.
pub fn set_default_instance(
    settings: &SettingsStore,
    instance_id: Option<String>,
) -> Result<(DesktopSettings, HostConfigEffects), ProviderInstanceStoreError> {
    execute_locked_settings_mutation(settings, || {
        let normalized = instance_id
            .as_deref()
            .map(str::trim)
            .filter(|v| !v.is_empty())
            .map(str::to_string);
        let (updated, ()) = settings.try_update::<(), ProviderInstanceStoreError>(|current| {
            if let Some(ref id) = normalized
                && !current.provider_instances.contains_key(id)
            {
                return Err(ProviderInstanceStoreError::not_found(id));
            }
            current.default_provider_instance_id = normalized.clone();
            Ok(())
        })?;
        let effects = match normalized {
            Some(id) => HostConfigEffects::default().invalidate_instance(id),
            None => HostConfigEffects::default().invalidate_all_catalogs(),
        };
        Ok((updated, effects))
    })
}
