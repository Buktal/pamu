//! Host-independent usage telemetry, dynamic pricing catalog synchronization, probe/failure
//! runtime status tracking, and coalesced per-instance quota window caching (ADR 0016).
//! Owns its `StoreHandle`, caches, and broadcast channel directly without routing through `AgentRuntime`.

use std::{
    collections::HashMap,
    path::Path,
    sync::{
        Arc, RwLock as StdRwLock,
        atomic::{AtomicBool, Ordering},
    },
};

use pamu_provider_api::{
    FailureDetail, MAX_PROVIDER_INSTANCES, ProviderCapabilities, ProviderInstanceDescriptor,
    ProviderStatus, ProviderUnavailableKind, TurnStatus, TurnUsageReport,
};
use tokio::sync::broadcast;
use uuid::Uuid;

use crate::{
    RuntimeError,
    model::Thread,
    storage::{NewUsageRecordInput, StoreHandle, UsageRollupOutcome},
    support::now_epoch_millis,
    usage::{
        PricingCatalogService, PricingResolver, PricingSyncStatus, ProviderRuntimeStatusItem,
        QuotaWindowSlot, RuntimeInstanceFailureSummary, RuntimeQuotaUpdatedEvent,
        RuntimeStatusSnapshot, ThreadUsageSummary, UsageDashboardQuery, UsageDashboardSnapshot,
        UsagePolicy, UsageResetResult, quota_cache::QuotaWindowTracker, usd_to_nanodollars,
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
pub struct UsageCoordinator {
    store: StoreHandle,
    usage_policy: UsagePolicy,
    pricing_service: Arc<PricingCatalogService>,
    pricing_resolver: Arc<dyn PricingResolver>,
    pricing_auto_refresh: bool,
    pricing_status: StdRwLock<PricingSyncStatus>,
    usage_rollup_in_flight: AtomicBool,
    instance_probes: StdRwLock<HashMap<String, CachedInstanceProbe>>,
    instance_failures: StdRwLock<HashMap<String, RuntimeInstanceFailureSummary>>,
    quota_tracker: Arc<QuotaWindowTracker>,
}

/// Inserts `probe` into `probes` while bounding map cardinality to `MAX_PROVIDER_INSTANCES`.
fn insert_bounded_instance_probe(
    probes: &mut HashMap<String, CachedInstanceProbe>,
    instance_key: String,
    probe: CachedInstanceProbe,
) {
    if !probes.contains_key(&instance_key)
        && probes.len() >= MAX_PROVIDER_INSTANCES
        && let Some(oldest_key) = probes
            .iter()
            .min_by_key(|(_, entry)| entry.probed_at_ms)
            .map(|(key, _)| key.clone())
    {
        probes.remove(&oldest_key);
    }
    probes.insert(instance_key, probe);
}

impl UsageCoordinator {
    /// Initializes a `UsageCoordinator`, loads persisted quota cache, and runs startup usage rollup.
    pub(crate) fn new(
        store: StoreHandle,
        database_path: &Path,
        usage_policy: UsagePolicy,
        custom_pricing_service: Option<Arc<PricingCatalogService>>,
        custom_pricing_resolver: Option<Arc<dyn PricingResolver>>,
    ) -> Arc<Self> {
        let data_dir = database_path
            .parent()
            .filter(|parent| !parent.as_os_str().is_empty())
            .unwrap_or_else(|| Path::new("."));
        let pricing_service = custom_pricing_service
            .unwrap_or_else(|| Arc::new(PricingCatalogService::in_data_dir(data_dir)));
        let initial_pricing_status = pricing_service.status();
        let (pricing_resolver, pricing_auto_refresh): (Arc<dyn PricingResolver>, bool) =
            match custom_pricing_resolver {
                Some(resolver) => (resolver, false),
                None => (pricing_service.clone(), true),
            };
        let quota_tracker = QuotaWindowTracker::new(database_path, data_dir);
        let pricing_resolver_init = Arc::clone(&pricing_resolver);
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
            pricing_service,
            pricing_resolver,
            pricing_auto_refresh,
            pricing_status: StdRwLock::new(initial_pricing_status),
            usage_rollup_in_flight: AtomicBool::new(false),
            instance_probes: StdRwLock::new(HashMap::new()),
            instance_failures: StdRwLock::new(HashMap::new()),
            quota_tracker,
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

    /// Idempotently persists one normalized Pamu turn usage record into `usage_records`.
    pub async fn record_usage(&self, input: NewUsageRecordInput) -> Result<bool, RuntimeError> {
        self.store
            .write(move |store| store.upsert_usage_record(&input))
            .await
    }

    /// Queries the reconciled Settings Usage Stats dashboard and triggers a cooldown-gated pricing refresh if needed.
    pub async fn get_usage_dashboard(
        self: &Arc<Self>,
        query: UsageDashboardQuery,
    ) -> Result<UsageDashboardSnapshot, RuntimeError> {
        let now_ms = now_epoch_millis();
        let snapshot = self.get_usage_dashboard_at(query, now_ms).await?;
        self.maybe_spawn_query_pricing_refresh(now_ms);
        Ok(snapshot)
    }

    /// Queries the reconciled Settings Usage Stats dashboard anchored to an explicit `now_ms` clock.
    pub async fn get_usage_dashboard_at(
        &self,
        query: UsageDashboardQuery,
        now_ms: i64,
    ) -> Result<UsageDashboardSnapshot, RuntimeError> {
        let pricing = Arc::clone(&self.pricing_resolver);
        let pricing_status = self.pricing_status.read().expect("lock poisoned").clone();
        let usage_policy = self.usage_policy;
        self.store
            .read(move |store| {
                store.query_usage_dashboard(
                    &query,
                    now_ms,
                    usage_policy,
                    pricing.as_ref(),
                    pricing_status,
                )
            })
            .await
    }

    /// Queries cumulative token, cache-hit, and three-state cost metrics for a single active thread.
    pub async fn get_thread_usage_summary(
        self: &Arc<Self>,
        thread_id: Uuid,
    ) -> Result<ThreadUsageSummary, RuntimeError> {
        let pricing = Arc::clone(&self.pricing_resolver);
        let summary = self
            .store
            .read(move |store| store.query_thread_usage_summary(thread_id, pricing.as_ref()))
            .await?;
        if summary.cost.unknown_cost_turns > 0 {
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
        let probes = self.instance_probes.read().expect("lock poisoned").clone();
        let failures = self
            .instance_failures
            .read()
            .expect("lock poisoned")
            .clone();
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
        let pricing = Arc::clone(&self.pricing_resolver);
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
            native_session: thread.native_session,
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

    /// Spawns a single cooldown- and TTL-gated background pricing sync when auto-refresh is enabled.
    fn maybe_spawn_query_pricing_refresh(self: &Arc<Self>, now_ms: i64) {
        if !self.pricing_auto_refresh || !self.pricing_service.should_refresh_for_query(now_ms) {
            return;
        }
        let service = Arc::clone(&self.pricing_service);
        let weak = Arc::downgrade(self);
        tokio::spawn(async move {
            let status = service.sync(false).await;
            if let Some(coordinator) = weak.upgrade() {
                *coordinator.pricing_status.write().expect("lock poisoned") = status;
            }
        });
    }

    /// Triggers off-thread raw-row bound enforcement and unpriced-model pricing refresh after live usage insert.
    fn on_live_usage_recorded(
        self: &Arc<Self>,
        record: &NewUsageRecordInput,
        inserted: bool,
        now_ms: i64,
    ) {
        if inserted
            && self
                .usage_rollup_in_flight
                .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
                .is_ok()
        {
            let coordinator = Arc::clone(self);
            tokio::spawn(async move {
                struct RollupFlightGuard(Arc<UsageCoordinator>);
                impl Drop for RollupFlightGuard {
                    fn drop(&mut self) {
                        self.0
                            .usage_rollup_in_flight
                            .store(false, Ordering::Release);
                    }
                }
                let guard = RollupFlightGuard(coordinator);
                let raw_max_rows = guard.0.usage_policy.raw_max_rows;
                if let Ok((raw_count, _)) =
                    guard.0.store.read(|store| store.usage_table_counts()).await
                    && (raw_count as usize) > raw_max_rows
                {
                    let pricing = Arc::clone(&guard.0.pricing_resolver);
                    let policy = guard.0.usage_policy;
                    let _ = guard
                        .0
                        .store
                        .write(move |store| {
                            store.rollup_and_prune_usage(now_ms, policy, pricing.as_ref())
                        })
                        .await;
                }
            });
        }
        self.trigger_unpriced_live_refresh(record, now_ms);
    }

    /// Triggers at most one cooldown-gated background pricing refresh for an unpriced live turn.
    fn trigger_unpriced_live_refresh(self: &Arc<Self>, record: &NewUsageRecordInput, now_ms: i64) {
        if record.reported_cost_nanodollars.is_some() || !self.pricing_auto_refresh {
            return;
        }
        let Some(model_id) = record.model_id.as_deref() else {
            return;
        };
        if !self.pricing_service.should_refresh_for_unpriced_model(
            &record.provider,
            model_id,
            now_ms,
        ) {
            return;
        }
        let service = Arc::clone(&self.pricing_service);
        let weak = Arc::downgrade(self);
        tokio::spawn(async move {
            let status = service.sync(false).await;
            if let Some(coordinator) = weak.upgrade() {
                *coordinator.pricing_status.write().expect("lock poisoned") = status;
            }
        });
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
        insert_bounded_instance_probe(
            &mut probes,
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
        let entry = probes.get(instance_key)?;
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
        insert_bounded_instance_probe(
            &mut probes,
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
                if let Some(entry) = probes.get_mut(target) {
                    entry.capabilities = None;
                    entry.config_fingerprint = None;
                }
            }
            None => {
                for entry in probes.values_mut() {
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
            if !failures.contains_key(&instance_id)
                && failures.len() >= MAX_PROVIDER_INSTANCES
                && let Some(oldest_key) = failures
                    .iter()
                    .min_by_key(|(_, summary)| summary.occurred_at_ms)
                    .map(|(k, _)| k.clone())
            {
                failures.remove(&oldest_key);
            }
            failures.insert(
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
            failures.remove(&instance_id);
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
