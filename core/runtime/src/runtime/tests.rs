//! White-box runtime tests that assert internal SQLite write-transaction coalescing counts.

use std::{path::Path, time::Duration};

use tokio::time::timeout;
use uuid::Uuid;

use crate::{
    AgentRuntime,
    model::{CreateThread, ProviderSettings, ThreadChange},
};

/// Creates a test thread bound to `workspace` and `provider`.
async fn new_thread(runtime: &AgentRuntime, workspace: &Path, provider: &str) -> Uuid {
    runtime
        .create_thread(CreateThread {
            workspace: workspace.to_path_buf(),
            worktree_path: None,
            worktree_branch: None,
            worktree_strategy: None,
            provider: ProviderSettings::new(provider),
            instance_id: None,
            permission_mode: None,
            model_id: None,
            reasoning_effort: None,
        })
        .await
        .unwrap()
        .id
}

/// Waits until `subscription` yields a contiguous event matching `wanted` within `limit`.
async fn next_change(
    subscription: &mut crate::ThreadSubscription,
    limit: Duration,
    wanted: impl Fn(&ThreadChange) -> bool,
) -> ThreadChange {
    timeout(limit, async {
        loop {
            let event = subscription.events.recv().await.unwrap();
            assert_eq!(event.seq, subscription.snapshot.seq + 1);
            subscription.snapshot.seq = event.seq;
            if wanted(&event.change) {
                return event.change;
            }
        }
    })
    .await
    .expect("Timed out waiting for runtime event")
}

mod resolver {
    use std::{collections::BTreeMap, path::PathBuf, sync::Arc};

    use pamu_provider_api::{
        ProviderAdapter, ProviderCapabilities, ProviderDescription, ProviderFuture,
        ProviderInstanceResolver, ProviderSession, ProviderSettings, ProviderStatus,
        ResolvedProviderInstance, SessionContext,
    };
    use uuid::Uuid;

    use super::super::resolver::{
        DefaultProviderInstanceResolver, HostInstanceResolver, RuntimeInstanceResolver,
    };
    use crate::{
        RuntimeError,
        error::RuntimeCoreError,
        model::{PermissionMode, Thread},
    };

    /// Minimal stub adapter for exercising `DefaultProviderInstanceResolver` construction.
    struct StubAdapter(&'static str, &'static str);

    impl ProviderAdapter for StubAdapter {
        /// Returns static metadata for the stub adapter.
        fn description(&self) -> ProviderDescription {
            ProviderDescription {
                id: self.0,
                name: self.1,
                capabilities: ProviderCapabilities::default(),
                supports_server_url: false,
            }
        }

        /// Reports unavailable for stub probes.
        fn probe(&self, _settings: ProviderSettings) -> ProviderFuture<ProviderStatus> {
            Box::pin(async { ProviderStatus::unavailable("stub") })
        }

        /// Rejects session startup for stub adapters.
        fn connect(
            &self,
            _context: SessionContext,
        ) -> ProviderFuture<Result<ProviderSession, String>> {
            Box::pin(async { Err("stub".into()) })
        }
    }

    /// Static in-memory `ProviderInstanceResolver` for unit testing `HostInstanceResolver`.
    struct StaticHostResolver(Option<ResolvedProviderInstance>);

    impl ProviderInstanceResolver for StaticHostResolver {
        /// Resolves only when the configured instance ID matches.
        fn resolve(&self, instance_id: &str) -> Result<ResolvedProviderInstance, String> {
            self.0
                .as_ref()
                .filter(|item| item.instance_id == instance_id)
                .cloned()
                .ok_or_else(|| format!("missing {instance_id}"))
        }
    }

    /// Builds a minimal `Thread` record for testing `resolve_for_turn`.
    fn sample_thread(instance_id: &str, display_name: Option<&str>) -> Thread {
        Thread {
            id: Uuid::new_v4(),
            workspace_id: None,
            workspace: PathBuf::from("/tmp/ws"),
            worktree_path: None,
            worktree_branch: None,
            execution_root_available: true,
            provider: ProviderSettings {
                provider: "claude".into(),
                instance_id: Some(instance_id.into()),
                executable_path: Some(PathBuf::from("/custom/claude")),
                ..ProviderSettings::default()
            },
            instance_id: instance_id.into(),
            instance_display_name: display_name.map(str::to_string),
            instance_accent_color: None,
            instance_deleted: false,
            title: None,
            title_locked: false,
            native_session: None,
            active_binding_id: None,
            binding_count: 0,
            forked_from_thread_id: None,
            forked_from_turn_id: None,
            forked_from_turn_ordinal: None,
            imported_from_native: false,
            import_source_provider: None,
            import_history_truncated: false,
            imported_at: None,
            context_usage: None,
            context_usage_pending: false,
            permission_mode: PermissionMode::ReadOnly,
            model_id: None,
            reasoning_effort: None,
            pinned_at: None,
            archived_at: None,
            created_at: 0,
            updated_at: 0,
        }
    }

