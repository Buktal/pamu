//! User-level external MCP configuration CRUD backed by `SettingsStore` (v5) + `InstanceSecretStore`
//! and the desktop host `DesktopExternalMcpResolver` implementation of `ExternalMcpResolver`.
//!
//! Enforces the 64-server upper bound with transactional rollback of newly written `sec_*` files,
//! strict 1:1 `sec_*` ownership across create/update/clone/delete, and zero plaintext exposure.

use std::{
    collections::HashMap,
    sync::{Arc, OnceLock},
};

use pamu_agent_runtime::{CommandFailureCode, MAX_USER_EXTERNAL_MCP_SERVERS};
use pamu_provider_api::{
    CreateExternalMcpServerInput, ExternalMcpAuthConfig, ExternalMcpHeaderEntry,
    ExternalMcpResolver, ExternalMcpServerConfig, ExternalMcpTransportConfig,
    HydratedExternalMcpTransport, ResolvedExternalMcpServer, UpdateExternalMcpServerInput,
    validate_external_mcp_config,
};
use zeroize::Zeroizing;

use super::{
    external_mcp_patches::{
        apply_transport_patch, clone_transport_secrets, generate_server_id, resolve_new_server_id,
    },
    secrets::InstanceSecretStore,
    settings::{SettingsError, SettingsStore},
};

/// Controlled failure returned by user-level external MCP persistence operations.
#[derive(Debug, PartialEq, Eq)]
pub struct ExternalMcpStoreError {
    pub code: CommandFailureCode,
    pub message: String,
}

impl ExternalMcpStoreError {
    /// Creates a structured store failure carrying a stable `CommandFailureCode` and message.
    pub(super) fn new(code: CommandFailureCode, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }
}

impl From<SettingsError> for ExternalMcpStoreError {
    /// Converts a `SettingsError` preserving its exact `CommandFailureCode`.
    fn from(error: SettingsError) -> Self {
        Self::new(error.code(), error.summary())
    }
}

/// Host implementation of `ExternalMcpResolver` backed by `SettingsStore` and `InstanceSecretStore`.
/// Hydrates plaintext secrets strictly in memory inside `resolve_for_connection` and feeds active
/// secret values into global redaction via `collect_active_secret_values`.
pub struct DesktopExternalMcpResolver {
    settings: Arc<OnceLock<Arc<SettingsStore>>>,
    secrets: Arc<InstanceSecretStore>,
}

impl DesktopExternalMcpResolver {
    /// Creates a deferred resolver populated once desktop startup commits `SettingsStore`.
    pub fn new_deferred(
        settings: Arc<OnceLock<Arc<SettingsStore>>>,
        secrets: Arc<InstanceSecretStore>,
    ) -> Self {
        Self { settings, secrets }
    }

    /// Creates an immediately ready resolver for unit tests.
    #[cfg(test)]
    pub fn new_ready(settings: Arc<SettingsStore>, secrets: Arc<InstanceSecretStore>) -> Self {
        let slot = Arc::new(OnceLock::new());
        let _ = slot.set(settings);
        Self {
            settings: slot,
            secrets,
        }
    }

    /// Returns the committed `SettingsStore` reference once startup has finished.
    fn store(&self) -> Result<&Arc<SettingsStore>, String> {
        self.settings
            .get()
            .ok_or_else(|| "桌面设置尚未初始化".to_string())
    }
}

impl ExternalMcpResolver for DesktopExternalMcpResolver {
    /// Lists all persisted user external MCP definitions without touching `InstanceSecretStore`.
    fn list_configs(&self) -> Vec<ExternalMcpServerConfig> {
        self.store()
            .map(|store| list_user_external_mcp_servers(store))
            .unwrap_or_default()
    }

    /// Hydrates plaintext credentials strictly in memory immediately before opening an upstream connection.
    fn resolve_for_connection(&self, server_id: &str) -> Result<ResolvedExternalMcpServer, String> {
        let store = self.store()?;
        let current = store.current();
        let config = current
            .external_mcp_servers
            .get(server_id)
            .ok_or_else(|| format!("找不到外部 MCP 服务：{server_id}"))?;
        hydrate_server_config(config, &self.secrets)
    }

