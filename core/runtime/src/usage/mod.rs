//! Usage telemetry domain contracts, retention policy, dynamic remote pricing catalog,
//! nanodollar cost resolution, and runtime status DTOs (ADR 0016).

mod coordinator;
mod models_dev_parser;
mod pricing;
pub(crate) mod quota_cache;
mod types;

#[cfg(test)]
mod tests;

pub(crate) use coordinator::UsageCoordinator;
pub use models_dev_parser::parse_models_dev_pricing_json;
pub use pricing::{MODEL_PRICING_CACHE_FILENAME, ModelPricingEntry, PricingCatalogService};
pub use types::{
    NANODOLLARS_PER_USD, NoopPricingResolver, PricingResolver, PricingSyncStatus,
    ProviderRuntimeStatusItem, QuotaWindowSlot, ResolvedRecordCost, RuntimeInstanceFailureSummary,
    RuntimeQuotaUpdatedEvent, RuntimeStatusSnapshot, ThreadUsageSummary, UsageCostSummary,
    UsageDailyModelTokens, UsageDailyPoint, UsageDashboardQuery, UsageDashboardSnapshot,
    UsageDateRange, UsageHeatmapDay, UsageModelBreakdown, UsagePolicy, UsageProviderBreakdown,
    UsageResetResult, UsageSummary, UsageThreadBreakdown, UsageTokenBuckets, usd_to_nanodollars,
};
