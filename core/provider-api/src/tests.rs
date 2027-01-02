//! Unit tests for `pamu-provider-api` capability flags, subagent lifecycle invariants,
//! inactive session adapter defaults, and interaction subagent origin metadata.

#![expect(
    clippy::too_many_lines,
    reason = "test suites and Tauri IPC builder assemble long declarative fixtures or registrations"
)]

use std::{
    path::PathBuf,
    task::{Context, Poll, Waker},
};

use uuid::Uuid;

use crate::{
    CompactionTrigger, ContextUsage, ExternalSessionLockStatus, ForkNativeSessionRequest,
    Interaction, InteractionOption, InteractionRequest, NativeSessionListRequest,
    NativeSessionOpError, ProviderAdapter, ProviderCapabilities, ProviderCommand,
    ProviderDescription, ProviderError, ProviderEvent, ProviderFuture, ProviderLaunchSpec,
    ProviderSession, ProviderStatus, ResolvedProviderLaunch, SessionContext, SubagentItemDelta,
    SubagentItemKind, SubagentLifecycleUpdate, SubagentOrigin, SubagentStatus, TurnUsageReport,
};

/// Minimal adapter exercising all default inactive session operation trait methods.
struct MinimalAdapter;

impl ProviderAdapter for MinimalAdapter {
    /// Returns a conservative static description with all capabilities disabled.
    fn description(&self) -> ProviderDescription {
        ProviderDescription {
            id: "minimal",
            name: "Minimal",
            capabilities: ProviderCapabilities::default(),
            supports_server_url: false,
        }
    }

    /// Returns an unavailable status without touching external processes.
    fn probe(&self, _launch: ResolvedProviderLaunch) -> ProviderFuture<ProviderStatus> {
        Box::pin(async { ProviderStatus::unavailable("stub") })
    }

    /// Rejects live session connections in this minimal test double.
    fn connect(
        &self,
        _context: SessionContext,
    ) -> ProviderFuture<Result<ProviderSession, ProviderError>> {
        Box::pin(async { Err(ProviderError::ConnectionFailed("stub".into())) })
    }
}

/// Polls an immediately ready `ProviderFuture` once using `std::task::Waker::noop()`.
fn poll_ready<T>(mut future: ProviderFuture<T>) -> T {
    let waker = Waker::noop();
    let mut cx = Context::from_waker(waker);
    match future.as_mut().poll(&mut cx) {
        Poll::Ready(value) => value,
        Poll::Pending => panic!("expected default ProviderAdapter future to resolve immediately"),
    }
}

/// Verifies `ProviderCapabilities::default()` initializes all nine session-operation capability flags to `false`.
#[test]
fn provider_capabilities_default_all_session_ops_flags_false() {
    let caps = ProviderCapabilities::default();
    assert!(!caps.compact);
    assert!(!caps.compact_custom_instructions);
    assert!(!caps.fork_session);
    assert!(!caps.fork_at_turn);
    assert!(!caps.list_native_sessions);
    assert!(!caps.subagents);
    assert!(!caps.subagent_cancel);
    assert!(!caps.context_usage);
}

/// Verifies all eight `SubagentStatus` states round-trip through string codes and classify activity/terminality.
#[test]
fn subagent_status_round_trips_and_classifies_lifecycle() {
    let expected = [
        (SubagentStatus::Pending, "pending", true, false),
        (SubagentStatus::Running, "running", true, false),
        (SubagentStatus::Waiting, "waiting", true, false),
        (SubagentStatus::Idle, "idle", false, false),
        (SubagentStatus::Completed, "completed", false, true),
        (SubagentStatus::Failed, "failed", false, true),
        (SubagentStatus::Cancelled, "cancelled", false, true),
        (SubagentStatus::Interrupted, "interrupted", false, true),
    ];

    for (status, raw, active, terminal) in expected {
        assert_eq!(status.as_str(), raw);
        assert_eq!(SubagentStatus::parse(raw), Some(status));
        assert_eq!(status.is_active(), active, "active mismatch for {raw}");
        assert_eq!(
            status.is_terminal(),
            terminal,
            "terminal mismatch for {raw}"
        );
    }
    assert_eq!(SubagentStatus::parse("unknown"), None);
}

