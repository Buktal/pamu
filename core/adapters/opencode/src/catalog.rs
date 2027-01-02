//! OpenCode 2.x on-demand model and slash-command catalog discovery (`/api/model`, `/api/provider`,
//! `/api/command`), custom model merging, and `providerID/modelID` reference parsing.

use std::{
    collections::{HashMap, HashSet},
    path::PathBuf,
    time::Duration,
};

use reqwest::Method;
use serde_json::{Value, json};

use pamu_provider_api::{
    ModelInfo, ProviderCatalog, ProviderConfig, ProviderError, ProviderLaunchSpec,
    ResolvedProviderLaunch, SlashCommandInfo, SlashCommandSource,
};

use crate::{
    http::Endpoint,
    local_server::{self, LocalServers},
};
use std::sync::Arc;

/// Bounded timeout for fetching the OpenCode 2.x model list.
const MODEL_LIST_TIMEOUT: Duration = Duration::from_secs(10);

/// Bounded timeout for optional provider display names and slash commands so they never stall catalog reads.
const AUX_CATALOG_TIMEOUT: Duration = Duration::from_secs(4);

/// Queries OpenCode 2.x's native HTTP server for models, provider names, and slash commands.
async fn run_native_catalog_probe(
    servers: &Arc<LocalServers>,
    workspace: &std::path::Path,
    launch: &ResolvedProviderLaunch,
) -> Result<ProviderCatalog, ProviderError> {
    let (api, _owned_server) = local_server::acquire_auxiliary_endpoint(servers, workspace, launch)
        .await
        .map_err(|error| ProviderError::ConnectionFailed(error.message))?;

    let directory = workspace.to_str().filter(|dir| !dir.trim().is_empty());
    let query: Vec<(&str, &str)> = directory
        .map(|dir| vec![("location[directory]", dir)])
        .unwrap_or_default();

    let models_future = api.call_raw(
        Method::GET,
        &["api", "model"],
        &query,
        None,
        MODEL_LIST_TIMEOUT,
    );
    let providers_future = api.call_raw(
        Method::GET,
        &["api", "provider"],
        &query,
        None,
        AUX_CATALOG_TIMEOUT,
    );
    let commands_future = api.call_raw(
        Method::GET,
        &["api", "command"],
        &query,
        None,
        AUX_CATALOG_TIMEOUT,
    );

    let (models_res, providers_res, commands_res) =
        tokio::join!(models_future, providers_future, commands_future);

    let models_payload =
        models_res.map_err(|error| ProviderError::Protocol(error.into_message()))?;
    let provider_names = providers_res
        .ok()
        .map(|payload| parse_provider_names(&payload))
        .unwrap_or_default();

    let models = parse_models(&models_payload, &provider_names);
    let slash_commands = commands_res
        .ok()
        .map(|payload| parse_slash_commands(&payload))
        .unwrap_or_default();

    Ok(ProviderCatalog {
        models,
        slash_commands,
    })
}

/// Discovers OpenCode 2.x models and native slash commands, using the native server catalog as base
/// and additively enriching with all configured remote `/v1/models` endpoints in local API Key mode.
pub(crate) async fn run_list_catalog(
    servers: &Arc<LocalServers>,
    workspace: PathBuf,
    launch: ResolvedProviderLaunch,
) -> Result<ProviderCatalog, ProviderError> {
    let custom_models = custom_models_from(&launch.spec);
    if crate::http::effective_server_url(&launch.spec).is_none() {
        let endpoints = pamu_adapter_support::auth::resolve_multi_provider_api_endpoints(
            &launch.runtime.environment,
            true,
        )
        .map_err(|err| err.into_provider_error())?;
        if !endpoints.is_empty() {
            let (native_res, remote_results) = tokio::join!(
                run_native_catalog_probe(servers, &workspace, &launch),
                pamu_adapter_support::auth::probe_api_endpoints_models(
                    &endpoints,
                    &launch.runtime.secret_values,
                ),
            );
            return pamu_adapter_support::models::reconcile_api_key_catalog(
                native_res,
                remote_results,
                custom_models,
                Vec::new(),
            );
        }
    }

    let mut catalog = run_native_catalog_probe(servers, &workspace, &launch).await?;
    pamu_adapter_support::models::merge_custom_models(&mut catalog.models, custom_models);
    Ok(catalog)
}

/// Fetches the active workspace's known native OpenCode 2.x slash command names for command dispatch.
pub(crate) async fn fetch_command_names(api: &Endpoint, directory: &str) -> HashSet<String> {
    let query = [("location[directory]", directory)];
    let Ok(payload) = api
        .call_raw(
            Method::GET,
            &["api", "command"],
            &query,
            None,
            AUX_CATALOG_TIMEOUT,
        )
        .await
    else {
        return HashSet::new();
    };
    parse_slash_commands(&payload)
        .into_iter()
        .map(|cmd| cmd.name)
        .collect()
}

