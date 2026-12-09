//! High-level Agent Marketplace coordinator combining official ACP Registry caching,
//! bounded 6-way concurrent local/remote probing, pre-execution action planning, and
//! unified serial installer queue scheduling with post-upgrade conflict verification.

use std::{
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};

use pamu_agent_runtime::{
    AcpRegistryCache, AgentRuntime, current_epoch_ms,
    host_contracts::{
        ACP_REGISTRY_FETCH_TIMEOUT_MS, ACP_REGISTRY_MAX_BYTES, ACP_REGISTRY_URL, AcpRegistryEntry,
        BuiltinDriver, DesktopSettings, InstallAction, InstallExecutionPreview, InstallSourceKind,
        InstallTaskHandle, MarketplaceAgentEntry, MarketplaceCatalogSnapshot, MarketplaceOrigin,
        MarketplaceVersionState,
    },
    registry_executable_candidates,
};
use pamu_provider_api::{
    AcpDistributionKind, AcpSourceKind, ProviderDriverConfig, ProviderDriverKind,
};
use tauri::{AppHandle, Manager};

use crate::{
    host_store::settings::SettingsStore,
    providers::installer::{
        InstallerManager,
        channels::TargetPlatform,
        queue::{
            CustomInstallRequest, CustomPostSuccessHook, CustomPostSuccessOutcome,
            ResolvedExecution,
        },
    },
};

use super::{
    actions::{
        PlannedMarketplaceAction, collect_prerequisites_for_action, evaluate_post_upgrade_conflict,
        plan_builtin_action, plan_registry_action, recommended_action_for,
        resolve_configured_binary_override, supports_safe_auto_uninstall,
    },
    discovery::{AgentDiscoveryResult, DiscoveryTarget, discover_agent_locations},
    version::{
        CachedAgentProbe, LocalVersionProbe, MarketplaceProbeCoordinator, evaluate_version_state,
        fetch_builtin_latest_version, probe_local_cli_version,
    },
};

/// Ordered list of the five first-class built-in providers displayed in the Agent Marketplace.
pub(crate) const BUILTIN_MARKETPLACE_DRIVERS: &[BuiltinDriver] = &[
    BuiltinDriver::Claude,
    BuiltinDriver::Codex,
    BuiltinDriver::Antigravity,
    BuiltinDriver::OpenCode,
    BuiltinDriver::Pi,
];

/// Tauri managed state holding the shared 10-minute probe cache, 6-concurrency semaphore,
/// and reusable HTTP client for marketplace operations.
#[derive(Clone)]
pub struct MarketplaceManager {
    coordinator: MarketplaceProbeCoordinator,
    http_client: reqwest::Client,
}

impl Default for MarketplaceManager {
    fn default() -> Self {
        let http_client = reqwest::Client::builder()
            .timeout(Duration::from_millis(ACP_REGISTRY_FETCH_TIMEOUT_MS))
            .user_agent(concat!("Pamu/", env!("CARGO_PKG_VERSION")))
            .build()
            .unwrap_or_else(|_| reqwest::Client::new());
        Self {
            coordinator: MarketplaceProbeCoordinator::default(),
            http_client,
        }
    }
}

impl MarketplaceManager {
    /// Invalidates cached version probes for one agent (or all agents when `agent_id` is `None`).
    pub fn invalidate_probe_cache(&self, agent_id: Option<&str>) {
        self.coordinator.invalidate(agent_id);
    }

