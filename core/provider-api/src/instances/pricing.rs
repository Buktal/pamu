//! Secret-free per-instance pricing override policy, fixed-point multiplier validation,
//! and local loopback endpoint classification shared across `pamu-provider-api`, `pamu-agent-runtime`,
//! and host instance resolvers (ADR 0016).

use url::Url;

use super::{CustomModelConfig, CustomModelPricing, ProviderInstanceConfig};
use crate::{
    DEFAULT_COST_MULTIPLIER_BPS, MAX_COST_MULTIPLIER_BPS,
    MAX_CUSTOM_MODEL_RATE_NANODOLLARS_PER_MILLION, MIN_COST_MULTIPLIER_BPS,
    strip_model_version_suffix,
};

/// Returns whether `bps` falls within the inclusive `0.01x..=100.0x` basis-points range (`100..=1_000_000`).
pub const fn is_valid_cost_multiplier_bps(bps: u32) -> bool {
    bps >= MIN_COST_MULTIPLIER_BPS && bps <= MAX_COST_MULTIPLIER_BPS
}

/// Validates a custom model's orthogonal pricing configuration against non-negative rate bounds.
pub(super) fn validate_custom_model_pricing(
    pricing: &CustomModelPricing,
) -> Result<(), &'static str> {
    let CustomModelPricing::Custom {
        input_nanodollars_per_million,
        output_nanodollars_per_million,
        cache_read_nanodollars_per_million,
        cache_write_nanodollars_per_million,
    } = pricing
    else {
        return Ok(());
    };
    let in_bounds = |rate: i64| (0..=MAX_CUSTOM_MODEL_RATE_NANODOLLARS_PER_MILLION).contains(&rate);
    if !in_bounds(*input_nanodollars_per_million)
        || !in_bounds(*output_nanodollars_per_million)
        || cache_read_nanodollars_per_million.is_some_and(|rate| !in_bounds(rate))
        || cache_write_nanodollars_per_million.is_some_and(|rate| !in_bounds(rate))
    {
        return Err("Custom model pricing rate must be between 0 and 1000000 USD per 1M tokens");
    }
    Ok(())
}

/// Returns whether `raw` parses as an endpoint targeting a true loopback host (`localhost`,
/// `127.0.0.0/8`, or `::1`), rejecting spoofed hostnames such as `127.example.com`.
pub fn is_loopback_endpoint_url(raw: &str) -> bool {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return false;
    }
    let parsed = if trimmed.contains("://") {
        Url::parse(trimmed)
    } else {
        Url::parse(&format!("http://{trimmed}"))
    };
    let Ok(url) = parsed else {
        return false;
    };
    let Some(host) = url.host_str() else {
        return false;
    };
    if host.eq_ignore_ascii_case("localhost") {
        return true;
    }
    let unbracketed = host
        .strip_prefix('[')
        .and_then(|value| value.strip_suffix(']'))
        .unwrap_or(host);
    unbracketed
        .parse::<std::net::IpAddr>()
        .is_ok_and(|ip| ip.is_loopback())
}

/// Returns whether an environment variable name holds a provider API base URL or local server host.
fn is_endpoint_url_env_name(name: &str) -> bool {
    let upper = name.trim().to_ascii_uppercase();
    upper.ends_with("_BASE_URL") || upper == "BASE_URL" || upper == "OLLAMA_HOST"
}

/// Secret-free per-instance pricing override and local-endpoint policy snapshot used by
/// usage cost resolution and pricing catalog auto-refresh suppression without reading OS secrets.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct InstancePricingPolicy {
    pub cost_multiplier_bps: Option<u32>,
    pub custom_models: Vec<CustomModelConfig>,
    pub is_loopback_endpoint: bool,
}

impl InstancePricingPolicy {
    /// Projects one persisted `ProviderInstanceConfig` into its secret-free pricing policy snapshot.
    pub fn from_instance_config(instance: &ProviderInstanceConfig) -> Self {
        Self {
            cost_multiplier_bps: instance.cost_multiplier_bps,
            custom_models: instance.config.custom_models().to_vec(),
            is_loopback_endpoint: instance.points_to_loopback_endpoint(),
        }
    }

    /// Returns the effective fixed-point billing multiplier in basis points (`10_000` = `1.0x`).
    pub const fn effective_multiplier_bps(&self) -> u32 {
        match self.cost_multiplier_bps {
            Some(bps) if is_valid_cost_multiplier_bps(bps) => bps,
            _ => DEFAULT_COST_MULTIPLIER_BPS,
        }
    }

    /// Resolves the configured orthogonal pricing override for `raw_model_id` on this instance.
    /// Precedence: exact case-insensitive ID > vendor-prefix-stripped ID > version-suffix-stripped ID.
    pub fn resolve_model_pricing(&self, raw_model_id: &str) -> CustomModelPricing {
        let trimmed = raw_model_id.trim();
        if trimmed.is_empty() || self.custom_models.is_empty() {
            return CustomModelPricing::Catalog;
        }
        if let Some(exact) = self
            .custom_models
            .iter()
            .find(|model| model.id.trim().eq_ignore_ascii_case(trimmed))
        {
            return exact.pricing;
        }
        let lower = trimmed.to_ascii_lowercase();
        let stripped = lower.rsplit('/').next().unwrap_or(&lower);
        if let Some(matched) = self.custom_models.iter().find(|model| {
            let model_lower = model.id.trim().to_ascii_lowercase();
            let model_stripped = model_lower.rsplit('/').next().unwrap_or(&model_lower);
            model_lower == stripped || model_stripped == stripped
        }) {
            return matched.pricing;
        }
        if let Some(base) = strip_model_version_suffix(stripped)
            && let Some(matched) = self.custom_models.iter().find(|model| {
                let model_lower = model.id.trim().to_ascii_lowercase();
                let model_stripped = model_lower.rsplit('/').next().unwrap_or(&model_lower);
                model_lower == base || model_stripped == base
            })
        {
            return matched.pricing;
        }
        CustomModelPricing::Catalog
    }
}

impl ProviderInstanceConfig {
    /// Returns the effective fixed-point billing multiplier in basis points (`10_000` = `1.0x`).
    pub const fn effective_cost_multiplier_bps(&self) -> u32 {
        match self.cost_multiplier_bps {
            Some(bps) if is_valid_cost_multiplier_bps(bps) => bps,
            _ => DEFAULT_COST_MULTIPLIER_BPS,
        }
    }

    /// Returns whether this instance explicitly targets a local loopback API or server URL
    /// (`127.0.0.1`, `localhost`, or `::1`), used to suppress futile remote pricing catalog retries.
    pub fn points_to_loopback_endpoint(&self) -> bool {
        if self
            .config
            .server_url()
            .is_some_and(is_loopback_endpoint_url)
        {
            return true;
        }
        self.environment.iter().any(|entry| {
            !entry.sensitive
                && is_endpoint_url_env_name(&entry.name)
                && entry.value.as_deref().is_some_and(is_loopback_endpoint_url)
        })
    }
}
