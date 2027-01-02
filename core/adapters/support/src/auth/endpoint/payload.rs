//! Model list payload normalization, non-chat endpoint filtering, conservative capability
//! extraction (vision, tools, thinking/effort, context window), and pagination cursor extraction.

use std::collections::HashSet;

use pamu_provider_api::ModelInfo;
use serde_json::Value;

use crate::reasoning::{CANONICAL_REASONING_EFFORTS, normalize_reasoning_effort};

use super::resolve::ApiEndpointError;

/// Upper bound on models extracted across one discovery probe within the 2 MiB response cap.
pub(crate) const MAX_API_DISCOVERED_MODELS: usize = 2_000;

/// Maximum number of paginated model-list pages fetched within one probe.
pub(crate) const MAX_API_MODEL_PAGES: usize = 10;

/// Non-chat type/mode/task labels reported by model-catalog APIs.
const NON_CHAT_TYPE_LABELS: &[&str] = &[
    "image",
    "image_generation",
    "image-generation",
    "text-to-image",
    "text_to_image",
    "img2img",
    "video",
    "video_generation",
    "video-generation",
    "text-to-video",
    "text_to_video",
    "embedding",
    "embeddings",
    "text-embedding",
    "text_embedding",
    "rerank",
    "reranker",
    "reranking",
    "audio",
    "tts",
    "asr",
    "stt",
    "speech",
    "transcription",
    "audio_transcription",
    "audio_speech",
    "text-to-speech",
    "speech-to-text",
    "music",
    "moderation",
    "moderations",
];

/// Exact model-ID tokens (split on `-`, `_`, `.`, `:`, `/`) that uniquely identify non-chat models.
const NON_CHAT_ID_TOKENS: &[&str] = &[
    "embed",
    "embedding",
    "embeddings",
    "rerank",
    "reranker",
    "reranking",
    "imagen",
    "flux",
    "sdxl",
    "midjourney",
    "ideogram",
    "recraft",
    "cogview",
    "kolors",
    "wanx",
    "seedream",
    "jimeng",
    "txt2img",
    "img2img",
    "sora",
    "veo",
    "cogvideo",
    "cogvideox",
    "kling",
    "runway",
    "pika",
    "vidu",
    "seedance",
    "pixverse",
    "t2v",
    "i2v",
    "t2i",
    "whisper",
    "tts",
    "asr",
    "stt",
    "transcribe",
    "transcription",
    "moderation",
    "moderations",
    "cosyvoice",
    "paraformer",
    "sensevoice",
    "suno",
    "udio",
    "lyria",
];

/// Hyphenated non-chat model family substrings matched on the lowercased model slug.
const NON_CHAT_SLUG_PATTERNS: &[&str] = &[
    "dall-e",
    "gpt-image",
    "qwen-image",
    "hunyuan-image",
    "kling-image",
    "grok-2-image",
    "grok-imagine",
    "stable-diffusion",
    "text-to-image",
    "image-gen",
    "image-generation",
    "image-preview",
    "text-to-video",
    "image-to-video",
    "video-gen",
    "hunyuan-video",
    "minimax-video",
    "hailuo-video",
    "grok-video",
    "bge-m3",
    "bge-large",
    "bge-base",
    "bge-small",
    "fish-speech",
    "text-to-speech",
    "speech-to-text",
];

/// Extracts the next Anthropic pagination cursor when `has_more` is true and `last_id` is non-empty.
pub(super) fn extract_anthropic_next_cursor(payload: &Value) -> Option<String> {
    if payload.get("has_more").and_then(Value::as_bool) != Some(true) {
        return None;
    }
    payload
        .get("last_id")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|id| !id.is_empty())
        .map(str::to_string)
}