    /// Fetches the official ACP Registry bytes with a 15-second timeout and strict 1 MiB streaming cap.
    pub async fn fetch_registry_bytes(&self, url: &str) -> Result<Vec<u8>, String> {
        let mut response = self
            .http_client
            .get(url)
            .send()
            .await
            .map_err(|err| format!("拉取官方 ACP Registry 失败：{err}"))?;

        if !response.status().is_success() {
            return Err(format!(
                "官方 ACP Registry 返回异常状态码：HTTP {}",
                response.status().as_u16()
            ));
        }
        if let Some(len) = response.content_length()
            && len > ACP_REGISTRY_MAX_BYTES as u64
        {
            return Err(format!(
                "官方 ACP Registry 响应体超过 1 MiB 上限（声明 {len} 字节）"
            ));
        }

        let mut body = Vec::new();
        while let Some(chunk) = response
            .chunk()
            .await
            .map_err(|err| format!("读取官方 ACP Registry 响应失败：{err}"))?
        {
            if body.len().saturating_add(chunk.len()) > ACP_REGISTRY_MAX_BYTES {
                return Err("官方 ACP Registry 响应体超过 1 MiB 上限".into());
            }
            body.extend_from_slice(&chunk);
        }
        Ok(body)
    }

    /// Loads the complete marketplace catalog, running bounded 6-way concurrent discovery & version probes.
    pub async fn list_catalog(
        &self,
        data_dir: &Path,
        settings: &DesktopSettings,
        force_refresh: bool,
    ) -> MarketplaceCatalogSnapshot {
        let cache = AcpRegistryCache::in_data_dir(data_dir);
        let http = self.clone();
        let loaded = cache
            .load_or_refresh(force_refresh, current_epoch_ms(), move || async move {
                http.fetch_registry_bytes(ACP_REGISTRY_URL).await
            })
            .await;

        let mut handles =
            Vec::with_capacity(BUILTIN_MARKETPLACE_DRIVERS.len() + loaded.entries.len());

        for &driver in BUILTIN_MARKETPLACE_DRIVERS {
            let manager = self.clone();
            let dir = data_dir.to_path_buf();
            let settings_clone = settings.clone();
            handles.push(tokio::spawn(async move {
                manager
                    .build_builtin_entry(driver, &dir, &settings_clone, force_refresh)
                    .await
            }));
        }

        for entry in loaded.entries {
            let manager = self.clone();
            let dir = data_dir.to_path_buf();
            let settings_clone = settings.clone();
            handles.push(tokio::spawn(async move {
                manager
                    .build_registry_entry(entry, &dir, &settings_clone, force_refresh)
                    .await
            }));
        }

        let mut entries = Vec::with_capacity(handles.len());
        for handle in handles {
            if let Ok(entry) = handle.await {
                entries.push(entry);
            }
        }

        MarketplaceCatalogSnapshot {
            entries,
            registry_version: loaded.registry_version,
            fetched_at_ms: loaded.fetched_at_ms,
            stale_offline: loaded.stale_offline,
            registry_error: loaded.registry_error,
            skipped_malformed_count: loaded.skipped_malformed_count,
            deduped_builtin_count: loaded.deduped_builtin_count,
        }
    }

    /// Force-refreshes discovery, version comparison, and conflict state for a single agent.
    pub async fn refresh_single_agent(
        &self,
        agent_id: &str,
        data_dir: &Path,
        settings: &DesktopSettings,
    ) -> Result<MarketplaceAgentEntry, String> {
        let trimmed = agent_id.trim();
        self.coordinator.invalidate(Some(trimmed));
        if let Ok(driver) = BuiltinDriver::parse(trimmed) {
            return Ok(self
                .build_builtin_entry(driver, data_dir, settings, true)
                .await);
        }
        let cache = AcpRegistryCache::in_data_dir(data_dir);
        let entry = cache
            .find_cached_entry(trimmed)
            .ok_or_else(|| format!("智能体市场中未找到条目：{trimmed}"))?;
        Ok(self
            .build_registry_entry(entry, data_dir, settings, true)
            .await)
    }

