//! Integration tests for full-text search:
//! FTS5 trigram (>= 3 chars), bounded short-query scan (1-2 chars), workspace isolation,
//! archive and tool/reasoning exclusion, index lifecycle consistency, and hard capacity caps.

use crate::common::ProviderCapabilitiesTestExt;
use std::{path::Path, sync::Arc, time::Duration};

use pamu_provider_api::{
    FailureCategory, PlanStep, PlanStepStatus, ProviderAdapter, ProviderAuthStatus,
    ProviderCapabilities, ProviderCommand, ProviderDescription, ProviderEvent, ProviderFailure,
    ProviderFuture, ProviderLaunchSpec, ProviderSession, ProviderStatus, SessionContext,
    ToolCallStatus, ToolKind, TurnStatus,
};
use tokio::sync::mpsc;
use uuid::Uuid;

use pamu_agent_runtime::{
    AgentRuntime, RuntimeOptions, SEARCH_SNIPPET_MAX_CHARS, SearchPolicy, ThreadSearchMatchKind,
    ThreadSearchMode, ThreadSearchQuery,
    model::{CreateThread, Thread},
};

/// Deterministic provider fixture emitting assistant prose alongside excluded tool, reasoning, plan, and failure items.
struct SearchFixtureAdapter;

impl ProviderAdapter for SearchFixtureAdapter {
    /// Returns static provider metadata for the search fixture adapter.
    fn description(&self) -> ProviderDescription {
        ProviderDescription {
            id: "search-fixture",
            name: "Search Fixture",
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

    /// Reports available so tests can bind threads without probing external binaries.
    fn probe(
        &self,
        _settings: pamu_provider_api::ResolvedProviderLaunch,
    ) -> ProviderFuture<ProviderStatus> {
        Box::pin(async {
            ProviderStatus::available(
                "1.0.0",
                None,
                ProviderAuthStatus::Authenticated {
                    label: Some("SearchFixture".into()),
                    account: None,
                },
            )
        })
    }

    /// Completes each turn with scripted assistant prose and excluded tool/reasoning/plan items.
    fn connect(
        &self,
        _context: SessionContext,
    ) -> ProviderFuture<Result<ProviderSession, pamu_provider_api::ProviderError>> {
        Box::pin(async move {
            let (commands, mut input) = mpsc::channel(32);
            let (output, events) = mpsc::channel(64);
            tokio::spawn(async move {
                while let Some(command) = input.recv().await {
                    match command {
                        ProviderCommand::Start { turn_id, input } => {
                            let prompt = input.prompt;
                            let _ = output.send(ProviderEvent::TurnStarted { turn_id }).await;
                            if prompt.starts_with("noisy:") {
                                let _ = output
                                    .send(ProviderEvent::ReasoningDelta {
                                        turn_id,
                                        item_id: format!("reason-{turn_id}"),
                                        text: "EXCLUDED_REASONING_TOKEN 思考密钥".into(),
                                    })
                                    .await;
                                let _ = output
                                    .send(ProviderEvent::ToolCallStarted {
                                        turn_id,
                                        call_id: format!("call-{turn_id}"),
                                        kind: ToolKind::Command,
                                        tool_name: "shell".into(),
                                        title: "Run diagnostic".into(),
                                        command: Some("cat EXCLUDED_TOOL_CMD".into()),
                                        input: Some("EXCLUDED_TOOL_INPUT".into()),
                                    })
                                    .await;
                                let _ = output
                                    .send(ProviderEvent::ToolCallOutputDelta {
                                        turn_id,
                                        call_id: format!("call-{turn_id}"),
                                        chunk: "EXCLUDED_TOOL_OUTPUT 原始工具输出".into(),
                                    })
                                    .await;
                                let _ = output
                                    .send(ProviderEvent::ToolCallCompleted {
                                        turn_id,
                                        call_id: format!("call-{turn_id}"),
                                        status: ToolCallStatus::Completed,
                                        output: None,
                                        result: Some("EXCLUDED_TOOL_RESULT".into()),
                                        exit_code: Some(0),
                                        error: None,
                                    })
                                    .await;
                                let _ = output
                                    .send(ProviderEvent::PlanUpdated {
                                        turn_id,
                                        explanation: Some("EXCLUDED_PLAN_NOTE".into()),
                                        steps: vec![PlanStep {
                                            id: "step-1".into(),
                                            content: "EXCLUDED_PLAN_STEP".into(),
                                            status: PlanStepStatus::Completed,
                                        }],
                                    })
                                    .await;
                                let _ = output
                                    .send(ProviderEvent::TextDelta {
                                        turn_id,
                                        text: "Visible assistant reply about 认证流程 and OAuthRefreshToken.".into(),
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
                            } else if prompt.starts_with("fail:") {
                                let _ = output
                                    .send(ProviderEvent::TurnFinished {
                                        turn_id,
                                        status: TurnStatus::Failed,
                                        error: Some("EXCLUDED_FAILURE_TEXT".into()),
                                        failure: Some(ProviderFailure {
                                            category: FailureCategory::Provider,
                                            code: Some("EXCLUDED_FAIL_CODE".into()),
                                            summary: "EXCLUDED_FAILURE_SUMMARY".into(),
                                            detail: Some("EXCLUDED_FAILURE_DETAIL".into()),
                                            retryable: true,
                                            reset_at_ms: None,
                                            retry_after_ms: None,
                                        }),
                                    })
                                    .await;
                            } else if let Some(reply) = prompt.strip_prefix("reply:") {
                                let _ = output
                                    .send(ProviderEvent::TextDelta {
                                        turn_id,
                                        text: reply.to_string(),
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
                            } else {
                                let _ = output
                                    .send(ProviderEvent::TextDelta {
                                        turn_id,
                                        text: format!("assistant-ack:{prompt}"),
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
                        }
                        ProviderCommand::Interrupt { .. }
                        | ProviderCommand::Respond { .. }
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

/// Creates a fixture thread bound to `workspace` under `search-fixture`.
async fn create_search_thread(runtime: &AgentRuntime, workspace: &Path) -> Thread {
    runtime
        .create_thread(CreateThread {
            workspace: workspace.to_path_buf(),
            worktree_path: None,
            worktree_branch: None,
            worktree_strategy: None,
            provider: ProviderLaunchSpec::new("search-fixture"),
            instance_id: None,
            permission_mode: None,
            model_id: None,
            reasoning_effort: None,
            side_chat_parent_thread_id: None,
        })
        .await
        .expect("create search thread")
}

/// Opens a fresh runtime in `dir` backed by the deterministic search fixture adapter.
fn open_search_runtime(dir: &Path) -> AgentRuntime {
    pamu_agent_runtime::RuntimeBuilder::new(
        dir.join("agent.sqlite3"),
        [Arc::new(SearchFixtureAdapter) as Arc<dyn ProviderAdapter>],
    )
    .build()
    .expect("open search test runtime")
}

/// Sends one turn and waits until it reaches a terminal status in SQLite.
async fn send_and_wait_terminal(
    runtime: &AgentRuntime,
    thread_id: Uuid,
    prompt: impl Into<String>,
) -> Uuid {
    let turn_id = Uuid::new_v4();
    runtime
        .send(thread_id, turn_id, prompt.into())
        .await
        .expect("send turn");
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    loop {
        let snapshot = runtime.snapshot(thread_id).await.expect("snapshot");
        if snapshot
            .turns
            .iter()
            .any(|turn| turn.id == turn_id && turn.completed_at.is_some())
        {
            return turn_id;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "timed out waiting for turn {turn_id} to complete"
        );
        tokio::time::sleep(Duration::from_millis(15)).await;
    }
}

#[tokio::test]
async fn fts5_trigram_searches_titles_prompts_and_assistant_prose_while_excluding_noise() {
    let temp = tempfile::tempdir().unwrap();
    let ws = temp.path().join("ws-alpha");
    std::fs::create_dir_all(&ws).unwrap();
    let runtime = open_search_runtime(temp.path());

    let thread = create_search_thread(&runtime, &ws).await;
    runtime
        .rename_thread(thread.id, "分布式认证网关排查".into())
        .await
        .unwrap();
    let noisy_turn = send_and_wait_terminal(&runtime, thread.id, "noisy:check auth pipeline").await;
    let _failed_turn = send_and_wait_terminal(&runtime, thread.id, "fail:simulate error").await;

    // Title hit (>= 3 Chinese chars) uses FTS5 trigram.
    let title_res = runtime
        .search_threads(ThreadSearchQuery {
            query: "认证网关".into(),
            workspace_id: None,
            limit: None,
            include_archived: false,
        })
        .await
        .unwrap();
    assert_eq!(title_res.mode, ThreadSearchMode::FtsTrigram);
    assert!(!title_res.degraded_short_query);
    assert_eq!(title_res.hits.len(), 1);
    assert_eq!(title_res.hits[0].thread_id, thread.id);
    assert_eq!(title_res.hits[0].turn_id, None);
    assert_eq!(title_res.hits[0].kind, ThreadSearchMatchKind::Title);

    // User prompt hit (English >= 3 chars, case-insensitive).
    let prompt_res = runtime
        .search_threads(ThreadSearchQuery {
            query: "PIPELINE".into(),
            workspace_id: thread.workspace_id,
            limit: None,
            include_archived: false,
        })
        .await
        .unwrap();
    assert_eq!(prompt_res.mode, ThreadSearchMode::FtsTrigram);
    assert_eq!(prompt_res.hits.len(), 1);
    assert_eq!(prompt_res.hits[0].turn_id, Some(noisy_turn));
    assert_eq!(prompt_res.hits[0].kind, ThreadSearchMatchKind::User);
    assert!(prompt_res.hits[0].snippet.contains("pipeline"));

    // Assistant prose hit (English & Chinese >= 3 chars).
    let assistant_res = runtime
        .search_threads(ThreadSearchQuery {
            query: "OAuthRefreshToken".into(),
            workspace_id: None,
            limit: None,
            include_archived: false,
        })
        .await
        .unwrap();
    assert_eq!(assistant_res.hits.len(), 1);
    assert_eq!(assistant_res.hits[0].turn_id, Some(noisy_turn));
    assert_eq!(assistant_res.hits[0].kind, ThreadSearchMatchKind::Assistant);

    // Excluded content (reasoning, tool command/input/output/result, plan, failure) never matches.
    for excluded in [
        "EXCLUDED_REASONING_TOKEN",
        "思考密钥",
        "EXCLUDED_TOOL_CMD",
        "EXCLUDED_TOOL_INPUT",
        "EXCLUDED_TOOL_OUTPUT",
        "原始工具输出",
        "EXCLUDED_TOOL_RESULT",
        "EXCLUDED_PLAN_NOTE",
        "EXCLUDED_PLAN_STEP",
        "EXCLUDED_FAILURE_TEXT",
        "EXCLUDED_FAILURE_SUMMARY",
    ] {
        let res = runtime
            .search_threads(ThreadSearchQuery {
                query: excluded.into(),
                workspace_id: None,
                limit: None,
                include_archived: false,
            })
            .await
            .unwrap();
        assert!(
            res.hits.is_empty(),
            "excluded content {excluded} must not appear in search hits"
        );
    }

    // FTS5 special syntax / punctuation never throws SQL errors.
    for tricky in [
        "OAuth\"Refresh\"",
        "foo OR bar NOT baz",
        "NEAR(one, two)",
        "prefix* (group) col:val",
        "---***///",
    ] {
        let res = runtime
            .search_threads(ThreadSearchQuery {
                query: tricky.into(),
                workspace_id: None,
                limit: None,
                include_archived: false,
            })
            .await;
        assert!(res.is_ok(), "tricky FTS5 query {tricky} must not fail");
    }
}

#[tokio::test]
async fn short_one_and_two_char_queries_degrade_to_bounded_scan_and_exclude_noise() {
    let temp = tempfile::tempdir().unwrap();
    let ws = temp.path().join("ws-short");
    std::fs::create_dir_all(&ws).unwrap();
    let runtime = open_search_runtime(temp.path());

    let thread = create_search_thread(&runtime, &ws).await;
    let turn_id = send_and_wait_terminal(&runtime, thread.id, "noisy:请检查部署状态").await;

    // 2-char Chinese query ("认证" in assistant prose) degrades to ShortScan.
    let res = runtime
        .search_threads(ThreadSearchQuery {
            query: "认证".into(),
            workspace_id: thread.workspace_id,
            limit: None,
            include_archived: false,
        })
        .await
        .unwrap();
    assert_eq!(res.mode, ThreadSearchMode::ShortScan);
    assert!(res.degraded_short_query);
    assert!(
        res.hits
            .iter()
            .any(|hit| hit.turn_id == Some(turn_id) && hit.kind == ThreadSearchMatchKind::Assistant)
    );

    // 1-char Chinese query ("署" in prompt) also finds the turn via ShortScan.
    let single_char = runtime
        .search_threads(ThreadSearchQuery {
            query: "署".into(),
            workspace_id: None,
            limit: None,
            include_archived: false,
        })
        .await
        .unwrap();
    assert_eq!(single_char.mode, ThreadSearchMode::ShortScan);
    assert!(single_char.degraded_short_query);
    assert!(
        single_char
            .hits
            .iter()
            .any(|hit| hit.turn_id == Some(turn_id) && hit.kind == ThreadSearchMatchKind::User)
    );

    // Short scan must still exclude reasoning & tool output noise ("密钥" only appears in reasoning).
    let noise = runtime
        .search_threads(ThreadSearchQuery {
            query: "密钥".into(),
            workspace_id: None,
            limit: None,
            include_archived: false,
        })
        .await
        .unwrap();
    assert!(noise.hits.is_empty());
}

#[tokio::test]
async fn multi_word_short_chinese_queries_match_non_adjacent_tokens_and_require_all_tokens() {
    let temp = tempfile::tempdir().unwrap();
    let ws = temp.path().join("ws-multi-short");
    std::fs::create_dir_all(&ws).unwrap();
    let runtime = open_search_runtime(temp.path());

    let thread = create_search_thread(&runtime, &ws).await;
    runtime
        .rename_thread(thread.id, "多词中文短查询回归测试".into())
        .await
        .unwrap();
    let both_turn = send_and_wait_terminal(&runtime, thread.id, "reply:用户登录时系统报错").await;
    let _only_login =
        send_and_wait_terminal(&runtime, thread.id, "reply:用户登录成功没有任何异常").await;
    let _only_error =
        send_and_wait_terminal(&runtime, thread.id, "reply:后台定时任务系统报错").await;
    let mixed_turn =
        send_and_wait_terminal(&runtime, thread.id, "reply:OAuth 回调阶段触发报错").await;

    // Two 2-char Chinese tokens separated by whitespace must match non-adjacent text containing both tokens.
    let res = runtime
        .search_threads(ThreadSearchQuery {
            query: "登录 报错".into(),
            workspace_id: thread.workspace_id,
            limit: None,
            include_archived: false,
        })
        .await
        .unwrap();
    assert_eq!(res.mode, ThreadSearchMode::ShortScan);
    assert!(res.degraded_short_query);
    let matched_turns: Vec<Option<Uuid>> = res.hits.iter().map(|hit| hit.turn_id).collect();
    assert_eq!(matched_turns, vec![Some(both_turn)]);
    assert!(res.hits[0].snippet.contains("登录"));
    assert!(res.hits[0].snippet.contains("报错"));

    // Mixed >= 3 char token + 2-char token routes through FTS5 trigram on the long token and verifies all tokens.
    let mixed_res = runtime
        .search_threads(ThreadSearchQuery {
            query: "oauth 报错".into(),
            workspace_id: thread.workspace_id,
            limit: None,
            include_archived: false,
        })
        .await
        .unwrap();
    assert_eq!(mixed_res.mode, ThreadSearchMode::FtsTrigram);
    assert!(!mixed_res.degraded_short_query);
    assert_eq!(
        mixed_res
            .hits
            .iter()
            .map(|hit| hit.turn_id)
            .collect::<Vec<_>>(),
        vec![Some(mixed_turn)]
    );
}

#[tokio::test]
async fn search_respects_workspace_scope_archive_exclusion_and_rename_delete_index_sync() {
    let temp = tempfile::tempdir().unwrap();
    let ws_a = temp.path().join("ws-a");
    let ws_b = temp.path().join("ws-b");
    std::fs::create_dir_all(&ws_a).unwrap();
    std::fs::create_dir_all(&ws_b).unwrap();
    let runtime = open_search_runtime(temp.path());

    let thread_a = create_search_thread(&runtime, &ws_a).await;
    let thread_b = create_search_thread(&runtime, &ws_b).await;

    runtime
        .rename_thread(thread_a.id, "AlphaQuotaTitle".into())
        .await
        .unwrap();
    runtime
        .rename_thread(thread_b.id, "BetaQuotaTitle".into())
        .await
        .unwrap();
    send_and_wait_terminal(&runtime, thread_a.id, "SharedBeaconAlpha").await;
    send_and_wait_terminal(&runtime, thread_b.id, "SharedBeaconBeta").await;

    // Workspace-scoped search returns only hits in ws_a.
    let scoped = runtime
        .search_threads(ThreadSearchQuery {
            query: "SharedBeacon".into(),
            workspace_id: thread_a.workspace_id,
            limit: None,
            include_archived: false,
        })
        .await
        .unwrap();
    assert_eq!(scoped.hits.len(), 1);
    assert_eq!(scoped.hits[0].thread_id, thread_a.id);
    assert_eq!(scoped.hits[0].workspace_name.as_deref(), Some("ws-a"));

    // Global search returns hits from both workspaces.
    let global = runtime
        .search_threads(ThreadSearchQuery {
            query: "SharedBeacon".into(),
            workspace_id: None,
            limit: None,
            include_archived: false,
        })
        .await
        .unwrap();
    assert_eq!(global.hits.len(), 2);

    // Archiving thread_b removes it from both FTS5 and short-scan search; restoring brings it back.
    runtime.archive_thread(thread_b.id).await.unwrap();
    let after_archive = runtime
        .search_threads(ThreadSearchQuery {
            query: "SharedBeacon".into(),
            workspace_id: None,
            limit: None,
            include_archived: false,
        })
        .await
        .unwrap();
    assert_eq!(after_archive.hits.len(), 1);
    assert_eq!(after_archive.hits[0].thread_id, thread_a.id);

    let short_after_archive = runtime
        .search_threads(ThreadSearchQuery {
            query: "Be".into(),
            workspace_id: None,
            limit: None,
            include_archived: false,
        })
        .await
        .unwrap();
    assert!(
        short_after_archive
            .hits
            .iter()
            .all(|hit| hit.thread_id != thread_b.id)
    );

    // Enabling `include_archived` includes archived threads in both FTS5 and short-scan queries.
    let fts_including_archived = runtime
        .search_threads(ThreadSearchQuery {
            query: "SharedBeacon".into(),
            workspace_id: None,
            limit: None,
            include_archived: true,
        })
        .await
        .unwrap();
    assert_eq!(fts_including_archived.hits.len(), 2);
    assert!(
        fts_including_archived
            .hits
            .iter()
            .any(|hit| hit.thread_id == thread_b.id)
    );

    let short_including_archived = runtime
        .search_threads(ThreadSearchQuery {
            query: "Be".into(),
            workspace_id: None,
            limit: None,
            include_archived: true,
        })
        .await
        .unwrap();
    assert!(
        short_including_archived
            .hits
            .iter()
            .any(|hit| hit.thread_id == thread_b.id)
    );

    runtime.restore_thread(thread_b.id).await.unwrap();
    let after_restore = runtime
        .search_threads(ThreadSearchQuery {
            query: "SharedBeacon".into(),
            workspace_id: None,
            limit: None,
            include_archived: false,
        })
        .await
        .unwrap();
    assert_eq!(after_restore.hits.len(), 2);

    // Renaming updates FTS5 title index: old title gone, new title found.
    runtime
        .rename_thread(thread_a.id, "RenamedDeltaTitle".into())
        .await
        .unwrap();
    let old_title = runtime
        .search_threads(ThreadSearchQuery {
            query: "AlphaQuotaTitle".into(),
            workspace_id: None,
            limit: None,
            include_archived: false,
        })
        .await
        .unwrap();
    assert!(old_title.hits.is_empty());
    let new_title = runtime
        .search_threads(ThreadSearchQuery {
            query: "RenamedDeltaTitle".into(),
            workspace_id: None,
            limit: None,
            include_archived: false,
        })
        .await
        .unwrap();
    assert_eq!(new_title.hits.len(), 1);
    assert_eq!(new_title.hits[0].thread_id, thread_a.id);

    // Hard deleting thread_a removes all title and turn postings from search.
    runtime.delete_thread(thread_a.id).await.unwrap();
    let after_delete = runtime
        .search_threads(ThreadSearchQuery {
            query: "SharedBeacon".into(),
            workspace_id: None,
            limit: None,
            include_archived: false,
        })
        .await
        .unwrap();
    assert_eq!(after_delete.hits.len(), 1);
    assert_eq!(after_delete.hits[0].thread_id, thread_b.id);
}

#[tokio::test]
async fn search_enforces_snippet_240_char_cap_result_50_cap_and_scan_bounds() {
    let temp = tempfile::tempdir().unwrap();
    let ws = temp.path().join("ws-bounds");
    std::fs::create_dir_all(&ws).unwrap();
    let runtime = open_search_runtime(temp.path());

    let thread = create_search_thread(&runtime, &ws).await;

    // Long UTF-8 CJK + emoji response verifies <= 240-char snippet centering around match.
    let prefix = "前置上下文段落🚀".repeat(45);
    let suffix = "后续补充说明文本✨".repeat(45);
    let long_reply = format!("{prefix}关键锚点词TargetNeedle{suffix}");
    let long_turn =
        send_and_wait_terminal(&runtime, thread.id, format!("reply:{long_reply}")).await;

    let snippet_res = runtime
        .search_threads(ThreadSearchQuery {
            query: "TargetNeedle".into(),
            workspace_id: None,
            limit: None,
            include_archived: false,
        })
        .await
        .unwrap();
    assert_eq!(snippet_res.hits.len(), 1);
    assert_eq!(snippet_res.hits[0].turn_id, Some(long_turn));
    assert!(snippet_res.hits[0].snippet.contains("TargetNeedle"));
    assert!(
        snippet_res.hits[0].snippet.chars().count() <= SEARCH_SNIPPET_MAX_CHARS,
        "snippet char length must be <= {SEARCH_SNIPPET_MAX_CHARS}"
    );

    // Create 55 matching turns to verify default 50-hit return cap and truncated flag.
    for index in 0..55 {
        send_and_wait_terminal(&runtime, thread.id, format!("capmarker-turn-{index}")).await;
    }

    let capped = runtime
        .search_threads(ThreadSearchQuery {
            query: "capmarker".into(),
            workspace_id: None,
            limit: None,
            include_archived: false,
        })
        .await
        .unwrap();
    assert_eq!(capped.hits.len(), 50);
    assert!(capped.truncated);

    // Explicit limit above 50 is still clamped to 50.
    let clamped = runtime
        .search_threads(ThreadSearchQuery {
            query: "capmarker".into(),
            workspace_id: None,
            limit: Some(500),
            include_archived: false,
        })
        .await
        .unwrap();
    assert_eq!(clamped.hits.len(), 50);
    assert!(clamped.truncated);

    // Policy boundary test: candidate_limit and short_scan_limit trigger truncation deterministically via RuntimeOptions.
    drop(runtime);
    let db_path = temp.path().join("agent.sqlite3");

    let tight_fts_rt = pamu_agent_runtime::RuntimeBuilder::new(
        &db_path,
        [Arc::new(SearchFixtureAdapter) as Arc<dyn ProviderAdapter>],
    )
    .runtime_options(RuntimeOptions {
        search: SearchPolicy {
            candidate_limit: 10,
            short_scan_limit: 20,
            max_results: 50,
            snippet_max_chars: 240,
        },
        ..RuntimeOptions::default()
    })
    .build()
    .unwrap();
    let tight_fts = tight_fts_rt
        .search_threads(ThreadSearchQuery {
            query: "capmarker".into(),
            workspace_id: None,
            limit: Some(50),
            include_archived: false,
        })
        .await
        .unwrap();
    assert!(tight_fts.truncated);
    assert!(tight_fts.hits.len() <= 10);
    drop(tight_fts_rt);

    let tight_short_rt = pamu_agent_runtime::RuntimeBuilder::new(
        &db_path,
        [Arc::new(SearchFixtureAdapter) as Arc<dyn ProviderAdapter>],
    )
    .runtime_options(RuntimeOptions {
        search: SearchPolicy {
            candidate_limit: 100,
            short_scan_limit: 6,
            max_results: 50,
            snippet_max_chars: 240,
        },
        ..RuntimeOptions::default()
    })
    .build()
    .unwrap();
    let tight_short = tight_short_rt
        .search_threads(ThreadSearchQuery {
            query: "ca".into(),
            workspace_id: None,
            limit: Some(50),
            include_archived: false,
        })
        .await
        .unwrap();
    assert_eq!(tight_short.mode, ThreadSearchMode::ShortScan);
    assert!(tight_short.degraded_short_query);
    assert!(tight_short.truncated);
    assert!(tight_short.hits.len() <= 6);
}
