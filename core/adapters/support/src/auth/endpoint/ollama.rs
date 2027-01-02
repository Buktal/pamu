//! Native local loopback Ollama model discovery (`/api/tags`) and bounded concurrent capability
//! extraction (`/api/show`) for context window, vision, tool calling, and thinking metadata.

use std::{
    collections::{HashMap, HashSet},
    time::Duration,
};

use futures_util::stream::{self, StreamExt};
use pamu_platform::http::is_loopback_url;
use pamu_provider_api::ModelInfo;
use reqwest::Client;
use serde_json::{Value, json};
use tokio::time::Instant;
use url::Url;

use super::{
    payload::{MAX_API_DISCOVERED_MODELS, is_non_chat_model_id},
    probe::remaining_until,
    resolve::is_version_segment,
    security::{build_probe_http_client, read_bounded_probe_body},
};

/// Maximum concurrent `/api/show` requests fanned out against a local loopback Ollama server.
pub(crate) const OLLAMA_SHOW_MAX_CONCURRENCY: usize = 4;

/// Upper bound on models inspected via `/api/show` during one local Ollama catalog probe.
pub(crate) const OLLAMA_SHOW_MAX_MODELS: usize = 64;

/// Per-model timeout cap for a single local `/api/show` request.
const OLLAMA_SHOW_PER_MODEL_TIMEOUT: Duration = Duration::from_secs(3);

/// Short timeout for opportunistic loopback `/api/tags` detection so non-Ollama endpoints return quickly.
const OLLAMA_TAGS_CONNECT_TIMEOUT: Duration = Duration::from_millis(500);

/// Minimal model descriptor parsed from Ollama's `GET /api/tags`.
#[derive(Clone, Debug)]
struct OllamaTagEntry {
    raw_name: String,
    families: Vec<String>,
}

/// Capabilities extracted from Ollama's `POST /api/show`.
#[derive(Clone, Debug, Default)]
struct OllamaShowMetadata {
    is_embedding_only: bool,
    context_window: Option<u64>,
    supports_vision: bool,
    supports_tools: Option<bool>,
    supports_thinking: bool,
}

/// Builds a local loopback Ollama endpoint URL (`/api/tags` or `/api/show`) by stripping any
/// trailing `/models` or `/v{N}` segment from `base_url`; returns `None` for non-loopback hosts.
pub(super) fn build_ollama_api_url(base_url: &Url, api_suffix: &str) -> Option<Url> {
    if !is_loopback_url(base_url) {
        return None;
    }
    let trimmed = base_url.path().trim_end_matches('/');
    let without_models = trimmed.strip_suffix("/models").unwrap_or(trimmed);
    let root_prefix = match without_models.rsplit_once('/') {
        Some((head, seg)) if is_version_segment(seg) => head,
        _ => without_models,
    };
    let next_path = if root_prefix.is_empty() {
        api_suffix.to_string()
    } else {
        format!("{root_prefix}{api_suffix}")
    };
    let mut url = base_url.clone();
    url.set_path(&next_path);
    url.set_query(None);
    url.set_fragment(None);
    Some(url)
}

/// Opportunistically enriches already-discovered loopback models using native Ollama `/api/tags`
/// and bounded concurrent `/api/show` probes; leaves `models` untouched when host is not Ollama.
pub(super) async fn enrich_loopback_models_with_ollama(
    base_url: &Url,
    model_prefix: Option<&str>,
    models: &mut Vec<ModelInfo>,
    deadline: Instant,
) {
    let Some(tags_url) = build_ollama_api_url(base_url, "/api/tags") else {
        return;
    };
    let Some(show_url) = build_ollama_api_url(base_url, "/api/show") else {
        return;
    };
    let Ok(client) = build_probe_http_client(&tags_url, OLLAMA_TAGS_CONNECT_TIMEOUT) else {
        return;
    };
    let Some((tags, _)) = fetch_ollama_tags(&client, &tags_url, deadline).await else {
        return;
    };

    let tag_map: HashMap<String, OllamaTagEntry> = tags
        .into_iter()
        .map(|entry| (entry.raw_name.to_ascii_lowercase(), entry))
        .collect();
    if tag_map.is_empty() {
        return;
    }

    let targets: Vec<OllamaTagEntry> = models
        .iter()
        .filter_map(|model| {
            let raw_key = strip_model_prefix(&model.id, model_prefix).to_ascii_lowercase();
            tag_map.get(&raw_key).cloned()
        })
        .take(OLLAMA_SHOW_MAX_MODELS)
        .collect();
    if targets.is_empty() {
        return;
    }

    let show_map = probe_ollama_show_batch(&client, &show_url, targets, deadline).await;
    models.retain_mut(|model| {
        let raw_key = strip_model_prefix(&model.id, model_prefix).to_ascii_lowercase();
        let Some(meta) = show_map.get(&raw_key) else {
            return true;
        };
        if meta.is_embedding_only {
            return false;
        }
        apply_ollama_metadata(model, meta);
        true
    });
}

