//! High-level Agent Marketplace coordinator combining official ACP Registry caching,
//! bounded 6-way concurrent local/remote version probing, and read-only official-channel
//! command guidance (ADR 0001).

use std::{
    path::{Path, PathBuf},
    time::Duration,
};

use futures_util::stream::{self, StreamExt};
use pamu_agent_runtime::{
    AcpRegistryCache, current_epoch_ms,
    host_contracts::{
        ACP_REGISTRY_FETCH_TIMEOUT_MS, ACP_REGISTRY_MAX_BYTES, ACP_REGISTRY_URL, AcpRegistryEntry,
        BuiltinProvider, CliCommandGuidance, CliGuidanceAction, DesktopSettings,
        MARKETPLACE_PROBE_MAX_CONCURRENCY, MarketplaceAgentEntry, MarketplaceCatalogSnapshot,
        MarketplaceOrigin,
    },
    registry_executable_candidates,
};
use pamu_provider_api::{AcpSourceKind, ProviderConfig, ProviderKind};

use super::{
    discovery::{DiscoveryTarget, builtin_to_known_cli, discover_primary_binary},
    guidance::{
        TargetPlatform, build_builtin_guidance, build_registry_guidance,
        builtin_marketplace_metadata, registry_has_cli_command,
    },
    version::{
        CachedAgentProbe, LocalVersionProbe, MarketplaceProbeCoordinator, evaluate_version_state,
        fetch_builtin_latest_version, probe_local_cli_version,
    },
};

/// Ordered list of the five first-class built-in providers displayed in the Agent Marketplace.
pub(crate) const BUILTIN_MARKETPLACE_PROVIDERS: &[BuiltinProvider] = &[
    BuiltinProvider::Claude,
    BuiltinProvider::Codex,
    BuiltinProvider::Antigravity,
    BuiltinProvider::OpenCode,
    BuiltinProvider::Pi,
];

/// Tauri managed state holding the shared 10-minute probe cache and 6-concurrency semaphore
/// for marketplace operations.
#[derive(Clone, Default)]
pub struct MarketplaceManager {
    coordinator: MarketplaceProbeCoordinator,
}

