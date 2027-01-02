//! Dynamic remote model pricing catalog with 16 MiB streamed cap, 60s timeout, gzip compression,
//! 24h TTL, 60s failure cooldown, atomic local disk cache, `i64` nanodollar per-1M-token rates,
//! orthogonal per-model (`catalog`/`free`/`custom`) and per-instance fixed-point multiplier overrides,
//! and strict three-state `CostConfidence` (`known`/`estimated`/`unknown`) resolution (ADR 0016).

use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::{
        Arc, RwLock,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};

use pamu_platform::{
    fs_atomic::{read_bounded_regular_file, write_bytes_atomic},
    http::{BoundedHttpError, get_bounded_bytes, shared_http_client},
};
use pamu_provider_api::{
    CostConfidence, CustomModelPricing, DEFAULT_COST_MULTIPLIER_BPS, DEFAULT_PRICING_CATALOG_URL,
    InstancePricingPolicy, PRICING_CATALOG_MAX_BYTES, PRICING_CATALOG_TTL_SECS,
    PRICING_CATALOG_URL_ENV_VAR, PRICING_FETCH_TIMEOUT_SECS, PRICING_SYNC_COOLDOWN_SECS,
    strip_model_version_suffix,
};
use serde::{Deserialize, Serialize};

use super::models_dev_parser::{PRIMARY_VENDOR_IDS, parse_models_dev_pricing_json};
use crate::{
    support::time::now_epoch_millis,
    usage::{PricingResolver, PricingSyncStatus, ResolvedRecordCost, UsageTokenBuckets},
};

/// Filename of the atomic local disk cache inside `<data_dir>/cache/`.
pub const MODEL_PRICING_CACHE_FILENAME: &str = "model-pricing.json";

/// Scale multiplier converting USD per 1M tokens into integer nanodollars per 1M tokens (`10^9`).
const USD_PER_MILLION_TO_NANODOLLARS_PER_MILLION: f64 = 1_000_000_000.0;

/// Combined `i128` denominator for `(tokens * rate_per_million * multiplier_bps) / (10^6 * 10^4)`.
const SCALED_RATE_DENOMINATOR: i128 = 1_000_000 * (DEFAULT_COST_MULTIPLIER_BPS as i128);

/// Compact per-model pricing entry storing integer nanodollars per 1M tokens to prevent sub-nanocent truncation.
#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize)]
pub struct ModelPricingEntry {
    pub input_nanodollars_per_million: i64,
    pub output_nanodollars_per_million: i64,
    #[serde(default)]
    pub cache_read_nanodollars_per_million: Option<i64>,
    #[serde(default)]
    pub cache_write_nanodollars_per_million: Option<i64>,
    #[serde(default)]
    pub input_above_200k_nanodollars_per_million: Option<i64>,
    #[serde(default)]
    pub output_above_200k_nanodollars_per_million: Option<i64>,
}

/// On-disk atomic cache envelope persisted to `<data_dir>/cache/model-pricing.json`.
#[derive(Clone, Debug, Deserialize, Serialize)]
struct CachedPricingFile {
    synced_at_ms: i64,
    source_url: String,
    models: HashMap<String, ModelPricingEntry>,
}

/// In-memory synchronized pricing catalog state.
struct PricingState {
    models: HashMap<String, ModelPricingEntry>,
    status: PricingSyncStatus,
}

/// Dynamic remote model pricing service implementing `PricingResolver`.
pub struct PricingCatalogService {
    cache_path: PathBuf,
    source_url: String,
    max_bytes: usize,
    ttl_ms: i64,
    cooldown_ms: i64,
    timeout: Duration,
    sync_lock: tokio::sync::Mutex<()>,
    state: RwLock<PricingState>,
}

impl PricingCatalogService {
    /// Creates a pricing service backed by `<data_dir>/cache/model-pricing.json`,
    /// reading `PAMU_PRICING_CATALOG_URL` when configured and loading any existing disk cache.
    pub fn in_data_dir(data_dir: &Path) -> Self {
        let source_url = std::env::var(PRICING_CATALOG_URL_ENV_VAR)
            .ok()
            .map(|v| v.trim().to_string())
            .filter(|v| !v.is_empty())
            .unwrap_or_else(|| DEFAULT_PRICING_CATALOG_URL.to_string());
        Self::with_config(
            data_dir.join("cache").join(MODEL_PRICING_CACHE_FILENAME),
            source_url,
            PRICING_CATALOG_MAX_BYTES,
            (PRICING_CATALOG_TTL_SECS as i64) * 1_000,
            (PRICING_SYNC_COOLDOWN_SECS as i64) * 1_000,
            Duration::from_secs(PRICING_FETCH_TIMEOUT_SECS),
        )
    }

