//! Pi model catalog, slash command discovery, `/compact` parsing, and full-ID model resolution.
//! Preserves multi-slash provider and model identifiers (e.g. `openrouter/anthropic/claude-3.7-sonnet`
//! or `corp/proxy/google/gemini-2.5-pro`) by matching against `get_available_models` pairs instead
//! of naively splitting on `/`.

use std::{
    collections::HashSet,
    path::{Path, PathBuf},
    time::Duration,
};

use serde_json::{Value, json};
use tokio::time::timeout;
use uuid::Uuid;

use pamu_adapter_support::{
    session::{CorrelationAction, NdjsonChannel},
    stdio::JsonProcess,
};
use pamu_platform::process;
use pamu_provider_api::{
    ModelInfo, PermissionMode, ProviderCatalog, ProviderError, ResolvedProviderLaunch,
    SlashCommandInfo, SlashCommandSource,
};

use crate::{
    PERMISSION_MODE_ENV, WORKSPACE_ROOT_ENV, interaction,
    launch_args::{apply_instance_environment, pi_config, resolve_settings_launch_args},
    locate_for_launch, materialize_extension,
};

use pamu_adapter_support::reasoning::{
    CANONICAL_REASONING_EFFORTS, clamp_reasoning_effort, is_canonical_reasoning_effort,
};

/// Total time budget for one standalone Pi RPC catalog discovery probe.
const CATALOG_PROBE_TIMEOUT: Duration = Duration::from_secs(15);

/// Exact `(provider, model_id)` pair reported by Pi's `get_available_models` RPC.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct ReportedModel {
    pub provider: String,
    pub model_id: String,
}

/// Returns whether `level` is a valid Pi `set_thinking_level` identifier.
pub(crate) fn is_valid_thinking_level(level: &str) -> bool {
    is_canonical_reasoning_effort(level)
}

/// Resolves the target thinking level when clearing per-turn `reasoning_effort` overrides.
pub(crate) fn resolve_thinking_reset_target(
    baseline_thinking: Option<&str>,
    applied_thinking: Option<&str>,
) -> Option<String> {
    applied_thinking?;
    if applied_thinking == baseline_thinking {
        return None;
    }
    Some(
        baseline_thinking
            .filter(|level| is_valid_thinking_level(level))
            .unwrap_or("off")
            .to_string(),
    )
}

/// Builds CLI arguments for an ephemeral Pi RPC catalog probe while preserving native workspace
/// extensions and attaching Pamu's own embedded approval extension (`--extension`).
pub(crate) fn build_pi_catalog_args(launch_args: &[String], extension_path: &Path) -> Vec<String> {
    let mut args = vec!["--mode".into(), "rpc".into(), "--no-session".into()];
    args.extend(launch_args.iter().cloned());
    if !launch_args.iter().any(|arg| arg == "--offline") {
        args.push("--offline".into());
    }
    args.push("--extension".into());
    args.push(extension_path.to_string_lossy().into_owned());
    args
}