impl MarketplaceManager {
    /// Fetches the official ACP Registry bytes with a 15-second timeout and strict 1 MiB streaming cap.
    pub async fn fetch_registry_bytes(&self, url: &str) -> Result<Vec<u8>, String> {
        let client = pamu_platform::http::shared_http_client();
        pamu_platform::http::get_bounded_bytes(
            &client,
            url,
            ACP_REGISTRY_MAX_BYTES,
            Duration::from_millis(ACP_REGISTRY_FETCH_TIMEOUT_MS),
        )
        .await
        .map_err(|err| match err {
            pamu_platform::http::BoundedHttpError::Timeout => "拉取官方 ACP Registry 超时".into(),
            pamu_platform::http::BoundedHttpError::Request(err) => {
                format!("拉取官方 ACP Registry 失败：{err}")
            }
            pamu_platform::http::BoundedHttpError::HttpStatus(status) => {
                format!("官方 ACP Registry 返回异常状态码：HTTP {status}")
            }
            pamu_platform::http::BoundedHttpError::Stream(err) => {
                format!("读取官方 ACP Registry 响应失败：{err}")
            }
            pamu_platform::http::BoundedHttpError::TooLarge {
                declared: Some(len),
                ..
            } => format!("官方 ACP Registry 响应体超过 1 MiB 上限（声明 {len} 字节）"),
            pamu_platform::http::BoundedHttpError::TooLarge { declared: None, .. } => {
                "官方 ACP Registry 响应体超过 1 MiB 上限".into()
            }
        })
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

        enum CatalogJob {
            Builtin(BuiltinProvider),
            Registry(Box<AcpRegistryEntry>),
        }

        let jobs = BUILTIN_MARKETPLACE_PROVIDERS
            .iter()
            .copied()
            .map(CatalogJob::Builtin)
            .chain(
                loaded
                    .entries
                    .into_iter()
                    .map(|entry| CatalogJob::Registry(Box::new(entry))),
            );

        let entries: Vec<MarketplaceAgentEntry> = stream::iter(jobs)
            .map(|job| async move {
                match job {
                    CatalogJob::Builtin(provider) => {
                        self.build_builtin_entry(provider, data_dir, settings, force_refresh)
                            .await
                    }
                    CatalogJob::Registry(entry) => {
                        self.build_registry_entry(*entry, data_dir, settings, force_refresh)
                            .await
                    }
                }
            })
            .buffered(MARKETPLACE_PROBE_MAX_CONCURRENCY)
            .collect()
            .await;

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

    /// Force-refreshes local discovery and version comparison for a single agent.
    pub async fn refresh_single_agent(
        &self,
        agent_id: &str,
        data_dir: &Path,
        settings: &DesktopSettings,
    ) -> Result<MarketplaceAgentEntry, String> {
        let trimmed = agent_id.trim().to_string();
        self.coordinator.invalidate(Some(&trimmed));
        if let Ok(provider) = BuiltinProvider::parse(&trimmed) {
            if provider == BuiltinProvider::Antigravity {
                let dir_owned = data_dir.to_path_buf();
                let _ = tokio::task::spawn_blocking(move || {
                    let _ = pamu_adapters::antigravity::invalidate_version_cache(&dir_owned, None);
                })
                .await;
            }
            return Ok(self
                .build_builtin_entry(provider, data_dir, settings, true)
                .await);
        }
        let entry = Self::find_cached_registry_entry(data_dir, &trimmed).await?;
        Ok(self
            .build_registry_entry(entry, data_dir, settings, true)
            .await)
    }

    /// Returns read-only official-channel command guidance for `agent_id` and `action`.
    pub async fn get_command_guidance(
        &self,
        agent_id: &str,
        action: CliGuidanceAction,
        data_dir: &Path,
    ) -> Result<CliCommandGuidance, String> {
        let trimmed = agent_id.trim().to_string();
        if let Ok(provider) = BuiltinProvider::parse(&trimmed) {
            return Ok(build_builtin_guidance(
                provider,
                action,
                TargetPlatform::current(),
            ));
        }
        let entry = Self::find_cached_registry_entry(data_dir, &trimmed).await?;
        Ok(build_registry_guidance(&entry, action))
    }

    /// Reads one cached ACP Registry entry off the async runtime thread with consistent error mapping.
    async fn find_cached_registry_entry(
        data_dir: &Path,
        agent_id: &str,
    ) -> Result<AcpRegistryEntry, String> {
        let dir_owned = data_dir.to_path_buf();
        let lookup_id = agent_id.to_string();
        tokio::task::spawn_blocking(move || {
            AcpRegistryCache::in_data_dir(&dir_owned).find_cached_entry(&lookup_id)
        })
        .await
        .map_err(|err| format!("读取智能体目录缓存失败：{err}"))?
        .ok_or_else(|| format!("智能体目录中未找到条目：{agent_id}"))
    }

    /// Probes and assembles one built-in first-class provider's `MarketplaceAgentEntry`.
    async fn build_builtin_entry(
        &self,
        provider: BuiltinProvider,
        data_dir: &Path,
        settings: &DesktopSettings,
        force_refresh: bool,
    ) -> MarketplaceAgentEntry {
        let target = builtin_discovery_target(provider);
        let override_bin = resolve_configured_binary_override(settings, provider);
        let instance_path = resolve_configured_instance_path(settings, provider);
        let coordinator = self.coordinator.clone();
        let dir = data_dir.to_path_buf();
        let (discovery, probe) = self
            .coordinator
            .run_bounded(async move {
                let path_for_discovery = instance_path.clone();
                let discovery = tokio::task::spawn_blocking(move || {
                    discover_primary_binary(
                        &target,
                        override_bin.as_deref(),
                        path_for_discovery.as_deref().map(std::ffi::OsStr::new),
                    )
                })
                .await
                .unwrap_or_default();
                let now = MarketplaceProbeCoordinator::now_ms();
                let probe = match coordinator.get_fresh(
                    provider.as_str(),
                    discovery.binary_path.as_deref(),
                    force_refresh,
                    now,
                ) {
                    Some(cached) => cached,
                    None => {
                        let bin_path = discovery.binary_path.clone();
                        let client = pamu_platform::http::shared_http_client();
                        let path_for_probe = instance_path.as_deref().map(std::ffi::OsStr::new);
                        let local_fut = async {
                            match bin_path.as_deref() {
                                Some(path) => {
                                    probe_local_cli_version(
                                        Path::new(path),
                                        Some(provider),
                                        Some(&dir),
                                        path_for_probe,
                                    )
                                    .await
                                }
                                None => LocalVersionProbe::NotInstalled,
                            }
                        };
                        let remote_fut = fetch_builtin_latest_version(&client, provider);
                        let (local_probe, latest_version) = tokio::join!(local_fut, remote_fut);
                        let fresh = CachedAgentProbe {
                            probed_at_ms: MarketplaceProbeCoordinator::now_ms(),
                            binary_path: bin_path,
                            local_probe,
                            latest_version,
                        };
                        coordinator.insert(provider.as_str().to_string(), fresh.clone());
                        fresh
                    }
                };
                (discovery, probe)
            })
            .await;

        let (version_state, local_version, broken_reason) =
            evaluate_version_state(&probe.local_probe, probe.latest_version.as_deref());
        let (description, website) = builtin_marketplace_metadata(provider);

        MarketplaceAgentEntry {
            id: provider.as_str().to_string(),
            origin: MarketplaceOrigin::Builtin,
            provider_kind: provider.provider_kind(),
            name: provider.display_name().to_string(),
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
            binary_path: discovery.binary_path,
            resolved_path: discovery.resolved_path,
            has_cli_command: true,
            broken_reason,
            configured_instance_ids: configured_instance_ids_for(
                settings,
                MarketplaceOrigin::Builtin,
                provider.provider_kind(),
                provider.as_str(),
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
        let coordinator = self.coordinator.clone();
        let entry_id = entry.id.clone();
        let entry_version = entry.version.clone();
        let dir = data_dir.to_path_buf();
        let (discovery, local_probe) = self
            .coordinator
            .run_bounded(async move {
                let discovery = tokio::task::spawn_blocking(move || {
                    discover_primary_binary(&target, None, None)
                })
                .await
                .unwrap_or_default();
                let now = MarketplaceProbeCoordinator::now_ms();
                let local_probe = match coordinator.get_fresh(
                    &entry_id,
                    discovery.binary_path.as_deref(),
                    force_refresh,
                    now,
                ) {
                    Some(cached) => cached.local_probe,
                    None => {
                        let bin_path = discovery.binary_path.clone();
                        let probed = match bin_path.as_deref() {
                            Some(path) => {
                                probe_local_cli_version(Path::new(path), None, Some(&dir), None)
                                    .await
                            }
                            None => LocalVersionProbe::NotInstalled,
                        };
                        coordinator.insert(
                            entry_id,
                            CachedAgentProbe {
                                probed_at_ms: MarketplaceProbeCoordinator::now_ms(),
                                binary_path: bin_path,
                                local_probe: probed.clone(),
                                latest_version: Some(entry_version),
                            },
                        );
                        probed
                    }
                };
                (discovery, local_probe)
            })
            .await;

        let (version_state, local_version, broken_reason) =
            evaluate_version_state(&local_probe, Some(&entry.version));
        let has_cli_command = registry_has_cli_command(&entry);
        let configured_instance_ids = configured_instance_ids_for(
            settings,
            MarketplaceOrigin::AcpRegistry,
            ProviderKind::Acp,
            &entry.id,
        );

        MarketplaceAgentEntry {
            id: entry.id,
            origin: MarketplaceOrigin::AcpRegistry,
            provider_kind: ProviderKind::Acp,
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
            binary_path: discovery.binary_path,
            resolved_path: discovery.resolved_path,
            has_cli_command,
            broken_reason,
            configured_instance_ids,
        }
    }
}

/// Resolves any user-configured custom binary path for a built-in provider from desktop settings.
fn resolve_configured_binary_override(
    settings: &DesktopSettings,
    driver: BuiltinProvider,
) -> Option<PathBuf> {
    settings
        .provider_instances
        .get(driver.as_str())
        .and_then(|inst| inst.config.binary_or_command_path())
        .map(PathBuf::from)
}

/// Resolves any user-configured non-sensitive `PATH` env override for a built-in provider instance.
fn resolve_configured_instance_path(
    settings: &DesktopSettings,
    driver: BuiltinProvider,
) -> Option<String> {
    settings
        .provider_instances
        .get(driver.as_str())
        .and_then(|inst| {
            inst.environment.iter().find_map(|entry| {
                (!entry.sensitive && entry.name.trim().eq_ignore_ascii_case("PATH"))
                    .then(|| entry.value.as_deref().map(str::trim))
                    .flatten()
                    .filter(|val| !val.is_empty())
                    .map(str::to_string)
            })
        })
}

/// Builds a `DiscoveryTarget` for one of the 5 built-in native drivers from the platform CLI table.
pub(crate) fn builtin_discovery_target(driver: BuiltinProvider) -> DiscoveryTarget {
    DiscoveryTarget {
        builtin: Some(driver),
        binary_names: builtin_to_known_cli(driver)
            .binary_names()
            .iter()
            .map(|name| (*name).to_string())
            .collect(),
    }
}

/// Builds a `DiscoveryTarget` for one validated official ACP Registry entry.
pub(crate) fn registry_discovery_target(entry: &AcpRegistryEntry) -> DiscoveryTarget {
    DiscoveryTarget {
        builtin: None,
        binary_names: registry_executable_candidates(entry),
    }
}

/// Collects configured instance IDs matching a marketplace entry (`builtin` driver or `registry` agent ID).
fn configured_instance_ids_for(
    settings: &DesktopSettings,
    origin: MarketplaceOrigin,
    driver: ProviderKind,
    agent_id: &str,
) -> Vec<String> {
    settings
        .provider_instances
        .values()
        .filter(|inst| match origin {
            MarketplaceOrigin::Builtin => inst.provider_kind == driver,
            MarketplaceOrigin::AcpRegistry => match &inst.config {
                ProviderConfig::Acp(cfg) => {
                    cfg.source == AcpSourceKind::Registry
                        && cfg.agent_id.as_deref() == Some(agent_id)
                }
                _ => false,
            },
        })
        .map(|inst| inst.id.clone())
        .collect()
}
