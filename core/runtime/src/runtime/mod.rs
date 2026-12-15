//! Top-level `AgentRuntime` assembly, configuration options, startup initialization,
//! shared internal helpers, and submodule re-exports.

mod activity;
mod catalog;
mod commands;
mod compaction;
mod connection;
mod dispatch;
mod fork;
mod hooks;
mod import;
mod lifecycle;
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
    storage::{HistoryPagePolicy, SearchPolicy, StoreHandle},
    turn::live::StreamingConfig,
    usage::{PricingCatalogService, UsagePolicy},
};

pub use self::catalog::{
    CatalogCachePolicy, DEFAULT_CATALOG_TTL, MAX_CATALOG_WORKSPACES_PER_PROVIDER,
};
pub use self::compaction::{CompactionPolicy, MAX_POST_COMPACTION_TURNS_PER_THREAD};
pub use self::connection::INTERRUPT_DEADLINE;
pub use self::fork::ForkPolicy;
pub(crate) use self::fork::ForkWorktreeDestination;
pub(crate) use self::hooks::{
    CheckpointExitSummaryProvider, CheckpointHookFuture, CheckpointLifecycleHook,
};
pub use self::import::ImportPolicy;
pub use self::resolver::DefaultProviderInstanceResolver;
pub use self::services::{RuntimeServices, RuntimeServicesOptions};
pub use self::state::MAX_CONNECTION_NOTICES;
use self::{
    catalog::ProviderCatalogCache,
    compaction::CompactionRegistry,
    connection::ProbePreemptionCoordinator,
    hooks::LifecycleHooks,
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
/// Production hosts use `Default`; tests configure tighter limits
/// through the same public seam without touching internal state.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct RuntimeOptions {
    pub streaming: StreamingConfig,
    pub history_page: HistoryPagePolicy,
    pub search: SearchPolicy,
    pub catalog: CatalogCachePolicy,
    pub compaction: CompactionPolicy,
    pub fork: ForkPolicy,
    pub import: ImportPolicy,
    pub usage: UsagePolicy,
}

impl Default for RuntimeOptions {
    /// Builds production runtime policies.
    fn default() -> Self {
        Self {
            streaming: StreamingConfig::default(),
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

/// Runs a non-fatal local usage rollup and pruning pass on startup to enforce retention bounds.
fn run_startup_usage_rollup(
    store: &StoreHandle,
    usage: UsagePolicy,
    pricing: &dyn crate::usage::PricingResolver,
) {
    let _ = store.with_writer_sync(|store| {
        let _ = store.rollup_and_prune_usage(crate::support::now_epoch_millis(), usage, pricing);
        Ok(())
    });
}

/// Constructs the initial mutex-guarded `State` for a newly opened runtime instance.
fn build_initial_runtime_state(
    weak_inner: std::sync::Weak<RuntimeInner>,
    store: StoreHandle,
    attachments: AttachmentManager,
    options: RuntimeOptions,
) -> Mutex<State> {
    Mutex::new(State {
        weak_inner,
        store,
        attachments,
        history_page: options.history_page,
        connections: HashMap::new(),
        live_turns: HashMap::new(),
        live_turn_timers: HashMap::new(),
        write_leases: WriteLeaseRegistry::default(),
        compactions: CompactionRegistry::default(),
        pending_handoffs: HashMap::new(),
        in_flight_handoffs: HashMap::new(),
        catalog_cache: ProviderCatalogCache::new(options.catalog),
        extensions_discovery_cache: lru::LruCache::new(
            std::num::NonZeroUsize::new(
                commands::extensions::MAX_EXTENSIONS_DISCOVERY_CACHE_ENTRIES,
            )
            .expect("extensions discovery cache cap must be non-zero"),
        ),
        thread_seqs: HashMap::new(),
        subscriptions: HashMap::new(),
        deleting_threads: HashSet::new(),
        shutting_down: false,
    })
}

/// Spawns background attachment sweeps, idle connection reclamation, usage rollups, and pricing refresh.
fn spawn_periodic_maintenance_task(inner: &Arc<RuntimeInner>) {
    let Ok(handle) = tokio::runtime::Handle::try_current() else {
        return;
    };
    let weak = Arc::downgrade(inner);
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
        }
    });
}