    /// Verifies `DefaultProviderInstanceResolver` resolves registered providers and preserves inline settings.
    #[test]
    fn default_resolver_resolves_registered_providers_and_preserves_inline_settings() {
        let mut providers: BTreeMap<&'static str, Arc<dyn ProviderAdapter>> = BTreeMap::new();
        providers.insert("claude", Arc::new(StubAdapter("claude", "Claude Code")));
        let resolver = DefaultProviderInstanceResolver::from_providers(&providers);

        assert!(ProviderInstanceResolver::exists(&resolver, "claude"));
        assert!(!ProviderInstanceResolver::exists(&resolver, "unknown"));

        let resolved = ProviderInstanceResolver::resolve(&resolver, "claude").unwrap();
        assert_eq!(resolved.instance_id, "claude");
        assert_eq!(resolved.display_name, "Claude Code");
        assert!(resolved.enabled);
        assert_eq!(resolved.runtime_settings.provider, "claude");

        assert!(matches!(
            resolver.resolve_instance("unknown"),
            Err(RuntimeError::Core(
                RuntimeCoreError::ProviderInstanceNotFound(id)
            )) if id == "unknown"
        ));

        let inline = ProviderSettings {
            provider: "claude".into(),
            executable_path: Some(PathBuf::from("/fixture/claude")),
            ..ProviderSettings::default()
        };
        let created = resolver
            .resolve_for_create_thread(inline.clone(), None)
            .unwrap();
        assert_eq!(created.instance_id, "claude");
        assert_eq!(
            created.sanitized_settings.executable_path,
            inline.executable_path
        );

        let thread = sample_thread("claude", None);
        let turn_settings = resolver.resolve_for_turn(&thread).unwrap();
        assert_eq!(
            turn_settings.executable_path,
            thread.provider.executable_path
        );
        assert!(resolver.instance_exists("any-inline-id"));
    }

    /// Verifies `HostInstanceResolver` enforces enabled, deleted, and missing-instance error contracts.
    #[test]
    fn host_resolver_enforces_disabled_deleted_and_missing_contracts() {
        let disabled_instance = ResolvedProviderInstance {
            instance_id: "claude-work".into(),
            display_name: "Claude Work".into(),
            accent_color: None,
            enabled: false,
            sanitized_settings: ProviderSettings::new("claude"),
            runtime_settings: ProviderSettings::new("claude"),
        };
        let host = HostInstanceResolver::new(Arc::new(StaticHostResolver(Some(disabled_instance))));
        let thread = sample_thread("claude-work", Some("Claude Work"));

        assert!(host.instance_exists("claude-work"));
        assert!(!host.instance_exists("missing"));
        assert!(matches!(
            host.resolve_for_create_thread(
                ProviderSettings::new("claude"),
                Some("claude-work".into())
            ),
            Err(RuntimeError::Core(
                RuntimeCoreError::ProviderInstanceDisabled(name)
            )) if name == "Claude Work"
        ));
        assert!(matches!(
            host.resolve_for_turn(&thread),
            Err(RuntimeError::Core(
                RuntimeCoreError::ProviderInstanceDisabled(name)
            )) if name == "Claude Work"
        ));

        let empty_host = HostInstanceResolver::new(Arc::new(StaticHostResolver(None)));
        assert!(matches!(
            empty_host.resolve_for_turn(&thread),
            Err(RuntimeError::Core(
                RuntimeCoreError::ProviderInstanceDeleted(label)
            )) if label == "Claude Work"
        ));
        assert!(matches!(
            empty_host.hydrate_settings(ProviderSettings {
                provider: "claude".into(),
                instance_id: Some("missing".into()),
                ..ProviderSettings::default()
            }),
            Err(RuntimeError::Core(
                RuntimeCoreError::ProviderInstanceNotFound(id)
            )) if id == "missing"
        ));
        let adhoc = ProviderSettings::new("claude");
        assert_eq!(
            empty_host.hydrate_settings(adhoc.clone()).unwrap().provider,
            adhoc.provider
        );
    }
}

mod streaming {
    use std::{sync::Arc, time::Duration};

    use pamu_provider_api::{
        FailureCategory, PlanStep, PlanStepStatus, ProviderAdapter, ProviderCapabilities,
        ProviderCommand, ProviderDescription, ProviderEvent, ProviderFailure, ProviderFuture,
        ProviderSession, ProviderSettings, ProviderStatus, SessionContext, ToolCallStatus,
        ToolKind, TurnStatus,
    };
    use tokio::{
        sync::{Notify, mpsc},
        time::timeout,
    };
    use uuid::Uuid;

    use crate::{
        AgentRuntime, MAX_SNAPSHOT_PREVIEW_BYTES, MAX_STRUCTURED_ITEM_BYTES, MAX_TOOL_OUTPUT_BYTES,
        RuntimeError, RuntimeOptions, StreamingConfig,
        model::{ThreadChange, TurnItem, TurnItemDeltaField, TurnItemDetail},
    };

    use super::{new_thread, next_change};

