//! Storage opening, secret vault probing, and runtime provider adapters used during phase-1 startup.
//! Keeps version gating read-only until both `settings.json` and `agent.sqlite3` pass validation.

use std::{
    fs,
    path::{Path, PathBuf},
    sync::Arc,
};

use pamu_adapters::builtin_adapters;
use pamu_agent_runtime::{
    ManagedWorktreeRootsProvider, RuntimeBuilder, RuntimeServices, diagnostics, diagnostics::stage,
};
use tauri::{AppHandle, Manager, path::BaseDirectory};
use uuid::Uuid;

use crate::{
    host_store::{
        external_mcp::DesktopExternalMcpResolver,
        secrets::{InstanceSecretStore, SecretStoreError},
        settings::{PendingSettings, SettingsStore},
    },
    lifecycle::{
        native_failure::{
            LocalizedText, StartupStorageFailure, classify_host_io_open_failure,
            classify_runtime_open_failure, classify_settings_open_failure,
        },
        run_marker::RunMarker,
    },
    providers::{antigravity_auth, instances::DesktopInstanceResolver},
};

use super::state::HostStartupError;

/// SQLite filename storing local Pamu thread history and runtime metadata.
pub(crate) const DATABASE_FILE_NAME: &str = "agent.sqlite3";

/// Syntactically valid sentinel reference used to probe an existing `secrets.enc` without cloning secrets.
const VAULT_STARTUP_PROBE_REF: &str = "sec_00000000000000000000000000000000";

/// Core storage and runtime handles assembled before host service installation.
pub(super) type OpenedStorage = (
    Arc<SettingsStore>,
    Arc<InstanceSecretStore>,
    Arc<DesktopInstanceResolver>,
    Arc<DesktopExternalMcpResolver>,
    RuntimeServices,
);

/// Opened storage bundle augmented with the optional run marker and controlled vault error snapshot.
pub(super) struct OpenedStorageBundle {
    pub(super) settings: Arc<SettingsStore>,
    pub(super) secrets: Arc<InstanceSecretStore>,
    pub(super) resolver: Arc<DesktopInstanceResolver>,
    pub(super) external_mcp_resolver: Arc<DesktopExternalMcpResolver>,
    pub(super) services: RuntimeServices,
    pub(super) run_marker: Option<RunMarker>,
    pub(super) vault_error: Option<HostStartupError>,
}

/// Separates classified storage open failures from fatal host-path initialization failures.
pub(super) enum StartupStorageError {
    Storage {
        data_dir: PathBuf,
        failure: Box<StartupStorageFailure>,
    },
    Fatal(LocalizedText),
}

/// Dynamic `DisabledUserSkillsProvider` backed directly by the desktop host's live `SettingsStore`.
struct DesktopDisabledUserSkillsProvider {
    settings: Arc<SettingsStore>,
}

impl pamu_agent_runtime::DisabledUserSkillsProvider for DesktopDisabledUserSkillsProvider {
    /// Returns the currently disabled user-level skill names from live desktop settings.
    fn disabled_user_skills(&self) -> Vec<String> {
        self.settings.current().disabled_user_skills
    }
}

/// Dynamic `WorkspaceCommandRulesProvider` backed directly by the desktop host's live `SettingsStore`.
struct DesktopWorkspaceCommandRulesProvider {
    settings: Arc<SettingsStore>,
}

impl pamu_agent_runtime::WorkspaceCommandRulesProvider for DesktopWorkspaceCommandRulesProvider {
    /// Returns the active persisted allow/deny command rules for `repo_root_key` without locking disk.
    fn command_rules_for_repo(
        &self,
        repo_root_key: &str,
    ) -> Vec<pamu_agent_runtime::host_contracts::WorkspaceCommandRule> {
        self.settings.with_current(|settings| {
            settings
                .workspace_command_rules
                .get(repo_root_key)
                .cloned()
                .unwrap_or_default()
        })
    }
}