    /// Creates a pricing service with explicit cache path, URL, and resource bounds (used in tests).
    pub fn with_config(
        cache_path: PathBuf,
        source_url: String,
        max_bytes: usize,
        ttl_ms: i64,
        cooldown_ms: i64,
        timeout: Duration,
    ) -> Self {
        let mut models = HashMap::new();
        let mut status = PricingSyncStatus {
            source_url: source_url.clone(),
            ..PricingSyncStatus::default()
        };
        if let Some(cached) = load_cached_pricing(&cache_path, max_bytes) {
            status.synced_at_ms = Some(cached.synced_at_ms);
            status.model_count = cached.models.len() as u32;
            models = cached.models;
        }
        Self {
            cache_path,
            source_url,
            max_bytes,
            ttl_ms,
            cooldown_ms,
            timeout,
            sync_lock: tokio::sync::Mutex::new(()),
            state: RwLock::new(PricingState { models, status }),
        }
    }

    /// Returns a snapshot of the current pricing sync status.
    pub fn status(&self) -> PricingSyncStatus {
        self.state.read().expect("lock poisoned").status.clone()
    }

    /// Returns whether `model_id` warrants a TTL/cooldown-gated unpriced-model catalog refresh,
    /// suppressing futile retries for explicitly `free`/`custom` models and local loopback endpoints.
    pub fn should_refresh_for_unpriced_model_with_policy(
        &self,
        provider: &str,
        model_id: &str,
        policy: Option<&InstancePricingPolicy>,
        now_ms: i64,
    ) -> bool {
        if let Some(pol) = policy {
            if pol.is_loopback_endpoint {
                return false;
            }
            if !matches!(
                pol.resolve_model_pricing(model_id),
                CustomModelPricing::Catalog
            ) {
                return false;
            }
        }
        self.should_refresh_for_unpriced_model(provider, model_id, now_ms)
    }

    /// Returns whether `model_id` is absent from the loaded pricing catalog and a TTL/cooldown-gated
    /// background refresh is permitted at `now_ms`.
    pub fn should_refresh_for_unpriced_model(
        &self,
        provider: &str,
        model_id: &str,
        now_ms: i64,
    ) -> bool {
        let guard = self.state.read().expect("lock poisoned");
        if lookup_model_pricing(&guard.models, provider, model_id).is_some() {
            return false;
        }
        if let Some(until) = guard.status.cooldown_until_ms
            && now_ms < until
        {
            return false;
        }
        if let Some(synced) = guard.status.synced_at_ms
            && now_ms.saturating_sub(synced) < self.ttl_ms
        {
            return false;
        }
        true
    }

    /// Returns whether a query-path background refresh should run (honoring cooldown and 24h TTL).
    pub fn should_refresh_for_query(&self, now_ms: i64) -> bool {
        let guard = self.state.read().expect("lock poisoned");
        if let Some(until) = guard.status.cooldown_until_ms
            && now_ms < until
        {
            return false;
        }
        if let Some(synced) = guard.status.synced_at_ms {
            return now_ms.saturating_sub(synced) >= self.ttl_ms;
        }
        true
    }