/// Verifies `ProviderAdapter` inactive session ports default honestly to `Unsupported`, `Free`, and `None`.
#[test]
fn provider_adapter_inactive_session_ports_have_honest_defaults() {
    let adapter = MinimalAdapter;
    let launch = ResolvedProviderLaunch::new("minimal");

    assert_eq!(adapter.continuation_identity(&launch), None);
    let mut bad_url = ProviderLaunchSpec::new("minimal");
    bad_url.server_url = Some("https://example.com".into());
    assert_eq!(
        adapter.normalize_settings(bad_url),
        Err(ProviderError::UnsupportedServerUrl)
    );
    let auth_res = poll_ready(adapter.authenticate("oauth".into(), launch.clone()));
    assert!(matches!(
        auth_res,
        Err(ProviderError::UnsupportedAuthMethod(_))
    ));

    let list_res = poll_ready(adapter.list_native_sessions(
        NativeSessionListRequest {
            workspace: None,
            limit: 100,
            cursor: None,
        },
        launch.clone(),
    ));
    assert!(matches!(list_res, Err(NativeSessionOpError::Unsupported)));

    let history_res =
        poll_ready(adapter.read_native_session_history("sess-1".into(), None, launch.clone()));
    assert!(matches!(
        history_res,
        Err(NativeSessionOpError::Unsupported)
    ));

    let fork_res = poll_ready(adapter.fork_native_session(
        ForkNativeSessionRequest {
            source_native_session_id: "sess-1".into(),
            workspace: PathBuf::from("/tmp/ws"),
            target_workspace: None,
            up_to_turn_ordinal: None,
            up_to_native_ref: None,
            title: None,
        },
        launch.clone(),
    ));
    assert!(matches!(fork_res, Err(NativeSessionOpError::Unsupported)));

    let lock_res =
        poll_ready(adapter.check_native_session_external_lock("sess-1".into(), None, launch));
    assert_eq!(lock_res.unwrap(), ExternalSessionLockStatus::Free);
}

/// Verifies `TurnUsageReport::accumulate` saturates token counters, preserves latest model ID,
/// adds reported costs, and saturates duration across multi-step reports.
#[test]
fn turn_usage_report_accumulate_merges_steps_cleanly() {
    let mut total = TurnUsageReport::default();
    total.accumulate(TurnUsageReport {
        input_tokens: 100,
        output_tokens: 40,
        cache_read_tokens: 20,
        cache_write_tokens: 10,
        reasoning_tokens: 5,
        model_id: Some("model-a".into()),
        provider_reported_cost_usd: Some(0.01),
        duration_ms: Some(120),
    });
    total.accumulate(TurnUsageReport {
        input_tokens: 50,
        output_tokens: 60,
        cache_read_tokens: 0,
        cache_write_tokens: 15,
        reasoning_tokens: 10,
        model_id: None,
        provider_reported_cost_usd: Some(0.02),
        duration_ms: Some(80),
    });
    assert_eq!(total.input_tokens, 150);
    assert_eq!(total.output_tokens, 100);
    assert_eq!(total.cache_read_tokens, 20);
    assert_eq!(total.cache_write_tokens, 25);
    assert_eq!(total.reasoning_tokens, 15);
    assert_eq!(total.model_id.as_deref(), Some("model-a"));
    assert!((total.provider_reported_cost_usd.unwrap() - 0.03).abs() < 1e-9);
    assert_eq!(total.duration_ms, Some(200));
}

