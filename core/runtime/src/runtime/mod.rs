//! Top-level `AgentRuntime` assembly, configuration options, startup initialization,
//! shared internal helpers, and submodule re-exports.

mod catalog;
mod commands;
mod compaction;
mod connection;
mod dispatch;
mod fork;
mod hooks;
mod import;
mod lifecycle;
mod quota;
mod resolver;
mod services;
mod session_ops;
mod state;
mod thread_ops;
mod worktree_ops;
mod write_lease;

use std::{
    collections::{BTreeMap, HashMap, HashSet},
    path::{Path, PathBuf},
    sync::{Arc, Mutex as StdMutex, RwLock as StdRwLock},
    time::Duration,
};

use pamu_provider_api::{
    DefaultExternalMcpResolver, ExternalMcpResolver, ProviderAdapter, ProviderInstanceResolver,
};
use tokio::sync::{Mutex, broadcast};

use crate::{
    RuntimeError,
    attachments::{AttachmentManager, PERIODIC_SWEEP_INTERVAL, STAGED_FILE_TTL, STAGED_PART_TTL},
    model::{
        ProviderDescription, ProviderSettings, ReconciledTurn, Thread, ThreadEvent, ThreadSnapshot,
    },
    storage::{
        DiskSpaceProbe, HistoryPagePolicy, RuntimeDiskFullStatus, SearchPolicy, Store,
        SystemDiskSpaceProbe,
    },
    turn::live::StreamingConfig,
    usage::{ExternalScanStatus, PricingCatalogService, UsagePolicy},
};

pub use self::catalog::{
    CatalogCachePolicy, DEFAULT_CATALOG_TTL, MAX_CATALOG_WORKSPACES_PER_PROVIDER,
};
pub use self::compaction::CompactionPolicy;
pub use self::connection::INTERRUPT_DEADLINE;
pub use self::fork::ForkPolicy;
pub(crate) use self::fork::ForkWorktreeDestination;
pub(crate) use self::hooks::{
    CheckpointExitSummaryProvider, CheckpointHookFuture, CheckpointLifecycleHook,
};
pub use self::import::ImportPolicy;
pub use self::quota::{
    DEFAULT_HISTORY_QUOTA_BYTES, DEFAULT_WARNING_THRESHOLD_PERCENT, HISTORY_QUOTA_ENV_VAR,
    StorageQuotaConfig, StorageQuotaLevel, StorageQuotaStatus,
};
pub use self::resolver::DefaultProviderInstanceResolver;
pub use self::services::{RuntimeServices, RuntimeServicesOptions};
use self::{
    catalog::ProviderCatalogCache,
    compaction::CompactionRegistry,
    connection::ProbePreemptionCoordinator,
    hooks::LifecycleHooks,
    quota::QUOTA_EVENT_CAPACITY,
    resolver::{HostInstanceResolver, RuntimeInstanceResolver},
    state::{RuntimeInner, State},
    write_lease::WriteLeaseRegistry,
};

/// Per-thread broadcast buffer upper bound for live subscribers.
/// Slow subscribers that lag beyond this limit must re-fetch a sequenced snapshot.
pub const SUBSCRIPTION_BUFFER_CAPACITY: usize = 512;

/// Maximum graceful wait for active provider sessions to settle during runtime shutdown.
pub const RUNTIME_SHUTDOWN_DEADLINE: Duration = Duration::from_secs(9);

/// Reports whether runtime shutdown completed gracefully or required forced turn settlement.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ShutdownOutcome {
    pub graceful: bool,
    pub forced_turns: usize,
}

/// Configurable conversation-core policies injected when opening `AgentRuntime`.
/// Production hosts use `Default` (or `open` / `open_with_quota`); tests configure tighter limits
/// through the same public seam without touching internal state.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct RuntimeOptions {
    pub streaming: StreamingConfig,
    pub quota: StorageQuotaConfig,
    pub history_page: HistoryPagePolicy,
    pub search: SearchPolicy,
    pub catalog: CatalogCachePolicy,
    pub compaction: CompactionPolicy,
    pub fork: ForkPolicy,
    pub import: ImportPolicy,
    pub usage: UsagePolicy,
}