/// Discovers models directly from a loopback Ollama server via `/api/tags` and optional bounded
/// concurrent `/api/show` probing when standard `/v1/models` paths are unavailable (404/405),
/// returning both discovered models and the `/api/tags` TTFB in milliseconds.
pub(super) async fn discover_loopback_ollama_models(
    base_url: &Url,
    model_prefix: Option<&str>,
    enrich_show: bool,
    deadline: Instant,
) -> Option<(Vec<ModelInfo>, u64)> {
    let tags_url = build_ollama_api_url(base_url, "/api/tags")?;
    let show_url = build_ollama_api_url(base_url, "/api/show")?;
    let client = build_probe_http_client(&tags_url, OLLAMA_TAGS_CONNECT_TIMEOUT).ok()?;
    let (tags, ttfb_ms) = fetch_ollama_tags(&client, &tags_url, deadline).await?;

    let show_map = if enrich_show {
        let targets: Vec<OllamaTagEntry> =
            tags.iter().take(OLLAMA_SHOW_MAX_MODELS).cloned().collect();
        probe_ollama_show_batch(&client, &show_url, targets, deadline).await
    } else {
        HashMap::new()
    };

    let mut models = Vec::with_capacity(tags.len().min(MAX_API_DISCOVERED_MODELS));
    for tag in tags {
        if models.len() >= MAX_API_DISCOVERED_MODELS {
            break;
        }
        let key = tag.raw_name.to_ascii_lowercase();
        let meta = show_map.get(&key);
        if meta.is_some_and(|m| m.is_embedding_only) {
            continue;
        }
        let id = match model_prefix {
            Some(prefix) if !tag.raw_name.contains('/') => format!("{prefix}/{}", tag.raw_name),
            _ => tag.raw_name.clone(),
        };
        let mut info = ModelInfo {
            id: id.clone(),
            display_name: id,
            description: None,
            supports_vision: has_vision_family(&tag.families),
            supports_tools: None,
            effort_levels: Vec::new(),
            default_effort: None,
            context_window: None,
        };
        if let Some(meta) = meta {
            apply_ollama_metadata(&mut info, meta);
        }
        models.push(info);
    }
    Some((models, ttfb_ms))
}