    /// Builds a read-only pre-execution preview and optional runnable command for `agent_id`.
    pub async fn plan_action(
        &self,
        agent_id: &str,
        action: InstallAction,
        instance_id: Option<&str>,
        data_dir: &Path,
        settings: &DesktopSettings,
    ) -> Result<
        (
            PlannedMarketplaceAction,
            DiscoveryTarget,
            AgentDiscoveryResult,
        ),
        String,
    > {
        let trimmed = agent_id.trim();
        let platform = TargetPlatform::current();

        if let Ok(driver) = BuiltinDriver::parse(trimmed) {
            let target = builtin_discovery_target(driver);
            let override_bin =
                resolve_configured_binary_override(settings, Some(driver), instance_id);
            let target_clone = target.clone();
            let discovery = tokio::task::spawn_blocking(move || {
                discover_agent_locations(&target_clone, override_bin.as_deref())
            })
            .await
            .map_err(|err| format!("发现本机 CLI 失败：{err}"))?;

            let needs_node_npm = match action {
                InstallAction::Install => driver == BuiltinDriver::Pi,
                InstallAction::Upgrade => matches!(
                    discovery.primary_source,
                    InstallSourceKind::NpmGlobal | InstallSourceKind::PnpmGlobal
                ),
                InstallAction::Uninstall => false,
            };
            let prereqs = collect_prerequisites_for_action(needs_node_npm, false, platform).await;
            let planned = plan_builtin_action(driver, action, &discovery, prereqs, platform);
            return Ok((planned, target, discovery));
        }

        let cache = AcpRegistryCache::in_data_dir(data_dir);
        let entry = cache
            .find_cached_entry(trimmed)
            .ok_or_else(|| format!("智能体市场中未找到条目：{trimmed}"))?;
        let target = registry_discovery_target(&entry);
        let override_bin = resolve_configured_binary_override(settings, None, instance_id);
        let target_clone = target.clone();
        let discovery = tokio::task::spawn_blocking(move || {
            discover_agent_locations(&target_clone, override_bin.as_deref())
        })
        .await
        .map_err(|err| format!("发现本机 CLI 失败：{err}"))?;

        let needs_node_npm = match action {
            InstallAction::Install => {
                entry.preferred_distribution == Some(AcpDistributionKind::Npx)
            }
            InstallAction::Upgrade => matches!(
                discovery.primary_source,
                InstallSourceKind::NpmGlobal | InstallSourceKind::PnpmGlobal
            ),
            InstallAction::Uninstall => false,
        };
        let needs_uv = match action {
            InstallAction::Install => {
                entry.preferred_distribution == Some(AcpDistributionKind::Uvx)
            }
            InstallAction::Upgrade => discovery.primary_source == InstallSourceKind::UvTool,
            InstallAction::Uninstall => false,
        };
        let prereqs = collect_prerequisites_for_action(needs_node_npm, needs_uv, platform).await;
        let planned = plan_registry_action(&entry, action, &discovery, prereqs, platform);
        Ok((planned, target, discovery))
    }
}

/// Context bundled for constructing the post-success marketplace hook without wide parameter lists.
struct PostSuccessHookContext {
    app: AppHandle,
    data_dir: PathBuf,
    agent_id: String,
    target: DiscoveryTarget,
    instance_id: Option<String>,
    action: InstallAction,
    before_version: Option<String>,
}

/// Maps a non-executable preview into the structured failure code and error reason.
fn map_non_executable_error(
    action: InstallAction,
    preview: &InstallExecutionPreview,
) -> (pamu_agent_runtime::CommandFailureCode, String) {
    let code = if preview.prerequisites.iter().any(|p| !p.available) {
        pamu_agent_runtime::CommandFailureCode::MarketplacePrerequisiteMissing
    } else if action == InstallAction::Uninstall {
        pamu_agent_runtime::CommandFailureCode::MarketplaceUninstallUnsupported
    } else {
        pamu_agent_runtime::CommandFailureCode::ProviderInstallFailed
    };
    let detail = preview
        .manual_guidance
        .as_ref()
        .map(|g| g.reason.clone())
        .unwrap_or_else(|| preview.environment_note.clone());
    (code, detail)
}

