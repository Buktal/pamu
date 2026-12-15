//! Multi-instance provider management service, `DesktopInstanceResolver` implementation of
//! `ProviderInstanceResolver`, and host Tauri IPC commands for instance CRUD.
//!
//! Guarantees 1:1 `secretRef` ownership per instance, rollback of newly written secret files
//! if settings persistence fails, and zero plaintext secret exposure in settings or IPC responses.

use std::{
    path::PathBuf,
    sync::{Arc, OnceLock},
};

use pamu_agent_runtime::{
    AgentRuntime, CommandFailureCode,
    diagnostics::stage,
    model::{
        CreateProviderInstanceInput, MAX_PROVIDER_INSTANCES, ProviderDriverConfig,
        ProviderInstanceConfig, ProviderInstanceResolver, ProviderSettings,
        ResolvedProviderInstance, ResolvedRuntimeContext, UpdateProviderInstanceInput,
        compute_config_fingerprint, is_valid_instance_id, validate_provider_instance_config,
    },
};
use tauri::Manager;

use super::instance_patches::{
    apply_driver_secret_patches, apply_env_patches, generate_instance_id,
    preserve_driver_secret_refs,
};
use crate::{
    commands::{HostCommandError, HostResult, MainWindow},
    host_store::{
        secrets::{InstanceSecretStore, SecretHydrator, SecretStoreError},
        settings::{DesktopSettings, SettingsError, SettingsStore},
    },
};

/// Host implementation of `ProviderInstanceResolver` backed by `SettingsStore` + `InstanceSecretStore`.
/// Uses a `OnceLock` slot so `AgentRuntime` can open SQLite and pass version gates before `settings.json` commits.
pub struct DesktopInstanceResolver {
    data_dir: PathBuf,
    settings: Arc<OnceLock<Arc<SettingsStore>>>,
    secrets: Arc<InstanceSecretStore>,
}

impl DesktopInstanceResolver {
    /// Creates a deferred resolver whose `SettingsStore` slot is populated immediately after startup gates pass.
    pub fn new_deferred(
        data_dir: PathBuf,
        settings: Arc<OnceLock<Arc<SettingsStore>>>,
        secrets: Arc<InstanceSecretStore>,
    ) -> Self {
        Self {
            data_dir,
            settings,
            secrets,
        }
    }

    /// Creates an immediately ready resolver for standalone tests.
    #[cfg(test)]
    pub fn new_ready(
        data_dir: PathBuf,
        settings: Arc<SettingsStore>,
        secrets: Arc<InstanceSecretStore>,
    ) -> Self {
        let slot = Arc::new(OnceLock::new());
        let _ = slot.set(settings);
        Self {
            data_dir,
            settings: slot,
            secrets,
        }
    }

