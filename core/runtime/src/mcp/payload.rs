//! Structured MCP tool response builders, 8 KiB UTF-8 safe receipt budgeting, and
//! scrubbed error mapping ensuring zero dead `pamu://` links or secret leakage.

use rmcp::model::{CallToolResponse, CallToolResult, ContentBlock};
use serde_json::{Map, Value, json};

use crate::{RuntimeError, mcp::config::MCP_INSPECT_MAX_BYTES};

/// Result alias boxing `CallToolResponse` on error paths to keep stack frames compact.
pub(crate) type ToolResult<T> = Result<T, Box<CallToolResponse>>;

/// Recursively scrubs registered secret values from all string leaves inside `value`.
fn redact_json_value(value: &mut Value) {
    match value {
        Value::String(text) => {
            *text = crate::redaction::redact_secrets(text);
        }
        Value::Array(items) => {
            for item in items.iter_mut() {
                redact_json_value(item);
            }
        }
        Value::Object(map) => {
            for val in map.values_mut() {
                redact_json_value(val);
            }
        }
        Value::Null | Value::Bool(_) | Value::Number(_) => {}
    }
}

/// Builds a successful JSON-encoded `CallToolResponse` strictly scrubbed of secrets.
pub(crate) fn tool_ok_json(mut payload: Value) -> CallToolResponse {
    redact_json_value(&mut payload);
    let text = serde_json::to_string(&payload).unwrap_or_else(|_| "{}".to_string());
    CallToolResult::success(vec![ContentBlock::text(text)]).into()
}

/// Builds a boxed tool-level error `CallToolResponse` for ergonomic `?` propagation.
pub(crate) fn tool_err(
    error_code: &'static str,
    message: impl Into<String>,
    extra: Option<Map<String, Value>>,
) -> Box<CallToolResponse> {
    Box::new(tool_err_json(error_code, message, extra))
}

/// Maps a `RuntimeError` into a boxed tool-level error response for ergonomic `?` propagation.
pub(crate) fn runtime_err(err: &RuntimeError) -> Box<CallToolResponse> {
    Box::new(runtime_err_response(err))
}

/// Builds a tool-level error `CallToolResponse` carrying a stable `error_code` and concise message.
pub(crate) fn tool_err_json(
    error_code: &'static str,
    message: impl Into<String>,
    extra: Option<Map<String, Value>>,
) -> CallToolResponse {
    let scrubbed = crate::redaction::redact_secrets(&message.into());
    let mut obj = Map::new();
    obj.insert("error_code".to_string(), Value::String(error_code.into()));
    obj.insert("message".to_string(), Value::String(scrubbed));
    if let Some(extra_fields) = extra {
        for (k, mut v) in extra_fields {
            redact_json_value(&mut v);
            obj.entry(k).or_insert(v);
        }
    }
    let text = serde_json::to_string(&Value::Object(obj)).unwrap_or_else(|_| {
        json!({ "error_code": error_code, "message": "tool error" }).to_string()
    });
    CallToolResult::error(vec![ContentBlock::text(text)]).into()
}

/// Maps a `RuntimeError` onto a stable MCP tool-level error code and scrubbed summary.
pub(crate) fn runtime_err_response(err: &RuntimeError) -> CallToolResponse {
    let code = match err {
        RuntimeError::Core(crate::RuntimeCoreError::ThreadNotFound) => "thread_not_found",
        RuntimeError::Core(crate::RuntimeCoreError::WorkspaceNotFound) => "workspace_not_found",
        RuntimeError::Core(crate::RuntimeCoreError::ArchivedThreadReadOnly) => {
            "archived_thread_read_only"
        }
        RuntimeError::Core(
            crate::RuntimeCoreError::TurnInProgress | crate::RuntimeCoreError::CommandConflict,
        ) => "thread_busy",
        RuntimeError::Core(crate::RuntimeCoreError::TurnNotActive) => "turn_not_active",
        RuntimeError::Core(crate::RuntimeCoreError::TurnItemNotFound) => "turn_item_not_found",
        RuntimeError::Core(
            crate::RuntimeCoreError::ProviderInstanceNotFound(_)
            | crate::RuntimeCoreError::ProviderInstanceDisabled(_)
            | crate::RuntimeCoreError::ProviderInstanceDeleted(_)
            | crate::RuntimeCoreError::UnknownProvider(_),
        ) => "agent_unavailable",
        RuntimeError::Core(crate::RuntimeCoreError::ShuttingDown) => "runtime_shutting_down",
        RuntimeError::Worktree(_) => "worktree_error",
        _ => "runtime_error",
    };
    tool_err_json(code, err.summary().to_string(), None)
}

/// Truncates `text` to at most `max_bytes` UTF-8 bytes without splitting multi-byte codepoints,
/// returning `(prefix, was_truncated)`.
pub(crate) fn truncate_utf8_bytes(text: &str, max_bytes: usize) -> (String, bool) {
    if text.len() <= max_bytes {
        return (text.to_string(), false);
    }
    let mut end = max_bytes;
    while end > 0 && !text.is_char_boundary(end) {
        end -= 1;
    }
    (text[..end].to_string(), true)
}