/// Queries Pi's ephemeral RPC subprocess for native models and slash commands.
async fn run_native_catalog_probe(
    workspace: &Path,
    launch: &ResolvedProviderLaunch,
) -> Result<ProviderCatalog, ProviderError> {
    let launch_args =
        resolve_settings_launch_args(&launch.spec).map_err(ProviderError::InvalidConfig)?;
    let path = locate_for_launch(launch)?;
    let ws_for_prep = workspace.to_path_buf();
    let (extension, canonical_workspace) = tokio::task::spawn_blocking(move || {
        let ext = materialize_extension()?;
        let canonical = dunce::canonicalize(&ws_for_prep).unwrap_or(ws_for_prep);
        Ok::<_, String>((ext, canonical))
    })
    .await
    .map_err(|err| ProviderError::ConnectionFailed(format!("Pi catalog prep failed: {err}")))?
    .map_err(ProviderError::ConnectionFailed)?;

    let instance_path = launch
        .runtime
        .env_value_non_empty("PATH")
        .map(std::ffi::OsStr::new);
    let mut command = process::cli_command_with_path(&path, instance_path)
        .map_err(ProviderError::ConnectionFailed)?;
    let args = build_pi_catalog_args(&launch_args, &extension);
    command.args(&args).current_dir(workspace);
    apply_instance_environment(&mut command, launch);
    command
        .env(PERMISSION_MODE_ENV, PermissionMode::ReadOnly.as_str())
        .env(WORKSPACE_ROOT_ENV, canonical_workspace);

    let mut channel = NdjsonChannel::new(
        JsonProcess::spawn_with_secrets(command, launch.runtime.secret_values.clone())
            .map_err(ProviderError::ConnectionFailed)?,
    );

    let result = timeout(CATALOG_PROBE_TIMEOUT, async {
        let state = rpc_request(
            &mut channel,
            json!({ "type": "get_state" }),
            CATALOG_PROBE_TIMEOUT,
            "Pi model and command catalog lookup timed out",
        )
        .await
        .ok();
        let models_data = rpc_request(
            &mut channel,
            json!({ "type": "get_available_models" }),
            CATALOG_PROBE_TIMEOUT,
            "Pi model and command catalog lookup timed out",
        )
        .await
        .map_err(ProviderError::Protocol)?;
        let commands_data = rpc_request(
            &mut channel,
            json!({ "type": "get_commands" }),
            CATALOG_PROBE_TIMEOUT,
            "Pi model and command catalog lookup timed out",
        )
        .await
        .ok();
        let (models, _) = parse_available_models(&models_data, state.as_ref(), &[]);
        let slash_commands = parse_commands(commands_data.as_ref());
        Ok::<ProviderCatalog, ProviderError>(ProviderCatalog {
            models,
            slash_commands,
        })
    })
    .await;

    channel.close().await;

    match result {
        Ok(inner) => inner,
        Err(_) => Err(ProviderError::ConnectionFailed(
            "Pi model and command catalog lookup timed out".into(),
        )),
    }
}

/// Runs an on-demand Pi catalog probe using native RPC discovery as base and additively enriching
/// with all configured remote `/v1/models` endpoints in API Key mode.
pub(crate) async fn run_list_catalog(
    workspace: PathBuf,
    launch: ResolvedProviderLaunch,
) -> Result<ProviderCatalog, ProviderError> {
    let custom_models: Vec<pamu_provider_api::CustomModelConfig> = pi_config(&launch.spec)
        .map(|cfg| cfg.custom_models.clone())
        .unwrap_or_default();
    let endpoints = pamu_adapter_support::auth::resolve_multi_provider_api_endpoints(
        &launch.runtime.environment,
        true,
    )
    .map_err(|err| err.into_provider_error())?;

    if !endpoints.is_empty() {
        let (native_res, remote_results) = tokio::join!(
            run_native_catalog_probe(&workspace, &launch),
            pamu_adapter_support::auth::probe_api_endpoints_models(
                &endpoints,
                &launch.runtime.secret_values,
            ),
        );
        return pamu_adapter_support::models::reconcile_api_key_catalog(
            native_res,
            remote_results,
            &custom_models,
            parse_commands(None),
        );
    }

    let mut catalog = run_native_catalog_probe(&workspace, &launch).await?;
    pamu_adapter_support::models::merge_custom_models(&mut catalog.models, &custom_models);
    Ok(catalog)
}

/// Sends one correlated Pi RPC request and waits for its matching `response` frame within
/// `deadline`, cancelling unexpected interactive extension UI prompts and buffering interleaved
/// events in bounded FIFO order for subsequent session loop reads.
pub(crate) async fn rpc_request(
    channel: &mut NdjsonChannel,
    mut payload: Value,
    deadline: Duration,
    timeout_message: &str,
) -> Result<Value, String> {
    let id = Uuid::new_v4().to_string();
    payload["id"] = Value::String(id.clone());
    channel
        .request_within(
            &payload,
            deadline,
            "Pi process exited",
            timeout_message,
            |event| {
                if event["type"] == "response" && event["id"].as_str() == Some(&id) {
                    if event["success"] != true {
                        let message = event["error"].as_str().unwrap_or("Pi RPC request failed");
                        CorrelationAction::Matched(Err(message.into()))
                    } else {
                        CorrelationAction::Matched(Ok(event
                            .get("data")
                            .cloned()
                            .unwrap_or(Value::Null)))
                    }
                } else if event["type"] == "extension_ui_request"
                    && interaction::is_interactive(event)
                {
                    CorrelationAction::ReplyAndDiscard(interaction::cancel(&event["id"]))
                } else {
                    CorrelationAction::Buffer
                }
            },
        )
        .await
}