/// Fetches and parses `GET /api/tags` from a local loopback Ollama server within `deadline`,
/// returning parsed tag entries paired with measured TTFB in milliseconds.
async fn fetch_ollama_tags(
    client: &Client,
    tags_url: &Url,
    deadline: Instant,
) -> Option<(Vec<OllamaTagEntry>, u64)> {
    let remaining = remaining_until(deadline).ok()?;
    let req_timeout = remaining.min(OLLAMA_TAGS_CONNECT_TIMEOUT.max(Duration::from_secs(2)));
    let started = Instant::now();
    let response = tokio::time::timeout(
        req_timeout,
        client
            .get(tags_url.clone())
            .header(reqwest::header::ACCEPT, "application/json")
            .timeout(req_timeout)
            .send(),
    )
    .await
    .ok()?
    .ok()?;
    let ttfb_ms = started.elapsed().as_millis().min(u64::MAX as u128) as u64;
    if !response.status().is_success() {
        return None;
    }
    let body = read_bounded_probe_body(response, remaining_until(deadline).ok()?)
        .await
        .ok()?;
    let payload: Value = serde_json::from_slice(&body).ok()?;
    let entries = payload.get("models")?.as_array()?;

    let mut seen = HashSet::new();
    let mut out = Vec::with_capacity(entries.len().min(MAX_API_DISCOVERED_MODELS));
    for entry in entries {
        if out.len() >= MAX_API_DISCOVERED_MODELS {
            break;
        }
        let Some(raw_name) = entry
            .get("name")
            .or_else(|| entry.get("model"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|name| !name.is_empty())
        else {
            continue;
        };
        if is_non_chat_model_id(raw_name) || !seen.insert(raw_name.to_ascii_lowercase()) {
            continue;
        }
        let families = extract_families(entry.get("details"));
        out.push(OllamaTagEntry {
            raw_name: raw_name.to_string(),
            families,
        });
    }
    Some((out, ttfb_ms))
}

/// Runs bounded concurrent `POST /api/show` probes (`<= OLLAMA_SHOW_MAX_CONCURRENCY`) within `deadline`.
async fn probe_ollama_show_batch(
    client: &Client,
    show_url: &Url,
    targets: Vec<OllamaTagEntry>,
    deadline: Instant,
) -> HashMap<String, OllamaShowMetadata> {
    stream::iter(targets)
        .map(|entry| async move {
            let meta = fetch_ollama_show(client, show_url, &entry, deadline).await?;
            Some((entry.raw_name.to_ascii_lowercase(), meta))
        })
        .buffer_unordered(OLLAMA_SHOW_MAX_CONCURRENCY)
        .filter_map(|item| async move { item })
        .collect()
        .await
}

/// Probes `POST /api/show` for a single Ollama model and extracts capability metadata.
async fn fetch_ollama_show(
    client: &Client,
    show_url: &Url,
    entry: &OllamaTagEntry,
    deadline: Instant,
) -> Option<OllamaShowMetadata> {
    let remaining = remaining_until(deadline).ok()?;
    let req_timeout = remaining.min(OLLAMA_SHOW_PER_MODEL_TIMEOUT);
    let response = tokio::time::timeout(
        req_timeout,
        client
            .post(show_url.clone())
            .header(reqwest::header::ACCEPT, "application/json")
            .json(&json!({ "model": entry.raw_name }))
            .timeout(req_timeout)
            .send(),
    )
    .await
    .ok()?
    .ok()?;
    if !response.status().is_success() {
        return None;
    }
    let body = read_bounded_probe_body(response, remaining_until(deadline).ok()?)
        .await
        .ok()?;
    let payload: Value = serde_json::from_slice(&body).ok()?;
    Some(parse_ollama_show_payload(&payload, &entry.families))
}

/// Extracts context window, vision, tool calling, thinking, and embedding-only flags from `/api/show`.
fn parse_ollama_show_payload(payload: &Value, tag_families: &[String]) -> OllamaShowMetadata {
    let capabilities: Vec<String> = payload
        .get("capabilities")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(Value::as_str)
                .map(|s| s.trim().to_ascii_lowercase())
                .filter(|s| !s.is_empty())
                .collect()
        })
        .unwrap_or_default();

    let has_cap = |name: &str| capabilities.iter().any(|cap| cap == name);
    let is_embedding_only = has_cap("embedding") && !has_cap("completion") && !has_cap("chat");

    let context_window = extract_num_ctx_parameter(payload.get("parameters"))
        .or_else(|| extract_model_info_context_length(payload.get("model_info")));

    let show_families = extract_families(payload.get("details"));
    let supports_vision = has_cap("vision")
        || has_model_info_vision(payload.get("model_info"))
        || has_vision_family(&show_families)
        || has_vision_family(tag_families);

    let supports_tools = if !capabilities.is_empty() {
        Some(has_cap("tools"))
    } else {
        payload
            .get("template")
            .and_then(Value::as_str)
            .filter(|tpl| !tpl.trim().is_empty())
            .map(|tpl| tpl.contains(".Tools") || tpl.contains(".ToolCalls"))
    };

    let supports_thinking = has_cap("thinking") || has_cap("reasoning");

    OllamaShowMetadata {
        is_embedding_only,
        context_window,
        supports_vision,
        supports_tools,
        supports_thinking,
    }
}

