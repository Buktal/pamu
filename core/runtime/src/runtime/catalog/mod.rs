//! Bounded in-memory provider model and slash-command catalog cache and runtime operations.

pub(super) mod cache;
mod ops;

pub use cache::{CatalogCachePolicy, MAX_CATALOG_PROVIDER_BUCKETS};
pub(super) use cache::{
    ProviderCatalogCache, build_catalog_cache_key, effective_config_fingerprint,
};
