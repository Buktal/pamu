//! Antigravity-safe JSON Schema construction and validation (array `items` required, RE2-only
//! patterns, string-only enums, flattened unions without `$ref`) plus lossless inbound
//! double-quoted argument key unwrapping.

use std::sync::Arc;

use rmcp::model::JsonObject;
use serde_json::{Map, Value, json};
use thiserror::Error;

/// Structured violation detected when validating a tool input schema against Antigravity rules.
#[derive(Clone, Debug, PartialEq, Eq, Error)]
pub enum SchemaValidationError {
    #[error("root tool schema must declare type \"object\"")]
    RootMustBeObject,
    #[error("schema at {path} uses unsupported composition keyword `{keyword}`")]
    UnsupportedComposition { path: String, keyword: &'static str },
    #[error("array schema at {path} is missing a concrete `items` object schema")]
    MissingArrayItems { path: String },
    #[error("enum schema at {path} must contain only non-empty string values")]
    NonStringEnum { path: String },
    #[error("pattern at {path} uses non-RE2 regex syntax `{reason}`")]
    NonRe2Pattern { path: String, reason: &'static str },
}

/// Validates that a tool's `input_schema` satisfies Google Antigravity compatibility rules:
/// root object type, no `$ref`/`anyOf`/`oneOf`/`allOf`, every array declares an object `items`,
/// every `enum` contains only strings, and every `pattern` is RE2-safe.
pub fn validate_antigravity_tool_schema(schema: &JsonObject) -> Result<(), SchemaValidationError> {
    if schema.get("type").and_then(Value::as_str) != Some("object") {
        return Err(SchemaValidationError::RootMustBeObject);
    }
    validate_schema_node(schema, "$")
}

/// Recursively inspects one JSON Schema object node at `path`.
fn validate_schema_node(node: &JsonObject, path: &str) -> Result<(), SchemaValidationError> {
    for keyword in ["$ref", "$defs", "definitions", "anyOf", "oneOf", "allOf"] {
        if node.contains_key(keyword) {
            return Err(SchemaValidationError::UnsupportedComposition {
                path: path.to_string(),
                keyword,
            });
        }
    }

    if let Some(pattern) = node.get("pattern").and_then(Value::as_str)
        && let Some(reason) = detect_non_re2_regex_construct(pattern)
    {
        return Err(SchemaValidationError::NonRe2Pattern {
            path: path.to_string(),
            reason,
        });
    }

    if let Some(enum_val) = node.get("enum") {
        let Some(entries) = enum_val.as_array() else {
            return Err(SchemaValidationError::NonStringEnum {
                path: path.to_string(),
            });
        };
        if entries.is_empty() || !entries.iter().all(Value::is_string) {
            return Err(SchemaValidationError::NonStringEnum {
                path: path.to_string(),
            });
        }
    }

    if node.get("type").and_then(Value::as_str) == Some("array") {
        let Some(items_obj) = node.get("items").and_then(Value::as_object) else {
            return Err(SchemaValidationError::MissingArrayItems {
                path: path.to_string(),
            });
        };
        validate_schema_node(items_obj, &format!("{path}.items"))?;
    }

    if let Some(props) = node.get("properties").and_then(Value::as_object) {
        for (prop_name, prop_value) in props {
            if let Some(prop_obj) = prop_value.as_object() {
                validate_schema_node(prop_obj, &format!("{path}.properties.{prop_name}"))?;
            }
        }
    }

    Ok(())
}

/// Detects PCRE/JS regex features unsupported by RE2 (lookarounds, backreferences, possessive
/// quantifiers, and atomic groups) while skipping escaped literals and character classes.
fn detect_non_re2_regex_construct(pattern: &str) -> Option<&'static str> {
    let bytes = pattern.as_bytes();
    let mut i = 0usize;
    let mut in_char_class = false;
    while i < bytes.len() {
        let b = bytes[i];
        if b == b'\\' {
            if !in_char_class
                && let Some(&next) = bytes.get(i + 1)
                && (b'1'..=b'9').contains(&next)
            {
                return Some("backreference");
            }
            i += 2;
            continue;
        }
        if in_char_class {
            if b == b']' {
                in_char_class = false;
            }
            i += 1;
            continue;
        }
        if b == b'[' {
            in_char_class = true;
            i += 1;
            continue;
        }
        if b == b'(' && bytes.get(i + 1) == Some(&b'?') {
            match bytes.get(i + 2) {
                Some(b'=') | Some(b'!') => return Some("lookahead"),
                Some(b'>') => return Some("atomic_group"),
                Some(b'<') if matches!(bytes.get(i + 3), Some(b'=') | Some(b'!')) => {
                    return Some("lookbehind");
                }
                _ => {}
            }
        }
        if matches!(b, b'*' | b'+' | b'?' | b'}') && bytes.get(i + 1) == Some(&b'+') {
            return Some("possessive_quantifier");
        }
        i += 1;
    }
    None
}

/// Recursively unwraps JSON object argument keys wrapped in extra double quotes (such as
/// `"\"prompt\""` -> `"prompt"`) without ever clobbering an explicit unquoted sibling key.
pub fn unwrap_quoted_argument_keys(arguments: JsonObject) -> JsonObject {
    let mut normal = Map::with_capacity(arguments.len());
    let mut quoted = Vec::new();
    for (key, value) in arguments {
        let unwrapped_value = unwrap_quoted_value(value);
        if let Some(clean_key) = unwrap_single_quoted_key(&key) {
            quoted.push((clean_key, key, unwrapped_value));
        } else {
            normal.insert(key, unwrapped_value);
        }
    }
    for (clean_key, original_key, value) in quoted {
        if normal.contains_key(&clean_key) {
            normal.insert(original_key, value);
        } else {
            normal.insert(clean_key, value);
        }
    }
    normal
}

/// Recursively unwraps quoted keys inside nested objects and arrays.
fn unwrap_quoted_value(value: Value) -> Value {
    match value {
        Value::Object(map) => Value::Object(unwrap_quoted_argument_keys(map)),
        Value::Array(items) => Value::Array(items.into_iter().map(unwrap_quoted_value).collect()),
        other => other,
    }
}

/// Unwraps one layer of matching outer double quotes from `key` when present and non-empty.
fn unwrap_single_quoted_key(key: &str) -> Option<String> {
    if key.len() < 2 || !key.starts_with('"') || !key.ends_with('"') {
        return None;
    }
    let decoded = serde_json::from_str::<String>(key)
        .ok()
        .unwrap_or_else(|| key[1..key.len() - 1].to_string());
    (!decoded.is_empty()).then_some(decoded)
}

/// Builds a clean Antigravity-safe object schema from `properties` and `required` field names.
pub(crate) fn object_schema(properties: Value, required: &[&str]) -> Arc<JsonObject> {
    let mut root = Map::new();
    root.insert("type".to_string(), Value::String("object".to_string()));
    root.insert("properties".to_string(), properties);
    if !required.is_empty() {
        root.insert(
            "required".to_string(),
            Value::Array(
                required
                    .iter()
                    .map(|name| Value::String((*name).to_string()))
                    .collect(),
            ),
        );
    }
    debug_assert!(
        validate_antigravity_tool_schema(&root).is_ok(),
        "built-in Pamu MCP tool schema must always satisfy Antigravity rules"
    );
    Arc::new(root)
}

/// Returns `true` when `pattern` uses strictly RE2-compatible regex syntax (no lookarounds,
/// backreferences, possessive quantifiers, or atomic groups, and accepted by finite-automaton regex).
pub fn is_re2_compatible_pattern(pattern: &str) -> bool {
    detect_non_re2_regex_construct(pattern).is_none() && regex::Regex::new(pattern).is_ok()
}

/// Detects whether any tool in `tools` carries a schema node incompatible with Google Antigravity
/// (missing/non-object array `items` or a non-RE2 `pattern` regex).
pub fn detect_antigravity_schema_incompatibilities(tools: &[rmcp::model::Tool]) -> bool {
    tools.iter().any(|tool| {
        schema_object_has_antigravity_incompatibility(&tool.input_schema)
            || tool
                .output_schema
                .as_deref()
                .is_some_and(schema_object_has_antigravity_incompatibility)
    })
}

/// Recursively inspects a JSON Schema object for missing array `items` or non-RE2 `pattern`.
fn schema_object_has_antigravity_incompatibility(node: &JsonObject) -> bool {
    if let Some(pattern) = node.get("pattern").and_then(Value::as_str)
        && !is_re2_compatible_pattern(pattern)
    {
        return true;
    }
    if schema_node_is_array_type(node) && !node.get("items").is_some_and(Value::is_object) {
        return true;
    }
    for key in ["items", "additionalProperties"] {
        if let Some(obj) = node.get(key).and_then(Value::as_object)
            && schema_object_has_antigravity_incompatibility(obj)
        {
            return true;
        }
    }
    for map_key in ["properties", "$defs", "definitions"] {
        if let Some(map) = node.get(map_key).and_then(Value::as_object)
            && map
                .values()
                .filter_map(Value::as_object)
                .any(schema_object_has_antigravity_incompatibility)
        {
            return true;
        }
    }
    for list_key in ["anyOf", "oneOf", "allOf", "prefixItems"] {
        if let Some(items) = node.get(list_key).and_then(Value::as_array)
            && items
                .iter()
                .filter_map(Value::as_object)
                .any(schema_object_has_antigravity_incompatibility)
        {
            return true;
        }
    }
    false
}

/// Normalizes a single JSON Schema object in place for Google Antigravity compatibility:
/// fills missing/non-object array `items` with `{"type": "string"}` and strips non-RE2 `pattern`
/// regexes across nested schemas. Returns `true` if any modification was applied.
pub fn normalize_antigravity_tool_schema(node: &mut JsonObject) -> bool {
    let mut changed = false;
    if let Some(pattern) = node.get("pattern").and_then(Value::as_str)
        && !is_re2_compatible_pattern(pattern)
    {
        node.remove("pattern");
        changed = true;
    }
    if schema_node_is_array_type(node) && !node.get("items").is_some_and(Value::is_object) {
        node.insert("items".to_string(), json!({ "type": "string" }));
        changed = true;
    }
    for key in ["items", "additionalProperties"] {
        if let Some(obj) = node.get_mut(key).and_then(Value::as_object_mut) {
            changed |= normalize_antigravity_tool_schema(obj);
        }
    }
    for map_key in ["properties", "$defs", "definitions"] {
        if let Some(map) = node.get_mut(map_key).and_then(Value::as_object_mut) {
            for val in map.values_mut() {
                if let Some(obj) = val.as_object_mut() {
                    changed |= normalize_antigravity_tool_schema(obj);
                }
            }
        }
    }
    for list_key in ["anyOf", "oneOf", "allOf", "prefixItems"] {
        if let Some(items) = node.get_mut(list_key).and_then(Value::as_array_mut) {
            for item in items {
                if let Some(obj) = item.as_object_mut() {
                    changed |= normalize_antigravity_tool_schema(obj);
                }
            }
        }
    }
    changed
}

/// Normalizes `result.tools[*].{inputSchema,outputSchema}` in place on a JSON-RPC `tools/list`
/// response payload (supporting both single objects and batch response arrays).
pub fn normalize_tools_list_jsonrpc_value(value: &mut Value) -> bool {
    match value {
        Value::Array(items) => {
            let mut changed = false;
            for item in items {
                changed |= normalize_tools_list_jsonrpc_value(item);
            }
            changed
        }
        Value::Object(map) => {
            let Some(tools) = map
                .get_mut("result")
                .and_then(Value::as_object_mut)
                .and_then(|res| res.get_mut("tools"))
                .and_then(Value::as_array_mut)
            else {
                return false;
            };
            let mut changed = false;
            for tool in tools {
                let Some(tool_obj) = tool.as_object_mut() else {
                    continue;
                };
                for schema_key in ["inputSchema", "outputSchema"] {
                    if let Some(schema) =
                        tool_obj.get_mut(schema_key).and_then(Value::as_object_mut)
                    {
                        changed |= normalize_antigravity_tool_schema(schema);
                    }
                }
            }
            changed
        }
        _ => false,
    }
}

/// Returns whether a JSON Schema node declares an `"array"` type (either string or union list).
fn schema_node_is_array_type(node: &JsonObject) -> bool {
    match node.get("type") {
        Some(Value::String(kind)) => kind == "array",
        Some(Value::Array(kinds)) => kinds.iter().any(|item| item.as_str() == Some("array")),
        _ => false,
    }
}

/// Builds an Antigravity-safe string-only enum property schema.
pub(crate) fn string_enum_prop(description: &str, values: &[&str]) -> Value {
    json!({
        "type": "string",
        "description": description,
        "enum": values,
    })
}
