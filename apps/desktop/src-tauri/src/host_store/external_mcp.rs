//! User-level external MCP configuration CRUD backed by `SettingsStore` (v1) + `InstanceSecretStore`
//! and the desktop host `DesktopExternalMcpResolver` implementation of `ExternalMcpResolver`.
//!
//! Enforces the 64-server upper bound with single-batch atomic vault writes and rollback of newly
//! minted `sec_*` entries, strict 1:1 `sec_*` ownership across create/update/clone/delete, and zero
//! plaintext exposure.

use std::sync::{Arc, OnceLock};

use pamu_agent_runtime::{
    CommandFailureCode, MAX_USER_EXTERNAL_MCP_SERVERS, extensions::NativeMcpImportConflictStrategy,
};
use pamu_provider_api::{
    CreateExternalMcpServerInput, ExternalMcpAuthConfig, ExternalMcpHeaderEntry,
    ExternalMcpResolveError, ExternalMcpResolver, ExternalMcpServerConfig,
    ExternalMcpTransportConfig, HydratedExternalMcpRemoteTransport, HydratedExternalMcpTransport,
    McpOAuthStatus, ResolvedExternalMcpServer, UpdateExternalMcpServerInput,
    validate_external_mcp_config,
};
use zeroize::Zeroizing;

