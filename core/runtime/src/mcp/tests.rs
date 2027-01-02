//! Unit tests for Pamu's inbound MCP protocol core invariants: Antigravity schema validation,
//! quoted argument key unwrapping, 4-tier permission ceiling clamping, and 8 KiB budget fitting.

use pamu_provider_api::PermissionMode;
use serde_json::{Map, Value, json};

use super::{
    MCP_INSPECT_MAX_BYTES, SchemaValidationError, build_core_tool_router, clamp_permission_mode,
    payload::{fit_bounded_list_payload, fit_json_object_to_budget, serialized_len, tool_ok_json},
    unwrap_quoted_argument_keys, validate_antigravity_tool_schema,
};

#[test]
fn all_five_core_tools_pass_antigravity_schema_validation() {
    let router = build_core_tool_router();
    let tools = router.list_all();
    assert_eq!(tools.len(), 5);
    for tool in &tools {
        validate_antigravity_tool_schema(&tool.input_schema).unwrap_or_else(|err| {
            panic!("tool {} failed Antigravity validation: {err}", tool.name)
        });
    }
}

#[test]
fn antigravity_schema_validator_rejects_missing_items_non_re2_and_non_string_enums() {
    let missing_items = json!({
        "type": "object",
        "properties": {
            "ids": { "type": "array" }
        }
    });
    assert!(matches!(
        validate_antigravity_tool_schema(missing_items.as_object().unwrap()),
        Err(SchemaValidationError::MissingArrayItems { .. })
    ));

    let non_re2 = json!({
        "type": "object",
        "properties": {
            "name": { "type": "string", "pattern": "^(?!bad)[a-z]+$" }
        }
    });
    assert!(matches!(
        validate_antigravity_tool_schema(non_re2.as_object().unwrap()),
        Err(SchemaValidationError::NonRe2Pattern {
            reason: "lookahead",
            ..
        })
    ));

    let non_string_enum = json!({
        "type": "object",
        "properties": {
            "level": { "type": "integer", "enum": [1, 2, 3] }
        }
    });
    assert!(matches!(
        validate_antigravity_tool_schema(non_string_enum.as_object().unwrap()),
        Err(SchemaValidationError::NonStringEnum { .. })
    ));

    let ref_schema = json!({
        "type": "object",
        "properties": {
            "nested": { "$ref": "#/$defs/Foo" }
        }
    });
    assert!(matches!(
        validate_antigravity_tool_schema(ref_schema.as_object().unwrap()),
        Err(SchemaValidationError::UnsupportedComposition {
            keyword: "$ref",
            ..
        })
    ));
}

#[test]
fn quoted_argument_key_unwrapper_is_lossless_and_preserves_unquoted_siblings() {
    let input = json!({
        "\"prompt\"": "hello",
        "\"nested\"": {
            "\"wait_ms\"": 5000
        },
        "mode": "explicit",
        "\"mode\"": "shadowed"
    })
    .as_object()
    .unwrap()
    .clone();

    let unwrapped = unwrap_quoted_argument_keys(input);
    assert_eq!(unwrapped.get("prompt"), Some(&json!("hello")));
    assert_eq!(unwrapped["nested"]["wait_ms"], json!(5000));
    // Explicit unquoted key must never be clobbered by a quoted sibling.
    assert_eq!(unwrapped.get("mode"), Some(&json!("explicit")));
    assert_eq!(unwrapped.get("\"mode\""), Some(&json!("shadowed")));
}

#[test]
fn permission_ceiling_clamps_downward_only() {
    assert_eq!(
        clamp_permission_mode(PermissionMode::FullAccess, PermissionMode::AutoEdit),
        PermissionMode::AutoEdit
    );
    assert_eq!(
        clamp_permission_mode(PermissionMode::AutoEdit, PermissionMode::Ask),
        PermissionMode::Ask
    );
    assert_eq!(
        clamp_permission_mode(PermissionMode::ReadOnly, PermissionMode::FullAccess),
        PermissionMode::ReadOnly
    );
    assert_eq!(
        clamp_permission_mode(PermissionMode::Ask, PermissionMode::AutoEdit),
        PermissionMode::Ask
    );
}

