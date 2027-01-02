//! Fluent immutable composition builder opening `AgentRuntime` or the full `RuntimeServices`
//! sibling bundle from one configuration pass without post-construction setters.

use std::{
    collections::{BTreeMap, HashMap, HashSet},
    num::NonZeroUsize,
    path::{Path, PathBuf},
    sync::{Arc, Mutex as StdMutex, OnceLock},
};

use pamu_provider_api::{
    DefaultExternalMcpResolver, ExternalMcpResolver, ProviderAdapter, ProviderInstanceResolver,
};
use tokio::sync::{Mutex, broadcast};
use tokio_util::{sync::CancellationToken, task::TaskTracker};

use crate::{
    RuntimeError,
    attachments::{AttachmentManager, PERIODIC_SWEEP_INTERVAL, STAGED_FILE_TTL, STAGED_PART_TTL},
    extensions::ExtensionsCoordinator,
    model::ExitBlockerSource,
    pull_requests::{PullRequestProvider, PullRequestProviderRegistry},
    storage::StoreHandle,
    usage::{PricingCatalogService, PricingResolver, UsageCoordinator},
    workspace::{
        ManagedWorktreeRootsProvider, StaticManagedWorktreeRoots, default_worktrees_directory,
    },
    worktrees::WorktreeRemovalGate,
};

use super::{
    AgentRuntime, DefaultProviderInstanceResolver, RuntimeOptions, RuntimeServices,
    RuntimeServicesOptions, activity,
    catalog::ProviderCatalogCache,
    command_rules::{NoopWorkspaceCommandRulesProvider, WorkspaceCommandRulesProvider},
    compaction::CompactionRegistry,
    hooks::{CheckpointLifecycleHook, LifecycleHooks, SiblingBindings},
    resolver::{HostInstanceResolver, ProbePreemptionCoordinator, RuntimeInstanceResolver},
    services::assemble_runtime_services,
    state::{RuntimeInner, State},
};

/// Immutable composition builder replacing telescoping `open*` constructors and post-construction setters.
pub struct RuntimeBuilder {
    database_path: PathBuf,
    providers: Vec<Arc<dyn ProviderAdapter>>,
    options: RuntimeServicesOptions,
    instance_resolver: Option<Arc<dyn ProviderInstanceResolver>>,
    external_mcp_resolver: Option<Arc<dyn ExternalMcpResolver>>,
    disabled_user_skills_provider: Option<Arc<dyn crate::extensions::DisabledUserSkillsProvider>>,
    workspace_command_rules_provider: Option<Arc<dyn WorkspaceCommandRulesProvider>>,
    worktree_roots_provider: Option<Arc<dyn ManagedWorktreeRootsProvider>>,
    pull_request_provider: Option<Arc<dyn PullRequestProvider>>,
    gitlab_pull_request_provider: Option<Arc<dyn PullRequestProvider>>,
    pull_request_registry: Option<PullRequestProviderRegistry>,
    pricing_resolver: Option<Arc<dyn PricingResolver>>,
    pricing_catalog_service: Option<Arc<PricingCatalogService>>,
    internal_mcp_bridge: Option<Arc<dyn crate::mcp::InternalMcpBridge>>,
    exit_blocker_sources: Vec<Arc<dyn ExitBlockerSource>>,
    pub(super) checkpoint_lifecycle_hook: Option<Arc<dyn CheckpointLifecycleHook>>,
}

impl RuntimeBuilder {
    /// Creates a builder targeting `database_path` with registered `providers` and default policies.
    pub fn new(
        database_path: impl AsRef<Path>,
        providers: impl IntoIterator<Item = Arc<dyn ProviderAdapter>>,
    ) -> Self {
        Self {
            database_path: database_path.as_ref().to_path_buf(),
            providers: providers.into_iter().collect(),
            options: RuntimeServicesOptions::default(),
            instance_resolver: None,
            external_mcp_resolver: None,
            disabled_user_skills_provider: None,
            workspace_command_rules_provider: None,
            worktree_roots_provider: None,
            pull_request_provider: None,
            gitlab_pull_request_provider: None,
            pull_request_registry: None,
            pricing_resolver: None,
            pricing_catalog_service: None,
            internal_mcp_bridge: None,
            exit_blocker_sources: Vec::new(),
            checkpoint_lifecycle_hook: None,
        }
    }

    /// Configures conversation-core policies for `AgentRuntime`.
    pub fn runtime_options(mut self, options: RuntimeOptions) -> Self {
        self.options.runtime = options;
        self
    }

    /// Configures combined policies for `AgentRuntime` and all sibling services.
    pub fn services_options(mut self, options: RuntimeServicesOptions) -> Self {
        self.options = options;
        self
    }