    /// Collects all non-empty secret values owned by persisted user external MCP configs for scrubbing.
    fn collect_active_secret_values(&self) -> Vec<String> {
        let Ok(store) = self.store() else {
            return Vec::new();
        };
        let current = store.current();
        let all_refs: Vec<String> = current
            .external_mcp_servers
            .values()
            .flat_map(ExternalMcpServerConfig::owned_secret_refs)
            .collect();
        let Ok(secret_map) = self.secrets.get_many(&all_refs) else {
            return Vec::new();
        };
        let mut values = Vec::new();
        let mut seen: Vec<Zeroizing<String>> = Vec::new();
        for value in secret_map.into_values() {
            if !value.is_empty() && !seen.contains(&value) {
                values.push(value.to_string());
                seen.push(value);
            }
        }
        values
    }
}

/// Lists all persisted secret-free user external MCP servers ordered deterministically by ID.
pub fn list_user_external_mcp_servers(settings: &SettingsStore) -> Vec<ExternalMcpServerConfig> {
    settings
        .current()
        .external_mcp_servers
        .into_values()
        .collect()
}

/// Creates a user-level external MCP server, storing sensitive values in `InstanceSecretStore`
/// and rolling back newly written `sec_*` files if the 64-server cap or validation fails.
pub fn create_user_external_mcp_server(
    settings: &SettingsStore,
    secrets: &InstanceSecretStore,
    input: CreateExternalMcpServerInput,
) -> Result<ExternalMcpServerConfig, ExternalMcpStoreError> {
    let _mutation_guard = settings.lock_mutation();
    let snapshot = settings.current();
    let name = input.name.trim().to_string();
    let id = resolve_new_server_id(input.id.as_deref(), &name, &snapshot.external_mcp_servers)?;

    let mut newly_written = Vec::new();
    let build_result = (|| -> Result<ExternalMcpServerConfig, ExternalMcpStoreError> {
        let transport = apply_transport_patch(
            None,
            input.transport,
            secrets,
            &mut newly_written,
            &mut Vec::new(),
        )?;
        let config = ExternalMcpServerConfig {
            id,
            name,
            enabled: input.enabled,
            transport,
        };
        validate_external_mcp_config(&config).map_err(|msg| {
            ExternalMcpStoreError::new(CommandFailureCode::ExternalMcpInvalidConfig, msg)
        })?;
        Ok(config)
    })();

    let record = match build_result {
        Ok(record) => record,
        Err(error) => {
            let _ = secrets.delete_many(&newly_written);
            return Err(error);
        }
    };

    let persist =
        settings.try_update::<ExternalMcpServerConfig, ExternalMcpStoreError>(|current| {
            if current.external_mcp_servers.len() >= MAX_USER_EXTERNAL_MCP_SERVERS {
                return Err(SettingsError::ExternalMcpLimitReached.into());
            }
            if current.external_mcp_servers.contains_key(&record.id) {
                return Err(ExternalMcpStoreError::new(
                    CommandFailureCode::ExternalMcpInvalidConfig,
                    format!("外部 MCP 服务 ID 已存在：{}", record.id),
                ));
            }
            current
                .external_mcp_servers
                .insert(record.id.clone(), record.clone());
            Ok(record.clone())
        });

    match persist {
        Ok((_, saved)) => Ok(saved),
        Err(error) => {
            let _ = secrets.delete_many(&newly_written);
            Err(error)
        }
    }
}