/// Parses one Pi model JSON entry into `(ModelInfo, ReportedModel)` when valid and unique.
fn parse_model_entry(
    entry: &Value,
    active_provider: Option<&str>,
    active_id: Option<&str>,
    active_thinking: Option<&str>,
    seen: &mut HashSet<String>,
) -> Option<(ModelInfo, ReportedModel)> {
    let provider = entry
        .get("provider")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())?;
    let model_id = entry
        .get("id")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())?;
    let full_id = format!("{provider}/{model_id}");
    if !seen.insert(full_id.to_ascii_lowercase()) {
        return None;
    }
    let reported = ReportedModel {
        provider: provider.to_string(),
        model_id: model_id.to_string(),
    };
    let display_name = entry
        .get("name")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| full_id.clone());
    let description = entry
        .get("description")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let supports_vision = entry
        .get("input")
        .and_then(Value::as_array)
        .map(|items| {
            items.iter().any(|item| {
                item.as_str()
                    .is_some_and(|v| v.eq_ignore_ascii_case("image"))
            })
        })
        .or_else(|| entry.get("supportsVision").and_then(Value::as_bool))
        .unwrap_or(false);
    let effort_levels = supported_thinking_levels(entry);
    let default_effort = if active_provider == Some(provider) && active_id == Some(model_id) {
        active_thinking.and_then(|level| clamp_thinking_level(level, &effort_levels))
    } else {
        None
    };
    let context_window = entry
        .get("contextWindow")
        .or_else(|| entry.get("context_window"))
        .and_then(Value::as_u64)
        .filter(|value| *value > 0);
    let info = ModelInfo {
        id: full_id,
        display_name,
        description,
        supports_vision,
        supports_tools: None,
        effort_levels,
        default_effort,
        context_window,
    };
    Some((info, reported))
}

/// Parses `get_available_models` and optional `get_state` payloads into Pamu `ModelInfo` items
/// plus raw `(provider, model_id)` pairs, appending deduplicated instance `custom_models`.
pub(crate) fn parse_available_models(
    data: &Value,
    state: Option<&Value>,
    custom_models: &[pamu_provider_api::CustomModelConfig],
) -> (Vec<ModelInfo>, Vec<ReportedModel>) {
    let active_model = state.and_then(|s| s.get("model"));
    let active_provider = active_model
        .and_then(|m| m.get("provider"))
        .and_then(Value::as_str);
    let active_id = active_model
        .and_then(|m| m.get("id"))
        .and_then(Value::as_str);
    let active_thinking = state
        .and_then(|s| s.get("thinkingLevel"))
        .and_then(Value::as_str);

    let mut models = Vec::new();
    let mut reported = Vec::new();
    let mut seen = HashSet::new();

    if let Some(entries) = data.get("models").and_then(Value::as_array) {
        for entry in entries {
            if let Some((info, raw)) = parse_model_entry(
                entry,
                active_provider,
                active_id,
                active_thinking,
                &mut seen,
            ) {
                models.push(info);
                reported.push(raw);
            }
        }
    }
    pamu_adapter_support::models::merge_custom_models(&mut models, custom_models);

    (models, reported)
}

