//! Black-box integration tests for session operation runtime foundation seams:
//! live `ContextUsageUpdated` persistence and streaming broadcast, multi-binding creation via
//! `SessionBound`, live SQLite read queries (`list_thread_session_bindings`, `list_thread_subagents`,
//! `list_thread_context_handoffs`), honest capability/liveness/target errors across all session-operation
//! action handlers, and `RuntimeExitSummary.active_compactions`.

mod common;

use std::{
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
    time::Duration,
};

use pamu_agent_runtime::{
    AgentRuntime, CommandFailureCode,
    model::{
        CompactionTrigger, ContextUsage, ProviderAuthStatus, ProviderCapabilities,
        ProviderDescription, ProviderStatus, ThreadChange, TurnStatus,
    },
    session_ops::{
        CancelSubagentRequest, CommitProviderSwitchRequest, CompactThreadRequest,
        ContextHandoffStrategy, ForkThreadRequest, ForkThreadTarget, ImportNativeSessionsRequest,
        ListNativeSessionsRequest, ProviderSwitchPreviewRequest, SessionBindingOrigin,
    },
};
use pamu_provider_api::{
    ProviderAdapter, ProviderCommand, ProviderEvent, ProviderFuture, ProviderSession,
    SessionContext,
};
use tokio::sync::mpsc;
use uuid::Uuid;

use common::{new_thread, next_change, wait_turn_terminal};

/// Scripted adapter emitting a unique native session binding and `ContextUsageUpdated` on every turn.
struct SessionOpsTestAdapter {
    next_session_seq: AtomicUsize,
}

impl SessionOpsTestAdapter {
    /// Creates a new scripted adapter with a monotonically increasing native session counter.
    fn new() -> Arc<Self> {
        Arc::new(Self {
            next_session_seq: AtomicUsize::new(1),
        })
    }
}

impl ProviderAdapter for SessionOpsTestAdapter {
    /// Returns adapter metadata advertising context usage reporting.
    fn description(&self) -> ProviderDescription {
        ProviderDescription {
            id: "fake",
            name: "Fake Provider",
            supports_server_url: false,
            capabilities: ProviderCapabilities {
                context_usage: true,
                ..ProviderCapabilities::default()
            },
        }
    }

    /// Reports the scripted adapter as immediately available.
    fn probe(
        &self,
        _settings: pamu_provider_api::ProviderSettings,
    ) -> ProviderFuture<ProviderStatus> {
        Box::pin(async {
            ProviderStatus::available(
                "fake-v1",
                None,
                ProviderAuthStatus::Unknown { detail: None },
            )
        })
    }

    /// Opens a scripted session that binds a unique native session and emits `ContextUsageUpdated`.
    fn connect(&self, context: SessionContext) -> ProviderFuture<Result<ProviderSession, String>> {
        let session_num = self.next_session_seq.fetch_add(1, Ordering::SeqCst);
        let native_session = context
            .native_session
            .unwrap_or_else(|| format!("native-sess-{session_num}"));
        Box::pin(async move {
            let (commands, mut rx) = mpsc::channel(16);
            let (tx, events) = mpsc::channel(32);
            tokio::spawn(async move {
                while let Some(command) = rx.recv().await {
                    match command {
                        ProviderCommand::Start { turn_id, input } => {
                            let _ = tx
                                .send(ProviderEvent::SessionBound {
                                    turn_id,
                                    native_session: native_session.clone(),
                                })
                                .await;
                            let _ = tx.send(ProviderEvent::TurnStarted { turn_id }).await;
                            let _ = tx
                                .send(ProviderEvent::ContextUsageUpdated {
                                    turn_id: Some(turn_id),
                                    usage: ContextUsage {
                                        used_tokens: 12_345,
                                        max_tokens: Some(200_000),
                                    },
                                })
                                .await;
                            let _ = tx
                                .send(ProviderEvent::TextDelta {
                                    turn_id,
                                    text: format!("ok:{}", input.prompt),
                                })
                                .await;
                            let _ = tx
                                .send(ProviderEvent::TurnFinished {
                                    turn_id,
                                    status: TurnStatus::Completed,
                                    error: None,
                                    failure: None,
                                })
                                .await;
                        }
                        ProviderCommand::Shutdown => break,
                        _ => {}
                    }
                }
            });
            Ok(ProviderSession { commands, events })
        })
    }
}

