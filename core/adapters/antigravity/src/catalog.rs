//! Antigravity explicit model catalog refresh with per-model `thought_level` probing,
//! persisted `runtime-modes.json` capture, custom model merging, and profile disk caching.

use std::{path::PathBuf, time::Duration};

use agent_client_protocol::v1::{
    self,
    schema::{SessionConfigOptionValue, SetSessionConfigOptionRequest},
};
use pamu_adapter_acp::{
    HANDSHAKE,
    catalog::{AcpConfigCatalog, collect_settle_updates, extract_catalog_from_config_options},
    ephemeral::{AcpEphemeralClient, AcpEphemeralError},
    flavor::{AcpFlavor, build_initialize_request},
};
use pamu_adapter_support::models::merge_custom_models;
use pamu_provider_api::{
    ModelInfo, ProviderCatalog, ProviderConfig, ProviderError, ResolvedProviderLaunch,
};
use tokio::time::{Instant, timeout};

use crate::profile::{
    configured_auth_method, resolve_profile_dir, save_model_catalog_cache, save_runtime_modes,
};

/// Upper bound on total time spent refreshing Antigravity models across per-model thought probes.
const ANTIGRAVITY_CATALOG_TIMEOUT: Duration = Duration::from_secs(30);

/// Per-model `session/set_config_option` RPC timeout while discovering model-specific thought levels.
const PER_MODEL_PROBE_TIMEOUT: Duration = Duration::from_secs(5);

/// Maximum number of models switched individually to bound probe duration.
const MAX_PROBED_MODELS: usize = 32;

/// Quiet window after `session/new` to collect immediate `available_commands_update` pushes.
const SETTLE_WINDOW: Duration = Duration::from_millis(250);

/// Persists advertised ACP runtime modes into the profile directory when present.
fn persist_setup_modes(
    profile_dir: &std::path::Path,
    auth_method: pamu_provider_api::AntigravityAuthMethod,
    modes: Option<&agent_client_protocol::v1::schema::SessionModeState>,
) {
    let Some(modes) = modes else {
        return;
    };
    let mode_ids: Vec<String> = modes
        .available_modes
        .iter()
        .map(|m| m.id.to_string())
        .collect();
    let _ = save_runtime_modes(profile_dir, auth_method, &mode_ids);
}

/// Reserve kept inside `ANTIGRAVITY_CATALOG_TIMEOUT` so partial effort probes return before hard cutoff.
const EFFORT_PROBE_DEADLINE_RESERVE: Duration = Duration::from_secs(3);

/// Switches through each advertised model (up to `MAX_PROBED_MODELS`) within `deadline` to capture
/// model-specific `thought_level` options, returning partial results rather than discarding the catalog.
async fn probe_per_model_efforts(
    cx: &v1::ConnectionTo<agent_client_protocol::Agent>,
    session_id: agent_client_protocol::v1::schema::SessionId,
    parsed: AcpConfigCatalog,
    supports_vision: bool,
    deadline: Instant,
) -> Vec<ModelInfo> {
    let Some(model_config_id) = parsed.model_config_id else {
        return parsed.models;
    };
    let initial_model_id = parsed.current_model_id;
    let mut refined_models = Vec::with_capacity(parsed.models.len());
    for (idx, mut model) in parsed.models.into_iter().enumerate() {
        let remaining = deadline.saturating_duration_since(Instant::now());
        if idx < MAX_PROBED_MODELS
            && !remaining.is_zero()
            && initial_model_id.as_deref() != Some(model.id.as_str())
        {
            let req = SetSessionConfigOptionRequest::new(
                session_id.clone(),
                model_config_id.clone(),
                SessionConfigOptionValue::value_id(model.id.clone()),
            );
            let step_budget = PER_MODEL_PROBE_TIMEOUT.min(remaining);
            if let Ok(Ok(resp)) = timeout(step_budget, cx.send_request(req).block_task()).await {
                let switched = extract_catalog_from_config_options(
                    Some(&resp.config_options),
                    supports_vision,
                );
                if let Some(found) = switched
                    .models
                    .into_iter()
                    .find(|candidate| candidate.id == model.id)
                {
                    model.effort_levels = found.effort_levels;
                    model.default_effort = found.default_effort;
                }
            }
        }
        refined_models.push(model);
    }
    refined_models
}

/// Runs an explicit Antigravity model catalog probe by opening one disposable isolated ACP session,
/// switching through each advertised model to capture its individual `thought_level` options,
/// persisting observed runtime modes and catalog cache inside the instance profile directory.
pub(crate) async fn probe_antigravity_catalog(
    flavor: &dyn AcpFlavor,
    workspace: PathBuf,
    launch: ResolvedProviderLaunch,
) -> Result<ProviderCatalog, ProviderError> {
    let resolved = flavor.resolve_command(&launch)?;
    let auth_method = configured_auth_method(&launch.spec);
    let profile_dir = resolve_profile_dir(&launch);
    let custom_models: Vec<String> = match &launch.spec.provider_config {
        Some(ProviderConfig::Antigravity(cfg)) => cfg.custom_models.clone(),
        _ => Vec::new(),
    };

    let effort_deadline =
        Instant::now() + ANTIGRAVITY_CATALOG_TIMEOUT.saturating_sub(EFFORT_PROBE_DEADLINE_RESERVE);
    let client = AcpEphemeralClient::new(
        &resolved,
        Some(&workspace),
        ANTIGRAVITY_CATALOG_TIMEOUT,
        &launch.runtime.secret_values,
    );

    client
        .run(
            "Antigravity 模型目录查询失败",
            "Antigravity 模型目录查询超时",
            async |cx| {
                let initialize = timeout(HANDSHAKE, async {
                    cx.send_request(build_initialize_request())
                        .block_task()
                        .await
                })
                .await
                .map_err(|_| agent_client_protocol::Error::internal_error())??;
                let supports_vision = initialize.agent_capabilities.prompt_capabilities.image;

                let setup = timeout(HANDSHAKE, async {
                    cx.build_session(&workspace)
                        .block_task()
                        .start_session()
                        .await
                })
                .await
                .map_err(|_| agent_client_protocol::Error::internal_error())??;

                persist_setup_modes(&profile_dir, auth_method, setup.response.modes.as_ref());

                let mut parsed = extract_catalog_from_config_options(
                    setup.response.config_options.as_deref(),
                    supports_vision,
                );
                let mut active = setup.session;
                let slash_commands = collect_settle_updates(
                    &mut active,
                    supports_vision,
                    &mut parsed,
                    SETTLE_WINDOW,
                )
                .await;

                let mut refined_models = probe_per_model_efforts(
                    &cx,
                    active.session_id().clone(),
                    parsed,
                    supports_vision,
                    effort_deadline,
                )
                .await;

                let discovered_catalog = ProviderCatalog {
                    models: refined_models.clone(),
                    slash_commands: slash_commands.clone(),
                };
                let _ = save_model_catalog_cache(&profile_dir, auth_method, &discovered_catalog);
                merge_custom_models(&mut refined_models, &custom_models);
                Ok(ProviderCatalog {
                    models: refined_models,
                    slash_commands,
                })
            },
        )
        .await
        .map_err(|err| match err {
            AcpEphemeralError::Spawn(msg) | AcpEphemeralError::TimedOut(msg) => {
                ProviderError::ConnectionFailed(msg)
            }
            AcpEphemeralError::Protocol(msg) => ProviderError::Protocol(msg),
        })
}
