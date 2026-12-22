//! ACP v1 model, thought-level, and slash-command catalog discovery and config parsing.
//! Reads models and thought levels from ACP v1 `SessionConfigOption` lists, translates
//! `AvailableCommandsUpdate` notifications, and provides bounded on-demand catalog probing.

use std::{path::PathBuf, time::Duration};

use agent_client_protocol::{
    Client,
    v1::{
        self,
        schema::{
            AuthMethodId, AuthenticateRequest, AvailableCommandInput, AvailableCommandsUpdate,
            SessionConfigId, SessionConfigKind, SessionConfigOption, SessionConfigOptionCategory,
            SessionConfigSelectOption, SessionConfigSelectOptions, SessionNotification,
            SessionUpdate,
        },
    },
};
use tokio::time::timeout;

use pamu_adapter_support::stdio::spawn_piped;
use pamu_provider_api::{
    ModelInfo, ProviderCatalog, ProviderDriverConfig, ProviderError, ProviderLaunchSpec,
    ResolvedProviderLaunch, SlashCommandInfo, SlashCommandSource,
};

use crate::{
    HANDSHAKE,
    flavor::{AcpFlavor, build_initialize_request, build_spawn_command},
    transport,
};

/// Total bounded time budget for one standalone ACP catalog probe.
const ACP_CATALOG_PROBE_TIMEOUT: Duration = Duration::from_secs(12);

/// Quiet window after `session/new` to collect immediate `available_commands_update` pushes.
const ACP_CATALOG_SETTLE_WINDOW: Duration = Duration::from_millis(250);

/// Parsed model and reasoning-effort configuration descriptors extracted from ACP `SessionConfigOption`s.
#[derive(Clone, Debug, Default)]
pub struct AcpConfigCatalog {
    pub models: Vec<ModelInfo>,
    pub model_config_id: Option<SessionConfigId>,
    pub current_model_id: Option<String>,
    pub thought_config_id: Option<SessionConfigId>,
    pub current_thought_level: Option<String>,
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
pub fn extract_catalog_from_config_options(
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
    }
}

/// Translates an ACP `AvailableCommandsUpdate` notification into Pamu native `SlashCommandInfo` items.
pub fn extract_slash_commands(update: &AvailableCommandsUpdate) -> Vec<SlashCommandInfo> {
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
    match &spec.driver_config {
        Some(ProviderDriverConfig::Acp(cfg)) => cfg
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
) -> Result<(), agent_client_protocol::Error> {
    let Some(method_id) = configured_acp_auth_method_id(spec) else {
        return Ok(());
    };
    timeout(HANDSHAKE, async {
        cx.send_request(AuthenticateRequest::new(AuthMethodId::from(method_id)))
            .block_task()
            .await
    })
    .await
    .map_err(|_| agent_client_protocol::Error::internal_error())??;
    Ok(())
}

/// Appends user-configured generic ACP `custom_models` onto `models` without case-insensitive duplicates.
pub(crate) fn merge_generic_acp_custom_models(
    models: &mut Vec<ModelInfo>,
    spec: &ProviderLaunchSpec,
    supports_vision: bool,
) {
    let Some(ProviderDriverConfig::Acp(cfg)) = &spec.driver_config else {
        return;
    };
    for raw in &cfg.custom_models {
        let id = raw.trim();
        if id.is_empty()
            || models
                .iter()
                .any(|existing| existing.id.eq_ignore_ascii_case(id))
        {
            continue;
        }
        models.push(ModelInfo {
            id: id.to_string(),
            display_name: id.to_string(),
            description: None,
            supports_vision,
            effort_levels: Vec::new(),
            default_effort: None,
            context_window: None,
        });
    }
}

/// Probes an ACP agent on demand by opening one temporary session, reading its `config_options`
/// and any immediate `available_commands_update`, then cleanly terminating the subprocess.
pub(crate) async fn run_list_catalog(
    flavor: &dyn AcpFlavor,
    workspace: PathBuf,
    launch: ResolvedProviderLaunch,
) -> Result<ProviderCatalog, ProviderError> {
    let resolved = flavor.resolve_command(&launch)?;
    let _temp_guard = resolved.temp_guard.clone();
    let command = build_spawn_command(&resolved, Some(&workspace))
        .map_err(ProviderError::ConnectionFailed)?;
    let (mut child, stdin, stdout, stderr) =
        spawn_piped(command).map_err(ProviderError::ConnectionFailed)?;
    let peer = transport::bridge(stdin, stdout);

    let probe = timeout(ACP_CATALOG_PROBE_TIMEOUT, async {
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
                authenticate_if_configured(&cx, &launch.spec).await?;

                let setup = timeout(HANDSHAKE, async {
                    cx.build_session(&workspace)
                        .block_task()
                        .start_session()
                        .await
                })
                .await
                .map_err(|_| agent_client_protocol::Error::internal_error())??;

                let mut parsed = extract_catalog_from_config_options(
                    setup.response.config_options.as_deref(),
                    supports_vision,
                );
                let mut slash_commands = Vec::new();
                let mut active = setup.session;

                // Collect immediate session notifications (e.g. `available_commands_update`) within a brief window.
                let deadline = tokio::time::Instant::now() + ACP_CATALOG_SETTLE_WINDOW;
                loop {
                    let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
                    if remaining.is_zero() {
                        break;
                    }
                    let Ok(Ok(message)) = timeout(remaining, active.read_update()).await else {
                        break;
                    };
                    if let v1::SessionMessage::Message(dispatch) = message {
                        let _ =
                            agent_client_protocol::util::MatchDispatch::new(dispatch.into_raw())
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
                                                parsed = updated;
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

                merge_generic_acp_custom_models(&mut parsed.models, &launch.spec, supports_vision);
                Ok::<ProviderCatalog, agent_client_protocol::Error>(ProviderCatalog {
                    models: parsed.models,
                    slash_commands,
                })
            })
            .await
    })
    .await;

    if timeout(Duration::from_secs(2), child.wait()).await.is_err() {
        let _ = child.kill_tree().await;
    }

    match probe {
        Ok(Ok(catalog)) => Ok(catalog),
        Ok(Err(error)) => Err(ProviderError::Protocol(
            stderr
                .format_error(
                    format!("ACP 模型目录查询失败：{error}"),
                    &launch.runtime.secret_values,
                )
                .await,
        )),
        Err(_) => Err(ProviderError::ConnectionFailed(
            stderr
                .format_error("ACP 模型目录查询超时", &launch.runtime.secret_values)
                .await,
        )),
    }
}