/// Parses a `providerID/modelID` string and optional reasoning effort into an OpenCode 2.x `ModelRef` JSON object.
pub(crate) fn parse_model_ref(
    model_id: &str,
    reasoning_effort: Option<&str>,
) -> Result<Value, String> {
    let trimmed = model_id.trim();
    let Some((provider_id, id)) = trimmed.split_once('/') else {
        return Err(format!(
            "OpenCode model ID must use provider/model format: {trimmed}"
        ));
    };
    let provider_id = provider_id.trim();
    let id = id.trim();
    if provider_id.is_empty() || id.is_empty() {
        return Err(format!(
            "OpenCode model ID must use provider/model format: {trimmed}"
        ));
    }
    let mut obj = json!({
        "providerID": provider_id,
        "id": id,
    });
    if let Some(variant) = reasoning_effort.map(str::trim).filter(|v| !v.is_empty()) {
        obj["variant"] = json!(variant);
    }
    Ok(obj)
}

/// Extracts provider display names keyed by `provider.id` from `GET /api/provider`.
fn parse_provider_names(payload: &Value) -> HashMap<String, String> {
    let mut map = HashMap::new();
    let Some(entries) = payload
        .get("data")
        .and_then(Value::as_array)
        .or_else(|| payload.as_array())
    else {
        return map;
    };
    for entry in entries {
        let Some(id) = entry["id"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        else {
            continue;
        };
        let Some(name) = entry["name"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        else {
            continue;
        };
        map.insert(id.to_string(), name.to_string());
    }
    map
}

/// Parses `GET /api/model` entries into normalized Pamu `ModelInfo` records.
pub(crate) fn parse_models(
    payload: &Value,
    provider_names: &HashMap<String, String>,
) -> Vec<ModelInfo> {
    let Some(entries) = payload
        .get("data")
        .and_then(Value::as_array)
        .or_else(|| payload.as_array())
    else {
        return Vec::new();
    };
    let mut models = Vec::with_capacity(entries.len());
    let mut seen = HashSet::new();

    for entry in entries {
        let Some(raw_id) = entry["id"]
            .as_str()
            .or_else(|| entry["modelID"].as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
        else {
            continue;
        };
        let provider_id = entry["providerID"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let canonical_id = match provider_id {
            Some(pid) if !raw_id.starts_with(&format!("{pid}/")) => format!("{pid}/{raw_id}"),
            _ => raw_id.to_string(),
        };
        if !seen.insert(canonical_id.clone()) {
            continue;
        }
        let raw_name = entry["name"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(raw_id);
        let provider_label = provider_id.and_then(|pid| provider_names.get(pid));
        let display_name = match provider_label {
            Some(label) => format!("{raw_name} ({label})"),
            None => raw_name.to_string(),
        };
        let description = entry["description"]
            .as_str()
            .or_else(|| entry["family"].as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned);
        let supports_vision = entry["capabilities"]["input"]
            .as_array()
            .is_some_and(|inputs| {
                inputs.iter().any(|item| {
                    item.as_str()
                        .is_some_and(|v| v.eq_ignore_ascii_case("image"))
                })
            });
        let effort_levels: Vec<String> = entry["variants"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|variant| {
                variant["id"]
                    .as_str()
                    .or_else(|| variant.as_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(ToOwned::to_owned)
            })
            .collect();
        let default_effort = if effort_levels.iter().any(|lvl| lvl == "medium") {
            Some("medium".into())
        } else {
            effort_levels.first().cloned()
        };
        let context_window = entry["limit"]["context"]
            .as_u64()
            .or_else(|| entry["contextWindow"].as_u64())
            .or_else(|| entry["context_window"].as_u64())
            .filter(|value| *value > 0);
        models.push(ModelInfo {
            id: canonical_id,
            display_name,
            description,
            supports_vision,
            supports_tools: None,
            effort_levels,
            default_effort,
            context_window,
        });
    }
    models
}

/// Parses `GET /api/command` entries into normalized Pamu `SlashCommandInfo` items.
pub(crate) fn parse_slash_commands(payload: &Value) -> Vec<SlashCommandInfo> {
    let Some(entries) = payload
        .get("data")
        .and_then(Value::as_array)
        .or_else(|| payload.as_array())
    else {
        return Vec::new();
    };
    let mut commands = Vec::with_capacity(entries.len());
    let mut seen = HashSet::new();

    for entry in entries {
        let Some(raw_name) = entry["name"]
            .as_str()
            .map(|name| name.trim().trim_start_matches('/'))
            .filter(|name| !name.is_empty())
        else {
            continue;
        };
        if !seen.insert(raw_name.to_string()) {
            continue;
        }
        let description = entry["description"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned);
        let argument_hint = entry["argumentHint"]
            .as_str()
            .or_else(|| entry["argument_hint"].as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned);
        commands.push(SlashCommandInfo {
            name: raw_name.to_string(),
            description,
            argument_hint,
            source: SlashCommandSource::Native,
        });
    }
    commands
}

/// Extracts user-configured `custom_models` from `ProviderConfig::OpenCode`.
fn custom_models_from(spec: &ProviderLaunchSpec) -> &[pamu_provider_api::CustomModelConfig] {
    match spec.provider_config.as_ref() {
        Some(ProviderConfig::OpenCode(cfg)) => &cfg.custom_models,
        _ => &[],
    }
}