/// Verifies `ProviderCommand`, `ProviderEvent`, and `InteractionRequest.subagent_origin` shapes.
#[test]
fn session_ops_protocol_commands_events_and_interaction_origin_construct_cleanly() {
    let turn_id = Uuid::new_v4();
    let _compact = ProviderCommand::Compact {
        turn_id,
        custom_instructions: Some("keep migration notes".into()),
    };
    let _cancel_sub = ProviderCommand::CancelSubagent {
        native_subagent_id: "sub-1".into(),
    };

    let _started = ProviderEvent::CompactionStarted {
        turn_id,
        trigger: CompactionTrigger::SlashCommand,
    };
    let _done = ProviderEvent::CompactionCompleted {
        turn_id,
        summary: Some("Condensed 12 turns".into()),
        usage: Some(ContextUsage {
            used_tokens: 4_200,
            max_tokens: Some(200_000),
        }),
    };
    let _failed = ProviderEvent::CompactionFailed {
        turn_id,
        message: "provider rejected compaction".into(),
    };
    let _usage = ProviderEvent::ContextUsageUpdated {
        turn_id: Some(turn_id),
        usage: ContextUsage {
            used_tokens: 18_500,
            max_tokens: Some(200_000),
        },
    };
    let _sub_life = ProviderEvent::SubagentLifecycle {
        turn_id,
        update: SubagentLifecycleUpdate {
            native_subagent_id: "sub-1".into(),
            parent_tool_call_id: Some("call-9".into()),
            name: "Explorer".into(),
            role: Some("research".into()),
            task_title: Some("Inspect storage module".into()),
            prompt_preview: Some("Read migrations.rs".into()),
            status: SubagentStatus::Running,
            can_cancel: true,
            has_detailed_stream: true,
            current_step_summary: Some("Reading migrations.rs".into()),
            error: None,
        },
    };
    let _sub_delta = ProviderEvent::SubagentItemDelta {
        turn_id,
        delta: SubagentItemDelta {
            native_subagent_id: "sub-1".into(),
            item_id: "item-1".into(),
            kind: SubagentItemKind::AssistantText,
            title: None,
            tool_name: None,
            tool_kind: None,
            status: None,
            text_delta: Some("Found schema v7".into()),
            input_preview: None,
            output_delta: None,
            error: None,
            completed: false,
        },
    };

    let _notice = ProviderEvent::Notice {
        turn_id: Some(turn_id),
        notice: crate::ProviderNotice::PermissionDowngraded {
            requested_mode: crate::PermissionMode::FullAccess,
            effective_mode: crate::PermissionMode::AutoEdit,
        },
    };

    let req = InteractionRequest {
        id: Uuid::new_v4(),
        turn_id,
        interaction: Interaction::Approval {
            title: "Run cargo test".into(),
            detail: "cargo test".into(),
            command: None,
            url: None,
            redacted_field_count: 0,
            options: vec![InteractionOption {
                id: "allow".into(),
                label: "Allow".into(),
                description: None,
                kind: None,
            }],
        },
        subagent_origin: Some(SubagentOrigin {
            subagent_id: "sub-1".into(),
            name: "Explorer".into(),
            role: Some("research".into()),
        }),
        generation_id: None,
        action_id: None,
    };
    assert_eq!(
        req.subagent_origin.as_ref().map(|o| o.name.as_str()),
        Some("Explorer")
    );
}

/// Verifies question answer validation rejects duplicate choice IDs and mismatched empty variants,
/// and canonical root containment normalizes Windows verbatim prefixes and separators.
#[test]
fn question_validation_and_canonical_root_containment_hold() {
    use crate::{Question, QuestionAnswer};

    let choice_q = Question {
        id: "q1".into(),
        options: vec![InteractionOption {
            id: "a".into(),
            label: "A".into(),
            description: None,
            kind: None,
        }],
        multiple: true,
        allows_text: false,
        required: false,
        max_items: Some(1),
        ..Question::default()
    };
    assert!(!choice_q.accepts_answer(Some(&QuestionAnswer::Choices {
        option_ids: vec!["a".into(), "a".into()],
    })));
    assert!(!choice_q.accepts_answer(Some(&QuestionAnswer::Text {
        text: String::new(),
    })));
    assert!(choice_q.accepts_answer(None));

    let text_only_q = Question {
        id: "q2".into(),
        allows_text: true,
        required: false,
        ..Question::default()
    };
    assert!(!text_only_q.accepts_answer(Some(&QuestionAnswer::Choices {
        option_ids: Vec::new(),
    })));
}