#[test]
fn inspect_budget_helpers_strictly_enforce_8kib_cap_with_utf8_safety() {
    let mut single = Map::new();
    single.insert("thread_id".to_string(), Value::String("t1".to_string()));
    single.insert("response".to_string(), Value::String("中".repeat(5000)));
    assert!(fit_json_object_to_budget(
        &mut single,
        "response",
        MCP_INSPECT_MAX_BYTES
    ));
    assert!(serialized_len(&single) <= MCP_INSPECT_MAX_BYTES);
    assert_eq!(single.get("truncated"), Some(&Value::Bool(true)));

    // Near-boundary object (`8 KiB - 7` bytes before `"truncated"`) must stay `<= 8 KiB` once
    // `"truncated"` is inserted, rather than overflowing by the length of `,"truncated":false`.
    let mut boundary = Map::new();
    boundary.insert("thread_id".to_string(), Value::String("t1".to_string()));
    boundary.insert("response".to_string(), Value::String(String::new()));
    let overhead = serialized_len(&boundary);
    let fill_len = MCP_INSPECT_MAX_BYTES - overhead - 7;
    boundary.insert("response".to_string(), Value::String("a".repeat(fill_len)));
    assert!(fit_json_object_to_budget(
        &mut boundary,
        "response",
        MCP_INSPECT_MAX_BYTES
    ));
    assert!(serialized_len(&boundary) <= MCP_INSPECT_MAX_BYTES);
    assert_eq!(boundary.get("truncated"), Some(&Value::Bool(true)));

    let mut paged = Map::new();
    paged.insert("page".to_string(), Value::from(1u64));
    paged.insert("has_next_page".to_string(), Value::Bool(true));
    paged.insert("next_page".to_string(), Value::from(2u64));
    paged.insert(
        "items".to_string(),
        Value::Array(
            (0..20)
                .map(|i| json!({ "turn_id": format!("t-{i}"), "response": "X".repeat(1500) }))
                .collect(),
        ),
    );
    fit_bounded_list_payload(&mut paged, "items", None);
    assert!(serialized_len(&paged) <= MCP_INSPECT_MAX_BYTES);
    assert_eq!(paged.get("truncated"), Some(&Value::Bool(true)));
    assert_eq!(paged.get("has_next_page"), Some(&Value::Bool(true)));
    assert_eq!(paged.get("next_page"), Some(&Value::from(2u64)));

    // Final page (`page == total_pages`) must preserve `has_next_page: false` / `next_page: null`.
    let mut final_page = Map::new();
    final_page.insert("page".to_string(), Value::from(2u64));
    final_page.insert("total_pages".to_string(), Value::from(2u64));
    final_page.insert("has_next_page".to_string(), Value::Bool(false));
    final_page.insert("next_page".to_string(), Value::Null);
    final_page.insert(
        "items".to_string(),
        Value::Array(
            (0..20)
                .map(|i| json!({ "turn_id": format!("t-{i}"), "response": "Y".repeat(1500) }))
                .collect(),
        ),
    );
    fit_bounded_list_payload(&mut final_page, "items", None);
    assert!(serialized_len(&final_page) <= MCP_INSPECT_MAX_BYTES);
    assert_eq!(final_page.get("truncated"), Some(&Value::Bool(true)));
    assert_eq!(final_page.get("has_next_page"), Some(&Value::Bool(false)));
    assert_eq!(final_page.get("next_page"), Some(&Value::Null));

    // Non-paginated workbench helper never injects pagination fields and keeps counts synced.
    let mut workbench = Map::new();
    workbench.insert("tab_count".to_string(), Value::from(25u64));
    workbench.insert(
        "items".to_string(),
        Value::Array(
            (0..25)
                .map(|i| {
                    json!({
                        "tab_id": format!("tab-{i}"),
                        "url": format!("https://example.invalid/{}", "p".repeat(600)),
                        "title": "T".repeat(300),
                    })
                })
                .collect(),
        ),
    );
    fit_bounded_list_payload(&mut workbench, "items", Some("tab_count"));
    assert!(serialized_len(&workbench) <= MCP_INSPECT_MAX_BYTES);
    assert_eq!(workbench.get("truncated"), Some(&Value::Bool(true)));
    assert!(!workbench.contains_key("has_next_page"));
    assert!(!workbench.contains_key("next_page"));
    let remaining_len = workbench["items"].as_array().unwrap().len() as u64;
    assert_eq!(
        workbench.get("tab_count"),
        Some(&Value::from(remaining_len))
    );
}