impl Default for RuntimeOptions {
    /// Builds production runtime options, reading `PAMU_HISTORY_QUOTA_BYTES` when configured.
    fn default() -> Self {
        Self {
            streaming: StreamingConfig::default(),
            quota: StorageQuotaConfig::from_env(),
            history_page: HistoryPagePolicy::default(),
            search: SearchPolicy::default(),
            catalog: CatalogCachePolicy::default(),
            compaction: CompactionPolicy::default(),
            fork: ForkPolicy::default(),
            import: ImportPolicy::default(),
            usage: UsagePolicy::default(),
        }
    }
}

/// Primary host-independent runtime handle shared across Tauri IPC and integration tests.
#[derive(Clone)]
pub struct AgentRuntime {
    pub(in crate::runtime) inner: Arc<RuntimeInner>,
}

/// Sequenced latest-page snapshot paired with a live broadcast receiver for subsequent thread events.
pub struct ThreadSubscription {
    pub snapshot: ThreadSnapshot,
    pub events: broadcast::Receiver<ThreadEvent>,
}

impl AgentRuntime {
    /// Opens the session store, registers providers, and initializes the runtime with default options.
    pub fn open(
        database_path: &Path,
        providers: impl IntoIterator<Item = Arc<dyn ProviderAdapter>>,
    ) -> Result<Self, RuntimeError> {
        Self::open_with_options(database_path, providers, RuntimeOptions::default())
    }

    /// Opens the runtime with an explicit storage quota configuration for deterministic quota enforcement and testing.
    pub fn open_with_quota(
        database_path: &Path,
        providers: impl IntoIterator<Item = Arc<dyn ProviderAdapter>>,
        quota: StorageQuotaConfig,
    ) -> Result<Self, RuntimeError> {
        Self::open_with_options(
            database_path,
            providers,
            RuntimeOptions {
                quota,
                ..RuntimeOptions::default()
            },
        )
    }

    /// Opens the runtime with an explicit host `ProviderInstanceResolver` and default options.
    pub fn open_with_resolver(
        database_path: &Path,
        providers: impl IntoIterator<Item = Arc<dyn ProviderAdapter>>,
        instance_resolver: Arc<dyn ProviderInstanceResolver>,
    ) -> Result<Self, RuntimeError> {
        Self::open_with_options_and_resolver(
            database_path,
            providers,
            RuntimeOptions::default(),
            instance_resolver,
        )
    }

    /// Opens the runtime with explicit streaming, storage quota, pagination, and search policies
    /// using `DefaultProviderInstanceResolver`.
    pub fn open_with_options(
        database_path: &Path,
        providers: impl IntoIterator<Item = Arc<dyn ProviderAdapter>>,
        options: RuntimeOptions,
    ) -> Result<Self, RuntimeError> {
        let providers = collect_provider_map(providers);
        let default_resolver: Arc<dyn RuntimeInstanceResolver> =
            Arc::new(DefaultProviderInstanceResolver::from_providers(&providers));
        Self::open_with_runtime_resolver(database_path, providers, options, default_resolver)
    }

    /// Opens the runtime with explicit policies and a host `ProviderInstanceResolver`.
    pub fn open_with_options_and_resolver(
        database_path: &Path,
        providers: impl IntoIterator<Item = Arc<dyn ProviderAdapter>>,
        options: RuntimeOptions,
        instance_resolver: Arc<dyn ProviderInstanceResolver>,
    ) -> Result<Self, RuntimeError> {
        let providers = collect_provider_map(providers);
        let host_resolver: Arc<dyn RuntimeInstanceResolver> =
            Arc::new(HostInstanceResolver::new(instance_resolver));
        Self::open_with_runtime_resolver(database_path, providers, options, host_resolver)
    }

    /// Opens the runtime with an explicit `DiskSpaceProbe` (for deterministic pre-migration space checks).
    pub fn open_with_probe(
        database_path: &Path,
        providers: impl IntoIterator<Item = Arc<dyn ProviderAdapter>>,
        probe: &dyn DiskSpaceProbe,
    ) -> Result<Self, RuntimeError> {
        let providers = collect_provider_map(providers);
        let default_resolver: Arc<dyn RuntimeInstanceResolver> =
            Arc::new(DefaultProviderInstanceResolver::from_providers(&providers));
        Self::open_with_runtime_resolver_and_probe(
            database_path,
            providers,
            RuntimeOptions::default(),
            default_resolver,
            probe,
        )
    }