/// Enforces the `<= MCP_INSPECT_MAX_BYTES` (8 KiB) serialized JSON receipt budget on a mutable
/// JSON object by trimming a designated large text field (`text_field`) and marking `truncated: true`.
pub(crate) fn fit_json_object_to_budget(
    obj: &mut Map<String, Value>,
    text_field: &str,
    max_bytes: usize,
) -> bool {
    obj.entry("truncated".to_string())
        .or_insert(Value::Bool(false));
    let encoded_len = serialized_len(obj);
    if encoded_len <= max_bytes {
        return false;
    }
    obj.insert("truncated".to_string(), Value::Bool(true));
    if let Some(raw_text) = obj
        .get(text_field)
        .and_then(Value::as_str)
        .map(str::to_string)
    {
        let mut high = raw_text.len();
        let mut low = 0usize;
        let mut best = String::new();
        while low <= high {
            let mid = low + (high - low) / 2;
            let (candidate, _) = truncate_utf8_bytes(&raw_text, mid);
            obj.insert(text_field.to_string(), Value::String(candidate.clone()));
            if serialized_len(obj) <= max_bytes {
                best = candidate;
                low = mid + 1;
            } else if mid == 0 {
                break;
            } else {
                high = mid - 1;
            }
        }
        obj.insert(text_field.to_string(), Value::String(best));
    }
    true
}

/// Enforces the `<= MCP_INSPECT_MAX_BYTES` (8 KiB) budget on a list payload containing `array_key`,
/// preserving existing pagination metadata (if present) and keeping `count_key` synced.
pub(crate) fn fit_bounded_list_payload(
    obj: &mut Map<String, Value>,
    array_key: &str,
    count_key: Option<&str>,
) {
    if serialized_len(obj) <= MCP_INSPECT_MAX_BYTES {
        return;
    }
    obj.insert("truncated".to_string(), Value::Bool(true));
    shrink_and_pop_array_to_budget(obj, array_key, count_key);
}

/// Shrinks text fields inside `obj[array_key]` and pops trailing elements until `<= 8 KiB`.
fn shrink_and_pop_array_to_budget(
    obj: &mut Map<String, Value>,
    array_key: &str,
    count_key: Option<&str>,
) {
    // Pass 1: progressively tighten text previews and path lists inside array entries.
    for cap in [2048usize, 1024, 512, 256, 128, 64] {
        if serialized_len(obj) <= MCP_INSPECT_MAX_BYTES {
            break;
        }
        if let Some(Value::Array(items)) = obj.get_mut(array_key) {
            for item in items.iter_mut() {
                shrink_item_text_fields(item, cap);
            }
        }
    }

    // Pass 2: trim trailing entries until the serialized receipt fits cleanly inside 8 KiB.
    while serialized_len(obj) > MCP_INSPECT_MAX_BYTES {
        let popped = obj
            .get_mut(array_key)
            .and_then(Value::as_array_mut)
            .and_then(Vec::pop)
            .is_some();
        if !popped {
            break;
        }
    }

    if let Some(count_field) = count_key
        && let Some(Value::Array(items)) = obj.get(array_key)
    {
        obj.insert(count_field.to_string(), Value::from(items.len() as u64));
    }
}

/// Shrinks large string fields and `file_paths` lists on one inspect entry object to `max_bytes`.
fn shrink_item_text_fields(item: &mut Value, max_bytes: usize) {
    let Some(map) = item.as_object_mut() else {
        return;
    };
    let mut any_truncated = false;
    for key in [
        "response", "prompt", "text", "output", "result", "error", "message", "url", "title",
        "source", "branch", "path",
    ] {
        if let Some(Value::String(text)) = map.get_mut(key) {
            let (trimmed, was_cut) = truncate_utf8_bytes(text, max_bytes);
            if was_cut {
                *text = trimmed;
                any_truncated = true;
            }
        }
    }
    if let Some(Value::Array(paths)) = map.get_mut("file_paths") {
        let max_paths = (max_bytes / 64).max(1);
        if paths.len() > max_paths {
            paths.truncate(max_paths);
            any_truncated = true;
        }
        for path_val in paths.iter_mut() {
            if let Value::String(text) = path_val {
                let (trimmed, was_cut) = truncate_utf8_bytes(text, max_bytes.min(128));
                if was_cut {
                    *text = trimmed;
                    any_truncated = true;
                }
            }
        }
    }
    if any_truncated {
        map.insert("truncated".to_string(), Value::Bool(true));
    }
}

/// Returns the UTF-8 serialized JSON byte length of `obj`.
pub(crate) fn serialized_len(obj: &Map<String, Value>) -> usize {
    serde_json::to_vec(obj).map_or(usize::MAX, |bytes| bytes.len())
}
