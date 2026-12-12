//! Public `AgentRuntime` commands for Pamu-only usage telemetry, rollup execution,
//! dynamic pricing catalog sync, and runtime status snapshots (ADR 0016).

use std::sync::Arc;

use uuid::Uuid;

use crate::{
    RuntimeError,
    storage::{NewUsageRecordInput, UsageRollupOutcome},
    support::now_epoch_millis,
    usage::{
        PricingCatalogService, PricingResolver, PricingSyncStatus, ProviderRuntimeStatusItem,
        RuntimeStatusSnapshot, ThreadUsageSummary, UsageDashboardQuery, UsageDashboardSnapshot,
        UsageResetResult, usd_to_nanodollars,
    },
};

use super::super::AgentRuntime;

impl AgentRuntime {
    /// Installs a custom pricing resolver supplying dynamic per-model nanodollar cost estimates.
    pub fn set_pricing_resolver(&self, resolver: Arc<dyn PricingResolver>) {
        self.inner
            .pricing_auto_refresh
            .store(false, std::sync::atomic::Ordering::Relaxed);
        *self.inner.pricing_resolver.write().expect("lock poisoned") = resolver;
    }

    /// Installs an explicit `PricingCatalogService` and binds it as both sync service and resolver.
    pub fn set_pricing_catalog_service(&self, service: Arc<PricingCatalogService>) {
        let initial_status = service.status();
        let resolver: Arc<dyn PricingResolver> = service.clone();
        *self.inner.pricing_service.write().expect("lock poisoned") = service;
        self.set_pricing_resolver(resolver);
        self.inner
            .pricing_auto_refresh
            .store(true, std::sync::atomic::Ordering::Relaxed);
        self.set_pricing_sync_status(initial_status);
    }

    /// Returns a cloned handle to the active pricing resolver.
    pub(crate) fn pricing_resolver(&self) -> Arc<dyn PricingResolver> {
        self.inner
            .pricing_resolver
            .read()
            .expect("lock poisoned")
            .clone()
    }

    /// Returns a cloned handle to the active `PricingCatalogService`.
    pub(crate) fn pricing_service(&self) -> Arc<PricingCatalogService> {
        self.inner
            .pricing_service
            .read()
            .expect("lock poisoned")
            .clone()
    }

    /// Updates cached pricing sync status metadata surfaced in dashboard and runtime status queries.
    pub(crate) fn set_pricing_sync_status(&self, status: PricingSyncStatus) {
        *self.inner.pricing_status.write().expect("lock poisoned") = status;
    }

    /// Idempotently persists one normalized Pamu turn usage record into `usage_records`.
    pub async fn record_usage(&self, input: NewUsageRecordInput) -> Result<bool, RuntimeError> {
        self.ensure_not_shutting_down().await?;
        self.inner
            .store
            .write(move |store| store.upsert_usage_record(&input))
            .await
    }

    /// Queries the reconciled Settings Usage Stats dashboard across `usage_records` and `usage_daily_rollups`.
    /// Triggers at most one cooldown-gated background pricing refresh when unpriced turns or stale TTL exist.
    pub async fn get_usage_dashboard(
        &self,
        query: UsageDashboardQuery,
    ) -> Result<UsageDashboardSnapshot, RuntimeError> {
        let now_ms = now_epoch_millis();
        let snapshot = self.get_usage_dashboard_at(query, now_ms).await?;
        self.maybe_spawn_query_pricing_refresh(
            snapshot.summary.cost.unknown_cost_turns > 0,
            now_ms,
        );
        Ok(snapshot)
    }

    /// Spawns a single cooldown-gated background pricing sync when `pricing_auto_refresh` is enabled.
    fn maybe_spawn_query_pricing_refresh(&self, has_unknown_turns: bool, now_ms: i64) {
        if !self
            .inner
            .pricing_auto_refresh
            .load(std::sync::atomic::Ordering::Relaxed)
        {
            return;
        }
        let service = self.pricing_service();
        if !service.should_refresh_for_query(has_unknown_turns, now_ms) {
            return;
        }
        let weak = Arc::downgrade(&self.inner);
        tokio::spawn(async move {
            let status = service.sync(false).await;
            if let Some(inner) = weak.upgrade() {
                *inner.pricing_status.write().expect("lock poisoned") = status;
            }
        });
    }