/// Updates an existing user-level external MCP server with 3-state secret patch semantics.
/// Rolls back newly written `sec_*` files on failure and deletes obsolete ones only after commit.
pub fn update_user_external_mcp_server(
    settings: &SettingsStore,
    secrets: &InstanceSecretStore,
    input: UpdateExternalMcpServerInput,
) -> Result<ExternalMcpServerConfig, ExternalMcpStoreError> {
    let _mutation_guard = settings.lock_mutation();
    let existing = settings
        .current()
        .external_mcp_servers
        .get(&input.id)
        .cloned()
        .ok_or_else(|| {
            ExternalMcpStoreError::new(
                CommandFailureCode::ExternalMcpNotFound,
                format!("找不到外部 MCP 服务：{}", input.id),
            )
        })?;

    let mut newly_written = Vec::new();
    let mut obsolete = Vec::new();

    let build_result = (|| -> Result<ExternalMcpServerConfig, ExternalMcpStoreError> {
        let mut next = existing.clone();
        if let Some(name) = input.name {
            next.name = name.trim().to_string();
        }
        if let Some(enabled) = input.enabled {
            next.enabled = enabled;
        }
        if let Some(transport_input) = input.transport {
            next.transport = apply_transport_patch(
                Some(&existing.transport),
                transport_input,
                secrets,
                &mut newly_written,
                &mut obsolete,
            )?;
        }
        validate_external_mcp_config(&next).map_err(|msg| {
            ExternalMcpStoreError::new(CommandFailureCode::ExternalMcpInvalidConfig, msg)
        })?;
        Ok(next)
    })();

    let updated = match build_result {
        Ok(record) => record,
        Err(error) => {
            let _ = secrets.delete_many(&newly_written);
            return Err(error);
        }
    };

    let persist =
        settings.try_update::<ExternalMcpServerConfig, ExternalMcpStoreError>(|current| {
            if !current.external_mcp_servers.contains_key(&updated.id) {
                return Err(ExternalMcpStoreError::new(
                    CommandFailureCode::ExternalMcpNotFound,
                    format!("找不到外部 MCP 服务：{}", updated.id),
                ));
            }
            current
                .external_mcp_servers
                .insert(updated.id.clone(), updated.clone());
            Ok(updated.clone())
        });

    match persist {
        Ok((_, saved)) => {
            let _ = secrets.delete_many(&obsolete);
            Ok(saved)
        }
        Err(error) => {
            let _ = secrets.delete_many(&newly_written);
            Err(error)
        }
    }
}

/// Clones an existing user-level external MCP server into a new entry with fresh 1:1 `sec_*` copies.
/// Rolls back all copied secret files if the 64-server cap or persistence fails.
pub fn clone_user_external_mcp_server(
    settings: &SettingsStore,
    secrets: &InstanceSecretStore,
    server_id: &str,
    new_name: Option<String>,
) -> Result<ExternalMcpServerConfig, ExternalMcpStoreError> {
    let _mutation_guard = settings.lock_mutation();
    let snapshot = settings.current();
    let source = snapshot
        .external_mcp_servers
        .get(server_id)
        .cloned()
        .ok_or_else(|| {
            ExternalMcpStoreError::new(
                CommandFailureCode::ExternalMcpNotFound,
                format!("找不到外部 MCP 服务：{server_id}"),
            )
        })?;

    let cloned_name = new_name
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| format!("{} Copy", source.name));
    let cloned_id = generate_server_id(&cloned_name, &snapshot.external_mcp_servers);

    let mut newly_written = Vec::new();
    let cloned_transport =
        match clone_transport_secrets(&source.transport, secrets, &mut newly_written) {
            Ok(transport) => transport,
            Err(error) => {
                let _ = secrets.delete_many(&newly_written);
                return Err(error);
            }
        };

    let record = ExternalMcpServerConfig {
        id: cloned_id,
        name: cloned_name,
        enabled: source.enabled,
        transport: cloned_transport,
    };
    if let Err(msg) = validate_external_mcp_config(&record) {
        let _ = secrets.delete_many(&newly_written);
        return Err(ExternalMcpStoreError::new(
            CommandFailureCode::ExternalMcpInvalidConfig,
            msg,
        ));
    }

    let persist =
        settings.try_update::<ExternalMcpServerConfig, ExternalMcpStoreError>(|current| {
            if current.external_mcp_servers.len() >= MAX_USER_EXTERNAL_MCP_SERVERS {
                return Err(SettingsError::ExternalMcpLimitReached.into());
            }
            if current.external_mcp_servers.contains_key(&record.id) {
                return Err(ExternalMcpStoreError::new(
                    CommandFailureCode::ExternalMcpInvalidConfig,
                    format!("外部 MCP 服务 ID 已存在：{}", record.id),
                ));
            }
            current
                .external_mcp_servers
                .insert(record.id.clone(), record.clone());
            Ok(record.clone())
        });

    match persist {
        Ok((_, saved)) => Ok(saved),
        Err(error) => {
            let _ = secrets.delete_many(&newly_written);
            Err(error)
        }
    }
}

/// Deletes a user-level external MCP server and removes all `sec_*` secret files it owned.
pub fn delete_user_external_mcp_server(
    settings: &SettingsStore,
    secrets: &InstanceSecretStore,
    server_id: &str,
) -> Result<(), ExternalMcpStoreError> {
    let _mutation_guard = settings.lock_mutation();
    let (_, owned_refs) = settings.try_update::<Vec<String>, ExternalMcpStoreError>(|current| {
        let Some(existing) = current.external_mcp_servers.remove(server_id) else {
            return Err(ExternalMcpStoreError::new(
                CommandFailureCode::ExternalMcpNotFound,
                format!("找不到外部 MCP 服务：{server_id}"),
            ));
        };
        Ok(existing.owned_secret_refs())
    })?;
    let _ = secrets.delete_many(&owned_refs);
    Ok(())
}

