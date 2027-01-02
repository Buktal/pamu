//! Host-independent usage telemetry, dynamic pricing catalog synchronization, probe/failure
//! runtime status tracking, and coalesced per-instance quota window caching (ADR 0016).
//! Owns its `StoreHandle`, caches, and broadcast channel directly without routing through `AgentRuntime`.

use std::{
    collections::HashMap,
    num::NonZeroUsize,
    path::Path,
    sync::{
        Arc, RwLock as StdRwLock,
        atomic::{AtomicBool, Ordering},
    },
};

use lru::LruCache;

use pamu_provider_api::{
    FailureDetail, MAX_PROVIDER_INSTANCES, ProviderCapabilities, ProviderInstanceDescriptor,
    ProviderStatus, ProviderUnavailableKind, TurnStatus, TurnUsageReport,
};
use tokio::sync::broadcast;
use tokio_util::{sync::CancellationToken, task::TaskTracker};
use uuid::Uuid;

use crate::{
    RuntimeError,
    model::Thread,
    runtime::RuntimeInstanceResolver,
    storage::{NewUsageRecordInput, StoreHandle, UsageRollupOutcome},
    support::now_epoch_millis,
    usage::{
        PricingCatalogService, PricingResolver, PricingSyncStatus, ProviderRuntimeStatusItem,
        QuotaWindowSlot, RuntimeInstanceFailureSummary, RuntimeQuotaUpdatedEvent,
        RuntimeStatusSnapshot, ThreadUsageSummary, UsageDashboardQuery, UsageDashboardSnapshot,
        UsagePolicy, UsageResetResult, pricing::InstanceOverridePricingResolver,
        quota_cache::QuotaWindowTracker, usd_to_nanodollars,
    },
};

/// Cached readiness snapshot captured whenever `probe_instance` or `probe` runs.
#[derive(Clone, Debug)]
pub(crate) struct CachedInstanceProbe {
    pub available: bool,
    pub unavailable_kind: Option<ProviderUnavailableKind>,
    pub status_message: Option<String>,
    pub capabilities: Option<ProviderCapabilities>,
    pub config_fingerprint: Option<String>,
    pub probed_at_ms: i64,
}

/// Self-contained coordinator managing usage dashboards, dynamic pricing sync, passive runtime
/// readiness/failure tracking, and throttled per-instance quota window persistence.
pub(crate) struct UsageCoordinator {
    store: StoreHandle,
    usage_policy: UsagePolicy,
    instance_resolver: Arc<dyn RuntimeInstanceResolver>,
    pricing_service: Arc<PricingCatalogService>,
    custom_pricing_resolver: Option<Arc<dyn PricingResolver>>,
    pricing_auto_refresh: bool,
    pricing_status: StdRwLock<PricingSyncStatus>,
    usage_rollup_in_flight: AtomicBool,
    instance_probes: StdRwLock<LruCache<String, CachedInstanceProbe>>,
    instance_failures: StdRwLock<LruCache<String, RuntimeInstanceFailureSummary>>,
    quota_tracker: Arc<QuotaWindowTracker>,
    shutdown_token: CancellationToken,
    task_tracker: TaskTracker,
}

/// Returns the non-zero LRU capacity bounding per-instance telemetry maps.
fn provider_instance_lru_cap() -> NonZeroUsize {
    NonZeroUsize::new(MAX_PROVIDER_INSTANCES.max(1)).expect("instance cap must be non-zero")
}