    /// Initializes the session store, attachment sweeper, and `RuntimeInner` with a non-optional resolver.
    fn open_with_runtime_resolver(
        database_path: &Path,
        providers: BTreeMap<&'static str, Arc<dyn ProviderAdapter>>,
        options: RuntimeOptions,
        instance_resolver: Arc<dyn RuntimeInstanceResolver>,
    ) -> Result<Self, RuntimeError> {
        Self::open_with_runtime_resolver_and_probe(
            database_path,
            providers,
            options,
            instance_resolver,
            &SystemDiskSpaceProbe,
        )
    }

    /// Initializes the session store with `probe`, attachment sweeper, and `RuntimeInner`.
    fn open_with_runtime_resolver_and_probe(
        database_path: &Path,
        providers: BTreeMap<&'static str, Arc<dyn ProviderAdapter>>,
        options: RuntimeOptions,
        instance_resolver: Arc<dyn RuntimeInstanceResolver>,
        probe: &dyn DiskSpaceProbe,
    ) -> Result<Self, RuntimeError> {
        let (mut store, reconciled_turns) = Store::open_with_probe(database_path, probe)?;
        let attachments = AttachmentManager::for_database(database_path);
        // Perform a non-fatal startup sweep of expired `.part` (>1h) and unclaimed staged (>24h) files.
        let _ = attachments.sweep_expired(STAGED_PART_TTL, STAGED_FILE_TTL);
        let (quota_events, _) = broadcast::channel(QUOTA_EVENT_CAPACITY);
        let (disk_full_events, _) = broadcast::channel(QUOTA_EVENT_CAPACITY);
        let data_dir = database_path
            .parent()
            .filter(|parent| !parent.as_os_str().is_empty())
            .unwrap_or_else(|| Path::new("."));
        let pricing_service = Arc::new(PricingCatalogService::in_data_dir(data_dir));
        let initial_pricing_status = pricing_service.status();
        let initial_pricing_resolver: Arc<dyn crate::usage::PricingResolver> =
            pricing_service.clone();
        // Run a non-fatal local rollup & pruning pass on startup to enforce the 90d / 200k-row bound.
        let _ = store.rollup_and_prune_usage(
            crate::support::now_epoch_millis(),
            options.usage,
            initial_pricing_resolver.as_ref(),
        );
        let default_worktree_roots: Arc<dyn crate::workspace::ManagedWorktreeRootsProvider> =
            Arc::new(crate::workspace::StaticManagedWorktreeRoots::new(
                database_path
                    .parent()
                    .filter(|parent| !parent.as_os_str().is_empty())
                    .map(crate::workspace::default_worktrees_directory),
            ));
        let default_external_mcp_resolver: Arc<dyn ExternalMcpResolver> =
            Arc::new(DefaultExternalMcpResolver);
        let external_mcp_router =
            crate::extensions::ExternalMcpRouter::new(Arc::clone(&default_external_mcp_resolver));
        let exit_provider: Arc<dyn crate::extensions::ExternalMcpExitSummaryProvider> =
            external_mcp_router.clone();
        let inner = Arc::new_cyclic(|weak_inner| RuntimeInner {
            providers,
            instance_resolver,
            external_mcp_resolver: StdRwLock::new(default_external_mcp_resolver),
            external_mcp_router,
            worktree_roots_provider: StdRwLock::new(default_worktree_roots),
            worktree_removal_gate: StdRwLock::new(Arc::new(
                crate::worktrees::WorktreeRemovalGate::default(),
            )),
            worktree_exit_provider: StdRwLock::new(None),
            checkpoint_exit_provider: StdRwLock::new(None),
            git_delivery_exit_provider: StdRwLock::new(None),
            local_git_write_exit_provider: StdRwLock::new(None),
            terminal_exit_provider: StdRwLock::new(None),
            external_mcp_exit_provider: StdRwLock::new(Some(exit_provider)),
            checkpoint_hook: StdRwLock::new(None),
            reconciled_turns,
            streaming: options.streaming,
            compaction: options.compaction,
            fork: options.fork,
            import: options.import,
            usage_policy: options.usage,
            pricing_service: StdRwLock::new(pricing_service),
            pricing_resolver: StdRwLock::new(initial_pricing_resolver),
            pricing_auto_refresh: std::sync::atomic::AtomicBool::new(true),
            pricing_status: StdRwLock::new(initial_pricing_status),
            scan_status: StdRwLock::new(ExternalScanStatus::default()),
            instance_probes: StdRwLock::new(HashMap::new()),
            instance_failures: StdRwLock::new(HashMap::new()),
            attachments: attachments.clone(),
            probe_coordinator: Arc::new(ProbePreemptionCoordinator::default()),
            quota_events: quota_events.clone(),
            disk_full_events,
            last_disk_full: StdRwLock::new(RuntimeDiskFullStatus::default()),
            data_dir: data_dir.to_path_buf(),
            lifecycle_hooks: StdMutex::new(LifecycleHooks::default()),
            state: Mutex::new(State {
                weak_inner: weak_inner.clone(),
                store,
                attachments,
                quota: options.quota,
                history_page: options.history_page,
                search: options.search,
                quota_events,
                last_quota_status: None,
                connections: HashMap::new(),
                live_turns: HashMap::new(),
                live_turn_timers: HashMap::new(),
                write_leases: WriteLeaseRegistry::default(),
                compactions: CompactionRegistry::default(),
                pending_handoffs: HashMap::new(),
                in_flight_native_handoffs: HashMap::new(),
                catalog_cache: ProviderCatalogCache::new(options.catalog),
                extensions_discovery_cache: HashMap::new(),
                thread_seqs: HashMap::new(),
                subscriptions: HashMap::new(),
                deleting_threads: HashSet::new(),
                shutting_down: false,
            }),
        });
        if let Ok(handle) = tokio::runtime::Handle::try_current() {
            let weak = Arc::downgrade(&inner);
            handle.spawn(async move {
                let mut ticker = tokio::time::interval(PERIODIC_SWEEP_INTERVAL);
                ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
                ticker.tick().await;
                loop {
                    ticker.tick().await;
                    let Some(inner) = weak.upgrade() else {
                        break;
                    };
                    let attachments = inner.attachments.clone();
                    let _ = tokio::task::spawn_blocking(move || {
                        let _ = attachments.sweep_expired(STAGED_PART_TTL, STAGED_FILE_TTL);
                    })
                    .await;
                    let runtime = AgentRuntime { inner };
                    let _ = runtime
                        .reclaim_idle_connections(std::time::Duration::from_secs(30 * 60))
                        .await;
                    let _ = runtime
                        .run_usage_rollup_now(crate::support::now_epoch_millis())
                        .await;
                    if runtime
                        .inner
                        .pricing_auto_refresh
                        .load(std::sync::atomic::Ordering::Relaxed)
                    {
                        let _ = runtime.sync_model_pricing_mode(false).await;
                    }
                    let _ = runtime.scan_external_usage().await;
                }
            });
        }
        Ok(Self { inner })
    }