    /// Injects a custom host `ProviderInstanceResolver` for multi-instance config and secret hydration.
    pub fn instance_resolver(mut self, resolver: Arc<dyn ProviderInstanceResolver>) -> Self {
        self.instance_resolver = Some(resolver);
        self
    }

    /// Injects a custom host `ExternalMcpResolver` supplying user external MCP configs and secrets.
    pub fn external_mcp_resolver(mut self, resolver: Arc<dyn ExternalMcpResolver>) -> Self {
        self.external_mcp_resolver = Some(resolver);
        self
    }

    /// Injects a custom `DisabledUserSkillsProvider` enforcing host `disabledUserSkills` on turn dispatch.
    pub fn disabled_user_skills_provider(
        mut self,
        provider: Arc<dyn crate::extensions::DisabledUserSkillsProvider>,
    ) -> Self {
        self.disabled_user_skills_provider = Some(provider);
        self
    }

    /// Injects a custom `WorkspaceCommandRulesProvider` supplying persisted per-workspace command rules.
    pub fn workspace_command_rules_provider(
        mut self,
        provider: Arc<dyn WorkspaceCommandRulesProvider>,
    ) -> Self {
        self.workspace_command_rules_provider = Some(provider);
        self
    }

    /// Injects a custom `ManagedWorktreeRootsProvider` supplying active and legacy managed worktree roots.
    pub fn worktree_roots_provider(
        mut self,
        provider: Arc<dyn ManagedWorktreeRootsProvider>,
    ) -> Self {
        self.worktree_roots_provider = Some(provider);
        self
    }

    /// Injects a custom GitHub `PullRequestProvider` used when assembling `RuntimeServices`.
    pub fn pull_request_provider(mut self, provider: Arc<dyn PullRequestProvider>) -> Self {
        self.pull_request_provider = Some(provider);
        self
    }

    /// Injects a custom GitLab `PullRequestProvider` used when assembling `RuntimeServices`.
    pub fn gitlab_pull_request_provider(mut self, provider: Arc<dyn PullRequestProvider>) -> Self {
        self.gitlab_pull_request_provider = Some(provider);
        self
    }

    /// Injects an explicit multi-forge `PullRequestProviderRegistry` when assembling `RuntimeServices`.
    pub fn pull_request_registry(mut self, registry: PullRequestProviderRegistry) -> Self {
        self.pull_request_registry = Some(registry);
        self
    }

    /// Injects a custom `PricingResolver` (disables automatic remote pricing refreshes).
    pub fn pricing_resolver(mut self, resolver: Arc<dyn PricingResolver>) -> Self {
        self.pricing_resolver = Some(resolver);
        self
    }

    /// Injects an explicit `PricingCatalogService` bound as both sync service and default resolver.
    pub fn pricing_catalog_service(mut self, service: Arc<PricingCatalogService>) -> Self {
        self.pricing_catalog_service = Some(service);
        self
    }

    /// Injects an `InternalMcpBridge` provisioning per-thread internal loopback MCP access.
    pub fn internal_mcp_bridge(mut self, bridge: Arc<dyn crate::mcp::InternalMcpBridge>) -> Self {
        self.internal_mcp_bridge = Some(bridge);
        self
    }

    /// Registers an additional `ExitBlockerSource` queried by `AgentRuntime::exit_summary`.
    pub fn exit_blocker_source(mut self, source: Arc<dyn ExitBlockerSource>) -> Self {
        self.exit_blocker_sources.push(source);
        self
    }

    /// Opens SQLite, initializes coordinators, seals immutable bindings, and returns `AgentRuntime`.
    pub fn build(self) -> Result<AgentRuntime, RuntimeError> {
        let (runtime, parts) = self.open_core()?;
        let _ = runtime.inner.sibling_bindings.set(SiblingBindings {
            exit_blocker_sources: parts.exit_blocker_sources,
            checkpoint_hook: parts.checkpoint_lifecycle_hook,
            lifecycle_hooks: LifecycleHooks::default(),
        });
        Ok(runtime)
    }

    /// Opens SQLite, wires `AgentRuntime` with all 9 sibling services, seals bindings once, and returns `RuntimeServices`.
    pub fn build_services(self) -> Result<RuntimeServices, RuntimeError> {
        let (runtime, parts) = self.open_core()?;
        let pull_request_registry = if let Some(registry) = parts.pull_request_registry {
            registry
        } else if parts.pull_request_provider.is_some()
            || parts.gitlab_pull_request_provider.is_some()
        {
            let mut registry = PullRequestProviderRegistry::new();
            if let Some(github) = parts.pull_request_provider {
                registry = registry.with_github(github);
            }
            if let Some(gitlab) = parts.gitlab_pull_request_provider {
                registry = registry.with_gitlab(gitlab);
            }
            registry
        } else {
            PullRequestProviderRegistry::default_cli()
        };
        Ok(assemble_runtime_services(
            runtime,
            parts.options,
            pull_request_registry,
            parts.exit_blocker_sources,
            parts.checkpoint_lifecycle_hook,
        ))
    }

