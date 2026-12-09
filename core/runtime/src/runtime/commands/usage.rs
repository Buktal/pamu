//! Public `AgentRuntime` commands for usage telemetry, rollup execution,
//! dynamic LiteLLM pricing catalog sync, external CLI log scanning, and runtime status snapshots.

use std::{sync::Arc, time::Duration};

use uuid::Uuid;

use crate::{
    RuntimeError,
    storage::{NewUsageRecordInput, UsageRollupOutcome},
    support::now_epoch_millis,
    usage::{
        ExternalScanRoots, ExternalScanStatus, PricingCatalogService, PricingResolver,
        PricingSyncStatus, ProviderRuntimeStatusItem, RuntimeStatusSnapshot, ThreadUsageSummary,
        UsageDashboardQuery, UsageDashboardSnapshot, UsageResetResult, fail_closed_scan_status,
        scan_external_roots,
    },
};

use super::super::AgentRuntime;

impl AgentRuntime {
    /// Installs a custom pricing resolver supplying dynamic per-model USD cost estimates and cache savings.
    pub fn set_pricing_resolver(&self, resolver: Arc<dyn PricingResolver>) {
        self.inner
            .pricing_auto_refresh
            .store(false, std::sync::atomic::Ordering::Relaxed);
        *self
            .inner
            .pricing_resolver
            .write()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = resolver;
    }

    /// Installs an explicit `PricingCatalogService` (e.g. pointing to a deterministic test server)
    /// and binds it as both the active pricing sync service and pricing resolver.
    pub fn set_pricing_catalog_service(&self, service: Arc<PricingCatalogService>) {
        let initial_status = service.status();
        let resolver: Arc<dyn PricingResolver> = service.clone();
        *self
            .inner
            .pricing_service
            .write()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = service;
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
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone()
    }

    /// Returns a cloned handle to the active `PricingCatalogService`.
    pub(crate) fn pricing_service(&self) -> Arc<PricingCatalogService> {
        self.inner
            .pricing_service
            .read()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone()
    }

    /// Updates cached pricing sync status metadata surfaced in dashboard and runtime status queries.
    pub(crate) fn set_pricing_sync_status(&self, status: PricingSyncStatus) {
        *self
            .inner
            .pricing_status
            .write()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = status;
    }

    /// Updates cached external CLI scan status metadata surfaced in dashboard and runtime status queries.
    pub(crate) fn set_external_scan_status(&self, status: ExternalScanStatus) {
        *self
            .inner
            .scan_status
            .write()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = status;
    }

    /// Idempotently persists one normalized usage record (`origin = "pamu"` or `"external_cli"`).
    pub async fn record_usage(&self, input: NewUsageRecordInput) -> Result<bool, RuntimeError> {
        let mut state = self.inner.state.lock().await;
        state.ensure_not_shutting_down()?;
        state.store.upsert_usage_record(&input)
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
                *inner
                    .pricing_status
                    .write()
                    .unwrap_or_else(|p| p.into_inner()) = status;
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
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone();
        let scan_status = self
            .inner
            .scan_status
            .read()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone();
        let state = self.inner.state.lock().await;
        state.store.query_usage_dashboard(
            &query,
            now_ms,
            self.inner.usage_policy,
            pricing.as_ref(),
            pricing_status,
            scan_status,
        )
    }