/// Resolves a Pamu model slug (`{provider}/{modelId}`) into `(provider, modelId)` using exact
/// `get_available_models` pairs first so multi-slash identifiers stay intact, and refusing to
/// guess ambiguous multi-slash splits when the live catalog has not been refreshed.
pub(crate) fn resolve_model_slug_checked(
    slug: &str,
    reported: &[ReportedModel],
    catalog_refreshed: bool,
) -> Result<(String, String), String> {
    let trimmed = slug.trim();
    if trimmed.is_empty() {
        return Err(format!(
            "Pi model ID '{slug}' must use provider/model format"
        ));
    }
    for candidate in reported {
        if trimmed.len() == candidate.provider.len() + 1 + candidate.model_id.len()
            && trimmed.starts_with(&candidate.provider)
            && trimmed.as_bytes().get(candidate.provider.len()) == Some(&b'/')
            && trimmed.ends_with(&candidate.model_id)
        {
            return Ok((candidate.provider.clone(), candidate.model_id.clone()));
        }
    }
    if !catalog_refreshed && trimmed.matches('/').count() > 1 {
        return Err(format!(
            "Pi model catalog has not been refreshed; cannot safely split multi-slash model '{slug}'"
        ));
    }
    let Some((provider, model_id)) = trimmed.split_once('/') else {
        return Err(format!(
            "Pi model ID '{slug}' must use provider/model format"
        ));
    };
    if provider.is_empty() || model_id.is_empty() {
        return Err(format!(
            "Pi model ID '{slug}' must use provider/model format"
        ));
    }
    Ok((provider.to_string(), model_id.to_string()))
}

/// Parses Pi `get_commands` output, filtering out `source == "skill"` and prepending `/compact`.
pub(crate) fn parse_commands(data: Option<&Value>) -> Vec<SlashCommandInfo> {
    let mut out = vec![SlashCommandInfo {
        name: "compact".into(),
        description: Some("Summarize the conversation and reduce context usage".into()),
        argument_hint: Some("Optional instructions".into()),
        source: SlashCommandSource::Native,
    }];
    let mut seen = HashSet::from(["compact".to_string()]);

    let Some(entries) = data
        .and_then(|d| d.get("commands"))
        .and_then(Value::as_array)
    else {
        return out;
    };

    for entry in entries {
        if entry.get("source").and_then(Value::as_str) == Some("skill") {
            continue;
        }
        let Some(name) = entry
            .get("name")
            .and_then(Value::as_str)
            .map(|s| s.trim().trim_start_matches('/'))
            .filter(|s| !s.is_empty())
        else {
            continue;
        };
        if !seen.insert(name.to_ascii_lowercase()) {
            continue;
        }
        let description = entry
            .get("description")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        let argument_hint = entry
            .get("argumentHint")
            .or_else(|| entry.get("argument_hint"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        out.push(SlashCommandInfo {
            name: name.to_string(),
            description,
            argument_hint,
            source: SlashCommandSource::Native,
        });
    }

    out
}

/// Parses a leading `/compact` command with optional custom instructions.
pub(crate) fn parse_compact_command(prompt: &str) -> Option<Option<String>> {
    let trimmed = prompt.trim();
    if trimmed == "/compact" {
        return Some(None);
    }
    let rest = trimmed.strip_prefix("/compact")?;
    if !rest.starts_with(char::is_whitespace) {
        return None;
    }
    let instructions = rest.trim();
    if instructions.is_empty() {
        Some(None)
    } else {
        Some(Some(instructions.to_string()))
    }
}

/// Computes supported thinking levels for a Pi model entry respecting `thinkingLevelMap` opt-ins/exclusions.
fn supported_thinking_levels(entry: &Value) -> Vec<String> {
    if entry.get("reasoning").and_then(Value::as_bool) != Some(true) {
        return Vec::new();
    }
    let map = entry.get("thinkingLevelMap").and_then(Value::as_object);
    CANONICAL_REASONING_EFFORTS
        .iter()
        .filter(|&&level| match map.and_then(|m| m.get(level)) {
            Some(Value::Null) => false,
            Some(_) => true,
            None => !matches!(level, "xhigh" | "max"),
        })
        .map(|&level| level.to_string())
        .collect()
}

/// Clamps Pi's active thinking level to the closest supported level for a model.
fn clamp_thinking_level(requested: &str, available: &[String]) -> Option<String> {
    clamp_reasoning_effort(requested, available)
}
