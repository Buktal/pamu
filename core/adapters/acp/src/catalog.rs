//! ACP v1 model, thought-level, and slash-command catalog discovery and config parsing.
//! Reads models and thought levels from ACP v1 `SessionConfigOption` lists, translates
//! `AvailableCommandsUpdate` notifications, and provides bounded on-demand catalog probing.

use std::{
    path::{Path, PathBuf},
    time::Duration,
};

use agent_client_protocol::v1::{
    self,
    schema::{
        AuthMethodId, AuthenticateRequest, AvailableCommandInput, AvailableCommandsUpdate,
        SessionConfigId, SessionConfigKind, SessionConfigOption, SessionConfigOptionCategory,
        SessionConfigOptionValue, SessionConfigSelectOption, SessionConfigSelectOptions,
        SessionModeState, SessionUpdate, SetSessionConfigOptionRequest,
    },
};
use tokio::time::{Instant, timeout};

use pamu_adapter_support::models::merge_custom_models;
use pamu_provider_api::{
    ModelInfo, ProviderCatalog, ProviderConfig, ProviderError, ProviderLaunchSpec,
    ResolvedProviderLaunch, SlashCommandInfo, SlashCommandSource,
};

use crate::{
    ephemeral::{AcpEphemeralClient, AcpEphemeralError},
    flavor::{AcpFlavor, build_initialize_request},
};

/// Total bounded time budget for one standalone ACP catalog probe.
const ACP_CATALOG_PROBE_TIMEOUT: Duration = Duration::from_secs(30);

/// Quiet window after `session/new` to collect immediate `available_commands_update` pushes.
const ACP_CATALOG_SETTLE_WINDOW: Duration = Duration::from_millis(250);

/// Per-model `session/set_config_option` RPC timeout while discovering model-specific thought levels.
const PER_MODEL_PROBE_TIMEOUT: Duration = Duration::from_secs(5);

/// Maximum number of models switched individually to bound probe duration.
const MAX_PROBED_MODELS: usize = 32;

/// Reserve kept inside `total_timeout` so partial effort probes return before hard cutoff.
const EFFORT_PROBE_DEADLINE_RESERVE: Duration = Duration::from_secs(3);

/// Options controlling one disposable ACP catalog probe session.
#[derive(Clone, Copy, Debug)]
pub struct AcpCatalogProbeOptions {
    pub total_timeout: Duration,
    pub probe_per_model_efforts: bool,
    pub error_label: &'static str,
}

/// Discovered ACP catalog (before `custom_models` merging) paired with advertised session mode IDs.
#[derive(Clone, Debug, Default)]
pub struct AcpCatalogProbeResult {
    pub catalog: ProviderCatalog,
    pub observed_modes: Vec<String>,
}

/// Parsed model and reasoning-effort configuration descriptors extracted from ACP `SessionConfigOption`s.
#[derive(Clone, Debug, Default)]
pub(crate) struct AcpConfigCatalog {
    pub models: Vec<ModelInfo>,
    pub model_config_id: Option<SessionConfigId>,
    pub current_model_id: Option<String>,
    pub thought_config_id: Option<SessionConfigId>,
    pub current_thought_level: Option<String>,
    pub available_thought_levels: Vec<String>,
}

/// Flattens ungrouped or grouped ACP select options into an ordered slice of option records.
fn flatten_select_options(options: &SessionConfigSelectOptions) -> Vec<&SessionConfigSelectOption> {
    match options {
        SessionConfigSelectOptions::Ungrouped(items) => items.iter().collect(),
        SessionConfigSelectOptions::Grouped(groups) => groups
            .iter()
            .flat_map(|group| group.options.iter())
            .collect(),
        _ => Vec::new(),
    }
}

/// Checks whether a `SessionConfigOption` represents the session's model selector.
fn is_model_config_option(option: &SessionConfigOption) -> bool {
    if option.category == Some(SessionConfigOptionCategory::Model) {
        return true;
    }
    option.id.to_string().eq_ignore_ascii_case("model")
}

/// Checks whether a `SessionConfigOption` represents the session's thought/reasoning effort selector.
fn is_thought_config_option(option: &SessionConfigOption) -> bool {
    if option.category == Some(SessionConfigOptionCategory::ThoughtLevel) {
        return true;
    }
    let id = option.id.to_string();
    id.eq_ignore_ascii_case("thought_level")
        || id.eq_ignore_ascii_case("reasoning_effort")
        || id.eq_ignore_ascii_case("effort")
}