/// Dynamic `ManagedWorktreeRootsProvider` backed directly by the desktop host's live `SettingsStore`.
struct DesktopManagedWorktreeRootsProvider {
    settings: Arc<SettingsStore>,
}

impl ManagedWorktreeRootsProvider for DesktopManagedWorktreeRootsProvider {
    /// Returns the live deduplicated managed worktree roots (`[default, active?, ...previous]`).
    fn managed_worktree_roots(&self) -> Vec<PathBuf> {
        self.settings.managed_worktree_roots()
    }

    /// Returns the active root directory where newly created managed worktrees are placed.
    fn active_worktree_root(&self) -> Option<PathBuf> {
        Some(PathBuf::from(
            self.settings
                .managed_worktree_roots_info()
                .effective_directory,
        ))
    }
}

/// Probes whether an existing `secrets.enc` can be decrypted through the OS keyring without
/// cloning plaintext secrets out of the vault. Succeeds with zero keyring access when absent.
pub(crate) fn probe_secret_vault(secrets: &InstanceSecretStore) -> Result<(), SecretStoreError> {
    let probe = [VAULT_STARTUP_PROBE_REF.to_string()];
    secrets.get_many(&probe).map(|_| ())
}

/// Opens desktop settings, restricted secret store, and thread database, then records the run marker.
pub(super) fn open_storage(
    app: &AppHandle,
    run_id: Uuid,
) -> Result<OpenedStorageBundle, StartupStorageError> {
    let data = app.path().app_data_dir().map_err(|_| {
        StartupStorageError::Fatal(LocalizedText::new(
            "无法确定 Pamu 用户数据目录",
            "Could not resolve the Pamu user data directory.",
        ))
    })?;
    let bridge = app
        .path()
        .resolve("providers/claude-bridge.mjs", BaseDirectory::Resource)
        .map_err(|_| {
            StartupStorageError::Fatal(LocalizedText::new(
                "无法定位随安装包提供的 Provider 资源",
                "Could not locate bundled Provider resources.",
            ))
        })?;
    let ((settings, secrets, resolver, external_mcp_resolver, services), vault_error) =
        open_storage_at(&data, bridge, &app.config().identifier).map_err(|failure| {
            StartupStorageError::Storage {
                data_dir: data.clone(),
                failure: Box::new(failure),
            }
        })?;
    antigravity_auth::sweep_startup_temp_dirs(&data);

    let run_marker = match RunMarker::start(&data, run_id) {
        Ok(marker) => Some(marker),
        Err(_) => {
            diagnostics::failure(stage::STARTUP, "无法记录本次运行状态");
            None
        }
    };
    diagnostics::info(stage::STORAGE, "已打开用户设置与线程数据库");
    Ok(OpenedStorageBundle {
        settings,
        secrets,
        resolver,
        external_mcp_resolver,
        services,
        run_marker,
        vault_error,
    })
}

/// Inspects settings read-only, opens SQLite, commits pending settings quarantine, applies proxy,
/// and probes any existing encrypted vault for controlled keyring errors.
pub(in crate::lifecycle) fn open_storage_at(
    data: &Path,
    bridge: PathBuf,
    app_identifier: &str,
) -> Result<(OpenedStorage, Option<HostStartupError>), StartupStorageFailure> {
    let secrets = Arc::new(InstanceSecretStore::new(data, app_identifier));
    open_storage_at_with_secrets(data, bridge, secrets)
}

