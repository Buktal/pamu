//! Antigravity explicit model catalog refresh with per-model `thought_level` probing,
//! persisted `runtime-modes.json` capture, custom model merging, and profile disk caching.

use std::{path::PathBuf, time::Duration};

use agent_client_protocol::{
    Client,
    v1::{
        self,
        schema::{
            SessionConfigOptionValue, SessionNotification, SessionUpdate,
            SetSessionConfigOptionRequest,
        },
    },
};
use pamu_adapter_support::{process, stdio::StderrCapture};
use pamu_provider_api::{
    ModelInfo, ProviderCatalog, ProviderDriverConfig, ProviderSettings, SlashCommandInfo,
};
use tokio::time::timeout;

use pamu_adapter_acp::{
    HANDSHAKE,
    catalog::{AcpConfigCatalog, extract_catalog_from_config_options, extract_slash_commands},
    flavor::{AcpFlavor, build_initialize_request, build_spawn_command},
    transport,
};

use crate::profile::{
    configured_auth_method, merge_custom_models, resolve_profile_dir, save_model_catalog_cache,
    save_runtime_modes,
};

/// Upper bound on total time spent refreshing Antigravity models across per-model thought probes.
const ANTIGRAVITY_CATALOG_TIMEOUT: Duration = Duration::from_secs(30);

/// Per-model `session/set_config_option` RPC timeout while discovering model-specific thought levels.
const PER_MODEL_PROBE_TIMEOUT: Duration = Duration::from_secs(5);

/// Maximum number of models switched individually to bound probe duration.
const MAX_PROBED_MODELS: usize = 32;

/// Quiet window after `session/new` to collect immediate `available_commands_update` pushes.
const SETTLE_WINDOW: Duration = Duration::from_millis(250);

/// Collects immediate `available_commands_update` and `config_option_update` pushes within the settle window.
async fn collect_settle_updates(
    active: &mut v1::ActiveSession<'_, agent_client_protocol::Agent>,
    supports_vision: bool,
    parsed: &mut AcpConfigCatalog,
) -> Vec<SlashCommandInfo> {
    let mut slash_commands = Vec::new();
    let deadline = tokio::time::Instant::now() + SETTLE_WINDOW;
    loop {
        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        if remaining.is_zero() {
            break;
        }
        let Ok(Ok(message)) = timeout(remaining, active.read_update()).await else {
            break;
        };
        if let v1::SessionMessage::Message(dispatch) = message {
            let _ = agent_client_protocol::util::MatchDispatch::new(dispatch.into_raw())
                .if_notification(async |notification: SessionNotification| {
                    match notification.update {
                        SessionUpdate::AvailableCommandsUpdate(upd) => {
                            slash_commands = extract_slash_commands(&upd);
                        }
                        SessionUpdate::ConfigOptionUpdate(upd) => {
                            let updated = extract_catalog_from_config_options(
                                Some(&upd.config_options),
                                supports_vision,
                            );
                            if !updated.models.is_empty() {
                                *parsed = updated;
                            }
                        }
                        _ => {}
                    }
                    Ok(())
                })
                .await
                .otherwise_ignore();
        }
    }
    slash_commands
}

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

/// Runs an explicit Antigravity model catalog probe by opening one disposable isolated ACP session,
/// switching through each advertised model to capture its individual `thought_level` options,
/// persisting observed runtime modes and catalog cache inside the instance profile directory.
pub(crate) async fn probe_antigravity_catalog(
    flavor: &dyn AcpFlavor,
    workspace: PathBuf,
    settings: ProviderSettings,
) -> Result<ProviderCatalog, String> {
    let resolved = flavor.resolve_command(&settings)?;
    let _temp_guard = resolved.temp_guard.clone();
    let command = build_spawn_command(&resolved, Some(&workspace))?;
    let (mut child, stdin, stdout, stderr) = process::spawn_piped(command)?;
    let peer = transport::bridge(stdin, stdout);

    let auth_method = configured_auth_method(&settings);
    let profile_dir = resolve_profile_dir(&settings);
    let custom_models: Vec<String> = match &settings.driver_config {
        Some(ProviderDriverConfig::Antigravity(cfg)) => cfg.custom_models.clone(),
        _ => Vec::new(),
    };

    let probe = timeout(ANTIGRAVITY_CATALOG_TIMEOUT, async {
        Client
            .v1()
            .name("Pamu")
            .connect_with(peer, async |cx| {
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
                let slash_commands =
                    collect_settle_updates(&mut active, supports_vision, &mut parsed).await;

                // Switch through each advertised model to probe its individual `thought_level` options.
                let mut refined_models: Vec<ModelInfo> = Vec::with_capacity(parsed.models.len());
                let initial_model_id = parsed.current_model_id.clone();
                if let Some(model_config_id) = parsed.model_config_id.clone() {
                    for (idx, mut model) in parsed.models.into_iter().enumerate() {
                        if idx < MAX_PROBED_MODELS
                            && initial_model_id.as_deref() != Some(model.id.as_str())
                        {
                            let req = SetSessionConfigOptionRequest::new(
                                active.session_id().clone(),
                                model_config_id.clone(),
                                SessionConfigOptionValue::value_id(model.id.clone()),
                            );
                            if let Ok(Ok(resp)) =
                                timeout(PER_MODEL_PROBE_TIMEOUT, cx.send_request(req).block_task())
                                    .await
                            {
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
                } else {
                    refined_models = parsed.models;
                }

                let discovered_catalog = ProviderCatalog {
                    models: refined_models.clone(),
                    slash_commands: slash_commands.clone(),
                };
                let _ = save_model_catalog_cache(&profile_dir, auth_method, &discovered_catalog);
                merge_custom_models(&mut refined_models, &custom_models);
                let catalog = ProviderCatalog {
                    models: refined_models,
                    slash_commands,
                };
                Ok::<ProviderCatalog, agent_client_protocol::Error>(catalog)
            })
            .await
    })
    .await;

    if timeout(Duration::from_secs(2), child.wait()).await.is_err() {
        let _ = child.kill_tree().await;
    }

    format_catalog_probe_outcome(probe, &stderr, &settings.runtime.secret_values).await
}

/// Converts a bounded Antigravity ACP catalog probe outcome into a user-facing error with stderr tail.
async fn format_catalog_probe_outcome(
    probe: Result<
        Result<ProviderCatalog, agent_client_protocol::Error>,
        tokio::time::error::Elapsed,
    >,
    stderr: &StderrCapture,
    secrets: &[String],
) -> Result<ProviderCatalog, String> {
    match probe {
        Ok(Ok(catalog)) => Ok(catalog),
        Ok(Err(error)) => Err(stderr
            .format_error(format!("Antigravity 模型目录查询失败：{error}"), secrets)
            .await),
        Err(_) => Err(stderr
            .format_error("Antigravity 模型目录查询超时", secrets)
            .await),
    }
}