    /// Returns the bound `SettingsStore` once startup has committed.
    fn store(&self) -> Result<&Arc<SettingsStore>, String> {
        self.settings
            .get()
            .ok_or_else(|| "桌面设置尚未初始化".to_string())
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
    /// Collects all stored secret references referenced by an instance's environment and driver config.
    fn collect_instance_secret_refs(instance: &ProviderInstanceConfig) -> Vec<String> {
        let mut refs: Vec<String> = instance
            .environment
            .iter()
            .filter(|entry| entry.sensitive)
            .filter_map(|entry| entry.secret_ref.clone())
            .collect();
        match &instance.config {
            ProviderDriverConfig::Antigravity(cfg) => {
                if let Some(secret_ref) = &cfg.api_key_secret_ref {
                    refs.push(secret_ref.clone());
                }
            }
            ProviderDriverConfig::OpenCode(cfg) => {
                if let Some(secret_ref) = &cfg.server_password_secret_ref {
                    refs.push(secret_ref.clone());
                }
            }
            _ => {}
        }
        refs
    }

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
            ProviderDriverConfig::Antigravity(cfg) => {
                hydrator.lookup(cfg.api_key_secret_ref.as_deref(), "API Key")
            }
            _ => None,
        };
        let server_password = match &instance.config {
            ProviderDriverConfig::OpenCode(cfg) => {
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
    /// Resolves `instance_id` into secret-free metadata and in-memory hydrated runtime settings.
    fn resolve(&self, instance_id: &str) -> Result<ResolvedProviderInstance, String> {
        let store = self.store()?;
        let current = store.current();
        let instance = current
            .provider_instances
            .get(instance_id)
            .ok_or_else(|| format!("找不到 Provider 实例：{instance_id}"))?;

        let secret_refs = Self::collect_instance_secret_refs(instance);
        let secret_map = if secret_refs.is_empty() {
            std::collections::HashMap::new()
        } else {
            self.secrets
                .get_many(&secret_refs)
                .map_err(|err| err.summary().to_string())?
        };
        let hydrated = Self::hydrate_instance_secrets(instance, &secret_map)?;

        let fingerprint =
            compute_config_fingerprint(instance.driver, &instance.config, &instance.environment);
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

        let sanitized_settings = ProviderSettings {
            provider: instance.driver.as_str().to_string(),
            instance_id: Some(instance.id.clone()),
            executable_path: executable_path.clone(),
            server_url: server_url.clone(),
            driver_config: Some(instance.config.without_secret_refs()),
            runtime: ResolvedRuntimeContext::default(),
        };

        let acp_registry_launch =
            resolve_acp_registry_launch_hint(&self.data_dir, &instance.config);

        let runtime_settings = ProviderSettings {
            provider: instance.driver.as_str().to_string(),
            instance_id: Some(instance.id.clone()),
            executable_path,
            server_url,
            driver_config: Some(instance.config.clone()),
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
            sanitized_settings,
            runtime_settings,
        })
    }

    /// Returns whether `instance_id` currently exists in the persisted provider instance table.
    fn exists(&self, instance_id: &str) -> bool {
        self.store()
            .is_ok_and(|store| store.current().provider_instances.contains_key(instance_id))
    }

    /// Lists secret-free metadata for all configured provider instances without reading OS secrets.
    fn list_descriptors(&self) -> Vec<pamu_provider_api::ProviderInstanceDescriptor> {
        let Ok(store) = self.store() else {
            return Vec::new();
        };
        store
            .current()
            .provider_instances
            .values()
            .map(|inst| pamu_provider_api::ProviderInstanceDescriptor {
                instance_id: inst.id.clone(),
                display_name: inst.display_name.clone(),
                provider: inst.driver.as_str().to_string(),
                enabled: inst.enabled,
            })
            .collect()
    }
}

/// Hydrates ephemeral `AcpRegistryLaunchHint` from the local atomic ACP Registry cache when
/// `config` targets `AcpSourceKind::Registry`. Never triggers network I/O on the resolver path.
fn resolve_acp_registry_launch_hint(
    data_dir: &std::path::Path,
    config: &ProviderDriverConfig,
) -> Option<pamu_provider_api::AcpRegistryLaunchHint> {
    let ProviderDriverConfig::Acp(cfg) = config else {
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

/// Creates a new provider instance, storing any sensitive fields in `InstanceSecretStore`
/// and rolling back written secret files if settings validation or persistence fails.
pub fn create_instance(
    settings: &SettingsStore,
    secrets: &InstanceSecretStore,
    input: CreateProviderInstanceInput,
) -> Result<ProviderInstanceConfig, ProviderInstanceStoreError> {
    let _mutation_guard = settings.lock_mutation();
    let snapshot = settings.current();
    if snapshot.provider_instances.len() >= MAX_PROVIDER_INSTANCES {
        return Err(SettingsError::InstanceLimitReached.into());
    }
    if input.config.driver() != input.driver {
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
        None => generate_instance_id(input.driver.as_str(), &snapshot.provider_instances),
    };

    let mut newly_written_refs = Vec::new();
    let build_result = (|| -> Result<ProviderInstanceConfig, ProviderInstanceStoreError> {
        let mut config = input.config.without_secret_refs();
        apply_driver_secret_patches(
            &mut config,
            input.api_key,
            input.server_password,
            secrets,
            &mut newly_written_refs,
            &mut Vec::new(),
        )?;
        let environment = apply_env_patches(
            &[],
            input.environment,
            secrets,
            &mut newly_written_refs,
            &mut Vec::new(),
        )?;
        let record = ProviderInstanceConfig {
            id: id.clone(),
            driver: input.driver,
            display_name,
            accent_color: input
                .accent_color
                .or_else(|| Some(input.driver.default_accent_color())),
            enabled: input.enabled,
            builtin_default: false,
            environment,
            config,
            last_permission_mode: None,
            last_model_id: None,
            last_reasoning_effort: None,
        };
        validate_provider_instance_config(&record).map_err(ProviderInstanceStoreError::invalid)?;
        Ok(record)
    })();

    let record = match build_result {
        Ok(record) => record,
        Err(error) => {
            let _ = secrets.delete_many(&newly_written_refs);
            return Err(error);
        }
    };

    let persist =
        settings.try_update::<ProviderInstanceConfig, ProviderInstanceStoreError>(|current| {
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
            Ok(record.clone())
        });

    match persist {
        Ok((_, saved)) => Ok(saved),
        Err(error) => {
            let _ = secrets.delete_many(&newly_written_refs);
            Err(error)
        }
    }
}

/// Updates an existing provider instance with 3-state secret patch semantics (`Keep` / `Set` / `Clear`).
pub fn update_instance(
    settings: &SettingsStore,
    secrets: &InstanceSecretStore,
    input: UpdateProviderInstanceInput,
) -> Result<ProviderInstanceConfig, ProviderInstanceStoreError> {
    let _mutation_guard = settings.lock_mutation();
    let existing = settings
        .current()
        .provider_instances
        .get(&input.id)
        .cloned()
        .ok_or_else(|| ProviderInstanceStoreError::not_found(&input.id))?;

    let mut newly_written_refs = Vec::new();
    let mut obsolete_refs = Vec::new();

    let build_result = (|| -> Result<ProviderInstanceConfig, ProviderInstanceStoreError> {
        let mut next = existing.clone();
        if let Some(name) = input.display_name {
            next.display_name = name.trim().to_string();
        }
        if let Some(accent) = input.accent_color {
            next.accent_color = accent;
        }
        if let Some(enabled) = input.enabled {
            next.enabled = enabled;
        }
        if let Some(incoming_config) = input.config {
            if incoming_config.driver() != existing.driver {
                return Err(ProviderInstanceStoreError::invalid(
                    "不能更改已有实例的驱动类型",
                ));
            }
            next.config = preserve_driver_secret_refs(&existing.config, incoming_config);
        }
        apply_driver_secret_patches(
            &mut next.config,
            input.api_key,
            input.server_password,
            secrets,
            &mut newly_written_refs,
            &mut obsolete_refs,
        )?;
        if let Some(env_patches) = input.environment {
            next.environment = apply_env_patches(
                &existing.environment,
                env_patches,
                secrets,
                &mut newly_written_refs,
                &mut obsolete_refs,
            )?;
        }
        validate_provider_instance_config(&next).map_err(ProviderInstanceStoreError::invalid)?;
        Ok(next)
    })();

    let updated = match build_result {
        Ok(record) => record,
        Err(error) => {
            let _ = secrets.delete_many(&newly_written_refs);
            return Err(error);
        }
    };

    let mut updated = updated;
    let persist =
        settings.try_update::<ProviderInstanceConfig, ProviderInstanceStoreError>(|current| {
            let Some(latest) = current.provider_instances.get(&updated.id) else {
                return Err(ProviderInstanceStoreError::not_found(&updated.id));
            };
            // Preserve runtime-updated turn defaults that may have committed concurrently outside `lock_mutation`.
            updated.last_permission_mode = latest.last_permission_mode;
            updated.last_model_id = latest.last_model_id.clone();
            updated.last_reasoning_effort = latest.last_reasoning_effort.clone();
            current
                .provider_instances
                .insert(updated.id.clone(), updated.clone());
            Ok(updated.clone())
        });

    match persist {
        Ok((_, saved)) => {
            // Only remove replaced/cleared secret files after settings.json commits cleanly.
            let _ = secrets.delete_many(&obsolete_refs);
            Ok(saved)
        }
        Err(error) => {
            let _ = secrets.delete_many(&newly_written_refs);
            Err(error)
        }
    }
}

/// Deletes a non-default provider instance and cleans up all secret files owned by that instance.
pub fn delete_instance(
    settings: &SettingsStore,
    secrets: &InstanceSecretStore,
    instance_id: &str,
) -> Result<(), ProviderInstanceStoreError> {
    let _mutation_guard = settings.lock_mutation();
    let (_, owned_refs) =
        settings.try_update::<Vec<String>, ProviderInstanceStoreError>(|current| {
            let Some(existing) = current.provider_instances.get(instance_id) else {
                return Err(ProviderInstanceStoreError::not_found(instance_id));
            };
            if existing.builtin_default {
                return Err(ProviderInstanceStoreError::invalid(
                    "内置默认实例不可删除，可在设置中将其禁用",
                ));
            }
            let owned = existing.owned_secret_refs();
            current.provider_instances.remove(instance_id);
            if current.default_provider_instance_id.as_deref() == Some(instance_id) {
                current.default_provider_instance_id = None;
            }
            Ok(owned)
        })?;
    let _ = secrets.delete_many(&owned_refs);
    Ok(())
}

/// Creates a new provider instance, storing sensitive fields in `InstanceSecretStore`.
#[tauri::command]
pub async fn shell_create_provider_instance(
    main: MainWindow,
    input: CreateProviderInstanceInput,
) -> HostResult<ProviderInstanceConfig> {
    let app = main.app_handle();
    let settings = app.state::<Arc<SettingsStore>>();
    let secrets = app.state::<Arc<InstanceSecretStore>>();
    let created = create_instance(settings.inner(), secrets.inner(), input).map_err(|err| {
        HostCommandError::host_with_message(
            err.code,
            stage::PROVIDER,
            "创建 Provider 实例失败",
            err.message,
        )
    })?;
    app.state::<AgentRuntime>()
        .invalidate_provider_catalog(Some(&created.id))
        .await;
    Ok(created)
}

/// Updates an existing provider instance with 3-state secret handling and invalidates its catalog cache.
#[tauri::command]
pub async fn shell_update_provider_instance(
    main: MainWindow,
    input: UpdateProviderInstanceInput,
) -> HostResult<ProviderInstanceConfig> {
    let app = main.app_handle();
    let settings = app.state::<Arc<SettingsStore>>();
    let secrets = app.state::<Arc<InstanceSecretStore>>();
    let updated = update_instance(settings.inner(), secrets.inner(), input).map_err(|err| {
        HostCommandError::host_with_message(
            err.code,
            stage::PROVIDER,
            "更新 Provider 实例失败",
            err.message,
        )
    })?;
    app.state::<AgentRuntime>()
        .invalidate_provider_catalog(Some(&updated.id))
        .await;
    Ok(updated)
}

/// Deletes a custom provider instance, removes its owned secret files, and invalidates its catalog cache.
#[tauri::command]
pub async fn shell_delete_provider_instance(
    main: MainWindow,
    instance_id: String,
) -> HostResult<()> {
    let app = main.app_handle();
    let settings = app.state::<Arc<SettingsStore>>();
    let secrets = app.state::<Arc<InstanceSecretStore>>();
    delete_instance(settings.inner(), secrets.inner(), &instance_id).map_err(|err| {
        HostCommandError::host_with_message(
            err.code,
            stage::PROVIDER,
            "删除 Provider 实例失败",
            err.message,
        )
    })?;
    app.state::<AgentRuntime>()
        .invalidate_provider_catalog(Some(&instance_id))
        .await;
    Ok(())
}

/// Persists or clears the default active provider instance identifier in `settings.json`.
pub fn set_default_instance(
    settings: &SettingsStore,
    instance_id: Option<String>,
) -> Result<DesktopSettings, ProviderInstanceStoreError> {
    let _mutation_guard = settings.lock_mutation();
    let normalized = instance_id
        .as_deref()
        .map(str::trim)
        .filter(|v| !v.is_empty())
        .map(str::to_string);
    settings
        .try_update::<(), ProviderInstanceStoreError>(|current| {
            if let Some(ref id) = normalized
                && !current.provider_instances.contains_key(id)
            {
                return Err(ProviderInstanceStoreError::not_found(id));
            }
            current.default_provider_instance_id = normalized.clone();
            Ok(())
        })
        .map(|(updated, ())| updated)
}

/// Sets or clears the default active provider instance identifier in desktop settings.
#[tauri::command]
pub fn shell_set_default_provider_instance(
    main: MainWindow,
    instance_id: Option<String>,
) -> HostResult<DesktopSettings> {
    let settings = main.app_handle().state::<Arc<SettingsStore>>();
    set_default_instance(settings.inner(), instance_id).map_err(|err| {
        HostCommandError::host_with_message(
            err.code,
            stage::PROVIDER,
            "设置默认 Provider 实例失败",
            err.message,
        )
    })
}
