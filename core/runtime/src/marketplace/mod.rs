//! Host-independent official ACP Registry validation, built-in 5 deduplication,
//! and atomic offline disk cache service backing Pamu's Agent Marketplace.

mod cache;
mod dedup;
mod validate;

pub use cache::{
    ACP_REGISTRY_CACHE_FILENAME, AcpRegistryCache, CachedAcpRegistry, LoadedAcpRegistry,
    current_epoch_ms,
};
pub use dedup::{builtin_provider_for_registry_id, is_builtin_deduped_registry_id};
pub use validate::{
    RegistryValidationError, ValidatedRegistryIndex, current_registry_platform_targets,
    is_valid_registry_agent_id, is_valid_registry_version, parse_and_validate_registry,
    parse_and_validate_registry_for_targets, parse_npm_package_spec, parse_pypi_package_spec,
    registry_executable_candidates, validate_https_url, validate_registry_icon_url,
};
