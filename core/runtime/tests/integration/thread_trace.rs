//! Integration tests for `AgentRuntime::get_thread_trace`:
//! verifies unpaginated chronological turn assembly, 4 KiB preview capping with
//! `has_more_detail`, live in-flight turn overlay, and per-turn usage joins.

use std::{path::PathBuf, sync::Arc, time::Duration};

use pamu_agent_runtime::{AgentRuntime, NewUsageRecordInput, RuntimeBuilder, model::CreateThread};
use pamu_provider_api::{
    ProviderAdapter, ProviderAuthStatus, ProviderCapabilities, ProviderCommand,
    ProviderDescription, ProviderEvent, ProviderFuture, ProviderLaunchSpec, ProviderSession,
    ProviderStatus, SessionContext, ToolCallStatus, ToolKind, TurnStatus,
};
use tokio::sync::mpsc;
use uuid::Uuid;

use crate::common::{ProviderCapabilitiesTestExt, seed_completed_turns_in_db};

/// Minimal provider fixture emitting a large tool call and optionally staying live.
struct TraceFixtureAdapter;

impl ProviderAdapter for TraceFixtureAdapter {
    fn description(&self) -> ProviderDescription {
        ProviderDescription {
            id: "trace-fixture",
            name: "Trace Fixture",
            supports_server_url: false,
            capabilities: ProviderCapabilities::default().with_overrides(|caps| {
                caps.text_streaming = true;
                caps.interrupt = true;
                caps.approval = false;
                caps.question = false;
                caps.resume = true;
            }),
        }
    }

    fn probe(
        &self,
        _settings: pamu_provider_api::ResolvedProviderLaunch,
    ) -> ProviderFuture<ProviderStatus> {
        Box::pin(async {
            ProviderStatus::available(
                "1.0.0",
                None,
                ProviderAuthStatus::Authenticated {
                    label: Some("Fixture".into()),
                    account: None,
                },
            )
        })
    }

    fn connect(
        &self,
        _context: SessionContext,
    ) -> ProviderFuture<Result<ProviderSession, pamu_provider_api::ProviderError>> {
        Box::pin(async move {
            let (commands, mut input) = mpsc::channel(16);
            let (output, events) = mpsc::channel(64);
            tokio::spawn(async move {
                while let Some(command) = input.recv().await {
                    match command {
                        ProviderCommand::Start { turn_id, input } => {
                            let _ = output.send(ProviderEvent::TurnStarted { turn_id }).await;
                            let _ = output
                                .send(ProviderEvent::ToolCallStarted {
                                    turn_id,
                                    call_id: "call-large".into(),
                                    kind: ToolKind::Command,
                                    tool_name: "bash".into(),
                                    title: "Dump trace log".into(),
                                    command: Some("cat trace.log".into()),
                                    input: None,
                                })
                                .await;
                            let _ = output
                                .send(ProviderEvent::ToolCallCompleted {
                                    turn_id,
                                    call_id: "call-large".into(),
                                    status: ToolCallStatus::Completed,
                                    output: Some(format!("{}TRACE-TAIL", "Z".repeat(6 * 1024))),
                                    result: None,
                                    exit_code: Some(0),
                                    error: None,
                                })
                                .await;
                            if input.prompt == "stay-live" {
                                continue;
                            }
                            let _ = output
                                .send(ProviderEvent::TextDelta {
                                    turn_id,
                                    text: "done".into(),
                                })
                                .await;
                            let _ = output
                                .send(ProviderEvent::TurnFinished {
                                    turn_id,
                                    status: TurnStatus::Completed,
                                    error: None,
                                    failure: None,
                                })
                                .await;
                        }
                        ProviderCommand::Interrupt { turn_id } => {
                            let _ = output
                                .send(ProviderEvent::TurnFinished {
                                    turn_id,
                                    status: TurnStatus::Interrupted,
                                    error: None,
                                    failure: None,
                                })
                                .await;
                        }
                        ProviderCommand::Respond { .. }
                        | ProviderCommand::Compact { .. }
                        | ProviderCommand::CancelSubagent { .. }
                        | ProviderCommand::Steer { .. } => {}
                        ProviderCommand::Shutdown => break,
                    }
                }
            });
            Ok(ProviderSession { commands, events })
        })
    }
}