    /// Queries the reconciled Settings Usage Stats dashboard anchored to an explicit `now_ms` clock.
    pub async fn get_usage_dashboard_at(
        &self,
        query: UsageDashboardQuery,
        now_ms: i64,
    ) -> Result<UsageDashboardSnapshot, RuntimeError> {
        let pricing = self.pricing_resolver();
        let pricing_status = self
            .inner
            .pricing_status
            .read()
            .expect("lock poisoned")
            .clone();
        let usage_policy = self.inner.usage_policy;
        self.inner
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
            .await
    }

    /// Queries cumulative token, cache-hit, and three-state cost metrics for a single active thread.
    pub async fn get_thread_usage_summary(
        &self,
        thread_id: Uuid,
    ) -> Result<ThreadUsageSummary, RuntimeError> {
        {
            let state = self.inner.state.lock().await;
            state.ensure_thread_visible(thread_id)?;
        }
        let pricing = self.pricing_resolver();
        let summary = self
            .inner
            .store
            .read(move |store| store.query_thread_usage_summary(thread_id, pricing.as_ref()))
            .await?;
        if summary.cost.unknown_cost_turns > 0 {
            self.maybe_spawn_query_pricing_refresh(true, now_epoch_millis());
        }
        Ok(summary)
    }

    /// Builds the Runtime Status snapshot covering all configured provider instances, their latest
    /// probe readiness, latest observed model, and latest structured failure without issuing network calls.
    pub async fn get_runtime_status(&self) -> Result<RuntimeStatusSnapshot, RuntimeError> {
        let generated_at_ms = now_epoch_millis();
        let descriptors = self.inner.instance_resolver.list_descriptors();
        let probes = self
            .inner
            .instance_probes
            .read()
            .expect("lock poisoned")
            .clone();
        let failures = self
            .inner
            .instance_failures
            .read()
            .expect("lock poisoned")
            .clone();
        let quotas = self
            .inner
            .instance_quota_windows
            .read()
            .expect("lock poisoned")
            .clone();
        let pricing_status = self
            .inner
            .pricing_status
            .read()
            .expect("lock poisoned")
            .clone();

        let instance_ids: Vec<String> = descriptors
            .iter()
            .map(|desc| desc.instance_id.clone())
            .collect();
        let latest_models: std::collections::HashMap<String, Option<String>> = self
            .inner
            .store
            .read(move |store| {
                let mut models = std::collections::HashMap::with_capacity(instance_ids.len());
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
            let last_failure = failures.get(&desc.instance_id).cloned();
            let latest_model_id = latest_models.get(&desc.instance_id).cloned().flatten();
            let quota_windows = quotas.get(&desc.instance_id).cloned().unwrap_or_default();
            instances.push(ProviderRuntimeStatusItem {
                instance_id: desc.instance_id,
                display_name: desc.display_name,
                provider: desc.provider,
                enabled: desc.enabled,
                available: probe.map(|p| p.available).unwrap_or(false),
                unavailable_kind: probe.and_then(|p| p.unavailable_kind),
                status_message: probe.and_then(|p| p.status_message.clone()),
                latest_model_id,
                last_probe_at_ms: probe.map(|p| p.probed_at_ms),
                last_failure,
                quota_windows,
            });
        }
        Ok(RuntimeStatusSnapshot {
            generated_at_ms,
            instances,
            pricing_status,
        })
    }

    /// Explicitly clears all local usage statistics (`usage_records`, `usage_daily_rollups`) on user confirmation.
    pub async fn reset_usage_stats(&self) -> Result<UsageResetResult, RuntimeError> {
        self.ensure_not_shutting_down().await?;
        self.inner
            .store
            .write(|store| store.reset_local_usage_stats())
            .await
    }

    /// Runs one atomic midnight-aligned rollup-and-prune pass anchored to `now_ms`.
    pub async fn run_usage_rollup_now(
        &self,
        now_ms: i64,
    ) -> Result<UsageRollupOutcome, RuntimeError> {
        self.ensure_not_shutting_down().await?;
        let pricing = self.pricing_resolver();
        let usage_policy = self.inner.usage_policy;
        self.inner
            .store
            .write(move |store| {
                store.rollup_and_prune_usage(now_ms, usage_policy, pricing.as_ref())
            })
            .await
    }

    /// Triggers manual remote model pricing catalog sync (`force = true`), preserving the last valid
    /// disk cache on failure and updating `pricing_status`.
    pub async fn sync_model_pricing(&self) -> Result<PricingSyncStatus, RuntimeError> {
        self.sync_model_pricing_mode(true).await
    }

    /// Synchronizes the remote pricing catalog with optional `force` override (non-forced calls
    /// honor the 24h cache TTL and 60s failure cooldown).
    pub async fn sync_model_pricing_mode(
        &self,
        force: bool,
    ) -> Result<PricingSyncStatus, RuntimeError> {
        let service = self.pricing_service();
        let status = service.sync(force).await;
        self.set_pricing_sync_status(status.clone());
        Ok(status)
    }
}

impl super::super::state::State {
    /// Resolves the observed model ID for a live turn from usage report, live turn state, or thread defaults.
    fn resolve_live_turn_model_id(
        &self,
        thread_id: Uuid,
        turn_id: Uuid,
        usage: &pamu_provider_api::TurnUsageReport,
        thread: &crate::model::Thread,
    ) -> Option<String> {
        usage
            .model_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .or_else(|| {
                self.live_turns
                    .get(&thread_id)
                    .filter(|live| live.turn_id() == turn_id)
                    .and_then(|live| live.model_id().map(str::to_string))
            })
            .or_else(|| thread.model_id.clone())
    }