impl UsageCoordinator {
    /// Initializes a `UsageCoordinator`, loads persisted quota cache, and runs startup usage rollup.
    #[expect(
        clippy::too_many_arguments,
        reason = "coordinator wiring keeps explicit dependency seams without a throwaway config wrapper"
    )]
    pub(crate) fn new(
        store: StoreHandle,
        database_path: &Path,
        usage_policy: UsagePolicy,
        instance_resolver: Arc<dyn RuntimeInstanceResolver>,
        custom_pricing_service: Option<Arc<PricingCatalogService>>,
        custom_pricing_resolver: Option<Arc<dyn PricingResolver>>,
        shutdown_token: CancellationToken,
        task_tracker: TaskTracker,
    ) -> Arc<Self> {
        let data_dir = database_path
            .parent()
            .filter(|parent| !parent.as_os_str().is_empty())
            .unwrap_or_else(|| Path::new("."));
        let pricing_service = custom_pricing_service
            .unwrap_or_else(|| Arc::new(PricingCatalogService::in_data_dir(data_dir)));
        let initial_pricing_status = pricing_service.status();
        let pricing_auto_refresh = custom_pricing_resolver.is_none();
        let quota_tracker = QuotaWindowTracker::new(
            database_path,
            data_dir,
            shutdown_token.clone(),
            task_tracker.clone(),
        );
        let pricing_resolver_init: Arc<dyn PricingResolver> = match &custom_pricing_resolver {
            Some(resolver) => Arc::clone(resolver),
            None => Arc::new(InstanceOverridePricingResolver::new(
                Arc::clone(&pricing_service),
                instance_resolver.list_pricing_policies(),
            )),
        };
        let _ = store.run_startup_init_sync(move |writer| {
            let _ = writer.rollup_and_prune_usage(
                now_epoch_millis(),
                usage_policy,
                pricing_resolver_init.as_ref(),
            );
            Ok(())
        });

        Arc::new(Self {
            store,
            usage_policy,
            instance_resolver,
            pricing_service,
            custom_pricing_resolver,
            pricing_auto_refresh,
            pricing_status: StdRwLock::new(initial_pricing_status),
            usage_rollup_in_flight: AtomicBool::new(false),
            instance_probes: StdRwLock::new(LruCache::new(provider_instance_lru_cap())),
            instance_failures: StdRwLock::new(LruCache::new(provider_instance_lru_cap())),
            quota_tracker,
            shutdown_token,
            task_tracker,
        })
    }

    /// Subscribes to throttled live provider quota-window updates.
    pub fn subscribe_quota_updates(&self) -> broadcast::Receiver<RuntimeQuotaUpdatedEvent> {
        self.quota_tracker.subscribe()
    }

    /// Returns whether automatic remote pricing refreshes are enabled.
    pub fn pricing_auto_refresh(&self) -> bool {
        self.pricing_auto_refresh
    }

    /// Builds a consistent point-in-time pricing resolver combining the catalog with live instance overrides.
    pub(crate) fn pricing_resolver(&self) -> Arc<dyn PricingResolver> {
        if let Some(custom) = &self.custom_pricing_resolver {
            return Arc::clone(custom);
        }
        Arc::new(InstanceOverridePricingResolver::new(
            Arc::clone(&self.pricing_service),
            self.instance_resolver.list_pricing_policies(),
        ))
    }

    /// Triggers a cooldown-gated background pricing sync when refreshable unknown-cost turns appeared.
    pub(crate) fn maybe_refresh_pricing_for_unknown_turns(
        self: &Arc<Self>,
        saw_refreshable_unknown: bool,
    ) {
        if saw_refreshable_unknown {
            self.maybe_spawn_query_pricing_refresh(now_epoch_millis());
        }
    }

    /// Idempotently persists one normalized Pamu turn usage record into `usage_records`.
    pub async fn record_usage(&self, input: NewUsageRecordInput) -> Result<bool, RuntimeError> {
        self.store
            .write(move |store| store.upsert_usage_record(&input))
            .await
    }

    /// Queries the reconciled Settings Usage Stats dashboard and triggers a cooldown- and
    /// TTL-gated pricing refresh when at least one non-loopback record used `Catalog` pricing.
    pub async fn get_usage_dashboard(
        self: &Arc<Self>,
        query: UsageDashboardQuery,
    ) -> Result<UsageDashboardSnapshot, RuntimeError> {
        let now_ms = now_epoch_millis();
        let (snapshot, saw_catalog_dependent_record) =
            self.get_usage_dashboard_at_inner(query, now_ms).await?;
        if saw_catalog_dependent_record {
            self.maybe_spawn_query_pricing_refresh(now_ms);
        }
        Ok(snapshot)
    }

    /// Queries the reconciled Settings Usage Stats dashboard anchored to an explicit `now_ms` clock.
    pub async fn get_usage_dashboard_at(
        &self,
        query: UsageDashboardQuery,
        now_ms: i64,
    ) -> Result<UsageDashboardSnapshot, RuntimeError> {
        let (snapshot, _) = self.get_usage_dashboard_at_inner(query, now_ms).await?;
        Ok(snapshot)
    }

    /// Executes the dashboard query and reports whether any non-loopback record used `Catalog` pricing.
    async fn get_usage_dashboard_at_inner(
        &self,
        query: UsageDashboardQuery,
        now_ms: i64,
    ) -> Result<(UsageDashboardSnapshot, bool), RuntimeError> {
        let (pricing, override_resolver): (
            Arc<dyn PricingResolver>,
            Option<Arc<InstanceOverridePricingResolver>>,
        ) = if let Some(custom) = &self.custom_pricing_resolver {
            (Arc::clone(custom), None)
        } else {
            let resolver = Arc::new(InstanceOverridePricingResolver::new(
                Arc::clone(&self.pricing_service),
                self.instance_resolver.list_pricing_policies(),
            ));
            let trait_obj: Arc<dyn PricingResolver> = Arc::clone(&resolver) as _;
            (trait_obj, Some(resolver))
        };
        let pricing_status = self.pricing_status.read().expect("lock poisoned").clone();
        let usage_policy = self.usage_policy;
        let snapshot = self
            .store
            .read(move |store| {
                store.query_usage_dashboard(
                    &query,
                    now_ms,
                    usage_policy,
                    pricing.as_ref(),
                    pricing_status,
                )
            })
            .await?;
        let saw_catalog_dependent = override_resolver
            .as_deref()
            .is_some_and(InstanceOverridePricingResolver::saw_catalog_dependent_record);
        Ok((snapshot, saw_catalog_dependent))
    }

    /// Queries cumulative token, cache-hit, and three-state cost metrics for a single active thread.
    pub async fn get_thread_usage_summary(
        self: &Arc<Self>,
        thread_id: Uuid,
    ) -> Result<ThreadUsageSummary, RuntimeError> {
        let pricing = self.pricing_resolver();
        let pricing_for_query = Arc::clone(&pricing);
        let summary = self
            .store
            .read(move |store| {
                store.query_thread_usage_summary(thread_id, pricing_for_query.as_ref())
            })
            .await?;
        if pricing.saw_refreshable_unknown() {
            self.maybe_spawn_query_pricing_refresh(now_epoch_millis());
        }
        Ok(summary)
    }

    /// Builds the Runtime Status snapshot covering all configured provider instances without network calls.
    pub async fn get_runtime_status(
        &self,
        descriptors: Vec<ProviderInstanceDescriptor>,
    ) -> Result<RuntimeStatusSnapshot, RuntimeError> {
        let generated_at_ms = now_epoch_millis();
        let probes: HashMap<String, CachedInstanceProbe> = self
            .instance_probes
            .read()
            .expect("lock poisoned")
            .iter()
            .map(|(k, v)| (k.clone(), v.clone()))
            .collect();
        let failures: HashMap<String, RuntimeInstanceFailureSummary> = self
            .instance_failures
            .read()
            .expect("lock poisoned")
            .iter()
            .map(|(k, v)| (k.clone(), v.clone()))
            .collect();
        let quotas = self.quota_tracker.snapshot();
        let pricing_status = self.pricing_status.read().expect("lock poisoned").clone();

        let instance_ids: Vec<String> = descriptors
            .iter()
            .map(|desc| desc.instance_id.clone())
            .collect();
        let latest_models: HashMap<String, Option<String>> = self
            .store
            .read(move |store| {
                let mut models = HashMap::with_capacity(instance_ids.len());
                for instance_id in instance_ids {
                    let latest = store.latest_observed_model_for_instance(&instance_id)?;
                    models.insert(instance_id, latest);
                }
                Ok(models)
            })
            .await?;

        let mut instances = Vec::with_capacity(descriptors.len());
        for desc in descriptors {
            let probe = probes.get(&desc.instance_id);
            instances.push(ProviderRuntimeStatusItem {
                instance_id: desc.instance_id.clone(),
                display_name: desc.display_name,
                provider: desc.provider,
                enabled: desc.enabled,
                available: probe.map(|p| p.available).unwrap_or(false),
                unavailable_kind: probe.and_then(|p| p.unavailable_kind),
                status_message: probe.and_then(|p| p.status_message.clone()),
                latest_model_id: latest_models.get(&desc.instance_id).cloned().flatten(),
                last_probe_at_ms: probe.map(|p| p.probed_at_ms),
                last_failure: failures.get(&desc.instance_id).cloned(),
                quota_windows: quotas.get(&desc.instance_id).cloned().unwrap_or_default(),
            });
        }
        Ok(RuntimeStatusSnapshot {
            generated_at_ms,
            instances,
            pricing_status,
        })
    }

    /// Explicitly clears all local usage statistics (`usage_records`, `usage_daily_rollups`).
    pub async fn reset_usage_stats(&self) -> Result<UsageResetResult, RuntimeError> {
        self.store
            .write(|store| store.reset_local_usage_stats())
            .await
    }

    /// Runs one atomic midnight-aligned rollup-and-prune pass anchored to `now_ms`.
    pub async fn run_usage_rollup_now(
        &self,
        now_ms: i64,
    ) -> Result<UsageRollupOutcome, RuntimeError> {
        let pricing = self.pricing_resolver();
        let usage_policy = self.usage_policy;
        self.store
            .write(move |store| {
                store.rollup_and_prune_usage(now_ms, usage_policy, pricing.as_ref())
            })
            .await
    }

    /// Triggers manual remote model pricing catalog sync (`force = true`).
    pub async fn sync_model_pricing(&self) -> Result<PricingSyncStatus, RuntimeError> {
        self.sync_model_pricing_mode(true).await
    }

    /// Synchronizes the remote pricing catalog with optional `force` override.
    pub async fn sync_model_pricing_mode(
        &self,
        force: bool,
    ) -> Result<PricingSyncStatus, RuntimeError> {
        let status = self.pricing_service.sync(force).await;
        *self.pricing_status.write().expect("lock poisoned") = status.clone();
        Ok(status)
    }

    /// Persists one live turn usage report, enforces raw-row bounds off-thread, and refreshes unpriced models.
    pub(crate) async fn record_live_turn_usage(
        self: &Arc<Self>,
        thread: Thread,
        turn_id: Uuid,
        observed_model: Option<String>,
        started_at: i64,
        usage: TurnUsageReport,
        now_ms: i64,
    ) -> Result<(), RuntimeError> {
        let duration_ms = usage
            .duration_ms
            .or_else(|| Some(now_ms.saturating_sub(started_at).max(0) as u64));
        let reported_cost_nanodollars = usage
            .provider_reported_cost_usd
            .and_then(usd_to_nanodollars);
        let record = NewUsageRecordInput {
            turn_id,
            thread_id: Some(thread.id),
            workspace_id: thread.workspace_id,
            thread_title_snapshot: thread.title,
            instance_id: Some(thread.instance_id),
            provider: thread.provider.provider,
            native_session_id: thread.native_session_id,
            model_id: observed_model,
            started_at,
            completed_at: now_ms,
            duration_ms,
            input_tokens: usage.input_tokens,
            output_tokens: usage.output_tokens,
            cache_read_tokens: usage.cache_read_tokens,
            cache_write_tokens: usage.cache_write_tokens,
            reasoning_tokens: usage.reasoning_tokens,
            reported_cost_nanodollars,
        };
        let record_for_db = record.clone();
        let inserted = self
            .store
            .write(move |store| store.upsert_usage_record(&record_for_db))
            .await?;
        self.on_live_usage_recorded(&record, inserted, now_ms);
        Ok(())
    }

    /// Spawns one tracked background pricing sync that cancels cleanly on runtime shutdown.
    fn spawn_background_pricing_sync(self: &Arc<Self>) {
        let service = Arc::clone(&self.pricing_service);
        let weak = Arc::downgrade(self);
        let shutdown = self.shutdown_token.clone();
        self.task_tracker.spawn(async move {
            let status = tokio::select! {
                biased;
                _ = shutdown.cancelled() => return,
                status = service.sync(false) => status,
            };
            if let Some(coordinator) = weak.upgrade() {
                *coordinator.pricing_status.write().expect("lock poisoned") = status;
            }
        });
    }

    /// Spawns a single cooldown- and TTL-gated background pricing sync tracked by the runtime exit barrier.
    fn maybe_spawn_query_pricing_refresh(self: &Arc<Self>, now_ms: i64) {
        if self.shutdown_token.is_cancelled()
            || !self.pricing_auto_refresh
            || !self.pricing_service.should_refresh_for_query(now_ms)
        {
            return;
        }
        self.spawn_background_pricing_sync();
    }

    /// Triggers off-thread raw-row bound enforcement and unpriced-model pricing refresh after live usage insert.
    fn on_live_usage_recorded(
        self: &Arc<Self>,
        record: &NewUsageRecordInput,
        inserted: bool,
        now_ms: i64,
    ) {
        if inserted
            && !self.shutdown_token.is_cancelled()
            && self
                .usage_rollup_in_flight
                .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
                .is_ok()
        {
            let weak = Arc::downgrade(self);
            let shutdown = self.shutdown_token.clone();
            self.task_tracker.spawn(async move {
                struct RollupFlightGuard(std::sync::Weak<UsageCoordinator>);
                impl Drop for RollupFlightGuard {
                    fn drop(&mut self) {
                        if let Some(coordinator) = self.0.upgrade() {
                            coordinator
                                .usage_rollup_in_flight
                                .store(false, Ordering::Release);
                        }
                    }
                }
                let _guard = RollupFlightGuard(weak.clone());
                let Some(coordinator) = weak.upgrade() else {
                    return;
                };
                if shutdown.is_cancelled() {
                    return;
                }
                let raw_max_rows = coordinator.usage_policy.raw_max_rows;
                let counts = tokio::select! {
                    biased;
                    _ = shutdown.cancelled() => return,
                    res = coordinator.store.read(|store| store.usage_table_counts()) => res,
                };
                if let Ok((raw_count, _)) = counts
                    && (raw_count as usize) > raw_max_rows
                    && !shutdown.is_cancelled()
                {
                    let pricing = coordinator.pricing_resolver();
                    let policy = coordinator.usage_policy;
                    let _ = tokio::select! {
                        biased;
                        _ = shutdown.cancelled() => return,
                        res = coordinator.store.write(move |store| {
                            store.rollup_and_prune_usage(now_ms, policy, pricing.as_ref())
                        }) => res,
                    };
                }
            });
        }
        self.trigger_unpriced_live_refresh(record, now_ms);
    }

    /// Triggers at most one cooldown-gated background pricing refresh for an unpriced live turn,
    /// skipping explicitly `free`/`custom` models and provider instances on local loopback endpoints.
    fn trigger_unpriced_live_refresh(self: &Arc<Self>, record: &NewUsageRecordInput, now_ms: i64) {
        if self.shutdown_token.is_cancelled()
            || record.reported_cost_nanodollars.is_some()
            || !self.pricing_auto_refresh
        {
            return;
        }
        let Some(model_id) = record.model_id.as_deref() else {
            return;
        };
        let policy = record
            .instance_id
            .as_deref()
            .and_then(|id| self.instance_resolver.resolve_pricing_policy(id));
        if !self
            .pricing_service
            .should_refresh_for_unpriced_model_with_policy(
                &record.provider,
                model_id,
                policy.as_ref(),
                now_ms,
            )
        {
            return;
        }
        self.spawn_background_pricing_sync();
    }

    /// Records a bounded probe status snapshot for `instance_key`.
    pub(crate) fn record_probe_result(
        &self,
        instance_key: String,
        status: &ProviderStatus,
        config_fingerprint: Option<String>,
    ) {
        let (capabilities, available, unavailable_kind, status_message) = match status {
            ProviderStatus::Available { capabilities, .. } => (*capabilities, true, None, None),
            ProviderStatus::Unavailable { kind, reason, .. } => {
                (None, false, Some(*kind), Some(reason.clone()))
            }
        };
        let mut probes = self.instance_probes.write().expect("lock poisoned");
        probes.put(
            instance_key,
            CachedInstanceProbe {
                available,
                unavailable_kind,
                status_message,
                capabilities,
                config_fingerprint,
                probed_at_ms: now_epoch_millis(),
            },
        );
    }

    /// Returns cached probe-negotiated capabilities when `config_fingerprint` matches.
    pub(crate) fn cached_probe_capabilities(
        &self,
        instance_key: &str,
        expected_fingerprint: Option<&str>,
    ) -> Option<ProviderCapabilities> {
        let probes = self.instance_probes.read().expect("lock poisoned");
        let entry = probes.peek(instance_key)?;
        if entry.config_fingerprint.as_deref() != expected_fingerprint {
            return None;
        }
        entry.capabilities
    }

    /// Updates cached negotiated capabilities when a live connection completes handshake or refinement.
    pub(crate) fn record_negotiated_probe_capabilities(
        &self,
        instance_key: String,
        capabilities: ProviderCapabilities,
        config_fingerprint: Option<String>,
    ) {
        let mut probes = self.instance_probes.write().expect("lock poisoned");
        if let Some(existing) = probes.get_mut(&instance_key) {
            existing.capabilities = Some(capabilities);
            existing.config_fingerprint = config_fingerprint;
            existing.probed_at_ms = now_epoch_millis();
            return;
        }
        probes.put(
            instance_key,
            CachedInstanceProbe {
                available: true,
                unavailable_kind: None,
                status_message: None,
                capabilities: Some(capabilities),
                config_fingerprint,
                probed_at_ms: now_epoch_millis(),
            },
        );
    }

    /// Clears cached negotiated capabilities for one instance ID (or all) when configuration changes.
    pub(crate) fn invalidate_probe_capabilities(&self, instance_id: Option<&str>) {
        let mut probes = self.instance_probes.write().expect("lock poisoned");
        match instance_id.map(str::trim).filter(|id| !id.is_empty()) {
            Some(target) => {
                if let Some(entry) = probes.peek_mut(target) {
                    entry.capabilities = None;
                    entry.config_fingerprint = None;
                }
            }
            None => {
                for (_, entry) in probes.iter_mut() {
                    entry.capabilities = None;
                    entry.config_fingerprint = None;
                }
            }
        }
    }

    /// Records or clears bounded per-instance passive failure diagnostics when a turn settles.
    pub(crate) fn record_instance_finish_failure(
        &self,
        instance_id: String,
        thread_id: Uuid,
        status: TurnStatus,
        failure_detail: Option<&FailureDetail>,
        now_ms: i64,
    ) {
        let mut failures = self.instance_failures.write().expect("lock poisoned");
        if let Some(detail) = failure_detail {
            failures.put(
                instance_id,
                RuntimeInstanceFailureSummary {
                    category: detail.category,
                    code: detail.code.clone(),
                    summary: detail.summary.clone(),
                    error_id: detail.error_id,
                    retryable: detail.retryable,
                    reset_at_ms: detail.reset_at_ms,
                    retry_after_ms: detail.retry_after_ms,
                    occurred_at_ms: now_ms,
                    thread_id: Some(thread_id),
                },
            );
        } else if status == TurnStatus::Completed {
            failures.pop(&instance_id);
        }
    }

    /// Merges observed quota windows for `instance_id`, persists off-thread when changed,
    /// and emits a coalesced trailing-edge `RuntimeQuotaUpdatedEvent`.
    pub(crate) fn record_instance_quota_windows(
        &self,
        instance_id: &str,
        incoming: Vec<QuotaWindowSlot>,
        immediate_push: bool,
    ) {
        self.quota_tracker
            .record(instance_id, incoming, immediate_push);
    }

    /// Flushes any throttled or pending quota cache snapshot to disk before runtime shutdown exits.
    pub(crate) async fn flush_quota_cache_on_shutdown(&self) {
        self.quota_tracker.flush_on_shutdown().await;
    }
}