/// Builds a `CreateThread` input bound to `TraceFixtureAdapter`.
fn trace_thread_input(workspace: PathBuf) -> CreateThread {
    CreateThread {
        workspace,
        worktree_path: None,
        worktree_branch: None,
        worktree_strategy: None,
        provider: ProviderLaunchSpec::new("trace-fixture"),
        instance_id: None,
        permission_mode: None,
        model_id: Some("fixture-model".into()),
        reasoning_effort: None,
        side_chat_parent_thread_id: None,
    }
}

/// Waits until a submitted turn finishes or hits the timeout.
async fn wait_turn_terminal(runtime: &AgentRuntime, thread_id: Uuid, turn_id: Uuid) {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    loop {
        let snap = runtime.snapshot(thread_id).await.unwrap();
        if snap
            .turns
            .iter()
            .any(|turn| turn.id == turn_id && turn.status.is_terminal())
        {
            return;
        }
        assert!(tokio::time::Instant::now() < deadline);
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
}

/// Verifies `get_thread_trace` returns all turns beyond snapshot paging, caps large tool items
/// to previews with `has_more_detail`, joins per-turn usage, and overlays an active live turn.
#[tokio::test]
async fn get_thread_trace_returns_unpaginated_preview_turns_usage_and_live_overlay() {
    let dir = tempfile::tempdir().unwrap();
    let workspace = dir.path().join("ws");
    std::fs::create_dir_all(&workspace).unwrap();
    let db_path = dir.path().join("trace.sqlite3");

    let runtime = RuntimeBuilder::new(
        &db_path,
        [Arc::new(TraceFixtureAdapter) as Arc<dyn ProviderAdapter>],
    )
    .build()
    .unwrap();
    let thread = runtime
        .create_thread(trace_thread_input(workspace))
        .await
        .unwrap();
    drop(runtime);

    seed_completed_turns_in_db(&db_path, thread.id, 65, |idx| {
        (format!("prompt-{idx}"), format!("answer-{idx}"))
    });

    let runtime = RuntimeBuilder::new(
        &db_path,
        [Arc::new(TraceFixtureAdapter) as Arc<dyn ProviderAdapter>],
    )
    .build()
    .unwrap();

    let completed_turn_id = Uuid::new_v4();
    runtime
        .send(thread.id, completed_turn_id, "large-tool".into())
        .await
        .unwrap();
    wait_turn_terminal(&runtime, thread.id, completed_turn_id).await;

    runtime
        .record_usage(NewUsageRecordInput {
            turn_id: completed_turn_id,
            thread_id: Some(thread.id),
            workspace_id: thread.workspace_id,
            thread_title_snapshot: None,
            instance_id: Some(thread.instance_id.clone()),
            provider: thread.provider.provider.clone(),
            native_session_id: None,
            model_id: Some("fixture-model".into()),
            started_at: 1_000,
            completed_at: 2_500,
            duration_ms: Some(1_500),
            input_tokens: 1_200,
            output_tokens: 400,
            cache_read_tokens: 800,
            cache_write_tokens: 0,
            reasoning_tokens: 150,
            reported_cost_nanodollars: Some(12_000_000),
        })
        .await
        .unwrap();

    let live_turn_id = Uuid::new_v4();
    runtime
        .send(thread.id, live_turn_id, "stay-live".into())
        .await
        .unwrap();
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    loop {
        let trace = runtime.get_thread_trace(thread.id).await.unwrap();
        if trace
            .turns
            .iter()
            .any(|turn| turn.id == live_turn_id && !turn.items.is_empty())
        {
            break;
        }
        assert!(tokio::time::Instant::now() < deadline);
        tokio::time::sleep(Duration::from_millis(10)).await;
    }

    let trace = runtime.get_thread_trace(thread.id).await.unwrap();
    assert_eq!(trace.turns.len(), 67);
    assert_eq!(trace.turns[0].prompt, "prompt-0");
    assert_eq!(trace.turns[65].id, completed_turn_id);
    assert_eq!(trace.turns[66].id, live_turn_id);
    assert!(!trace.turns[66].status.is_terminal());

    let completed_tool = trace.turns[65]
        .items
        .iter()
        .find_map(|item| match item {
            pamu_agent_runtime::model::TurnItem::ToolCall {
                id,
                output,
                has_more_detail,
                ..
            } => Some((id.clone(), output.clone(), *has_more_detail)),
            _ => None,
        })
        .expect("completed tool item present");
    assert!(
        completed_tool.2,
        "large completed tool output must cap to preview"
    );
    assert!(completed_tool.1.unwrap_or_default().len() <= 4096);

    let detail = runtime
        .get_turn_item_detail(thread.id, completed_turn_id, &completed_tool.0)
        .await
        .unwrap();
    match detail {
        pamu_agent_runtime::model::TurnItemDetail::ToolCall { output, .. } => {
            let full = output.unwrap_or_default();
            assert!(full.len() > 6 * 1024);
            assert!(full.ends_with("TRACE-TAIL"));
        }
        _ => panic!("expected tool call detail"),
    }

    assert_eq!(trace.turn_usage.len(), 1);
    assert_eq!(trace.turn_usage[0].turn_id, completed_turn_id);
    assert_eq!(trace.turn_usage[0].duration_ms, Some(1_500));
    assert_eq!(trace.turn_usage[0].tokens.input_tokens, 1_200);
    assert_eq!(trace.turn_usage[0].tokens.cache_read_tokens, 800);
    assert_eq!(trace.turn_usage[0].cost_nanodollars, Some(12_000_000));
    assert_eq!(trace.usage_summary.turns, 1);

    runtime.interrupt(thread.id, live_turn_id).await.unwrap();
    runtime.shutdown().await;
}

/// Verifies `get_thread_trace` caps retained turns to `MAX_THREAD_TRACE_TURNS` (500)
/// and reports `total_turn_count` and `omitted_older_turn_count` accurately.
#[tokio::test]
async fn get_thread_trace_caps_turns_to_max_retained_limit() {
    use pamu_agent_runtime::model::MAX_THREAD_TRACE_TURNS;

    let dir = tempfile::tempdir().unwrap();
    let workspace = dir.path().join("ws");
    std::fs::create_dir_all(&workspace).unwrap();
    let db_path = dir.path().join("trace-cap.sqlite3");

    let runtime = RuntimeBuilder::new(
        &db_path,
        [Arc::new(TraceFixtureAdapter) as Arc<dyn ProviderAdapter>],
    )
    .build()
    .unwrap();
    let thread = runtime
        .create_thread(trace_thread_input(workspace))
        .await
        .unwrap();
    drop(runtime);

    seed_completed_turns_in_db(&db_path, thread.id, MAX_THREAD_TRACE_TURNS + 5, |idx| {
        (format!("prompt-{idx}"), format!("answer-{idx}"))
    });

    let runtime = RuntimeBuilder::new(
        &db_path,
        [Arc::new(TraceFixtureAdapter) as Arc<dyn ProviderAdapter>],
    )
    .build()
    .unwrap();
    let trace = runtime.get_thread_trace(thread.id).await.unwrap();
    assert_eq!(trace.turns.len(), MAX_THREAD_TRACE_TURNS);
    assert_eq!(trace.total_turn_count, (MAX_THREAD_TRACE_TURNS + 5) as u64);
    assert_eq!(trace.omitted_older_turn_count, 5);
    assert_eq!(trace.turns[0].prompt, "prompt-5");
    runtime.shutdown().await;
}