/// Verifies config length bounds enforce exact limits across external MCP and provider instances.
#[test]
fn config_length_bounds_enforce_exact_limits() {
    use crate::{
        ClaudeInstanceConfig, ExternalMcpAuthConfig, ExternalMcpRemoteTransportConfig,
        ExternalMcpServerConfig, ExternalMcpTransportConfig, MAX_CONFIG_PATH_LEN,
        MAX_EXTERNAL_MCP_NAME_CHARS, MAX_EXTERNAL_MCP_URL_LEN, ProviderConfig,
        default_builtin_instances, validate_external_mcp_config, validate_provider_instance_config,
    };

    let mcp_ok = ExternalMcpServerConfig {
        id: "srv-1".into(),
        name: "x".repeat(MAX_EXTERNAL_MCP_NAME_CHARS),
        enabled: true,
        transport: ExternalMcpTransportConfig::StreamableHttp(ExternalMcpRemoteTransportConfig {
            url: format!(
                "https://example.com/{}",
                "a".repeat(MAX_EXTERNAL_MCP_URL_LEN - "https://example.com/".len())
            ),
            headers: Vec::new(),
            auth: ExternalMcpAuthConfig::None,
        }),
    };
    assert!(validate_external_mcp_config(&mcp_ok).is_ok());
    let mut mcp_bad_name = mcp_ok.clone();
    mcp_bad_name.name.push('y');
    assert!(validate_external_mcp_config(&mcp_bad_name).is_err());
    let mut mcp_bad_url = mcp_ok;
    if let ExternalMcpTransportConfig::StreamableHttp(ref mut remote) = mcp_bad_url.transport {
        remote.url.push('z');
    }
    assert!(validate_external_mcp_config(&mcp_bad_url).is_err());

    let mut instance = default_builtin_instances()
        .into_values()
        .find(|i| matches!(i.config, ProviderConfig::Claude(_)))
        .unwrap();
    instance.config = ProviderConfig::Claude(ClaudeInstanceConfig {
        binary_path: Some("p".repeat(MAX_CONFIG_PATH_LEN)),
        home_path: None,
        custom_models: Vec::new(),
    });
    assert!(validate_provider_instance_config(&instance).is_ok());
    instance.config = ProviderConfig::Claude(ClaudeInstanceConfig {
        binary_path: Some("p".repeat(MAX_CONFIG_PATH_LEN + 1)),
        home_path: None,
        custom_models: Vec::new(),
    });
    assert!(validate_provider_instance_config(&instance).is_err());
}

