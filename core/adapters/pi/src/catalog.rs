//! Pi model catalog, slash command discovery, `/compact` parsing, and full-ID model resolution.
//! Preserves multi-slash provider and model identifiers (e.g. `openrouter/anthropic/claude-3.7-sonnet`
//! or `corp/proxy/google/gemini-2.5-pro`) by matching against `get_available_models` pairs instead
//! of naively splitting on `/`.

use std::{collections::HashSet, path::PathBuf, time::Duration};

use serde_json::{Value, json};
use tokio::time::timeout;
use uuid::Uuid;

use pamu_adapter_support::{
    process::{self, JsonProcess},
    session::{CorrelationAction, NdjsonChannel},
};
use pamu_provider_api::{
    ModelInfo, PermissionMode, ProviderCatalog, ProviderSettings, SlashCommandInfo,
    SlashCommandSource,
};

use crate::{
    PERMISSION_MODE_ENV, WORKSPACE_ROOT_ENV, interaction,
    launch_args::{apply_instance_environment, pi_config, resolve_settings_launch_args},
    locate, materialize_extension,
};

/// Total time budget for one standalone Pi RPC catalog discovery probe.
const CATALOG_PROBE_TIMEOUT: Duration = Duration::from_secs(15);

/// Ordered thinking levels supported by Pi's `set_thinking_level` RPC command.
const PI_THINKING_LEVELS: &[&str] = &["off", "minimal", "low", "medium", "high", "xhigh", "max"];

/// Exact `(provider, model_id)` pair reported by Pi's `get_available_models` RPC.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct ReportedModel {
    pub provider: String,
    pub model_id: String,
}

/// Returns whether `level` is a valid Pi `set_thinking_level` identifier.
pub(crate) fn is_valid_thinking_level(level: &str) -> bool {
    PI_THINKING_LEVELS.contains(&level)
}