/// Verifies `ContextUsageUpdated` broadcasts and persists live, `SessionBound` populates
/// `thread_session_bindings`, read queries execute live against SQLite, and all session-operation action
/// handlers return honest capability, liveness, or target-validation results.
#[tokio::test]
async fn session_ops_runtime_foundation_seam_handles_live_usage_bindings_reads_and_action_guards() {
    let dir = tempfile::tempdir().unwrap();
    let workspace = dir.path().join("workspace");
    std::fs::create_dir_all(&workspace).unwrap();

    let providers: Vec<Arc<dyn ProviderAdapter>> = vec![SessionOpsTestAdapter::new()];
    let runtime = AgentRuntime::open(&dir.path().join("agent.sqlite3"), providers).unwrap();

    let thread_id = new_thread(&runtime, &workspace, "fake").await;
    let mut subscription = runtime.subscribe(thread_id).await.unwrap();

    let turn_id = Uuid::new_v4();
    runtime
        .send(thread_id, turn_id, "hello".into())
        .await
        .unwrap();

    // Observe the live `ContextUsageUpdated` broadcast on the thread subscription.
    let change = next_change(&mut subscription, Duration::from_secs(5), |change| {
        matches!(change, ThreadChange::ContextUsageUpdated { .. })
    })
    .await;
    let ThreadChange::ContextUsageUpdated { usage, pending } = change else {
        panic!("expected ContextUsageUpdated");
    };
    assert!(!pending);
    assert_eq!(
        usage,
        Some(ContextUsage {
            used_tokens: 12_345,
            max_tokens: Some(200_000),
        })
    );

    wait_turn_terminal(&runtime, thread_id, turn_id).await;

    // Verify snapshot persists `context_usage`, `active_binding_id`, `binding_count`, and turn ordinal.
    let snapshot = runtime.snapshot(thread_id).await.unwrap();
    assert_eq!(
        snapshot.thread.context_usage,
        Some(ContextUsage {
            used_tokens: 12_345,
            max_tokens: Some(200_000),
        })
    );
    assert!(snapshot.thread.active_binding_id.is_some());
    assert_eq!(snapshot.thread.binding_count, 1);
    assert_eq!(snapshot.turns.len(), 1);
    assert_eq!(snapshot.turns[0].ordinal, 1);
    assert_eq!(
        snapshot.turns[0].binding_id,
        snapshot.thread.active_binding_id
    );

    // Verify all live SQLite read queries succeed against the thread.
    let bindings = runtime
        .list_thread_session_bindings(thread_id)
        .await
        .unwrap();
    assert_eq!(bindings.len(), 1);
    assert!(bindings[0].is_active);
    assert_eq!(bindings[0].origin, SessionBindingOrigin::Created);
    assert_eq!(bindings[0].last_seen_turn_ordinal, 1);

    let subagents = runtime.list_thread_subagents(thread_id).await.unwrap();
    assert_eq!(subagents.total_count, 0);
    assert!(subagents.subagents.is_empty());

    let handoffs = runtime
        .list_thread_context_handoffs(thread_id)
        .await
        .unwrap();
    assert!(handoffs.is_empty());

    let missing_handoff = runtime
        .get_thread_context_handoff(thread_id, Uuid::new_v4())
        .await
        .unwrap_err();
    assert_eq!(
        missing_handoff.code(),
        CommandFailureCode::ContextHandoffNotFound
    );

    let missing_subagent = runtime
        .get_thread_subagent_detail(thread_id, Uuid::new_v4())
        .await
        .unwrap_err();
    assert_eq!(
        missing_subagent.code(),
        CommandFailureCode::SubagentNotFound
    );

    // Verify all session-operation action handlers return honest capability, liveness, or target results.
    assert_eq!(
        runtime
            .compact_thread(CompactThreadRequest {
                thread_id,
                custom_instructions: None,
                trigger: CompactionTrigger::Manual,
            })
            .await
            .unwrap_err()
            .code(),
        CommandFailureCode::CompactionUnsupported
    );
    assert_eq!(
        runtime
            .cancel_thread_compaction(thread_id)
            .await
            .unwrap_err()
            .code(),
        CommandFailureCode::TurnNotActive
    );
    assert_eq!(
        runtime
            .fork_thread(ForkThreadRequest {
                source_thread_id: thread_id,
                up_to_turn_id: None,
                target: ForkThreadTarget::CurrentRoot,
                worktree_start_head: None,
                worktree_branch_name: None,
                title: None,
            })
            .await
            .unwrap_err()
            .code(),
        CommandFailureCode::ForkUnsupported
    );
    assert_eq!(
        runtime
            .list_native_sessions(ListNativeSessionsRequest {
                instance_id: "fake".into(),
                workspace_path: None,
                cursor: None,
                limit: None,
            })
            .await
            .unwrap_err()
            .code(),
        CommandFailureCode::NativeSessionListUnsupported
    );
    assert_eq!(
        runtime
            .import_native_sessions(ImportNativeSessionsRequest {
                instance_id: "fake".into(),
                items: Vec::new(),
            })
            .await
            .unwrap_err()
            .code(),
        CommandFailureCode::NativeSessionListUnsupported
    );
    assert_eq!(
        runtime
            .cancel_thread_subagent(CancelSubagentRequest {
                thread_id,
                subagent_id: Uuid::new_v4(),
            })
            .await
            .unwrap_err()
            .code(),
        CommandFailureCode::SubagentNotFound
    );
    let same_provider_preview = runtime
        .preview_provider_switch(ProviderSwitchPreviewRequest {
            thread_id,
            target_instance_id: "fake".into(),
            target_model_id: None,
            carry_context: true,
        })
        .await
        .unwrap();
    assert_eq!(
        same_provider_preview.strategy,
        ContextHandoffStrategy::SameIdentityResume
    );
    assert!(same_provider_preview.will_reuse_existing_binding);
    assert_eq!(
        runtime
            .preview_provider_switch(ProviderSwitchPreviewRequest {
                thread_id,
                target_instance_id: "missing-instance".into(),
                target_model_id: None,
                carry_context: true,
            })
            .await
            .unwrap_err()
            .code(),
        CommandFailureCode::ProviderSwitchTargetUnavailable
    );
    assert_eq!(
        runtime
            .commit_provider_switch(CommitProviderSwitchRequest {
                thread_id,
                target_instance_id: "missing-instance".into(),
                target_model_id: None,
                target_reasoning_effort: None,
                carry_context: true,
                force_cancel_subagents: false,
            })
            .await
            .unwrap_err()
            .code(),
        CommandFailureCode::ProviderSwitchTargetUnavailable
    );
    let switched = runtime
        .commit_provider_switch(CommitProviderSwitchRequest {
            thread_id,
            target_instance_id: "fake".into(),
            target_model_id: None,
            target_reasoning_effort: None,
            carry_context: true,
            force_cancel_subagents: false,
        })
        .await
        .unwrap();
    assert_eq!(
        switched.thread.provider.instance_id.as_deref(),
        Some("fake")
    );
    assert_eq!(
        switched.handoff.as_ref().map(|handoff| handoff.strategy),
        Some(ContextHandoffStrategy::SameIdentityResume)
    );

    // Verify exit summary includes `active_compactions` cleanly.
    let exit_summary = runtime.exit_summary().await;
    assert!(exit_summary.active_compactions.is_empty());
    assert!(!exit_summary.has_pending_work());
}