    /// Synchronizes the remote pricing catalog into memory and `<data_dir>/cache/model-pricing.json`.
    /// Serializes concurrent callers via `sync_lock` so duplicate in-flight fetches are coalesced.
    /// When `force` is `false`, respects the 24h cache TTL and 60s failure cooldown.
    /// Always preserves the previous valid cache on network, timeout, JSON, or >16 MiB cap errors.
    pub async fn sync(&self, force: bool) -> PricingSyncStatus {
        let _sync_guard = self.sync_lock.lock().await;
        let now_ms = now_epoch_millis();
        {
            let guard = self.state.read().expect("lock poisoned");
            if !force {
                if let Some(until) = guard.status.cooldown_until_ms
                    && now_ms < until
                {
                    return guard.status.clone();
                }
                if let Some(synced) = guard.status.synced_at_ms
                    && !guard.models.is_empty()
                    && now_ms.saturating_sub(synced) < self.ttl_ms
                {
                    return guard.status.clone();
                }
            }
        }

        match fetch_and_parse_catalog(&self.source_url, self.max_bytes, self.timeout).await {
            Ok(parsed_models) => {
                let count = parsed_models.len() as u32;
                let file_payload = CachedPricingFile {
                    synced_at_ms: now_ms,
                    source_url: self.source_url.clone(),
                    models: parsed_models.clone(),
                };
                let cache_path = self.cache_path.clone();
                let _ = tokio::task::spawn_blocking(move || {
                    if let Ok(bytes) = serde_json::to_vec(&file_payload) {
                        let _ = write_bytes_atomic(&cache_path, &bytes);
                    }
                })
                .await;
                let mut guard = self.state.write().expect("lock poisoned");
                guard.models = parsed_models;
                guard.status = PricingSyncStatus {
                    synced_at_ms: Some(now_ms),
                    model_count: count,
                    source_url: self.source_url.clone(),
                    using_cached_fallback: false,
                    cooldown_until_ms: None,
                    last_error: None,
                };
                guard.status.clone()
            }
            Err(err) => {
                let mut guard = self.state.write().expect("lock poisoned");
                let has_cache = !guard.models.is_empty();
                guard.status.using_cached_fallback = has_cache;
                guard.status.cooldown_until_ms = Some(now_ms.saturating_add(self.cooldown_ms));
                guard.status.last_error = Some(err);
                guard.status.clone()
            }
        }
    }
    /// Resolves exact four-level pricing override priority using `i128` single-division arithmetic:
    /// 1. `Free` -> `0` (`Estimated`), overriding any positive `reported_cost` (cache savings `0`).
    /// 2. `Custom` -> `custom_rates * multiplier` (`Estimated`), overriding any positive `reported_cost`.
    /// 3. `Catalog` with `multiplier != 1.0` -> `reported_cost * multiplier` if `reported_cost > 0`,
    ///    else `catalog_rates * multiplier` (`Estimated`); unlisted without reported cost stays `Unknown`.
    /// 4. `Catalog` with `multiplier == 1.0` -> `Known` (`reported_cost > 0`), `Estimated` (catalog),
    ///    or `Unknown` (unlisted/offline, never faking `$0`).
    pub fn resolve_record_cost_with_policy(
        &self,
        provider: &str,
        model_id: Option<&str>,
        tokens: &UsageTokenBuckets,
        reported_cost_nanodollars: Option<i64>,
        policy: Option<&InstancePricingPolicy>,
    ) -> ResolvedRecordCost {
        let multiplier_bps = policy.map_or(
            DEFAULT_COST_MULTIPLIER_BPS,
            InstancePricingPolicy::effective_multiplier_bps,
        );
        let trimmed_model = model_id.map(str::trim).filter(|m| !m.is_empty());
        let model_pricing = match (policy, trimmed_model) {
            (Some(pol), Some(model)) => pol.resolve_model_pricing(model),
            _ => CustomModelPricing::Catalog,
        };

        match model_pricing {
            CustomModelPricing::Free => ResolvedRecordCost {
                confidence: CostConfidence::Estimated,
                cost_nanodollars: Some(0),
                cache_savings_nanodollars: 0,
            },
            CustomModelPricing::Custom {
                input_nanodollars_per_million,
                output_nanodollars_per_million,
                cache_read_nanodollars_per_million,
                cache_write_nanodollars_per_million,
            } => {
                let entry = ModelPricingEntry {
                    input_nanodollars_per_million,
                    output_nanodollars_per_million,
                    cache_read_nanodollars_per_million,
                    cache_write_nanodollars_per_million,
                    input_above_200k_nanodollars_per_million: None,
                    output_above_200k_nanodollars_per_million: None,
                };
                ResolvedRecordCost {
                    confidence: CostConfidence::Estimated,
                    cost_nanodollars: Some(compute_estimated_cost_nanodollars_scaled(
                        entry,
                        tokens,
                        multiplier_bps,
                    )),
                    cache_savings_nanodollars: compute_cache_savings_nanodollars_scaled(
                        entry,
                        tokens,
                        multiplier_bps,
                    ),
                }
            }
            CustomModelPricing::Catalog => {
                let guard = self.state.read().expect("lock poisoned");
                let catalog_entry =
                    trimmed_model.and_then(|m| lookup_model_pricing(&guard.models, provider, m));
                let cache_savings_nanodollars = catalog_entry
                    .map(|entry| {
                        compute_cache_savings_nanodollars_scaled(entry, tokens, multiplier_bps)
                    })
                    .unwrap_or(0);
                let has_custom_multiplier = multiplier_bps != DEFAULT_COST_MULTIPLIER_BPS;

                if let Some(cost) = reported_cost_nanodollars
                    && cost > 0
                {
                    return if has_custom_multiplier {
                        ResolvedRecordCost {
                            confidence: CostConfidence::Estimated,
                            cost_nanodollars: Some(scale_nanodollars_by_bps(cost, multiplier_bps)),
                            cache_savings_nanodollars,
                        }
                    } else {
                        ResolvedRecordCost {
                            confidence: CostConfidence::Known,
                            cost_nanodollars: Some(cost),
                            cache_savings_nanodollars,
                        }
                    };
                }

                let Some(entry) = catalog_entry else {
                    return ResolvedRecordCost::unknown();
                };
                let estimated =
                    compute_estimated_cost_nanodollars_scaled(entry, tokens, multiplier_bps);
                ResolvedRecordCost {
                    confidence: CostConfidence::Estimated,
                    cost_nanodollars: Some(estimated),
                    cache_savings_nanodollars,
                }
            }
        }
    }
}

