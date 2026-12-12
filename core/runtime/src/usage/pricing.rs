//! Dynamic remote model pricing catalog with 16 MiB streamed cap, 15s timeout,
//! 24h TTL, 60s failure cooldown, atomic local disk cache, `i64` nanodollar per-1M-token rates,
//! and strict three-state `CostConfidence` (`known > estimated > unknown`) resolution (ADR 0016).

use std::{
    collections::{HashMap, HashSet},
    fmt, fs,
    path::{Path, PathBuf},
    sync::RwLock,
    time::Duration,
};

use pamu_provider_api::{
    CostConfidence, DEFAULT_PRICING_CATALOG_URL, PRICING_CATALOG_MAX_BYTES,
    PRICING_CATALOG_TTL_SECS, PRICING_CATALOG_URL_ENV_VAR, PRICING_FETCH_TIMEOUT_SECS,
    PRICING_SYNC_COOLDOWN_SECS,
};
use serde::{
    Deserialize, Deserializer, Serialize,
    de::{DeserializeSeed, IgnoredAny, MapAccess, Visitor},
};
use uuid::Uuid;

use crate::{
    support::{fs_atomic::rename_with_retry, time::now_epoch_millis},
    usage::{PricingResolver, PricingSyncStatus, ResolvedRecordCost, UsageTokenBuckets},
};

/// Filename of the atomic local disk cache inside `<data_dir>/cache/`.
pub const MODEL_PRICING_CACHE_FILENAME: &str = "model-pricing.json";

/// Scale multiplier converting USD per 1M tokens into integer nanodollars per 1M tokens (`10^9`).
const USD_PER_MILLION_TO_NANODOLLARS_PER_MILLION: f64 = 1_000_000_000.0;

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
        if let Some(cached) = load_cached_pricing(&cache_path) {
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
            state: RwLock::new(PricingState { models, status }),
        }
    }

    /// Returns a snapshot of the current pricing sync status.
    pub fn status(&self) -> PricingSyncStatus {
        self.state.read().expect("lock poisoned").status.clone()
    }

    /// Returns whether `model_id` is absent from the loaded pricing catalog and a cooldown-gated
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
            && now_ms.saturating_sub(synced) < self.cooldown_ms
        {
            return false;
        }
        true
    }

    /// Returns whether a query-path background refresh should run (honoring cooldown and 24h TTL).
    pub fn should_refresh_for_query(&self, has_unknown_turns: bool, now_ms: i64) -> bool {
        let guard = self.state.read().expect("lock poisoned");
        if let Some(until) = guard.status.cooldown_until_ms
            && now_ms < until
        {
            return false;
        }
        if let Some(synced) = guard.status.synced_at_ms {
            if has_unknown_turns && now_ms.saturating_sub(synced) >= self.cooldown_ms {
                return true;
            }
            return now_ms.saturating_sub(synced) >= self.ttl_ms;
        }
        true
    }

    /// Synchronizes the remote pricing catalog into memory and `<data_dir>/cache/model-pricing.json`.
    /// When `force` is `false`, respects the 24h cache TTL and 60s failure cooldown.
    /// Always preserves the previous valid cache on network, timeout, JSON, or >16 MiB cap errors.
    pub async fn sync(&self, force: bool) -> PricingSyncStatus {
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
                if let Ok(bytes) = serde_json::to_vec(&file_payload) {
                    let _ = atomic_write_pricing_cache(&self.cache_path, &bytes);
                }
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
}

impl PricingResolver for PricingCatalogService {
    /// Resolves `known` (provider reported) > `estimated` (pricing catalog + cache savings) > `unknown`.
    fn resolve_record_cost(
        &self,
        provider: &str,
        model_id: Option<&str>,
        tokens: &UsageTokenBuckets,
        reported_cost_nanodollars: Option<i64>,
    ) -> ResolvedRecordCost {
        let guard = self.state.read().expect("lock poisoned");
        let catalog_entry = model_id
            .map(str::trim)
            .filter(|m| !m.is_empty())
            .and_then(|m| lookup_model_pricing(&guard.models, provider, m));
        let cache_savings_nanodollars = catalog_entry
            .map(|entry| compute_cache_savings_nanodollars(entry, tokens))
            .unwrap_or(0);

        if let Some(cost) = reported_cost_nanodollars
            && cost > 0
        {
            return ResolvedRecordCost {
                confidence: CostConfidence::Known,
                cost_nanodollars: Some(cost),
                cache_savings_nanodollars,
            };
        }

        let Some(entry) = catalog_entry else {
            return ResolvedRecordCost::unknown();
        };
        let estimated = compute_estimated_cost_nanodollars(entry, tokens);
        ResolvedRecordCost {
            confidence: CostConfidence::Estimated,
            cost_nanodollars: Some(estimated),
            cache_savings_nanodollars,
        }
    }
}