    /// Programmable replay adapter used to drive deterministic high-frequency streaming,
    /// mid-stream snapshot checks, crash checkpoints, and structured item lifecycles.
    struct StructuredReplayAdapter {
        gate: Arc<Notify>,
        ready: Arc<Notify>,
    }

    impl StructuredReplayAdapter {
        /// Creates an adapter pair sharing `ready` (provider reached pause point) and `gate` (test releases provider).
        fn new() -> (Self, Arc<Notify>, Arc<Notify>) {
            let gate = Arc::new(Notify::new());
            let ready = Arc::new(Notify::new());
            (
                Self {
                    gate: gate.clone(),
                    ready: ready.clone(),
                },
                ready,
                gate,
            )
        }
    }

    impl ProviderAdapter for StructuredReplayAdapter {
        /// Returns the static descriptor for the structured replay test adapter.
        fn description(&self) -> ProviderDescription {
            ProviderDescription {
                id: "structured",
                name: "Structured Replay",
                supports_server_url: false,
                capabilities: ProviderCapabilities {
                    text_streaming: true,
                    interrupt: true,
                    approval: true,
                    question: true,
                    resume: true,
                    ..ProviderCapabilities::default()
                },
            }
        }

        /// Reports unavailable for probe calls since this adapter is replay-only.
        fn probe(&self, _settings: ProviderSettings) -> ProviderFuture<ProviderStatus> {
            Box::pin(async { ProviderStatus::unavailable("replay") })
        }