/// Query-scoped `PricingResolver` combining `PricingCatalogService` with a point-in-time snapshot
/// of per-instance pricing policies while tracking whether any non-loopback catalog-dependent or
/// `Unknown` turn appeared.
pub(crate) struct InstanceOverridePricingResolver {
    catalog: Arc<PricingCatalogService>,
    policies: HashMap<String, InstancePricingPolicy>,
    saw_refreshable_unknown: AtomicBool,
    saw_catalog_dependent_record: AtomicBool,
}

impl InstanceOverridePricingResolver {
    /// Creates a query-scoped resolver bound to `catalog` and a snapshot of instance policies.
    pub(crate) fn new(
        catalog: Arc<PricingCatalogService>,
        policies: HashMap<String, InstancePricingPolicy>,
    ) -> Self {
        Self {
            catalog,
            policies,
            saw_refreshable_unknown: AtomicBool::new(false),
            saw_catalog_dependent_record: AtomicBool::new(false),
        }
    }

    /// Returns whether any resolved record belonged to a non-loopback endpoint using `Catalog` pricing.
    pub(crate) fn saw_catalog_dependent_record(&self) -> bool {
        self.saw_catalog_dependent_record.load(Ordering::Acquire)
    }
}

impl PricingResolver for InstanceOverridePricingResolver {
    /// Resolves per-record cost applying the matching `instance_id`'s pricing policy when present.
    fn resolve_record_cost(
        &self,
        provider: &str,
        instance_id: Option<&str>,
        model_id: Option<&str>,
        tokens: &UsageTokenBuckets,
        reported_cost_nanodollars: Option<i64>,
    ) -> ResolvedRecordCost {
        let policy = instance_id
            .map(str::trim)
            .filter(|id| !id.is_empty())
            .and_then(|id| self.policies.get(id));
        let is_loopback = policy.is_some_and(|pol| pol.is_loopback_endpoint);
        let trimmed_model = model_id.map(str::trim).filter(|m| !m.is_empty());
        let model_pricing = match (policy, trimmed_model) {
            (Some(pol), Some(model)) => pol.resolve_model_pricing(model),
            _ => CustomModelPricing::Catalog,
        };
        if !is_loopback && matches!(model_pricing, CustomModelPricing::Catalog) {
            self.saw_catalog_dependent_record
                .store(true, Ordering::Release);
        }
        let resolved = self.catalog.resolve_record_cost_with_policy(
            provider,
            model_id,
            tokens,
            reported_cost_nanodollars,
            policy,
        );
        if resolved.confidence == CostConfidence::Unknown && !is_loopback {
            self.saw_refreshable_unknown.store(true, Ordering::Release);
        }
        resolved
    }

    /// Returns whether any resolved record remained `Unknown` on a non-loopback endpoint.
    fn saw_refreshable_unknown(&self) -> bool {
        self.saw_refreshable_unknown.load(Ordering::Acquire)
    }
}