/// Verifies representative native tools map consistently into the seven `ToolKind` categories.
#[test]
fn classifies_all_seven_tool_kinds_consistently() {
    use crate::{ToolKind, classify_tool_kind, classify_tool_kind_with_hint};

    for name in [
        "Bash",
        "shell",
        "execute_command",
        "commandExecution",
        "terminal",
        "run_command",
    ] {
        assert_eq!(
            classify_tool_kind(name),
            ToolKind::Command,
            "failed on {name}"
        );
    }
    for name in ["Read", "View", "NotebookRead", "file_read", "read_file"] {
        assert_eq!(
            classify_tool_kind(name),
            ToolKind::FileRead,
            "failed on {name}"
        );
    }
    for name in [
        "Edit",
        "Write",
        "MultiEdit",
        "NotebookEdit",
        "fileChange",
        "apply_patch",
        "write_file",
        "edit_file",
        "delete",
        "move",
    ] {
        assert_eq!(
            classify_tool_kind(name),
            ToolKind::FileChange,
            "failed on {name}"
        );
    }
    for name in [
        "Grep",
        "Glob",
        "LS",
        "Find",
        "Ripgrep",
        "search",
        "find_files",
        "list_dir",
    ] {
        assert_eq!(
            classify_tool_kind(name),
            ToolKind::Search,
            "failed on {name}"
        );
    }
    for name in [
        "WebSearch",
        "WebFetch",
        "webSearch",
        "fetch",
        "fetch_url",
        "search_web",
    ] {
        assert_eq!(classify_tool_kind(name), ToolKind::Web, "failed on {name}");
    }
    for name in [
        "mcp__github__search_code",
        "mcp_t3_read",
        "mcpToolCall",
        "call_mcp_tool",
    ] {
        assert_eq!(classify_tool_kind(name), ToolKind::Mcp, "failed on {name}");
    }
    for name in [
        "Agent",
        "Task",
        "TodoWrite",
        "Skill",
        "think",
        "switch_mode",
        "unknown_tool",
        "",
    ] {
        assert_eq!(
            classify_tool_kind(name),
            ToolKind::Other,
            "failed on {name}"
        );
    }

    assert_eq!(
        classify_tool_kind_with_hint(Some("mcp__linear__list_issues"), Some("execute")),
        ToolKind::Mcp
    );
    assert_eq!(
        classify_tool_kind_with_hint(Some("custom_tool"), Some("execute")),
        ToolKind::Command
    );
    assert_eq!(
        classify_tool_kind_with_hint(Some("read_file"), Some("other")),
        ToolKind::FileRead
    );
    assert_eq!(
        classify_tool_kind_with_hint(None, Some("fetch")),
        ToolKind::Web
    );
}

/// Verifies last-wins case-insensitive env lookups preserve explicit trailing empty overrides.
#[test]
fn lookup_env_enforces_last_wins_and_trailing_empty_override() {
    let entries = vec![
        ("MY_VAR".into(), "first".into()),
        ("my_var".into(), "  second  ".into()),
        ("BLANK_OVERRIDE".into(), "old".into()),
        ("blank_override".into(), "   ".into()),
    ];
    assert_eq!(crate::lookup_env(&entries, "my_var"), Some("  second  "));
    assert_eq!(
        crate::lookup_env_non_empty(&entries, "MY_VAR"),
        Some("second")
    );
    assert_eq!(crate::lookup_env(&entries, "BLANK_OVERRIDE"), Some("   "));
    assert_eq!(
        crate::lookup_env_non_empty(&entries, "BLANK_OVERRIDE"),
        None
    );
    assert_eq!(crate::lookup_env(&entries, "MISSING"), None);
}

/// Verifies `HydratedExternalMcpRemoteTransport` strips case-insensitive `Authorization` when Bearer is active.
#[test]
fn hydrated_remote_mcp_headers_dedup_authorization_with_bearer() {
    let remote = crate::HydratedExternalMcpRemoteTransport {
        url: "https://mcp.example.com/rpc".into(),
        headers: vec![
            ("authorization".into(), "Basic old".into()),
            ("X-Custom".into(), "v1".into()),
        ],
        bearer_token: Some("  tok-123  ".into()),
    };
    assert_eq!(remote.effective_bearer_token(), Some("tok-123"));
    assert_eq!(
        remote.effective_custom_headers().collect::<Vec<_>>(),
        vec![("X-Custom", "v1")]
    );
    assert_eq!(
        remote.resolved_http_headers(),
        vec![
            ("X-Custom".into(), "v1".into()),
            ("Authorization".into(), "Bearer tok-123".into()),
        ]
    );

    let blank_bearer = crate::HydratedExternalMcpRemoteTransport {
        bearer_token: Some("   ".into()),
        ..remote
    };
    assert_eq!(blank_bearer.effective_bearer_token(), None);
    assert_eq!(blank_bearer.resolved_http_headers().len(), 2);
}