    /// Builds a normalized `NewUsageRecordInput` for one live turn report, converting upstream
    /// USD floats into integer nanodollars at the runtime boundary.
    fn build_live_usage_record(
        &self,
        thread_id: Uuid,
        turn_id: Uuid,
        thread: crate::model::Thread,
        observed_model: Option<String>,
        usage: pamu_provider_api::TurnUsageReport,
        now_ms: i64,
    ) -> NewUsageRecordInput {
        let started_at = self
            .live_turns
            .get(&thread_id)
            .filter(|live| live.turn_id() == turn_id)
            .map(|live| live.started_at())
            .or_else(|| {
                self.store
                    .with_reader_sync(|store| store.turn(thread_id, turn_id))
                    .ok()
                    .flatten()
                    .map(|turn| turn.started_at)
            })
            .unwrap_or(now_ms);
        let duration_ms = usage
            .duration_ms
            .or_else(|| Some(now_ms.saturating_sub(started_at).max(0) as u64));
        let reported_cost_nanodollars = usage
            .provider_reported_cost_usd
            .and_then(usd_to_nanodollars);
        NewUsageRecordInput {
            turn_id,
            thread_id: Some(thread_id),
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
        }
    }

    /// Triggers at most one cooldown-gated background pricing refresh for an unpriced live turn.
    fn trigger_unpriced_live_refresh(&self, record: &NewUsageRecordInput, now_ms: i64) {
        if record.reported_cost_nanodollars.is_some() {
            return;
        }
        let Some(model_id) = record.model_id.as_deref() else {
            return;
        };
        let Some(inner) = self.weak_inner.upgrade() else {
            return;
        };
        if !inner
            .pricing_auto_refresh
            .load(std::sync::atomic::Ordering::Relaxed)
        {
            return;
        }
        let service = inner.pricing_service.read().expect("lock poisoned").clone();
        if !service.should_refresh_for_unpriced_model(&record.provider, model_id, now_ms) {
            return;
        }
        let weak = self.weak_inner.clone();
        tokio::spawn(async move {
            let status = service.sync(false).await;
            if let Some(inner) = weak.upgrade() {
                *inner.pricing_status.write().expect("lock poisoned") = status;
            }
        });
    }