/// Applies non-destructive Ollama `/api/show` capabilities onto an existing `ModelInfo`.
fn apply_ollama_metadata(model: &mut ModelInfo, meta: &OllamaShowMetadata) {
    if model.context_window.is_none() {
        model.context_window = meta.context_window;
    }
    model.supports_vision |= meta.supports_vision;
    if model.supports_tools.is_none() {
        model.supports_tools = meta.supports_tools;
    }
    if meta.supports_thinking && model.effort_levels.is_empty() {
        model.effort_levels = vec!["low".into(), "medium".into(), "high".into()];
        model.default_effort = Some("medium".into());
    }
}

/// Strips a leading `"{prefix}/"` from `model_id` when `model_prefix` was applied during discovery.
fn strip_model_prefix<'a>(model_id: &'a str, model_prefix: Option<&str>) -> &'a str {
    let Some(prefix) = model_prefix else {
        return model_id;
    };
    model_id
        .strip_prefix(prefix)
        .and_then(|rest| rest.strip_prefix('/'))
        .unwrap_or(model_id)
}

/// Extracts `num_ctx <tokens>` from Ollama's whitespace-delimited `parameters` text block.
fn extract_num_ctx_parameter(parameters: Option<&Value>) -> Option<u64> {
    let text = parameters?.as_str()?;
    for line in text.lines() {
        let mut parts = line.split_whitespace();
        let Some(key) = parts.next() else {
            continue;
        };
        if key.eq_ignore_ascii_case("num_ctx")
            && let Some(val) = parts.next().and_then(|raw| raw.parse::<u64>().ok())
            && val > 0
        {
            return Some(val);
        }
    }
    None
}

/// Reads `<arch>.context_length` (or any `*.context_length` key) from Ollama's `model_info` map.
fn extract_model_info_context_length(model_info: Option<&Value>) -> Option<u64> {
    let map = model_info?.as_object()?;
    if let Some(arch) = map
        .get("general.architecture")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let key = format!("{arch}.context_length");
        if let Some(val) = map.get(&key).and_then(Value::as_u64).filter(|v| *v > 0) {
            return Some(val);
        }
    }
    map.iter().find_map(|(key, val)| {
        key.ends_with(".context_length")
            .then(|| val.as_u64())
            .flatten()
            .filter(|v| *v > 0)
    })
}

/// Reports whether Ollama's `model_info` contains vision-encoder keys.
fn has_model_info_vision(model_info: Option<&Value>) -> bool {
    let Some(map) = model_info.and_then(Value::as_object) else {
        return false;
    };
    map.keys().any(|key| {
        let lower = key.to_ascii_lowercase();
        lower.contains(".vision.") || lower.starts_with("clip.")
    })
}

/// Extracts lowercased family labels from an Ollama `details` object.
fn extract_families(details: Option<&Value>) -> Vec<String> {
    let Some(obj) = details.and_then(Value::as_object) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    if let Some(family) = obj.get("family").and_then(Value::as_str) {
        let lower = family.trim().to_ascii_lowercase();
        if !lower.is_empty() {
            out.push(lower);
        }
    }
    if let Some(items) = obj.get("families").and_then(Value::as_array) {
        for item in items.iter().filter_map(Value::as_str) {
            let lower = item.trim().to_ascii_lowercase();
            if !lower.is_empty() && !out.contains(&lower) {
                out.push(lower);
            }
        }
    }
    out
}

/// Reports whether Ollama model families include a known multimodal vision encoder family.
fn has_vision_family(families: &[String]) -> bool {
    families.iter().any(|family| {
        matches!(
            family.as_str(),
            "clip" | "mllama" | "vision" | "qwen2vl" | "qwen25vl"
        )
    })
}