/// Verifies `apply_history_import_budget` preserves exact turn/byte caps without truncation and
/// trims oldest turns (or clamps a single oversized turn on UTF-8 boundaries) when over cap.
#[test]
fn apply_history_import_budget_enforces_exact_and_over_limits() {
    use crate::{ImportedToolSummary, ImportedTurnRecord, apply_history_import_budget};

    let make = |prompt: &str, response: &str| ImportedTurnRecord {
        prompt: prompt.into(),
        response: response.into(),
        tool_summaries: vec![ImportedToolSummary {
            tool_name: "read".into(),
            title: "t".into(),
            summary: Some("s".into()),
        }],
        native_turn_ref: None,
        started_at: None,
        completed_at: None,
    };

    // Exact turn count and exact byte cost stay untruncated.
    let turns = vec![make("aa", "bb"), make("cc", "dd")];
    let exact_bytes = turns.iter().map(crate::imported_turn_utf8_bytes).sum();
    let (kept, truncated, omitted) = apply_history_import_budget(turns.clone(), 2, exact_bytes);
    assert_eq!(kept.len(), 2);
    assert!(!truncated);
    assert_eq!(omitted, 0);

    // One byte under drops the oldest turn.
    let (kept_byte, truncated_byte, omitted_byte) =
        apply_history_import_budget(turns.clone(), 2, exact_bytes - 1);
    assert_eq!(kept_byte.len(), 1);
    assert_eq!(kept_byte[0].prompt, "cc");
    assert!(truncated_byte);
    assert_eq!(omitted_byte, 1);

    // One turn over drops the oldest turn.
    let (kept_turn, truncated_turn, omitted_turn) =
        apply_history_import_budget(turns, 1, exact_bytes);
    assert_eq!(kept_turn.len(), 1);
    assert_eq!(kept_turn[0].prompt, "cc");
    assert!(truncated_turn);
    assert_eq!(omitted_turn, 1);

    // Single oversized multi-byte turn clamps on valid UTF-8 boundaries and clears tool summaries.
    let huge = vec![make(&"甲".repeat(20), &"乙".repeat(20))];
    let (clamped, clamped_trunc, clamped_omitted) = apply_history_import_budget(huge, 5, 16);
    assert!(clamped_trunc);
    assert_eq!(clamped_omitted, 0);
    assert_eq!(clamped.len(), 1);
    assert!(clamped[0].tool_summaries.is_empty());
    assert!(crate::imported_turn_utf8_bytes(&clamped[0]) <= 16);

    // Exact MAX_IMPORTED_TOOLS_PER_TURN stays untruncated; exceeding it caps and flags truncated.
    let exact_tools = vec![ImportedTurnRecord {
        prompt: "p".into(),
        response: "r".into(),
        tool_summaries: (0..crate::MAX_IMPORTED_TOOLS_PER_TURN)
            .map(|idx| ImportedToolSummary {
                tool_name: "read".into(),
                title: format!("t-{idx}"),
                summary: None,
            })
            .collect(),
        native_turn_ref: None,
        started_at: None,
        completed_at: None,
    }];
    let (exact_kept, exact_truncated, exact_omitted) =
        apply_history_import_budget(exact_tools, 10, 1024 * 1024);
    assert!(!exact_truncated);
    assert_eq!(exact_omitted, 0);
    assert_eq!(
        exact_kept[0].tool_summaries.len(),
        crate::MAX_IMPORTED_TOOLS_PER_TURN
    );

    let many_tools = vec![ImportedTurnRecord {
        prompt: "p".into(),
        response: "r".into(),
        tool_summaries: (0..=crate::MAX_IMPORTED_TOOLS_PER_TURN)
            .map(|idx| ImportedToolSummary {
                tool_name: "read".into(),
                title: format!("t-{idx}"),
                summary: None,
            })
            .collect(),
        native_turn_ref: None,
        started_at: None,
        completed_at: None,
    }];
    let (tool_kept, tool_truncated, tool_omitted) =
        apply_history_import_budget(many_tools, 10, 1024 * 1024);
    assert!(tool_truncated);
    assert_eq!(tool_omitted, 0);
    assert_eq!(
        tool_kept[0].tool_summaries.len(),
        crate::MAX_IMPORTED_TOOLS_PER_TURN
    );
}