    /// Persists one live `ProviderEvent::TurnUsageRecorded` idempotently into `usage_records`,
    /// updates `turns.model_id`, enforces raw bounds, and triggers cooldown-gated background pricing
    /// refresh when an unpriced model is observed.
    pub(in crate::runtime) fn record_live_turn_usage(
        &mut self,
        thread_id: Uuid,
        turn_id: Uuid,
        usage: pamu_provider_api::TurnUsageReport,
        now_ms: i64,
    ) -> Result<(), RuntimeError> {
        if usage.is_empty() || self.deleting_threads.contains(&thread_id) {
            return Ok(());
        }
        let thread = self
            .store
            .with_reader_sync(|store| store.thread(thread_id))?;
        let observed_model = self.resolve_live_turn_model_id(thread_id, turn_id, &usage, &thread);
        if let Some(model_id) = observed_model.as_deref() {
            let _ = self
                .store
                .with_writer_sync(|store| store.set_turn_model_id(thread_id, turn_id, model_id));
            if let Some(live) = self
                .live_turns
                .get_mut(&thread_id)
                .filter(|live| live.turn_id() == turn_id)
            {
                live.set_model_id(Some(model_id.to_string()));
            }
        }
        let record =
            self.build_live_usage_record(thread_id, turn_id, thread, observed_model, usage, now_ms);
        let inserted = self
            .store
            .with_writer_sync(|store| store.upsert_usage_record(&record))?;
        if inserted
            && let Some(inner) = self.weak_inner.upgrade()
            && let Ok((raw_count, _)) = self
                .store
                .with_reader_sync(|store| store.usage_table_counts())
            && (raw_count as usize) > inner.usage_policy.raw_max_rows
        {
            let pricing = inner
                .pricing_resolver
                .read()
                .expect("lock poisoned")
                .clone();
            let _ = self.store.with_writer_sync(|store| {
                store.rollup_and_prune_usage(now_ms, inner.usage_policy, pricing.as_ref())
            });
        }
        self.trigger_unpriced_live_refresh(&record, now_ms);
        Ok(())
    }
}

/// Filename inside `<data_dir>/cache/` persisting the latest observed per-instance quota windows.
pub(in crate::runtime) const QUOTA_WINDOWS_CACHE_FILENAME: &str = "quota-windows.json";
/// Maximum distinct provider instances retained in the persisted quota-windows cache.
const MAX_PERSISTED_QUOTA_INSTANCES: usize = 64;
/// Maximum byte length accepted when reading the persisted quota-windows cache file (128 KiB).
const MAX_QUOTA_CACHE_BYTES: u64 = 128 * 1024;
/// Minimum per-instance push interval for `pamu://runtime-quota-updated` events.
const QUOTA_PUSH_MIN_INTERVAL: std::time::Duration = std::time::Duration::from_secs(2);

/// Loads previously persisted per-instance quota windows from `cache_path`, failing open to empty on missing/corrupt files.
pub(in crate::runtime) fn load_persisted_quota_windows(
    cache_path: &std::path::Path,
) -> std::collections::HashMap<String, Vec<crate::usage::QuotaWindowSlot>> {
    let Ok(meta) = std::fs::metadata(cache_path) else {
        return std::collections::HashMap::new();
    };
    if !meta.is_file() || meta.len() > MAX_QUOTA_CACHE_BYTES {
        return std::collections::HashMap::new();
    }
    let Ok(raw) = std::fs::read(cache_path) else {
        return std::collections::HashMap::new();
    };
    let Ok(decoded) = serde_json::from_slice::<
        std::collections::HashMap<String, Vec<crate::usage::QuotaWindowSlot>>,
    >(&raw) else {
        return std::collections::HashMap::new();
    };
    let mut sanitized = std::collections::HashMap::new();
    for (instance_id, slots) in decoded.into_iter().take(MAX_PERSISTED_QUOTA_INSTANCES) {
        let trimmed = instance_id.trim();
        if trimmed.is_empty() {
            continue;
        }
        let mut clean = Vec::new();
        merge_instance_quota_windows(&mut clean, slots);
        if !clean.is_empty() {
            sanitized.insert(trimmed.to_string(), clean);
        }
    }
    sanitized
}

/// Upserts passive in-band or manually refreshed quota windows by `window_id`, clamping percentages
/// to `0.0..=100.0` and capping stored slots at `QUOTA_WINDOWS_MAX_SLOTS`.
pub(in crate::runtime) fn merge_instance_quota_windows(
    existing: &mut Vec<crate::usage::QuotaWindowSlot>,
    incoming: Vec<crate::usage::QuotaWindowSlot>,
) {
    for mut slot in incoming {
        let id = slot.window_id.trim();
        let label = slot.label.trim();
        if id.is_empty() || label.is_empty() {
            continue;
        }
        slot.window_id = id.to_string();
        slot.label = label.to_string();
        slot.used_percent = slot
            .used_percent
            .filter(|v| v.is_finite())
            .map(|v| v.clamp(0.0, 100.0));
        if let Some(current) = existing.iter_mut().find(|w| w.window_id == slot.window_id) {
            *current = slot;
        } else {
            if existing.len() >= pamu_provider_api::QUOTA_WINDOWS_MAX_SLOTS {
                existing.remove(0);
            }
            existing.push(slot);
        }
    }
}

impl super::super::state::RuntimeInner {
    /// Merges observed quota windows for `instance_id`, persists atomically to disk when changed,
    /// and emits a throttled `RuntimeQuotaUpdatedEvent` to live subscribers.
    pub(in crate::runtime) fn record_instance_quota_windows(
        &self,
        instance_id: &str,
        incoming: Vec<crate::usage::QuotaWindowSlot>,
    ) {
        if incoming.is_empty() {
            return;
        }
        let key = instance_id.trim();
        if key.is_empty() {
            return;
        }
        let (updated_slots, snapshot_for_disk) = {
            let mut quotas = self.instance_quota_windows.write().expect("lock poisoned");
            if !quotas.contains_key(key)
                && quotas.len() >= MAX_PERSISTED_QUOTA_INSTANCES
                && let Some(evict_key) = quotas.keys().next().cloned()
            {
                quotas.remove(&evict_key);
            }
            let entry = quotas.entry(key.to_string()).or_default();
            let previous = entry.clone();
            merge_instance_quota_windows(entry, incoming);
            if *entry == previous {
                return;
            }
            let updated = entry.clone();
            let disk_snap = self.quota_cache_path.as_ref().map(|_| quotas.clone());
            (updated, disk_snap)
        };

        if let (Some(cache_path), Some(snapshot)) = (&self.quota_cache_path, snapshot_for_disk)
            && let Ok(bytes) = serde_json::to_vec(&snapshot)
        {
            let _ = crate::support::fs_atomic::write_bytes_atomic(cache_path, &bytes);
        }

        let should_push = {
            let mut last_sent = self.quota_push_last_sent.lock().expect("lock poisoned");
            let now = std::time::Instant::now();
            match last_sent.get(key) {
                Some(prev) if now.duration_since(*prev) < QUOTA_PUSH_MIN_INTERVAL => false,
                _ => {
                    if !last_sent.contains_key(key)
                        && last_sent.len() >= MAX_PERSISTED_QUOTA_INSTANCES
                        && let Some(oldest) = last_sent.keys().next().cloned()
                    {
                        last_sent.remove(&oldest);
                    }
                    last_sent.insert(key.to_string(), now);
                    true
                }
            }
        };
        if should_push {
            let _ = self
                .quota_events_tx
                .send(crate::usage::RuntimeQuotaUpdatedEvent {
                    instance_id: key.to_string(),
                    quota_windows: updated_slots,
                });
        }
    }
}