/// Computes estimated integer nanodollars via `i128` accumulation of `(tokens * rate_per_million) / 1_000_000`.
fn compute_estimated_cost_nanodollars(entry: ModelPricingEntry, tokens: &UsageTokenBuckets) -> i64 {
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
    let numerator = i128::from(tokens.input_tokens) * i128::from(input_rate)
        + i128::from(output_and_reasoning) * i128::from(output_rate)
        + i128::from(tokens.cache_read_tokens) * i128::from(cache_read_rate)
        + i128::from(tokens.cache_write_tokens) * i128::from(cache_write_rate);
    (numerator / 1_000_000).clamp(0, i128::from(i64::MAX)) as i64
}

/// Computes honest prompt-cache savings in integer nanodollars when cache reads are discounted below input rate.
fn compute_cache_savings_nanodollars(entry: ModelPricingEntry, tokens: &UsageTokenBuckets) -> i64 {
    if tokens.cache_read_tokens == 0 {
        return 0;
    }
    let Some(cache_read_rate) = entry.cache_read_nanodollars_per_million else {
        return 0;
    };
    let diff = entry
        .input_nanodollars_per_million
        .saturating_sub(cache_read_rate);
    if diff <= 0 {
        return 0;
    }
    let savings = (i128::from(tokens.cache_read_tokens) * i128::from(diff)) / 1_000_000;
    savings.clamp(0, i128::from(i64::MAX)) as i64
}

/// Converts a `models.dev` USD-per-1M-tokens float into integer nanodollars per 1M tokens.
fn usd_per_million_to_nanodollars_per_million(rate: f64) -> Option<i64> {
    if !rate.is_finite() || rate < 0.0 {
        return None;
    }
    let scaled = (rate * USD_PER_MILLION_TO_NANODOLLARS_PER_MILLION).round();
    if !scaled.is_finite() || scaled < 0.0 || scaled > (i64::MAX as f64) {
        return None;
    }
    Some(scaled as i64)
}

/// Atomically writes `bytes` to `path` via a unique temporary sibling file and retry-hardened rename.
fn atomic_write_pricing_cache(path: &Path, bytes: &[u8]) -> Result<(), std::io::Error> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let tmp = path.with_extension(format!("json.tmp.{}", Uuid::new_v4()));
    if let Err(err) = fs::write(&tmp, bytes) {
        let _ = fs::remove_file(&tmp);
        return Err(err);
    }
    if let Err(err) = rename_with_retry(&tmp, path) {
        let _ = fs::remove_file(&tmp);
        return Err(err);
    }
    Ok(())
}

/// Loads a previously persisted atomic pricing cache from disk, returning `None` if absent or corrupt.
fn load_cached_pricing(path: &Path) -> Option<CachedPricingFile> {
    let bytes = fs::read(path).ok()?;
    let parsed: CachedPricingFile = serde_json::from_slice(&bytes).ok()?;
    (!parsed.models.is_empty()).then_some(parsed)
}

/// Streams the remote JSON catalog enforcing `max_bytes` (`16 MiB`) and `timeout` (`15s`).
async fn fetch_and_parse_catalog(
    url: &str,
    max_bytes: usize,
    timeout: Duration,
) -> Result<HashMap<String, ModelPricingEntry>, String> {
    let client = pamu_adapter_support::http::shared_http_client();
    let mut response = client
        .get(url)
        .timeout(timeout)
        .send()
        .await
        .map_err(|e| format!("Failed to fetch pricing catalog: {e}"))?;
    if !response.status().is_success() {
        return Err(format!(
            "Pricing catalog returned HTTP {}",
            response.status()
        ));
    }
    if let Some(len) = response.content_length()
        && (len as usize) > max_bytes
    {
        return Err(format!(
            "Pricing catalog exceeds size cap ({len} > {max_bytes} bytes)"
        ));
    }

    let mut body = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|e| format!("Failed reading pricing catalog stream: {e}"))?
    {
        if body.len().saturating_add(chunk.len()) > max_bytes {
            return Err(format!(
                "Pricing catalog stream exceeded size cap ({max_bytes} bytes)"
            ));
        }
        body.extend_from_slice(&chunk);
    }

    parse_models_dev_pricing_json(&body)
}

/// Typed `context_over_200k` tier inside a `models.dev` model `cost` block (USD per 1M tokens).
#[derive(Deserialize)]
struct ModelsDevOver200kCost {
    #[serde(default)]
    input: Option<f64>,
    #[serde(default)]
    output: Option<f64>,
}