/// Extracts available models, effort levels, and config option IDs from ACP `SessionConfigOption`s.
pub(crate) fn extract_catalog_from_config_options(
    options: Option<&[SessionConfigOption]>,
    supports_vision: bool,
) -> AcpConfigCatalog {
    let Some(options) = options else {
        return AcpConfigCatalog::default();
    };

    let mut thought_config_id = None;
    let mut current_thought_level = None;
    let mut effort_levels = Vec::new();
    for option in options {
        if !is_thought_config_option(option) {
            continue;
        }
        if let SessionConfigKind::Select(select) = &option.kind {
            thought_config_id = Some(option.id.clone());
            let current = select.current_value.to_string();
            if !current.trim().is_empty() {
                current_thought_level = Some(current.trim().to_ascii_lowercase());
            }
            for item in flatten_select_options(&select.options) {
                let value = item.value.to_string().trim().to_ascii_lowercase();
                if !value.is_empty() && !effort_levels.contains(&value) {
                    effort_levels.push(value);
                }
            }
            break;
        }
    }

    let mut model_config_id = None;
    let mut current_model_id = None;
    let mut models = Vec::new();
    for option in options {
        if !is_model_config_option(option) {
            continue;
        }
        if let SessionConfigKind::Select(select) = &option.kind {
            model_config_id = Some(option.id.clone());
            let current = select.current_value.to_string();
            if !current.trim().is_empty() {
                current_model_id = Some(current.trim().to_string());
            }
            for item in flatten_select_options(&select.options) {
                let id = item.value.to_string().trim().to_string();
                if id.is_empty() {
                    continue;
                }
                let display_name = if item.name.trim().is_empty() {
                    id.clone()
                } else {
                    item.name.trim().to_string()
                };
                models.push(ModelInfo {
                    id,
                    display_name,
                    description: item
                        .description
                        .as_deref()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(str::to_string),
                    supports_vision,
                    supports_tools: None,
                    effort_levels: effort_levels.clone(),
                    default_effort: current_thought_level.clone(),
                    context_window: None,
                });
            }
            break;
        }
    }

    AcpConfigCatalog {
        models,
        model_config_id,
        current_model_id,
        thought_config_id,
        current_thought_level,
        available_thought_levels: effort_levels,
    }
}

/// Translates an ACP `AvailableCommandsUpdate` notification into Pamu native `SlashCommandInfo` items.
pub(crate) fn extract_slash_commands(update: &AvailableCommandsUpdate) -> Vec<SlashCommandInfo> {
    update
        .available_commands
        .iter()
        .filter_map(|cmd| {
            let name = cmd.name.trim().trim_start_matches('/').to_string();
            if name.is_empty() {
                return None;
            }
            let description = Some(cmd.description.trim())
                .filter(|s| !s.is_empty())
                .map(str::to_string);
            let argument_hint = cmd.input.as_ref().and_then(|input| match input {
                AvailableCommandInput::Unstructured(unstructured) => {
                    let hint = unstructured.hint.trim();
                    (!hint.is_empty()).then(|| hint.to_string())
                }
                _ => None,
            });
            Some(SlashCommandInfo {
                name,
                description,
                argument_hint,
                source: SlashCommandSource::Native,
            })
        })
        .collect()
}

/// Extracts the trimmed non-empty `authMethodId` configured on a generic ACP instance, if any.
pub(crate) fn configured_acp_auth_method_id(spec: &ProviderLaunchSpec) -> Option<String> {
    match &spec.provider_config {
        Some(ProviderConfig::Acp(cfg)) => cfg
            .auth_method_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string),
        _ => None,
    }
}

/// Sends ACP `authenticate` immediately after `initialize` when a generic ACP instance configures `authMethodId`.
pub(crate) async fn authenticate_if_configured(
    cx: &v1::ConnectionTo<agent_client_protocol::Agent>,
    spec: &ProviderLaunchSpec,
    handshake_budget: Duration,
) -> Result<(), agent_client_protocol::Error> {
    let Some(method_id) = configured_acp_auth_method_id(spec) else {
        return Ok(());
    };
    timeout(handshake_budget, async {
        cx.send_request(AuthenticateRequest::new(AuthMethodId::from(method_id)))
            .block_task()
            .await
    })
    .await
    .map_err(|_| agent_client_protocol::Error::internal_error())??;
    Ok(())
}

/// Extracts user-configured generic ACP `custom_models` from `spec`.
pub(crate) fn acp_custom_models(
    spec: &ProviderLaunchSpec,
) -> &[pamu_provider_api::CustomModelConfig] {
    match &spec.provider_config {
        Some(ProviderConfig::Acp(cfg)) => &cfg.custom_models,
        _ => &[],
    }
}

