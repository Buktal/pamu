//! Integration tests for single-thread full export (`.md` and `.json`):
//! verifies 200+ turn completeness without pagination truncation, archived/read-only export access,
//! structured metadata/items/plan inclusion, and safe filename sanitization.

use crate::common;
use crate::common::ProviderCapabilitiesTestExt;

use std::{path::PathBuf, sync::Arc, time::Duration};

use pamu_agent_runtime::{AgentRuntime, export::ThreadExportFormat, model::CreateThread};
use pamu_provider_api::{
    PlanStep, PlanStepStatus, ProviderAdapter, ProviderAuthStatus, ProviderCapabilities,
    ProviderCommand, ProviderDescription, ProviderEvent, ProviderFuture, ProviderLaunchSpec,
    ProviderSession, ProviderStatus, SessionContext, ToolCallStatus, ToolKind, TurnStatus,
};
use tokio::sync::mpsc;
use uuid::Uuid;

use common::seed_completed_turns_in_db;

/// Minimal provider fixture producing deterministic text, reasoning, tool call, and plan items.
struct ExportFixtureAdapter;

impl ProviderAdapter for ExportFixtureAdapter {
    fn description(&self) -> ProviderDescription {
        ProviderDescription {
            id: "export-fixture",
            name: "Export Fixture",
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
                            let prompt = input.prompt;
                            let _ = output.send(ProviderEvent::TurnStarted { turn_id }).await;
                            if prompt == "live-large-tool" {
                                let large_output =
                                    format!("{}TAIL-MARKER-END", "X".repeat(6 * 1024));
                                let _ = output
                                    .send(ProviderEvent::ToolCallStarted {
                                        turn_id,
                                        call_id: "call-large".into(),
                                        kind: ToolKind::Command,
                                        tool_name: "bash".into(),
                                        title: "Dump large log".into(),
                                        command: Some("cat big.log".into()),
                                        input: None,
                                    })
                                    .await;
                                let _ = output
                                    .send(ProviderEvent::ToolCallCompleted {
                                        turn_id,
                                        call_id: "call-large".into(),
                                        status: ToolCallStatus::Completed,
                                        output: Some(large_output),
                                        result: None,
                                        exit_code: Some(0),
                                        error: None,
                                    })
                                    .await;
                                // Keep the turn active until interrupted or shut down so export runs while live.
                                continue;
                            }
                            if prompt == "rich-turn" {
                                let _ = output
                                    .send(ProviderEvent::ReasoningDelta {
                                        turn_id,
                                        item_id: "r-1".into(),
                                        text: "Analyzing repository structure".into(),
                                    })
                                    .await;
                                let _ = output
                                    .send(ProviderEvent::ReasoningCompleted {
                                        turn_id,
                                        item_id: "r-1".into(),
                                    })
                                    .await;
                                let _ = output
                                    .send(ProviderEvent::ToolCallStarted {
                                        turn_id,
                                        call_id: "call-1".into(),
                                        kind: ToolKind::Command,
                                        tool_name: "bash".into(),
                                        title: "Run cargo test".into(),
                                        command: Some("cargo test".into()),
                                        input: None,
                                    })
                                    .await;
                                let _ = output
                                    .send(ProviderEvent::ToolCallCompleted {
                                        turn_id,
                                        call_id: "call-1".into(),
                                        status: ToolCallStatus::Completed,
                                        output: Some("all tests passed".into()),
                                        result: None,
                                        exit_code: Some(0),
                                        error: None,
                                    })
                                    .await;
                                let _ = output
                                    .send(ProviderEvent::PlanUpdated {
                                        turn_id,
                                        explanation: Some("Export verification plan".into()),
                                        steps: vec![
                                            PlanStep {
                                                id: "step-1".into(),
                                                content: "Serialize turns".into(),
                                                status: PlanStepStatus::Completed,
                                            },
                                            PlanStep {
                                                id: "step-2".into(),
                                                content: "Verify JSON".into(),
                                                status: PlanStepStatus::InProgress,
                                            },
                                        ],
                                    })
                                    .await;
                            }
                            let _ = output
                                .send(ProviderEvent::TextDelta {
                                    turn_id,
                                    text: format!("answer-for:{prompt}"),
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

/// Builds a `CreateThread` input for export tests.
fn export_thread_input(workspace: PathBuf) -> CreateThread {
    CreateThread {
        workspace,
        worktree_path: None,
        worktree_branch: None,
        worktree_strategy: None,
        provider: ProviderLaunchSpec::new("export-fixture"),
        instance_id: None,
        permission_mode: None,
        model_id: None,
        reasoning_effort: None,
        side_chat_parent_thread_id: None,
    }
}

/// Waits until a submitted turn reaches a terminal state.
async fn wait_turn_done(runtime: &AgentRuntime, thread_id: Uuid, turn_id: Uuid) {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    loop {
        let snap = runtime.snapshot(thread_id).await.unwrap();
        if snap
            .turns
            .iter()
            .any(|t| t.id == turn_id && t.status.is_terminal())
        {
            return;
        }
        assert!(tokio::time::Instant::now() < deadline);
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
}

/// Verifies full `.md` and `.json` export across 220 turns (exceeding the 200-turn page cap)
/// without truncation, including prompts, responses, turn items, metadata, and execution plan.
#[tokio::test]
async fn exports_220_turn_thread_completely_as_markdown_and_json() {
    let dir = tempfile::tempdir().unwrap();
    let workspace = dir.path().join("ws");
    std::fs::create_dir_all(&workspace).unwrap();
    let db_path = dir.path().join("export-220.sqlite3");

    let runtime = pamu_agent_runtime::RuntimeBuilder::new(
        &db_path,
        [Arc::new(ExportFixtureAdapter) as Arc<dyn ProviderAdapter>],
    )
    .build()
    .unwrap();

    let thread = runtime
        .create_thread(export_thread_input(workspace.clone()))
        .await
        .unwrap();
    runtime
        .rename_thread(thread.id, "长历史导出: /测试*会话?".into())
        .await
        .unwrap();

    // Seed 219 completed historical turns into the closed SQLite file, then reopen runtime and run 1 rich turn
    // so the thread holds 220 chronological turns plus reasoning, tool call, and execution plan.
    drop(runtime);
    seed_completed_turns_in_db(&db_path, thread.id, 219, |idx| {
        let ordinal = idx + 1;
        (
            format!("prompt-turn-{ordinal:03}"),
            format!("response-turn-{ordinal:03}"),
        )
    });
    let runtime = pamu_agent_runtime::RuntimeBuilder::new(
        &db_path,
        [Arc::new(ExportFixtureAdapter) as Arc<dyn ProviderAdapter>],
    )
    .build()
    .unwrap();

    let rich_turn_id = Uuid::new_v4();
    runtime
        .send(thread.id, rich_turn_id, "rich-turn".into())
        .await
        .unwrap();
    wait_turn_done(&runtime, thread.id, rich_turn_id).await;

    // Confirm paginated snapshot is capped at 200 turns while full export still returns all 220 turns.
    let snap = runtime.snapshot(thread.id).await.unwrap();
    assert_eq!(snap.turns.len(), 200);
    assert!(snap.has_more_history);
    assert_eq!(snap.total_turn_count, 220);

    // Markdown export assertions.
    let md = runtime
        .export_thread_content(thread.id, ThreadExportFormat::Markdown)
        .await
        .unwrap();
    assert_eq!(md.thread_id, thread.id);
    assert_eq!(md.format, ThreadExportFormat::Markdown);
    assert_eq!(md.turn_count, 220);
    assert!(md.suggested_file_name.ends_with(".md"));
    assert!(!md.suggested_file_name.contains([':', '/', '*', '?']));
    assert!(md.content.contains("# 长历史导出: /测试*会话?"));
    assert!(md.content.contains("prompt-turn-001"));
    assert!(md.content.contains("response-turn-001"));
    assert!(md.content.contains("prompt-turn-219"));
    assert!(md.content.contains("response-turn-219"));
    assert!(md.content.contains("answer-for:rich-turn"));
    assert!(md.content.contains("Run cargo test"));
    assert!(md.content.contains("Serialize turns"));
    assert!(
        md.content.find("prompt-turn-001").unwrap() < md.content.find("prompt-turn-219").unwrap(),
        "turns must be exported in chronological order"
    );

    // JSON export assertions.
    let json_export = runtime
        .export_thread_content(thread.id, ThreadExportFormat::Json)
        .await
        .unwrap();
    assert_eq!(json_export.turn_count, 220);
    assert!(json_export.suggested_file_name.ends_with(".json"));
    let parsed: serde_json::Value = serde_json::from_str(&json_export.content).unwrap();
    assert_eq!(parsed["schemaVersion"], 1);
    assert_eq!(parsed["turnCount"], 220);
    assert_eq!(parsed["thread"]["id"], thread.id.to_string());
    assert_eq!(parsed["thread"]["title"], "长历史导出: /测试*会话?");
    let turns = parsed["turns"].as_array().unwrap();
    assert_eq!(turns.len(), 220);
    assert_eq!(turns[0]["prompt"], "prompt-turn-001");
    assert_eq!(turns[0]["response"], "response-turn-001");
    assert_eq!(turns[218]["prompt"], "prompt-turn-219");
    assert_eq!(turns[219]["prompt"], "rich-turn");
    assert_eq!(turns[219]["response"], "answer-for:rich-turn");
    assert_eq!(parsed["plan"]["explanation"], "Export verification plan");
}

/// Verifies archived threads retain complete exportable history after reopening.
#[tokio::test]
async fn exports_archived_thread_after_reopening() {
    let dir = tempfile::tempdir().unwrap();
    let workspace = dir.path().join("ws");
    std::fs::create_dir_all(&workspace).unwrap();
    let db_path = dir.path().join("export-readonly.sqlite3");

    let rt = pamu_agent_runtime::RuntimeBuilder::new(
        &db_path,
        [Arc::new(ExportFixtureAdapter) as Arc<dyn ProviderAdapter>],
    )
    .build()
    .unwrap();
    let thread = rt
        .create_thread(export_thread_input(workspace.clone()))
        .await
        .unwrap();
    let turn_id = Uuid::new_v4();
    rt.send(thread.id, turn_id, "archived-prompt".into())
        .await
        .unwrap();
    wait_turn_done(&rt, thread.id, turn_id).await;
    rt.archive_thread(thread.id).await.unwrap();
    drop(rt);

    let reopened_rt = pamu_agent_runtime::RuntimeBuilder::new(
        &db_path,
        [Arc::new(ExportFixtureAdapter) as Arc<dyn ProviderAdapter>],
    )
    .build()
    .unwrap();

    let exported = reopened_rt
        .export_thread_content(thread.id, ThreadExportFormat::Markdown)
        .await
        .unwrap();
    assert_eq!(exported.turn_count, 1);
    assert!(exported.content.contains("archived-prompt"));
    assert!(exported.content.contains("answer-for:archived-prompt"));
    assert!(exported.content.contains("Archived"));
}

/// Verifies exporting while a turn is still live includes full >4 KiB tool output without snapshot truncation.
#[tokio::test]
async fn exports_active_live_turn_tool_output_without_4kib_truncation() {
    let dir = tempfile::tempdir().unwrap();
    let workspace = dir.path().join("ws");
    std::fs::create_dir_all(&workspace).unwrap();
    let db_path = dir.path().join("export-live.sqlite3");

    let rt = pamu_agent_runtime::RuntimeBuilder::new(
        &db_path,
        [Arc::new(ExportFixtureAdapter) as Arc<dyn ProviderAdapter>],
    )
    .build()
    .unwrap();
    let thread = rt
        .create_thread(export_thread_input(workspace))
        .await
        .unwrap();
    let turn_id = Uuid::new_v4();
    rt.send(thread.id, turn_id, "live-large-tool".into())
        .await
        .unwrap();

    // Wait until the live snapshot shows the completed >4 KiB tool call (marked truncated in snapshot).
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    loop {
        let snap = rt.snapshot(thread.id).await.unwrap();
        let has_tool = snap
            .turns
            .iter()
            .any(|t| t.id == turn_id && t.status == TurnStatus::Running && !t.items.is_empty());
        if has_tool {
            break;
        }
        assert!(tokio::time::Instant::now() < deadline);
        tokio::time::sleep(Duration::from_millis(10)).await;
    }

    let exported = rt
        .export_thread_content(thread.id, ThreadExportFormat::Json)
        .await
        .unwrap();
    assert!(
        exported.content.contains("TAIL-MARKER-END"),
        "live-turn export must include the full tool output without 4 KiB snapshot truncation"
    );

    rt.interrupt(thread.id, turn_id).await.unwrap();
    wait_turn_done(&rt, thread.id, turn_id).await;
}