/// Hydrates all secret references of `config` into an in-memory `ResolvedExternalMcpServer`.
fn hydrate_server_config(
    config: &ExternalMcpServerConfig,
    secrets: &InstanceSecretStore,
) -> Result<ResolvedExternalMcpServer, String> {
    let secret_map = secrets
        .get_many(&config.owned_secret_refs())
        .map_err(|err| err.summary().to_string())?;
    let mut secret_values = Vec::new();
    let transport = match &config.transport {
        ExternalMcpTransportConfig::Stdio {
            command,
            args,
            cwd,
            env,
        } => {
            let mut resolved_env = Vec::with_capacity(env.len());
            for entry in env {
                if entry.sensitive {
                    if let Some(secret_ref) = entry.secret_ref.as_deref()
                        && let Some(val) = secret_map.get(secret_ref)
                    {
                        if !val.is_empty() {
                            secret_values.push((**val).clone());
                        }
                        resolved_env.push((entry.name.clone(), (**val).clone()));
                    }
                } else if let Some(val) = &entry.value {
                    resolved_env.push((entry.name.clone(), val.clone()));
                }
            }
            HydratedExternalMcpTransport::Stdio {
                command: command.clone(),
                args: args.clone(),
                cwd: cwd.clone(),
                env: resolved_env,
            }
        }
        ExternalMcpTransportConfig::StreamableHttp { url, headers, auth } => {
            let remote = hydrate_remote_fields(headers, auth, &secret_map, &mut secret_values)?;
            HydratedExternalMcpTransport::StreamableHttp {
                url: url.clone(),
                headers: remote.headers,
                bearer_token: remote.bearer_token,
            }
        }
        ExternalMcpTransportConfig::Sse { url, headers, auth } => {
            let remote = hydrate_remote_fields(headers, auth, &secret_map, &mut secret_values)?;
            HydratedExternalMcpTransport::Sse {
                url: url.clone(),
                headers: remote.headers,
                bearer_token: remote.bearer_token,
            }
        }
    };

    Ok(ResolvedExternalMcpServer {
        id: config.id.clone(),
        name: config.name.clone(),
        enabled: config.enabled,
        transport,
        secret_values,
    })
}

/// Hydrated headers and optional Bearer token extracted for a remote external MCP transport.
struct HydratedRemoteFields {
    headers: Vec<(String, String)>,
    bearer_token: Option<String>,
}

/// Hydrates sensitive HTTP headers and optional Bearer token for Streamable HTTP / SSE transports.
fn hydrate_remote_fields(
    headers: &[ExternalMcpHeaderEntry],
    auth: &ExternalMcpAuthConfig,
    secret_map: &HashMap<String, Zeroizing<String>>,
    secret_values: &mut Vec<String>,
) -> Result<HydratedRemoteFields, String> {
    let mut resolved_headers = Vec::with_capacity(headers.len());
    for entry in headers {
        if entry.sensitive {
            if let Some(secret_ref) = entry.secret_ref.as_deref()
                && let Some(val) = secret_map.get(secret_ref)
            {
                if !val.is_empty() {
                    secret_values.push((**val).clone());
                }
                resolved_headers.push((entry.name.clone(), (**val).clone()));
            }
        } else if let Some(val) = &entry.value {
            resolved_headers.push((entry.name.clone(), val.clone()));
        }
    }
    let bearer_token = match auth {
        ExternalMcpAuthConfig::Bearer {
            token_secret_ref: Some(secret_ref),
        } => {
            let val = secret_map.get(secret_ref);
            if let Some(token) = val
                && !token.is_empty()
            {
                secret_values.push((**token).clone());
            }
            val.map(|token| (**token).clone())
        }
        ExternalMcpAuthConfig::None
        | ExternalMcpAuthConfig::CustomHeaders
        | ExternalMcpAuthConfig::Bearer {
            token_secret_ref: None,
        } => None,
        ExternalMcpAuthConfig::OAuth2 { .. } => {
            return Err("当前版本暂不支持外部 MCP OAuth2 认证".into());
        }
    };
    Ok(HydratedRemoteFields {
        headers: resolved_headers,
        bearer_token,
    })
}
