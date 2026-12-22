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
    ModelInfo, ProviderCatalog, ProviderDriverConfig, ProviderError, ProviderLaunchSpec,
    ResolvedProviderLaunch, SlashCommandInfo, SlashCommandSource,
};

use crate::{
    http::{self, Endpoint},
    local_server::{self, LocalServers},
};

/// Bounded timeout for fetching the OpenCode 2.x model list.
const MODEL_LIST_TIMEOUT: Duration = Duration::from_secs(10);

/// Bounded timeout for optional provider display names and slash commands so they never stall catalog reads.
const AUX_CATALOG_TIMEOUT: Duration = Duration::from_secs(4);

/// Discovers OpenCode 2.x models and native slash commands against a remote or shared local server.
pub(crate) async fn run_list_catalog(
    servers: &LocalServers,
    workspace: PathBuf,
    launch: ResolvedProviderLaunch,
) -> Result<ProviderCatalog, ProviderError> {
    let (api, _owned_server) = if let Some(url) = http::effective_server_url(&launch.spec) {
        let api = Endpoint::external(url, launch.runtime.server_password.as_deref())
            .map_err(ProviderError::InvalidServerUrl)?;
        api.probe_v2_version()
            .await
            .map_err(|error| ProviderError::ConnectionFailed(error.message))?;
        (api, None)
    } else {
        let server = local_server::acquire_local_server(servers, &launch, &workspace, "", false)
            .await
            .map_err(|error| ProviderError::ConnectionFailed(error.message))?;
        (server.endpoint.clone(), Some(server))
    };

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

    let mut models = parse_models(&models_payload, &provider_names);
    merge_custom_models(&mut models, custom_models_from(&launch.spec));

    let slash_commands = commands_res
        .ok()
        .map(|payload| parse_slash_commands(&payload))
        .unwrap_or_default();

    Ok(ProviderCatalog {
        models,
        slash_commands,
    })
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
            "OpenCode 模型标识必须采用 provider/model 格式：{trimmed}"
        ));
    };
    let provider_id = provider_id.trim();
    let id = id.trim();
    if provider_id.is_empty() || id.is_empty() {
        return Err(format!(
            "OpenCode 模型标识必须采用 provider/model 格式：{trimmed}"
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

/// Extracts user-configured `custom_models` from `ProviderDriverConfig::OpenCode`.
fn custom_models_from(spec: &ProviderLaunchSpec) -> &[String] {
    match spec.driver_config.as_ref() {
        Some(ProviderDriverConfig::OpenCode(cfg)) => &cfg.custom_models,
        _ => &[],
    }
}

/// Appends any user-configured custom model IDs not already present in the discovered catalog.
fn merge_custom_models(models: &mut Vec<ModelInfo>, custom_models: &[String]) {
    let mut existing: HashSet<String> = models.iter().map(|m| m.id.clone()).collect();
    for raw in custom_models {
        let id = raw.trim();
        if id.is_empty() || !existing.insert(id.to_string()) {
            continue;
        }
        models.push(ModelInfo {
            id: id.to_string(),
            display_name: id.to_string(),
            description: Some("Custom model".into()),
            supports_vision: false,
            effort_levels: Vec::new(),
            default_effort: None,
            context_window: None,
        });
    }
}