/// Parses one `/models` JSON page and appends normalized unique chat models into `models`,
/// returning the count of newly inserted entries while enforcing `MAX_API_DISCOVERED_MODELS`.
pub(super) fn append_models_from_payload(
    payload: &Value,
    model_prefix: Option<&str>,
    models: &mut Vec<ModelInfo>,
    seen: &mut HashSet<String>,
) -> Result<usize, ApiEndpointError> {
    let entries = payload
        .get("data")
        .and_then(Value::as_array)
        .or_else(|| payload.get("models").and_then(Value::as_array))
        .ok_or(ApiEndpointError::UnexpectedResponse)?;

    let before = models.len();
    for entry in entries {
        if models.len() >= MAX_API_DISCOVERED_MODELS {
            break;
        }
        let Some(raw_id) = entry
            .get("id")
            .or_else(|| entry.get("model"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|id| !id.is_empty())
        else {
            continue;
        };
        if is_non_chat_model(entry, raw_id) {
            continue;
        }
        let id = match model_prefix {
            Some(prefix) if !has_model_prefix(raw_id, prefix) => format!("{prefix}/{raw_id}"),
            _ => raw_id.to_string(),
        };
        if !seen.insert(id.to_ascii_lowercase()) {
            continue;
        }
        models.push(build_model_info(entry, id));
    }
    Ok(models.len() - before)
}

/// Reports whether `raw_id` already starts with `<prefix>/` (case-insensitive) so composite
/// provider model IDs (such as OpenRouter `anthropic/claude-3.7-sonnet`) still receive `<prefix>/`.
fn has_model_prefix(raw_id: &str, prefix: &str) -> bool {
    raw_id.len() > prefix.len()
        && raw_id.as_bytes().get(prefix.len()) == Some(&b'/')
        && raw_id[..prefix.len()].eq_ignore_ascii_case(prefix)
}

/// Normalizes a single `/models` JSON object into a conservative `ModelInfo` record.
fn build_model_info(entry: &Value, id: String) -> ModelInfo {
    let display_name = entry
        .get("display_name")
        .or_else(|| entry.get("displayName"))
        .or_else(|| entry.get("name"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|name| !name.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| id.clone());
    let description = entry
        .get("description")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|desc| !desc.is_empty())
        .map(str::to_string);
    let (effort_levels, default_effort) = extract_effort_capabilities(entry);
    ModelInfo {
        id,
        display_name,
        description,
        supports_vision: extract_supports_vision(entry),
        supports_tools: extract_supports_tools(entry),
        effort_levels,
        default_effort,
        context_window: extract_context_window(entry),
    }
}

/// Reports whether a model catalog entry represents a non-chat endpoint (image/video generation,
/// embeddings, reranking, audio TTS/ASR, or moderation) via structured metadata or ID conventions.
pub(super) fn is_non_chat_model(entry: &Value, raw_id: &str) -> bool {
    for key in [
        "type",
        "mode",
        "endpoint_type",
        "model_type",
        "task",
        "category",
    ] {
        if let Some(label) = entry.get(key).and_then(Value::as_str).map(str::trim) {
            let lower = label.to_ascii_lowercase();
            if NON_CHAT_TYPE_LABELS.contains(&lower.as_str()) {
                return true;
            }
        }
    }

    if let Some(endpoints) = entry
        .get("endpoints")
        .or_else(|| entry.get("supported_endpoints"))
        .and_then(Value::as_array)
        && !endpoints.is_empty()
    {
        let has_chat_endpoint = endpoints.iter().filter_map(Value::as_str).any(|ep| {
            let lower = ep.to_ascii_lowercase();
            !lower.contains("embedding")
                && (lower.contains("chat")
                    || lower.contains("messages")
                    || lower.contains("responses")
                    || lower.contains("completions"))
        });
        if !has_chat_endpoint {
            return true;
        }
    }

    if let Some(outputs) = entry
        .get("architecture")
        .and_then(|arch| arch.get("output_modalities"))
        .or_else(|| entry.get("output_modalities"))
        .and_then(Value::as_array)
        && !outputs.is_empty()
        && !outputs
            .iter()
            .filter_map(Value::as_str)
            .any(|m| m.eq_ignore_ascii_case("text"))
    {
        return true;
    }

    if let Some(caps) = entry.get("capabilities").and_then(Value::as_array) {
        let has_embedding = caps
            .iter()
            .filter_map(Value::as_str)
            .any(|c| c.eq_ignore_ascii_case("embedding"));
        let has_completion = caps
            .iter()
            .filter_map(Value::as_str)
            .any(|c| c.eq_ignore_ascii_case("completion") || c.eq_ignore_ascii_case("chat"));
        if has_embedding && !has_completion {
            return true;
        }
    }

    is_non_chat_model_id(raw_id)
}

/// Reports whether a model identifier unambiguously identifies a non-chat model family.
pub(super) fn is_non_chat_model_id(raw_id: &str) -> bool {
    let slug = raw_id
        .rsplit('/')
        .next()
        .unwrap_or(raw_id)
        .trim()
        .to_ascii_lowercase();
    if slug.is_empty() {
        return false;
    }
    if slug.ends_with("-image") || NON_CHAT_SLUG_PATTERNS.iter().any(|p| slug.contains(p)) {
        return true;
    }
    slug.split(|ch: char| !ch.is_ascii_alphanumeric())
        .filter(|tok| !tok.is_empty())
        .any(|tok| NON_CHAT_ID_TOKENS.contains(&tok))
}

/// Conservatively extracts a positive context-window token count from standard model fields.
pub(super) fn extract_context_window(entry: &Value) -> Option<u64> {
    [
        entry.get("context_window"),
        entry.get("contextWindow"),
        entry.get("context_length"),
        entry.get("max_context_tokens"),
        entry.get("max_input_tokens"),
        entry.get("maxInputTokens"),
        entry.get("input_token_limit"),
        entry.get("inputTokenLimit"),
        entry
            .get("top_provider")
            .and_then(|v| v.get("context_length")),
        entry.get("limit").and_then(|v| v.get("context")),
    ]
    .into_iter()
    .flatten()
    .find_map(Value::as_u64)
    .filter(|val| *val > 0)
}

/// Reads an explicit boolean capability flag encoded as `true`/`false` or `{ "supported": bool }`.
fn capability_flag(value: Option<&Value>) -> Option<bool> {
    match value? {
        Value::Bool(flag) => Some(*flag),
        Value::Object(map) => map.get("supported").and_then(Value::as_bool),
        _ => None,
    }
}

/// Checks whether an optional JSON string array contains any target value (case-insensitive).
fn string_array_contains_any(value: Option<&Value>, targets: &[&str]) -> bool {
    value.and_then(Value::as_array).is_some_and(|items| {
        items.iter().filter_map(Value::as_str).any(|item| {
            targets
                .iter()
                .any(|target| item.eq_ignore_ascii_case(target))
        })
    })
}

/// Conservatively extracts vision capability strictly from explicit structured metadata.
pub(super) fn extract_supports_vision(entry: &Value) -> bool {
    let direct_flags = [
        entry.get("supports_vision"),
        entry.get("supportsVision"),
        entry.get("vision"),
    ];
    if direct_flags
        .into_iter()
        .any(|v| capability_flag(v) == Some(true))
    {
        return true;
    }

    if let Some(caps) = entry.get("capabilities") {
        let cap_flags = [
            caps.get("vision"),
            caps.get("image"),
            caps.get("image_input"),
            caps.get("multimodal"),
        ];
        if cap_flags
            .into_iter()
            .any(|v| capability_flag(v) == Some(true))
            || string_array_contains_any(Some(caps), &["vision", "image"])
            || string_array_contains_any(caps.get("input"), &["image", "vision"])
        {
            return true;
        }
    }

    let modality_arrays = [
        entry.get("input_modalities"),
        entry.get("inputModalities"),
        entry.get("modalities"),
        entry
            .get("architecture")
            .and_then(|arch| arch.get("input_modalities")),
    ];
    if modality_arrays
        .into_iter()
        .any(|arr| string_array_contains_any(arr, &["image", "vision"]))
    {
        return true;
    }

    entry
        .get("architecture")
        .and_then(|arch| arch.get("modality"))
        .and_then(Value::as_str)
        .is_some_and(|modality| {
            let input_side = modality.split("->").next().unwrap_or(modality);
            input_side.to_ascii_lowercase().contains("image")
        })
}

/// Conservatively extracts tool-calling support strictly from explicit structured metadata.
pub(super) fn extract_supports_tools(entry: &Value) -> Option<bool> {
    let direct_keys = [
        entry.get("supports_tools"),
        entry.get("supportsTools"),
        entry.get("supports_function_calling"),
        entry.get("supportsFunctionCalling"),
        entry.get("tool_call"),
    ];
    for candidate in direct_keys {
        if let Some(flag) = capability_flag(candidate) {
            return Some(flag);
        }
    }

    if let Some(caps) = entry.get("capabilities") {
        for key in ["tools", "tool_use", "function_calling"] {
            if let Some(flag) = capability_flag(caps.get(key)) {
                return Some(flag);
            }
        }
    }

    if string_array_contains_any(entry.get("supported_parameters"), &["tools", "tool_choice"]) {
        return Some(true);
    }

    None
}

/// Conservatively extracts reasoning/thinking effort levels and default effort from official
/// capability metadata without fabricating levels for models lacking thinking signals.
pub(super) fn extract_effort_capabilities(entry: &Value) -> (Vec<String>, Option<String>) {
    let mut levels = extract_anthropic_effort_levels(entry);
    if levels.is_empty() {
        levels = extract_explicit_effort_array(entry);
    }
    if levels.is_empty() && has_explicit_thinking_support(entry) {
        levels = vec!["low".into(), "medium".into(), "high".into()];
    }
    if levels.is_empty() {
        return (Vec::new(), None);
    }

    let explicit_default = [
        entry.get("default_effort"),
        entry.get("defaultEffort"),
        entry.get("default_reasoning_effort"),
        entry.get("defaultReasoningEffort"),
    ]
    .into_iter()
    .flatten()
    .find_map(Value::as_str)
    .and_then(|raw| normalize_reasoning_effort(Some(raw)))
    .filter(|level| levels.contains(level));

    let default_effort = explicit_default.or_else(|| {
        if levels.iter().any(|lvl| lvl == "medium") {
            Some("medium".to_string())
        } else {
            levels.first().cloned()
        }
    });
    (levels, default_effort)
}

/// Extracts supported canonical levels from Anthropic's `capabilities.effort` metadata object.
fn extract_anthropic_effort_levels(entry: &Value) -> Vec<String> {
    let Some(effort_obj) = entry
        .get("capabilities")
        .and_then(|caps| caps.get("effort"))
        .and_then(Value::as_object)
    else {
        return Vec::new();
    };
    if effort_obj.get("supported").and_then(Value::as_bool) == Some(false) {
        return Vec::new();
    }
    CANONICAL_REASONING_EFFORTS
        .iter()
        .filter(|&&level| capability_flag(effort_obj.get(level)) == Some(true))
        .map(|&level| level.to_string())
        .collect()
}

/// Extracts explicit reasoning effort lists from OpenAI-style array fields.
fn extract_explicit_effort_array(entry: &Value) -> Vec<String> {
    let Some(items) = [
        entry.get("supported_reasoning_efforts"),
        entry.get("supportedReasoningEfforts"),
        entry.get("reasoning_efforts"),
        entry.get("reasoningEfforts"),
        entry.get("effort_levels"),
        entry.get("effortLevels"),
    ]
    .into_iter()
    .flatten()
    .find_map(Value::as_array) else {
        return Vec::new();
    };

    let mut out = Vec::new();
    for item in items {
        let raw = item.as_str().or_else(|| {
            item.get("reasoning_effort")
                .or_else(|| item.get("reasoningEffort"))
                .or_else(|| item.get("id"))
                .or_else(|| item.get("value"))
                .and_then(Value::as_str)
        });
        if let Some(level) = normalize_reasoning_effort(raw)
            && !out.contains(&level)
        {
            out.push(level);
        }
    }
    out
}

/// Reports whether explicit structured metadata declares thinking or reasoning support.
fn has_explicit_thinking_support(entry: &Value) -> bool {
    let direct_flags = [
        entry.get("thinking"),
        entry.get("supports_thinking"),
        entry.get("supportsThinking"),
        entry.get("supports_reasoning"),
        entry.get("supportsReasoning"),
        entry.get("reasoning"),
    ];
    if direct_flags
        .into_iter()
        .any(|v| capability_flag(v) == Some(true))
    {
        return true;
    }

    if let Some(caps) = entry.get("capabilities")
        && (capability_flag(caps.get("thinking")) == Some(true)
            || capability_flag(caps.get("reasoning")) == Some(true)
            || string_array_contains_any(Some(caps), &["thinking", "reasoning"]))
    {
        return true;
    }

    string_array_contains_any(
        entry.get("supported_parameters"),
        &["reasoning", "include_reasoning"],
    )
}