/// Probes the current CLI version before an upgrade so post-upgrade shadowing conflicts can be detected.
async fn capture_before_upgrade_version(
    action: InstallAction,
    discovery: &AgentDiscoveryResult,
    target: &DiscoveryTarget,
    data_dir: &Path,
) -> Option<String> {
    if action != InstallAction::Upgrade {
        return None;
    }
    let bin = discovery.primary_bin_path.as_deref()?;
    match probe_local_cli_version(Path::new(bin), target.builtin, Some(data_dir)).await {
        LocalVersionProbe::FoundSemver(ver) => Some(ver),
        _ => None,
    }
}

impl MarketplaceManager {
    /// Enqueues a verified marketplace install, upgrade, or safe uninstall task onto `InstallerManager`.
    pub async fn start_action(
        &self,
        app: &AppHandle,
        installer: &InstallerManager,
        agent_id: &str,
        action: InstallAction,
        instance_id: Option<String>,
    ) -> Result<InstallTaskHandle, (pamu_agent_runtime::CommandFailureCode, String)> {
        let data_dir = app.path().app_data_dir().map_err(|err| {
            (
                pamu_agent_runtime::CommandFailureCode::HostCommandFailed,
                format!("无法获取用户数据目录：{err}"),
            )
        })?;
        let settings = app
            .try_state::<Arc<SettingsStore>>()
            .map(|s| s.current())
            .unwrap_or_default();

        let (planned, target, discovery) = self
            .plan_action(
                agent_id,
                action,
                instance_id.as_deref(),
                &data_dir,
                &settings,
            )
            .await
            .map_err(|msg| {
                (
                    pamu_agent_runtime::CommandFailureCode::MarketplaceAgentNotFound,
                    msg,
                )
            })?;

        if !planned.preview.can_execute {
            return Err(map_non_executable_error(action, &planned.preview));
        }
        let Some(command_spec) = planned.command else {
            return Err((
                pamu_agent_runtime::CommandFailureCode::ProviderInstallFailed,
                planned.preview.environment_note,
            ));
        };

        let before_version =
            capture_before_upgrade_version(action, &discovery, &target, &data_dir).await;
        let driver_str = target
            .builtin
            .map(|b| b.as_str().to_string())
            .unwrap_or_else(|| "acp".to_string());
        let post_hook = self.build_post_success_hook(PostSuccessHookContext {
            app: app.clone(),
            data_dir,
            agent_id: agent_id.trim().to_string(),
            target,
            instance_id: instance_id.clone(),
            action,
            before_version,
        });

        installer
            .enqueue_marketplace_task(
                app,
                CustomInstallRequest {
                    driver: driver_str,
                    target_id: agent_id.trim().to_string(),
                    display_name: planned.preview.display_name,
                    instance_id,
                    action,
                    execution: ResolvedExecution::Run(command_spec),
                    post_success: Some(post_hook),
                },
            )
            .map_err(|msg| {
                (
                    pamu_agent_runtime::CommandFailureCode::ProviderInstallFailed,
                    msg,
                )
            })
    }