/// Collects immediate `available_commands_update` and `config_option_update` pushes within `settle_window`.
pub(crate) async fn collect_settle_updates(
    active: &mut v1::ActiveSession<'_, agent_client_protocol::Agent>,
    supports_vision: bool,
    parsed: &mut AcpConfigCatalog,
    settle_window: Duration,
) -> Vec<SlashCommandInfo> {
    let mut slash_commands = Vec::new();
    let deadline = tokio::time::Instant::now() + settle_window;
    loop {
        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        if remaining.is_zero() {
            break;
        }
        let Ok(Ok(message)) = timeout(remaining, active.read_update()).await else {
            break;
        };
        if let v1::SessionMessage::Message(dispatch) = message {
            match crate::session::decode_session_update_only(dispatch) {
                Some(SessionUpdate::AvailableCommandsUpdate(upd)) => {
                    slash_commands = extract_slash_commands(&upd);
                }
                Some(SessionUpdate::ConfigOptionUpdate(upd)) => {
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
        }
    }
    slash_commands
}

/// Extracts advertised ACP session mode IDs from a `session/new` response.
fn collect_observed_modes(modes: Option<&SessionModeState>) -> Vec<String> {
    modes
        .map(|state| {
            state
                .available_modes
                .iter()
                .map(|mode| mode.id.to_string())
                .collect()
        })
        .unwrap_or_default()
}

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

/// Runs one disposable ACP catalog probe session, returning raw discovered models, slash commands,
/// and advertised session mode IDs before any flavor-specific caching or custom-model merging.
pub async fn probe_acp_catalog(
    flavor: &dyn AcpFlavor,
    workspace: &Path,
    launch: &ResolvedProviderLaunch,
    options: AcpCatalogProbeOptions,
) -> Result<AcpCatalogProbeResult, ProviderError> {
    let resolved = flavor.resolve_command(launch)?;
    let handshake_budget = flavor.handshake_timeout();
    let total_timeout = options.total_timeout.max(handshake_budget);
    let effort_deadline =
        Instant::now() + total_timeout.saturating_sub(EFFORT_PROBE_DEADLINE_RESERVE);
    let client = AcpEphemeralClient::new(
        &resolved,
        Some(workspace),
        total_timeout,
        &launch.runtime.secret_values,
    );
    let fail_label = format!("{} model catalog lookup failed", options.error_label);
    let timeout_label = format!("{} model catalog lookup timed out", options.error_label);

    client
        .run(&fail_label, &timeout_label, async |cx| {
            let initialize = timeout(handshake_budget, async {
                cx.send_request(build_initialize_request())
                    .block_task()
                    .await
            })
            .await
            .map_err(|_| agent_client_protocol::Error::internal_error())??;
            let supports_vision = initialize.agent_capabilities.prompt_capabilities.image;
            authenticate_if_configured(&cx, &launch.spec, handshake_budget).await?;

            let setup = timeout(handshake_budget, async {
                cx.build_session(workspace)
                    .block_task()
                    .start_session()
                    .await
            })
            .await
            .map_err(|_| agent_client_protocol::Error::internal_error())??;
            let observed_modes = collect_observed_modes(setup.response.modes.as_ref());

            let mut parsed = extract_catalog_from_config_options(
                setup.response.config_options.as_deref(),
                supports_vision,
            );
            let mut active = setup.session;
            let slash_commands = collect_settle_updates(
                &mut active,
                supports_vision,
                &mut parsed,
                ACP_CATALOG_SETTLE_WINDOW,
            )
            .await;

            let models = if options.probe_per_model_efforts {
                probe_per_model_efforts(
                    &cx,
                    active.session_id().clone(),
                    parsed,
                    supports_vision,
                    effort_deadline,
                )
                .await
            } else {
                parsed.models
            };

            Ok(AcpCatalogProbeResult {
                catalog: ProviderCatalog {
                    models,
                    slash_commands,
                },
                observed_modes,
            })
        })
        .await
        .map_err(|err| match err {
            AcpEphemeralError::Spawn(msg) | AcpEphemeralError::TimedOut(msg) => {
                ProviderError::ConnectionFailed(msg)
            }
            AcpEphemeralError::Protocol(msg) => ProviderError::Protocol(msg),
        })
}

/// Probes a generic ACP agent on demand and merges user-configured `custom_models`.
pub(crate) async fn run_list_catalog(
    flavor: &dyn AcpFlavor,
    workspace: PathBuf,
    launch: ResolvedProviderLaunch,
) -> Result<ProviderCatalog, ProviderError> {
    let mut probed = probe_acp_catalog(
        flavor,
        &workspace,
        &launch,
        AcpCatalogProbeOptions {
            total_timeout: ACP_CATALOG_PROBE_TIMEOUT,
            probe_per_model_efforts: false,
            error_label: "ACP",
        },
    )
    .await?;
    merge_custom_models(&mut probed.catalog.models, acp_custom_models(&launch.spec));
    Ok(probed.catalog)
}
