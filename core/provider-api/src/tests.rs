//! Unit tests for `pamu-provider-api` capability flags, subagent lifecycle invariants,
//! inactive session adapter defaults, and interaction subagent origin metadata.

use std::{
    path::PathBuf,
    task::{Context, Poll, Waker},
};

use uuid::Uuid;

use crate::{
    CompactionTrigger, ContextUsage, ExternalSessionLockStatus, ForkNativeSessionRequest,
    HistoryInjectionItem, HistoryInjectionRole, Interaction, InteractionOption, InteractionRequest,
    NativeSessionListRequest, NativeSessionOpError, ProviderAdapter, ProviderCapabilities,
    ProviderCommand, ProviderDescription, ProviderEvent, ProviderFuture, ProviderSession,
    ProviderSettings, ProviderStatus, SessionContext, SubagentItemDelta, SubagentItemKind,
    SubagentLifecycleUpdate, SubagentOrigin, SubagentStatus,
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
    fn probe(&self, _settings: ProviderSettings) -> ProviderFuture<ProviderStatus> {
        Box::pin(async { ProviderStatus::unavailable("stub") })
    }

    /// Rejects live session connections in this minimal test double.
    fn connect(&self, _context: SessionContext) -> ProviderFuture<Result<ProviderSession, String>> {
        Box::pin(async { Err("stub".into()) })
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
    assert!(!caps.inject_history);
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
    let settings = ProviderSettings::new("minimal");

    assert_eq!(adapter.continuation_identity(&settings), None);

    let list_res = poll_ready(adapter.list_native_sessions(
        NativeSessionListRequest {
            workspace: None,
            limit: 100,
            cursor: None,
        },
        settings.clone(),
    ));
    assert!(matches!(list_res, Err(NativeSessionOpError::Unsupported)));

    let history_res =
        poll_ready(adapter.read_native_session_history("sess-1".into(), None, settings.clone()));
    assert!(matches!(
        history_res,
        Err(NativeSessionOpError::Unsupported)
    ));

    let fork_res = poll_ready(adapter.fork_native_session(
        ForkNativeSessionRequest {
            source_native_session: "sess-1".into(),
            workspace: PathBuf::from("/tmp/ws"),
            target_workspace: None,
            up_to_turn_ordinal: None,
            up_to_native_ref: None,
            title: None,
        },
        settings.clone(),
    ));
    assert!(matches!(fork_res, Err(NativeSessionOpError::Unsupported)));

    let lock_res =
        poll_ready(adapter.check_native_session_external_lock("sess-1".into(), None, settings));
    assert_eq!(lock_res.unwrap(), ExternalSessionLockStatus::Free);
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
    let _inject = ProviderCommand::InjectHistory {
        handoff_id: Some(Uuid::new_v4()),
        items: vec![HistoryInjectionItem {
            role: HistoryInjectionRole::User,
            content: "earlier context".into(),
        }],
        fallback_inline_text: Some("<earlier_conversation>...</earlier_conversation>".into()),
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

    let req = InteractionRequest {
        id: Uuid::new_v4(),
        turn_id,
        interaction: Interaction::Approval {
            title: "Run cargo test".into(),
            detail: "cargo test".into(),
            options: vec![InteractionOption {
                id: "allow".into(),
                label: "Allow".into(),
                description: None,
            }],
        },
        subagent_origin: Some(SubagentOrigin {
            subagent_id: "sub-1".into(),
            name: "Explorer".into(),
            role: Some("research".into()),
        }),
    };
    assert_eq!(
        req.subagent_origin.as_ref().map(|o| o.name.as_str()),
        Some("Explorer")
    );
}