#[test]
fn tool_ok_json_recursively_scrubs_secrets_from_nested_strings() {
    let secret = "sk-ant-api03-secretValueForMcpRedactionTest9876543210";
    let resp = tool_ok_json(json!({
        "summary": format!("Authorization: Bearer {secret}"),
        "items": [{ "message": format!("leaked {secret}") }]
    }));
    let raw = format!("{resp:?}");
    assert!(
        !raw.contains(secret),
        "secret leaked in tool_ok_json: {raw}"
    );
    assert!(raw.contains("[REDACTED]"));
}

#[test]
fn idempotency_lru_respects_exact_capacity_and_evicts_oldest_on_overflow() {
    use std::num::NonZeroUsize;
    let cap = NonZeroUsize::new(super::MCP_IDEMPOTENCY_LRU_CAPACITY).unwrap();
    let mut cache = lru::LruCache::new(cap);
    for idx in 0..=super::MCP_IDEMPOTENCY_LRU_CAPACITY {
        cache.put(format!("key-{idx}"), idx);
    }
    assert_eq!(cache.len(), super::MCP_IDEMPOTENCY_LRU_CAPACITY);
    assert!(cache.peek("key-0").is_none(), "oldest key must be evicted");
    assert_eq!(
        cache.peek(&format!("key-{}", super::MCP_IDEMPOTENCY_LRU_CAPACITY)),
        Some(&super::MCP_IDEMPOTENCY_LRU_CAPACITY)
    );
}

#[test]
fn antigravity_schema_normalizer_fills_missing_items_and_strips_non_re2_patterns() {
    use super::{
        detect_antigravity_schema_incompatibilities, is_re2_compatible_pattern,
        normalize_tools_list_jsonrpc_value,
    };

    assert!(is_re2_compatible_pattern("^[a-z0-9_-]+$"));
    assert!(!is_re2_compatible_pattern("^(?!forbidden)[a-z]+$"));
    assert!(!is_re2_compatible_pattern(r"^(\w+)\1$"));
    assert!(!is_re2_compatible_pattern("(?<=prefix)body"));
    assert!(!is_re2_compatible_pattern("^[a-z]++$"));

    let mut payload = json!({
        "jsonrpc": "2.0",
        "id": 7,
        "result": {
            "tools": [
                {
                    "name": "search",
                    "description": "Search items",
                    "inputSchema": {
                        "type": "object",
                        "properties": {
                            "tags": { "type": "array" },
                            "nested": {
                                "type": "object",
                                "properties": {
                                    "matrix": {
                                        "type": "array",
                                        "items": { "type": "array" }
                                    },
                                    "slug": {
                                        "type": "string",
                                        "pattern": "^(?!admin)[a-z0-9-]+$"
                                    },
                                    "safe": {
                                        "type": "string",
                                        "pattern": "^[a-z0-9-]+$"
                                    }
                                }
                            }
                        }
                    }
                }
            ]
        }
    });

    let before_tools: Vec<rmcp::model::Tool> =
        serde_json::from_value(payload["result"]["tools"].clone()).expect("parse tools");
    assert!(detect_antigravity_schema_incompatibilities(&before_tools));

    assert!(normalize_tools_list_jsonrpc_value(&mut payload));
    // Normalized response fills missing items on top-level and nested arrays, strips non-RE2
    // lookahead pattern, and preserves RE2-safe patterns intact.
    assert_eq!(
        payload["result"]["tools"][0]["inputSchema"]["properties"]["tags"]["items"],
        json!({ "type": "string" })
    );
    assert_eq!(
        payload["result"]["tools"][0]["inputSchema"]["properties"]["nested"]["properties"]["matrix"]
            ["items"]["items"],
        json!({ "type": "string" })
    );
    assert!(
        payload["result"]["tools"][0]["inputSchema"]["properties"]["nested"]["properties"]["slug"]
            .get("pattern")
            .is_none()
    );
    assert_eq!(
        payload["result"]["tools"][0]["inputSchema"]["properties"]["nested"]["properties"]["safe"]
            ["pattern"],
        json!("^[a-z0-9-]+$")
    );

    let after_tools: Vec<rmcp::model::Tool> =
        serde_json::from_value(payload["result"]["tools"].clone()).expect("parse cleaned tools");
    assert!(!detect_antigravity_schema_incompatibilities(&after_tools));
    assert!(!normalize_tools_list_jsonrpc_value(&mut payload));
}