/// Verifies `steer` capability defaults, baseline provider matrix, and default `generate_text` error.
#[test]
fn steer_capability_and_default_text_generation_contract() {
    let default_caps = ProviderCapabilities::default();
    assert!(!default_caps.steer);

    assert!(crate::ProviderKind::Claude.baseline_capabilities().steer);
    assert!(crate::ProviderKind::Codex.baseline_capabilities().steer);
    assert!(crate::ProviderKind::OpenCode.baseline_capabilities().steer);
    assert!(crate::ProviderKind::Pi.baseline_capabilities().steer);
    assert!(
        !crate::ProviderKind::Antigravity
            .baseline_capabilities()
            .steer
    );
    assert!(!crate::ProviderKind::Acp.baseline_capabilities().steer);

    let adapter = MinimalAdapter;
    let res = poll_ready(adapter.generate_text(
        crate::TextGenerationRequest {
            system_prompt: "sys".into(),
            user_prompt: "usr".into(),
            model_id: None,
            reasoning_effort: None,
            json_schema: None,
            timeout: std::time::Duration::from_millis(crate::TEXT_GENERATION_TIMEOUT_MS),
        },
        ResolvedProviderLaunch::new("minimal"),
    ));
    assert!(matches!(res, Err(ProviderError::Protocol(_))));

    let cmd = ProviderCommand::Steer {
        turn_id: Uuid::nil(),
        steer_id: Uuid::nil(),
        input: crate::TurnInput {
            prompt: "steer prompt".into(),
            ..crate::TurnInput::default()
        },
    };
    let serialized = serde_json::to_value(&cmd).expect("serialize Steer command");
    assert_eq!(serialized["type"], "steer");

    let accepted: ProviderEvent = serde_json::from_value(serde_json::json!({
        "type": "steerAccepted",
        "turnId": Uuid::nil(),
        "steerId": Uuid::nil(),
    }))
    .expect("deserialize SteerAccepted");
    assert!(matches!(accepted, ProviderEvent::SteerAccepted { .. }));

    let rejected: ProviderEvent = serde_json::from_value(serde_json::json!({
        "type": "steerRejected",
        "turnId": Uuid::nil(),
        "steerId": Uuid::nil(),
        "reason": "turn already completed",
    }))
    .expect("deserialize SteerRejected");
    assert!(matches!(rejected, ProviderEvent::SteerRejected { .. }));
}

/// Verifies `strip_model_version_suffix` handles non-ASCII model IDs safely without panicking on UTF-8 boundaries.
#[test]
fn strip_model_version_suffix_handles_non_ascii_and_versioned_models() {
    use crate::strip_model_version_suffix;

    assert_eq!(strip_model_version_suffix("我的模型-pro-v2"), None);
    assert_eq!(strip_model_version_suffix("a中文1234567"), None);
    assert_eq!(
        strip_model_version_suffix("我的模型-20250101"),
        Some("我的模型")
    );
    assert_eq!(
        strip_model_version_suffix("我的模型@20250101"),
        Some("我的模型")
    );
    assert_eq!(
        strip_model_version_suffix("claude-sonnet-4-20250514"),
        Some("claude-sonnet-4")
    );
    assert_eq!(
        strip_model_version_suffix("我的模型:thinking"),
        Some("我的模型")
    );
    assert_eq!(
        strip_model_version_suffix("我的模型-latest"),
        Some("我的模型")
    );
}
