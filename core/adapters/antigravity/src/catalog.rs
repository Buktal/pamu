//! Antigravity explicit model catalog refresh combining ephemeral ACP probing
//! (`pamu_adapter_acp::flavor::probe_acp_catalog`) with remote Gemini `/v1beta/models`
//! discovery in `GeminiApiKey` mode, persisting observed runtime modes and disk catalog cache
//! (without `custom_models`), and merging `custom_models` for callers.

use std::{
    collections::{HashMap, HashSet},
    path::PathBuf,
    time::Duration,
};

use pamu_adapter_acp::flavor::{AcpCatalogProbeOptions, AcpFlavor, probe_acp_catalog};
use pamu_adapter_support::{
    auth::{probe_gemini_api_models, resolve_gemini_api_endpoint},
    models::merge_custom_models,
};
use pamu_provider_api::{
    AntigravityAuthMethod, ModelInfo, ProviderCatalog, ProviderConfig, ProviderError,
    ResolvedProviderLaunch,
};

use crate::profile::{
    configured_auth_method, resolve_profile_dir, save_model_catalog_cache, save_runtime_modes,
};

/// Upper bound on combined ACP + remote Gemini catalog entries persisted for one instance.
const MAX_MERGED_CATALOG_MODELS: usize = 2_000;

/// Returns the bounded total time spent refreshing Antigravity models (default 90 s).
fn antigravity_catalog_timeout() -> Duration {
    pamu_platform::process::bounded_timeout_from_env(
        "PAMU_ANTIGRAVITY_CATALOG_TIMEOUT_SECS",
        Duration::from_secs(90),
        Duration::from_secs(pamu_platform::process::MAX_PROBE_TIMEOUT_SECS),
    )
}

/// Merges ACP-probed models with remote Gemini `/v1beta/models` results deterministically:
/// ACP entries keep priority and probed `thought_level` efforts while gaining missing remote
/// `context_window`/`description`/`supports_tools` metadata; unique remote models are appended.
pub(crate) fn merge_acp_and_gemini_models(
    acp_models: Vec<ModelInfo>,
    remote_models: Vec<ModelInfo>,
) -> Vec<ModelInfo> {
    let mut remote_by_key: HashMap<String, ModelInfo> = HashMap::with_capacity(remote_models.len());
    let mut remote_order = Vec::with_capacity(remote_models.len());
    for model in remote_models {
        let key = model.id.to_ascii_lowercase();
        if let std::collections::hash_map::Entry::Vacant(slot) = remote_by_key.entry(key) {
            remote_order.push(slot.key().clone());
            slot.insert(model);
        }
    }

    let mut merged =
        Vec::with_capacity((acp_models.len() + remote_order.len()).min(MAX_MERGED_CATALOG_MODELS));
    let mut seen = HashSet::new();

    for mut acp in acp_models {
        if merged.len() >= MAX_MERGED_CATALOG_MODELS {
            break;
        }
        let key = acp.id.to_ascii_lowercase();
        if !seen.insert(key.clone()) {
            continue;
        }
        if let Some(remote) = remote_by_key.get(&key) {
            if acp.context_window.is_none() {
                acp.context_window = remote.context_window;
            }
            if acp.description.is_none() {
                acp.description = remote.description.clone();
            }
            if acp.supports_tools.is_none() {
                acp.supports_tools = remote.supports_tools;
            }
            acp.supports_vision |= remote.supports_vision;
            if acp.display_name.eq_ignore_ascii_case(&acp.id)
                && !remote.display_name.eq_ignore_ascii_case(&remote.id)
            {
                acp.display_name = remote.display_name.clone();
            }
        }
        merged.push(acp);
    }

    for key in remote_order {
        if merged.len() >= MAX_MERGED_CATALOG_MODELS {
            break;
        }
        if seen.insert(key.clone())
            && let Some(remote) = remote_by_key.remove(&key)
        {
            merged.push(remote);
        }
    }

    merged
}

/// Runs an explicit Antigravity model catalog probe via ACP (plus remote `/v1beta/models` in
/// `GeminiApiKey` mode), persists observed runtime modes and raw catalog cache in the instance
/// profile directory, and returns the catalog merged with user-configured `custom_models`.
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

    let gemini_endpoint = if auth_method == AntigravityAuthMethod::GeminiApiKey {
        match resolve_gemini_api_endpoint(
            launch.runtime.api_key.as_deref(),
            &launch.runtime.environment,
        ) {
            Some(Ok(ep)) => Some(ep),
            Some(Err(err)) => return Err(err.into_provider_error()),
            None => None,
        }
    } else {
        None
    };

    let acp_future = probe_acp_catalog(
        flavor,
        &workspace,
        &launch,
        AcpCatalogProbeOptions {
            total_timeout: antigravity_catalog_timeout(),
            probe_per_model_efforts: true,
            error_label: "Antigravity",
        },
    );

    let (mut catalog, observed_modes) = match gemini_endpoint {
        Some(endpoint) => {
            let remote_future = probe_gemini_api_models(&endpoint, &launch.runtime.secret_values);
            let (acp_result, remote_result) = tokio::join!(acp_future, remote_future);
            match (acp_result, remote_result) {
                (Ok(mut probed), Ok(remote_models)) => {
                    probed.catalog.models =
                        merge_acp_and_gemini_models(probed.catalog.models, remote_models);
                    (probed.catalog, probed.observed_modes)
                }
                (Ok(probed), Err(error)) => {
                    log::debug!(
                        "antigravity remote Gemini /v1beta/models fetch failed, keeping ACP catalog: {error}"
                    );
                    (probed.catalog, probed.observed_modes)
                }
                (Err(_acp_error), Ok(remote_models)) if !remote_models.is_empty() => (
                    ProviderCatalog {
                        models: remote_models,
                        slash_commands: Vec::new(),
                    },
                    Vec::new(),
                ),
                (Err(acp_error), _) => return Err(acp_error),
            }
        }
        None => {
            let probed = acp_future.await?;
            (probed.catalog, probed.observed_modes)
        }
    };

    let catalog_snapshot = catalog.clone();
    let _ = tokio::task::spawn_blocking(move || {
        if !observed_modes.is_empty() {
            let _ = save_runtime_modes(&profile_dir, auth_method, &observed_modes);
        }
        let _ = save_model_catalog_cache(&profile_dir, auth_method, &catalog_snapshot);
    })
    .await;
    merge_custom_models(&mut catalog.models, &custom_models);
    Ok(catalog)
}