    /// Builds the post-success hook that invalidates caches, re-probes version/conflicts,
    /// and flags upgrade shadowing when `PATH` still resolves an older duplicate binary.
    fn build_post_success_hook(&self, ctx: PostSuccessHookContext) -> CustomPostSuccessHook {
        let manager = self.clone();
        Arc::new(move || {
            let app = ctx.app.clone();
            let data_dir = ctx.data_dir.clone();
            let agent_id = ctx.agent_id.clone();
            let target = ctx.target.clone();
            let instance_id = ctx.instance_id.clone();
            let before_version = ctx.before_version.clone();
            let action = ctx.action;
            let manager = manager.clone();
            Box::pin(async move {
                manager.invalidate_probe_cache(Some(&agent_id));
                if target.builtin == Some(BuiltinDriver::Antigravity) {
                    let _ = pamu_adapters::antigravity::invalidate_version_cache(&data_dir, None);
                }

                let target_for_scan = target.clone();
                let post_discovery = tokio::task::spawn_blocking(move || {
                    discover_agent_locations(&target_for_scan, None)
                })
                .await
                .unwrap_or_default();

                let post_upgrade_conflict = if action == InstallAction::Upgrade {
                    let after_probe = match post_discovery.primary_bin_path.as_deref() {
                        Some(bin) => {
                            probe_local_cli_version(Path::new(bin), target.builtin, Some(&data_dir))
                                .await
                        }
                        None => LocalVersionProbe::NotInstalled,
                    };
                    evaluate_post_upgrade_conflict(
                        before_version.as_deref(),
                        &after_probe,
                        post_discovery.conflicts,
                    )
                } else {
                    None
                };

                let refreshed_status = if let Some(runtime) = app.try_state::<AgentRuntime>() {
                    if let Some(ref id) = instance_id {
                        runtime.invalidate_provider_catalog(Some(id)).await;
                        runtime.probe_instance(id).await.ok()
                    } else if let Some(builtin) = target.builtin {
                        runtime
                            .invalidate_provider_catalog(Some(builtin.as_str()))
                            .await;
                        runtime.probe_instance(builtin.as_str()).await.ok()
                    } else {
                        None
                    }
                } else {
                    None
                };

                CustomPostSuccessOutcome {
                    refreshed_status,
                    post_upgrade_conflict,
                }
            })
        })
    }

    /// Probes and assembles one built-in first-class provider's `MarketplaceAgentEntry`.
    async fn build_builtin_entry(
        &self,
        driver: BuiltinDriver,
        data_dir: &Path,
        settings: &DesktopSettings,
        force_refresh: bool,
    ) -> MarketplaceAgentEntry {
        let target = builtin_discovery_target(driver);
        let override_bin = resolve_configured_binary_override(settings, Some(driver), None);
        let target_clone = target.clone();
        let discovery = tokio::task::spawn_blocking(move || {
            discover_agent_locations(&target_clone, override_bin.as_deref())
        })
        .await
        .unwrap_or_default();

        let now = MarketplaceProbeCoordinator::now_ms();
        let probe = match self
            .coordinator
            .get_fresh(driver.as_str(), force_refresh, now)
        {
            Some(cached) => cached,
            None => {
                let bin_path = discovery.primary_bin_path.clone();
                let dir = data_dir.to_path_buf();
                let client = self.http_client.clone();
                let fresh = self
                    .coordinator
                    .run_bounded(async move {
                        let local_fut = async {
                            match bin_path.as_deref() {
                                Some(path) => {
                                    probe_local_cli_version(
                                        Path::new(path),
                                        Some(driver),
                                        Some(&dir),
                                    )
                                    .await
                                }
                                None => LocalVersionProbe::NotInstalled,
                            }
                        };
                        let remote_fut = fetch_builtin_latest_version(&client, driver);
                        let (local_probe, latest_version) = tokio::join!(local_fut, remote_fut);
                        CachedAgentProbe {
                            probed_at_ms: MarketplaceProbeCoordinator::now_ms(),
                            local_probe,
                            latest_version,
                        }
                    })
                    .await;
                self.coordinator
                    .insert(driver.as_str().to_string(), fresh.clone());
                fresh
            }
        };

        let (version_state, local_version, broken_reason) =
            evaluate_version_state(&probe.local_probe, probe.latest_version.as_deref());
        let installed = discovery.primary_bin_path.is_some();
        let (description, website) = builtin_marketplace_metadata(driver);

        MarketplaceAgentEntry {
            id: driver.as_str().to_string(),
            origin: MarketplaceOrigin::Builtin,
            driver: driver.driver_kind(),
            name: driver.display_name().to_string(),
            description: description.to_string(),
            authors: Vec::new(),
            license: None,
            website: Some(website.to_string()),
            repository: None,
            icon: None,
            preferred_distribution: None,
            distribution: None,
            version_state,
            local_version,
            latest_version: probe.latest_version,
            binary_path: discovery.primary_bin_path,
            resolved_path: discovery.primary_real_target,
            source: discovery.primary_source,
            recommended_action: recommended_action_for(
                installed,
                discovery.primary_source,
                None,
                true,
                version_state == MarketplaceVersionState::UpdateAvailable,
            ),
            can_uninstall_automatically: supports_safe_auto_uninstall(discovery.primary_source)
                && (matches!(
                    discovery.primary_source,
                    InstallSourceKind::HomebrewFormula | InstallSourceKind::HomebrewCask
                ) || driver.npm_package().is_some()),
            conflicts: discovery.conflicts,
            broken_reason,
            configured_instance_ids: configured_instance_ids_for(
                settings,
                MarketplaceOrigin::Builtin,
                driver.driver_kind(),
                driver.as_str(),
            ),
        }
    }