    /// Opens SQLite, constructs `UsageCoordinator` and `ExtensionsCoordinator`, and returns an unsealed `AgentRuntime`.
    fn open_core(self) -> Result<(AgentRuntime, SiblingAssemblyParts), RuntimeError> {
        let providers: BTreeMap<&'static str, Arc<dyn ProviderAdapter>> = self
            .providers
            .into_iter()
            .map(|provider| (provider.description().id, provider))
            .collect();
        let runtime_resolver: Arc<dyn RuntimeInstanceResolver> = match self.instance_resolver {
            Some(resolver) => Arc::new(HostInstanceResolver::new(resolver)),
            None => Arc::new(DefaultProviderInstanceResolver::from_providers(&providers)),
        };
        let (store, reconciled_turns) = StoreHandle::open(&self.database_path)?;
        let followup_summaries = store.read_sync(|s| s.load_followup_queue_summaries())?;
        let attachments = AttachmentManager::for_database(&self.database_path);
        // Perform a non-fatal startup sweep of expired `.part` (>1h) and unclaimed staged (>24h) files.
        let _ = attachments.sweep_expired(STAGED_PART_TTL, STAGED_FILE_TTL);

        let shutdown_token = CancellationToken::new();
        let task_tracker = TaskTracker::new();
        let usage = UsageCoordinator::new(
            store.clone(),
            &self.database_path,
            self.options.runtime.usage,
            Arc::clone(&runtime_resolver),
            self.pricing_catalog_service,
            self.pricing_resolver,
            shutdown_token.clone(),
            task_tracker.clone(),
        );
        let mcp_resolver: Arc<dyn ExternalMcpResolver> = self
            .external_mcp_resolver
            .unwrap_or_else(|| Arc::new(DefaultExternalMcpResolver));
        let extensions =
            ExtensionsCoordinator::new(store.clone(), mcp_resolver, &self.database_path);
        let disabled_user_skills_provider: Arc<dyn crate::extensions::DisabledUserSkillsProvider> =
            self.disabled_user_skills_provider
                .unwrap_or_else(|| Arc::new(crate::extensions::NoopDisabledUserSkillsProvider));
        let workspace_command_rules_provider: Arc<dyn WorkspaceCommandRulesProvider> = self
            .workspace_command_rules_provider
            .unwrap_or_else(|| Arc::new(NoopWorkspaceCommandRulesProvider));
        let worktree_roots: Arc<dyn ManagedWorktreeRootsProvider> =
            self.worktree_roots_provider.unwrap_or_else(|| {
                Arc::new(StaticManagedWorktreeRoots::new(
                    self.database_path
                        .parent()
                        .filter(|parent| !parent.as_os_str().is_empty())
                        .map(default_worktrees_directory),
                ))
            });
        let (thread_activity_tx, _) = broadcast::channel(activity::THREAD_ACTIVITY_EVENT_CAPACITY);
        let tokio_handle = OnceLock::new();
        if let Ok(handle) = tokio::runtime::Handle::try_current() {
            let _ = tokio_handle.set(handle);
        }

        let internal_mcp_bridge = OnceLock::new();
        if let Some(bridge) = self.internal_mcp_bridge {
            let _ = internal_mcp_bridge.set(bridge);
        }
        let runtime_options = self.options.runtime;
        let inner = Arc::new_cyclic(|weak_inner| RuntimeInner {
            tokio_handle,
            providers,
            instance_resolver: runtime_resolver,
            disabled_user_skills_provider,
            workspace_command_rules_provider,
            worktree_roots_provider: worktree_roots,
            worktree_removal_gate: Arc::new(WorktreeRemovalGate::default()),
            sibling_bindings: OnceLock::new(),
            internal_mcp_bridge,
            usage,
            extensions,
            catalog_cache: StdMutex::new(ProviderCatalogCache::new(runtime_options.catalog)),
            reconciled_turns,
            options: runtime_options,
            thread_activity_tx,
            store: store.clone(),
            attachments: attachments.clone(),
            probe_coordinator: Arc::new(ProbePreemptionCoordinator::default()),
            shutdown_token,
            task_tracker,
            state: build_initial_runtime_state(weak_inner.clone(), followup_summaries),
        });
        spawn_periodic_maintenance_task(&inner);
        Ok((
            AgentRuntime { inner },
            SiblingAssemblyParts {
                options: self.options,
                pull_request_provider: self.pull_request_provider,
                gitlab_pull_request_provider: self.gitlab_pull_request_provider,
                pull_request_registry: self.pull_request_registry,
                exit_blocker_sources: self.exit_blocker_sources,
                checkpoint_lifecycle_hook: self.checkpoint_lifecycle_hook,
            },
        ))
    }
}