impl PricingResolver for PricingCatalogService {
    /// Resolves baseline `known` (reported) > `estimated` (catalog + cache savings) > `unknown`.
    fn resolve_record_cost(
        &self,
        provider: &str,
        _instance_id: Option<&str>,
        model_id: Option<&str>,
        tokens: &UsageTokenBuckets,
        reported_cost_nanodollars: Option<i64>,
    ) -> ResolvedRecordCost {
        self.resolve_record_cost_with_policy(
            provider,
            model_id,
            tokens,
            reported_cost_nanodollars,
            None,
        )
    }
}

/// Scales a positive nanodollar amount by fixed-point basis points (`10_000` = `1.0x`) via `i128`.
pub(super) fn scale_nanodollars_by_bps(nanodollars: i64, multiplier_bps: u32) -> i64 {
    if nanodollars <= 0 {
        return 0;
    }
    if multiplier_bps == DEFAULT_COST_MULTIPLIER_BPS {
        return nanodollars;
    }
    let scaled = i128::from(nanodollars).saturating_mul(i128::from(multiplier_bps))
        / i128::from(DEFAULT_COST_MULTIPLIER_BPS);
    scaled.clamp(0, i128::from(i64::MAX)) as i64
}

/// Returns `(above_200k, effective_input_rate)` aligned across cost estimation and cache savings.
fn effective_input_rate(entry: ModelPricingEntry, tokens: &UsageTokenBuckets) -> (bool, i64) {
    let total_input_context = tokens
        .input_tokens
        .saturating_add(tokens.cache_read_tokens)
        .saturating_add(tokens.cache_write_tokens);
    let above_200k = total_input_context > 200_000;
    let input_rate = if above_200k {
        entry
            .input_above_200k_nanodollars_per_million
            .unwrap_or(entry.input_nanodollars_per_million)
    } else {
        entry.input_nanodollars_per_million
    };
    (above_200k, input_rate)
}

/// Computes scaled integer nanodollars in one `i128` division:
/// `(tokens * rate_per_million * multiplier_bps) / (1_000_000 * 10_000)`.
fn compute_estimated_cost_nanodollars_scaled(
    entry: ModelPricingEntry,
    tokens: &UsageTokenBuckets,
    multiplier_bps: u32,
) -> i64 {
    let (above_200k, input_rate) = effective_input_rate(entry, tokens);
    let output_rate = if above_200k {
        entry
            .output_above_200k_nanodollars_per_million
            .unwrap_or(entry.output_nanodollars_per_million)
    } else {
        entry.output_nanodollars_per_million
    };
    let cache_read_rate = entry
        .cache_read_nanodollars_per_million
        .unwrap_or(input_rate);
    let cache_write_rate = entry
        .cache_write_nanodollars_per_million
        .unwrap_or(input_rate);

    let output_and_reasoning = tokens.output_tokens.saturating_add(tokens.reasoning_tokens);
    let numerator = i128::from(tokens.input_tokens)
        .saturating_mul(i128::from(input_rate))
        .saturating_add(i128::from(output_and_reasoning).saturating_mul(i128::from(output_rate)))
        .saturating_add(
            i128::from(tokens.cache_read_tokens).saturating_mul(i128::from(cache_read_rate)),
        )
        .saturating_add(
            i128::from(tokens.cache_write_tokens).saturating_mul(i128::from(cache_write_rate)),
        );
    let scaled = numerator.saturating_mul(i128::from(multiplier_bps)) / SCALED_RATE_DENOMINATOR;
    scaled.clamp(0, i128::from(i64::MAX)) as i64
}

/// Computes scaled prompt-cache savings in integer nanodollars when cache reads are discounted below input rate.
pub(super) fn compute_cache_savings_nanodollars_scaled(
    entry: ModelPricingEntry,
    tokens: &UsageTokenBuckets,
    multiplier_bps: u32,
) -> i64 {
    if tokens.cache_read_tokens == 0 {
        return 0;
    }
    let Some(cache_read_rate) = entry.cache_read_nanodollars_per_million else {
        return 0;
    };
    let (_, input_rate) = effective_input_rate(entry, tokens);
    let diff = input_rate.saturating_sub(cache_read_rate);
    if diff <= 0 {
        return 0;
    }
    let savings = i128::from(tokens.cache_read_tokens)
        .saturating_mul(i128::from(diff))
        .saturating_mul(i128::from(multiplier_bps))
        / SCALED_RATE_DENOMINATOR;
    savings.clamp(0, i128::from(i64::MAX)) as i64
}

