//! Dynamic remote LiteLLM model pricing catalog with 16 MiB streamed cap, 15s timeout,
//! 24h TTL, 60s failure cooldown, atomic local disk cache, offline fallback, and strict
//! three-state `CostConfidence` (`known > estimated > unknown`) resolution (ADR 0016).

use std::{
    collections::HashMap,
    fs,
    path::{Path, PathBuf},
    sync::RwLock,
    time::Duration,
};

use pamu_provider_api::{
    CostConfidence, DEFAULT_PRICING_CATALOG_URL, PRICING_CATALOG_MAX_BYTES,
    PRICING_CATALOG_TTL_SECS, PRICING_CATALOG_URL_ENV_VAR, PRICING_FETCH_TIMEOUT_SECS,
    PRICING_SYNC_COOLDOWN_SECS,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::{
    support::{fs_atomic::rename_with_retry, time::now_epoch_millis},
    usage::{PricingResolver, PricingSyncStatus, ResolvedRecordCost, UsageTokenBuckets},
};
use uuid::Uuid;

/// Filename of the atomic local disk cache inside `<data_dir>/cache/`.
pub const MODEL_PRICING_CACHE_FILENAME: &str = "model-pricing.json";

/// Compact per-model USD-per-token pricing entry parsed from the LiteLLM pricing JSON.
#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize)]
pub struct ModelPricingEntry {
    pub input_cost_per_token: f64,
    pub output_cost_per_token: f64,
    #[serde(default)]
    pub cache_read_input_token_cost: Option<f64>,
    #[serde(default)]
    pub cache_creation_input_token_cost: Option<f64>,
    #[serde(default)]
    pub input_cost_per_token_above_200k: Option<f64>,
    #[serde(default)]
    pub output_cost_per_token_above_200k: Option<f64>,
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
        self.state
            .read()
            .unwrap_or_else(|p| p.into_inner())
            .status
            .clone()
    }

    /// Returns whether `model_id` is absent from the loaded pricing catalog and a cooldown-gated
    /// background refresh is permitted at `now_ms`.
    pub fn should_refresh_for_unpriced_model(
        &self,
        provider: &str,
        model_id: &str,
        now_ms: i64,
    ) -> bool {
        let guard = self.state.read().unwrap_or_else(|p| p.into_inner());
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
        let guard = self.state.read().unwrap_or_else(|p| p.into_inner());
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
            let guard = self.state.read().unwrap_or_else(|p| p.into_inner());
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
                let mut guard = self.state.write().unwrap_or_else(|p| p.into_inner());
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
                let mut guard = self.state.write().unwrap_or_else(|p| p.into_inner());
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
        provider_reported_cost_usd: Option<f64>,
    ) -> ResolvedRecordCost {
        let guard = self.state.read().unwrap_or_else(|p| p.into_inner());
        let catalog_entry = model_id
            .map(str::trim)
            .filter(|m| !m.is_empty())
            .and_then(|m| lookup_model_pricing(&guard.models, provider, m));
        let cache_savings_usd = catalog_entry
            .map(|entry| compute_cache_savings(entry, tokens))
            .unwrap_or(0.0);

        if let Some(cost) = provider_reported_cost_usd
            && cost.is_finite()
            && cost > 0.0
        {
            return ResolvedRecordCost {
                confidence: CostConfidence::Known,
                cost_usd: Some(cost),
                cache_savings_usd,
            };
        }

        let Some(entry) = catalog_entry else {
            return ResolvedRecordCost::unknown();
        };
        let estimated = compute_estimated_cost(entry, tokens);
        ResolvedRecordCost {
            confidence: CostConfidence::Estimated,
            cost_usd: Some(estimated),
            cache_savings_usd,
        }
    }
}

/// Computes estimated USD cost from a catalog entry and non-overlapping 5-bucket tokens.
fn compute_estimated_cost(entry: ModelPricingEntry, tokens: &UsageTokenBuckets) -> f64 {
    let total_input_context = tokens
        .input_tokens
        .saturating_add(tokens.cache_read_tokens)
        .saturating_add(tokens.cache_write_tokens);
    let above_200k = total_input_context > 200_000;
    let input_rate = if above_200k {
        entry
            .input_cost_per_token_above_200k
            .unwrap_or(entry.input_cost_per_token)
    } else {
        entry.input_cost_per_token
    };
    let output_rate = if above_200k {
        entry
            .output_cost_per_token_above_200k
            .unwrap_or(entry.output_cost_per_token)
    } else {
        entry.output_cost_per_token
    };
    let cache_read_rate = entry.cache_read_input_token_cost.unwrap_or(input_rate);
    let cache_write_rate = entry.cache_creation_input_token_cost.unwrap_or(input_rate);

    let cost = (tokens.input_tokens as f64) * input_rate
        + (tokens.output_tokens.saturating_add(tokens.reasoning_tokens) as f64) * output_rate
        + (tokens.cache_read_tokens as f64) * cache_read_rate
        + (tokens.cache_write_tokens as f64) * cache_write_rate;
    if cost.is_finite() && cost >= 0.0 {
        cost
    } else {
        0.0
    }
}