/// Typed `cost` block inside a `models.dev` model definition (USD per 1M tokens).
#[derive(Deserialize)]
struct ModelsDevCost {
    #[serde(default)]
    input: Option<f64>,
    #[serde(default)]
    output: Option<f64>,
    #[serde(default)]
    cache_read: Option<f64>,
    #[serde(default)]
    cache_write: Option<f64>,
    #[serde(default)]
    context_over_200k: Option<ModelsDevOver200kCost>,
}

impl ModelsDevCost {
    /// Converts valid non-zero USD-per-1M rates into an integer `ModelPricingEntry`.
    fn into_pricing_entry(self) -> Option<ModelPricingEntry> {
        let input_rate = self
            .input
            .and_then(usd_per_million_to_nanodollars_per_million)?;
        let output_rate = self
            .output
            .and_then(usd_per_million_to_nanodollars_per_million)?;
        if input_rate == 0 && output_rate == 0 {
            return None;
        }
        let over_200k = self.context_over_200k.as_ref();
        Some(ModelPricingEntry {
            input_nanodollars_per_million: input_rate,
            output_nanodollars_per_million: output_rate,
            cache_read_nanodollars_per_million: self
                .cache_read
                .and_then(usd_per_million_to_nanodollars_per_million),
            cache_write_nanodollars_per_million: self
                .cache_write
                .and_then(usd_per_million_to_nanodollars_per_million),
            input_above_200k_nanodollars_per_million: over_200k
                .and_then(|tier| tier.input)
                .and_then(usd_per_million_to_nanodollars_per_million),
            output_above_200k_nanodollars_per_million: over_200k
                .and_then(|tier| tier.output)
                .and_then(usd_per_million_to_nanodollars_per_million),
        })
    }
}

/// Typed projection of a `models.dev` model object that skips every non-pricing field.
#[derive(Deserialize)]
struct ModelsDevModelRecord {
    #[serde(default)]
    cost: Option<ModelsDevCost>,
}

/// Returns whether `provider_id` is a first-party model vendor whose bare model ID takes precedence.
fn is_primary_vendor(provider_id: &str) -> bool {
    matches!(provider_id, "anthropic" | "openai" | "google")
}

/// Accumulator populated in a single streaming `serde` pass over `models.dev/api.json`.
struct CatalogBuilder {
    models: HashMap<String, ModelPricingEntry>,
    primary_bare_keys: HashSet<String>,
}

impl CatalogBuilder {
    /// Inserts one parsed model under `<provider>/<model>` and (with vendor priority) bare `<model>`.
    fn insert(&mut self, provider_id: &str, model_id: &str, entry: ModelPricingEntry) {
        let provider_lower = provider_id.trim().to_ascii_lowercase();
        let model_lower = model_id.trim().to_ascii_lowercase();
        if model_lower.is_empty() {
            return;
        }
        if !provider_lower.is_empty() {
            let qualified = if model_lower.starts_with(&format!("{provider_lower}/")) {
                model_lower.clone()
            } else {
                format!("{provider_lower}/{model_lower}")
            };
            self.models.insert(qualified, entry);
        }
        let bare = model_lower
            .rsplit('/')
            .next()
            .unwrap_or(&model_lower)
            .to_string();
        if is_primary_vendor(&provider_lower) {
            self.models.insert(bare.clone(), entry);
            self.primary_bare_keys.insert(bare);
        } else if !self.primary_bare_keys.contains(&bare) {
            self.models.entry(bare).or_insert(entry);
        }
    }
}

/// Streaming seed reading one provider's `"models"` map while discarding all other provider fields.
struct ModelsDevProviderSeed<'a> {
    provider_id: &'a str,
    builder: &'a mut CatalogBuilder,
}

impl<'de> DeserializeSeed<'de> for ModelsDevProviderSeed<'_> {
    type Value = ();

    fn deserialize<D: Deserializer<'de>>(self, deserializer: D) -> Result<(), D::Error> {
        struct ProviderVisitor<'a> {
            provider_id: &'a str,
            builder: &'a mut CatalogBuilder,
        }
        impl<'de> Visitor<'de> for ProviderVisitor<'_> {
            type Value = ();

            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str("a models.dev provider object")
            }

            fn visit_map<M: MapAccess<'de>>(self, mut map: M) -> Result<(), M::Error> {
                while let Some(key) = map.next_key::<String>()? {
                    if key == "models" {
                        map.next_value_seed(ModelsDevModelsSeed {
                            provider_id: self.provider_id,
                            builder: self.builder,
                        })?;
                    } else {
                        let _ = map.next_value::<IgnoredAny>()?;
                    }
                }
                Ok(())
            }
        }
        deserializer.deserialize_map(ProviderVisitor {
            provider_id: self.provider_id,
            builder: self.builder,
        })
    }
}