    /// Returns the number of committed SQLite write transactions executed by this runtime.
    #[cfg(test)]
    pub(crate) async fn store_write_tx_count(&self) -> usize {
        self.inner.state.lock().await.store.write_tx_count()
    }

    /// Returns turns reconciled from unfinished states to `interrupted` when this runtime opened SQLite.
    pub fn reconciled_turns(&self) -> Vec<ReconciledTurn> {
        self.inner.reconciled_turns.clone()
    }

    /// Lists all registered provider descriptions.
    pub fn providers(&self) -> Vec<ProviderDescription> {
        self.inner
            .providers
            .values()
            .map(|provider| provider.description())
            .collect()
    }

    /// Hydrates runtime secrets and `data_dir` via `instance_resolver` whenever an instance ID is present.
    pub(in crate::runtime) fn hydrate_settings_if_resolved(
        &self,
        settings: ProviderSettings,
    ) -> Result<ProviderSettings, RuntimeError> {
        self.inner.instance_resolver.hydrate_settings(settings)
    }

    /// Installs a host-injected `ExternalMcpResolver` supplying user external MCP configs and on-demand secret hydration.
    pub fn set_external_mcp_resolver(&self, resolver: Arc<dyn ExternalMcpResolver>) {
        self.inner
            .external_mcp_router
            .set_resolver(Arc::clone(&resolver));
        *self
            .inner
            .external_mcp_resolver
            .write()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = resolver;
    }

    /// Returns the runtime-owned unified external MCP router handle.
    pub fn external_mcp_router(&self) -> Arc<crate::extensions::ExternalMcpRouter> {
        Arc::clone(&self.inner.external_mcp_router)
    }