use super::{
    external_mcp_patches::{
        generate_server_id, prune_missing_cloned_refs, resolve_new_server_id,
        stage_clone_transport_secrets, stage_transport_patch,
    },
    secret_patches::SecretPatchError,
    secrets::{
        InstanceSecretStore, SecretBatchPatch, SecretHydrator, SecretStoreError, push_unique_secret,
    },
    settings::{SettingsError, SettingsStore},
    transaction::{
        HostConfigEffects, MutationLockGuard, execute_locked_settings_mutation,
        execute_two_store_mutation, execute_two_store_mutation_locked, run_locked_host_mutation,
    },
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

impl From<SecretStoreError> for ExternalMcpStoreError {
    /// Converts a `SecretStoreError` preserving its exact `CommandFailureCode` (including `CredentialVaultUnreadable`).
    fn from(error: SecretStoreError) -> Self {
        Self::new(error.code(), error.summary())
    }
}

impl From<SecretPatchError> for ExternalMcpStoreError {
    /// Converts a shared secret patch validation or vault staging error into an external MCP error.
    fn from(error: SecretPatchError) -> Self {
        match error {
            SecretPatchError::InvalidEnvVarName(name) => Self::new(
                CommandFailureCode::ExternalMcpInvalidConfig,
                format!("环境变量名无效：{name}"),
            ),
            SecretPatchError::InvalidHeaderName(name) => Self::new(
                CommandFailureCode::ExternalMcpInvalidConfig,
                format!("HTTP 请求头名称无效：{name}"),
            ),
            SecretPatchError::Store(err) => err.into(),
        }
    }
}

/// Passive OAuth 2.1 status callback registered once `LocalMcpHost` initializes.
pub type OAuthStatusHook = Arc<dyn Fn(&str) -> Option<McpOAuthStatus> + Send + Sync>;

/// Callback returning active expanded secret values owned by runtime gateways for redaction.
pub type ExtraSecretsHook = Arc<dyn Fn() -> Vec<String> + Send + Sync>;

/// Host implementation of `ExternalMcpResolver` backed by `SettingsStore` and `InstanceSecretStore`.
/// Hydrates plaintext secrets strictly in memory inside `resolve_for_connection` and feeds active
/// secret values into global redaction via `collect_active_secret_values`.
pub struct DesktopExternalMcpResolver {
    settings: Arc<SettingsStore>,
    secrets: Arc<InstanceSecretStore>,
    oauth_status_hook: OnceLock<OAuthStatusHook>,
    extra_secrets_hook: OnceLock<ExtraSecretsHook>,
}

impl DesktopExternalMcpResolver {
    /// Creates an external MCP resolver bound directly to `settings` and `secrets`.
    pub fn new(settings: Arc<SettingsStore>, secrets: Arc<InstanceSecretStore>) -> Self {
        Self {
            settings,
            secrets,
            oauth_status_hook: OnceLock::new(),
            extra_secrets_hook: OnceLock::new(),
        }
    }

    /// Attaches a passive OAuth status lookup hook once `LocalMcpHost` is initialized.
    pub fn attach_oauth_status_hook(&self, hook: OAuthStatusHook) {
        let _ = self.oauth_status_hook.set(hook);
    }

    /// Attaches a gateway expanded-secret lookup hook once `LocalMcpHost` is initialized.
    pub fn attach_extra_secrets_hook(&self, hook: ExtraSecretsHook) {
        let _ = self.extra_secrets_hook.set(hook);
    }
}

impl ExternalMcpResolver for DesktopExternalMcpResolver {
    /// Lists all persisted user external MCP definitions without touching `InstanceSecretStore`.
    fn list_configs(&self) -> Vec<ExternalMcpServerConfig> {
        list_user_external_mcp_servers(&self.settings)
    }

    /// Hydrates plaintext credentials strictly in memory immediately before opening an upstream connection.
    fn resolve_for_connection(
        &self,
        server_id: &str,
    ) -> Result<ResolvedExternalMcpServer, ExternalMcpResolveError> {
        let current = self.settings.current();
        let config = current.external_mcp_servers.get(server_id).ok_or_else(|| {
            ExternalMcpResolveError::InvalidConfig(format!("找不到外部 MCP 服务：{server_id}"))
        })?;
        hydrate_server_config(config, &self.secrets)
    }

    /// Collects all non-empty secret values owned by persisted user external MCP configs for scrubbing,
    /// extracting individual `access_token` / `refresh_token` / `client_secret` tokens from OAuth blobs.
    /// Propagates vault read errors so log/stderr scrubbers fail closed instead of leaking unredacted text.
    fn collect_active_secret_values(&self) -> Result<Vec<String>, ExternalMcpResolveError> {
        let current = self.settings.current();
        let mut oauth_cred_refs = std::collections::HashSet::new();
        for server in current.external_mcp_servers.values() {
            if let ExternalMcpTransportConfig::StreamableHttp(remote)
            | ExternalMcpTransportConfig::Sse(remote) = &server.transport
                && let ExternalMcpAuthConfig::OAuth {
                    credentials_secret_ref: Some(cred_ref),
                    ..
                } = &remote.auth
            {
                oauth_cred_refs.insert(cred_ref.clone());
            }
        }
        let all_refs: Vec<String> = current
            .external_mcp_servers
            .values()
            .flat_map(ExternalMcpServerConfig::owned_secret_refs)
            .collect();
        let mut values = Vec::new();
        let mut seen: Vec<Zeroizing<String>> = Vec::new();
        let secret_map =
            super::secrets::run_blocking_inline(|| self.secrets.get_many(&all_refs))
                .map_err(|err| ExternalMcpResolveError::InvalidConfig(err.summary().to_string()))?;
        for (secret_ref, value) in secret_map {
            if oauth_cred_refs.contains(&secret_ref) {
                extract_oauth_blob_secret_tokens(&value, &mut seen, &mut values);
            } else {
                push_unique_secret(&mut seen, &mut values, value);
            }
        }
        if let Some(hook) = self.extra_secrets_hook.get() {
            for extra in hook() {
                push_unique_secret(&mut seen, &mut values, Zeroizing::new(extra));
            }
        }
        Ok(values)
    }

    /// Returns passive OAuth 2.1 sign-in status for user-managed OAuth external MCP servers.
    fn oauth_status(&self, server_id: &str) -> Option<McpOAuthStatus> {
        if let Some(hook) = self.oauth_status_hook.get() {
            return hook(server_id);
        }
        self.settings.with_current(|cfg| {
            let server = cfg.external_mcp_servers.get(server_id)?;
            if !server.uses_oauth() {
                return None;
            }
            let has_creds = match &server.transport {
                ExternalMcpTransportConfig::StreamableHttp(remote)
                | ExternalMcpTransportConfig::Sse(remote) => matches!(
                    remote.auth,
                    ExternalMcpAuthConfig::OAuth {
                        credentials_secret_ref: Some(_),
                        ..
                    }
                ),
                ExternalMcpTransportConfig::Stdio { .. } => false,
            };
            Some(if has_creds {
                McpOAuthStatus::SignedIn
            } else {
                McpOAuthStatus::SignedOut
            })
        })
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
/// in one atomic batch and rolling back newly minted `sec_*` entries if persistence fails.
pub fn create_user_external_mcp_server(
    settings: &SettingsStore,
    secrets: &InstanceSecretStore,
    input: CreateExternalMcpServerInput,
) -> Result<(ExternalMcpServerConfig, HostConfigEffects), ExternalMcpStoreError> {
    run_locked_host_mutation(settings, |mutation_guard| {
        create_user_external_mcp_server_locked(mutation_guard, settings, secrets, input)
    })
}

/// Inner create helper executed while the caller already holds a `MutationLockGuard`.
fn create_user_external_mcp_server_locked(
    mutation_guard: &MutationLockGuard<'_>,
    settings: &SettingsStore,
    secrets: &InstanceSecretStore,
    input: CreateExternalMcpServerInput,
) -> Result<(ExternalMcpServerConfig, HostConfigEffects), ExternalMcpStoreError> {
    let (_, saved) = execute_two_store_mutation_locked(
        mutation_guard,
        settings,
        secrets,
        |snapshot| {
            let name = input.name.trim().to_string();
            let id =
                resolve_new_server_id(input.id.as_deref(), &name, &snapshot.external_mcp_servers)?;

            let mut batch = SecretBatchPatch::default();
            let transport =
                stage_transport_patch(None, input.transport, &mut batch, &mut Vec::new())?;
            let record = ExternalMcpServerConfig {
                id,
                name,
                enabled: input.enabled,
                transport,
            };
            validate_external_mcp_config(&record).map_err(|err| {
                ExternalMcpStoreError::new(
                    CommandFailureCode::ExternalMcpInvalidConfig,
                    err.to_string(),
                )
            })?;
            Ok((batch, Vec::new(), record))
        },
        |current, _commit, record| {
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
            Ok(record)
        },
    )?;
    let effects = HostConfigEffects::default().notify_external_mcp(&saved.id);
    Ok((saved, effects))
}

/// Updates an existing user-level external MCP server with 3-state secret patch semantics and
/// invokes `on_committed` synchronously while holding `settings.lock_mutation()` so OAuth
/// revocation cannot race stale saves.
pub fn update_user_external_mcp_server(
    settings: &SettingsStore,
    secrets: &InstanceSecretStore,
    input: UpdateExternalMcpServerInput,
    on_committed: impl FnOnce(&str),
) -> Result<(ExternalMcpServerConfig, HostConfigEffects), ExternalMcpStoreError> {
    run_locked_host_mutation(settings, |mutation_guard| {
        let (saved, effects) =
            update_user_external_mcp_server_locked(mutation_guard, settings, secrets, input)?;
        on_committed(&saved.id);
        Ok((saved, effects))
    })
}

/// Inner update helper executed while the caller already holds a `MutationLockGuard`.
fn update_user_external_mcp_server_locked(
    mutation_guard: &MutationLockGuard<'_>,
    settings: &SettingsStore,
    secrets: &InstanceSecretStore,
    input: UpdateExternalMcpServerInput,
) -> Result<(ExternalMcpServerConfig, HostConfigEffects), ExternalMcpStoreError> {
    let (_, saved) = execute_two_store_mutation_locked(
        mutation_guard,
        settings,
        secrets,
        |snapshot| {
            let existing = snapshot
                .external_mcp_servers
                .get(&input.id)
                .cloned()
                .ok_or_else(|| {
                    ExternalMcpStoreError::new(
                        CommandFailureCode::ExternalMcpNotFound,
                        format!("找不到外部 MCP 服务：{}", input.id),
                    )
                })?;

            let mut batch = SecretBatchPatch::default();
            let mut obsolete = Vec::new();
            let mut updated = existing.clone();
            if let Some(name) = input.name {
                updated.name = name.trim().to_string();
            }
            if let Some(enabled) = input.enabled {
                updated.enabled = enabled;
            }
            if let Some(transport_input) = input.transport {
                updated.transport = stage_transport_patch(
                    Some(&existing.transport),
                    transport_input,
                    &mut batch,
                    &mut obsolete,
                )?;
            }
            validate_external_mcp_config(&updated).map_err(|err| {
                ExternalMcpStoreError::new(
                    CommandFailureCode::ExternalMcpInvalidConfig,
                    err.to_string(),
                )
            })?;
            Ok((batch, obsolete, updated))
        },
        |current, _commit, updated| {
            if !current.external_mcp_servers.contains_key(&updated.id) {
                return Err(ExternalMcpStoreError::new(
                    CommandFailureCode::ExternalMcpNotFound,
                    format!("找不到外部 MCP 服务：{}", updated.id),
                ));
            }
            current
                .external_mcp_servers
                .insert(updated.id.clone(), updated.clone());
            Ok(updated)
        },
    )?;
    let effects = HostConfigEffects::default().notify_external_mcp(&saved.id);
    Ok((saved, effects))
}

/// Imports a prepared native MCP server into user-level external MCP storage atomically under
/// `settings.lock_mutation()`, invoking `on_committed` synchronously when overwriting an existing entry.
pub fn import_user_external_mcp_server(
    settings: &SettingsStore,
    secrets: &InstanceSecretStore,
    input: CreateExternalMcpServerInput,
    conflict_strategy: NativeMcpImportConflictStrategy,
    on_committed: impl FnOnce(&str),
) -> Result<(ExternalMcpServerConfig, bool, HostConfigEffects), ExternalMcpStoreError> {
    run_locked_host_mutation(settings, |mutation_guard| {
        let target_name = input.name.trim().to_string();
        let snapshot = settings.current();
        let existing_same_name = snapshot
            .external_mcp_servers
            .values()
            .find(|srv| srv.name.eq_ignore_ascii_case(&target_name))
            .cloned();

        match existing_same_name {
            Some(existing) => match conflict_strategy {
                NativeMcpImportConflictStrategy::FailOnConflict => Err(ExternalMcpStoreError::new(
                    CommandFailureCode::ExternalMcpInvalidConfig,
                    format!("已存在同名外部 MCP 服务「{target_name}」，请重命名或选择覆盖已有配置"),
                )),
                NativeMcpImportConflictStrategy::OverwriteExisting => {
                    let (updated, effects) = update_user_external_mcp_server_locked(
                        mutation_guard,
                        settings,
                        secrets,
                        UpdateExternalMcpServerInput {
                            id: existing.id,
                            name: Some(target_name),
                            enabled: Some(input.enabled),
                            transport: Some(input.transport),
                        },
                    )?;
                    on_committed(&updated.id);
                    Ok((updated, true, effects))
                }
            },
            None => {
                let (created, effects) = create_user_external_mcp_server_locked(
                    mutation_guard,
                    settings,
                    secrets,
                    input,
                )?;
                Ok((created, false, effects))
            }
        }
    })
}

/// Clones an existing user-level external MCP server into a new entry with fresh 1:1 `sec_*` copies
/// written in a single atomic vault batch. Rolls back minted vault entries if persistence fails.
pub fn clone_user_external_mcp_server(
    settings: &SettingsStore,
    secrets: &InstanceSecretStore,
    server_id: &str,
    new_name: Option<String>,
) -> Result<(ExternalMcpServerConfig, HostConfigEffects), ExternalMcpStoreError> {
    let (_, saved) = execute_two_store_mutation(
        settings,
        secrets,
        |snapshot| {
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

            let mut batch = SecretBatchPatch::default();
            let record = ExternalMcpServerConfig {
                id: cloned_id,
                name: cloned_name,
                enabled: source.enabled,
                transport: stage_clone_transport_secrets(&source.transport, &mut batch)?,
            };
            validate_external_mcp_config(&record).map_err(|err| {
                ExternalMcpStoreError::new(
                    CommandFailureCode::ExternalMcpInvalidConfig,
                    err.to_string(),
                )
            })?;
            Ok((batch, Vec::new(), record))
        },
        |current, commit, mut record| {
            prune_missing_cloned_refs(&mut record.transport, &commit.missing_clone_dests);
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
            Ok(record)
        },
    )?;
    let effects = HostConfigEffects::default().notify_external_mcp(&saved.id);
    Ok((saved, effects))
}

/// Deletes a user-level external MCP server, removes all owned `sec_*` vault entries, and invokes
/// `on_committed` synchronously while holding `settings.lock_mutation()`.
pub fn delete_user_external_mcp_server(
    settings: &SettingsStore,
    secrets: &InstanceSecretStore,
    server_id: &str,
    on_committed: impl FnOnce(&str),
) -> Result<HostConfigEffects, ExternalMcpStoreError> {
    execute_locked_settings_mutation(settings, || {
        let (_, owned_refs) =
            settings.try_update::<Vec<String>, ExternalMcpStoreError>(|current| {
                let Some(existing) = current.external_mcp_servers.remove(server_id) else {
                    return Err(ExternalMcpStoreError::new(
                        CommandFailureCode::ExternalMcpNotFound,
                        format!("找不到外部 MCP 服务：{server_id}"),
                    ));
                };
                Ok(existing.owned_secret_refs())
            })?;
        let _ = secrets.delete_many(&owned_refs);
        on_committed(server_id);
        Ok(HostConfigEffects::default().notify_external_mcp(server_id))
    })
}

/// Hydrates sensitive env/header/auth fields for `config`, failing closed when any `sec_*` ref is missing.
fn hydrate_server_config(
    config: &ExternalMcpServerConfig,
    secrets: &InstanceSecretStore,
) -> Result<ResolvedExternalMcpServer, ExternalMcpResolveError> {
    let owned_refs = config.owned_secret_refs();
    let secret_map = super::secrets::run_blocking_inline(|| secrets.get_many(&owned_refs))
        .map_err(|err| ExternalMcpResolveError::InvalidConfig(err.summary().to_string()))?;
    let mut hydrator = SecretHydrator::new(&secret_map);
    let transport = match &config.transport {
        ExternalMcpTransportConfig::Stdio { command, args, env } => {
            let mut resolved_env = Vec::with_capacity(env.len());
            for entry in env {
                if entry.sensitive {
                    if let Some(val) = hydrator.lookup(entry.secret_ref.as_deref(), &entry.name) {
                        resolved_env.push(pamu_provider_api::HydratedMcpEnvEntry {
                            name: entry.name.clone(),
                            value: val,
                            sensitive: true,
                        });
                    }
                } else if let Some(val) = &entry.value {
                    resolved_env.push(pamu_provider_api::HydratedMcpEnvEntry {
                        name: entry.name.clone(),
                        value: val.clone(),
                        sensitive: false,
                    });
                }
            }
            HydratedExternalMcpTransport::Stdio {
                command: command.clone(),
                args: args.clone(),
                env: resolved_env,
            }
        }
        ExternalMcpTransportConfig::StreamableHttp(cfg) => {
            let remote = hydrate_remote_fields(&cfg.headers, &cfg.auth, &mut hydrator)?;
            HydratedExternalMcpTransport::StreamableHttp(HydratedExternalMcpRemoteTransport {
                url: cfg.url.clone(),
                headers: remote.headers,
                bearer_token: remote.bearer_token,
            })
        }
        ExternalMcpTransportConfig::Sse(cfg) => {
            let remote = hydrate_remote_fields(&cfg.headers, &cfg.auth, &mut hydrator)?;
            HydratedExternalMcpTransport::Sse(HydratedExternalMcpRemoteTransport {
                url: cfg.url.clone(),
                headers: remote.headers,
                bearer_token: remote.bearer_token,
            })
        }
    };

    let secret_values = hydrator.finish().map_err(|missing_fields| {
        let message = format!(
            "外部 MCP「{}」凭据缺失（{}），请在设置中重新填写凭据",
            config.name,
            missing_fields.join("、")
        );
        ExternalMcpResolveError::MissingCredentials {
            missing_fields,
            message,
        }
    })?;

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
    hydrator: &mut SecretHydrator<'_>,
) -> Result<HydratedRemoteFields, ExternalMcpResolveError> {
    let mut resolved_headers = Vec::with_capacity(headers.len());
    for entry in headers {
        if entry.sensitive {
            if let Some(val) = hydrator.lookup(entry.secret_ref.as_deref(), &entry.name) {
                resolved_headers.push((entry.name.clone(), val));
            }
        } else if let Some(val) = &entry.value {
            resolved_headers.push((entry.name.clone(), val.clone()));
        }
    }
    let bearer_token = match auth {
        ExternalMcpAuthConfig::Bearer {
            token_secret_ref: Some(secret_ref),
        } => hydrator.lookup(Some(secret_ref.as_str()), "Bearer Token"),
        ExternalMcpAuthConfig::None
        | ExternalMcpAuthConfig::CustomHeaders
        | ExternalMcpAuthConfig::OAuth { .. }
        | ExternalMcpAuthConfig::Bearer {
            token_secret_ref: None,
        } => None,
    };
    Ok(HydratedRemoteFields {
        headers: resolved_headers,
        bearer_token,
    })
}

/// Extracts individual secret tokens (`access_token`, `refresh_token`, `client_secret`) from a
/// JSON-serialized `StoredCredentials` OAuth vault entry so exact-value redaction catches live tokens.
fn extract_oauth_blob_secret_tokens(
    blob: &Zeroizing<String>,
    seen: &mut Vec<Zeroizing<String>>,
    values: &mut Vec<String>,
) {
    let Ok(parsed) = serde_json::from_str::<serde_json::Value>(blob.as_str()) else {
        push_unique_secret(seen, values, blob.clone());
        return;
    };
    let mut extracted = false;
    if let Some(obj) = parsed.as_object() {
        if let Some(secret) = obj.get("client_secret").and_then(serde_json::Value::as_str)
            && !secret.is_empty()
        {
            push_unique_secret(seen, values, Zeroizing::new(secret.to_string()));
            extracted = true;
        }
        if let Some(token_resp) = obj
            .get("token_response")
            .and_then(serde_json::Value::as_object)
        {
            for key in ["access_token", "refresh_token", "id_token"] {
                if let Some(tok) = token_resp.get(key).and_then(serde_json::Value::as_str)
                    && !tok.is_empty()
                {
                    push_unique_secret(seen, values, Zeroizing::new(tok.to_string()));
                    extracted = true;
                }
            }
        }
    }
    if !extracted {
        push_unique_secret(seen, values, blob.clone());
    }
}