        /// Opens an in-memory replay session scripted by prompt keywords.
        fn connect(
            &self,
            _context: SessionContext,
        ) -> ProviderFuture<Result<ProviderSession, String>> {
            let gate = self.gate.clone();
            let ready = self.ready.clone();
            Box::pin(async move {
                let (commands, mut input) = mpsc::channel(16);
                let (output, events) = mpsc::channel(1024);
                tokio::spawn(async move {
                    while let Some(command) = input.recv().await {
                        match command {
                            ProviderCommand::Start { turn_id, input } => {
                                let prompt = input.prompt;
                                let _ = output
                                    .send(ProviderEvent::SessionBound {
                                        turn_id,
                                        native_session: "structured-session-1".into(),
                                    })
                                    .await;
                                let _ = output.send(ProviderEvent::TurnStarted { turn_id }).await;

                                match prompt.as_str() {
                                    "high-freq-batch" => {
                                        // Emit 200 rapid text chunks + tool call with 200 rapid ANSI chunks (exceeding 64 KiB).
                                        for i in 0..200 {
                                            let _ = output
                                                .send(ProviderEvent::TextDelta {
                                                    turn_id,
                                                    text: format!("t{i} "),
                                                })
                                                .await;
                                        }
                                        let _ = output
                                            .send(ProviderEvent::ToolCallStarted {
                                                turn_id,
                                                call_id: "cmd-1".into(),
                                                kind: ToolKind::Command,
                                                tool_name: "Bash".into(),
                                                title: "cargo test".into(),
                                                command: Some("cargo test --all".into()),
                                                input: Some(
                                                    "p".repeat(MAX_STRUCTURED_ITEM_BYTES + 256),
                                                ),
                                            })
                                            .await;
                                        // Stream > 64 KiB of ANSI colored output in rapid chunks.
                                        let _ = output
                                            .send(ProviderEvent::ToolCallOutputDelta {
                                                turn_id,
                                                call_id: "cmd-1".into(),
                                                chunk: "\x1b[32m".into(),
                                            })
                                            .await;
                                        let block = "L".repeat(500);
                                        for _ in 0..160 {
                                            let _ = output
                                                .send(ProviderEvent::ToolCallOutputDelta {
                                                    turn_id,
                                                    call_id: "cmd-1".into(),
                                                    chunk: format!("{block}\n"),
                                                })
                                                .await;
                                        }
                                        let _ = output
                                            .send(ProviderEvent::ToolCallCompleted {
                                                turn_id,
                                                call_id: "cmd-1".into(),
                                                status: ToolCallStatus::Completed,
                                                output: None,
                                                result: None,
                                                exit_code: Some(0),
                                                error: None,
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
                                    "mid-stream-live" => {
                                        // Emit reasoning, running command output, and text, then wait for gate.
                                        let _ = output
                                            .send(ProviderEvent::ReasoningDelta {
                                                turn_id,
                                                item_id: "r1".into(),
                                                text: "Analyzing ".into(),
                                            })
                                            .await;
                                        let _ = output
                                            .send(ProviderEvent::ReasoningDelta {
                                                turn_id,
                                                item_id: "r1".into(),
                                                text: "workspace...".into(),
                                            })
                                            .await;
                                        let _ = output
                                            .send(ProviderEvent::ToolCallStarted {
                                                turn_id,
                                                call_id: "cmd-live".into(),
                                                kind: ToolKind::Command,
                                                tool_name: "Bash".into(),
                                                title: "build".into(),
                                                command: Some("bun run build".into()),
                                                input: None,
                                            })
                                            .await;
                                        let _ = output
                                            .send(ProviderEvent::ToolCallOutputDelta {
                                                turn_id,
                                                call_id: "cmd-live".into(),
                                                chunk: "step 1\rstep 2".into(),
                                            })
                                            .await;
                                        let _ = output
                                            .send(ProviderEvent::TextDelta {
                                                turn_id,
                                                text: "partial-live-".into(),
                                            })
                                            .await;
                                        ready.notify_one();
                                        gate.notified().await;
                                        let _ = output
                                            .send(ProviderEvent::TextDelta {
                                                turn_id,
                                                text: "tail".into(),
                                            })
                                            .await;
                                        let _ = output
                                            .send(ProviderEvent::ToolCallCompleted {
                                                turn_id,
                                                call_id: "cmd-live".into(),
                                                status: ToolCallStatus::Completed,
                                                output: None,
                                                result: None,
                                                exit_code: Some(0),
                                                error: None,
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
                                    "plan-and-fail" => {
                                        let _ = output
                                            .send(ProviderEvent::PlanUpdated {
                                                turn_id,
                                                explanation: Some(
                                                    "Implement turn item stream".into(),
                                                ),
                                                steps: vec![
                                                    PlanStep {
                                                        id: "p1".into(),
                                                        content: "Build normalizer".into(),
                                                        status: PlanStepStatus::Completed,
                                                    },
                                                    PlanStep {
                                                        id: "p2".into(),
                                                        content: "Wire runtime".into(),
                                                        status: PlanStepStatus::InProgress,
                                                    },
                                                ],
                                            })
                                            .await;
                                        let _ = output
                                            .send(ProviderEvent::TurnFinished {
                                                turn_id,
                                                status: TurnStatus::Failed,
                                                error: None,
                                                failure: Some(ProviderFailure {
                                                    category: FailureCategory::Auth,
                                                    code: Some("HTTP_401".into()),
                                                    summary: "Auth failed for Bearer secret_token_1234567890".into(),
                                                    detail: Some("Header Authorization: Bearer secret_token_1234567890 rejected".into()),
                                                    retryable: false,
                                                    reset_at_ms: None,
                                                    retry_after_ms: None,
                                                }),
                                            })
                                            .await;
                                    }
                                    "sequential-reasoning-and-large-error" => {
                                        // Two reasoning blocks reusing empty/same IDs must stay distinct ordered items.
                                        let _ = output
                                            .send(ProviderEvent::ReasoningDelta {
                                                turn_id,
                                                item_id: "".into(),
                                                text: "first thought".into(),
                                            })
                                            .await;
                                        let _ = output
                                            .send(ProviderEvent::ReasoningCompleted {
                                                turn_id,
                                                item_id: "".into(),
                                            })
                                            .await;
                                        let _ = output
                                            .send(ProviderEvent::ReasoningDelta {
                                                turn_id,
                                                item_id: "".into(),
                                                text: "second thought".into(),
                                            })
                                            .await;
                                        let _ = output
                                            .send(ProviderEvent::ToolCallStarted {
                                                turn_id,
                                                call_id: "err-tool".into(),
                                                kind: ToolKind::Command,
                                                tool_name: "Bash".into(),
                                                title: "failing cmd".into(),
                                                command: Some("false".into()),
                                                input: None,
                                            })
                                            .await;
                                        let _ = output
                                            .send(ProviderEvent::ToolCallCompleted {
                                                turn_id,
                                                call_id: "err-tool".into(),
                                                status: ToolCallStatus::Failed,
                                                output: None,
                                                result: None,
                                                exit_code: Some(1),
                                                error: Some(
                                                    "E".repeat(MAX_SNAPSHOT_PREVIEW_BYTES + 1024),
                                                ),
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
                                    _ => {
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

    /// Verifies high-frequency streaming coalesces broadcast deltas, avoids per-chunk SQLite transactions,
    /// bounds historical snapshot previews to <= 4 KiB, and serves full 64 KiB / 32 KiB payloads via `get_turn_item_detail`.
    #[tokio::test]
    async fn batches_high_frequency_streaming_and_serves_full_item_details_on_demand() {
        let dir = tempfile::tempdir().unwrap();
        let (adapter, _, _) = StructuredReplayAdapter::new();
        let runtime = AgentRuntime::open_with_options(
            &dir.path().join("batch.sqlite3"),
            [Arc::new(adapter) as _],
            RuntimeOptions {
                streaming: StreamingConfig {
                    batch_interval: Duration::from_millis(80),
                    checkpoint_interval: Duration::from_secs(2),
                },
                ..RuntimeOptions::default()
            },
        )
        .unwrap();

        let thread_id = new_thread(&runtime, dir.path(), "structured").await;
        let tx_before = runtime.store_write_tx_count().await;
        let mut sub = runtime.subscribe(thread_id).await.unwrap();
        let turn_id = Uuid::new_v4();
        runtime
            .send(thread_id, turn_id, "high-freq-batch".into())
            .await
            .unwrap();

        let mut text_events = 0usize;
        let mut output_delta_events = 0usize;
        let mut expected_seq = sub.snapshot.seq;
        timeout(Duration::from_secs(5), async {
            loop {
                let ev = sub.events.recv().await.unwrap();
                expected_seq += 1;
                assert_eq!(ev.seq, expected_seq);
                match ev.change {
                    ThreadChange::TextDelta { .. } => text_events += 1,
                    ThreadChange::TurnItemDelta {
                        field: TurnItemDeltaField::ToolOutput,
                        ..
                    } => output_delta_events += 1,
                    ThreadChange::TurnState { status, .. } if status.is_terminal() => break,
                    _ => {}
                }
            }
        })
        .await
        .unwrap();

        let tx_after = runtime.store_write_tx_count().await;
        let total_tx = tx_after - tx_before;
        // 360+ streaming chunks must coalesce into a tiny handful of broadcast events and SQLite commits.
        assert!(
            text_events <= 10,
            "expected coalesced text events, got {text_events}"
        );
        assert!(
            output_delta_events <= 10,
            "expected coalesced tool output events, got {output_delta_events}"
        );
        assert!(
            total_tx <= 10,
            "expected boundary/finish SQLite transactions instead of per-chunk commits, got {total_tx}"
        );

        // Completed snapshot must cap tool input/output to <= 4 KiB preview with has_more_detail = true.
        let snapshot = runtime.snapshot(thread_id).await.unwrap();
        assert_eq!(snapshot.turns.len(), 1);
        let expected_text: String = (0..200).map(|i| format!("t{i} ")).collect();
        assert_eq!(snapshot.turns[0].response, expected_text);

        let tool_item = snapshot.turns[0]
            .items
            .iter()
            .find(|item| matches!(item, TurnItem::ToolCall { .. }))
            .unwrap();
        let tool_item_id = tool_item.id().to_string();
        match tool_item {
            TurnItem::ToolCall {
                input,
                input_truncated,
                output,
                output_truncated,
                has_more_detail,
                ..
            } => {
                assert!(*has_more_detail);
                assert!(*input_truncated);
                assert!(*output_truncated);
                assert!(input.as_deref().unwrap().len() <= MAX_SNAPSHOT_PREVIEW_BYTES);
                let out_preview = output.as_deref().unwrap();
                assert!(out_preview.len() <= MAX_SNAPSHOT_PREVIEW_BYTES);
                assert!(out_preview.starts_with("\x1b[32m"));
            }
            _ => unreachable!(),
        }

        // On-demand `get_turn_item_detail` must return the full retained 64 KiB output and 32 KiB input.
        let detail = runtime
            .get_turn_item_detail(thread_id, turn_id, &tool_item_id)
            .await
            .unwrap();
        match detail {
            TurnItemDetail::ToolCall {
                input,
                input_truncated,
                output,
                output_truncated,
                ..
            } => {
                assert!(input_truncated);
                assert_eq!(input.as_deref().unwrap().len(), MAX_STRUCTURED_ITEM_BYTES);
                assert!(output_truncated);
                let full_out = output.as_deref().unwrap();
                assert!(full_out.len() <= MAX_TOOL_OUTPUT_BYTES);
                assert!(full_out.len() > MAX_SNAPSHOT_PREVIEW_BYTES);
                assert!(full_out.starts_with("\x1b[32m"));
            }
            other => panic!("expected tool detail, got {other:?}"),
        }

        // Requesting a non-existent item must return TurnItemNotFound.
        assert!(matches!(
            runtime
                .get_turn_item_detail(thread_id, turn_id, "missing-item")
                .await,
            Err(RuntimeError::Core(
                crate::error::RuntimeCoreError::TurnItemNotFound
            ))
        ));

        runtime.shutdown().await;
    }

    /// Verifies mid-stream `subscribe`/`snapshot` merges live memory state cleanly with monotonic `seq`,
    /// and that periodic checkpoints survive an abrupt crash and reconcile running tools on restart.
    #[tokio::test]
    async fn merges_live_snapshot_monotonically_and_reconciles_after_checkpoint_crash() {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("crash.sqlite3");

        let (adapter, ready, gate) = StructuredReplayAdapter::new();
        let runtime = AgentRuntime::open_with_options(
            &db_path,
            [Arc::new(adapter) as _],
            RuntimeOptions {
                streaming: StreamingConfig {
                    batch_interval: Duration::from_millis(60),
                    checkpoint_interval: Duration::from_millis(120),
                },
                ..RuntimeOptions::default()
            },
        )
        .unwrap();

        let thread_id = new_thread(&runtime, dir.path(), "structured").await;
        let turn_id = Uuid::new_v4();
        runtime
            .send(thread_id, turn_id, "mid-stream-live".into())
            .await
            .unwrap();
        timeout(Duration::from_secs(3), ready.notified())
            .await
            .unwrap();

        // Subscribe MID-STREAM while deltas are buffered in memory: snapshot must include them with exact seq!
        let mid_sub = runtime.subscribe(thread_id).await.unwrap();
        assert_eq!(mid_sub.snapshot.turns.len(), 1);
        assert_eq!(mid_sub.snapshot.turns[0].status, TurnStatus::Running);
        assert_eq!(mid_sub.snapshot.turns[0].response, "partial-live-");
        assert!(mid_sub.snapshot.turns[0].items.iter().any(|item| matches!(
            item,
            TurnItem::ToolCall { status: ToolCallStatus::Running, output: Some(out), .. } if out == "step 2"
        )));
        assert!(mid_sub.snapshot.turns[0].items.iter().any(|item| matches!(
            item,
            TurnItem::Reasoning { text, .. } if text == "Analyzing workspace..."
        )));

        // Wait past the periodic checkpoint interval so live memory state is checkpointed to SQLite.
        tokio::time::sleep(Duration::from_millis(200)).await;

        // Simulate a sudden crash (drop runtime without calling `shutdown()`), then reopen SQLite.
        drop(mid_sub);
        drop(gate);
        drop(runtime);

        let (reopen_adapter, _, _) = StructuredReplayAdapter::new();
        let reopened = AgentRuntime::open(&db_path, [Arc::new(reopen_adapter) as _]).unwrap();
        let reconciled = reopened.reconciled_turns();
        assert_eq!(reconciled.len(), 1);
        assert_eq!(reconciled[0].turn_id, turn_id);
        assert_eq!(reconciled[0].previous_status, TurnStatus::Running);

        let after_crash = reopened.snapshot(thread_id).await.unwrap();
        assert_eq!(after_crash.turns[0].status, TurnStatus::Interrupted);
        assert_eq!(after_crash.turns[0].response, "partial-live-");
        // The running tool call must have been reconciled to `interrupted` with a completion timestamp.
        assert!(after_crash.turns[0].items.iter().any(|item| matches!(
            item,
            TurnItem::ToolCall {
                status: ToolCallStatus::Interrupted,
                completed_at: Some(_),
                output: Some(out),
                ..
            } if out == "step 2"
        )));
        reopened.shutdown().await;
    }

    /// Verifies live `subscribe` mid-stream followed by turn completion keeps strict monotonic `seq` continuity.
    #[tokio::test]
    async fn maintains_strict_seq_continuity_across_mid_stream_subscribe_to_completion() {
        let dir = tempfile::tempdir().unwrap();
        let (adapter, ready, gate) = StructuredReplayAdapter::new();
        let runtime =
            AgentRuntime::open(&dir.path().join("seq.sqlite3"), [Arc::new(adapter) as _]).unwrap();

        let thread_id = new_thread(&runtime, dir.path(), "structured").await;
        let turn_id = Uuid::new_v4();
        runtime
            .send(thread_id, turn_id, "mid-stream-live".into())
            .await
            .unwrap();
        timeout(Duration::from_secs(3), ready.notified())
            .await
            .unwrap();

        let mut sub = runtime.subscribe(thread_id).await.unwrap();
        assert_eq!(sub.snapshot.turns[0].response, "partial-live-");
        gate.notify_one();

        next_change(&mut sub, Duration::from_secs(3), |change| {
            matches!(
                change,
                ThreadChange::TurnState {
                    status: TurnStatus::Completed,
                    ..
                }
            )
        })
        .await;

        let final_snap = runtime.snapshot(thread_id).await.unwrap();
        assert_eq!(final_snap.seq, sub.snapshot.seq);
        assert_eq!(final_snap.turns[0].response, "partial-live-tail");
        runtime.shutdown().await;
    }

    /// Verifies thread-level execution plan persists across restarts and turn failures carry redacted, numbered `FailureDetail`.
    #[tokio::test]
    async fn persists_execution_plan_and_redacts_structured_failure_details() {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("plan-fail.sqlite3");

        let (adapter, _, _) = StructuredReplayAdapter::new();
        let runtime = AgentRuntime::open(&db_path, [Arc::new(adapter) as _]).unwrap();
        let thread_id = new_thread(&runtime, dir.path(), "structured").await;
        let mut sub = runtime.subscribe(thread_id).await.unwrap();

        runtime
            .send(thread_id, Uuid::new_v4(), "plan-and-fail".into())
            .await
            .unwrap();

        let mut saw_plan_event = false;
        timeout(Duration::from_secs(3), async {
            loop {
                let ev = sub.events.recv().await.unwrap();
                assert_eq!(ev.seq, sub.snapshot.seq + 1);
                sub.snapshot.seq = ev.seq;
                match ev.change {
                    ThreadChange::PlanUpdated { plan } => {
                        assert_eq!(plan.steps.len(), 2);
                        saw_plan_event = true;
                    }
                    ThreadChange::TurnState {
                        status: TurnStatus::Failed,
                        failure: Some(detail),
                        ..
                    } => {
                        assert_eq!(detail.category, FailureCategory::Auth);
                        assert_eq!(detail.code.as_deref(), Some("HTTP_401"));
                        assert!(!detail.retryable);
                        assert!(!detail.summary.contains("secret_token_1234567890"));
                        assert!(detail.summary.contains("Bearer [REDACTED]"));
                        assert!(
                            !detail
                                .raw_detail
                                .as_deref()
                                .unwrap()
                                .contains("secret_token_1234567890")
                        );
                        break;
                    }
                    _ => {}
                }
            }
        })
        .await
        .unwrap();
        assert!(saw_plan_event);

        runtime.shutdown().await;
        drop(runtime);

        // Reopen from SQLite and verify plan + redacted failure detail survive restart intact.
        let (reopen_adapter, _, _) = StructuredReplayAdapter::new();
        let reopened = AgentRuntime::open(&db_path, [Arc::new(reopen_adapter) as _]).unwrap();
        let snap = reopened.snapshot(thread_id).await.unwrap();
        let plan = snap
            .plan
            .expect("execution plan must persist across restarts");
        assert_eq!(
            plan.explanation.as_deref(),
            Some("Implement turn item stream")
        );
        assert_eq!(plan.steps.len(), 2);
        assert_eq!(plan.steps[0].status, PlanStepStatus::Completed);
        assert_eq!(plan.steps[1].status, PlanStepStatus::InProgress);

        let failure = snap.turns[0].failure.as_ref().unwrap();
        assert_eq!(failure.category, FailureCategory::Auth);
        assert!(!failure.summary.contains("secret_token_1234567890"));
        assert!(snap.turns[0].items.iter().any(|item| matches!(
            item,
            TurnItem::Failure { detail, .. } if detail.error_id == failure.error_id
        )));
        assert!(snap.turns[0].items.iter().any(|item| matches!(
            item,
            TurnItem::PlanUpdate { steps, .. } if steps.len() == 2
        )));
        reopened.shutdown().await;
    }

    /// Verifies sequential reasoning blocks do not mutate completed items and >4 KiB tool errors preview + fetch cleanly.
    #[tokio::test]
    async fn preserves_distinct_reasoning_items_and_bounds_large_tool_errors_in_snapshots() {
        let dir = tempfile::tempdir().unwrap();
        let (adapter, _, _) = StructuredReplayAdapter::new();
        let runtime = AgentRuntime::open(
            &dir.path().join("reason-err.sqlite3"),
            [Arc::new(adapter) as _],
        )
        .unwrap();
        let thread_id = new_thread(&runtime, dir.path(), "structured").await;
        let mut sub = runtime.subscribe(thread_id).await.unwrap();
        let turn_id = Uuid::new_v4();
        runtime
            .send(
                thread_id,
                turn_id,
                "sequential-reasoning-and-large-error".into(),
            )
            .await
            .unwrap();
        next_change(&mut sub, Duration::from_secs(3), |change| {
            matches!(
                change,
                ThreadChange::TurnState {
                    status: TurnStatus::Completed,
                    ..
                }
            )
        })
        .await;

        let snap = runtime.snapshot(thread_id).await.unwrap();
        let reasoning_texts: Vec<&str> = snap.turns[0]
            .items
            .iter()
            .filter_map(|item| match item {
                TurnItem::Reasoning { text, .. } => Some(text.as_str()),
                _ => None,
            })
            .collect();
        assert_eq!(reasoning_texts, vec!["first thought", "second thought"]);

        let tool = snap.turns[0]
            .items
            .iter()
            .find(|item| matches!(item, TurnItem::ToolCall { .. }))
            .unwrap();
        let tool_id = tool.id().to_string();
        match tool {
            TurnItem::ToolCall {
                error,
                has_more_detail,
                ..
            } => {
                assert!(*has_more_detail);
                assert_eq!(error.as_deref().unwrap().len(), MAX_SNAPSHOT_PREVIEW_BYTES);
            }
            _ => unreachable!(),
        }

        let detail = runtime
            .get_turn_item_detail(thread_id, turn_id, &tool_id)
            .await
            .unwrap();
        match detail {
            TurnItemDetail::ToolCall { error, .. } => {
                assert_eq!(
                    error.as_deref().unwrap().len(),
                    MAX_SNAPSHOT_PREVIEW_BYTES + 1024
                );
            }
            other => panic!("expected tool detail, got {other:?}"),
        }
        runtime.shutdown().await;
    }
}

mod quota {
    use crate::storage::SqlitePageMetrics;

    use super::super::quota::*;

    /// Verifies exact 85% warning and 100% exceeded thresholds on the default 1 GiB quota budget.
    #[test]
    fn evaluates_exact_warning_and_exceeded_page_thresholds() {
        let cfg = StorageQuotaConfig::default();
        let page_size = 4096_u64;
        let limit_pages = cfg.limit_bytes / page_size;
        let warn_pages = cfg.warning_bytes() / page_size;

        let below_warn = cfg.evaluate(SqlitePageMetrics {
            page_size,
            page_count: warn_pages,
            freelist_count: 1,
        });
        assert_eq!(below_warn.level, StorageQuotaLevel::Normal);
        assert!(!below_warn.read_only);

        let at_warn = cfg.evaluate(SqlitePageMetrics {
            page_size,
            page_count: warn_pages + 1,
            freelist_count: 0,
        });
        assert_eq!(at_warn.level, StorageQuotaLevel::Warning);
        assert!(!at_warn.read_only);

        let just_below_cap = cfg.evaluate(SqlitePageMetrics {
            page_size,
            page_count: limit_pages,
            freelist_count: 1,
        });
        assert_eq!(just_below_cap.level, StorageQuotaLevel::Warning);
        assert!(!just_below_cap.read_only);

        let at_exact_cap = cfg.evaluate(SqlitePageMetrics {
            page_size,
            page_count: limit_pages,
            freelist_count: 0,
        });
        assert_eq!(at_exact_cap.level, StorageQuotaLevel::Exceeded);
        assert!(at_exact_cap.read_only);

        let over_cap = cfg.evaluate(SqlitePageMetrics {
            page_size,
            page_count: limit_pages + 64,
            freelist_count: 0,
        });
        assert_eq!(over_cap.level, StorageQuotaLevel::Exceeded);
        assert!(over_cap.read_only);
    }
}

mod write_lease {
    use pamu_provider_api::{PermissionMode, TurnInput};
    use uuid::Uuid;

    use super::super::write_lease::*;

    /// Builds a minimal mutating `TurnInput` for write-lease unit tests.
    fn dummy_input() -> TurnInput {
        TurnInput {
            prompt: "edit".into(),
            attachments: Vec::new(),
            references: Vec::new(),
            permission_mode: PermissionMode::AutoEdit,
            model_id: None,
            reasoning_effort: None,
        }
    }

    /// Verifies canonical path overlap checks handle exact matches, parent/child paths, and sibling prefix traps.
    #[test]
    fn identity_key_overlap_respects_path_boundaries() {
        assert!(identity_keys_overlap("/tmp/repo", "/tmp/repo"));
        assert!(identity_keys_overlap("/tmp/repo", "/tmp/repo/packages/app"));
        assert!(identity_keys_overlap("/tmp/repo/packages/app", "/tmp/repo"));
        assert!(!identity_keys_overlap("/tmp/repo", "/tmp/repo-2"));
        assert!(!identity_keys_overlap(
            "/tmp/repo/packages/app",
            "/tmp/repo/packages/lib"
        ));
        assert!(identity_keys_overlap(
            r"d:\work\repo",
            r"d:\work\repo\packages\app"
        ));
        assert!(!identity_keys_overlap(r"d:\work\repo", r"d:\work\repo2"));
        assert!(!identity_keys_overlap(
            "remote:https://a:/repo",
            "remote:https://a:/repo/sub"
        ));
        assert!(identity_keys_overlap(
            "remote:https://a:/repo",
            "remote:https://a:/repo"
        ));
    }

    /// Verifies transient external leases reject overlapping active Agent holders and queue/promote concurrent turns.
    #[test]
    fn transient_external_lease_enforces_bidirectional_mutual_exclusion() {
        let mut registry = WriteLeaseRegistry::default();
        let t1 = Uuid::new_v4();
        let turn1 = Uuid::new_v4();
        let t2 = Uuid::new_v4();
        let turn2 = Uuid::new_v4();

        // Active Agent lease in a subdirectory blocks acquiring an external lease at `repo_root`.
        assert_eq!(
            registry.acquire_or_enqueue("/tmp/repo/packages/app".into(), t1, turn1, dummy_input()),
            LeaseAcquisition::Acquired
        );
        assert!(registry.has_overlapping_agent_holder("/tmp/repo"));
        assert!(
            registry
                .try_acquire_external_lease("/tmp/repo".into())
                .is_none()
        );

        // Releasing Agent turn allows acquiring the transient external lease at `repo_root`.
        registry.release_holder(t1, Some(turn1));
        let ext_id = registry
            .try_acquire_external_lease("/tmp/repo".into())
            .expect("external lease should acquire when idle");

        // While the external lease is held, Agent turns in `packages/app` queue behind it in FIFO order.
        assert!(matches!(
            registry.acquire_or_enqueue("/tmp/repo/packages/app".into(), t1, turn1, dummy_input()),
            LeaseAcquisition::Queued { position: 1, .. }
        ));
        assert!(matches!(
            registry.acquire_or_enqueue("/tmp/repo/packages/app".into(), t2, turn2, dummy_input()),
            LeaseAcquisition::Queued { position: 2, .. }
        ));

        // Releasing the external lease promotes `t1` immediately and updates `t2` to position 1.
        let outcomes = registry.release_external_lease(ext_id);
        assert_eq!(outcomes.len(), 1);
        assert_eq!(outcomes[0].promoted.as_ref().map(|p| p.thread_id), Some(t1));
        assert_eq!(outcomes[0].queue_updates.len(), 1);
        assert_eq!(outcomes[0].queue_updates[0].thread_id, t2);
        assert_eq!(outcomes[0].queue_updates[0].position, 1);
        assert_eq!(outcomes[0].queue_updates[0].holder_thread_id, t1);
        assert!(registry.holds_lease(t1));
        assert!(registry.has_queued_turn(t2));
    }
}
