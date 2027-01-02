//! On-demand Codex model catalog discovery via `codex app-server`'s paginated `model/list` RPC.
//! Extracts model identifiers, display names, descriptions, vision capability, and reasoning
//! effort levels without fabricating unsupported slash commands.

use std::{path::PathBuf, time::Duration};

use serde_json::{Value, json};

use pamu_adapter_support::models::merge_custom_models;
use pamu_provider_api::{ModelInfo, ProviderCatalog, ProviderError, ResolvedProviderLaunch};

use crate::{
    home,
    rpc_client::{CodexRpcClient, CodexRpcError},
};

/// Default total time budget (12 s) for one standalone `codex app-server` `model/list` probe.
pub(crate) const DEFAULT_CATALOG_PROBE_TIMEOUT: Duration = Duration::from_secs(12);

/// Maximum number of `model/list` pagination pages fetched per catalog refresh.
const MAX_MODEL_LIST_PAGES: usize = 10;

/// Returns the bounded Codex `model/list` catalog probe timeout (default 12 s, max 180 s).
pub(crate) fn codex_catalog_timeout() -> Duration {
    pamu_platform::process::bounded_timeout_from_env(
        "PAMU_CODEX_CATALOG_TIMEOUT_SECS",
        DEFAULT_CATALOG_PROBE_TIMEOUT,
        Duration::from_secs(pamu_platform::process::MAX_PROBE_TIMEOUT_SECS),
    )
}

/// Queries Codex's native `model/list` RPC via a short-lived `codex app-server` subprocess.
async fn run_native_catalog_probe(
    workspace: &std::path::Path,
    launch: &ResolvedProviderLaunch,
) -> Result<ProviderCatalog, ProviderError> {
    let timeout = codex_catalog_timeout();
    let result = CodexRpcClient::run(launch, None, None, Some(workspace), timeout, async |peer| {
        let mut models = Vec::new();
        let mut cursor: Option<String> = None;
        for _ in 0..MAX_MODEL_LIST_PAGES {
            let params = match cursor.as_deref() {
                Some(token) => json!({ "cursor": token }),
                None => json!({}),
            };
            let page = peer
                .call_within("model/list", params, timeout)
                .await
                .map_err(ProviderError::Protocol)?;
            let (page_models, next_cursor) = parse_model_list_page(&page);
            models.extend(page_models);
            match next_cursor {
                Some(next) if !next.is_empty() => cursor = Some(next),
                _ => break,
            }
        }
        Ok::<ProviderCatalog, ProviderError>(ProviderCatalog {
            models,
            // Codex does not expose native interactive slash commands; do not fabricate unsupported commands.
            slash_commands: Vec::new(),
        })
    })
    .await;

    match result {
        Ok(catalog) => Ok(catalog),
        Err(CodexRpcError::Locate(err)) => Err(err.into()),
        Err(CodexRpcError::Spawn(msg)) => Err(ProviderError::ConnectionFailed(msg)),
        Err(CodexRpcError::Handshake(msg)) => Err(ProviderError::Protocol(msg)),
        Err(CodexRpcError::Inner(err)) => Err(err),
        Err(CodexRpcError::TimedOut) => Err(ProviderError::ConnectionFailed(
            "Codex model catalog lookup timed out".into(),
        )),
    }
}

/// Probes Codex's available models using the native `model/list` catalog as base and additively
/// enriching with remote `/v1/models` results when API Key mode is configured.
pub(crate) async fn run_list_catalog(
    workspace: PathBuf,
    launch: ResolvedProviderLaunch,
) -> Result<ProviderCatalog, ProviderError> {
    let custom_models = home::custom_models(&launch.spec).to_vec();
    if let Some(endpoint_result) =
        pamu_adapter_support::auth::resolve_codex_api_endpoint(&launch.runtime.environment)
    {
        let endpoint = endpoint_result.map_err(|err| err.into_provider_error())?;
        let (native_res, remote_res) = tokio::join!(
            run_native_catalog_probe(&workspace, &launch),
            pamu_adapter_support::auth::probe_api_endpoint_models(
                &endpoint,
                &launch.runtime.secret_values,
            ),
        );
        return pamu_adapter_support::models::reconcile_api_key_catalog(
            native_res,
            vec![remote_res],
            &custom_models,
            Vec::new(),
        );
    }

    let mut catalog = run_native_catalog_probe(&workspace, &launch).await?;
    merge_custom_models(&mut catalog.models, &custom_models);
    Ok(catalog)
}

/// Parses one `model/list` JSON-RPC response page into normalized `ModelInfo` items and optional next cursor.
pub(crate) fn parse_model_list_page(response: &Value) -> (Vec<ModelInfo>, Option<String>) {
    let mut models = Vec::new();
    if let Some(entries) = response.get("data").and_then(Value::as_array) {
        for entry in entries {
            if let Some(model) = parse_model_entry(entry) {
                models.push(model);
            }
        }
    }
    let next_cursor = response
        .get("nextCursor")
        .or_else(|| response.get("next_cursor"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string);
    (models, next_cursor)
}

/// Converts a single raw `model/list` JSON object into a Pamu `ModelInfo` descriptor.
fn parse_model_entry(entry: &Value) -> Option<ModelInfo> {
    let id = entry
        .get("model")
        .or_else(|| entry.get("id"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())?
        .to_string();
    let display_name = entry
        .get("displayName")
        .or_else(|| entry.get("display_name"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| id.clone());
    let description = entry
        .get("description")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);

    let supports_vision = entry
        .get("inputModalities")
        .or_else(|| entry.get("input_modalities"))
        .and_then(Value::as_array)
        .map(|modalities| {
            modalities.iter().any(|item| {
                item.as_str()
                    .is_some_and(|value| value.eq_ignore_ascii_case("image"))
            })
        })
        .or_else(|| entry.get("supportsVision").and_then(Value::as_bool))
        .unwrap_or(false);

    let effort_levels: Vec<String> = entry
        .get("supportedReasoningEfforts")
        .or_else(|| entry.get("supported_reasoning_efforts"))
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(|item| {
                    item.as_str().or_else(|| {
                        item.get("reasoningEffort")
                            .or_else(|| item.get("reasoning_effort"))
                            .and_then(Value::as_str)
                    })
                })
                .map(|value| value.trim().to_ascii_lowercase())
                .filter(|value| !value.is_empty())
                .collect()
        })
        .unwrap_or_default();

    let default_effort = entry
        .get("defaultReasoningEffort")
        .or_else(|| entry.get("default_reasoning_effort"))
        .and_then(Value::as_str)
        .map(|value| value.trim().to_ascii_lowercase())
        .filter(|value| !value.is_empty() && effort_levels.contains(value));

    let context_window = entry
        .get("contextWindow")
        .or_else(|| entry.get("context_window"))
        .or_else(|| entry.get("maxContextTokens"))
        .or_else(|| entry.get("max_context_tokens"))
        .and_then(Value::as_u64)
        .filter(|value| *value > 0);

    Some(ModelInfo {
        id,
        display_name,
        description,
        supports_vision,
        supports_tools: None,
        effort_levels,
        default_effort,
        context_window,
    })
}