    /// Notifies the external MCP router that a user-level server was disabled, updated, or deleted.
    pub async fn notify_user_external_mcp_changed(&self, server_id: &str) {
        self.inner
            .external_mcp_router
            .disable_server(None, server_id)
            .await;
    }

    /// Returns the active `ExternalMcpResolver` bound to this runtime.
    pub fn external_mcp_resolver(&self) -> Arc<dyn ExternalMcpResolver> {
        self.inner
            .external_mcp_resolver
            .read()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone()
    }

    /// Installs the weak provider reporting live upstream external MCP server count to `exit_summary()`.
    pub fn set_external_mcp_exit_provider(
        &self,
        provider: Arc<dyn crate::extensions::ExternalMcpExitSummaryProvider>,
    ) {
        *self
            .inner
            .external_mcp_exit_provider
            .write()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = Some(provider);
    }

    /// Installs a dynamic provider supplying the current deduplicated managed worktree root directories.
    pub fn set_worktree_roots_provider(
        &self,
        provider: Arc<dyn crate::workspace::ManagedWorktreeRootsProvider>,
    ) {
        *self
            .inner
            .worktree_roots_provider
            .write()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = provider;
    }

    /// Returns the currently recognized managed worktree root directories from the active provider.
    pub fn managed_worktree_roots(&self) -> Vec<PathBuf> {
        self.inner
            .worktree_roots_provider
            .read()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .managed_worktree_roots()
    }

    /// Returns the active root directory where newly created managed worktrees should be placed.
    pub fn active_worktree_root(&self) -> Option<PathBuf> {
        self.inner
            .worktree_roots_provider
            .read()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .active_worktree_root()
    }

    /// Installs the shared synchronous worktree removal gate coordinating turn/thread startups with removal.
    pub(crate) fn set_worktree_removal_gate(
        &self,
        gate: Arc<crate::worktrees::WorktreeRemovalGate>,
    ) {
        *self
            .inner
            .worktree_removal_gate
            .write()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = gate;
    }

    /// Returns a cloned handle to the active synchronous worktree removal gate.
    pub(in crate::runtime) fn worktree_removal_gate(
        &self,
    ) -> Arc<crate::worktrees::WorktreeRemovalGate> {
        self.inner
            .worktree_removal_gate
            .read()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone()
    }

    /// Installs the weak provider supplying active worktree creation summaries to `exit_summary()`.
    pub(crate) fn set_worktree_exit_provider(
        &self,
        provider: Arc<dyn crate::worktrees::WorktreeExitSummaryProvider>,
    ) {
        *self
            .inner
            .worktree_exit_provider
            .write()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = Some(provider);
    }

    /// Rejects mutating operations if runtime shutdown has begun.
    pub(crate) async fn ensure_not_shutting_down(&self) -> Result<(), RuntimeError> {
        self.inner.state.lock().await.ensure_not_shutting_down()
    }

    /// Resolves the registered filesystem root path of `workspace_id`.
    pub(crate) async fn workspace_path(
        &self,
        workspace_id: uuid::Uuid,
    ) -> Result<PathBuf, RuntimeError> {
        Ok(self
            .inner
            .state
            .lock()
            .await
            .store
            .workspace(workspace_id)?
            .path)
    }

    /// Best-effort non-blocking workspace name lookup used when building exit-barrier summaries.
    pub(crate) fn cached_workspace_name_sync(&self, workspace_id: uuid::Uuid) -> Option<String> {
        let state = self.inner.state.try_lock().ok()?;
        state.store.workspace(workspace_id).ok().map(|ws| ws.name)
    }

    /// Best-effort non-blocking thread title lookup used when building exit-barrier summaries.
    pub(crate) fn cached_thread_title_sync(&self, thread_id: uuid::Uuid) -> Option<String> {
        let state = self.inner.state.try_lock().ok()?;
        state.store.thread(thread_id).ok().and_then(|t| t.title)
    }

    /// Loads one persisted thread record annotated with live instance and execution-root availability.
    pub(crate) async fn thread_record(
        &self,
        thread_id: uuid::Uuid,
    ) -> Result<Thread, RuntimeError> {
        let mut thread = {
            let state = self.inner.state.lock().await;
            state.ensure_thread_visible(thread_id)?;
            state.store.thread(thread_id)?
        };
        self.annotate_thread_instance_status(&mut thread);
        Ok(thread)
    }