    /// Probes and assembles one official ACP Registry entry's `MarketplaceAgentEntry`.
    async fn build_registry_entry(
        &self,
        entry: AcpRegistryEntry,
        data_dir: &Path,
        settings: &DesktopSettings,
        force_refresh: bool,
    ) -> MarketplaceAgentEntry {
        let target = registry_discovery_target(&entry);
        let target_clone = target.clone();
        let discovery =
            tokio::task::spawn_blocking(move || discover_agent_locations(&target_clone, None))
                .await
                .unwrap_or_default();

        let now = MarketplaceProbeCoordinator::now_ms();
        let local_probe = match self.coordinator.get_fresh(&entry.id, force_refresh, now) {
            Some(cached) => cached.local_probe,
            None => {
                let bin_path = discovery.primary_bin_path.clone();
                let dir = data_dir.to_path_buf();
                let probed = match bin_path.as_deref() {
                    Some(path) => {
                        let path_owned = path.to_string();
                        self.coordinator
                            .run_bounded(async move {
                                probe_local_cli_version(Path::new(&path_owned), None, Some(&dir))
                                    .await
                            })
                            .await
                    }
                    None => LocalVersionProbe::NotInstalled,
                };
                self.coordinator.insert(
                    entry.id.clone(),
                    CachedAgentProbe {
                        probed_at_ms: MarketplaceProbeCoordinator::now_ms(),
                        local_probe: probed.clone(),
                        latest_version: Some(entry.version.clone()),
                    },
                );
                probed
            }
        };

        let (version_state, local_version, broken_reason) =
            evaluate_version_state(&local_probe, Some(&entry.version));
        let installed = discovery.primary_bin_path.is_some();
        let has_pkg_for_uninstall = match discovery.primary_source {
            InstallSourceKind::NpmGlobal
            | InstallSourceKind::PnpmGlobal
            | InstallSourceKind::BunGlobal => entry.distribution.npx.is_some(),
            InstallSourceKind::UvTool => entry.distribution.uvx.is_some(),
            InstallSourceKind::HomebrewFormula | InstallSourceKind::HomebrewCask => true,
            _ => false,
        };
        let configured_instance_ids = configured_instance_ids_for(
            settings,
            MarketplaceOrigin::AcpRegistry,
            ProviderDriverKind::Acp,
            &entry.id,
        );

        MarketplaceAgentEntry {
            id: entry.id,
            origin: MarketplaceOrigin::AcpRegistry,
            driver: ProviderDriverKind::Acp,
            name: entry.name,
            description: entry.description,
            authors: entry.authors,
            license: entry.license,
            website: entry.website,
            repository: entry.repository,
            icon: entry.icon,
            preferred_distribution: entry.preferred_distribution,
            distribution: Some(entry.distribution),
            version_state,
            local_version,
            latest_version: Some(entry.version),
            binary_path: discovery.primary_bin_path,
            resolved_path: discovery.primary_real_target,
            source: discovery.primary_source,
            recommended_action: recommended_action_for(
                installed,
                discovery.primary_source,
                entry.preferred_distribution,
                false,
                version_state == MarketplaceVersionState::UpdateAvailable,
            ),
            can_uninstall_automatically: supports_safe_auto_uninstall(discovery.primary_source)
                && has_pkg_for_uninstall,
            conflicts: discovery.conflicts,
            broken_reason,
            configured_instance_ids,
        }
    }
}