#[test]
fn wait_response_budget_caps_tasks_under_8kib_without_bogus_pagination_fields() {
    let mut obj = Map::new();
    obj.insert("cursor".to_string(), Value::from(42u64));
    obj.insert("completed".to_string(), Value::Bool(true));
    obj.insert("timed_out".to_string(), Value::Bool(false));
    obj.insert("effective_wait_ms".to_string(), Value::from(1000u64));
    obj.insert("wait_ms_clamped".to_string(), Value::Bool(false));
    obj.insert(
        "tasks".to_string(),
        Value::Array(
            (0..32)
                .map(|idx| {
                    json!({
                        "thread_id": format!("00000000-0000-0000-0000-{idx:012}"),
                        "workspace_id": "11111111-1111-1111-1111-111111111111",
                        "worktree_path": format!("/very/long/worktree/path/{}/task-{idx}", "segment/".repeat(25)),
                        "worktree_branch": format!("pamu/task-branch-{idx}-{}", "b".repeat(40)),
                        "worktree_reclaimed": false,
                        "latest_turn_id": format!("22222222-2222-2222-2222-{idx:012}"),
                        "status": "failed",
                        "has_pending_interaction": false,
                        "pending_interaction_count": 0,
                        "response_preview": "R".repeat(512),
                        "error": "E".repeat(512),
                        "changed_since_cursor": true,
                    })
                })
                .collect(),
        ),
    );

    assert!(serialized_len(&obj) > MCP_INSPECT_MAX_BYTES);
    super::tools_wait::fit_wait_response_to_budget(&mut obj);

    assert!(
        serialized_len(&obj) <= MCP_INSPECT_MAX_BYTES,
        "pamu_wait_tasks payload must never exceed 8 KiB (got {} bytes)",
        serialized_len(&obj)
    );
    assert_eq!(obj.get("truncated"), Some(&Value::Bool(true)));
    assert!(
        !obj.contains_key("has_next_page"),
        "non-paginated pamu_wait_tasks must not inject has_next_page"
    );
    assert!(
        !obj.contains_key("next_page"),
        "non-paginated pamu_wait_tasks must not inject next_page"
    );
}

#[test]
fn cursor_tracker_capacity_uses_named_bound_with_lru_eviction() {
    use std::num::NonZeroUsize;
    let cap = NonZeroUsize::new(super::MCP_IDEMPOTENCY_LRU_CAPACITY).unwrap();
    let mut cache = lru::LruCache::new(cap);
    let first = uuid::Uuid::new_v4();
    let second = uuid::Uuid::new_v4();
    cache.put(first, 1u64);
    cache.put(second, 2u64);
    for idx in 2..=super::MCP_IDEMPOTENCY_LRU_CAPACITY {
        cache.put(uuid::Uuid::new_v4(), idx as u64);
    }
    assert_eq!(cache.len(), super::MCP_IDEMPOTENCY_LRU_CAPACITY);
    assert!(cache.peek(&first).is_none(), "oldest LRU entry must evict");
    assert!(
        cache.peek(&second).is_some(),
        "recent LRU entries must be preserved instead of full map clear"
    );
    assert_eq!(super::MCP_CURSOR_TRACKER_CAPACITY, 2048);
}

#[test]
fn effective_ceiling_applies_external_max_permission_only_to_external_clients() {
    use super::McpInvocationScope;
    use crate::host_contracts::LocalMcpSettings;

    let policy = LocalMcpSettings {
        max_permission_mode: PermissionMode::ReadOnly,
        ..Default::default()
    };

    let external = McpInvocationScope::external(None);
    assert_eq!(
        external.effective_ceiling(&policy, None),
        PermissionMode::ReadOnly
    );

    let internal = McpInvocationScope::InternalThread {
        thread_id: uuid::Uuid::new_v4(),
        caller_label: Some("main".to_string()),
        ceiling: PermissionMode::FullAccess,
    };
    assert_eq!(
        internal.effective_ceiling(&policy, None),
        PermissionMode::FullAccess,
        "internal thread ceiling must follow its own PermissionMode rather than external max_permission_mode"
    );
    assert_eq!(
        internal.effective_ceiling(&policy, Some(PermissionMode::Ask)),
        PermissionMode::Ask,
        "explicit tighter extra_ceiling (e.g. non-Git default) still clamps downward"
    );

    let subagent = McpInvocationScope::InternalSubagent {
        parent_thread_id: uuid::Uuid::new_v4(),
        thread_id: uuid::Uuid::new_v4(),
        caller_label: Some("sub".to_string()),
        ceiling: PermissionMode::AutoEdit,
    };
    assert_eq!(
        subagent.effective_ceiling(&policy, None),
        PermissionMode::AutoEdit
    );
}