/// Shared implementation opening `settings.json`, `agent.sqlite3`, proxy credentials, and vault health
/// using a caller-constructed `InstanceSecretStore` seam.
pub(in crate::lifecycle) fn open_storage_at_with_secrets(
    data: &Path,
    bridge: PathBuf,
    secrets: Arc<InstanceSecretStore>,
) -> Result<(OpenedStorage, Option<HostStartupError>), StartupStorageFailure> {
    fs::create_dir_all(data).map_err(|err| {
        classify_host_io_open_failure(
            &err,
            LocalizedText::new(
                "无法创建 Pamu 用户数据目录",
                "Could not create the Pamu user data directory.",
            ),
        )
    })?;
    let pending_settings =
        PendingSettings::inspect(data).map_err(|error| classify_settings_open_failure(&error))?;
    let (settings, pending_commit) = pending_settings.into_uncommitted_store();
    let settings = Arc::new(settings);
    let resolver = Arc::new(DesktopInstanceResolver::new(
        data.to_path_buf(),
        settings.clone(),
        secrets.clone(),
    ));
    let external_mcp_resolver = Arc::new(DesktopExternalMcpResolver::new(
        settings.clone(),
        secrets.clone(),
    ));
    let services = RuntimeBuilder::new(data.join(DATABASE_FILE_NAME), builtin_adapters(bridge))
        .instance_resolver(resolver.clone())
        .external_mcp_resolver(external_mcp_resolver.clone())
        .disabled_user_skills_provider(Arc::new(DesktopDisabledUserSkillsProvider {
            settings: settings.clone(),
        }))
        .workspace_command_rules_provider(Arc::new(DesktopWorkspaceCommandRulesProvider {
            settings: settings.clone(),
        }))
        .worktree_roots_provider(Arc::new(DesktopManagedWorktreeRootsProvider {
            settings: settings.clone(),
        }))
        .build_services()
        .map_err(classify_runtime_open_failure)?;
    pending_commit
        .commit()
        .map_err(|error| classify_settings_open_failure(&error))?;

    let cache_dir = data.join("cache");
    pamu_platform::http::set_ca_bundle_cache_dir(cache_dir.clone());
    let (proxy_creds, vault_error) = resolve_startup_proxy_and_vault(&settings, &secrets);
    let proxy_cfg: pamu_platform::http::OutboundProxyConfig =
        settings.current().outbound_proxy.into();
    if let Err(detail) =
        pamu_platform::http::configure_outbound_proxy_with_credentials_and_cache_dir(
            proxy_cfg.clone(),
            proxy_creds.clone(),
            Some(&cache_dir),
        )
    {
        diagnostics::failure_with_detail(
            stage::HOST,
            "应用全局出站代理或自定义根证书配置失败",
            Some(detail.as_str()),
        );
        if proxy_cfg.custom_ca_cert_path.is_some() {
            let mut fallback = proxy_cfg;
            fallback.custom_ca_cert_path = None;
            let _ = pamu_platform::http::configure_outbound_proxy_with_credentials_and_cache_dir(
                fallback,
                proxy_creds,
                Some(&cache_dir),
            );
        }
    }
    Ok((
        (settings, secrets, resolver, external_mcp_resolver, services),
        vault_error,
    ))
}

/// Hydrates optional outbound proxy credentials and probes any existing `secrets.enc` vault,
/// recording a controlled `HostStartupError` instead of popping blocking OS dialogs on keyring errors.
fn resolve_startup_proxy_and_vault(
    settings: &SettingsStore,
    secrets: &InstanceSecretStore,
) -> (
    Option<pamu_platform::http::OutboundProxyCredentials>,
    Option<HostStartupError>,
) {
    let proxy_settings = settings.current().outbound_proxy;
    match crate::host_store::settings_patch::hydrate_outbound_proxy_credentials(
        &proxy_settings,
        secrets,
    ) {
        Ok(creds) => {
            let vault_error = match probe_secret_vault(secrets) {
                Ok(()) => None,
                Err(err) => {
                    let error_id = diagnostics::failure(stage::STORAGE, err.summary());
                    Some(HostStartupError::from_secret_store_error(&err, error_id))
                }
            };
            (creds, vault_error)
        }
        Err(err) => {
            let error_id =
                diagnostics::failure(stage::HOST, "读取出站代理凭据失败，暂以无密码模式启动");
            (
                None,
                Some(HostStartupError::from_secret_store_error(&err, error_id)),
            )
        }
    }
}
