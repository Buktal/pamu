//! Antigravity explicit model catalog refresh delegating ephemeral ACP probing to
//! `pamu_adapter_acp::flavor::probe_acp_catalog`, persisting observed runtime modes and
//! disk catalog cache (without `custom_models`), and merging `custom_models` for callers.

use std::{path::PathBuf, time::Duration};

use pamu_adapter_acp::flavor::{AcpCatalogProbeOptions, AcpFlavor, probe_acp_catalog};
use pamu_adapter_support::models::merge_custom_models;
use pamu_provider_api::{ProviderCatalog, ProviderConfig, ProviderError, ResolvedProviderLaunch};

use crate::profile::{
    configured_auth_method, resolve_profile_dir, save_model_catalog_cache, save_runtime_modes,
};

/// Returns the bounded total time spent refreshing Antigravity models (default 90 s).
fn antigravity_catalog_timeout() -> Duration {
    pamu_platform::process::bounded_timeout_from_env(
        "PAMU_ANTIGRAVITY_CATALOG_TIMEOUT_SECS",
        Duration::from_secs(90),
        Duration::from_secs(pamu_platform::process::MAX_PROBE_TIMEOUT_SECS),
    )
}

/// Runs an explicit Antigravity model catalog probe via the shared ACP catalog probe facade,
/// persists observed runtime modes and raw catalog cache in the instance profile directory,
/// and returns the catalog merged with user-configured `custom_models`.
pub(crate) async fn probe_antigravity_catalog(
    flavor: &dyn AcpFlavor,
    workspace: PathBuf,
    launch: ResolvedProviderLaunch,
) -> Result<ProviderCatalog, ProviderError> {
    let auth_method = configured_auth_method(&launch.spec);
    let profile_dir = resolve_profile_dir(&launch);
    let custom_models = launch
        .spec
        .provider_config
        .as_ref()
        .map_or(&[][..], ProviderConfig::custom_models)
        .to_vec();

    let mut probed = probe_acp_catalog(
        flavor,
        &workspace,
        &launch,
        AcpCatalogProbeOptions {
            total_timeout: antigravity_catalog_timeout(),
            probe_per_model_efforts: true,
            error_label: "Antigravity",
        },
    )
    .await?;

    let observed_modes = probed.observed_modes;
    let catalog_snapshot = probed.catalog.clone();
    let _ = tokio::task::spawn_blocking(move || {
        if !observed_modes.is_empty() {
            let _ = save_runtime_modes(&profile_dir, auth_method, &observed_modes);
        }
        let _ = save_model_catalog_cache(&profile_dir, auth_method, &catalog_snapshot);
    })
    .await;
    merge_custom_models(&mut probed.catalog.models, &custom_models);
    Ok(probed.catalog)
}