/// Runs an on-demand ephemeral Pi RPC probe to discover available models and native slash commands.
pub(crate) async fn run_list_catalog(
    workspace: PathBuf,
    settings: ProviderSettings,
) -> Result<ProviderCatalog, String> {
    let launch_args = resolve_settings_launch_args(&settings)?;
    let path = locate(&settings)?;
    let extension = materialize_extension()?;

    let mut command = process::cli_command(&path)?;
    command.args(["--mode", "rpc", "--no-session"]);
    command.args(&launch_args);
    if !launch_args.iter().any(|arg| arg == "--offline") {
        command.arg("--offline");
    }
    command
        .arg("--no-extensions")
        .arg("--extension")
        .arg(extension)
        .current_dir(&workspace);
    apply_instance_environment(&mut command, &settings);
    let canonical_workspace = dunce::canonicalize(&workspace).unwrap_or_else(|_| workspace.clone());
    command
        .env(PERMISSION_MODE_ENV, PermissionMode::ReadOnly.as_str())
        .env(WORKSPACE_ROOT_ENV, canonical_workspace);

    let mut channel = NdjsonChannel::new(JsonProcess::spawn(command)?);
    let custom_models: Vec<String> = pi_config(&settings)
        .map(|cfg| cfg.custom_models.clone())
        .unwrap_or_default();

    let result = timeout(CATALOG_PROBE_TIMEOUT, async {
        let state = rpc_request(
            &mut channel,
            json!({ "type": "get_state" }),
            CATALOG_PROBE_TIMEOUT,
            "Pi 模型与命令目录查询超时",
        )
        .await
        .ok();
        let models_data = rpc_request(
            &mut channel,
            json!({ "type": "get_available_models" }),
            CATALOG_PROBE_TIMEOUT,
            "Pi 模型与命令目录查询超时",
        )
        .await?;
        let commands_data = rpc_request(
            &mut channel,
            json!({ "type": "get_commands" }),
            CATALOG_PROBE_TIMEOUT,
            "Pi 模型与命令目录查询超时",
        )
        .await
        .ok();
        let (models, _) = parse_available_models(&models_data, state.as_ref(), &custom_models);
        let slash_commands = parse_commands(commands_data.as_ref());
        Ok::<ProviderCatalog, String>(ProviderCatalog {
            models,
            slash_commands,
        })
    })
    .await;

    channel.close().await;

    match result {
        Ok(inner) => inner,
        Err(_) => Err("Pi 模型与命令目录查询超时".into()),
    }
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
            "Pi 进程已退出",
            timeout_message,
            |event| {
                if event["type"] == "response" && event["id"].as_str() == Some(&id) {
                    if event["success"] != true {
                        let message = event["error"].as_str().unwrap_or("Pi RPC 请求失败");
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

/// Parses `get_available_models` and optional `get_state` payloads into Pamu `ModelInfo` items
/// plus raw `(provider, model_id)` pairs, appending deduplicated instance `custom_models`.
pub(crate) fn parse_available_models(
    data: &Value,
    state: Option<&Value>,
    custom_models: &[String],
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
            let Some(provider) = entry
                .get("provider")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
            else {
                continue;
            };
            let Some(model_id) = entry
                .get("id")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
            else {
                continue;
            };
            let full_id = format!("{provider}/{model_id}");
            if !seen.insert(full_id.to_ascii_lowercase()) {
                continue;
            }
            reported.push(ReportedModel {
                provider: provider.to_string(),
                model_id: model_id.to_string(),
            });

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
            let default_effort = if active_provider == Some(provider) && active_id == Some(model_id)
            {
                active_thinking.and_then(|level| clamp_thinking_level(level, &effort_levels))
            } else {
                None
            };

            let context_window = entry
                .get("contextWindow")
                .or_else(|| entry.get("context_window"))
                .and_then(Value::as_u64)
                .filter(|value| *value > 0);
            models.push(ModelInfo {
                id: full_id,
                display_name,
                description,
                supports_vision,
                effort_levels,
                default_effort,
                context_window,
            });
        }
    }

    for raw_custom in custom_models {
        let trimmed = raw_custom.trim();
        if trimmed.is_empty()
            || trimmed.eq_ignore_ascii_case("default")
            || !seen.insert(trimmed.to_ascii_lowercase())
        {
            continue;
        }
        models.push(ModelInfo {
            id: trimmed.to_string(),
            display_name: trimmed.to_string(),
            description: None,
            supports_vision: false,
            effort_levels: Vec::new(),
            default_effort: None,
            context_window: None,
        });
    }

    (models, reported)
}

/// Resolves a Pamu model slug (`{provider}/{modelId}`) into `(provider, modelId)` by matching
/// exact reported pairs first so slashes inside either provider or model ID stay intact.
pub(crate) fn resolve_model_slug(
    slug: &str,
    reported: &[ReportedModel],
) -> Option<(String, String)> {
    let trimmed = slug.trim();
    if trimmed.is_empty() {
        return None;
    }
    for candidate in reported {
        if trimmed.len() == candidate.provider.len() + 1 + candidate.model_id.len()
            && trimmed.starts_with(&candidate.provider)
            && trimmed.as_bytes().get(candidate.provider.len()) == Some(&b'/')
            && trimmed.ends_with(&candidate.model_id)
        {
            return Some((candidate.provider.clone(), candidate.model_id.clone()));
        }
    }
    let (provider, model_id) = trimmed.split_once('/')?;
    if provider.is_empty() || model_id.is_empty() {
        return None;
    }
    Some((provider.to_string(), model_id.to_string()))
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
    PI_THINKING_LEVELS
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
    if available.is_empty() {
        return None;
    }
    let normalized = requested.trim().to_ascii_lowercase();
    let requested_idx = PI_THINKING_LEVELS.iter().position(|&l| l == normalized)?;
    if available.iter().any(|l| l == &normalized) {
        return Some(normalized);
    }
    for &higher in &PI_THINKING_LEVELS[requested_idx + 1..] {
        if available.iter().any(|l| l == higher) {
            return Some(higher.to_string());
        }
    }
    for &lower in PI_THINKING_LEVELS[..requested_idx].iter().rev() {
        if available.iter().any(|l| l == lower) {
            return Some(lower.to_string());
        }
    }
    available.first().cloned()
}