/// Converts a `models.dev` USD-per-1M-tokens float into integer nanodollars per 1M tokens.
pub(super) fn usd_per_million_to_nanodollars_per_million(rate: f64) -> Option<i64> {
    if !rate.is_finite() || rate < 0.0 {
        return None;
    }
    let scaled = (rate * USD_PER_MILLION_TO_NANODOLLARS_PER_MILLION).round();
    if !scaled.is_finite() || scaled < 0.0 || scaled > (i64::MAX as f64) {
        return None;
    }
    Some(scaled as i64)
}

/// Loads a previously persisted atomic pricing cache from disk within `max_bytes`.
fn load_cached_pricing(path: &Path, max_bytes: usize) -> Option<CachedPricingFile> {
    let bytes = read_bounded_regular_file(path, max_bytes as u64).ok()?;
    let parsed: CachedPricingFile = serde_json::from_slice(&bytes).ok()?;
    (!parsed.models.is_empty()).then_some(parsed)
}

/// Streams the remote JSON catalog enforcing `max_bytes` (`16 MiB`) and total `timeout` (`60s`).
async fn fetch_and_parse_catalog(
    url: &str,
    max_bytes: usize,
    timeout: Duration,
) -> Result<HashMap<String, ModelPricingEntry>, String> {
    let client = shared_http_client();
    let body = get_bounded_bytes(&client, url, max_bytes, timeout)
        .await
        .map_err(|err| match err {
            BoundedHttpError::Timeout => {
                format!(
                    "Pricing catalog fetch timed out after {}s",
                    timeout.as_secs()
                )
            }
            BoundedHttpError::Request(e) => format!("Failed to fetch pricing catalog: {e}"),
            BoundedHttpError::HttpStatus(status) => {
                format!("Pricing catalog returned HTTP {status}")
            }
            BoundedHttpError::Stream(e) => format!("Failed reading pricing catalog stream: {e}"),
            BoundedHttpError::TooLarge {
                declared: Some(len),
                max_bytes,
            } => format!("Pricing catalog exceeds size cap ({len} > {max_bytes} bytes)"),
            BoundedHttpError::TooLarge {
                declared: None,
                max_bytes,
            } => format!("Pricing catalog stream exceeded size cap ({max_bytes} bytes)"),
        })?;

    tokio::task::spawn_blocking(move || parse_models_dev_pricing_json(&body))
        .await
        .map_err(|e| format!("Pricing catalog parse task failed: {e}"))?
}

/// Looks up `model_id` in the normalized catalog with provider prefix and date-suffix fallbacks.
fn lookup_model_pricing(
    models: &HashMap<String, ModelPricingEntry>,
    provider: &str,
    raw_model_id: &str,
) -> Option<ModelPricingEntry> {
    let lower = raw_model_id.trim().to_ascii_lowercase();
    if lower.is_empty() {
        return None;
    }
    if let Some(&entry) = models.get(&lower) {
        return Some(entry);
    }
    let stripped = lower.rsplit('/').next().unwrap_or(&lower);
    if let Some(&entry) = models.get(stripped) {
        return Some(entry);
    }
    let lookup_with_vendors = |model: &str, vendors: &[&str], include_gemini_alias: bool| {
        if include_gemini_alias && let Some(&entry) = models.get(&format!("gemini/{model}")) {
            return Some(entry);
        }
        for vendor in vendors {
            let candidate = format!("{vendor}/{model}");
            if let Some(&entry) = models.get(&candidate) {
                return Some(entry);
            }
        }
        None
    };
    let (vendors, include_gemini_alias): (&[&str], bool) =
        match provider.to_ascii_lowercase().as_str() {
            "claude" => (&["anthropic", "claude"], false),
            "codex" => (&["openai"], false),
            "antigravity" => (&["gemini", "google", "vertex_ai"], false),
            _ => (PRIMARY_VENDOR_IDS, true),
        };
    if let Some(entry) = lookup_with_vendors(stripped, vendors, include_gemini_alias) {
        return Some(entry);
    }
    if let Some(base) = strip_model_version_suffix(stripped) {
        if let Some(&entry) = models.get(base) {
            return Some(entry);
        }
        if let Some(entry) = lookup_with_vendors(base, vendors, include_gemini_alias) {
            return Some(entry);
        }
    }
    None
}