    /// Marks `thread.instance_deleted` and live `thread.execution_root_available` status.
    pub(in crate::runtime) fn annotate_thread_instance_status(&self, thread: &mut Thread) {
        thread.instance_deleted = !self
            .inner
            .instance_resolver
            .instance_exists(&thread.instance_id);
        thread.execution_root_available = if thread.provider.server_url.is_some() {
            true
        } else {
            thread.execution_root().is_dir()
        };
    }

    /// Returns the currently observed runtime physical disk-full degradation status.
    pub fn disk_full_status(&self) -> crate::storage::RuntimeDiskFullStatus {
        self.inner
            .last_disk_full
            .read()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone()
    }

    /// Subscribes to live runtime physical disk-full status changes (`DISK_FULL_EVENT`).
    pub fn subscribe_disk_full(
        &self,
    ) -> broadcast::Receiver<crate::storage::RuntimeDiskFullStatus> {
        self.inner.disk_full_events.subscribe()
    }

    /// Records and broadcasts a physical disk-full degradation notice when `error` indicates `SQLITE_FULL`/`ENOSPC`.
    pub fn report_disk_full_if_applicable(&self, error: &RuntimeError) -> bool {
        let is_disk_full = matches!(error, RuntimeError::Storage(err) if err.is_disk_full());
        if !is_disk_full {
            return false;
        }
        let available = crate::storage::SystemDiskSpaceProbe.available_bytes(&self.inner.data_dir);
        let status = crate::storage::RuntimeDiskFullStatus {
            disk_full: true,
            message: Some("物理磁盘空间不足，已暂停新写入，请释放磁盘空间后重试".into()),
            required_bytes: None,
            available_bytes: available,
            detected_at_ms: Some(crate::support::now_epoch_millis()),
        };
        *self
            .inner
            .last_disk_full
            .write()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = status.clone();
        let _ = self.inner.disk_full_events.send(status);
        true
    }

    /// Re-checks disk availability and clears the runtime disk-full degradation state when space is available.
    pub fn clear_disk_full_status(&self) -> crate::storage::RuntimeDiskFullStatus {
        let status = crate::storage::RuntimeDiskFullStatus::default();
        *self
            .inner
            .last_disk_full
            .write()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = status.clone();
        let _ = self.inner.disk_full_events.send(status.clone());
        status
    }

    /// Creates a verified managed binary snapshot of `agent.sqlite3` inside `<data_dir>/backups/`.
    pub async fn create_database_backup(
        &self,
        reason: crate::storage::DatabaseBackupReason,
    ) -> Result<crate::storage::DatabaseBackupEntry, RuntimeError> {
        let state = self.inner.state.lock().await;
        state
            .store
            .create_managed_backup(&self.inner.data_dir, reason)
    }

    /// Exports a verified atomic binary snapshot of `agent.sqlite3` to `target_path`.
    pub async fn export_database_snapshot(&self, target_path: &Path) -> Result<u64, RuntimeError> {
        let state = self.inner.state.lock().await;
        state.store.export_snapshot(target_path)
    }

    /// Releases OS handles to `agent.sqlite3` and `agent.lock` after shutdown by swapping in a
    /// dormant in-memory store, enabling Windows-safe cold database replacement and cleanup.
    pub async fn release_storage_handles(&self) -> Result<(), RuntimeError> {
        let mut state = self.inner.state.lock().await;
        state.shutting_down = true;
        state.store = Store::open_in_memory()?;
        Ok(())
    }

    /// Resolves a registered provider adapter by identifier.
    pub(in crate::runtime) fn provider(
        &self,
        id: &str,
    ) -> Result<Arc<dyn ProviderAdapter>, RuntimeError> {
        self.inner.providers.get(id).cloned().ok_or_else(|| {
            RuntimeError::Core(crate::error::RuntimeCoreError::UnknownProvider(id.into()))
        })
    }
}

/// Indexes registered provider adapters by their static provider identifier.
fn collect_provider_map(
    providers: impl IntoIterator<Item = Arc<dyn ProviderAdapter>>,
) -> BTreeMap<&'static str, Arc<dyn ProviderAdapter>> {
    providers
        .into_iter()
        .map(|provider| (provider.description().id, provider))
        .collect()
}

#[cfg(test)]
mod tests;