/// Remaining builder fields handed off to sibling assembly after core runtime initialization.
struct SiblingAssemblyParts {
    options: RuntimeServicesOptions,
    pull_request_provider: Option<Arc<dyn PullRequestProvider>>,
    gitlab_pull_request_provider: Option<Arc<dyn PullRequestProvider>>,
    pull_request_registry: Option<PullRequestProviderRegistry>,
    exit_blocker_sources: Vec<Arc<dyn ExitBlockerSource>>,
    checkpoint_lifecycle_hook: Option<Arc<dyn CheckpointLifecycleHook>>,
}

/// Constructs the initial mutex-guarded `State` for a newly opened runtime instance.
fn build_initial_runtime_state(
    weak_inner: std::sync::Weak<RuntimeInner>,
    followup_summaries: Vec<(uuid::Uuid, usize, bool)>,
) -> Mutex<State> {
    Mutex::new(State {
        weak_inner,
        connections: HashMap::new(),
        live_turns: HashMap::new(),
        live_turn_timers: HashMap::new(),
        pre_dispatch_turns: HashMap::new(),
        committing_turns: HashMap::new(),
        starting_send_turns: HashSet::new(),
        reconfiguring_threads: HashSet::new(),
        compactions: CompactionRegistry::default(),
        followups: super::followups::FollowupRuntimeRegistry::from_summaries(followup_summaries),
        pending_handoffs: lru::LruCache::new(
            NonZeroUsize::new(super::state::MAX_PENDING_HANDOFFS)
                .expect("pending handoffs cache cap must be non-zero"),
        ),
        in_flight_handoffs: HashMap::new(),
        confirmed_handoff_ids: lru::LruCache::new(
            NonZeroUsize::new(128).expect("confirmed handoff cache cap must be non-zero"),
        ),
        thread_seqs: HashMap::new(),
        thread_meta: lru::LruCache::new(
            NonZeroUsize::new(super::state::MAX_CACHED_THREAD_META)
                .expect("cached thread meta cap must be non-zero"),
        ),
        subscriptions: HashMap::new(),
        deleting_threads: HashSet::new(),
        pending_persist: super::state::PersistBatch::default(),
        shutting_down: false,
    })
}

/// Spawns background attachment sweeps, idle connection reclamation, usage rollups, and pricing refresh,
/// bound to `inner.shutdown_token` and `inner.task_tracker` so shutdown cancels it immediately.
fn spawn_periodic_maintenance_task(inner: &Arc<RuntimeInner>) {
    let Ok(handle) = tokio::runtime::Handle::try_current() else {
        return;
    };
    let weak = Arc::downgrade(inner);
    let token = inner.shutdown_token.clone();
    let tracked = inner.task_tracker.track_future(async move {
        let mut ticker = tokio::time::interval(PERIODIC_SWEEP_INTERVAL);
        ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        tokio::select! {
            biased;
            _ = token.cancelled() => return,
            _ = ticker.tick() => {}
        }
        loop {
            tokio::select! {
                biased;
                _ = token.cancelled() => break,
                _ = ticker.tick() => {}
            }
            if token.is_cancelled() {
                break;
            }
            let Some(inner) = weak.upgrade() else {
                break;
            };
            let attachments = inner.attachments.clone();
            let _ = tokio::task::spawn_blocking(move || {
                let _ = attachments.sweep_expired(STAGED_PART_TTL, STAGED_FILE_TTL);
            })
            .await;
            if token.is_cancelled() {
                break;
            }
            let runtime = AgentRuntime { inner };
            let _ = runtime
                .reclaim_idle_connections(std::time::Duration::from_secs(30 * 60))
                .await;
            if token.is_cancelled() {
                break;
            }
            let _ = runtime.inner.store.shrink_memory().await;
            let _ = runtime
                .run_usage_rollup_now(crate::support::now_epoch_millis())
                .await;
            if !token.is_cancelled() && runtime.inner.usage.pricing_auto_refresh() {
                let _ = runtime.sync_model_pricing_mode(false).await;
            }
        }
    });
    handle.spawn(tracked);
}
