//! Usage telemetry domain contracts, retention policy, dynamic remote LiteLLM pricing catalog,
//! incremental external CLI log scanner, and runtime status DTOs (ADR 0016).

mod parsers;
mod pricing;
mod scanner;
mod types;

pub use pricing::{
    MODEL_PRICING_CACHE_FILENAME, ModelPricingEntry, PricingCatalogService,
    parse_litellm_pricing_json,
};
pub use scanner::ExternalScanRoots;
pub(crate) use scanner::{fail_closed_scan_status, scan_external_roots};
pub use types::{
    ExternalScanStatus, NoopPricingResolver, PricingResolver, PricingSyncStatus,
    ProviderRuntimeStatusItem, QuotaWindowSlot, ResolvedRecordCost, RuntimeInstanceFailureSummary,
    RuntimeStatusSnapshot, ThreadUsageSummary, UsageCostSummary, UsageDailyPoint,
    UsageDashboardQuery, UsageDashboardSnapshot, UsageDateRange, UsageHeatmapDay,
    UsageModelBreakdown, UsageOriginFilter, UsagePolicy, UsageProviderBreakdown, UsageResetResult,
    UsageSummary, UsageThreadBreakdown, UsageTokenBuckets,
};