impl AgentRuntime {
    /// Opens the session store, registers providers, and initializes the runtime with default options.
    pub fn open(
        database_path: &Path,
        providers: impl IntoIterator<Item = Arc<dyn ProviderAdapter>>,
    ) -> Result<Self, RuntimeError> {
        Self::open_with_options(database_path, providers, RuntimeOptions::default())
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

    /// Opens the runtime with explicit streaming, pagination, and search policies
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

    /// Initializes the session store with the current baseline, attachment sweeper, and `RuntimeInner`.
    fn open_with_runtime_resolver(
        database_path: &Path,
        providers: BTreeMap<&'static str, Arc<dyn ProviderAdapter>>,
        options: RuntimeOptions,
        instance_resolver: Arc<dyn RuntimeInstanceResolver>,
    ) -> Result<Self, RuntimeError> {
        let (store, reconciled_turns) = StoreHandle::open(database_path)?;
        let attachments = AttachmentManager::for_database(database_path);
        // Perform a non-fatal startup sweep of expired `.part` (>1h) and unclaimed staged (>24h) files.
        let _ = attachments.sweep_expired(STAGED_PART_TTL, STAGED_FILE_TTL);
        let data_dir = database_path
            .parent()
            .filter(|parent| !parent.as_os_str().is_empty())
            .unwrap_or_else(|| Path::new("."));
        let pricing_service = Arc::new(PricingCatalogService::in_data_dir(data_dir));
        let initial_pricing_status = pricing_service.status();
        let initial_pricing_resolver: Arc<dyn crate::usage::PricingResolver> =
            pricing_service.clone();
        let quota_cache_path = (database_path != Path::new(":memory:")).then(|| {
            data_dir
                .join("cache")
                .join(commands::usage::QUOTA_WINDOWS_CACHE_FILENAME)
        });
        let initial_quota_windows = quota_cache_path
            .as_deref()
            .map(commands::usage::load_persisted_quota_windows)
            .unwrap_or_default();
        let (quota_events_tx, _) = tokio::sync::broadcast::channel(32);
        let (thread_activity_tx, _) =
            tokio::sync::broadcast::channel(activity::THREAD_ACTIVITY_EVENT_CAPACITY);
        // Run a non-fatal local rollup & pruning pass on startup to enforce the 90d / 200k-row bound.
        run_startup_usage_rollup(&store, options.usage, initial_pricing_resolver.as_ref());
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
            usage_rollup_in_flight: std::sync::atomic::AtomicBool::new(false),
            instance_probes: StdRwLock::new(HashMap::new()),
            instance_failures: StdRwLock::new(HashMap::new()),
            instance_quota_windows: StdRwLock::new(initial_quota_windows),
            quota_cache_path,
            quota_disk_write_lock: Arc::new(StdMutex::new(())),
            quota_cache_dirty: std::sync::atomic::AtomicBool::new(false),
            quota_persist_scheduled: std::sync::atomic::AtomicBool::new(false),
            quota_push_throttle: StdMutex::new(HashMap::new()),
            quota_events_tx,
            thread_activity_tx,
            store: store.clone(),
            history_page: options.history_page,
            search: options.search,
            attachments: attachments.clone(),
            probe_coordinator: Arc::new(ProbePreemptionCoordinator::default()),
            lifecycle_hooks: StdMutex::new(LifecycleHooks::default()),
            state: build_initial_runtime_state(weak_inner.clone(), store, attachments, options),
        });
        spawn_periodic_maintenance_task(&inner);
        Ok(Self { inner })
    }

    /// Subscribes to throttled live provider quota-window updates emitted when passive or refreshed quotas change.
    pub fn subscribe_quota_updates(
        &self,
    ) -> tokio::sync::broadcast::Receiver<crate::usage::RuntimeQuotaUpdatedEvent> {
        self.inner.quota_events_tx.subscribe()
    }

    /// Subscribes to non-sensitive lightweight thread activity transitions across all workspaces.
    pub fn subscribe_thread_activity(
        &self,
    ) -> tokio::sync::broadcast::Receiver<crate::host_contracts::ThreadActivityEvent> {
        self.inner.thread_activity_tx.subscribe()
    }

    /// Returns the number of committed SQLite write transactions executed by this runtime.
    #[cfg(test)]
    pub(crate) async fn store_write_tx_count(&self) -> usize {
        let store = self.inner.store.clone();
        tokio::task::spawn_blocking(move || store.with_writer_sync(|s| Ok(s.write_tx_count())))
            .await
            .ok()
            .and_then(Result::ok)
            .unwrap_or(0)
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
            .expect("lock poisoned") = resolver;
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
            .expect("lock poisoned")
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
            .expect("lock poisoned") = Some(provider);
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
            .expect("lock poisoned") = provider;
    }

    /// Returns the currently recognized managed worktree root directories from the active provider.
    pub fn managed_worktree_roots(&self) -> Vec<PathBuf> {
        self.inner
            .worktree_roots_provider
            .read()
            .expect("lock poisoned")
            .managed_worktree_roots()
    }

    /// Returns the active root directory where newly created managed worktrees should be placed.
    pub fn active_worktree_root(&self) -> Option<PathBuf> {
        self.inner
            .worktree_roots_provider
            .read()
            .expect("lock poisoned")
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
            .expect("lock poisoned") = gate;
    }

    /// Returns a cloned handle to the active synchronous worktree removal gate.
    pub(in crate::runtime) fn worktree_removal_gate(
        &self,
    ) -> Arc<crate::worktrees::WorktreeRemovalGate> {
        self.inner
            .worktree_removal_gate
            .read()
            .expect("lock poisoned")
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
            .expect("lock poisoned") = Some(provider);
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
        self.inner
            .store
            .read(move |store| Ok(store.workspace(workspace_id)?.path))
            .await
    }

    /// Best-effort non-blocking workspace name lookup used when building exit-barrier summaries.
    pub(crate) fn cached_workspace_name_sync(&self, workspace_id: uuid::Uuid) -> Option<String> {
        self.inner
            .store
            .with_reader_sync(|store| Ok(store.workspace(workspace_id).ok().map(|ws| ws.name)))
            .ok()
            .flatten()
    }

    /// Best-effort non-blocking thread title lookup used when building exit-barrier summaries.
    pub(crate) fn cached_thread_title_sync(&self, thread_id: uuid::Uuid) -> Option<String> {
        self.inner
            .store
            .with_reader_sync(|store| Ok(store.thread(thread_id).ok().and_then(|t| t.title)))
            .ok()
            .flatten()
    }

    /// Loads one persisted thread record annotated with live instance and execution-root availability.
    pub(crate) async fn thread_record(
        &self,
        thread_id: uuid::Uuid,
    ) -> Result<Thread, RuntimeError> {
        {
            let state = self.inner.state.lock().await;
            state.ensure_thread_visible(thread_id)?;
        }
        let mut thread = self
            .inner
            .store
            .read(move |store| store.thread(thread_id))
            .await?;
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

    /// Exports a verified atomic binary snapshot of `agent.sqlite3` to `target_path`.
    pub async fn export_database_snapshot(&self, target_path: &Path) -> Result<u64, RuntimeError> {
        if self.inner.state.lock().await.shutting_down {
            return Err(crate::RuntimeCoreError::ShuttingDown.into());
        }
        let target_path = target_path.to_path_buf();
        self.inner
            .store
            .read(move |store| store.export_snapshot(&target_path))
            .await
    }

    /// Releases OS handles to `agent.sqlite3` after shutdown by dropping the read pool and
    /// swapping in a dormant in-memory writer store for Windows-safe cold replacement and cleanup.
    pub async fn release_storage_handles(&self) -> Result<(), RuntimeError> {
        {
            let mut state = self.inner.state.lock().await;
            state.shutting_down = true;
        }
        self.inner.store.release_handles().await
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