    /// Queries cumulative token, cache-hit, and three-state cost metrics for a single active thread.
    pub async fn get_thread_usage_summary(
        &self,
        thread_id: Uuid,
    ) -> Result<ThreadUsageSummary, RuntimeError> {
        let pricing = self.pricing_resolver();
        let summary = {
            let state = self.inner.state.lock().await;
            state.ensure_thread_visible(thread_id)?;
            state
                .store
                .query_thread_usage_summary(thread_id, pricing.as_ref())?
        };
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
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone();
        let failures = self
            .inner
            .instance_failures
            .read()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone();
        let pricing_status = self
            .inner
            .pricing_status
            .read()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone();
        let scan_status = self
            .inner
            .scan_status
            .read()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone();

        let state = self.inner.state.lock().await;
        let mut instances = Vec::with_capacity(descriptors.len());
        for desc in descriptors {
            let probe = probes.get(&desc.instance_id);
            let last_failure = failures.get(&desc.instance_id).cloned();
            let latest_model_id = state
                .store
                .latest_observed_model_for_instance(&desc.instance_id)?;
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
                // Reserved optional contract slot (ADR 0016): stays empty while opt-in quota probing is disabled.
                quota_windows: Vec::new(),
            });
        }
        Ok(RuntimeStatusSnapshot {
            generated_at_ms,
            instances,
            pricing_status,
            scan_status,
        })
    }

    /// Explicitly clears all local usage statistics (`usage_records`, `usage_daily_rollups`,
    /// `usage_scan_cursors`) on user confirmation.
    pub async fn reset_usage_stats(&self) -> Result<UsageResetResult, RuntimeError> {
        let mut state = self.inner.state.lock().await;
        state.ensure_not_shutting_down()?;
        state.store.reset_local_usage_stats()
    }

    /// Runs one atomic midnight-aligned rollup-and-prune pass anchored to `now_ms`.
    pub async fn run_usage_rollup_now(
        &self,
        now_ms: i64,
    ) -> Result<UsageRollupOutcome, RuntimeError> {
        let pricing = self.pricing_resolver();
        let mut state = self.inner.state.lock().await;
        state.ensure_not_shutting_down()?;
        state
            .store
            .rollup_and_prune_usage(now_ms, self.inner.usage_policy, pricing.as_ref())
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

    /// Incrementally scans default external local CLI session logs (Claude, Codex, OpenCode, Pi)
    /// into `usage_records` (`origin = "external_cli"`) with Fail-Closed cursor protection.
    pub async fn scan_external_usage(&self) -> Result<ExternalScanStatus, RuntimeError> {
        let roots = ExternalScanRoots::discover_default();
        self.scan_external_usage_with_roots(&roots, None).await
    }

    /// Incrementally scans explicit external CLI log root directories (used by deterministic tests
    /// and custom root overrides), enforcing Fail-Closed cursor reads and Pamu ownership dedup.
    pub async fn scan_external_usage_with_roots(
        &self,
        roots: &ExternalScanRoots,
        timeout_override: Option<Duration>,
    ) -> Result<ExternalScanStatus, RuntimeError> {
        let now_ms = now_epoch_millis();
        let (cursors, pamu_owned) = {
            let state = self.inner.state.lock().await;
            state.ensure_not_shutting_down()?;
            let cursors = match state.store.load_usage_scan_cursors() {
                Ok(map) => map,
                Err(err) => {
                    // Fail-Closed invariant (ADR 0016): never fall back to an empty cursor map.
                    let status = fail_closed_scan_status(
                        now_ms,
                        format!("Fail-Closed abort: unable to read usage_scan_cursors ({err})"),
                    );
                    drop(state);
                    self.set_external_scan_status(status.clone());
                    return Ok(status);
                }
            };
            let owned = state.store.list_pamu_owned_native_sessions()?;
            (Arc::new(cursors), Arc::new(owned))
        };

        let batch = scan_external_roots(roots, cursors, pamu_owned, timeout_override).await;

        let mut imported_records = 0u64;
        {
            let mut state = self.inner.state.lock().await;
            state.ensure_not_shutting_down()?;
            for rec in &batch.records {
                if state.store.upsert_usage_record(rec)? {
                    imported_records = imported_records.saturating_add(1);
                }
            }
            for cursor in &batch.cursors {
                state.store.upsert_usage_scan_cursor(cursor)?;
            }
            if imported_records > 0 {
                let pricing = self.pricing_resolver();
                let _ = state.store.rollup_and_prune_usage(
                    now_epoch_millis(),
                    self.inner.usage_policy,
                    pricing.as_ref(),
                );
            }
        }

        let status = ExternalScanStatus {
            last_scanned_at_ms: Some(now_epoch_millis()),
            scanned_files: batch.scanned_files,
            imported_records,
            skipped_malformed_lines: batch.skipped_malformed_lines,
            timed_out: batch.timed_out,
            aborted_fail_closed: false,
            last_error: batch
                .timed_out
                .then(|| "External CLI usage scan reached its timeout budget".to_string()),
        };
        self.set_external_scan_status(status.clone());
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

    /// Builds a normalized `NewUsageRecordInput` (`origin = "pamu"`) for one live turn report.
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
                    .turn(thread_id, turn_id)
                    .ok()
                    .flatten()
                    .map(|turn| turn.started_at)
            })
            .unwrap_or(now_ms);
        let duration_ms = usage
            .duration_ms
            .or_else(|| Some(now_ms.saturating_sub(started_at).max(0) as u64));
        let dedup_key = match thread
            .native_session
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            Some(native_session) => {
                format!(
                    "pamu:{}:{native_session}:{turn_id}",
                    thread.provider.provider
                )
            }
            None => format!("pamu:{}:{turn_id}", thread.instance_id),
        };
        NewUsageRecordInput {
            dedup_key,
            origin: pamu_provider_api::UsageOrigin::Pamu,
            thread_id: Some(thread_id),
            thread_title_snapshot: thread.title,
            turn_id: Some(turn_id.to_string()),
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
            provider_reported_cost_usd: usage.provider_reported_cost_usd,
        }
    }

    /// Triggers at most one cooldown-gated background pricing refresh for an unpriced live turn.
    fn trigger_unpriced_live_refresh(&self, record: &NewUsageRecordInput, now_ms: i64) {
        if record.provider_reported_cost_usd.is_some() {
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
        let service = inner
            .pricing_service
            .read()
            .unwrap_or_else(|p| p.into_inner())
            .clone();
        if !service.should_refresh_for_unpriced_model(&record.provider, model_id, now_ms) {
            return;
        }
        let weak = self.weak_inner.clone();
        tokio::spawn(async move {
            let status = service.sync(false).await;
            if let Some(inner) = weak.upgrade() {
                *inner
                    .pricing_status
                    .write()
                    .unwrap_or_else(|p| p.into_inner()) = status;
            }
        });
    }

    /// Persists one live `ProviderEvent::TurnUsageRecorded` idempotently into `usage_records`
    /// (`origin = "pamu"`), updates `turns.model_id`, enforces raw bounds, and triggers
    /// cooldown-gated background pricing refresh when an unpriced model is observed.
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
        let thread = self.store.thread(thread_id)?;
        let observed_model = self.resolve_live_turn_model_id(thread_id, turn_id, &usage, &thread);
        if let Some(model_id) = observed_model.as_deref() {
            let _ = self.store.set_turn_model_id(thread_id, turn_id, model_id);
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
        let inserted = self.store.upsert_usage_record(&record)?;
        if inserted
            && let Some(inner) = self.weak_inner.upgrade()
            && let Ok((raw_count, _)) = self.store.usage_table_counts()
            && (raw_count as usize) > inner.usage_policy.raw_max_rows
        {
            let pricing = inner
                .pricing_resolver
                .read()
                .unwrap_or_else(|p| p.into_inner())
                .clone();
            let _ = self
                .store
                .rollup_and_prune_usage(now_ms, inner.usage_policy, pricing.as_ref());
        }
        self.trigger_unpriced_live_refresh(&record, now_ms);
        Ok(())
    }
}