/// Builds a `DiscoveryTarget` for one of the 5 built-in native drivers.
pub(crate) fn builtin_discovery_target(driver: BuiltinDriver) -> DiscoveryTarget {
    DiscoveryTarget {
        display_name: driver.display_name().to_string(),
        builtin: Some(driver),
        binary_names: vec![driver.binary_name().to_string()],
        npm_package: driver.npm_package().map(str::to_string),
        uv_package: None,
    }
}

/// Builds a `DiscoveryTarget` for one validated official ACP Registry entry.
pub(crate) fn registry_discovery_target(entry: &AcpRegistryEntry) -> DiscoveryTarget {
    DiscoveryTarget {
        display_name: entry.name.clone(),
        builtin: None,
        binary_names: registry_executable_candidates(entry),
        npm_package: entry.distribution.npx.as_ref().map(|d| d.package.clone()),
        uv_package: entry.distribution.uvx.as_ref().map(|d| d.package.clone()),
    }
}

/// Returns the static description and official website URL for each built-in first-class provider.
pub(crate) fn builtin_marketplace_metadata(driver: BuiltinDriver) -> (&'static str, &'static str) {
    match driver {
        BuiltinDriver::Claude => (
            "Anthropic 官方编程智能体 CLI，支持原生 SDK 桥接与完整会话操作。",
            "https://docs.anthropic.com/en/docs/claude-code",
        ),
        BuiltinDriver::Codex => (
            "OpenAI 官方编程智能体 CLI，支持 app-server 协议、多账号目录隔离与上下文注入。",
            "https://github.com/openai/codex",
        ),
        BuiltinDriver::Antigravity => (
            "Google Antigravity 专属 ACP 集成，支持隔离账号与多方式应用内认证。",
            "https://antigravity.google",
        ),
        BuiltinDriver::OpenCode => (
            "OpenCode 2.x 原生 HTTP/SSE 集成，支持本机托管与远端服务连接。",
            "https://opencode.ai",
        ),
        BuiltinDriver::Pi => (
            "Pi 编程智能体 RPC 集成，内置权限审批扩展与原生会话恢复。",
            "https://github.com/badlogic/pi-mono",
        ),
    }
}

/// Collects configured instance IDs matching a marketplace entry (`builtin` driver or `registry` agent ID).
fn configured_instance_ids_for(
    settings: &DesktopSettings,
    origin: MarketplaceOrigin,
    driver: ProviderDriverKind,
    agent_id: &str,
) -> Vec<String> {
    settings
        .provider_instances
        .values()
        .filter(|inst| match origin {
            MarketplaceOrigin::Builtin => inst.driver == driver,
            MarketplaceOrigin::AcpRegistry => match &inst.config {
                ProviderDriverConfig::Acp(cfg) => {
                    cfg.source == AcpSourceKind::Registry
                        && cfg.agent_id.as_deref() == Some(agent_id)
                }
                _ => false,
            },
        })
        .map(|inst| inst.id.clone())
        .collect()
}

/// Convenience helper returning just the `InstallExecutionPreview` for `marketplace_preview_action`.
pub async fn preview_marketplace_action(
    manager: &MarketplaceManager,
    agent_id: &str,
    action: InstallAction,
    instance_id: Option<&str>,
    data_dir: &Path,
    settings: &DesktopSettings,
) -> Result<InstallExecutionPreview, String> {
    manager
        .plan_action(agent_id, action, instance_id, data_dir, settings)
        .await
        .map(|(planned, _, _)| planned.preview)
}
