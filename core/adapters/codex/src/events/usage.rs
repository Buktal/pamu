//! Codex token usage, context window, compaction summary, and passive rate-limit window parsing.

use serde_json::Value;

use pamu_provider_api::{ContextUsage, QuotaWindowSlot, TurnUsageReport};

/// Non-overlapping five-bucket token snapshot extracted from Codex `thread/tokenUsage/updated`.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(crate) struct CodexTokenBreakdown {
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub cache_read_tokens: u64,
    pub cache_write_tokens: u64,
    pub reasoning_tokens: u64,
}

impl CodexTokenBreakdown {
    /// Returns whether every bucket is zero.
    pub(crate) fn is_zero(self) -> bool {
        self.input_tokens == 0
            && self.output_tokens == 0
            && self.cache_read_tokens == 0
            && self.cache_write_tokens == 0
            && self.reasoning_tokens == 0
    }

    /// Computes saturating per-bucket delta `self - previous`.
    pub(crate) fn saturating_sub(self, prev: Self) -> Self {
        Self {
            input_tokens: self.input_tokens.saturating_sub(prev.input_tokens),
            output_tokens: self.output_tokens.saturating_sub(prev.output_tokens),
            cache_read_tokens: self
                .cache_read_tokens
                .saturating_sub(prev.cache_read_tokens),
            cache_write_tokens: self
                .cache_write_tokens
                .saturating_sub(prev.cache_write_tokens),
            reasoning_tokens: self.reasoning_tokens.saturating_sub(prev.reasoning_tokens),
        }
    }

    /// Accumulates another delta into `self`.
    pub(crate) fn add_assign(&mut self, delta: Self) {
        self.input_tokens = self.input_tokens.saturating_add(delta.input_tokens);
        self.output_tokens = self.output_tokens.saturating_add(delta.output_tokens);
        self.cache_read_tokens = self
            .cache_read_tokens
            .saturating_add(delta.cache_read_tokens);
        self.cache_write_tokens = self
            .cache_write_tokens
            .saturating_add(delta.cache_write_tokens);
        self.reasoning_tokens = self.reasoning_tokens.saturating_add(delta.reasoning_tokens);
    }

    /// Converts this breakdown into a `TurnUsageReport` when non-zero.
    pub(crate) fn into_report(self, model_id: Option<String>) -> Option<TurnUsageReport> {
        (!self.is_zero()).then_some(TurnUsageReport {
            input_tokens: self.input_tokens,
            output_tokens: self.output_tokens,
            cache_read_tokens: self.cache_read_tokens,
            cache_write_tokens: self.cache_write_tokens,
            reasoning_tokens: self.reasoning_tokens,
            model_id,
            provider_reported_cost_usd: None,
            duration_ms: None,
        })
    }
}

/// Parses a Codex token snapshot object into strictly non-overlapping 5-bucket counts.
/// Codex `inputTokens` includes `cachedInputTokens` and `outputTokens` includes `reasoningOutputTokens`.
fn parse_codex_breakdown_object(obj: &Value) -> Option<CodexTokenBreakdown> {
    if !obj.is_object() {
        return None;
    }
    let raw_input = obj
        .get("inputTokens")
        .or_else(|| obj.get("input_tokens"))
        .and_then(Value::as_u64)
        .unwrap_or(0);
    let cache_read = obj
        .get("cachedInputTokens")
        .or_else(|| obj.get("cached_input_tokens"))
        .and_then(Value::as_u64)
        .unwrap_or(0);
    let cache_write = obj
        .get("cacheWriteInputTokens")
        .or_else(|| obj.get("cache_write_input_tokens"))
        .and_then(Value::as_u64)
        .unwrap_or(0);
    let raw_output = obj
        .get("outputTokens")
        .or_else(|| obj.get("output_tokens"))
        .and_then(Value::as_u64)
        .unwrap_or(0);
    let reasoning = obj
        .get("reasoningOutputTokens")
        .or_else(|| obj.get("reasoning_output_tokens"))
        .and_then(Value::as_u64)
        .unwrap_or(0);
    let breakdown = CodexTokenBreakdown {
        input_tokens: raw_input.saturating_sub(cache_read),
        output_tokens: raw_output.saturating_sub(reasoning),
        cache_read_tokens: cache_read,
        cache_write_tokens: cache_write,
        reasoning_tokens: reasoning,
    };
    (!breakdown.is_zero()).then_some(breakdown)
}

/// Extracts `(cumulative_total, last_delta)` non-overlapping token breakdowns from `thread/tokenUsage/updated`.
pub(crate) fn parse_codex_usage_snapshots(
    params: &Value,
) -> (Option<CodexTokenBreakdown>, Option<CodexTokenBreakdown>) {
    let Some(token_usage) = params.get("tokenUsage") else {
        return (None, None);
    };
    let total = token_usage
        .get("total")
        .and_then(parse_codex_breakdown_object);
    let last = token_usage
        .get("last")
        .and_then(parse_codex_breakdown_object);
    (total, last)
}