/// Computes honest prompt-cache savings `cache_read * (input_rate - cache_read_rate)` when discounted.
fn compute_cache_savings(entry: ModelPricingEntry, tokens: &UsageTokenBuckets) -> f64 {
    if tokens.cache_read_tokens == 0 {
        return 0.0;
    }
    let Some(cache_read_rate) = entry.cache_read_input_token_cost else {
        return 0.0;
    };
    let diff = entry.input_cost_per_token - cache_read_rate;
    if diff <= 0.0 || !diff.is_finite() {
        return 0.0;
    }
    (tokens.cache_read_tokens as f64) * diff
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

/// Streams the remote LiteLLM JSON catalog enforcing `max_bytes` (`16 MiB`) and `timeout` (`15s`).
async fn fetch_and_parse_catalog(
    url: &str,
    max_bytes: usize,
    timeout: Duration,
) -> Result<HashMap<String, ModelPricingEntry>, String> {
    let client = reqwest::Client::builder()
        .timeout(timeout)
        .build()
        .map_err(|e| format!("Failed to initialize pricing HTTP client: {e}"))?;
    let mut response = client
        .get(url)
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

    parse_litellm_pricing_json(&body)
}

/// Parses a LiteLLM `model_prices_and_context_window.json` payload into a normalized lookup map.
pub fn parse_litellm_pricing_json(
    bytes: &[u8],
) -> Result<HashMap<String, ModelPricingEntry>, String> {
    let root: Value =
        serde_json::from_slice(bytes).map_err(|e| format!("Invalid pricing catalog JSON: {e}"))?;
    let Some(map) = root.as_object() else {
        return Err("Pricing catalog root must be a JSON object".into());
    };
    let mut models = HashMap::new();
    for (raw_key, val) in map {
        if raw_key == "sample_spec" {
            continue;
        }
        let Some(obj) = val.as_object() else {
            continue;
        };
        let input = obj
            .get("input_cost_per_token")
            .and_then(Value::as_f64)
            .filter(|v| v.is_finite() && *v >= 0.0);
        let output = obj
            .get("output_cost_per_token")
            .and_then(Value::as_f64)
            .filter(|v| v.is_finite() && *v >= 0.0);
        let (Some(input_cost), Some(output_cost)) = (input, output) else {
            continue;
        };
        // Skip entries where both input and output cost are zero (local/free sentinel entries).
        if input_cost == 0.0 && output_cost == 0.0 {
            continue;
        }
        let entry = ModelPricingEntry {
            input_cost_per_token: input_cost,
            output_cost_per_token: output_cost,
            cache_read_input_token_cost: obj
                .get("cache_read_input_token_cost")
                .and_then(Value::as_f64)
                .filter(|v| v.is_finite() && *v >= 0.0),
            cache_creation_input_token_cost: obj
                .get("cache_creation_input_token_cost")
                .and_then(Value::as_f64)
                .filter(|v| v.is_finite() && *v >= 0.0),
            input_cost_per_token_above_200k: obj
                .get("input_cost_per_token_above_200k_tokens")
                .and_then(Value::as_f64)
                .filter(|v| v.is_finite() && *v >= 0.0),
            output_cost_per_token_above_200k: obj
                .get("output_cost_per_token_above_200k_tokens")
                .and_then(Value::as_f64)
                .filter(|v| v.is_finite() && *v >= 0.0),
        };
        models.insert(raw_key.to_ascii_lowercase(), entry);
    }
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
    // Strip leading provider prefix (`anthropic/claude-...`, `openai/gpt-...`, `openrouter/anthropic/...`).
    let stripped = lower.rsplit('/').next().unwrap_or(&lower);
    if let Some(&entry) = models.get(stripped) {
        return Some(entry);
    }
    // Try canonical vendor prefixes when looking up bare model IDs.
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
    // Strip trailing `-YYYYMMDD` / `@YYYYMMDD` / `:thinking` / `-latest` suffixes.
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