/// Streaming seed visiting one provider's `"models": { "<id>": { "cost": ... } }` object.
struct ModelsDevModelsSeed<'a> {
    provider_id: &'a str,
    builder: &'a mut CatalogBuilder,
}

impl<'de> DeserializeSeed<'de> for ModelsDevModelsSeed<'_> {
    type Value = ();

    fn deserialize<D: Deserializer<'de>>(self, deserializer: D) -> Result<(), D::Error> {
        struct ModelsVisitor<'a> {
            provider_id: &'a str,
            builder: &'a mut CatalogBuilder,
        }
        impl<'de> Visitor<'de> for ModelsVisitor<'_> {
            type Value = ();

            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str("a models.dev models map")
            }

            fn visit_map<M: MapAccess<'de>>(self, mut map: M) -> Result<(), M::Error> {
                while let Some(model_id) = map.next_key::<String>()? {
                    let record: ModelsDevModelRecord = map.next_value()?;
                    if let Some(entry) = record.cost.and_then(ModelsDevCost::into_pricing_entry) {
                        self.builder.insert(self.provider_id, &model_id, entry);
                    }
                }
                Ok(())
            }
        }
        deserializer.deserialize_map(ModelsVisitor {
            provider_id: self.provider_id,
            builder: self.builder,
        })
    }
}

/// Streaming top-level `models.dev/api.json` deserializer with zero intermediate `serde_json::Value`.
struct ModelsDevCatalogVisitor;

impl<'de> Visitor<'de> for ModelsDevCatalogVisitor {
    type Value = HashMap<String, ModelPricingEntry>;

    fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("a models.dev/api.json root object keyed by provider ID")
    }

    fn visit_map<M: MapAccess<'de>>(self, mut map: M) -> Result<Self::Value, M::Error> {
        let mut builder = CatalogBuilder {
            models: HashMap::new(),
            primary_bare_keys: HashSet::new(),
        };
        while let Some(provider_id) = map.next_key::<String>()? {
            map.next_value_seed(ModelsDevProviderSeed {
                provider_id: &provider_id,
                builder: &mut builder,
            })?;
        }
        Ok(builder.models)
    }
}

/// Streams and deserializes a `models.dev/api.json` payload directly into integer nanodollar/1M
/// pricing entries without building an intermediate `serde_json::Value` DOM tree.
pub fn parse_models_dev_pricing_json(
    bytes: &[u8],
) -> Result<HashMap<String, ModelPricingEntry>, String> {
    let mut de = serde_json::Deserializer::from_slice(bytes);
    let models = de
        .deserialize_map(ModelsDevCatalogVisitor)
        .map_err(|e| format!("Invalid pricing catalog JSON: {e}"))?;
    de.end()
        .map_err(|e| format!("Invalid trailing bytes in pricing catalog JSON: {e}"))?;
    if models.is_empty() {
        return Err("Pricing catalog contained no valid priced models".into());
    }
    Ok(models)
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
    let vendor_prefixes: &[&str] = match provider.to_ascii_lowercase().as_str() {
        "claude" => &["anthropic/", "claude/"],
        "codex" => &["openai/"],
        "antigravity" => &["gemini/", "google/", "vertex_ai/"],
        _ => &["anthropic/", "openai/", "gemini/", "google/"],
    };
    for prefix in vendor_prefixes {
        let candidate = format!("{prefix}{stripped}");
        if let Some(&entry) = models.get(&candidate) {
            return Some(entry);
        }
    }
    if let Some(base) = strip_model_version_suffix(stripped) {
        if let Some(&entry) = models.get(base) {
            return Some(entry);
        }
        for prefix in vendor_prefixes {
            let candidate = format!("{prefix}{base}");
            if let Some(&entry) = models.get(&candidate) {
                return Some(entry);
            }
        }
    }
    None
}

/// Strips common trailing date (`-20250514`, `@20250514`), `:thinking`, or `-latest` suffixes.
fn strip_model_version_suffix(model: &str) -> Option<&str> {
    for suffix in [":thinking", "-latest"] {
        if let Some(base) = model.strip_suffix(suffix) {
            return Some(base);
        }
    }
    if model.len() > 9 {
        let split = model.len() - 9;
        let sep = model.as_bytes()[split];
        let tail = &model[split + 1..];
        if (sep == b'-' || sep == b'@') && tail.bytes().all(|b| b.is_ascii_digit()) {
            return Some(&model[..split]);
        }
    }
    None
}