/// Parses a Codex `thread/tokenUsage/updated` notification into `ContextUsage`, filtering 0-token noise.
pub(crate) fn parse_codex_token_usage(params: &Value) -> Option<ContextUsage> {
    let token_usage = params.get("tokenUsage")?;
    // Only use `last` (single-request context size); never fall back to cumulative `total`.
    let snapshot = token_usage.get("last").filter(|value| value.is_object())?;
    let used_tokens = extract_positive_u64(snapshot.get("totalTokens")).or_else(|| {
        let input = extract_positive_u64(snapshot.get("inputTokens")).unwrap_or(0);
        let output = extract_positive_u64(snapshot.get("outputTokens")).unwrap_or(0);
        let sum = input.saturating_add(output);
        (sum > 0).then_some(sum)
    })?;
    let max_tokens = extract_positive_u64(token_usage.get("modelContextWindow"));
    Some(ContextUsage {
        used_tokens,
        max_tokens,
    })
}

/// Extracts an optional trimmed compaction summary from a Codex `contextCompaction` item payload.
pub(crate) fn extract_compaction_summary(item: &Value) -> Option<String> {
    item["summary"]
        .as_str()
        .or_else(|| item["text"].as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

/// Returns a positive integer JSON counter, rejecting missing or zero values.
fn extract_positive_u64(value: Option<&Value>) -> Option<u64> {
    value.and_then(Value::as_u64).filter(|&count| count > 0)
}

/// Formats a Codex rate-limit duration in minutes into a concise window label (e.g. `5h`, `7d`).
fn format_codex_window_label(window_duration_mins: Option<u64>, fallback: &str) -> String {
    match window_duration_mins {
        Some(mins) if mins >= 1440 && mins % 1440 == 0 => format!("{}d", mins / 1440),
        Some(mins) if mins >= 60 && mins % 60 == 0 => format!("{}h", mins / 60),
        Some(mins) if mins > 0 => format!("{mins}m"),
        _ => fallback.to_string(),
    }
}

/// Extracts one `QuotaWindowSlot` from a Codex rate-limit window object (`primary`/`secondary`).
fn parse_codex_window_slot(
    id: &str,
    default_label: &str,
    entry: &Value,
) -> Option<QuotaWindowSlot> {
    let obj = entry.as_object()?;
    let used_percent = obj
        .get("usedPercent")
        .or_else(|| obj.get("used_percent"))
        .and_then(Value::as_f64)
        .filter(|v| v.is_finite())
        .map(|v| v.clamp(0.0, 100.0));
    let reset_at_ms = pamu_adapter_support::sessions::parse_quota_reset_ms(
        obj.get("resetsAt")
            .or_else(|| obj.get("resets_at"))
            .or_else(|| obj.get("resetAt")),
    );
    if used_percent.is_none() && reset_at_ms.is_none() {
        return None;
    }
    let duration_mins = obj
        .get("windowDurationMins")
        .or_else(|| obj.get("window_duration_mins"))
        .and_then(Value::as_u64);
    let label = obj
        .get("label")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
        .unwrap_or_else(|| format_codex_window_label(duration_mins, default_label));
    Some(QuotaWindowSlot {
        window_id: id.to_string(),
        label,
        used_percent,
        reset_at_ms,
    })
}

/// Returns whether a Codex rate-limit snapshot belongs to the main `codex` quota bucket
/// rather than a model-specific or feature-specific sub-limit.
fn is_main_codex_rate_limit(container: &Value) -> bool {
    let raw_id = container
        .get("limitId")
        .or_else(|| container.get("limit_id"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|id| !id.is_empty());
    raw_id.is_none_or(|id| id.eq_ignore_ascii_case("codex"))
}

/// Resolves the main Codex rate-limit snapshot object from `account/rateLimits/updated` or
/// `account/rateLimits/read`, strictly ignoring non-main sub-limit buckets.
fn select_main_codex_rate_limit_container(params: &Value) -> Option<&Value> {
    let top_level = params
        .get("rateLimits")
        .or_else(|| params.get("rate_limits"));
    if let Some(container) = top_level.filter(|v| v.is_object())
        && is_main_codex_rate_limit(container)
    {
        return Some(container);
    }
    let by_limit_id = params
        .get("rateLimitsByLimitId")
        .or_else(|| params.get("rate_limits_by_limit_id"))
        .and_then(Value::as_object);
    if let Some(map) = by_limit_id {
        return map
            .iter()
            .find(|(key, _)| key.trim().eq_ignore_ascii_case("codex"))
            .map(|(_, val)| val)
            .filter(|val| val.is_object() && is_main_codex_rate_limit(val));
    }
    if top_level.is_none() && params.is_object() && is_main_codex_rate_limit(params) {
        return Some(params);
    }
    None
}

/// Parses a Codex `account/rateLimits/updated` notification or `account/rateLimits/read` response
/// into main `QuotaWindowSlot` entries, ignoring non-main sub-limits.
pub(crate) fn parse_codex_rate_limits(params: &Value) -> Vec<QuotaWindowSlot> {
    let Some(container) = select_main_codex_rate_limit_container(params) else {
        return Vec::new();
    };
    let mut windows = Vec::new();
    if let Some(primary) = container
        .get("primary")
        .and_then(|v| parse_codex_window_slot("primary", "5h", v))
    {
        windows.push(primary);
    }
    if let Some(secondary) = container
        .get("secondary")
        .and_then(|v| parse_codex_window_slot("secondary", "7d", v))
    {
        windows.push(secondary);
    }
    windows
}
