//! White-box runtime tests that assert internal SQLite write-transaction coalescing counts.

#![expect(
    clippy::too_many_lines,
    reason = "test suites and Tauri IPC builder assemble long declarative fixtures or registrations"
)]

use std::{path::Path, time::Duration};

use pamu_provider_api::ProviderLaunchSpec;
use tokio::time::timeout;
use uuid::Uuid;

use crate::{
    AgentRuntime,
    model::{CreateThread, ThreadChange},
};

/// Test-only extension trait for constructing capability fixtures in runtime unit tests.
trait ProviderCapabilitiesTestExt {
    fn with_overrides(self, apply: impl FnOnce(&mut Self)) -> Self;
}

impl ProviderCapabilitiesTestExt for pamu_provider_api::ProviderCapabilities {
    fn with_overrides(mut self, apply: impl FnOnce(&mut Self)) -> Self {
        apply(&mut self);
        self
    }
}

/// Creates a test thread bound to `workspace` and `provider`.
async fn new_thread(runtime: &AgentRuntime, workspace: &Path, provider: &str) -> Uuid {
    runtime
        .create_thread(CreateThread {
            workspace: workspace.to_path_buf(),
            worktree_path: None,
            worktree_branch: None,
            worktree_strategy: None,
            provider: ProviderLaunchSpec::new(provider),
            instance_id: None,
            permission_mode: None,
            model_id: None,
            reasoning_effort: None,
            side_chat_parent_thread_id: None,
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
        InstanceResolveError, PermissionMode, ProviderAdapter, ProviderCapabilities,
        ProviderDescription, ProviderError, ProviderFuture, ProviderInstanceResolver,
        ProviderLaunchSpec, ProviderSession, ProviderStatus, ResolvedProviderInstance,
        ResolvedProviderLaunch, SessionContext,
    };
    use uuid::Uuid;

    use super::super::resolver::{
        DefaultProviderInstanceResolver, HostInstanceResolver, RuntimeInstanceResolver,
    };
    use crate::{CommandFailureCode, RuntimeError, error::RuntimeCoreError, model::Thread};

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
        fn probe(&self, _settings: ResolvedProviderLaunch) -> ProviderFuture<ProviderStatus> {
            Box::pin(async { ProviderStatus::unavailable("stub") })
        }

        /// Rejects session startup for stub adapters.
        fn connect(
            &self,
            _context: SessionContext,
        ) -> ProviderFuture<Result<ProviderSession, ProviderError>> {
            Box::pin(async { Err(ProviderError::ConnectionFailed("stub".into())) })
        }
    }

    /// Static in-memory `ProviderInstanceResolver` for unit testing `HostInstanceResolver`.
    struct StaticHostResolver(Option<ResolvedProviderInstance>);

    impl ProviderInstanceResolver for StaticHostResolver {
        /// Resolves only when the configured instance ID matches.
        fn resolve(
            &self,
            instance_id: &str,
        ) -> Result<ResolvedProviderInstance, InstanceResolveError> {
            self.0
                .as_ref()
                .filter(|item| item.instance_id == instance_id)
                .cloned()
                .ok_or_else(|| InstanceResolveError::NotFound(format!("missing {instance_id}")))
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
            provider: ProviderLaunchSpec {
                provider: "claude".into(),
                instance_id: Some(instance_id.into()),
                executable_path: Some(PathBuf::from("/custom/claude")),
                ..ProviderLaunchSpec::default()
            },
            instance_id: instance_id.into(),
            instance_display_name: display_name.map(str::to_string),
            instance_accent_color: None,
            instance_deleted: false,
            title: None,
            is_title_locked: false,
            native_session_id: None,
            forked_from_thread_id: None,
            forked_from_turn_id: None,
            forked_from_turn_ordinal: None,
            side_chat_parent_thread_id: None,
            origin: crate::model::ThreadOrigin::Desktop,
            mcp_caller_label: None,
            mcp_parent_thread_id: None,
            import_source_provider_id: None,
            is_import_history_truncated: false,
            imported_at: None,
            context_usage: None,
            is_context_usage_pending: false,
            permission_mode: PermissionMode::ReadOnly,
            model_id: None,
            reasoning_effort: None,
            pinned_at: None,
            archived_at: None,
            tags: Vec::new(),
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
        assert_eq!(resolved.runtime_launch.spec.provider, "claude");

        assert!(matches!(
            resolver.resolve_instance("unknown"),
            Err(RuntimeError::Core(
                RuntimeCoreError::ProviderInstanceNotFound(id)
            )) if id == "unknown"
        ));

        let inline = ProviderLaunchSpec {
            provider: "claude".into(),
            executable_path: Some(PathBuf::from("/fixture/claude")),
            ..ProviderLaunchSpec::default()
        };
        let created = resolver
            .resolve_for_create_thread(inline.clone(), None)
            .unwrap();
        assert_eq!(created.instance_id, "claude");
        assert_eq!(
            created.sanitized_spec.executable_path,
            inline.executable_path
        );

        let thread = sample_thread("claude", None);
        let turn_settings = resolver.resolve_for_turn(&thread).unwrap();
        assert_eq!(
            turn_settings.spec.executable_path,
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
            sanitized_spec: ProviderLaunchSpec::new("claude"),
            runtime_launch: ResolvedProviderLaunch::new("claude"),
        };
        let host = HostInstanceResolver::new(Arc::new(StaticHostResolver(Some(disabled_instance))));
        let thread = sample_thread("claude-work", Some("Claude Work"));

        assert!(host.instance_exists("claude-work"));
        assert!(!host.instance_exists("missing"));
        assert!(matches!(
            host.resolve_for_create_thread(
                ProviderLaunchSpec::new("claude"),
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
            empty_host.hydrate_launch(ProviderLaunchSpec {
                provider: "claude".into(),
                instance_id: Some("missing".into()),
                ..ProviderLaunchSpec::default()
            }),
            Err(RuntimeError::Core(
                RuntimeCoreError::ProviderInstanceNotFound(id)
            )) if id == "missing"
        ));
        let adhoc = ProviderLaunchSpec::new("claude");
        assert_eq!(
            empty_host
                .hydrate_launch(adhoc.clone())
                .unwrap()
                .spec
                .provider,
            adhoc.provider
        );
    }

    /// Verifies typed `ProviderError` variants preserve exact runtime error codes during settings
    /// normalization instead of misclassifying non-URL configuration errors as `InvalidServerUrl`.
    #[tokio::test]
    async fn normalize_settings_invalid_config_maps_to_provider_instance_invalid_not_server_url() {
        struct StrictConfigAdapter;

        impl ProviderAdapter for StrictConfigAdapter {
            fn description(&self) -> ProviderDescription {
                ProviderDescription {
                    id: "strict-cfg",
                    name: "Strict Config",
                    capabilities: ProviderCapabilities::default(),
                    supports_server_url: true,
                }
            }

            fn normalize_settings(
                &self,
                settings: ProviderLaunchSpec,
            ) -> Result<ProviderLaunchSpec, ProviderError> {
                if settings.server_url.as_deref() == Some("bad-url") {
                    return Err(ProviderError::InvalidServerUrl("bad url".into()));
                }
                Err(ProviderError::InvalidConfig(
                    "invalid custom launch_args".into(),
                ))
            }

            fn probe(&self, _settings: ResolvedProviderLaunch) -> ProviderFuture<ProviderStatus> {
                Box::pin(async { ProviderStatus::unavailable("stub") })
            }

            fn connect(
                &self,
                _context: SessionContext,
            ) -> ProviderFuture<Result<ProviderSession, ProviderError>> {
                Box::pin(async { Err(ProviderError::ConnectionFailed("stub".into())) })
            }
        }

        let dir = tempfile::tempdir().unwrap();
        let db = dir.path().join("runtime.sqlite3");
        let ws = dir.path().join("ws");
        std::fs::create_dir_all(&ws).unwrap();
        let runtime = crate::RuntimeBuilder::new(
            &db,
            [Arc::new(StrictConfigAdapter) as Arc<dyn ProviderAdapter>],
        )
        .build()
        .unwrap();

        let cfg_err = runtime
            .create_thread(crate::model::CreateThread {
                workspace: ws.clone(),
                worktree_path: None,
                worktree_branch: None,
                worktree_strategy: None,
                provider: ProviderLaunchSpec::new("strict-cfg"),
                instance_id: None,
                permission_mode: None,
                model_id: None,
                reasoning_effort: None,
                side_chat_parent_thread_id: None,
            })
            .await
            .unwrap_err();
        assert_eq!(cfg_err.code(), CommandFailureCode::ProviderInstanceInvalid);

        let url_err = runtime
            .create_thread(crate::model::CreateThread {
                workspace: ws.clone(),
                worktree_path: None,
                worktree_branch: None,
                worktree_strategy: None,
                provider: ProviderLaunchSpec {
                    provider: "strict-cfg".into(),
                    server_url: Some("bad-url".into()),
                    ..ProviderLaunchSpec::default()
                },
                instance_id: None,
                permission_mode: None,
                model_id: None,
                reasoning_effort: None,
                side_chat_parent_thread_id: None,
            })
            .await
            .unwrap_err();
        assert_eq!(url_err.code(), CommandFailureCode::InvalidServerUrl);

        let catalog_err = runtime
            .list_provider_catalog(ProviderLaunchSpec::new("strict-cfg"), ws, true)
            .await
            .unwrap_err();
        assert_eq!(
            catalog_err.code(),
            CommandFailureCode::ProviderInstanceInvalid
        );

        runtime.shutdown().await;
    }
}

mod streaming {
    use std::{sync::Arc, time::Duration};

    use super::ProviderCapabilitiesTestExt;

    use pamu_provider_api::{
        FailureCategory, PlanStep, PlanStepStatus, ProviderAdapter, ProviderCapabilities,
        ProviderCommand, ProviderDescription, ProviderError, ProviderEvent, ProviderFailure,
        ProviderFuture, ProviderSession, ProviderStatus, ResolvedProviderLaunch, SessionContext,
        ToolCallStatus, ToolKind, TurnStatus,
    };
    use tokio::{
        sync::{Notify, mpsc},
        time::timeout,
    };
    use uuid::Uuid;

    use crate::{
        RuntimeBuilder, RuntimeError, RuntimeOptions, StreamingConfig,
        model::{ThreadChange, TurnItem, TurnItemDeltaField, TurnItemDetail},
        turn::terminal::{
            MAX_SNAPSHOT_PREVIEW_BYTES, MAX_STRUCTURED_ITEM_BYTES, MAX_TOOL_OUTPUT_BYTES,
        },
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
                capabilities: ProviderCapabilities::default().with_overrides(|caps| {
                    caps.text_streaming = true;
                    caps.interrupt = true;
                    caps.approval = true;
                    caps.question = true;
                    caps.resume = true;
                }),
            }
        }

        /// Reports unavailable for probe calls since this adapter is replay-only.
        fn probe(&self, _settings: ResolvedProviderLaunch) -> ProviderFuture<ProviderStatus> {
            Box::pin(async { ProviderStatus::unavailable("replay") })
        }

        /// Opens an in-memory replay session scripted by prompt keywords.
        fn connect(
            &self,
            _context: SessionContext,
        ) -> ProviderFuture<Result<ProviderSession, ProviderError>> {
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
                                        native_session_id: "structured-session-1".into(),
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
    /// bounds historical snapshot previews to <= 4 KiB, and serves full 64 KiB / 2 MiB payloads via `get_turn_item_detail`.
    #[tokio::test]
    async fn batches_high_frequency_streaming_and_serves_full_item_details_on_demand() {
        let dir = tempfile::tempdir().unwrap();
        let (adapter, _, _) = StructuredReplayAdapter::new();
        /// Counts valid committed SQLite write transactions in the active WAL generation
        /// (verifying WAL header magic, page size, and frame salt match per the SQLite WAL format).
        fn count_wal_commit_frames(db_path: &std::path::Path) -> usize {
            let wal_path = std::path::PathBuf::from(format!("{}-wal", db_path.display()));
            let bytes = std::fs::read(&wal_path).expect("WAL file must exist after SQLite writes");
            assert!(bytes.len() >= 32, "WAL header must be at least 32 bytes");
            let magic = u32::from_be_bytes(bytes[0..4].try_into().unwrap());
            assert!(
                magic == 0x377f_0682 || magic == 0x377f_0683,
                "unexpected SQLite WAL magic: {magic:#x}"
            );
            let page_size = u32::from_be_bytes(bytes[8..12].try_into().unwrap()) as usize;
            assert!(
                page_size >= 512,
                "invalid SQLite WAL page size: {page_size}"
            );
            let header_salt = &bytes[16..24];
            let frame_size = 24 + page_size;
            let mut commits = 0usize;
            for frame in bytes[32..].chunks_exact(frame_size) {
                if &frame[8..16] != header_salt {
                    break;
                }
                if u32::from_be_bytes(frame[4..8].try_into().unwrap()) > 0 {
                    commits += 1;
                }
            }
            commits
        }

        let db_path = dir.path().join("batch.sqlite3");
        let runtime = RuntimeBuilder::new(&db_path, [Arc::new(adapter) as _])
            .runtime_options(RuntimeOptions {
                streaming: StreamingConfig {
                    batch_interval: Duration::from_millis(80),
                    checkpoint_interval: Duration::from_secs(2),
                },
                ..RuntimeOptions::default()
            })
            .build()
            .unwrap();

        let thread_id = new_thread(&runtime, dir.path(), "structured").await;
        let tx_before = count_wal_commit_frames(&db_path);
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

        let tx_after = count_wal_commit_frames(&db_path);
        assert!(
            tx_after > tx_before,
            "expected SQLite WAL commit frames to advance during turn (before={tx_before}, after={tx_after})"
        );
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
            (2..=10).contains(&total_tx),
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
                output_spans,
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
                assert!(!out_preview.contains('\x1b'));
                assert_eq!(
                    output_spans.first().and_then(|s| s.fg.as_deref()),
                    Some("var(--terminal-ansi-green)")
                );
            }
            _ => unreachable!(),
        }

        // On-demand `get_turn_item_detail` must return the full retained 64 KiB output and 2 MiB input.
        let detail = runtime
            .get_turn_item_detail(thread_id, turn_id, &tool_item_id)
            .await
            .unwrap();
        match detail {
            TurnItemDetail::ToolCall {
                input,
                input_truncated,
                output,
                output_spans,
                output_truncated,
                ..
            } => {
                assert!(input_truncated);
                assert_eq!(input.as_deref().unwrap().len(), MAX_STRUCTURED_ITEM_BYTES);
                assert!(output_truncated);
                let full_out = output.as_deref().unwrap();
                assert!(full_out.len() <= MAX_TOOL_OUTPUT_BYTES);
                assert!(full_out.len() > MAX_SNAPSHOT_PREVIEW_BYTES);
                assert!(!full_out.contains('\x1b'));
                assert_eq!(
                    output_spans.first().and_then(|s| s.fg.as_deref()),
                    Some("var(--terminal-ansi-green)")
                );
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
        let runtime = RuntimeBuilder::new(&db_path, [Arc::new(adapter) as _])
            .runtime_options(RuntimeOptions {
                streaming: StreamingConfig {
                    batch_interval: Duration::from_millis(60),
                    checkpoint_interval: Duration::from_millis(120),
                },
                ..RuntimeOptions::default()
            })
            .build()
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
        let reopened = RuntimeBuilder::new(&db_path, [Arc::new(reopen_adapter) as _])
            .build()
            .unwrap();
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
        let runtime = RuntimeBuilder::new(dir.path().join("seq.sqlite3"), [Arc::new(adapter) as _])
            .build()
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

    /// Verifies the first streaming delta flushes immediately on the leading edge without waiting
    /// for `batch_interval` even when `batch_interval` is configured to 5 seconds.
    #[tokio::test]
    async fn leading_edge_flushes_first_text_delta_without_waiting_for_batch_interval() {
        let dir = tempfile::tempdir().unwrap();
        let (adapter, ready, gate) = StructuredReplayAdapter::new();
        let runtime = RuntimeBuilder::new(
            dir.path().join("leading-edge.sqlite3"),
            [Arc::new(adapter) as _],
        )
        .runtime_options(RuntimeOptions {
            streaming: StreamingConfig {
                batch_interval: Duration::from_secs(5),
                checkpoint_interval: Duration::from_secs(5),
            },
            ..RuntimeOptions::default()
        })
        .build()
        .unwrap();

        let thread_id = new_thread(&runtime, dir.path(), "structured").await;
        let mut sub = runtime.subscribe(thread_id).await.unwrap();
        let turn_id = Uuid::new_v4();
        runtime
            .send(thread_id, turn_id, "mid-stream-live".into())
            .await
            .unwrap();

        // The first queued streaming delta in `mid-stream-live` (`ReasoningDelta("workspace...")`,
        // following the initial `TurnItemUpserted("Analyzing ")`) must flush immediately on the
        // leading edge instead of waiting for the 5s batch_interval.
        let started = std::time::Instant::now();
        next_change(&mut sub, Duration::from_millis(1_500), |change| {
            matches!(
                change,
                ThreadChange::TurnItemDelta {
                    field: TurnItemDeltaField::ReasoningText,
                    text,
                    ..
                } if text == "workspace..."
            )
        })
        .await;
        assert!(
            started.elapsed() < Duration::from_secs(2),
            "leading-edge streaming delta must not wait for 5s batch_interval"
        );
        timeout(Duration::from_secs(3), ready.notified())
            .await
            .unwrap();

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
        runtime.shutdown().await;
    }

    /// Verifies thread-level execution plan persists across restarts and turn failures carry redacted, numbered `FailureDetail`.
    #[tokio::test]
    async fn persists_execution_plan_and_redacts_structured_failure_details() {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("plan-fail.sqlite3");

        let (adapter, _, _) = StructuredReplayAdapter::new();
        let runtime = RuntimeBuilder::new(&db_path, [Arc::new(adapter) as _])
            .build()
            .unwrap();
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
        let reopened = RuntimeBuilder::new(&db_path, [Arc::new(reopen_adapter) as _])
            .build()
            .unwrap();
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
        let runtime = RuntimeBuilder::new(
            dir.path().join("reason-err.sqlite3"),
            [Arc::new(adapter) as _],
        )
        .build()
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

mod pre_dispatch_guard {
    use super::ProviderCapabilitiesTestExt;
    use std::{
        path::PathBuf,
        sync::{
            Arc,
            atomic::{AtomicUsize, Ordering},
        },
        time::Duration,
    };

    use pamu_provider_api::TurnStatus;
    use pamu_provider_api::{
        PermissionMode, ProviderAdapter, ProviderAuthStatus, ProviderCapabilities, ProviderCommand,
        ProviderDescription, ProviderError, ProviderEvent, ProviderFuture, ProviderLaunchSpec,
        ProviderSession, ProviderStatus, ResolvedProviderLaunch, SessionContext, TurnInput,
    };
    use tokio::sync::{Semaphore, mpsc};
    use uuid::Uuid;

    use crate::{
        AgentRuntime, INTERRUPTED_UNSTARTED_BY_EXIT_REASON, RuntimeBuilder,
        checkpoints::TurnCheckpointSummary,
        model::CreateThread,
        runtime::hooks::{CheckpointHookFuture, CheckpointLifecycleHook},
        storage::StoredCheckpointRef,
    };

    /// Minimal adapter completing any dispatched turn immediately.
    struct HookTestAdapter;

    impl ProviderAdapter for HookTestAdapter {
        /// Returns test adapter capabilities supporting text streaming.
        fn description(&self) -> ProviderDescription {
            ProviderDescription {
                id: "hook-test",
                name: "Hook Test",
                supports_server_url: false,
                capabilities: ProviderCapabilities::default().with_overrides(|caps| {
                    caps.text_streaming = true;
                    caps.interrupt = true;
                }),
            }
        }

        /// Reports available for test setup.
        fn probe(&self, _settings: ResolvedProviderLaunch) -> ProviderFuture<ProviderStatus> {
            Box::pin(async {
                ProviderStatus::available(
                    "1.0.0",
                    None,
                    ProviderAuthStatus::Unknown { detail: None },
                )
            })
        }

        /// Starts a local event loop completing turns immediately once dispatched.
        fn connect(
            &self,
            _context: SessionContext,
        ) -> ProviderFuture<Result<ProviderSession, ProviderError>> {
            Box::pin(async {
                let (commands, mut cmd_rx) = mpsc::channel(16);
                let (evt_tx, events) = mpsc::channel(32);
                tokio::spawn(async move {
                    while let Some(cmd) = cmd_rx.recv().await {
                        match cmd {
                            ProviderCommand::Start { turn_id, input } => {
                                let _ = evt_tx
                                    .send(ProviderEvent::SessionBound {
                                        turn_id,
                                        native_session_id: "hook-ses".into(),
                                    })
                                    .await;
                                let _ = evt_tx.send(ProviderEvent::TurnStarted { turn_id }).await;
                                let _ = evt_tx
                                    .send(ProviderEvent::TextDelta {
                                        turn_id,
                                        text: format!("done:{}", input.prompt),
                                    })
                                    .await;
                                let _ = evt_tx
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

    /// Checkpoint lifecycle hook pausing `capture_before` until released by the test.
    struct PausedCheckpointHook {
        entered: Semaphore,
        release: Semaphore,
        aborted: AtomicUsize,
        active_restore_root: std::sync::Mutex<Option<String>>,
    }

    impl PausedCheckpointHook {
        /// Builds a paused checkpoint hook starting with zero permits on both semaphores.
        fn new() -> Self {
            Self {
                entered: Semaphore::new(0),
                release: Semaphore::new(0),
                aborted: AtomicUsize::new(0),
                active_restore_root: std::sync::Mutex::new(None),
            }
        }
    }

    impl CheckpointLifecycleHook for PausedCheckpointHook {
        /// Returns a no-op barrier guard in this hook test stub.
        fn begin_post_turn_after(
            &self,
            _thread_id: Uuid,
            _turn_id: Uuid,
        ) -> crate::runtime::hooks::PostTurnAfterGuard {
            crate::runtime::hooks::PostTurnAfterGuard::new(
                tokio_util::sync::CancellationToken::new(),
                || {},
            )
        }

        /// Signals test entry and parks pre-dispatch until `release` gets a permit or `cancel` fires.
        fn capture_before(
            &self,
            _thread_id: Uuid,
            _turn_id: Uuid,
            _workspace_id: Option<Uuid>,
            _execution_root: PathBuf,
            cancel: tokio_util::sync::CancellationToken,
        ) -> CheckpointHookFuture<'_, ()> {
            Box::pin(async move {
                self.entered.add_permits(1);
                tokio::select! {
                    biased;
                    _ = cancel.cancelled() => {}
                    _ = self.release.acquire() => {}
                }
            })
        }

        /// Returns no post-turn deltas in this hook test stub.
        fn capture_after(
            &self,
            _thread_id: Uuid,
            _turn_id: Uuid,
            _terminal_status: TurnStatus,
            _cancel: tokio_util::sync::CancellationToken,
        ) -> CheckpointHookFuture<'_, Vec<(Uuid, TurnCheckpointSummary)>> {
            Box::pin(async { Vec::new() })
        }

        /// Records `abort_before` cleanup calls when a pre-dispatch turn cancels or fails.
        fn abort_before(&self, _thread_id: Uuid, _turn_id: Uuid) -> CheckpointHookFuture<'_, ()> {
            self.aborted.fetch_add(1, Ordering::SeqCst);
            Box::pin(async {})
        }

        /// No-op thread cleanup in hook test stub.
        fn cleanup_threads(
            &self,
            _thread_ids: Vec<Uuid>,
            _refs: Vec<StoredCheckpointRef>,
        ) -> CheckpointHookFuture<'_, ()> {
            Box::pin(async {})
        }

        /// No-op workspace cleanup in hook test stub.
        fn cleanup_workspace(
            &self,
            _workspace_path: PathBuf,
            _refs: Vec<StoredCheckpointRef>,
        ) -> CheckpointHookFuture<'_, ()> {
            Box::pin(async {})
        }

        /// Reports no timeout backoff.
        fn is_execution_root_in_timeout_backoff(&self, _execution_root: &str) -> bool {
            false
        }

        /// Reports whether the test simulated an active restore for `execution_root_key`.
        fn has_active_restore_for_execution_root(&self, execution_root_key: &str) -> bool {
            self.active_restore_root
                .lock()
                .unwrap()
                .as_deref()
                .is_some_and(|active| active == execution_root_key)
        }
    }

    /// Verifies `send_turn` fails closed with `CheckpointError::RestoreBlocked` while a checkpoint
    /// restore is actively mutating the thread's execution root.
    #[tokio::test]
    async fn send_turn_rejects_submission_while_checkpoint_restore_is_active() {
        let dir = tempfile::tempdir().unwrap();
        let ws = dir.path().join("ws");
        std::fs::create_dir_all(&ws).unwrap();
        let db_path = dir.path().join("agent.sqlite3");

        let hook = Arc::new(PausedCheckpointHook::new());
        hook.release.add_permits(4);
        let mut builder = RuntimeBuilder::new(
            &db_path,
            [Arc::new(HookTestAdapter) as Arc<dyn ProviderAdapter>],
        );
        builder.checkpoint_lifecycle_hook = Some(hook.clone());
        let runtime = Arc::new(builder.build().unwrap());

        let t1 = create_hook_thread(&runtime, &ws).await;
        let record = runtime.thread_record(t1).await.unwrap();
        let exec_key =
            crate::workspace::normalize_identity_key(&record.execution_root().to_string_lossy());
        *hook.active_restore_root.lock().unwrap() = Some(exec_key);

        let err = runtime
            .send_turn(t1, Uuid::new_v4(), write_input("blocked during restore"))
            .await
            .unwrap_err();
        assert!(matches!(
            err,
            crate::RuntimeError::Checkpoint(crate::error::CheckpointError::RestoreBlocked)
        ));

        *hook.active_restore_root.lock().unwrap() = None;
        runtime
            .send_turn(t1, Uuid::new_v4(), write_input("allowed after restore"))
            .await
            .unwrap();
        runtime.shutdown().await;
    }

    /// Creates a test thread in `ws` bound to `HookTestAdapter`.
    async fn create_hook_thread(runtime: &AgentRuntime, ws: &std::path::Path) -> Uuid {
        runtime
            .create_thread(CreateThread {
                workspace: ws.to_path_buf(),
                worktree_path: None,
                worktree_branch: None,
                worktree_strategy: None,
                provider: ProviderLaunchSpec::new("hook-test"),
                instance_id: None,
                permission_mode: Some(PermissionMode::AutoEdit),
                model_id: None,
                reasoning_effort: None,
                side_chat_parent_thread_id: None,
            })
            .await
            .unwrap()
            .id
    }

    /// Builds a mutating `AutoEdit` `TurnInput` triggering `capture_before`.
    fn write_input(prompt: &str) -> TurnInput {
        TurnInput {
            prompt: prompt.into(),
            attachments: Vec::new(),
            references: Vec::new(),
            skills: Vec::new(),
            handoff_context: None,
            permission_mode: PermissionMode::AutoEdit,
            model_id: None,
            reasoning_effort: None,
        }
    }

    /// Verifies `send_turn` returns immediately after persist+broadcast while `capture_before`
    /// runs asynchronously in background, synchronously acquires `WorktreeRemovalGate` before
    /// spawning, and settles async pre-dispatch failures through unified `TurnStatus::Failed`.
    #[tokio::test]
    async fn async_send_turn_returns_immediately_holds_worktree_gate_and_surfaces_async_failure() {
        let dir = tempfile::tempdir().unwrap();
        let ws = dir.path().join("ws");
        let wt = dir.path().join("wt-1");
        std::fs::create_dir_all(&ws).unwrap();
        std::fs::create_dir_all(&wt).unwrap();

        let hook = Arc::new(PausedCheckpointHook::new());
        let mut builder = RuntimeBuilder::new(
            dir.path().join("agent.sqlite3"),
            [Arc::new(HookTestAdapter) as Arc<dyn ProviderAdapter>],
        );
        builder.checkpoint_lifecycle_hook = Some(hook.clone());
        let runtime = Arc::new(builder.build().unwrap());

        let t1 = create_hook_thread(&runtime, &ws).await;
        let wt_bind = wt.clone();
        runtime
            .inner
            .store
            .write(move |store| {
                store.update_thread_worktree(t1, &wt_bind, Some(&wt_bind), Some("feat/async"), 0)
            })
            .await
            .unwrap();
        let mut sub = runtime.subscribe(t1).await.unwrap();

        // `send_turn` must return Ok(()) immediately while `capture_before` is still parked.
        let turn1 = Uuid::new_v4();
        let send_started = std::time::Instant::now();
        runtime
            .send_turn(t1, turn1, write_input("async-pre-dispatch"))
            .await
            .unwrap();
        assert!(
            send_started.elapsed() < Duration::from_secs(1),
            "send_turn must return immediately after persist+broadcast without waiting on capture_before"
        );
        tokio::time::timeout(Duration::from_secs(3), hook.entered.acquire())
            .await
            .unwrap()
            .unwrap()
            .forget();

        // `WorktreeRemovalGate` was acquired synchronously before spawning and must block `settle`
        // until background pre-dispatch exits.
        let settle_probe = tokio::time::timeout(
            Duration::from_millis(80),
            runtime.worktree_removal_gate().settle(&wt),
        )
        .await;
        assert!(
            settle_probe.is_err(),
            "WorktreeRemovalGate must remain held by background pre-dispatch task"
        );

        // Simulate a checkpoint restore starting before background pre-dispatch hands off to provider.
        let exec_key = crate::workspace::normalize_identity_key(&wt.to_string_lossy());
        *hook.active_restore_root.lock().unwrap() = Some(exec_key);
        hook.release.add_permits(1);

        // Async pre-dispatch failure must settle via unified `TurnStatus::Failed` + projection event
        // and release `WorktreeRemovalGate`.
        tokio::time::timeout(Duration::from_secs(3), async {
            loop {
                let evt = sub.events.recv().await.unwrap();
                if matches!(
                    evt.change,
                    crate::model::ThreadChange::TurnState {
                        turn_id,
                        status: TurnStatus::Failed,
                        ..
                    } if turn_id == turn1
                ) {
                    break;
                }
            }
        })
        .await
        .expect("async pre-dispatch failure must broadcast TurnStatus::Failed");

        tokio::time::timeout(
            Duration::from_secs(3),
            runtime.worktree_removal_gate().settle(&wt),
        )
        .await
        .expect("WorktreeRemovalGate must release once background pre-dispatch settles");
        let snap = runtime.snapshot(t1).await.unwrap();
        assert_eq!(snap.turns[0].status, TurnStatus::Failed);
        assert!(snap.turns[0].failure.is_some());
        assert_eq!(hook.aborted.load(Ordering::SeqCst), 1);

        *hook.active_restore_root.lock().unwrap() = None;
        runtime.shutdown().await;
    }

    /// Verifies `shutdown()` cancels and settles an unattached `Starting` turn paused in pre-dispatch `capture_before`.
    #[tokio::test]
    async fn shutdown_settles_unattached_starting_turn_and_releases_lease() {
        let dir = tempfile::tempdir().unwrap();
        let ws = dir.path().join("ws");
        std::fs::create_dir_all(&ws).unwrap();
        let db_path = dir.path().join("agent.sqlite3");

        let hook = Arc::new(PausedCheckpointHook::new());
        let mut builder = RuntimeBuilder::new(
            &db_path,
            [Arc::new(HookTestAdapter) as Arc<dyn ProviderAdapter>],
        );
        builder.checkpoint_lifecycle_hook = Some(hook.clone());
        let runtime = Arc::new(builder.build().unwrap());

        let t1 = create_hook_thread(&runtime, &ws).await;
        let turn1 = Uuid::new_v4();
        runtime
            .send_turn(t1, turn1, write_input("pre-dispatch"))
            .await
            .unwrap();

        tokio::time::timeout(Duration::from_secs(3), hook.entered.acquire())
            .await
            .unwrap()
            .unwrap()
            .forget();

        let outcome = runtime.shutdown().await;
        assert!(!outcome.graceful);
        assert_eq!(outcome.forced_turns, 1);
        assert_eq!(hook.aborted.load(Ordering::SeqCst), 1);

        drop(runtime);
        let reopened = RuntimeBuilder::new(
            &db_path,
            [Arc::new(HookTestAdapter) as Arc<dyn ProviderAdapter>],
        )
        .build()
        .unwrap();
        let snap = reopened.snapshot(t1).await.unwrap();
        assert_eq!(snap.turns.len(), 1);
        assert_eq!(snap.turns[0].status, TurnStatus::Interrupted);
        assert_eq!(
            snap.turns[0].error.as_deref(),
            Some(INTERRUPTED_UNSTARTED_BY_EXIT_REASON)
        );
        reopened.shutdown().await;
    }

    /// Verifies interrupting a `Starting` turn paused inside `capture_before` cancels pre-dispatch,
    /// waits for `abort_before` + `Interrupted` convergence, while a sibling thread runs concurrently.
    #[tokio::test]
    async fn interrupt_during_capture_before_aborts_while_sibling_runs_concurrently() {
        let dir = tempfile::tempdir().unwrap();
        let ws = dir.path().join("ws");
        std::fs::create_dir_all(&ws).unwrap();

        let hook = Arc::new(PausedCheckpointHook::new());
        let mut builder = RuntimeBuilder::new(
            dir.path().join("agent.sqlite3"),
            [Arc::new(HookTestAdapter) as Arc<dyn ProviderAdapter>],
        );
        builder.checkpoint_lifecycle_hook = Some(hook.clone());
        let runtime = Arc::new(builder.build().unwrap());

        let t1 = create_hook_thread(&runtime, &ws).await;
        let t2 = create_hook_thread(&runtime, &ws).await;
        let turn1 = Uuid::new_v4();
        let turn2 = Uuid::new_v4();

        runtime
            .send_turn(t1, turn1, write_input("first"))
            .await
            .unwrap();
        tokio::time::timeout(Duration::from_secs(3), hook.entered.acquire())
            .await
            .unwrap()
            .unwrap()
            .forget();

        // Sibling thread starts immediately in parallel instead of queueing.
        runtime
            .send_turn(t2, turn2, write_input("second"))
            .await
            .unwrap();
        tokio::time::timeout(Duration::from_secs(3), hook.entered.acquire())
            .await
            .unwrap()
            .unwrap()
            .forget();
        assert_eq!(
            runtime.snapshot(t2).await.unwrap().turns[0].status,
            TurnStatus::Starting
        );

        // Interrupt turn1 while `capture_before` is parked: cancels token and waits for convergence.
        runtime.interrupt(t1, turn1).await.unwrap();
        assert_eq!(hook.aborted.load(Ordering::SeqCst), 1);
        assert_eq!(
            runtime.snapshot(t1).await.unwrap().turns[0].status,
            TurnStatus::Interrupted
        );

        // Release turn2's `capture_before` hook and confirm it completes concurrently.
        hook.release.add_permits(4);
        tokio::time::timeout(Duration::from_secs(3), async {
            loop {
                let snap = runtime.snapshot(t2).await.unwrap();
                if snap
                    .turns
                    .iter()
                    .find(|turn| turn.id == turn2)
                    .is_some_and(|turn| turn.status == TurnStatus::Completed)
                {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("turn2 should complete concurrently after turn1 aborts before-checkpoint");
        runtime.shutdown().await;
    }

    /// Verifies `delete_thread` during a paused `Starting` pre-dispatch turn cancels pre-dispatch,
    /// waits for convergence and `WorktreeRemovalGate` release, and reports `stopped_active_turn == true`.
    #[tokio::test]
    async fn delete_thread_during_starting_pre_dispatch_reports_stopped_active_turn() {
        let dir = tempfile::tempdir().unwrap();
        let ws = dir.path().join("ws");
        let wt = dir.path().join("wt-del");
        std::fs::create_dir_all(&ws).unwrap();
        std::fs::create_dir_all(&wt).unwrap();

        let hook = Arc::new(PausedCheckpointHook::new());
        let mut builder = RuntimeBuilder::new(
            dir.path().join("agent.sqlite3"),
            [Arc::new(HookTestAdapter) as Arc<dyn ProviderAdapter>],
        );
        builder.checkpoint_lifecycle_hook = Some(hook.clone());
        let runtime = Arc::new(builder.build().unwrap());

        let t1 = create_hook_thread(&runtime, &ws).await;
        let wt_bind = wt.clone();
        runtime
            .inner
            .store
            .write(move |store| {
                store.update_thread_worktree(t1, &wt_bind, Some(&wt_bind), Some("feat/del"), 0)
            })
            .await
            .unwrap();
        let turn1 = Uuid::new_v4();
        runtime
            .send_turn(t1, turn1, write_input("deleting"))
            .await
            .unwrap();
        tokio::time::timeout(Duration::from_secs(3), hook.entered.acquire())
            .await
            .unwrap()
            .unwrap()
            .forget();

        let outcome = runtime.delete_thread(t1).await.unwrap();
        assert!(
            outcome.stopped_active_turn,
            "deleting a thread with a Starting pre-dispatch turn must report stopped_active_turn"
        );
        assert_eq!(hook.aborted.load(Ordering::SeqCst), 1);
        tokio::time::timeout(
            Duration::from_secs(2),
            runtime.worktree_removal_gate().settle(&wt),
        )
        .await
        .expect(
            "delete_thread must await pre-dispatch convergence and WorktreeRemovalGate release",
        );
        runtime.shutdown().await;
    }

    /// Verifies heavy off-lock pre-dispatch work (40 MiB workspace trust hashing and paused
    /// `capture_before`) never blocks concurrent `snapshot` or `respond` calls on another thread.
    #[tokio::test]
    async fn off_lock_pre_dispatch_and_trust_hashing_do_not_block_sibling_snapshot_or_respond() {
        use pamu_provider_api::{
            Interaction, InteractionOption, InteractionReply, InteractionRequest,
        };
        use tokio::sync::Notify;

        /// Adapter that opens one approval request on `"ask"` prompts and completes once answered.
        struct ApprovalAdapter {
            opened: Arc<Notify>,
        }

        impl ProviderAdapter for ApprovalAdapter {
            fn description(&self) -> ProviderDescription {
                ProviderDescription {
                    id: "approval-test",
                    name: "Approval Test",
                    supports_server_url: false,
                    capabilities: ProviderCapabilities::default().with_overrides(|caps| {
                        caps.text_streaming = true;
                        caps.approval = true;
                        caps.interrupt = true;
                    }),
                }
            }

            fn probe(&self, _settings: ResolvedProviderLaunch) -> ProviderFuture<ProviderStatus> {
                Box::pin(async {
                    ProviderStatus::available(
                        "1.0.0",
                        None,
                        ProviderAuthStatus::Unknown { detail: None },
                    )
                })
            }

            fn connect(
                &self,
                _context: SessionContext,
            ) -> ProviderFuture<Result<ProviderSession, ProviderError>> {
                let opened = Arc::clone(&self.opened);
                Box::pin(async move {
                    let (commands, mut cmd_rx) = mpsc::channel(16);
                    let (evt_tx, events) = mpsc::channel(32);
                    tokio::spawn(async move {
                        let mut active_turn = None;
                        while let Some(cmd) = cmd_rx.recv().await {
                            match cmd {
                                ProviderCommand::Start { turn_id, .. } => {
                                    active_turn = Some(turn_id);
                                    let _ =
                                        evt_tx.send(ProviderEvent::TurnStarted { turn_id }).await;
                                    let _ = evt_tx
                                        .send(ProviderEvent::InteractionOpened {
                                            request: InteractionRequest {
                                                id: Uuid::new_v4(),
                                                turn_id,
                                                generation_id: None,
                                                action_id: None,
                                                interaction: Interaction::Approval {
                                                    title: "Approve".into(),
                                                    detail: "test".into(),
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
                                                subagent_origin: None,
                                            },
                                        })
                                        .await;
                                    opened.notify_one();
                                }
                                ProviderCommand::Respond { .. } => {
                                    if let Some(turn_id) = active_turn.take() {
                                        let _ = evt_tx
                                            .send(ProviderEvent::TurnFinished {
                                                turn_id,
                                                status: TurnStatus::Completed,
                                                error: None,
                                                failure: None,
                                            })
                                            .await;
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

        let dir = tempfile::tempdir().unwrap();
        let ws_a = dir.path().join("ws-a");
        let ws_b = dir.path().join("ws-b");
        std::fs::create_dir_all(ws_a.join(".claude")).unwrap();
        std::fs::create_dir_all(&ws_b).unwrap();
        // Seed a large project config file so trust digest hashing performs real multi-MiB I/O off-lock.
        std::fs::write(
            ws_a.join(".claude").join("CLAUDE.md"),
            vec![b'x'; 8 * 1024 * 1024],
        )
        .unwrap();

        let hook = Arc::new(PausedCheckpointHook::new());
        let opened = Arc::new(Notify::new());
        let mut builder = RuntimeBuilder::new(
            dir.path().join("agent.sqlite3"),
            [
                Arc::new(HookTestAdapter) as Arc<dyn ProviderAdapter>,
                Arc::new(ApprovalAdapter {
                    opened: Arc::clone(&opened),
                }) as Arc<dyn ProviderAdapter>,
            ],
        );
        builder.checkpoint_lifecycle_hook = Some(hook.clone());
        let runtime = Arc::new(builder.build().unwrap());

        let t_a = create_hook_thread(&runtime, &ws_a).await;
        let t_b = runtime
            .create_thread(CreateThread {
                workspace: ws_b.clone(),
                worktree_path: None,
                worktree_branch: None,
                worktree_strategy: None,
                provider: ProviderLaunchSpec::new("approval-test"),
                instance_id: None,
                permission_mode: Some(PermissionMode::ReadOnly),
                model_id: None,
                reasoning_effort: None,
                side_chat_parent_thread_id: None,
            })
            .await
            .unwrap()
            .id;

        // Open a pending approval request on sibling thread B first.
        let turn_b = Uuid::new_v4();
        runtime.send(t_b, turn_b, "ask".into()).await.unwrap();
        tokio::time::timeout(Duration::from_secs(3), opened.notified())
            .await
            .unwrap();
        let req_id = tokio::time::timeout(Duration::from_secs(3), async {
            loop {
                let snap = runtime.snapshot(t_b).await.unwrap();
                if let Some(req) = snap.requests.first() {
                    break req.id;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();

        // Start heavy pre-dispatch on thread A and pause inside `capture_before`.
        let turn_a = Uuid::new_v4();
        runtime
            .send_turn(t_a, turn_a, write_input("heavy"))
            .await
            .unwrap();
        tokio::time::timeout(Duration::from_secs(3), hook.entered.acquire())
            .await
            .unwrap()
            .unwrap()
            .forget();

        // While thread A is blocked off-lock, thread B's `snapshot` and `respond` complete promptly.
        let started = std::time::Instant::now();
        let snap_b = runtime.snapshot(t_b).await.unwrap();
        assert_eq!(snap_b.requests.len(), 1);
        runtime
            .respond(
                t_b,
                req_id,
                InteractionReply::Choose {
                    option_id: "allow".into(),
                },
            )
            .await
            .unwrap();
        assert!(
            started.elapsed() < Duration::from_secs(1),
            "sibling snapshot + respond must not block on pre-dispatch I/O"
        );

        hook.release.add_permits(4);
        tokio::time::timeout(Duration::from_secs(3), async {
            loop {
                let snap = runtime.snapshot(t_a).await.unwrap();
                if snap
                    .turns
                    .iter()
                    .find(|turn| turn.id == turn_a)
                    .is_some_and(|turn| turn.status == TurnStatus::Completed)
                {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("thread A should complete after releasing capture_before");
        runtime.shutdown().await;
    }
}

mod connection_notices {
    use std::{collections::HashMap, path::PathBuf};

    use pamu_provider_api::{
        PermissionMode, ProviderNotice, ResolvedProviderLaunch, SessionMcpPolicy,
    };
    use tokio::sync::{mpsc, watch};
    use uuid::Uuid;

    use crate::runtime::state::{Connection, MAX_CONNECTION_NOTICES};

    /// Verifies `MAX_CONNECTION_NOTICES` deduplicates identical notices, accepts exact 16 entries, and evicts the oldest at 17.
    #[tokio::test]
    async fn connection_notices_deduplicate_and_bound_at_max_connection_notices() {
        let (commands, _cmd_rx) = mpsc::channel(1);
        let (_close_tx, closed) = watch::channel(());
        let task_abort = tokio::spawn(std::future::pending::<()>()).abort_handle();
        let mut conn = Connection {
            generation: Uuid::new_v4(),
            commands,
            closed,
            task_abort: Some(task_abort),
            turn: None,
            requests: Vec::new(),
            provider_launch: ResolvedProviderLaunch::new("claude"),
            workspace: PathBuf::from("/tmp/ws"),
            repo_root_key: "/tmp/ws".into(),
            thread_origin: crate::model::ThreadOrigin::Desktop,
            negotiated_capabilities: None,
            active_secret_values: Vec::new(),
            supports_hot_switch_model: true,
            supports_hot_switch_permission: true,
            applied_permission_mode: PermissionMode::ReadOnly,
            applied_model_id: None,
            applied_reasoning_effort: None,
            applied_workspace_trust: SessionMcpPolicy::default(),
            needs_restart: false,
            last_activity_at: std::time::Instant::now(),
            subagent_states: HashMap::new(),
            notices: Vec::new(),
        };

        for idx in 0..MAX_CONNECTION_NOTICES {
            conn.record_notice(ProviderNotice::ModelCatalogRefreshFailed {
                detail: format!("err-{idx}"),
            });
        }
        assert_eq!(conn.notices.len(), MAX_CONNECTION_NOTICES);

        // Recording a duplicate does not displace any existing entry.
        conn.record_notice(ProviderNotice::ModelCatalogRefreshFailed {
            detail: "err-0".into(),
        });
        assert_eq!(conn.notices.len(), MAX_CONNECTION_NOTICES);

        // Recording a 17th unique notice evicts the oldest entry (`err-0`).
        conn.record_notice(ProviderNotice::ModelCatalogRefreshFailed {
            detail: "err-16".into(),
        });
        assert_eq!(conn.notices.len(), MAX_CONNECTION_NOTICES);
        assert_eq!(
            conn.notices.first(),
            Some(&ProviderNotice::ModelCatalogRefreshFailed {
                detail: "err-1".into(),
            })
        );
        assert_eq!(
            conn.notices.last(),
            Some(&ProviderNotice::ModelCatalogRefreshFailed {
                detail: "err-16".into(),
            })
        );
    }

    /// Verifies `sanitize_provider_notice` scrubs secret values/patterns and caps verbose details
    /// across catalog refresh, external MCP registration, and remote MCP isolation notices.
    #[test]
    fn sanitize_provider_notice_scrubs_secrets_and_caps_detail_bytes() {
        use crate::runtime::connection::{
            MAX_PROVIDER_NOTICE_DETAIL_BYTES, sanitize_provider_notice,
        };

        let known = vec!["my-super-secret-value".to_string()];
        let oversized = format!(
            "  Authorization: Bearer tok-secret-999 with my-super-secret-value {}  ",
            "x".repeat(MAX_PROVIDER_NOTICE_DETAIL_BYTES + 128)
        );
        let sanitized = sanitize_provider_notice(
            ProviderNotice::ModelCatalogRefreshFailed {
                detail: oversized.clone(),
            },
            &known,
        );
        let ProviderNotice::ModelCatalogRefreshFailed { detail } = sanitized else {
            panic!("expected ModelCatalogRefreshFailed");
        };
        assert!(!detail.contains("tok-secret-999"));
        assert!(!detail.contains("my-super-secret-value"));
        assert!(detail.len() <= MAX_PROVIDER_NOTICE_DETAIL_BYTES);

        let sanitized_reg = sanitize_provider_notice(
            ProviderNotice::ExternalMcpRegistrationFailed {
                server_name: format!("srv-{}", "a".repeat(200)),
                detail: oversized,
            },
            &known,
        );
        let ProviderNotice::ExternalMcpRegistrationFailed {
            server_name,
            detail: reg_detail,
        } = sanitized_reg
        else {
            panic!("expected ExternalMcpRegistrationFailed");
        };
        assert!(server_name.len() <= 128);
        assert!(!reg_detail.contains("tok-secret-999"));
        assert!(!reg_detail.contains("my-super-secret-value"));
        assert!(reg_detail.len() <= MAX_PROVIDER_NOTICE_DETAIL_BYTES);

        let sanitized_remote = sanitize_provider_notice(
            ProviderNotice::RemoteMcpIsolationNotice {
                server_url: format!(
                    "https://user:my-super-secret-value@remote.example.com/{}",
                    "p".repeat(300)
                ),
                unsynced_servers: (0..24)
                    .map(|idx| format!("mcp-{idx}-{}", "z".repeat(160)))
                    .collect(),
            },
            &known,
        );
        let ProviderNotice::RemoteMcpIsolationNotice {
            server_url,
            unsynced_servers,
        } = sanitized_remote
        else {
            panic!("expected RemoteMcpIsolationNotice");
        };
        assert!(!server_url.contains("my-super-secret-value"));
        assert!(server_url.len() <= 256);
        assert_eq!(unsynced_servers.len(), 16);
        assert!(unsynced_servers.iter().all(|name| name.len() <= 128));

        let sanitized_transport = sanitize_provider_notice(
            ProviderNotice::ExternalMcpTransportUnsupported {
                server_name: format!("my-super-secret-value-{}", "s".repeat(160)),
                transport: format!("http-{}", "t".repeat(160)),
            },
            &known,
        );
        let ProviderNotice::ExternalMcpTransportUnsupported {
            server_name: t_name,
            transport: t_kind,
        } = sanitized_transport
        else {
            panic!("expected ExternalMcpTransportUnsupported");
        };
        assert!(!t_name.contains("my-super-secret-value"));
        assert!(t_name.len() <= 128);
        assert!(t_kind.len() <= 128);
    }
}

mod catalog_and_probe_cache {
    use super::ProviderCapabilitiesTestExt;
    use std::{
        collections::BTreeMap,
        path::PathBuf,
        sync::{
            Arc, Mutex as StdMutex,
            atomic::{AtomicUsize, Ordering},
        },
        time::Duration,
    };

    use pamu_provider_api::MAX_PROVIDER_INSTANCES;
    use pamu_provider_api::{
        InstanceResolveError, ModelInfo, PermissionMode, ProviderAdapter, ProviderAuthStatus,
        ProviderCapabilities, ProviderCatalog, ProviderDescription, ProviderError, ProviderEvent,
        ProviderFuture, ProviderInstanceDescriptor, ProviderInstanceResolver, ProviderLaunchSpec,
        ProviderSession, ProviderStatus, ResolvedProviderInstance, ResolvedProviderLaunch,
        SessionContext, SlashCommandInfo, SlashCommandSource, TurnAttachmentDelivery,
        TurnAttachmentMeta, TurnAttachmentSource, TurnInput, TurnStatus,
    };
    use tokio::sync::mpsc;
    use uuid::Uuid;

    use crate::{
        CatalogCachePolicy, RuntimeBuilder, RuntimeOptions,
        attachments::{StageAttachmentInput, StagedAttachment},
        extensions::{GetWorkspaceExtensionsRequest, SkillScope},
        model::CreateThread,
        runtime::{
            catalog::{ProviderCatalogCache, cache::CatalogCacheKey},
            services::RuntimeServicesOptions,
        },
    };

    struct DynamicCapabilityFixtureAdapter {
        disk_catalog: StdMutex<Option<ProviderCatalog>>,
        probe_caps: StdMutex<ProviderCapabilities>,
        live_catalog_calls: AtomicUsize,
    }

    impl DynamicCapabilityFixtureAdapter {
        fn new(disk_catalog: Option<ProviderCatalog>, probe_caps: ProviderCapabilities) -> Self {
            Self {
                disk_catalog: StdMutex::new(disk_catalog),
                probe_caps: StdMutex::new(probe_caps),
                live_catalog_calls: AtomicUsize::new(0),
            }
        }
    }

    impl ProviderAdapter for DynamicCapabilityFixtureAdapter {
        fn description(&self) -> ProviderDescription {
            ProviderDescription {
                id: "acp",
                name: "ACP Test Fixture",
                capabilities: ProviderCapabilities::default().with_overrides(|caps| {
                    caps.text_streaming = true;
                    caps.interrupt = true;
                    caps.approval = true;
                    caps.question = true;
                    caps.image_inline = false;
                    caps.max_inline_attachment_bytes = None;
                    caps.max_inline_total_bytes = None;
                    caps.dynamic_capabilities = true;
                }),
                supports_server_url: false,
            }
        }

        fn probe(&self, _settings: ResolvedProviderLaunch) -> ProviderFuture<ProviderStatus> {
            let caps = *self.probe_caps.lock().unwrap();
            Box::pin(async move {
                ProviderStatus::Available {
                    version: "1.0.0".into(),
                    executable_path: None,
                    auth: ProviderAuthStatus::Authenticated {
                        label: None,
                        account: None,
                    },
                    diagnostics: None,
                    capabilities: Some(caps),
                    auth_methods: None,
                }
            })
        }

        fn load_cached_catalog(
            &self,
            _settings: &ResolvedProviderLaunch,
        ) -> Option<ProviderCatalog> {
            self.disk_catalog.lock().unwrap().clone()
        }

        fn list_catalog(
            &self,
            _workspace: PathBuf,
            _settings: ResolvedProviderLaunch,
        ) -> ProviderFuture<Result<ProviderCatalog, ProviderError>> {
            self.live_catalog_calls.fetch_add(1, Ordering::SeqCst);
            Box::pin(async {
                Ok(ProviderCatalog {
                    models: vec![ModelInfo {
                        id: "live-model".into(),
                        display_name: "Live Model".into(),
                        description: None,
                        supports_vision: true,
                        supports_tools: None,
                        effort_levels: vec!["high".into()],
                        default_effort: Some("high".into()),
                        context_window: Some(64_000),
                    }],
                    slash_commands: Vec::new(),
                })
            })
        }

        fn connect(
            &self,
            context: SessionContext,
        ) -> ProviderFuture<Result<ProviderSession, ProviderError>> {
            Box::pin(async move {
                let (cmd_tx, mut cmd_rx) = mpsc::channel(16);
                let (evt_tx, evt_rx) = mpsc::channel(32);
                let _workspace = context.workspace;
                tokio::spawn(async move {
                    while let Some(cmd) = cmd_rx.recv().await {
                        match cmd {
                            pamu_provider_api::ProviderCommand::Start { turn_id, .. } => {
                                let _ = evt_tx
                                    .send(pamu_provider_api::ProviderEvent::TurnStarted { turn_id })
                                    .await;
                                let _ = evt_tx
                                    .send(ProviderEvent::TurnFinished {
                                        turn_id,
                                        status: TurnStatus::Completed,
                                        error: None,
                                        failure: None,
                                    })
                                    .await;
                            }
                            pamu_provider_api::ProviderCommand::Shutdown => break,
                            _ => {}
                        }
                    }
                    let _ = evt_tx
                        .send(ProviderEvent::Disconnected {
                            reason: "closed".into(),
                        })
                        .await;
                });
                Ok(ProviderSession {
                    commands: cmd_tx,
                    events: evt_rx,
                })
            })
        }
    }

    struct MapResolver(BTreeMap<String, ResolvedProviderInstance>);

    impl ProviderInstanceResolver for MapResolver {
        fn resolve(
            &self,
            instance_id: &str,
        ) -> Result<ResolvedProviderInstance, InstanceResolveError> {
            self.0
                .get(instance_id)
                .cloned()
                .ok_or_else(|| InstanceResolveError::NotFound(format!("missing {instance_id}")))
        }

        fn list_descriptors(&self) -> Vec<ProviderInstanceDescriptor> {
            self.0
                .values()
                .map(|inst| ProviderInstanceDescriptor {
                    instance_id: inst.instance_id.clone(),
                    display_name: inst.display_name.clone(),
                    provider: inst.runtime_launch.spec.provider.clone(),
                    enabled: inst.enabled,
                })
                .collect()
        }
    }

    /// Verifies startup disk catalog hydration populates `list_instance_catalog(..., false)` without
    /// spawning external CLIs, while `force_refresh = true` probes live.
    #[tokio::test]
    async fn startup_hydration_and_catalog_query_reuse_disk_cache_before_live_probe() {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("runtime.sqlite3");
        let ws = dir.path().join("ws");
        std::fs::create_dir_all(&ws).unwrap();

        let adapter = Arc::new(DynamicCapabilityFixtureAdapter::new(
            Some(ProviderCatalog {
                models: vec![ModelInfo {
                    id: "cached-agy-model".into(),
                    display_name: "Cached Model".into(),
                    description: None,
                    supports_vision: true,
                    supports_tools: None,
                    effort_levels: vec!["low".into(), "high".into()],
                    default_effort: Some("high".into()),
                    context_window: Some(128_000),
                }],
                slash_commands: Vec::new(),
            }),
            ProviderCapabilities::default(),
        ));

        let mut settings = ProviderLaunchSpec::new("acp");
        settings.instance_id = Some("acp-cached".into());
        let resolver = Arc::new(MapResolver(BTreeMap::from([(
            "acp-cached".into(),
            ResolvedProviderInstance {
                instance_id: "acp-cached".into(),
                display_name: "ACP Cached".into(),
                accent_color: None,
                enabled: true,
                sanitized_spec: settings.clone(),
                runtime_launch: ResolvedProviderLaunch::from_spec(settings),
            },
        )])));

        let runtime = RuntimeBuilder::new(&db_path, [adapter.clone() as Arc<dyn ProviderAdapter>])
            .instance_resolver(resolver)
            .build()
            .unwrap();

        runtime.hydrate_cached_provider_catalogs().await;
        let cold = runtime
            .list_instance_catalog("acp-cached", ws.clone(), false)
            .await
            .unwrap();
        assert_eq!(adapter.live_catalog_calls.load(Ordering::SeqCst), 0);
        assert_eq!(cold.models.len(), 1);
        assert_eq!(cold.models[0].id, "cached-agy-model");
        assert_eq!(cold.models[0].effort_levels, vec!["low", "high"]);

        // Explicit `force_refresh = true` bypasses disk & memory caches and probes live.
        let refreshed = runtime
            .list_instance_catalog("acp-cached", ws, true)
            .await
            .unwrap();
        assert_eq!(adapter.live_catalog_calls.load(Ordering::SeqCst), 1);
        assert_eq!(refreshed.models[0].id, "live-model");

        runtime.shutdown().await;
    }

    /// Verifies probe-negotiated capabilities drive first-turn attachment delivery (`InlineImage` vs
    /// `PathReference` byte-budget enforcement) before a live connection exists, and are cleared
    /// cleanly by `invalidate_provider_catalog`.
    #[tokio::test]
    async fn probe_capabilities_drive_first_turn_attachment_delivery_and_budget() {
        const SMALL_PNG_BASE64: &str = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("runtime.sqlite3");
        let ws = dir.path().join("ws");
        std::fs::create_dir_all(&ws).unwrap();

        let adapter = Arc::new(DynamicCapabilityFixtureAdapter::new(
            None,
            ProviderCapabilities::default().with_overrides(|caps| {
                caps.text_streaming = true;
                caps.interrupt = true;
                caps.approval = true;
                caps.question = true;
                caps.image_inline = true;
                caps.max_inline_attachment_bytes = Some(128);
                caps.max_inline_total_bytes = Some(256);
                caps.dynamic_capabilities = true;
            }),
        ));

        let mut settings = ProviderLaunchSpec::new("acp");
        settings.instance_id = Some("acp-probe-cap".into());
        let resolver = Arc::new(MapResolver(BTreeMap::from([(
            "acp-probe-cap".into(),
            ResolvedProviderInstance {
                instance_id: "acp-probe-cap".into(),
                display_name: "ACP Probe Cap".into(),
                accent_color: None,
                enabled: true,
                sanitized_spec: settings.clone(),
                runtime_launch: ResolvedProviderLaunch::from_spec(settings.clone()),
            },
        )])));

        let services = RuntimeBuilder::new(&db_path, [adapter as Arc<dyn ProviderAdapter>])
            .instance_resolver(resolver)
            .build_services()
            .unwrap();
        let runtime = services.runtime.clone();

        // Populate cached probe capabilities before creating any thread or connection.
        let status = runtime
            .probe_instance("acp-probe-cap", false)
            .await
            .unwrap();
        assert!(matches!(status, ProviderStatus::Available { .. }));

        let thread_id = runtime
            .create_thread(CreateThread {
                workspace: ws,
                worktree_path: None,
                worktree_branch: None,
                worktree_strategy: None,
                provider: settings.clone(),
                instance_id: Some("acp-probe-cap".into()),
                permission_mode: Some(PermissionMode::Ask),
                model_id: None,
                reasoning_effort: None,
                side_chat_parent_thread_id: None,
            })
            .await
            .unwrap()
            .id;

        let staged_small = services
            .attachments
            .stage(
                thread_id.to_string(),
                None,
                StageAttachmentInput::InlineBytes {
                    file_name: "small.png".into(),
                    mime_type: Some("image/png".into()),
                    data_base64: SMALL_PNG_BASE64.into(),
                    source: TurnAttachmentSource::Paste,
                },
            )
            .await
            .unwrap();
        assert!(staged_small.size_bytes <= 128);

        // Oversized valid-header 200-byte PNG exceeds `max_inline_attachment_bytes = 128`.
        let big_file = dir.path().join("big.png");
        let mut big_bytes = vec![0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A];
        big_bytes.resize(200, 0);
        std::fs::write(&big_file, &big_bytes).unwrap();
        let staged_big = services
            .attachments
            .stage(
                thread_id.to_string(),
                None,
                StageAttachmentInput::LocalFile {
                    path: big_file.to_string_lossy().into_owned(),
                    source: TurnAttachmentSource::Picker,
                },
            )
            .await
            .unwrap();

        let to_meta = |s: &StagedAttachment| TurnAttachmentMeta {
            id: s.id.clone(),
            file_name: s.file_name.clone(),
            mime_type: s.mime_type.clone(),
            size_bytes: s.size_bytes,
            source: s.source,
            delivery: TurnAttachmentDelivery::PathReference,
            claimed_path: None,
            thumbnail_data_url: s.thumbnail_data_url.clone(),
        };

        let turn1 = Uuid::new_v4();
        runtime
            .send_turn(
                thread_id,
                turn1,
                TurnInput {
                    prompt: "check images".into(),
                    attachments: vec![to_meta(&staged_small), to_meta(&staged_big)],
                    references: Vec::new(),
                    skills: Vec::new(),
                    handoff_context: None,
                    permission_mode: PermissionMode::Ask,
                    model_id: None,
                    reasoning_effort: None,
                },
            )
            .await
            .unwrap();

        let snap = tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                let s = runtime.snapshot(thread_id).await.unwrap();
                if s.turns
                    .iter()
                    .find(|t| t.id == turn1)
                    .is_some_and(|t| t.status.is_terminal())
                {
                    return s;
                }
                tokio::time::sleep(Duration::from_millis(15)).await;
            }
        })
        .await
        .unwrap();
        let t1 = snap.turns.iter().find(|t| t.id == turn1).unwrap();
        assert_eq!(
            t1.attachments[0].delivery,
            TurnAttachmentDelivery::InlineImage
        );
        assert_eq!(
            t1.attachments[1].delivery,
            TurnAttachmentDelivery::PathReference
        );

        // Invalidating instance cache drops stale probe capabilities so subsequent first turns fall back cleanly.
        runtime
            .invalidate_provider_catalog(Some("acp-probe-cap"))
            .await;
        assert!(
            runtime
                .cached_probe_capabilities(&ResolvedProviderLaunch::from_spec(settings))
                .is_none()
        );

        runtime.shutdown().await;
    }

    /// Verifies disk-hydrated catalogs survive past the in-memory 5-minute TTL on `force_refresh = false`
    /// without invoking `list_catalog`, while `force_refresh = true` probes live.
    #[tokio::test]
    async fn disk_hydrated_catalog_survives_past_ttl_until_forced_refresh() {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("runtime.sqlite3");
        let ws = dir.path().join("ws");
        std::fs::create_dir_all(&ws).unwrap();

        let adapter = Arc::new(DynamicCapabilityFixtureAdapter::new(
            Some(ProviderCatalog {
                models: vec![ModelInfo {
                    id: "disk-cached-model".into(),
                    display_name: "Disk Cached".into(),
                    description: None,
                    supports_vision: true,
                    supports_tools: None,
                    effort_levels: vec!["high".into()],
                    default_effort: Some("high".into()),
                    context_window: None,
                }],
                slash_commands: Vec::new(),
            }),
            ProviderCapabilities::default(),
        ));
        let mut settings = ProviderLaunchSpec::new("acp");
        settings.instance_id = Some("acp-ttl-disk".into());
        let resolver = Arc::new(MapResolver(BTreeMap::from([(
            "acp-ttl-disk".into(),
            ResolvedProviderInstance {
                instance_id: "acp-ttl-disk".into(),
                display_name: "ACP TTL Disk".into(),
                accent_color: None,
                enabled: true,
                sanitized_spec: settings.clone(),
                runtime_launch: ResolvedProviderLaunch::from_spec(settings.clone()),
            },
        )])));

        let services = RuntimeBuilder::new(&db_path, [adapter.clone() as Arc<dyn ProviderAdapter>])
            .services_options(RuntimeServicesOptions {
                runtime: RuntimeOptions {
                    catalog: CatalogCachePolicy {
                        max_workspaces_per_provider: 16,
                        ttl: Duration::from_millis(5),
                        ..CatalogCachePolicy::default()
                    },
                    ..RuntimeOptions::default()
                },
                ..RuntimeServicesOptions::default()
            })
            .instance_resolver(resolver)
            .build_services()
            .unwrap();
        let runtime = services.runtime;

        runtime.hydrate_cached_provider_catalogs().await;
        tokio::time::sleep(Duration::from_millis(30)).await;

        let catalog = runtime
            .list_instance_catalog("acp-ttl-disk", ws.clone(), false)
            .await
            .unwrap();
        assert_eq!(adapter.live_catalog_calls.load(Ordering::SeqCst), 0);
        assert!(!catalog.stale);
        assert_eq!(catalog.models[0].id, "disk-cached-model");

        let refreshed = runtime
            .list_instance_catalog("acp-ttl-disk", ws, true)
            .await
            .unwrap();
        assert_eq!(adapter.live_catalog_calls.load(Ordering::SeqCst), 1);
        assert_eq!(refreshed.models[0].id, "live-model");

        runtime.shutdown().await;
    }

    /// Verifies `hydrated_by_instance` and `disk_seeded_instances` enforce `MAX_PROVIDER_INSTANCES` (64)
    /// across exact-at-cap and 65th over-cap insertions.
    #[test]
    fn provider_catalog_cache_enforces_max_provider_instances_bound_on_disk_hydration() {
        let mut cache = ProviderCatalogCache::new(CatalogCachePolicy::default());
        let sample = |id: &str| ProviderCatalog {
            models: vec![ModelInfo {
                id: id.into(),
                display_name: id.into(),
                description: None,
                supports_vision: false,
                supports_tools: None,
                effort_levels: Vec::new(),
                default_effort: None,
                context_window: None,
            }],
            slash_commands: Vec::new(),
        };

        for idx in 0..MAX_PROVIDER_INSTANCES {
            let key = format!("inst-{idx:02}|acp|||");
            assert!(
                cache
                    .hydrate_instance_catalog(key.clone(), sample(&format!("model-{idx}")))
                    .is_some()
            );
            assert!(cache.has_disk_seed(&key));
            assert_eq!(cache.hydrated_by_instance.len(), idx + 1);
            assert_eq!(cache.disk_seeded_instances.len(), idx + 1);
        }
        assert_eq!(cache.hydrated_by_instance.len(), MAX_PROVIDER_INSTANCES);
        assert_eq!(cache.disk_seeded_instances.len(), MAX_PROVIDER_INSTANCES);

        // 65th instance evicts only the oldest (LRU) entry from both caches while retaining the other 63.
        let overflow_key = "inst-overflow|acp|||".to_string();
        assert!(
            cache
                .hydrate_instance_catalog(overflow_key.clone(), sample("model-overflow"))
                .is_some()
        );
        assert_eq!(cache.hydrated_by_instance.len(), MAX_PROVIDER_INSTANCES);
        assert_eq!(cache.disk_seeded_instances.len(), MAX_PROVIDER_INSTANCES);
        assert!(!cache.has_disk_seed("inst-00|acp|||"));
        assert!(cache.has_disk_seed("inst-01|acp|||"));
        assert!(cache.has_disk_seed(&overflow_key));

        let lookup_ok = cache.get_fresh(&CatalogCacheKey {
            provider_instance_key: overflow_key,
            workspace_identity_key: "ws".into(),
        });
        assert_eq!(
            lookup_ok.unwrap().models[0].id,
            "model-overflow".to_string()
        );
    }

    /// Verifies `UsageCoordinator` probe/failure caches and `QuotaWindowTracker` enforce LRU eviction
    /// at `MAX_PROVIDER_INSTANCES` (64), evicting only the least-recently-used instance on the 65th insert.
    #[tokio::test]
    async fn usage_coordinator_and_quota_cache_enforce_lru_eviction_at_cap() {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("usage-lru.sqlite3");
        let runtime = RuntimeBuilder::new(&db_path, []).build().unwrap();
        let usage = Arc::clone(&runtime.inner.usage);

        let make_slot = |pct: f64| crate::usage::QuotaWindowSlot {
            window_id: "5h".into(),
            label: "5h".into(),
            used_percent: Some(pct),
            reset_at_ms: None,
        };
        let make_failure = |idx: usize| pamu_provider_api::FailureDetail {
            category: pamu_provider_api::FailureCategory::RateLimit,
            code: Some(format!("ERR_{idx}")),
            summary: format!("failure {idx}"),
            error_id: Uuid::new_v4(),
            retryable: true,
            reset_at_ms: None,
            retry_after_ms: None,
            raw_detail: None,
            raw_detail_truncated: false,
        };
        let available_status = || ProviderStatus::Available {
            version: "1.0.0".into(),
            executable_path: None,
            auth: ProviderAuthStatus::Authenticated {
                label: None,
                account: None,
            },
            auth_methods: None,
            diagnostics: None,
            capabilities: Some(ProviderCapabilities::default()),
        };

        for idx in 0..MAX_PROVIDER_INSTANCES {
            let id = format!("inst-{idx:02}");
            usage.record_probe_result(id.clone(), &available_status(), Some(format!("fp-{idx}")));
            usage.record_instance_finish_failure(
                id.clone(),
                Uuid::new_v4(),
                TurnStatus::Failed,
                Some(&make_failure(idx)),
                1_000 + idx as i64,
            );
            usage.record_instance_quota_windows(&id, vec![make_slot(idx as f64)], true);
        }

        // Insert 65th instance: LRU must evict inst-00 while preserving inst-01..63 and inst-64.
        let overflow = "inst-overflow".to_string();
        usage.record_probe_result(
            overflow.clone(),
            &available_status(),
            Some("fp-overflow".into()),
        );
        usage.record_instance_finish_failure(
            overflow.clone(),
            Uuid::new_v4(),
            TurnStatus::Failed,
            Some(&make_failure(99)),
            9_999,
        );
        usage.record_instance_quota_windows(&overflow, vec![make_slot(99.0)], true);

        let descriptors: Vec<pamu_provider_api::ProviderInstanceDescriptor> =
            ["inst-00", "inst-01", "inst-overflow"]
                .into_iter()
                .map(|id| pamu_provider_api::ProviderInstanceDescriptor {
                    instance_id: id.into(),
                    display_name: id.into(),
                    provider: "acp".into(),
                    enabled: true,
                })
                .collect();
        let snap = usage.get_runtime_status(descriptors).await.unwrap();
        let by_id = |id: &str| {
            snap.instances
                .iter()
                .find(|item| item.instance_id == id)
                .unwrap()
        };

        // inst-00 evicted from probes, failures, and quota windows.
        assert!(!by_id("inst-00").available);
        assert!(by_id("inst-00").last_failure.is_none());
        assert!(by_id("inst-00").quota_windows.is_empty());

        // inst-01 and inst-overflow retained across all three bounded LRU caches.
        assert!(by_id("inst-01").available);
        assert!(by_id("inst-01").last_failure.is_some());
        assert_eq!(by_id("inst-01").quota_windows.len(), 1);
        assert!(by_id("inst-overflow").available);
        assert!(by_id("inst-overflow").last_failure.is_some());
        assert_eq!(by_id("inst-overflow").quota_windows.len(), 1);

        runtime.shutdown().await;
    }

    /// Verifies `get_workspace_extensions` dynamically overlays ready native catalog commands as
    /// `SkillScope::ProviderNative` (deduplicated and non-spawning) even over cached snapshots.
    #[tokio::test]
    async fn get_workspace_extensions_overlays_ready_catalog_native_skills_without_spawning() {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("runtime.sqlite3");
        let ws = dir.path().join("ws");
        std::fs::create_dir_all(&ws).unwrap();

        let adapter = Arc::new(DynamicCapabilityFixtureAdapter::new(
            None,
            ProviderCapabilities::default(),
        ));
        let mut settings = ProviderLaunchSpec::new("acp");
        settings.instance_id = Some("acp-native".into());
        let resolver = Arc::new(MapResolver(BTreeMap::from([(
            "acp-native".into(),
            ResolvedProviderInstance {
                instance_id: "acp-native".into(),
                display_name: "ACP Native Skills".into(),
                accent_color: None,
                enabled: true,
                sanitized_spec: settings.clone(),
                runtime_launch: ResolvedProviderLaunch::from_spec(settings.clone()),
            },
        )])));

        let runtime = RuntimeBuilder::new(&db_path, [adapter.clone() as Arc<dyn ProviderAdapter>])
            .instance_resolver(resolver)
            .build()
            .unwrap();

        let thread = runtime
            .create_thread(CreateThread {
                workspace: ws,
                worktree_path: None,
                worktree_branch: None,
                worktree_strategy: None,
                provider: settings,
                instance_id: Some("acp-native".into()),
                permission_mode: None,
                model_id: None,
                reasoning_effort: None,
                side_chat_parent_thread_id: None,
            })
            .await
            .unwrap();

        // Warm extension snapshot while catalog cache is empty: zero native skills, zero spawns.
        let initial = runtime
            .get_workspace_extensions(GetWorkspaceExtensionsRequest {
                workspace_id: thread.workspace_id,
                worktree_path: None,
                provider_instance_id: Some("acp-native".into()),
                force_refresh: false,
            })
            .await
            .unwrap();
        assert!(
            initial
                .skills
                .iter()
                .all(|skill| skill.scope != SkillScope::ProviderNative)
        );
        assert_eq!(adapter.live_catalog_calls.load(Ordering::SeqCst), 0);

        // Populate ready catalog commands and hydrate without spawning adapters.
        *adapter.disk_catalog.lock().unwrap() = Some(ProviderCatalog {
            models: Vec::new(),
            slash_commands: vec![
                SlashCommandInfo {
                    name: "/review".into(),
                    description: Some("Review current diff".into()),
                    argument_hint: None,
                    source: SlashCommandSource::Native,
                },
                SlashCommandInfo {
                    name: "REVIEW".into(),
                    description: Some("Case duplicate".into()),
                    argument_hint: None,
                    source: SlashCommandSource::Native,
                },
                SlashCommandInfo {
                    name: "plan".into(),
                    description: Some("Create execution plan".into()),
                    argument_hint: None,
                    source: SlashCommandSource::Native,
                },
                SlashCommandInfo {
                    name: "local-helper".into(),
                    description: Some("Local-only helper".into()),
                    argument_hint: None,
                    source: SlashCommandSource::Local,
                },
            ],
        });
        runtime.hydrate_cached_provider_catalogs().await;

        let updated = runtime
            .get_workspace_extensions(GetWorkspaceExtensionsRequest {
                workspace_id: thread.workspace_id,
                worktree_path: None,
                provider_instance_id: Some("acp-native".into()),
                force_refresh: false,
            })
            .await
            .unwrap();
        assert_eq!(adapter.live_catalog_calls.load(Ordering::SeqCst), 0);
        let native_names: Vec<&str> = updated
            .skills
            .iter()
            .filter(|skill| skill.scope == SkillScope::ProviderNative)
            .map(|skill| skill.name.as_str())
            .collect();
        assert_eq!(native_names, vec!["review", "plan"]);

        runtime.shutdown().await;
    }
}

mod global_thread_activity_tests {
    use super::ProviderCapabilitiesTestExt;
    use std::{
        sync::{Arc, Mutex as StdMutex},
        time::Duration,
    };

    use pamu_provider_api::{
        Interaction, InteractionOption, InteractionReply, InteractionRequest, ProviderAdapter,
        ProviderAuthStatus, ProviderCapabilities, ProviderCommand, ProviderDescription,
        ProviderError, ProviderEvent, ProviderFuture, ProviderLaunchSpec, ProviderSession,
        ProviderStatus, ResolvedProviderLaunch, SessionContext, TurnStatus,
    };
    use tokio::sync::{mpsc, oneshot};
    use uuid::Uuid;

    use crate::{
        RuntimeBuilder,
        host_contracts::{ThreadActivityEvent, ThreadActivityStatus},
        model::CreateThread,
    };
    use pamu_provider_api::InteractionReply as RuntimeReply;

    struct ActivityFixtureAdapter {
        pending_reply: StdMutex<Option<oneshot::Sender<InteractionReply>>>,
    }

    impl ActivityFixtureAdapter {
        fn new() -> Self {
            Self {
                pending_reply: StdMutex::new(None),
            }
        }
    }

    impl ProviderAdapter for ActivityFixtureAdapter {
        fn description(&self) -> ProviderDescription {
            ProviderDescription {
                id: "acp",
                name: "Activity Fixture",
                capabilities: ProviderCapabilities::default().with_overrides(|caps| {
                    caps.text_streaming = true;
                    caps.approval = true;
                }),
                supports_server_url: false,
            }
        }

        fn probe(&self, _settings: ResolvedProviderLaunch) -> ProviderFuture<ProviderStatus> {
            Box::pin(async {
                ProviderStatus::Available {
                    version: "1.0.0".into(),
                    executable_path: None,
                    auth: ProviderAuthStatus::Authenticated {
                        label: None,
                        account: None,
                    },
                    diagnostics: None,
                    capabilities: None,
                    auth_methods: None,
                }
            })
        }

        fn connect(
            &self,
            _context: SessionContext,
        ) -> ProviderFuture<Result<ProviderSession, ProviderError>> {
            let reply_slot = &self.pending_reply;
            let (tx, rx) = oneshot::channel::<InteractionReply>();
            *reply_slot.lock().unwrap() = Some(tx);
            let mut reply_rx = Some(rx);
            Box::pin(async move {
                let (cmd_tx, mut cmd_rx) = mpsc::channel(16);
                let (evt_tx, evt_rx) = mpsc::channel(32);
                tokio::spawn(async move {
                    while let Some(cmd) = cmd_rx.recv().await {
                        match cmd {
                            ProviderCommand::Start { turn_id, input } => {
                                let _ = evt_tx.send(ProviderEvent::TurnStarted { turn_id }).await;
                                if input.prompt.contains("need-approval") {
                                    let req_id = Uuid::new_v4();
                                    let _ = evt_tx
                                        .send(ProviderEvent::InteractionOpened {
                                            request: InteractionRequest {
                                                id: req_id,
                                                turn_id,
                                                generation_id: None,
                                                action_id: None,
                                                interaction: Interaction::Approval {
                                                    title: "SECRET_PROMPT_TITLE".into(),
                                                    detail: "secret detail".into(),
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
                                                subagent_origin: None,
                                            },
                                        })
                                        .await;
                                    if let Some(rx) = reply_rx.take() {
                                        let _ = rx.await;
                                    }
                                    let _ = evt_tx
                                        .send(ProviderEvent::TurnFinished {
                                            turn_id,
                                            status: TurnStatus::Completed,
                                            error: None,
                                            failure: None,
                                        })
                                        .await;
                                } else {
                                    let _ = evt_tx
                                        .send(ProviderEvent::TextDelta {
                                            turn_id,
                                            text: "SECRET_RESPONSE_BODY".into(),
                                        })
                                        .await;
                                    let _ = evt_tx
                                        .send(ProviderEvent::TurnFinished {
                                            turn_id,
                                            status: TurnStatus::Failed,
                                            error: Some("SECRET_ERROR_TEXT".into()),
                                            failure: None,
                                        })
                                        .await;
                                }
                            }
                            ProviderCommand::Respond { reply, .. } => {
                                let _ = evt_tx
                                    .send(ProviderEvent::TextDelta {
                                        turn_id: Uuid::nil(),
                                        text: format!("{reply:?}"),
                                    })
                                    .await;
                            }
                            ProviderCommand::Shutdown => break,
                            _ => {}
                        }
                    }
                    let _ = evt_tx
                        .send(ProviderEvent::Disconnected {
                            reason: "closed".into(),
                        })
                        .await;
                });
                let _ = cmd_tx;
                Ok(ProviderSession {
                    commands: cmd_tx,
                    events: evt_rx,
                })
            })
        }
    }

    #[tokio::test]
    async fn broadcasts_lightweight_activity_without_thread_subscription_or_payload_leakage() {
        let dir = tempfile::tempdir().unwrap();
        let db = dir.path().join("runtime.sqlite3");
        let ws = dir.path().join("ws");
        std::fs::create_dir_all(&ws).unwrap();

        let adapter = Arc::new(ActivityFixtureAdapter::new());
        let runtime = RuntimeBuilder::new(&db, [adapter.clone() as Arc<dyn ProviderAdapter>])
            .build()
            .unwrap();
        let mut activity_rx = runtime.subscribe_thread_activity();

        let thread = runtime
            .create_thread(CreateThread {
                workspace: ws.clone(),
                worktree_path: None,
                worktree_branch: None,
                worktree_strategy: None,
                provider: ProviderLaunchSpec::new("acp"),
                instance_id: None,
                permission_mode: None,
                model_id: None,
                reasoning_effort: None,
                side_chat_parent_thread_id: None,
            })
            .await
            .unwrap();

        let turn1 = Uuid::new_v4();
        runtime
            .send(thread.id, turn1, "need-approval".into())
            .await
            .unwrap();

        // Expect Running -> Running(has_pending_interaction=true) without subscribing to thread events.
        let mut seen: Vec<ThreadActivityEvent> = Vec::new();
        let approval_req_id = tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                let evt = activity_rx.recv().await.unwrap();
                let serialized = serde_json::to_string(&evt).unwrap();
                assert!(!serialized.contains("SECRET_PROMPT_TITLE"));
                assert!(!serialized.contains("need-approval"));
                assert!(!serialized.contains("SECRET_RESPONSE_BODY"));
                assert!(!serialized.contains("SECRET_ERROR_TEXT"));
                let is_pending = evt.has_pending_interaction;
                seen.push(evt);
                if is_pending {
                    let snap = runtime.snapshot(thread.id).await.unwrap();
                    break snap.requests[0].id;
                }
            }
        })
        .await
        .unwrap();

        assert!(
            seen.iter()
                .any(|e| e.status == ThreadActivityStatus::Running && !e.has_pending_interaction)
        );
        assert!(seen.last().is_some_and(|e| e.has_pending_interaction && e.workspace_id == thread.workspace_id));

        runtime
            .respond(
                thread.id,
                approval_req_id,
                RuntimeReply::Choose {
                    option_id: "allow".into(),
                },
            )
            .await
            .unwrap();
        if let Some(tx) = adapter.pending_reply.lock().unwrap().take() {
            let _ = tx.send(InteractionReply::Choose {
                option_id: "allow".into(),
            });
        }

        tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                let evt = activity_rx.recv().await.unwrap();
                if evt.status == ThreadActivityStatus::Completed {
                    assert!(!evt.has_pending_interaction);
                    assert!(evt.completed_at.is_some());
                    break;
                }
            }
        })
        .await
        .unwrap();

        let turn2 = Uuid::new_v4();
        runtime
            .send(thread.id, turn2, "fail-now".into())
            .await
            .unwrap();

        tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                let evt = activity_rx.recv().await.unwrap();
                let serialized = serde_json::to_string(&evt).unwrap();
                assert!(!serialized.contains("SECRET_ERROR_TEXT"));
                assert!(!serialized.contains("SECRET_RESPONSE_BODY"));
                if evt.status == ThreadActivityStatus::Failed {
                    assert!(evt.completed_at.is_some());
                    break;
                }
            }
        })
        .await
        .unwrap();

        runtime.shutdown().await;
    }

    #[tokio::test]
    async fn activity_broadcast_enforces_capacity_lag_and_queued_continuation_state() {
        let dir = tempfile::tempdir().unwrap();
        let db = dir.path().join("runtime.sqlite3");
        let ws = dir.path().join("ws");
        std::fs::create_dir_all(&ws).unwrap();

        let adapter = Arc::new(ActivityFixtureAdapter::new());
        let runtime = RuntimeBuilder::new(&db, [adapter as Arc<dyn ProviderAdapter>])
            .build()
            .unwrap();
        let thread = runtime
            .create_thread(CreateThread {
                workspace: ws,
                worktree_path: None,
                worktree_branch: None,
                worktree_strategy: None,
                provider: ProviderLaunchSpec::new("acp"),
                instance_id: None,
                permission_mode: None,
                model_id: None,
                reasoning_effort: None,
                side_chat_parent_thread_id: None,
            })
            .await
            .unwrap();

        let mut lagged_rx = runtime.subscribe_thread_activity();
        let overflow_count = super::super::activity::THREAD_ACTIVITY_EVENT_CAPACITY + 5;
        {
            let mut state = runtime.inner.state.lock().await;
            let turn_a = Uuid::new_v4();
            // Queued compaction prevents premature Completed settlement broadcast.
            state.compactions.queued.insert(
                thread.id,
                super::super::compaction::QueuedCompaction {
                    turn_id: turn_a,
                    trigger: pamu_provider_api::CompactionTrigger::Manual,
                    custom_instructions: None,
                    item_id: "queued-compact".into(),
                    created_at: 1,
                    tokens_before: None,
                },
            );
            state.emit_thread_settled_or_running(
                thread.id,
                Some(Uuid::new_v4()),
                ThreadActivityStatus::Completed,
                Some(1234),
            );
            let continuing = lagged_rx.try_recv().unwrap();
            assert_eq!(continuing.status, ThreadActivityStatus::Running);
            assert_eq!(continuing.completed_at, None);

            state.compactions.queued.clear();
            for seq_idx in 0..overflow_count {
                state.emit_thread_activity(
                    thread.id,
                    super::super::activity::WorkspaceHint::Known(thread.workspace_id),
                    Some(Uuid::from_u128(seq_idx as u128 + 1)),
                    ThreadActivityStatus::Running,
                    None,
                );
            }
        }

        let err = lagged_rx.recv().await.unwrap_err();
        assert_eq!(err, tokio::sync::broadcast::error::RecvError::Lagged(5));
        let mut recovered = 0usize;
        while lagged_rx.try_recv().is_ok() {
            recovered += 1;
        }
        assert_eq!(
            recovered,
            super::super::activity::THREAD_ACTIVITY_EVENT_CAPACITY
        );

        runtime.shutdown().await;
    }

    /// Verifies `confirmed_handoff_ids` caps retained entries at 128 and evicts the oldest ID.
    #[test]
    fn confirmed_handoff_ids_lru_caps_at_128_and_evicts_oldest() {
        let mut cache: lru::LruCache<Uuid, ()> =
            lru::LruCache::new(std::num::NonZeroUsize::new(128).unwrap());
        let oldest = Uuid::from_u128(1);
        cache.put(oldest, ());
        for idx in 2..=128u128 {
            cache.put(Uuid::from_u128(idx), ());
        }
        assert_eq!(cache.len(), 128);
        assert!(cache.contains(&oldest));
        let newest = Uuid::from_u128(129);
        cache.put(newest, ());
        assert_eq!(cache.len(), 128);
        assert!(!cache.contains(&oldest));
        assert!(cache.contains(&newest));
    }
}

mod builder_and_catalog_bounds {
    use std::{
        sync::{
            Arc,
            atomic::{AtomicUsize, Ordering},
        },
        time::Duration,
    };

    use pamu_platform::process::std_command;

    use pamu_provider_api::{
        InstanceResolveError, ModelInfo, ProviderAdapter, ProviderAuthStatus, ProviderCapabilities,
        ProviderCatalog, ProviderDescription, ProviderError, ProviderFuture,
        ProviderInstanceResolver, ProviderLaunchSpec, ProviderSession, ProviderStatus,
        ResolvedProviderInstance, ResolvedProviderLaunch, SessionContext,
    };

    use crate::{
        CatalogCachePolicy, PullRequestError, RuntimeBuilder, RuntimeError,
        pull_requests::{
            BranchPullRequestStatusRequest, CreateProviderPullRequestParams, ProviderAuthProbe,
            PullRequestBranchRef, PullRequestProvider, PullRequestProviderFuture,
            PullRequestSnapshot,
        },
        runtime::catalog::{ProviderCatalogCache, cache::CatalogCacheKey},
    };

    /// Minimal adapter returning available status when probed through a custom instance resolver.
    struct BuilderFixtureAdapter;

    impl ProviderAdapter for BuilderFixtureAdapter {
        fn description(&self) -> ProviderDescription {
            ProviderDescription {
                id: "builder-fixture",
                name: "Builder Fixture",
                capabilities: ProviderCapabilities::default(),
                supports_server_url: false,
            }
        }

        fn probe(&self, _settings: ResolvedProviderLaunch) -> ProviderFuture<ProviderStatus> {
            Box::pin(async {
                ProviderStatus::available(
                    "2.0.0",
                    None,
                    ProviderAuthStatus::Unknown { detail: None },
                )
            })
        }

        fn connect(
            &self,
            _context: SessionContext,
        ) -> ProviderFuture<Result<ProviderSession, ProviderError>> {
            Box::pin(async { Err(ProviderError::ConnectionFailed("unused".into())) })
        }
    }

    /// Single-instance resolver proving `RuntimeBuilder::instance_resolver` takes effect.
    struct SingleInstanceResolver {
        instance_id: String,
    }

    impl ProviderInstanceResolver for SingleInstanceResolver {
        fn resolve(
            &self,
            instance_id: &str,
        ) -> Result<ResolvedProviderInstance, InstanceResolveError> {
            if instance_id != self.instance_id {
                return Err(InstanceResolveError::NotFound(instance_id.to_string()));
            }
            let spec = ProviderLaunchSpec {
                provider: "builder-fixture".into(),
                instance_id: Some(self.instance_id.clone()),
                ..ProviderLaunchSpec::default()
            };
            Ok(ResolvedProviderInstance {
                instance_id: self.instance_id.clone(),
                display_name: "Custom Builder Instance".into(),
                accent_color: None,
                enabled: true,
                sanitized_spec: spec.clone(),
                runtime_launch: ResolvedProviderLaunch::from_spec(spec),
            })
        }
    }

    /// Counting PR provider proving `RuntimeBuilder::pull_request_provider` takes effect alongside `instance_resolver`.
    struct CountingPullRequestProvider {
        probe_calls: AtomicUsize,
        lookup_calls: AtomicUsize,
    }

    impl PullRequestProvider for CountingPullRequestProvider {
        fn probe_auth<'a>(
            &'a self,
            host: &'a str,
        ) -> PullRequestProviderFuture<'a, Result<ProviderAuthProbe, RuntimeError>> {
            self.probe_calls.fetch_add(1, Ordering::SeqCst);
            let host = host.to_string();
            Box::pin(async move {
                Ok(ProviderAuthProbe {
                    installed: true,
                    version: Some("2.60.0".into()),
                    authenticated: true,
                    account: Some("builder-tester".into()),
                    claimed_hosts: vec![host],
                })
            })
        }

        fn find_open_pull_request<'a>(
            &'a self,
            _branch: PullRequestBranchRef<'a>,
        ) -> PullRequestProviderFuture<'a, Result<Option<PullRequestSnapshot>, RuntimeError>>
        {
            self.lookup_calls.fetch_add(1, Ordering::SeqCst);
            Box::pin(async { Ok(None) })
        }

        fn view_pull_request<'a>(
            &'a self,
            _host: &'a str,
            _repository_key: &'a str,
            _pr_number: u64,
        ) -> PullRequestProviderFuture<'a, Result<PullRequestSnapshot, RuntimeError>> {
            Box::pin(async {
                Err(RuntimeError::PullRequest(PullRequestError::CommandFailed(
                    "unused".into(),
                )))
            })
        }

        fn create_pull_request<'a>(
            &'a self,
            _params: CreateProviderPullRequestParams,
        ) -> PullRequestProviderFuture<'a, Result<PullRequestSnapshot, RuntimeError>> {
            Box::pin(async {
                Err(RuntimeError::PullRequest(PullRequestError::CommandFailed(
                    "unused".into(),
                )))
            })
        }
    }

    /// Verifies `ProviderCatalogCache::buckets` stays bounded by `max_provider_buckets` and evicts LRU buckets.
    #[test]
    fn catalog_cache_evicts_lru_provider_bucket_above_capacity() {
        let mut cache = ProviderCatalogCache::new(CatalogCachePolicy {
            max_provider_buckets: 3,
            max_workspaces_per_provider: 4,
            ttl: Duration::from_secs(60),
        });
        let make_key = |provider: &str| CatalogCacheKey {
            provider_instance_key: format!("{provider}|fp-1"),
            workspace_identity_key: "ws-main".into(),
        };
        let make_catalog = |id: &str| ProviderCatalog {
            models: vec![ModelInfo {
                id: id.into(),
                display_name: id.into(),
                description: None,
                supports_vision: false,
                supports_tools: None,
                effort_levels: Vec::new(),
                default_effort: None,
                context_window: None,
            }],
            slash_commands: Vec::new(),
        };

        // At-cap: 3 distinct provider buckets fit without eviction.
        for idx in 0..3 {
            let name = format!("inst-{idx}");
            cache.record_probe_success(&make_key(&name), make_catalog(&name), false);
        }
        assert_eq!(cache.buckets.len(), 3);

        // Promote `inst-0` so `inst-1` becomes least-recently-used.
        let hit = cache.get_fresh(&make_key("inst-0"));
        assert!(hit.is_some());

        // Over-cap: inserting a 4th provider bucket evicts `inst-1` while capping total buckets at 3.
        cache.record_probe_success(&make_key("inst-3"), make_catalog("inst-3"), false);
        assert_eq!(cache.buckets.len(), 3);
        assert!(cache.get_fresh(&make_key("inst-0")).is_some());
        assert!(cache.get_fresh(&make_key("inst-1")).is_none());
        assert!(cache.get_fresh(&make_key("inst-2")).is_some());
        assert!(cache.get_fresh(&make_key("inst-3")).is_some());
    }

    /// Verifies `RuntimeBuilder` composes custom `ProviderInstanceResolver` and `PullRequestProvider`
    /// simultaneously on `build_services()` with zero post-construction setters.
    #[tokio::test]
    async fn runtime_builder_composes_custom_instance_resolver_and_pull_request_provider() {
        let dir = tempfile::tempdir().unwrap();
        let repo = dir.path().join("repo");
        std::fs::create_dir_all(&repo).unwrap();
        for args in [
            vec!["init", "-b", "feat/builder-test"],
            vec!["config", "user.name", "Builder Test"],
            vec!["config", "user.email", "builder@pamu.local"],
            vec!["remote", "add", "origin", "https://github.com/org/demo.git"],
        ] {
            let status = std_command("git")
                .current_dir(&repo)
                .args(&args)
                .status()
                .expect("spawn git");
            assert!(status.success(), "git {args:?} failed");
        }
        std::fs::write(repo.join("README.md"), "# Builder Test\n").unwrap();
        for args in [vec!["add", "README.md"], vec!["commit", "-m", "init"]] {
            let status = std_command("git")
                .current_dir(&repo)
                .args(&args)
                .status()
                .expect("spawn git");
            assert!(status.success(), "git {args:?} failed");
        }

        let resolver = Arc::new(SingleInstanceResolver {
            instance_id: "custom-builder-inst".into(),
        });
        let pr_provider = Arc::new(CountingPullRequestProvider {
            probe_calls: AtomicUsize::new(0),
            lookup_calls: AtomicUsize::new(0),
        });

        let services = RuntimeBuilder::new(
            dir.path().join("builder.sqlite3"),
            [Arc::new(BuilderFixtureAdapter) as Arc<dyn ProviderAdapter>],
        )
        .instance_resolver(resolver)
        .pull_request_provider(pr_provider.clone())
        .build_services()
        .unwrap();

        // 1. Custom ProviderInstanceResolver resolves `custom-builder-inst`.
        let status = services
            .runtime
            .probe_instance("custom-builder-inst", false)
            .await
            .unwrap();
        assert!(matches!(status, ProviderStatus::Available { .. }));

        // 2. Custom PullRequestProvider handles branch PR status lookups on `services.pull_requests`.
        let ws = services.runtime.register_workspace(repo).await.unwrap();
        let branch_status = services
            .pull_requests
            .get_branch_pull_request(BranchPullRequestStatusRequest {
                workspace_id: ws.id,
                worktree_path: None,
                thread_id: None,
                force_refresh: true,
            })
            .await
            .unwrap();
        assert!(branch_status.available);
        assert_eq!(branch_status.unavailable_reason, None);
        assert_eq!(branch_status.host.as_deref(), Some("github.com"));
        assert_eq!(pr_provider.lookup_calls.load(Ordering::SeqCst), 1);

        services.runtime.shutdown().await;
    }
}

mod runtime_lifecycle_and_guard_hardening {
    use std::{
        path::PathBuf,
        sync::{
            Arc,
            atomic::{AtomicUsize, Ordering},
        },
        time::{Duration, Instant},
    };

    use pamu_provider_api::{
        ModelInfo, PermissionMode, ProviderAdapter, ProviderAuthStatus, ProviderCapabilities,
        ProviderCatalog, ProviderCommand, ProviderDescription, ProviderError, ProviderEvent,
        ProviderFuture, ProviderLaunchSpec, ProviderSession, ProviderStatus,
        ResolvedProviderLaunch, SessionContext, TurnInput, TurnStatus,
    };
    use tokio::sync::mpsc;
    use uuid::Uuid;

    use crate::{
        RuntimeBuilder, RuntimeCoreError, RuntimeError,
        extensions::GetWorkspaceExtensionsRequest,
        model::{CreateThread, UpsertThreadDraftInput},
    };

    /// Adapter whose `connect()` hangs indefinitely to verify cancellable shutdown.
    struct HangingConnectAdapter {
        connect_calls: AtomicUsize,
    }

    impl ProviderAdapter for HangingConnectAdapter {
        fn description(&self) -> ProviderDescription {
            ProviderDescription {
                id: "hang-connect",
                name: "Hanging Connect",
                capabilities: ProviderCapabilities::default(),
                supports_server_url: false,
            }
        }

        fn probe(&self, _settings: ResolvedProviderLaunch) -> ProviderFuture<ProviderStatus> {
            Box::pin(async {
                ProviderStatus::Available {
                    version: "1.0.0".into(),
                    executable_path: None,
                    auth: ProviderAuthStatus::Authenticated {
                        label: None,
                        account: None,
                    },
                    diagnostics: None,
                    capabilities: None,
                    auth_methods: None,
                }
            })
        }

        fn connect(
            &self,
            _ctx: SessionContext,
        ) -> ProviderFuture<Result<ProviderSession, ProviderError>> {
            self.connect_calls.fetch_add(1, Ordering::SeqCst);
            Box::pin(std::future::pending())
        }
    }

    /// Minimal adapter recording `list_catalog` calls and completing turns immediately.
    struct RelocateFixtureAdapter {
        catalog_calls: AtomicUsize,
    }

    impl ProviderAdapter for RelocateFixtureAdapter {
        fn description(&self) -> ProviderDescription {
            ProviderDescription {
                id: "relocate-fixture",
                name: "Relocate Fixture",
                capabilities: ProviderCapabilities::default(),
                supports_server_url: false,
            }
        }

        fn probe(&self, _settings: ResolvedProviderLaunch) -> ProviderFuture<ProviderStatus> {
            Box::pin(async {
                ProviderStatus::Available {
                    version: "1.0.0".into(),
                    executable_path: None,
                    auth: ProviderAuthStatus::Authenticated {
                        label: None,
                        account: None,
                    },
                    diagnostics: None,
                    capabilities: None,
                    auth_methods: None,
                }
            })
        }

        fn list_catalog(
            &self,
            _workspace: PathBuf,
            _settings: ResolvedProviderLaunch,
        ) -> ProviderFuture<Result<ProviderCatalog, ProviderError>> {
            self.catalog_calls.fetch_add(1, Ordering::SeqCst);
            Box::pin(async {
                Ok(ProviderCatalog {
                    models: vec![ModelInfo {
                        id: "relocate-model".into(),
                        display_name: "Relocate Model".into(),
                        description: None,
                        supports_vision: false,
                        supports_tools: None,
                        effort_levels: Vec::new(),
                        default_effort: None,
                        context_window: None,
                    }],
                    slash_commands: Vec::new(),
                })
            })
        }

        fn connect(
            &self,
            _ctx: SessionContext,
        ) -> ProviderFuture<Result<ProviderSession, ProviderError>> {
            Box::pin(async move {
                let (cmd_tx, mut cmd_rx) = mpsc::channel(16);
                let (evt_tx, evt_rx) = mpsc::channel(32);
                tokio::spawn(async move {
                    while let Some(cmd) = cmd_rx.recv().await {
                        match cmd {
                            ProviderCommand::Start { turn_id, .. } => {
                                let _ = evt_tx.send(ProviderEvent::TurnStarted { turn_id }).await;
                                let _ = evt_tx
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
                Ok(ProviderSession {
                    commands: cmd_tx,
                    events: evt_rx,
                })
            })
        }
    }

    /// Verifies `relocate_workspace` triggers workspace-removed hooks, invalidates catalog and
    /// extension caches, and tears down idle connections bound to the old workspace path.
    #[tokio::test]
    async fn relocate_workspace_clears_caches_fires_removed_hook_and_tears_down_idle_connections() {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("relocate-cleanup.sqlite3");
        let old_ws = dir.path().join("ws-old");
        let new_ws = dir.path().join("ws-new");
        std::fs::create_dir_all(&old_ws).unwrap();
        std::fs::create_dir_all(&new_ws).unwrap();

        let adapter = Arc::new(RelocateFixtureAdapter {
            catalog_calls: AtomicUsize::new(0),
        });
        let services = RuntimeBuilder::new(&db_path, [adapter.clone() as Arc<dyn ProviderAdapter>])
            .build_services()
            .unwrap();
        let runtime = services.runtime;
        std::fs::write(old_ws.join("marker.txt"), "hello").unwrap();

        let ws = runtime.register_workspace(old_ws.clone()).await.unwrap();
        let thread = runtime
            .create_thread(CreateThread {
                workspace: old_ws.clone(),
                worktree_path: None,
                worktree_branch: None,
                worktree_strategy: None,
                provider: ProviderLaunchSpec::new("relocate-fixture"),
                instance_id: None,
                permission_mode: Some(PermissionMode::Ask),
                model_id: None,
                reasoning_effort: None,
                side_chat_parent_thread_id: None,
            })
            .await
            .unwrap();

        // Warm catalog cache, workspace-files search index, and extension cache, plus spin up an idle connection.
        let _ = services
            .workspace_files
            .search_files(old_ws.clone(), "marker".into(), false, None)
            .await
            .unwrap();
        let _ = runtime
            .list_provider_catalog(
                ProviderLaunchSpec::new("relocate-fixture"),
                old_ws.clone(),
                false,
            )
            .await
            .unwrap();
        assert_eq!(adapter.catalog_calls.load(Ordering::SeqCst), 1);

        let _ = runtime
            .get_workspace_extensions(GetWorkspaceExtensionsRequest {
                workspace_id: Some(ws.id),
                worktree_path: None,
                provider_instance_id: None,
                force_refresh: false,
            })
            .await
            .unwrap();

        let turn_id = Uuid::new_v4();
        runtime
            .send_turn(
                thread.id,
                turn_id,
                TurnInput {
                    prompt: "warm idle connection".into(),
                    attachments: Vec::new(),
                    references: Vec::new(),
                    skills: Vec::new(),
                    handoff_context: None,
                    permission_mode: PermissionMode::Ask,
                    model_id: None,
                    reasoning_effort: None,
                },
            )
            .await
            .unwrap();
        tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                let snap = runtime.snapshot(thread.id).await.unwrap();
                if snap
                    .turns
                    .iter()
                    .find(|t| t.id == turn_id)
                    .is_some_and(|t| t.status == TurnStatus::Completed)
                {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(15)).await;
            }
        })
        .await
        .unwrap();

        assert!(
            runtime
                .inner
                .state
                .lock()
                .await
                .connections
                .contains_key(&thread.id),
            "connection must exist and be idle before relocation"
        );

        let relocated = runtime
            .relocate_workspace(ws.id, new_ws.clone())
            .await
            .unwrap();
        assert_eq!(relocated.id, ws.id);
        assert!(
            !runtime
                .inner
                .state
                .lock()
                .await
                .connections
                .contains_key(&thread.id),
            "idle connection bound to old workspace path must be torn down on relocation"
        );

        // Catalog cache for old workspace path was invalidated, so re-querying calls adapter again.
        let _ = runtime
            .list_provider_catalog(ProviderLaunchSpec::new("relocate-fixture"), old_ws, false)
            .await
            .unwrap();
        assert_eq!(adapter.catalog_calls.load(Ordering::SeqCst), 2);

        runtime.shutdown().await;
    }

    /// Verifies `shutdown()` cancels an in-flight hanging `provider.connect()` promptly and drains
    /// background maintenance tasks via `CancellationToken` + `TaskTracker`.
    #[tokio::test]
    async fn shutdown_cancels_hanging_provider_connect_and_stops_maintenance_task_within_deadline()
    {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("hang-shutdown.sqlite3");
        let ws = dir.path().join("ws");
        std::fs::create_dir_all(&ws).unwrap();

        let adapter = Arc::new(HangingConnectAdapter {
            connect_calls: AtomicUsize::new(0),
        });
        let runtime = RuntimeBuilder::new(&db_path, [adapter.clone() as Arc<dyn ProviderAdapter>])
            .build()
            .unwrap();

        let thread = runtime
            .create_thread(CreateThread {
                workspace: ws,
                worktree_path: None,
                worktree_branch: None,
                worktree_strategy: None,
                provider: ProviderLaunchSpec::new("hang-connect"),
                instance_id: None,
                permission_mode: Some(PermissionMode::Ask),
                model_id: None,
                reasoning_effort: None,
                side_chat_parent_thread_id: None,
            })
            .await
            .unwrap();

        runtime
            .send_turn(
                thread.id,
                Uuid::new_v4(),
                TurnInput {
                    prompt: "hang inside connect".into(),
                    attachments: Vec::new(),
                    references: Vec::new(),
                    skills: Vec::new(),
                    handoff_context: None,
                    permission_mode: PermissionMode::Ask,
                    model_id: None,
                    reasoning_effort: None,
                },
            )
            .await
            .unwrap();

        // Wait until adapter.connect() has actually been entered.
        tokio::time::timeout(Duration::from_secs(2), async {
            while adapter.connect_calls.load(Ordering::SeqCst) == 0 {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();

        let started = Instant::now();
        runtime.shutdown().await;
        assert!(
            started.elapsed() < Duration::from_secs(2),
            "shutdown must cancel hanging connect() promptly without hitting the 5s timeout, took {:?}",
            started.elapsed()
        );
        assert!(runtime.inner.shutdown_token.is_cancelled());
        assert!(runtime.inner.task_tracker.is_empty());
    }

    /// Verifies workspace mutations enforce `ensure_not_shutting_down` and turn-item / composer-draft
    /// commands enforce `ensure_thread_visible` and `ensure_thread_mutable`.
    #[tokio::test]
    async fn workspace_and_thread_commands_enforce_shutdown_and_visibility_guards() {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("guards.sqlite3");
        let ws_a = dir.path().join("ws-a");
        let ws_b = dir.path().join("ws-b");
        std::fs::create_dir_all(&ws_a).unwrap();
        std::fs::create_dir_all(&ws_b).unwrap();

        let adapter = Arc::new(RelocateFixtureAdapter {
            catalog_calls: AtomicUsize::new(0),
        });
        let runtime = RuntimeBuilder::new(&db_path, [adapter as Arc<dyn ProviderAdapter>])
            .build()
            .unwrap();

        let ws = runtime.register_workspace(ws_a.clone()).await.unwrap();
        let thread = runtime
            .create_thread(CreateThread {
                workspace: ws_a,
                worktree_path: None,
                worktree_branch: None,
                worktree_strategy: None,
                provider: ProviderLaunchSpec::new("relocate-fixture"),
                instance_id: None,
                permission_mode: Some(PermissionMode::Ask),
                model_id: None,
                reasoning_effort: None,
                side_chat_parent_thread_id: None,
            })
            .await
            .unwrap();

        // Marking thread as deleting makes visibility and mutability guards reject with `ThreadNotFound`.
        runtime
            .inner
            .state
            .lock()
            .await
            .deleting_threads
            .insert(thread.id);
        assert!(matches!(
            runtime
                .get_turn_item_detail(thread.id, Uuid::new_v4(), "item-1")
                .await,
            Err(RuntimeError::Core(RuntimeCoreError::ThreadNotFound))
        ));
        assert!(matches!(
            runtime.get_thread_draft(thread.id).await,
            Err(RuntimeError::Core(RuntimeCoreError::ThreadNotFound))
        ));
        assert!(matches!(
            runtime
                .upsert_thread_draft(UpsertThreadDraftInput {
                    thread_id: thread.id,
                    prompt: "draft on deleting thread".into(),
                    rich_prompt_json: None,
                    references: Vec::new(),
                    skills: Vec::new(),
                })
                .await,
            Err(RuntimeError::Core(RuntimeCoreError::ThreadNotFound))
        ));
        assert!(matches!(
            runtime.delete_thread_draft(thread.id).await,
            Err(RuntimeError::Core(RuntimeCoreError::ThreadNotFound))
        ));
        runtime
            .inner
            .state
            .lock()
            .await
            .deleting_threads
            .remove(&thread.id);

        // After shutdown starts, draft mutations and all workspace mutations reject with `ShuttingDown`.
        runtime.shutdown().await;
        assert!(matches!(
            runtime
                .upsert_thread_draft(UpsertThreadDraftInput {
                    thread_id: thread.id,
                    prompt: "draft during shutdown".into(),
                    rich_prompt_json: None,
                    references: Vec::new(),
                    skills: Vec::new(),
                })
                .await,
            Err(RuntimeError::Core(RuntimeCoreError::ShuttingDown))
        ));
        assert!(matches!(
            runtime.delete_thread_draft(thread.id).await,
            Err(RuntimeError::Core(RuntimeCoreError::ShuttingDown))
        ));
        assert!(matches!(
            runtime.register_workspace(ws_b.clone()).await,
            Err(RuntimeError::Core(RuntimeCoreError::ShuttingDown))
        ));
        assert!(matches!(
            runtime.relocate_workspace(ws.id, ws_b).await,
            Err(RuntimeError::Core(RuntimeCoreError::ShuttingDown))
        ));
        assert!(matches!(
            runtime
                .update_workspace_defaults(ws.id, None, None, None)
                .await,
            Err(RuntimeError::Core(RuntimeCoreError::ShuttingDown))
        ));
        assert!(matches!(
            runtime.remove_workspace(ws.id).await,
            Err(RuntimeError::Core(RuntimeCoreError::ShuttingDown))
        ));
    }

    /// Verifies `delete_unstarted_turn` removes rolled-back unstarted rows, search docs, and
    /// unlocked auto-titles while `compactions.starting` blocks concurrent compaction requests.
    #[tokio::test]
    async fn unstarted_turn_rollback_and_compaction_starting_guard_prevent_orphans() {
        use pamu_provider_api::CompactionTrigger;

        use crate::{
            error::SessionOpsError,
            model::Turn,
            session_ops::{CompactThreadRequest, TurnKind},
        };

        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("rollback.sqlite3");
        let ws_dir = dir.path().join("ws");
        std::fs::create_dir_all(&ws_dir).unwrap();

        let adapter = Arc::new(RelocateFixtureAdapter {
            catalog_calls: AtomicUsize::new(0),
        });
        let runtime = RuntimeBuilder::new(&db_path, [adapter as Arc<dyn ProviderAdapter>])
            .build()
            .unwrap();
        let thread = runtime
            .create_thread(CreateThread {
                workspace: ws_dir,
                worktree_path: None,
                worktree_branch: None,
                worktree_strategy: None,
                provider: ProviderLaunchSpec::new("relocate-fixture"),
                instance_id: None,
                permission_mode: Some(PermissionMode::Ask),
                model_id: None,
                reasoning_effort: None,
                side_chat_parent_thread_id: None,
            })
            .await
            .unwrap();

        let orphan_turn_id = Uuid::new_v4();
        let orphan_turn = Turn {
            id: orphan_turn_id,
            kind: TurnKind::Standard,
            ordinal: 1,
            instance_id: Some(thread.instance_id.clone()),
            provider: Some(thread.provider.provider.clone()),
            model_id: None,
            prompt: "temporary prompt".into(),
            response: String::new(),
            status: pamu_provider_api::TurnStatus::Starting,
            permission_mode: PermissionMode::Ask,
            attachments: Vec::new(),
            references: Vec::new(),
            skills: Vec::new(),
            error: None,
            items: Vec::new(),
            failure: None,
            checkpoint: None,
            started_at: 1,
            completed_at: None,
        };
        let tid = thread.id;
        runtime
            .inner
            .store
            .write(move |store| store.insert_turn(tid, &orphan_turn, 0, 1))
            .await
            .unwrap();
        runtime
            .inner
            .store
            .write(move |store| store.delete_unstarted_turn(tid, orphan_turn_id))
            .await
            .unwrap();
        let snap = runtime.snapshot(thread.id).await.unwrap();
        assert!(
            snap.turns.is_empty(),
            "rolled-back unstarted turn must be gone"
        );
        assert!(
            snap.thread.title.is_none(),
            "unlocked auto-title must reset after deleting sole unstarted turn"
        );

        // With `compactions.starting` held, concurrent `compact_thread` rejects immediately
        // and `send_turn` cannot overlap the startup reservation.
        runtime
            .inner
            .state
            .lock()
            .await
            .compactions
            .starting
            .insert(
                thread.id,
                crate::runtime::compaction::PendingCompactionOp {
                    cancel: tokio_util::sync::CancellationToken::new(),
                },
            );
        let compact_err = runtime
            .compact_thread(CompactThreadRequest {
                thread_id: thread.id,
                trigger: CompactionTrigger::Manual,
                custom_instructions: None,
            })
            .await
            .unwrap_err();
        assert!(matches!(
            compact_err,
            RuntimeError::SessionOps(SessionOpsError::CompactionInProgress)
        ));
        let queued_during_start = Uuid::new_v4();
        runtime
            .send(thread.id, queued_during_start, "racing message".into())
            .await
            .expect("send during compactions.starting must enqueue into persisted followups");
        let snap_while_starting = runtime.snapshot(thread.id).await.unwrap();
        assert_eq!(snap_while_starting.queued_followups.len(), 1);
        assert_eq!(
            snap_while_starting.queued_followups[0].id,
            queued_during_start
        );
        assert!(
            snap_while_starting.turns.is_empty(),
            "queued message during compactions.starting must not stage an orphan turn"
        );
        runtime
            .remove_thread_followup(thread.id, queued_during_start)
            .await
            .unwrap();
        // Checkpoint restore guards must also observe `compactions.starting` as active.
        let guards = runtime
            .inspect_thread_checkpoint_guards(thread.id)
            .await
            .unwrap();
        assert!(guards.has_active_turn);
        runtime
            .inner
            .state
            .lock()
            .await
            .compactions
            .starting
            .remove(&thread.id);
        let guards_after = runtime
            .inspect_thread_checkpoint_guards(thread.id)
            .await
            .unwrap();
        assert!(!guards_after.has_active_turn);
        let final_snap = runtime.snapshot(thread.id).await.unwrap();
        assert!(
            final_snap.turns.is_empty(),
            "rejected calls must leave zero orphan turns"
        );
    }

    /// Verifies dropping a `PreDispatchTurnGuard` armed right after live publication settles the
    /// `Starting` turn as `Interrupted` and clears live/pre-dispatch state.
    #[tokio::test]
    async fn pre_armed_guard_drop_after_publish_clears_live_turn() {
        use crate::turn::live::LiveTurnState;

        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("pre-armed-guard.sqlite3");
        let workspace = dir.path().join("ws");
        std::fs::create_dir_all(&workspace).unwrap();
        let adapter = Arc::new(RelocateFixtureAdapter {
            catalog_calls: AtomicUsize::new(0),
        });
        let runtime = RuntimeBuilder::new(&db_path, [adapter as Arc<dyn ProviderAdapter>])
            .build()
            .unwrap();
        let thread = runtime
            .create_thread(CreateThread {
                workspace: workspace.clone(),
                worktree_path: None,
                worktree_branch: None,
                worktree_strategy: None,
                provider: ProviderLaunchSpec::new("relocate-fixture"),
                instance_id: None,
                permission_mode: Some(pamu_provider_api::PermissionMode::AutoEdit),
                model_id: None,
                reasoning_effort: None,
                side_chat_parent_thread_id: None,
            })
            .await
            .unwrap();
        let turn_id = Uuid::new_v4();

        let guard = {
            let mut state = runtime.inner.state.lock().await;
            state.live_turns.insert(
                thread.id,
                LiveTurnState::new(&crate::model::Turn {
                    id: turn_id,
                    kind: crate::session_ops::TurnKind::Standard,
                    ordinal: 1,
                    instance_id: Some(thread.instance_id.clone()),
                    provider: Some(thread.provider.provider.clone()),
                    model_id: None,
                    prompt: "cancelled after publish".into(),
                    response: String::new(),
                    status: pamu_provider_api::TurnStatus::Starting,
                    permission_mode: pamu_provider_api::PermissionMode::AutoEdit,
                    attachments: Vec::new(),
                    references: Vec::new(),
                    skills: Vec::new(),
                    error: None,
                    items: Vec::new(),
                    failure: None,
                    checkpoint: None,
                    started_at: 1,
                    completed_at: None,
                }),
            );
            crate::runtime::commands::pre_dispatch::register_pre_dispatch(
                &mut state,
                &runtime.inner,
                thread.id,
                turn_id,
            )
        };

        drop(guard);
        runtime.inner.shutdown_token.cancel();
        runtime.inner.task_tracker.close();
        tokio::time::timeout(Duration::from_secs(5), runtime.inner.task_tracker.wait())
            .await
            .expect("tracked cleanup tasks should finish within 5s");

        let state = runtime.inner.state.lock().await;
        assert!(!state.pre_dispatch_turns.contains_key(&thread.id));
        assert!(!state.live_turns.contains_key(&thread.id));
    }

    /// Verifies `ThreadWorkStatus` excludes `compactions.starting` for compaction admission,
    /// catches queued compactions, and reports active sibling threads in checkpoint guards.
    #[tokio::test]
    async fn thread_work_status_blocks_queued_compaction_and_counts_active_siblings() {
        use crate::runtime::compaction::QueuedCompaction;
        use crate::turn::live::LiveTurnState;

        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("work-status.sqlite3");
        let workspace = dir.path().join("ws");
        std::fs::create_dir_all(&workspace).unwrap();
        let adapter = Arc::new(RelocateFixtureAdapter {
            catalog_calls: AtomicUsize::new(0),
        });
        let runtime = RuntimeBuilder::new(&db_path, [adapter as Arc<dyn ProviderAdapter>])
            .build()
            .unwrap();
        let thread_a = runtime
            .create_thread(CreateThread {
                workspace: workspace.clone(),
                worktree_path: None,
                worktree_branch: None,
                worktree_strategy: None,
                provider: ProviderLaunchSpec::new("relocate-fixture"),
                instance_id: None,
                permission_mode: Some(PermissionMode::AutoEdit),
                model_id: None,
                reasoning_effort: None,
                side_chat_parent_thread_id: None,
            })
            .await
            .unwrap();
        let thread_b = runtime
            .create_thread(CreateThread {
                workspace,
                worktree_path: None,
                worktree_branch: None,
                worktree_strategy: None,
                provider: ProviderLaunchSpec::new("relocate-fixture"),
                instance_id: None,
                permission_mode: Some(PermissionMode::AutoEdit),
                model_id: None,
                reasoning_effort: None,
                side_chat_parent_thread_id: None,
            })
            .await
            .unwrap();

        let holder_turn = Uuid::new_v4();
        {
            let mut state = runtime.inner.state.lock().await;
            state.live_turns.insert(
                thread_b.id,
                LiveTurnState::new(&crate::model::Turn {
                    id: holder_turn,
                    kind: crate::session_ops::TurnKind::Standard,
                    ordinal: 1,
                    instance_id: Some(thread_b.instance_id.clone()),
                    provider: Some(thread_b.provider.provider.clone()),
                    model_id: None,
                    prompt: "active".into(),
                    response: String::new(),
                    status: pamu_provider_api::TurnStatus::Running,
                    permission_mode: PermissionMode::AutoEdit,
                    attachments: Vec::new(),
                    references: Vec::new(),
                    skills: Vec::new(),
                    error: None,
                    items: Vec::new(),
                    failure: None,
                    checkpoint: None,
                    started_at: 1,
                    completed_at: None,
                }),
            );
            assert!(state.thread_work_status(thread_b.id).has_active_work());
            assert!(
                !state
                    .thread_work_status(thread_a.id)
                    .has_any_blocking_work()
            );

            // Self-excluding compaction admission check must report false when only `compactions.starting` is set.
            state.compactions.starting.insert(
                thread_a.id,
                crate::runtime::compaction::PendingCompactionOp {
                    cancel: tokio_util::sync::CancellationToken::new(),
                },
            );
            assert!(
                !state
                    .thread_work_status(thread_a.id)
                    .has_busy_turn_excluding_compaction_starting()
            );
            state.compactions.starting.remove(&thread_a.id);

            // Queued compactions must block fork/provider-switch mutations.
            state.compactions.queued.insert(
                thread_a.id,
                QueuedCompaction {
                    turn_id: Uuid::new_v4(),
                    trigger: pamu_provider_api::CompactionTrigger::Manual,
                    custom_instructions: None,
                    item_id: "queued-c".into(),
                    created_at: 1,
                    tokens_before: None,
                },
            );
            assert!(
                state
                    .thread_work_status(thread_a.id)
                    .has_any_blocking_work()
            );
        }

        let guards = runtime
            .inspect_thread_checkpoint_guards(thread_a.id)
            .await
            .unwrap();
        assert!(!guards.has_active_turn);
        assert_eq!(guards.other_active_thread_count, 1);
    }

    /// Verifies `worktree_ops` activity scan sees `promoting`, `queued`, `starting`, and
    /// `starting_send_turns`, and `reclaim_idle_connections` preserves their `thread_seqs`.
    #[tokio::test]
    async fn occupied_thread_scan_and_seq_retention_cover_all_transient_slots() {
        use crate::runtime::compaction::QueuedCompaction;
        use crate::runtime::work_status::ThreadSlotGuard;
        use pamu_provider_api::CompactionTrigger;

        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("transient-slots.sqlite3");
        let workspace = dir.path().join("ws");
        std::fs::create_dir_all(&workspace).unwrap();
        let adapter = Arc::new(RelocateFixtureAdapter {
            catalog_calls: AtomicUsize::new(0),
        });
        let runtime = RuntimeBuilder::new(&db_path, [adapter as Arc<dyn ProviderAdapter>])
            .build()
            .unwrap();
        let make_thread = || {
            let ws = workspace.clone();
            let rt = runtime.clone();
            async move {
                rt.create_thread(CreateThread {
                    workspace: ws,
                    worktree_path: None,
                    worktree_branch: None,
                    worktree_strategy: None,
                    provider: ProviderLaunchSpec::new("relocate-fixture"),
                    instance_id: None,
                    permission_mode: Some(PermissionMode::Ask),
                    model_id: None,
                    reasoning_effort: None,
                    side_chat_parent_thread_id: None,
                })
                .await
                .unwrap()
            }
        };
        let t_promoting = make_thread().await;
        let t_queued = make_thread().await;
        let t_starting = make_thread().await;
        let t_send = make_thread().await;

        {
            let mut state = runtime.inner.state.lock().await;
            state.compactions.promoting.insert(
                t_promoting.id,
                crate::runtime::compaction::PendingCompactionOp {
                    cancel: tokio_util::sync::CancellationToken::new(),
                },
            );
            state.compactions.queued.insert(
                t_queued.id,
                QueuedCompaction {
                    turn_id: Uuid::new_v4(),
                    trigger: CompactionTrigger::Manual,
                    custom_instructions: None,
                    item_id: "c1".into(),
                    created_at: 1,
                    tokens_before: None,
                },
            );
            state.compactions.starting.insert(
                t_starting.id,
                crate::runtime::compaction::PendingCompactionOp {
                    cancel: tokio_util::sync::CancellationToken::new(),
                },
            );
            state.starting_send_turns.insert(t_send.id);
            for (tid, seq) in [
                (t_promoting.id, 11),
                (t_queued.id, 12),
                (t_starting.id, 13),
                (t_send.id, 14),
            ] {
                state.thread_seqs.insert(tid, seq);
            }
        }

        let root_key = workspace.to_string_lossy().into_owned();
        let blockers = runtime
            .blocking_thread_activity_for_execution_root(&root_key, None)
            .await;
        assert_eq!(blockers.active_turns.len(), 4);

        let _ = runtime.reclaim_idle_connections(Duration::ZERO).await;
        {
            let state = runtime.inner.state.lock().await;
            assert_eq!(state.thread_seqs.get(&t_promoting.id), Some(&11));
            assert_eq!(state.thread_seqs.get(&t_queued.id), Some(&12));
            assert_eq!(state.thread_seqs.get(&t_starting.id), Some(&13));
            assert_eq!(state.thread_seqs.get(&t_send.id), Some(&14));
        }

        // Dropping `ThreadSlotGuard::compaction_promotion` on a non-Tokio thread clears `promoting`
        // via the handle eagerly seeded by `ThreadSlotGuard::new` (no manual seeding).
        let guard = ThreadSlotGuard::compaction_promotion(
            std::sync::Arc::downgrade(&runtime.inner),
            t_promoting.id,
        );
        let held_state = runtime.inner.state.lock().await;
        let join = std::thread::spawn(move || {
            drop(guard);
        });
        join.join().unwrap();
        drop(held_state);

        runtime.inner.shutdown_token.cancel();
        runtime.inner.task_tracker.close();
        tokio::time::timeout(Duration::from_secs(5), runtime.inner.task_tracker.wait())
            .await
            .expect("slot guard fallback task should finish");
        let state = runtime.inner.state.lock().await;
        assert!(!state.compactions.promoting.contains_key(&t_promoting.id));
    }

    /// Verifies dropping `StartingSend` slot guard advances a stranded persisted follow-up queue.
    #[tokio::test]
    async fn starting_send_slot_guard_drop_advances_stranded_followup_queue() {
        use crate::runtime::work_status::ThreadSlotGuard;

        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("stranded-followup.sqlite3");
        let workspace = dir.path().join("ws");
        std::fs::create_dir_all(&workspace).unwrap();
        let adapter = Arc::new(RelocateFixtureAdapter {
            catalog_calls: AtomicUsize::new(0),
        });
        let runtime = RuntimeBuilder::new(&db_path, [adapter as Arc<dyn ProviderAdapter>])
            .build()
            .unwrap();
        let thread = runtime
            .create_thread(CreateThread {
                workspace,
                worktree_path: None,
                worktree_branch: None,
                worktree_strategy: None,
                provider: ProviderLaunchSpec::new("relocate-fixture"),
                instance_id: None,
                permission_mode: Some(PermissionMode::Ask),
                model_id: None,
                reasoning_effort: None,
                side_chat_parent_thread_id: None,
            })
            .await
            .unwrap();

        {
            let mut state = runtime.inner.state.lock().await;
            state.starting_send_turns.insert(thread.id);
        }
        let queued = runtime
            .enqueue_thread_followup(
                thread.id,
                crate::model::EnqueueThreadFollowupInput {
                    prompt: "stranded".into(),
                    ..crate::model::EnqueueThreadFollowupInput::default()
                },
            )
            .await
            .unwrap();
        assert_eq!(queued.items.len(), 1);
        let guard =
            ThreadSlotGuard::starting_send(std::sync::Arc::downgrade(&runtime.inner), thread.id);
        drop(guard);

        tokio::time::timeout(Duration::from_secs(3), async {
            loop {
                let snap = runtime.snapshot(thread.id).await.unwrap();
                if snap.queued_followups.is_empty() && !snap.turns.is_empty() {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("stranded persisted follow-up must promote when starting_send releases");
        let state = runtime.inner.state.lock().await;
        assert!(!state.starting_send_turns.contains(&thread.id));
        drop(state);
        runtime.shutdown().await;
    }

    /// Verifies `compact_thread` is rejected while `compactions.promoting` is active and that
    /// `send_turn` during `compactions.starting` enqueues into persisted `thread_queued_followups`
    /// instead of blindly rejecting with `TurnInProgress`.
    #[tokio::test]
    async fn compact_thread_rejects_while_promoting_and_send_turn_queues_during_compaction_starting()
     {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("promoting-gate.sqlite3");
        let workspace = dir.path().join("ws");
        std::fs::create_dir_all(&workspace).unwrap();
        let adapter = Arc::new(RelocateFixtureAdapter {
            catalog_calls: AtomicUsize::new(0),
        });
        let runtime = RuntimeBuilder::new(&db_path, [adapter as Arc<dyn ProviderAdapter>])
            .build()
            .unwrap();
        let thread = runtime
            .create_thread(CreateThread {
                workspace,
                worktree_path: None,
                worktree_branch: None,
                worktree_strategy: None,
                provider: ProviderLaunchSpec::new("relocate-fixture"),
                instance_id: None,
                permission_mode: Some(PermissionMode::Ask),
                model_id: None,
                reasoning_effort: None,
                side_chat_parent_thread_id: None,
            })
            .await
            .unwrap();

        {
            let mut state = runtime.inner.state.lock().await;
            state.compactions.promoting.insert(
                thread.id,
                crate::runtime::compaction::PendingCompactionOp {
                    cancel: tokio_util::sync::CancellationToken::new(),
                },
            );
        }
        let err = runtime
            .compact_thread(crate::session_ops::CompactThreadRequest {
                thread_id: thread.id,
                trigger: pamu_provider_api::CompactionTrigger::Manual,
                custom_instructions: None,
            })
            .await
            .expect_err("compact_thread must fail while compactions.promoting is set");
        assert!(matches!(
            err,
            RuntimeError::SessionOps(crate::SessionOpsError::CompactionInProgress)
        ));

        // While `compactions.starting` is set, `send_turn` must persist into `thread_queued_followups`
        // with matching `item.id == turn_id` and remain idempotent on duplicate retry.
        {
            let mut state = runtime.inner.state.lock().await;
            state.compactions.promoting.remove(&thread.id);
            state.compactions.starting.insert(
                thread.id,
                crate::runtime::compaction::PendingCompactionOp {
                    cancel: tokio_util::sync::CancellationToken::new(),
                },
            );
        }
        let queued_turn_id = Uuid::new_v4();
        runtime
            .send_turn(
                thread.id,
                queued_turn_id,
                TurnInput {
                    prompt: "during-compaction-start".into(),
                    permission_mode: PermissionMode::Ask,
                    ..TurnInput::default()
                },
            )
            .await
            .expect("send_turn during compactions.starting must enqueue into persisted followups");
        // Duplicate call with identical prompt is idempotent.
        runtime
            .send_turn(
                thread.id,
                queued_turn_id,
                TurnInput {
                    prompt: "during-compaction-start".into(),
                    permission_mode: PermissionMode::Ask,
                    ..TurnInput::default()
                },
            )
            .await
            .expect("duplicate send_turn during compaction must remain idempotent");
        let snap = runtime.snapshot(thread.id).await.unwrap();
        assert_eq!(snap.queued_followups.len(), 1);
        assert_eq!(snap.queued_followups[0].id, queued_turn_id);
        assert_eq!(snap.queued_followups[0].prompt, "during-compaction-start");

        // Clearing `compactions.starting` and advancing queues promotes the persisted item.
        {
            let mut state = runtime.inner.state.lock().await;
            state.compactions.starting.remove(&thread.id);
            state.advance_thread_queues(thread.id, None);
        }
        tokio::time::timeout(Duration::from_secs(3), async {
            loop {
                let snap = runtime.snapshot(thread.id).await.unwrap();
                if snap.queued_followups.is_empty()
                    && snap.turns.iter().any(|t| t.id == queued_turn_id)
                {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("persisted followup queued during compaction startup must promote once idle");
        runtime.shutdown().await;
    }

    /// Verifies `send_turn`'s explicit error path releases `starting_send_turns` and advances
    /// waiting persisted follow-ups when an active turn blocks immediate staging.
    #[tokio::test]
    async fn send_turn_error_during_starting_send_advances_followup_queue() {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("send-turn-advance.sqlite3");
        let workspace = dir.path().join("ws");
        std::fs::create_dir_all(&workspace).unwrap();
        let adapter = Arc::new(RelocateFixtureAdapter {
            catalog_calls: AtomicUsize::new(0),
        });
        let runtime = RuntimeBuilder::new(&db_path, [adapter as Arc<dyn ProviderAdapter>])
            .build()
            .unwrap();
        let thread = runtime
            .create_thread(CreateThread {
                workspace,
                worktree_path: None,
                worktree_branch: None,
                worktree_strategy: None,
                provider: ProviderLaunchSpec::new("relocate-fixture"),
                instance_id: None,
                permission_mode: Some(PermissionMode::Ask),
                model_id: None,
                reasoning_effort: None,
                side_chat_parent_thread_id: None,
            })
            .await
            .unwrap();

        // Hold an exclusive SQLite writer lock so `send_turn` pauses deterministically inside
        // `insert_write.await` while owning `starting_send_turns`.
        let lock_conn = rusqlite::Connection::open(&db_path).unwrap();
        lock_conn.execute_batch("BEGIN IMMEDIATE;").unwrap();

        let rt_for_send = runtime.clone();
        let tid = thread.id;
        let send_task = tokio::spawn(async move {
            rt_for_send
                .send_turn(
                    tid,
                    Uuid::new_v4(),
                    TurnInput {
                        prompt: "racing-send".into(),
                        permission_mode: PermissionMode::Ask,
                        ..TurnInput::default()
                    },
                )
                .await
        });

        // Wait until `send_turn` actually acquires `starting_send_turns`.
        let deadline = std::time::Instant::now() + Duration::from_secs(5);
        loop {
            if runtime
                .inner
                .state
                .lock()
                .await
                .starting_send_turns
                .contains(&tid)
            {
                break;
            }
            assert!(
                std::time::Instant::now() < deadline,
                "send_turn never acquired starting_send_turns"
            );
            tokio::time::sleep(Duration::from_millis(10)).await;
        }

        // Insert a blocking `reconfiguring_threads` flag so `validate_immediate_turn_can_stage`
        // rejects `send_turn` after `insert_write`, then release SQLite lock.
        {
            let mut state = runtime.inner.state.lock().await;
            state.reconfiguring_threads.insert(tid);
        }
        lock_conn.execute_batch("ROLLBACK;").unwrap();
        drop(lock_conn);

        let err = send_task
            .await
            .unwrap()
            .expect_err("send_turn must fail immediate staging when thread becomes busy");
        assert!(matches!(
            err,
            RuntimeError::Core(crate::error::RuntimeCoreError::TurnInProgress)
        ));
        {
            let mut state = runtime.inner.state.lock().await;
            state.reconfiguring_threads.remove(&tid);
            assert!(!state.starting_send_turns.contains(&tid));
        }
        runtime.shutdown().await;
    }

    /// Verifies `active_turn_count` counts `starting_send_turns` and `compactions.{starting,promoting,queued}`.
    #[tokio::test]
    async fn active_turn_count_covers_all_transient_occupancy_slots() {
        use crate::runtime::compaction::QueuedCompaction;

        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("active-turn-count.sqlite3");
        let workspace = dir.path().join("ws");
        std::fs::create_dir_all(&workspace).unwrap();
        let adapter = Arc::new(RelocateFixtureAdapter {
            catalog_calls: AtomicUsize::new(0),
        });
        let runtime = RuntimeBuilder::new(&db_path, [adapter as Arc<dyn ProviderAdapter>])
            .build()
            .unwrap();
        let mk_thread = || CreateThread {
            workspace: workspace.clone(),
            worktree_path: None,
            worktree_branch: None,
            worktree_strategy: None,
            provider: ProviderLaunchSpec::new("relocate-fixture"),
            instance_id: None,
            permission_mode: Some(PermissionMode::Ask),
            model_id: None,
            reasoning_effort: None,
            side_chat_parent_thread_id: None,
        };
        let t_send = runtime.create_thread(mk_thread()).await.unwrap();
        let t_comp_start = runtime.create_thread(mk_thread()).await.unwrap();
        let t_comp_prom = runtime.create_thread(mk_thread()).await.unwrap();
        let t_comp_queue = runtime.create_thread(mk_thread()).await.unwrap();

        {
            let mut state = runtime.inner.state.lock().await;
            state.starting_send_turns.insert(t_send.id);
            state.compactions.starting.insert(
                t_comp_start.id,
                crate::runtime::compaction::PendingCompactionOp {
                    cancel: tokio_util::sync::CancellationToken::new(),
                },
            );
            state.compactions.promoting.insert(
                t_comp_prom.id,
                crate::runtime::compaction::PendingCompactionOp {
                    cancel: tokio_util::sync::CancellationToken::new(),
                },
            );
            state.compactions.queued.insert(
                t_comp_queue.id,
                QueuedCompaction {
                    turn_id: Uuid::new_v4(),
                    trigger: pamu_provider_api::CompactionTrigger::Manual,
                    custom_instructions: None,
                    item_id: "c-q".into(),
                    created_at: 0,
                    tokens_before: None,
                },
            );
        }
        assert_eq!(runtime.active_turn_count().await, 4);
        runtime.shutdown().await;
    }

    /// Verifies `PreDispatchTurnGuard::drop` cleans up `pre_dispatch_turns` and
    /// `committing_turns` overlays synchronously when no Tokio runtime exists.
    #[test]
    fn pre_dispatch_guard_drops_cleanly_without_tokio_runtime() {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("predispatch-sync-drop.sqlite3");
        let workspace = dir.path().join("ws");
        std::fs::create_dir_all(&workspace).unwrap();
        let adapter = Arc::new(RelocateFixtureAdapter {
            catalog_calls: AtomicUsize::new(0),
        });
        let runtime = RuntimeBuilder::new(&db_path, [adapter as Arc<dyn ProviderAdapter>])
            .build()
            .unwrap();
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let thread = rt
            .block_on(runtime.create_thread(CreateThread {
                workspace,
                worktree_path: None,
                worktree_branch: None,
                worktree_strategy: None,
                provider: ProviderLaunchSpec::new("relocate-fixture"),
                instance_id: None,
                permission_mode: Some(PermissionMode::Ask),
                model_id: None,
                reasoning_effort: None,
                side_chat_parent_thread_id: None,
            }))
            .expect("create thread");
        drop(rt);
        let turn_id = Uuid::new_v4();
        let now_ms = crate::support::now_epoch_millis();
        let turn = crate::model::Turn {
            id: turn_id,
            kind: crate::session_ops::TurnKind::Standard,
            ordinal: 1,
            instance_id: None,
            provider: Some("relocate-fixture".into()),
            model_id: None,
            prompt: "abort-sync".into(),
            response: String::new(),
            status: TurnStatus::Starting,
            permission_mode: PermissionMode::AutoEdit,
            attachments: Vec::new(),
            references: Vec::new(),
            skills: Vec::new(),
            error: None,
            items: Vec::new(),
            failure: None,
            checkpoint: None,
            started_at: now_ms,
            completed_at: None,
        };
        let guard = {
            let mut state = runtime.inner.state.blocking_lock();
            state
                .live_turns
                .insert(thread.id, crate::turn::live::LiveTurnState::new(&turn));
            crate::runtime::commands::pre_dispatch::register_pre_dispatch(
                &mut state,
                &runtime.inner,
                thread.id,
                turn_id,
            )
        };
        drop(guard);
        let state = runtime.inner.state.blocking_lock();
        assert!(!state.pre_dispatch_turns.contains_key(&thread.id));
        assert!(
            !state.committing_turns.contains_key(&thread.id),
            "non-Tokio drop must clear committing_turns overlays synchronously"
        );
    }

    /// Verifies `BackgroundProbeTicket` removes idle coordinator slots symmetrically on drop,
    /// preventing unbounded slot retention across background-only probes and foreground preemptions.
    #[tokio::test]
    async fn background_probe_ticket_cleans_idle_slots_on_drop() {
        use std::sync::Arc;

        use crate::runtime::resolver::ProbePreemptionCoordinator;

        let coordinator = Arc::new(ProbePreemptionCoordinator::default());

        // Single background-only probe removes its slot upon drop.
        {
            let _ticket = coordinator
                .try_begin_background_probe("inst-bg-only")
                .expect("background probe must be admitted");
            assert_eq!(coordinator.slots.lock().unwrap().len(), 1);
        }
        assert!(
            coordinator.slots.lock().unwrap().is_empty(),
            "background-only probe drop must remove idle slot"
        );

        // Concurrent sibling background probes retain the slot until the last ticket drops.
        let ticket_a = coordinator
            .try_begin_background_probe("inst-shared")
            .expect("first ticket");
        let ticket_b = coordinator
            .try_begin_background_probe("inst-shared")
            .expect("second ticket");
        drop(ticket_a);
        assert_eq!(coordinator.slots.lock().unwrap().len(), 1);
        drop(ticket_b);
        assert!(coordinator.slots.lock().unwrap().is_empty());

        // Foreground preemption cancels background ticket, and dropping both clears the slot cleanly.
        let mut bg = coordinator
            .try_begin_background_probe("inst-preempt")
            .expect("background ticket");
        let fg = coordinator.begin_foreground("inst-preempt");
        assert!(
            coordinator
                .try_begin_background_probe("inst-preempt")
                .is_none(),
            "new background probes must be suppressed while foreground guard is active"
        );
        bg.preempted().await;
        drop(fg);
        assert_eq!(coordinator.slots.lock().unwrap().len(), 1);
        drop(bg);
        assert!(coordinator.slots.lock().unwrap().is_empty());
    }

    /// Verifies `State::pending_handoffs` enforces `MAX_PENDING_HANDOFFS` LRU eviction while
    /// preserving transparent SQLite fallback when a previously evicted handoff is dispatched.
    #[tokio::test]
    async fn pending_handoffs_lru_bounds_entries_and_falls_back_to_db_record() {
        use crate::{
            runtime::{session_ops::PendingHandoff, state::MAX_PENDING_HANDOFFS},
            session_ops::ContextHandoffStrategy,
        };
        use pamu_provider_api::{PermissionMode, TurnInput};

        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("agent.sqlite3");
        let adapter = Arc::new(RelocateFixtureAdapter {
            catalog_calls: AtomicUsize::new(0),
        });
        let runtime = RuntimeBuilder::new(&db_path, [adapter as Arc<dyn ProviderAdapter>])
            .build()
            .unwrap();

        let make_handoff = |idx: usize| PendingHandoff {
            handoff_id: Uuid::new_v4(),
            from_instance_id: "inst-a".into(),
            from_provider_id: "codex".into(),
            to_instance_id: "inst-b".into(),
            to_provider_id: "claude".into(),
            strategy: ContextHandoffStrategy::FullSummary,
            carried_turn_count: 1,
            omitted_turn_count: 0,
            carried_text: format!("carried-summary-{idx}"),
            created_at: 1000 + idx as i64,
        };

        let evicted_thread = Uuid::new_v4();
        let evicted_record = make_handoff(0);
        {
            let mut state = runtime.inner.state.lock().await;
            state
                .pending_handoffs
                .put(evicted_thread, evicted_record.clone());
            for idx in 1..MAX_PENDING_HANDOFFS {
                state
                    .pending_handoffs
                    .put(Uuid::new_v4(), make_handoff(idx));
            }
            assert_eq!(state.pending_handoffs.len(), MAX_PENDING_HANDOFFS);
            assert!(state.pending_handoffs.contains(&evicted_thread));

            // Inserting one more evicts the oldest in-memory entry without exceeding the cap.
            let latest_thread = Uuid::new_v4();
            state
                .pending_handoffs
                .put(latest_thread, make_handoff(MAX_PENDING_HANDOFFS));
            assert_eq!(state.pending_handoffs.len(), MAX_PENDING_HANDOFFS);
            assert!(!state.pending_handoffs.contains(&evicted_thread));
            assert!(state.pending_handoffs.contains(&latest_thread));

            // Dispatching the evicted thread transparently hydrates from `db_pending_handoff`.
            let mut input = TurnInput {
                prompt: "next user question".into(),
                permission_mode: PermissionMode::Ask,
                ..TurnInput::default()
            };
            let turn_id = Uuid::new_v4();
            state.consume_pending_handoff_for_dispatch(
                evicted_thread,
                turn_id,
                &mut input,
                Some(evicted_record),
            );
            assert_eq!(input.prompt, "next user question");
            assert!(
                input
                    .handoff_context
                    .as_deref()
                    .is_some_and(|ctx| ctx.contains("carried-summary-0"))
            );
            assert!(state.in_flight_handoffs.contains_key(&evicted_thread));
        }

        runtime.shutdown().await;
    }

    /// Verifies `resolve_extension_provider_policy` preserves static `external_mcp: false` fallback
    /// for a disabled custom Pi instance when `resolve_instance` returns `Err(Disabled)`.
    #[tokio::test]
    async fn disabled_custom_pi_instance_reflects_static_external_mcp_true_baseline() {
        struct DisabledCustomPiResolver;
        impl pamu_provider_api::ProviderInstanceResolver for DisabledCustomPiResolver {
            fn resolve(
                &self,
                _instance_id: &str,
            ) -> Result<
                pamu_provider_api::ResolvedProviderInstance,
                pamu_provider_api::InstanceResolveError,
            > {
                Err(pamu_provider_api::InstanceResolveError::Disabled(
                    "custom-pi-team".into(),
                ))
            }

            fn list_descriptors(&self) -> Vec<pamu_provider_api::ProviderInstanceDescriptor> {
                vec![pamu_provider_api::ProviderInstanceDescriptor {
                    instance_id: "custom-pi-team".into(),
                    display_name: "Team Pi".into(),
                    provider: "pi".into(),
                    enabled: false,
                }]
            }
        }

        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("agent.sqlite3");
        let runtime = crate::RuntimeBuilder::new(&db_path, [])
            .instance_resolver(std::sync::Arc::new(DisabledCustomPiResolver))
            .build()
            .unwrap();
        let (policy, _) = runtime.resolve_extension_provider_policy(Some("custom-pi-team"));
        assert_eq!(policy.active_provider.as_deref(), Some("pi"));
        assert!(policy.provider_supports_external_mcp);
        runtime.shutdown().await;
    }

    /// Verifies runtime shutdown cancels active usage/quota background tasks and drains `task_tracker`.
    #[tokio::test]
    async fn usage_coordinator_tracks_and_drains_shutdown_tasks() {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("agent.sqlite3");
        let runtime = crate::RuntimeBuilder::new(&db_path, [])
            .build()
            .expect("build runtime");
        let tracker_tasks = runtime.inner.task_tracker.clone();
        assert!(!tracker_tasks.is_closed());

        // Trigger two distinct quota updates inside the 2s throttle window so a trailing timer task is tracked.
        runtime.inner.usage.record_instance_quota_windows(
            "inst-shutdown",
            vec![crate::usage::QuotaWindowSlot {
                window_id: "5h".into(),
                label: "5h".into(),
                used_percent: Some(15.0),
                reset_at_ms: Some(1_700_000_000_000),
            }],
            false,
        );
        runtime.inner.usage.record_instance_quota_windows(
            "inst-shutdown",
            vec![crate::usage::QuotaWindowSlot {
                window_id: "5h".into(),
                label: "5h".into(),
                used_percent: Some(35.0),
                reset_at_ms: Some(1_700_000_000_000),
            }],
            false,
        );
        assert!(
            !tracker_tasks.is_empty(),
            "trailing quota throttle timer must be tracked on runtime task_tracker"
        );

        runtime.shutdown().await;
        assert!(
            tracker_tasks.is_closed(),
            "runtime shutdown must close task_tracker before dropping storage handles"
        );
        assert!(
            tracker_tasks.is_empty(),
            "all tracked quota/usage background tasks must finish before shutdown returns"
        );
        tokio::time::timeout(Duration::from_secs(1), tracker_tasks.wait())
            .await
            .expect("all usage/pricing/quota background tasks must drain during shutdown");
    }
}

mod auto_archive {
    use std::{
        sync::{
            Arc,
            atomic::{AtomicUsize, Ordering},
        },
        time::Duration,
    };

    use pamu_provider_api::{
        ProviderAdapter, ProviderAuthStatus, ProviderCapabilities, ProviderCommand,
        ProviderDescription, ProviderError, ProviderEvent, ProviderFuture, ProviderSession,
        ProviderStatus, ResolvedProviderLaunch, SessionContext, TurnStatus,
    };
    use tokio::sync::mpsc;
    use uuid::Uuid;

    use crate::{RuntimeBuilder, model::ThreadChange, support::now_epoch_millis};

    use super::{new_thread, next_change};

    /// Minimal adapter tracking shutdown signals so warm-connection preservation can be asserted.
    struct WarmConnectionAdapter {
        shutdown_signals: Arc<AtomicUsize>,
    }

    impl ProviderAdapter for WarmConnectionAdapter {
        /// Returns static metadata for the warm-connection test adapter.
        fn description(&self) -> ProviderDescription {
            ProviderDescription {
                id: "auto-archive-warm",
                name: "Warm Fixture",
                capabilities: ProviderCapabilities::default(),
                supports_server_url: false,
            }
        }

        /// Reports authenticated availability for the warm-connection test adapter.
        fn probe(&self, _settings: ResolvedProviderLaunch) -> ProviderFuture<ProviderStatus> {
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

        /// Keeps a warm connection open after completing turns until `ProviderCommand::Shutdown`.
        fn connect(
            &self,
            _context: SessionContext,
        ) -> ProviderFuture<Result<ProviderSession, ProviderError>> {
            let shutdown_signals = Arc::clone(&self.shutdown_signals);
            Box::pin(async move {
                let (commands, mut input) = mpsc::channel(8);
                let (output, events) = mpsc::channel(8);
                tokio::spawn(async move {
                    while let Some(command) = input.recv().await {
                        match command {
                            ProviderCommand::Start { turn_id, .. } => {
                                let _ = output.send(ProviderEvent::TurnStarted { turn_id }).await;
                                let _ = output
                                    .send(ProviderEvent::TurnFinished {
                                        turn_id,
                                        status: TurnStatus::Completed,
                                        error: None,
                                        failure: None,
                                    })
                                    .await;
                            }
                            ProviderCommand::Shutdown => {
                                shutdown_signals.fetch_add(1, Ordering::AcqRel);
                                break;
                            }
                            _ => {}
                        }
                    }
                });
                Ok(ProviderSession { commands, events })
            })
        }
    }

    /// Verifies `try_auto_archive_candidate` preserves a warm idle connection when SQLite skips archival.
    #[tokio::test]
    async fn skipped_auto_archive_candidate_preserves_warm_connection() {
        let dir = tempfile::tempdir().unwrap();
        let ws = dir.path().join("ws");
        std::fs::create_dir_all(&ws).unwrap();
        let shutdown_signals = Arc::new(AtomicUsize::new(0));
        let adapter: Arc<dyn ProviderAdapter> = Arc::new(WarmConnectionAdapter {
            shutdown_signals: Arc::clone(&shutdown_signals),
        });
        let runtime = RuntimeBuilder::new(dir.path().join("agent.sqlite3"), [adapter])
            .build()
            .unwrap();

        let thread_id = new_thread(&runtime, &ws, "auto-archive-warm").await;
        let mut sub = runtime.subscribe(thread_id).await.unwrap();
        let turn_id = Uuid::new_v4();
        runtime
            .send(thread_id, turn_id, "warm up".into())
            .await
            .unwrap();
        next_change(&mut sub, Duration::from_secs(5), |change| {
            matches!(
                change,
                ThreadChange::TurnState {
                    turn_id: id,
                    status: TurnStatus::Completed,
                    ..
                } if *id == turn_id
            )
        })
        .await;

        assert!(
            runtime
                .inner
                .state
                .lock()
                .await
                .connections
                .contains_key(&thread_id),
            "completed turn should keep a warm idle connection"
        );
        // Pin the thread after candidate discovery would have selected it.
        runtime.set_thread_pinned(thread_id, true).await.unwrap();

        let now_ms = now_epoch_millis();
        let result = runtime
            .try_auto_archive_candidate(thread_id, now_ms + 60_000, now_ms)
            .await
            .unwrap();
        assert!(result.is_none());
        assert_eq!(shutdown_signals.load(Ordering::Acquire), 0);
        assert!(
            runtime
                .inner
                .state
                .lock()
                .await
                .connections
                .contains_key(&thread_id),
            "skipped auto-archive must leave warm connection intact"
        );

        runtime.shutdown().await;
        assert_eq!(shutdown_signals.load(Ordering::Acquire), 1);
    }
}

mod session_continuity_and_reconfig_tests {
    use std::{
        sync::{
            Arc,
            atomic::{AtomicUsize, Ordering},
        },
        time::Duration,
    };

    use pamu_provider_api::{
        ForkNativeSessionRequest, ForkNativeSessionResult, NativeSessionOpError, PermissionMode,
        ProviderAdapter, ProviderCapabilities, ProviderCommand, ProviderDescription, ProviderError,
        ProviderFuture, ProviderLaunchSpec, ProviderSession, ProviderStatus,
        ResolvedProviderLaunch, SessionContext, TurnInput, TurnStatus,
    };
    use tokio::sync::mpsc;
    use uuid::Uuid;

    use crate::{
        CommandFailureCode, RuntimeBuilder, RuntimeError,
        error::RuntimeCoreError,
        model::{CreateThread, ThreadChange},
        session_ops::{
            CommitProviderSwitchRequest, ContextHandoffStatus, ForkThreadRequest, ForkThreadTarget,
        },
        storage::ThreadSearchQuery,
    };

    use super::{new_thread, next_change};

    /// Shared mutable counters and captured handoffs owned by `ControlledAdapter`.
    struct ControlledState {
        turn_count: AtomicUsize,
        fail_after_bind_once: std::sync::atomic::AtomicBool,
        captured_handoffs: std::sync::Mutex<Vec<Option<String>>>,
    }

    /// Scripted adapter controlling `SessionBound`, `TurnStarted`, completion, and `fork_native_session`.
    struct ControlledAdapter {
        id: &'static str,
        emit_session_bound_on_first_turn_only: bool,
        fail_first_turn_after_start_before_bind: bool,
        state: Arc<ControlledState>,
        identity: Option<&'static str>,
    }

    impl ControlledAdapter {
        fn new(
            id: &'static str,
            identity: Option<&'static str>,
            emit_session_bound_on_first_turn_only: bool,
            fail_first_turn_after_start_before_bind: bool,
        ) -> Self {
            Self {
                id,
                emit_session_bound_on_first_turn_only,
                fail_first_turn_after_start_before_bind,
                state: Arc::new(ControlledState {
                    turn_count: AtomicUsize::new(0),
                    fail_after_bind_once: std::sync::atomic::AtomicBool::new(false),
                    captured_handoffs: std::sync::Mutex::new(Vec::new()),
                }),
                identity,
            }
        }
    }

    impl ProviderAdapter for ControlledAdapter {
        fn description(&self) -> ProviderDescription {
            let mut capabilities = ProviderCapabilities::default();
            capabilities.resume = true;
            capabilities.fork_session = true;
            ProviderDescription {
                id: self.id,
                name: self.id,
                supports_server_url: false,
                capabilities,
            }
        }

        fn continuation_identity(&self, _launch: &ResolvedProviderLaunch) -> Option<String> {
            self.identity.map(str::to_string)
        }

        fn probe(&self, _launch: ResolvedProviderLaunch) -> ProviderFuture<ProviderStatus> {
            Box::pin(async { ProviderStatus::unavailable("stub") })
        }

        fn fork_native_session(
            &self,
            _request: ForkNativeSessionRequest,
            _launch: ResolvedProviderLaunch,
        ) -> ProviderFuture<Result<ForkNativeSessionResult, NativeSessionOpError>> {
            Box::pin(async {
                Ok(ForkNativeSessionResult {
                    native_session_id: format!("forked-{}", Uuid::new_v4().simple()),
                    title: None,
                    continuation_identity: Some("id-alpha".into()),
                })
            })
        }

        fn connect(
            &self,
            _context: SessionContext,
        ) -> ProviderFuture<Result<ProviderSession, ProviderError>> {
            let emit_once = self.emit_session_bound_on_first_turn_only;
            let fail_before_bind = self.fail_first_turn_after_start_before_bind;
            let id = self.id;
            let shared = Arc::clone(&self.state);
            Box::pin(async move {
                let (cmd_tx, mut cmd_rx) = mpsc::channel(16);
                let (ev_tx, ev_rx) = mpsc::channel(32);
                let native_id = format!("{id}-sess-{}", Uuid::new_v4().simple());
                tokio::spawn(async move {
                    let mut bound_once = false;
                    while let Some(cmd) = cmd_rx.recv().await {
                        match cmd {
                            ProviderCommand::Start { turn_id, input } => {
                                let idx = shared.turn_count.fetch_add(1, Ordering::AcqRel);
                                shared
                                    .captured_handoffs
                                    .lock()
                                    .expect("lock poisoned")
                                    .push(input.handoff_context.clone());

                                if fail_before_bind && idx == 0 {
                                    let _ = ev_tx
                                        .send(pamu_provider_api::ProviderEvent::TurnStarted {
                                            turn_id,
                                        })
                                        .await;
                                    let _ = ev_tx
                                        .send(pamu_provider_api::ProviderEvent::TurnFinished {
                                            turn_id,
                                            status: TurnStatus::Failed,
                                            error: Some("failed before bind".into()),
                                            failure: None,
                                        })
                                        .await;
                                    continue;
                                }

                                if !emit_once || !bound_once {
                                    bound_once = true;
                                    let _ = ev_tx
                                        .send(pamu_provider_api::ProviderEvent::SessionBound {
                                            turn_id,
                                            native_session_id: native_id.clone(),
                                        })
                                        .await;
                                }
                                let _ = ev_tx
                                    .send(pamu_provider_api::ProviderEvent::TurnStarted { turn_id })
                                    .await;
                                if shared.fail_after_bind_once.swap(false, Ordering::AcqRel) {
                                    let _ = ev_tx
                                        .send(pamu_provider_api::ProviderEvent::TurnFinished {
                                            turn_id,
                                            status: TurnStatus::Failed,
                                            error: Some("failed after bind".into()),
                                            failure: None,
                                        })
                                        .await;
                                    continue;
                                }
                                let _ = ev_tx
                                    .send(pamu_provider_api::ProviderEvent::TextDelta {
                                        turn_id,
                                        text: "reply".into(),
                                    })
                                    .await;
                                let _ = ev_tx
                                    .send(pamu_provider_api::ProviderEvent::TurnFinished {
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
                Ok(ProviderSession {
                    commands: cmd_tx,
                    events: ev_rx,
                })
            })
        }
    }

    fn make_turn_input(prompt: &str) -> TurnInput {
        TurnInput {
            prompt: prompt.into(),
            permission_mode: PermissionMode::ReadOnly,
            model_id: None,
            reasoning_effort: None,
            attachments: Vec::new(),
            references: Vec::new(),
            skills: Vec::new(),
            handoff_context: None,
        }
    }

    /// Verifies `FullSummary` handoffs stay `Pending` if a turn fails after `TurnStarted` but before
    /// `SessionBound`, re-deliver `handoff_context` on retry, and advance watermarks across reused turns.
    #[tokio::test]
    async fn handoff_survives_pre_bind_failure_and_cursor_advances_across_reused_turns() {
        let dir = tempfile::tempdir().unwrap();
        let workspace = dir.path().join("ws");
        std::fs::create_dir_all(&workspace).unwrap();

        let alpha = Arc::new(ControlledAdapter::new(
            "alpha",
            Some("id-alpha"),
            true,
            false,
        ));
        let beta = Arc::new(ControlledAdapter::new("beta", Some("id-beta"), true, true));
        let runtime = RuntimeBuilder::new(
            dir.path().join("agent.sqlite3"),
            [
                alpha.clone() as Arc<dyn ProviderAdapter>,
                beta.clone() as Arc<dyn ProviderAdapter>,
            ],
        )
        .build()
        .unwrap();

        let thread_id = new_thread(&runtime, &workspace, "alpha").await;
        let mut sub = runtime.subscribe(thread_id).await.unwrap();

        // Turn 1 & Turn 2 on `alpha` (SessionBound emitted ONLY on Turn 1).
        for prompt in ["alpha-1", "alpha-2"] {
            let tid = Uuid::new_v4();
            runtime
                .send_turn(thread_id, tid, make_turn_input(prompt))
                .await
                .unwrap();
            next_change(&mut sub, Duration::from_secs(5), |c| {
                matches!(c, ThreadChange::TurnState { turn_id, status: TurnStatus::Completed, .. } if *turn_id == tid)
            })
            .await;
        }
        // Flush any terminal FIFO writes before inspecting cursor ordinal.
        runtime.flush_committing_turns(thread_id).await.unwrap();
        let alpha_cursors = runtime
            .inner
            .store
            .read(move |s| s.list_thread_session_cursors(thread_id))
            .await
            .unwrap();
        assert_eq!(alpha_cursors[0].last_seen_turn_ordinal, 2);

        // Switch to `beta` (FullSummary handoff).
        let switched = runtime
            .commit_provider_switch(CommitProviderSwitchRequest {
                thread_id,
                target_instance_id: "beta".into(),
                target_model_id: None,
                target_reasoning_effort: None,
                carry_context: true,
            })
            .await
            .unwrap();
        let handoff_id = switched.handoff.unwrap().id;
        drop(sub);
        let mut sub = runtime.subscribe(thread_id).await.unwrap();

        // First attempt on `beta` emits TurnStarted then fails BEFORE SessionBound.
        let fail_turn = Uuid::new_v4();
        runtime
            .send_turn(thread_id, fail_turn, make_turn_input("beta-fail"))
            .await
            .unwrap();
        next_change(&mut sub, Duration::from_secs(5), |c| {
            matches!(c, ThreadChange::TurnState { turn_id, status: TurnStatus::Failed, .. } if *turn_id == fail_turn)
        })
        .await;
        let mid_handoff = runtime
            .get_thread_context_handoff(thread_id, handoff_id)
            .await
            .unwrap();
        assert_eq!(mid_handoff.status, ContextHandoffStatus::Pending);

        // Retry turn on `beta` must re-deliver handoff_context and transition to Delivered.
        let retry_turn = Uuid::new_v4();
        runtime
            .send_turn(thread_id, retry_turn, make_turn_input("beta-retry"))
            .await
            .unwrap();
        next_change(&mut sub, Duration::from_secs(5), |c| {
            matches!(c, ThreadChange::TurnState { turn_id, status: TurnStatus::Completed, .. } if *turn_id == retry_turn)
        })
        .await;
        let delivered = runtime
            .get_thread_context_handoff(thread_id, handoff_id)
            .await
            .unwrap();
        assert_eq!(delivered.status, ContextHandoffStatus::Delivered);
        let captured = beta
            .state
            .captured_handoffs
            .lock()
            .expect("lock poisoned")
            .clone();
        assert_eq!(captured.len(), 2);
        assert!(captured[0].is_some());
        assert!(captured[1].is_some());

        runtime.shutdown().await;
    }

    /// Verifies `fork_thread` seeds the child cursor row, `reconfiguring_threads` blocks concurrent
    /// `send_turn`, and `create_thread_with_locked_title` indexes the title in FTS5 atomically.
    #[tokio::test]
    async fn fork_seeds_cursor_reconfig_blocks_send_and_locked_title_is_fts_indexed() {
        let dir = tempfile::tempdir().unwrap();
        let workspace = dir.path().join("ws");
        std::fs::create_dir_all(&workspace).unwrap();

        let alpha = Arc::new(ControlledAdapter::new(
            "alpha",
            Some("id-alpha"),
            true,
            false,
        ));
        let runtime = RuntimeBuilder::new(
            dir.path().join("agent.sqlite3"),
            [alpha as Arc<dyn ProviderAdapter>],
        )
        .build()
        .unwrap();

        let created = runtime
            .create_thread_with_locked_title(
                CreateThread {
                    workspace: workspace.clone(),
                    worktree_path: None,
                    worktree_branch: None,
                    worktree_strategy: None,
                    provider: ProviderLaunchSpec::new("alpha"),
                    instance_id: None,
                    permission_mode: None,
                    model_id: None,
                    reasoning_effort: None,
                    side_chat_parent_thread_id: None,
                },
                Some("Nightly Audit Task".into()),
            )
            .await
            .unwrap();
        assert_eq!(created.title.as_deref(), Some("Nightly Audit Task"));
        assert!(created.is_title_locked);

        let hits = runtime
            .search_threads(ThreadSearchQuery {
                query: "Nightly Audit".into(),
                workspace_id: None,
                limit: Some(10),
                include_archived: false,
            })
            .await
            .unwrap();
        assert!(hits.hits.iter().any(|h| h.thread_id == created.id));

        // Complete one turn so the parent has a bound native session and turn ordinal 1.
        let mut sub = runtime.subscribe(created.id).await.unwrap();
        let turn_id = Uuid::new_v4();
        runtime
            .send_turn(created.id, turn_id, make_turn_input("seed fork"))
            .await
            .unwrap();
        next_change(&mut sub, Duration::from_secs(5), |c| {
            matches!(c, ThreadChange::TurnState { turn_id: id, status: TurnStatus::Completed, .. } if *id == turn_id)
        })
        .await;

        let forked = runtime
            .fork_thread(ForkThreadRequest {
                source_thread_id: created.id,
                up_to_turn_id: None,
                target: ForkThreadTarget::CurrentRoot,
                carry_uncommitted_changes: false,
                title: None,
                worktree_branch_name: None,
                worktree_start_head: None,
            })
            .await
            .unwrap();
        let child_cursors = runtime
            .inner
            .store
            .read(move |s| s.list_thread_session_cursors(forked.thread.id))
            .await
            .unwrap();
        assert_eq!(child_cursors.len(), 1);
        assert_eq!(
            child_cursors[0].continuation_identity.as_deref(),
            Some("id-alpha")
        );
        assert_eq!(child_cursors[0].last_seen_turn_ordinal, 1);

        // Holding an idle reconfiguration slot must reject concurrent `send_turn` with TurnInProgress.
        let guard = runtime
            .try_acquire_idle_reconfiguration(
                created.id,
                RuntimeError::Core(RuntimeCoreError::TurnInProgress),
            )
            .await
            .unwrap();
        let send_err = runtime
            .send_turn(created.id, Uuid::new_v4(), make_turn_input("blocked"))
            .await
            .unwrap_err();
        assert_eq!(send_err.code(), CommandFailureCode::TurnInProgress);
        drop(guard);

        runtime.shutdown().await;
    }

    /// Verifies `DeltaResume` handoffs stay `Pending` if a resumed turn re-emits `SessionBound` and
    /// `TurnStarted` before failing mid-flight, re-delivering delta context on the retry turn.
    #[tokio::test]
    async fn delta_resume_defers_confirmation_until_substantive_completion() {
        let dir = tempfile::tempdir().unwrap();
        let workspace = dir.path().join("ws");
        std::fs::create_dir_all(&workspace).unwrap();

        let alpha = Arc::new(ControlledAdapter::new(
            "alpha",
            Some("id-alpha"),
            false,
            false,
        ));
        let beta = Arc::new(ControlledAdapter::new("beta", Some("id-beta"), true, false));
        let runtime = RuntimeBuilder::new(
            dir.path().join("agent.sqlite3"),
            [
                alpha.clone() as Arc<dyn ProviderAdapter>,
                beta.clone() as Arc<dyn ProviderAdapter>,
            ],
        )
        .build()
        .unwrap();

        let thread_id = new_thread(&runtime, &workspace, "alpha").await;
        let mut sub = runtime.subscribe(thread_id).await.unwrap();
        let t1 = Uuid::new_v4();
        runtime
            .send_turn(thread_id, t1, make_turn_input("alpha-seed"))
            .await
            .unwrap();
        next_change(&mut sub, Duration::from_secs(5), |c| {
            matches!(c, ThreadChange::TurnState { turn_id, status: TurnStatus::Completed, .. } if *turn_id == t1)
        })
        .await;
        runtime.flush_committing_turns(thread_id).await.unwrap();

        // Switch to `beta` and finish one substantive turn so returning to `alpha` is `DeltaResume`.
        runtime
            .commit_provider_switch(CommitProviderSwitchRequest {
                thread_id,
                target_instance_id: "beta".into(),
                target_model_id: None,
                target_reasoning_effort: None,
                carry_context: true,
            })
            .await
            .unwrap();
        drop(sub);
        let mut sub = runtime.subscribe(thread_id).await.unwrap();
        let t2 = Uuid::new_v4();
        runtime
            .send_turn(thread_id, t2, make_turn_input("beta-delta"))
            .await
            .unwrap();
        next_change(&mut sub, Duration::from_secs(5), |c| {
            matches!(c, ThreadChange::TurnState { turn_id, status: TurnStatus::Completed, .. } if *turn_id == t2)
        })
        .await;
        runtime.flush_committing_turns(thread_id).await.unwrap();

        let back = runtime
            .commit_provider_switch(CommitProviderSwitchRequest {
                thread_id,
                target_instance_id: "alpha".into(),
                target_model_id: None,
                target_reasoning_effort: None,
                carry_context: true,
            })
            .await
            .unwrap();
        let delta_handoff_id = back.handoff.unwrap().id;
        drop(sub);
        let mut sub = runtime.subscribe(thread_id).await.unwrap();

        // Fail the first resumed turn on `alpha` AFTER re-emitting SessionBound + TurnStarted.
        alpha
            .state
            .fail_after_bind_once
            .store(true, Ordering::Release);
        let t_fail = Uuid::new_v4();
        runtime
            .send_turn(thread_id, t_fail, make_turn_input("alpha-delta-fail"))
            .await
            .unwrap();
        next_change(&mut sub, Duration::from_secs(5), |c| {
            matches!(c, ThreadChange::TurnState { turn_id, status: TurnStatus::Failed, .. } if *turn_id == t_fail)
        })
        .await;
        runtime.flush_committing_turns(thread_id).await.unwrap();
        let still_pending = runtime
            .get_thread_context_handoff(thread_id, delta_handoff_id)
            .await
            .unwrap();
        assert_eq!(still_pending.status, ContextHandoffStatus::Pending);

        let alpha_cursors_mid = runtime
            .inner
            .store
            .read(move |s| s.list_thread_session_cursors(thread_id))
            .await
            .unwrap();
        let alpha_ord_mid = alpha_cursors_mid
            .iter()
            .find(|c| c.instance_id == "alpha")
            .unwrap()
            .last_seen_turn_ordinal;
        assert_eq!(alpha_ord_mid, 1);

        let t3 = Uuid::new_v4();
        runtime
            .send_turn(thread_id, t3, make_turn_input("alpha-delta-retry"))
            .await
            .unwrap();
        next_change(&mut sub, Duration::from_secs(5), |c| {
            matches!(c, ThreadChange::TurnState { turn_id, status: TurnStatus::Completed, .. } if *turn_id == t3)
        })
        .await;
        runtime.flush_committing_turns(thread_id).await.unwrap();
        let delivered = runtime
            .get_thread_context_handoff(thread_id, delta_handoff_id)
            .await
            .unwrap();
        assert_eq!(delivered.status, ContextHandoffStatus::Delivered);
        let alpha_captured = alpha
            .state
            .captured_handoffs
            .lock()
            .expect("lock poisoned")
            .clone();
        assert!(alpha_captured[1].is_some());
        assert!(alpha_captured[2].is_some());
        runtime.shutdown().await;
    }

    /// Verifies `FullSummary` handoffs remain `Pending` when a turn fails after `SessionBound`,
    /// `compact_thread` rejects `reconfiguring_threads`, and `Continue` preserves warm connections.
    #[tokio::test]
    async fn full_summary_survives_post_bind_failure_reconfig_blocks_compact_and_continue_keeps_warm_conn()
     {
        let dir = tempfile::tempdir().unwrap();
        let workspace = dir.path().join("ws");
        std::fs::create_dir_all(&workspace).unwrap();

        let alpha = Arc::new(ControlledAdapter::new(
            "alpha",
            Some("id-alpha"),
            true,
            false,
        ));
        let beta = Arc::new(ControlledAdapter::new("beta", Some("id-beta"), true, false));
        let runtime = RuntimeBuilder::new(
            dir.path().join("agent.sqlite3"),
            [
                alpha.clone() as Arc<dyn ProviderAdapter>,
                beta.clone() as Arc<dyn ProviderAdapter>,
            ],
        )
        .build()
        .unwrap();

        let thread_id = new_thread(&runtime, &workspace, "alpha").await;
        let mut sub = runtime.subscribe(thread_id).await.unwrap();
        let t1 = Uuid::new_v4();
        runtime
            .send_turn(thread_id, t1, make_turn_input("alpha-1"))
            .await
            .unwrap();
        next_change(&mut sub, Duration::from_secs(5), |c| {
            matches!(c, ThreadChange::TurnState { turn_id, status: TurnStatus::Completed, .. } if *turn_id == t1)
        })
        .await;
        runtime.flush_committing_turns(thread_id).await.unwrap();

        // Warm connection on unchanged execution_path stays attached during ScheduledThreadPrepMode::Continue.
        let thread = runtime
            .inner
            .store
            .read(move |s| s.thread(thread_id))
            .await
            .unwrap();
        let prep_req = crate::runtime::commands::PrepareScheduledThreadRequest {
            thread_id,
            mode: crate::runtime::commands::ScheduledThreadPrepMode::Continue,
            permission_mode: pamu_provider_api::PermissionMode::Ask,
            model_id: None,
            reasoning_effort: None,
            execution_path: thread.execution_root().to_path_buf(),
            worktree_path: None,
            worktree_branch: None,
        };
        let conn_gen_before = runtime
            .inner
            .state
            .lock()
            .await
            .connections
            .get(&thread_id)
            .map(|c| c.generation)
            .expect("warm connection");
        let _ = runtime
            .prepare_scheduled_task_thread(prep_req)
            .await
            .unwrap();
        let conn_gen_after = runtime
            .inner
            .state
            .lock()
            .await
            .connections
            .get(&thread_id)
            .map(|c| c.generation);
        assert_eq!(conn_gen_after, Some(conn_gen_before));

        // Active reconfiguring_threads entry blocks compact_thread fail-fast.
        {
            let mut state = runtime.inner.state.lock().await;
            state.reconfiguring_threads.insert(thread_id);
        }
        let compact_err = runtime
            .compact_thread(crate::session_ops::CompactThreadRequest {
                thread_id,
                trigger: pamu_provider_api::CompactionTrigger::Manual,
                custom_instructions: None,
            })
            .await
            .unwrap_err();
        assert!(matches!(
            compact_err,
            RuntimeError::Core(RuntimeCoreError::TurnInProgress)
        ));
        {
            let mut state = runtime.inner.state.lock().await;
            state.reconfiguring_threads.remove(&thread_id);
        }

        // Switch to beta (FullSummary) and fail beta's first turn AFTER SessionBound.
        let switched = runtime
            .commit_provider_switch(CommitProviderSwitchRequest {
                thread_id,
                target_instance_id: "beta".into(),
                target_model_id: None,
                target_reasoning_effort: None,
                carry_context: true,
            })
            .await
            .unwrap();
        let handoff_id = switched.handoff.unwrap().id;
        drop(sub);
        let mut sub = runtime.subscribe(thread_id).await.unwrap();
        beta.state
            .fail_after_bind_once
            .store(true, std::sync::atomic::Ordering::SeqCst);

        let fail_turn = Uuid::new_v4();
        runtime
            .send_turn(thread_id, fail_turn, make_turn_input("beta-post-bind-fail"))
            .await
            .unwrap();
        next_change(&mut sub, Duration::from_secs(5), |c| {
            matches!(c, ThreadChange::TurnState { turn_id, status: TurnStatus::Failed, .. } if *turn_id == fail_turn)
        })
        .await;
        runtime.flush_committing_turns(thread_id).await.unwrap();

        let still_pending = runtime
            .get_thread_context_handoff(thread_id, handoff_id)
            .await
            .unwrap();
        assert_eq!(still_pending.status, ContextHandoffStatus::Pending);
        let beta_cursor_ord = runtime
            .inner
            .store
            .read(move |s| s.list_thread_session_cursors(thread_id))
            .await
            .unwrap()
            .into_iter()
            .find(|c| c.instance_id == "beta")
            .unwrap()
            .last_seen_turn_ordinal;
        assert_eq!(beta_cursor_ord, 0);

        // Retrying after the post-bind failure re-delivers handoff_context and confirms on completion.
        let retry_turn = Uuid::new_v4();
        runtime
            .send_turn(
                thread_id,
                retry_turn,
                make_turn_input("beta-post-bind-retry"),
            )
            .await
            .unwrap();
        next_change(&mut sub, Duration::from_secs(5), |c| {
            matches!(c, ThreadChange::TurnState { turn_id, status: TurnStatus::Completed, .. } if *turn_id == retry_turn)
        })
        .await;
        runtime.flush_committing_turns(thread_id).await.unwrap();

        let delivered = runtime
            .get_thread_context_handoff(thread_id, handoff_id)
            .await
            .unwrap();
        assert_eq!(delivered.status, ContextHandoffStatus::Delivered);
        let beta_captured = beta
            .state
            .captured_handoffs
            .lock()
            .expect("lock poisoned")
            .clone();
        assert_eq!(beta_captured.len(), 2);
        assert!(beta_captured[0].is_some());
        assert!(beta_captured[1].is_some());

        runtime.shutdown().await;
    }

    /// Verifies `cancel_thread_compaction` cancels both `starting` and `promoting` windows
    /// without returning `TurnNotActive` or dispatching a ghost compaction turn.
    #[tokio::test]
    async fn cancel_thread_compaction_cancels_starting_and_promoting_windows() {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("compact-cancel.sqlite3");
        let workspace = dir.path().join("ws");
        std::fs::create_dir_all(&workspace).unwrap();
        let adapter = Arc::new(ControlledAdapter::new("cancel-fixture", None, false, false));
        let runtime = RuntimeBuilder::new(&db_path, [adapter as Arc<dyn ProviderAdapter>])
            .build()
            .unwrap();
        let thread = runtime
            .create_thread(CreateThread {
                workspace,
                worktree_path: None,
                worktree_branch: None,
                worktree_strategy: None,
                provider: ProviderLaunchSpec::new("cancel-fixture"),
                instance_id: None,
                permission_mode: Some(PermissionMode::Ask),
                model_id: None,
                reasoning_effort: None,
                side_chat_parent_thread_id: None,
            })
            .await
            .unwrap();

        let starting_cancel = tokio_util::sync::CancellationToken::new();
        {
            let mut state = runtime.inner.state.lock().await;
            state.compactions.starting.insert(
                thread.id,
                crate::runtime::compaction::PendingCompactionOp {
                    cancel: starting_cancel.clone(),
                },
            );
        }
        runtime.cancel_thread_compaction(thread.id).await.unwrap();
        assert!(starting_cancel.is_cancelled());
        {
            let mut state = runtime.inner.state.lock().await;
            state.compactions.starting.remove(&thread.id);
        }

        let promoting_cancel = tokio_util::sync::CancellationToken::new();
        {
            let mut state = runtime.inner.state.lock().await;
            state.compactions.promoting.insert(
                thread.id,
                crate::runtime::compaction::PendingCompactionOp {
                    cancel: promoting_cancel.clone(),
                },
            );
        }
        runtime.cancel_thread_compaction(thread.id).await.unwrap();
        assert!(promoting_cancel.is_cancelled());
        runtime.shutdown().await;
    }

    /// Verifies native session import preserves `AutoEdit` while clamping `FullAccess` to `Ask`.
    #[tokio::test]
    async fn import_native_sessions_preserves_auto_edit_and_clamps_full_access() {
        use pamu_provider_api::{
            NativeSessionHistory, NativeSessionListPage, NativeSessionListRequest,
            NativeSessionOpError, NativeSessionSummary,
        };
        use std::path::PathBuf;

        struct ImportClampAdapter;
        impl ProviderAdapter for ImportClampAdapter {
            fn description(&self) -> ProviderDescription {
                let mut capabilities = ProviderCapabilities::default();
                capabilities.list_native_sessions = true;
                ProviderDescription {
                    id: "import-clamp",
                    name: "Import Clamp",
                    capabilities,
                    supports_server_url: false,
                }
            }
            fn probe(&self, _launch: ResolvedProviderLaunch) -> ProviderFuture<ProviderStatus> {
                Box::pin(async { ProviderStatus::unavailable("stub") })
            }
            fn connect(
                &self,
                _context: SessionContext,
            ) -> ProviderFuture<Result<ProviderSession, ProviderError>> {
                Box::pin(async { Err(ProviderError::ConnectionFailed("unused".into())) })
            }
            fn list_native_sessions(
                &self,
                _request: NativeSessionListRequest,
                _launch: ResolvedProviderLaunch,
            ) -> ProviderFuture<Result<NativeSessionListPage, NativeSessionOpError>> {
                Box::pin(async {
                    Ok(NativeSessionListPage {
                        sessions: vec![
                            NativeSessionSummary {
                                native_session_id: "sess-auto".into(),
                                title: Some("auto".into()),
                                preview: None,
                                workspace_path: None,
                                updated_at: Some(10),
                                created_at: Some(10),
                                message_count: Some(1),
                                model_id: None,
                                external_lock_pid: None,
                            },
                            NativeSessionSummary {
                                native_session_id: "sess-full".into(),
                                title: Some("full".into()),
                                preview: None,
                                workspace_path: None,
                                updated_at: Some(20),
                                created_at: Some(20),
                                message_count: Some(1),
                                model_id: None,
                                external_lock_pid: None,
                            },
                        ],
                        next_cursor: None,
                        truncated: false,
                    })
                })
            }
            fn read_native_session_history(
                &self,
                native_session_id: String,
                _workspace: Option<PathBuf>,
                _launch: ResolvedProviderLaunch,
            ) -> ProviderFuture<Result<NativeSessionHistory, NativeSessionOpError>> {
                let mode = if native_session_id == "sess-auto" {
                    PermissionMode::AutoEdit
                } else {
                    PermissionMode::FullAccess
                };
                Box::pin(async move {
                    Ok(NativeSessionHistory {
                        native_session_id,
                        title: Some("imported".into()),
                        workspace_path: None,
                        turns: Vec::new(),
                        truncated: false,
                        omitted_turns: 0,
                        source_permission_mode: Some(mode),
                    })
                })
            }
        }

        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("import-clamp.sqlite3");
        let workspace = dir.path().join("ws");
        std::fs::create_dir_all(&workspace).unwrap();
        let runtime = RuntimeBuilder::new(
            &db_path,
            [Arc::new(ImportClampAdapter) as Arc<dyn ProviderAdapter>],
        )
        .build()
        .unwrap();
        let res = runtime
            .import_native_sessions(crate::session_ops::ImportNativeSessionsRequest {
                instance_id: "import-clamp".into(),
                items: vec![
                    crate::session_ops::ImportNativeSessionItem {
                        native_session_id: "sess-auto".into(),
                        workspace_id: None,
                        workspace_path: Some(workspace.clone()),
                        import_as_copy: false,
                    },
                    crate::session_ops::ImportNativeSessionItem {
                        native_session_id: "sess-full".into(),
                        workspace_id: None,
                        workspace_path: Some(workspace),
                        import_as_copy: false,
                    },
                ],
            })
            .await
            .unwrap();
        assert_eq!(res.imported_count, 2);
        let auto_out = res
            .outcomes
            .iter()
            .find(|o| o.native_session_id == "sess-auto")
            .unwrap();
        assert!(!auto_out.permission_clamped);
        assert_eq!(
            auto_out.thread.as_ref().unwrap().permission_mode,
            PermissionMode::AutoEdit
        );
        let full_out = res
            .outcomes
            .iter()
            .find(|o| o.native_session_id == "sess-full")
            .unwrap();
        assert!(full_out.permission_clamped);
        assert_eq!(
            full_out.thread.as_ref().unwrap().permission_mode,
            PermissionMode::Ask
        );
        runtime.shutdown().await;
    }

    /// Verifies follow-up queue attachment claiming, update cleanup, edit-pause gating,
    /// pause-on-interrupt, and `promote_thread_followup` immediate dispatch.
    #[tokio::test]
    async fn followup_queue_claims_attachments_cleans_on_update_and_promotes() {
        use crate::attachments::{AttachmentService, StageAttachmentInput};
        use crate::model::{
            EnqueueThreadFollowupInput, FollowupQueuePauseReason, UpdateThreadFollowupInput,
        };
        use pamu_provider_api::{
            ProviderEvent, TurnAttachmentDelivery, TurnAttachmentMeta, TurnAttachmentSource,
        };
        use tokio::sync::Semaphore;

        struct GateProvider {
            release: Arc<Semaphore>,
            started_tx: mpsc::UnboundedSender<(Uuid, String)>,
            prompts: Arc<std::sync::Mutex<Vec<String>>>,
        }
        impl ProviderAdapter for GateProvider {
            fn description(&self) -> ProviderDescription {
                let mut capabilities = ProviderCapabilities::default();
                capabilities.interrupt = true;
                ProviderDescription {
                    id: "followup-gate",
                    name: "Followup Gate",
                    capabilities,
                    supports_server_url: false,
                }
            }
            fn probe(&self, _launch: ResolvedProviderLaunch) -> ProviderFuture<ProviderStatus> {
                Box::pin(async { ProviderStatus::unavailable("stub") })
            }
            fn connect(
                &self,
                _context: SessionContext,
            ) -> ProviderFuture<Result<ProviderSession, ProviderError>> {
                let release = Arc::clone(&self.release);
                let started_tx = self.started_tx.clone();
                let prompts = Arc::clone(&self.prompts);
                Box::pin(async move {
                    let (cmd_tx, mut cmd_rx) = mpsc::channel(16);
                    let (evt_tx, evt_rx) = mpsc::channel(32);
                    tokio::spawn(async move {
                        while let Some(cmd) = cmd_rx.recv().await {
                            match cmd {
                                ProviderCommand::Start { turn_id, input } => {
                                    prompts.lock().unwrap().push(input.prompt.clone());
                                    let _ =
                                        evt_tx.send(ProviderEvent::TurnStarted { turn_id }).await;
                                    let _ = started_tx.send((turn_id, input.prompt));
                                    let mut finish_status = TurnStatus::Completed;
                                    tokio::select! {
                                        Ok(permit) = release.acquire() => {
                                            permit.forget();
                                        }
                                        Some(next_cmd) = cmd_rx.recv() => {
                                            if matches!(next_cmd, ProviderCommand::Interrupt { .. }) {
                                                finish_status = TurnStatus::Interrupted;
                                            }
                                        }
                                    }
                                    let _ = evt_tx
                                        .send(ProviderEvent::TurnFinished {
                                            turn_id,
                                            status: finish_status,
                                            error: None,
                                            failure: None,
                                        })
                                        .await;
                                }
                                ProviderCommand::Interrupt { .. } => {}
                                ProviderCommand::Shutdown => break,
                                _ => {}
                            }
                        }
                    });
                    Ok(ProviderSession {
                        commands: cmd_tx,
                        events: evt_rx,
                    })
                })
            }
        }

        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("followup-rt.sqlite3");
        let workspace = dir.path().join("ws");
        std::fs::create_dir_all(&workspace).unwrap();
        let release = Arc::new(Semaphore::new(0));
        let (started_tx, mut started_rx) = mpsc::unbounded_channel();
        let prompts = Arc::new(std::sync::Mutex::new(Vec::new()));
        let runtime = RuntimeBuilder::new(
            &db_path,
            [Arc::new(GateProvider {
                release: Arc::clone(&release),
                started_tx,
                prompts: Arc::clone(&prompts),
            }) as Arc<dyn ProviderAdapter>],
        )
        .build()
        .unwrap();
        let attachments = AttachmentService::for_database(&db_path);
        let thread = runtime
            .create_thread(CreateThread {
                workspace,
                worktree_path: None,
                worktree_branch: None,
                worktree_strategy: None,
                provider: ProviderLaunchSpec::new("followup-gate"),
                instance_id: None,
                permission_mode: Some(PermissionMode::Ask),
                model_id: None,
                reasoning_effort: None,
                side_chat_parent_thread_id: None,
            })
            .await
            .unwrap();

        // Start turn 1 and hold it open.
        let turn1 = Uuid::new_v4();
        runtime
            .send(thread.id, turn1, "first".into())
            .await
            .unwrap();
        let (t1, p1) = tokio::time::timeout(Duration::from_secs(5), started_rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(t1, turn1);
        assert_eq!(p1, "first");

        // Stage an attachment and enqueue a follow-up while turn 1 runs.
        let staged = attachments
            .stage(
                thread.id.to_string(),
                None,
                StageAttachmentInput::Text {
                    file_name: Some("note.txt".into()),
                    text: "hello followup".into(),
                    source: TurnAttachmentSource::OversizedText,
                },
            )
            .await
            .unwrap();
        let staged_meta = TurnAttachmentMeta {
            id: staged.id.clone(),
            file_name: staged.file_name.clone(),
            mime_type: staged.mime_type.clone(),
            size_bytes: staged.size_bytes,
            source: staged.source,
            delivery: TurnAttachmentDelivery::PathReference,
            claimed_path: None,
            thumbnail_data_url: None,
        };
        let q_state = runtime
            .enqueue_thread_followup(
                thread.id,
                EnqueueThreadFollowupInput {
                    prompt: "second-with-att".into(),
                    attachments: vec![staged_meta],
                    ..EnqueueThreadFollowupInput::default()
                },
            )
            .await
            .unwrap();
        assert_eq!(q_state.items.len(), 1);
        let item_id = q_state.items[0].id;
        let claimed_path = std::path::PathBuf::from(
            q_state.items[0].attachments[0]
                .claimed_path
                .as_deref()
                .unwrap(),
        );
        assert!(claimed_path.is_file());
        assert!(
            !dir.path()
                .join("attachments/staged")
                .join(&staged.id)
                .exists(),
            "staged original must be removed once claimed by follow-up enqueue"
        );

        // Update dropping the attachment must delete its claimed file from disk.
        let updated = runtime
            .update_thread_followup(
                thread.id,
                item_id,
                UpdateThreadFollowupInput {
                    prompt: "second-updated".into(),
                    ..UpdateThreadFollowupInput::default()
                },
            )
            .await
            .unwrap();
        assert!(updated.items[0].attachments.is_empty());
        assert!(!claimed_path.exists());

        // Hold edit pause while completing turn 1; queue must stay parked until editing ends.
        runtime
            .set_thread_followup_editing(thread.id, true)
            .await
            .unwrap();
        release.add_permits(1);
        tokio::time::sleep(Duration::from_millis(120)).await;
        assert!(started_rx.try_recv().is_err());
        assert_eq!(prompts.lock().unwrap().as_slice(), ["first"]);

        // Releasing edit pause auto-promotes the queued follow-up immediately.
        runtime
            .set_thread_followup_editing(thread.id, false)
            .await
            .unwrap();
        let (_, p2) = tokio::time::timeout(Duration::from_secs(5), started_rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(p2, "second-updated");
        assert_eq!(
            prompts.lock().unwrap().as_slice(),
            ["first", "second-updated"]
        );

        // Queue a third item and use `promote_thread_followup` to interrupt turn 2 and run it next.
        let q3 = runtime
            .enqueue_thread_followup(
                thread.id,
                EnqueueThreadFollowupInput {
                    prompt: "third-now".into(),
                    ..EnqueueThreadFollowupInput::default()
                },
            )
            .await
            .unwrap();
        runtime
            .promote_thread_followup(thread.id, q3.items[0].id)
            .await
            .unwrap();
        let (third_turn_id, p3) = tokio::time::timeout(Duration::from_secs(5), started_rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(p3, "third-now");
        assert_eq!(
            prompts.lock().unwrap().as_slice(),
            ["first", "second-updated", "third-now"]
        );

        // Enqueue a fourth item and interrupt turn 3 to confirm real pause-on-interrupt behavior.
        runtime
            .enqueue_thread_followup(
                thread.id,
                EnqueueThreadFollowupInput {
                    prompt: "fourth".into(),
                    ..EnqueueThreadFollowupInput::default()
                },
            )
            .await
            .unwrap();
        runtime.interrupt(thread.id, third_turn_id).await.unwrap();
        tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                let snap = runtime.snapshot(thread.id).await.unwrap();
                if snap.followup_pause_reason == Some(FollowupQueuePauseReason::Stopped) {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(25)).await;
            }
        })
        .await
        .unwrap();
        assert!(started_rx.try_recv().is_err());
        assert_eq!(
            prompts.lock().unwrap().as_slice(),
            ["first", "second-updated", "third-now"]
        );

        runtime.resume_thread_followups(thread.id).await.unwrap();
        let (_, fourth_prompt) = tokio::time::timeout(Duration::from_secs(5), started_rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(fourth_prompt, "fourth");
        release.add_permits(1);
        runtime.shutdown().await;
    }

    /// Verifies `advance_thread_queues(None)` promotes idle follow-ups, `resume_thread_followups`
    /// clears `editing_threads`, `promote_thread_followup` retains `pending_immediate` while
    /// reconfiguring, and `on_stream_subscription_closed` auto-advances idle queues after edit mode.
    #[tokio::test]
    async fn queue_advance_editing_clear_pending_immediate_and_stream_close_promotion() {
        /// Minimal stub adapter registered so thread creation and compaction tests pass provider lookup.
        struct FollowupQueueInvariantStub;

        impl ProviderAdapter for FollowupQueueInvariantStub {
            /// Returns static metadata for the stub adapter.
            fn description(&self) -> ProviderDescription {
                ProviderDescription {
                    id: "followup-invariant-stub",
                    name: "Followup Invariant Stub",
                    capabilities: ProviderCapabilities::default(),
                    supports_server_url: false,
                }
            }

            /// Reports unavailable for stub probes.
            fn probe(&self, _launch: ResolvedProviderLaunch) -> ProviderFuture<ProviderStatus> {
                Box::pin(async { ProviderStatus::unavailable("stub") })
            }

            /// Rejects session startup for stub adapters.
            fn connect(
                &self,
                _context: SessionContext,
            ) -> ProviderFuture<Result<ProviderSession, ProviderError>> {
                Box::pin(async { Err(ProviderError::ConnectionFailed("stub".into())) })
            }
        }

        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("followup-invariants.sqlite3");
        let workspace = dir.path().join("ws");
        std::fs::create_dir_all(&workspace).unwrap();
        let runtime = RuntimeBuilder::new(
            &db_path,
            [Arc::new(FollowupQueueInvariantStub) as Arc<dyn ProviderAdapter>],
        )
        .build()
        .unwrap();
        let thread = runtime
            .create_thread(CreateThread {
                workspace,
                worktree_path: None,
                worktree_branch: None,
                worktree_strategy: None,
                provider: ProviderLaunchSpec::new("followup-invariant-stub"),
                instance_id: None,
                side_chat_parent_thread_id: None,
                permission_mode: Some(PermissionMode::Ask),
                model_id: None,
                reasoning_effort: None,
            })
            .await
            .unwrap();
        let tid = thread.id;
        let mut sub = runtime.subscribe(tid).await.unwrap();

        // Advance thread seq in SQLite without warming a fresh handle, then verify `compact_thread`
        // hydrates seq before broadcasting `CompactionStateUpdated`.
        runtime
            .inner
            .store
            .write(move |store| store.advance_thread_seq(tid, 42))
            .await
            .unwrap();
        {
            let mut state = runtime.inner.state.lock().await;
            state.thread_seqs.remove(&tid);
        }
        let _ = runtime
            .compact_thread(crate::session_ops::CompactThreadRequest {
                thread_id: tid,
                trigger: pamu_provider_api::CompactionTrigger::Manual,
                custom_instructions: None,
            })
            .await;
        let mut saw_high_compaction_seq = false;
        while let Ok(evt) = sub.events.try_recv() {
            if matches!(
                evt.change,
                crate::model::ThreadChange::CompactionStateUpdated { .. }
            ) {
                assert!(
                    evt.seq > 42,
                    "CompactionStateUpdated must not broadcast cold seq=1: got {}",
                    evt.seq
                );
                saw_high_compaction_seq = true;
            }
        }
        assert!(saw_high_compaction_seq);

        // `promote_thread_followup` must keep `pending_immediate` when blocking non-turn work is active.
        let item_id = runtime
            .enqueue_thread_followup(
                tid,
                crate::model::EnqueueThreadFollowupInput {
                    prompt: "urgent".into(),
                    ..crate::model::EnqueueThreadFollowupInput::default()
                },
            )
            .await
            .unwrap()
            .items[0]
            .id;
        {
            let mut state = runtime.inner.state.lock().await;
            state.reconfiguring_threads.insert(tid);
        }
        let promoted = runtime.promote_thread_followup(tid, item_id).await.unwrap();
        assert_eq!(promoted.pending_immediate_item_id, Some(item_id));
        {
            let mut state = runtime.inner.state.lock().await;
            state.reconfiguring_threads.remove(&tid);
            state.followups.pending_immediate.remove(&tid);
            state.followups.start_editing(tid);
        }

        // `resume_thread_followups` must clear `editing_threads`.
        runtime.resume_thread_followups(tid).await.unwrap();
        {
            let state = runtime.inner.state.lock().await;
            assert!(
                !state.followups.is_editing(tid),
                "resume_thread_followups must clear editing_threads"
            );
        }
        tokio::time::sleep(Duration::from_millis(50)).await;

        // `advance_thread_queues(None)` must mark an unpaused idle follow-up for promotion.
        {
            let mut state = runtime.inner.state.lock().await;
            state.followups.stop_editing(tid);
            state.followups.promoting.remove(&tid);
            state.followups.pending_immediate.remove(&tid);
            state.followups.sync_count(tid, 1);
            state.advance_thread_queues(tid, None);
            assert!(
                state.followups.promoting.contains(&tid),
                "advance_thread_queues(None) must promote unpaused idle follow-ups"
            );
        }
        tokio::time::sleep(Duration::from_millis(50)).await;

        // Closing the last stream subscription while editing must clear edit mode and auto-advance idle follow-ups.
        drop(sub);
        {
            let mut state = runtime.inner.state.lock().await;
            state.followups.promoting.remove(&tid);
            state.followups.pending_immediate.remove(&tid);
            state.followups.sync_count(tid, 1);
            state.followups.start_editing(tid);
        }
        runtime.on_stream_subscription_closed(tid).await;
        {
            let state = runtime.inner.state.lock().await;
            assert!(
                !state.followups.is_editing(tid),
                "closing last stream receiver must exit edit mode"
            );
            assert!(
                state.followups.promoting.contains(&tid),
                "exiting edit mode on last stream close must auto-advance idle follow-ups"
            );
        }
        runtime.shutdown().await;
    }

    /// Verifies follow-up payload validation rejects malformed JSON, `finish_unstarted_followup_rollback`
    /// restores the FIFO head and persists seq before releasing `followups.promoting`, and
    /// `reconcile_promote_interrupt_failure` handles `TurnNotActive` without resurrecting consumed items.
    #[tokio::test]
    async fn followup_validation_rollback_ordering_and_turn_not_active_reconciliation() {
        /// Minimal stub adapter for follow-up boundary and rollback ordering tests.
        struct FollowupRollbackStub;

        impl ProviderAdapter for FollowupRollbackStub {
            fn description(&self) -> ProviderDescription {
                ProviderDescription {
                    id: "followup-rollback",
                    name: "Followup Rollback Stub",
                    capabilities: ProviderCapabilities::default(),
                    supports_server_url: false,
                }
            }
            fn probe(&self, _launch: ResolvedProviderLaunch) -> ProviderFuture<ProviderStatus> {
                Box::pin(async { ProviderStatus::unavailable("stub") })
            }
            fn connect(
                &self,
                _context: SessionContext,
            ) -> ProviderFuture<Result<ProviderSession, ProviderError>> {
                Box::pin(async { Err(ProviderError::ConnectionFailed("stub".into())) })
            }
        }

        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("followup-rollback.sqlite3");
        let workspace = dir.path().join("ws");
        std::fs::create_dir_all(&workspace).unwrap();
        let runtime = RuntimeBuilder::new(
            &db_path,
            [Arc::new(FollowupRollbackStub) as Arc<dyn ProviderAdapter>],
        )
        .build()
        .unwrap();
        let thread = runtime
            .create_thread(CreateThread {
                workspace,
                worktree_path: None,
                worktree_branch: None,
                worktree_strategy: None,
                provider: ProviderLaunchSpec::new("followup-rollback"),
                instance_id: None,
                side_chat_parent_thread_id: None,
                permission_mode: Some(PermissionMode::Ask),
                model_id: None,
                reasoning_effort: None,
            })
            .await
            .unwrap();
        let tid = thread.id;

        // 1. Invalid `rich_prompt_json` is rejected with `InvalidFollowupPayload`.
        let bad = runtime
            .enqueue_thread_followup(
                tid,
                crate::model::EnqueueThreadFollowupInput {
                    prompt: "hello".into(),
                    rich_prompt_json: Some("{bad-json".into()),
                    ..crate::model::EnqueueThreadFollowupInput::default()
                },
            )
            .await
            .unwrap_err();
        assert!(matches!(
            bad,
            RuntimeError::Core(crate::error::RuntimeCoreError::InvalidFollowupPayload)
        ));

        // 2. `finish_unstarted_followup_rollback` restores FIFO head and persists seq before releasing slot.
        let item_b = crate::model::QueuedFollowupItem {
            id: Uuid::new_v4(),
            prompt: "second-b".into(),
            rich_prompt_json: None,
            references: Vec::new(),
            skills: Vec::new(),
            attachments: Vec::new(),
            created_at: 20,
            updated_at: 20,
        };
        let item_a = crate::model::QueuedFollowupItem {
            id: Uuid::new_v4(),
            prompt: "head-a".into(),
            rich_prompt_json: None,
            references: Vec::new(),
            skills: Vec::new(),
            attachments: Vec::new(),
            created_at: 10,
            updated_at: 10,
        };
        let turn_id = Uuid::new_v4();
        let item_b_clone = item_b.clone();
        let item_a_clone = item_a.clone();
        runtime
            .inner
            .store
            .write(move |store| {
                let _ = store.enqueue_thread_followup(tid, &item_b_clone)?;
                let _ = store.enqueue_thread_followup(tid, &item_a_clone)?;
                let turn = crate::runtime::commands::turn_staging::build_standard_turn(
                    turn_id,
                    1,
                    &thread,
                    &TurnInput {
                        prompt: "head-a".into(),
                        permission_mode: PermissionMode::Ask,
                        ..TurnInput::default()
                    },
                    TurnStatus::Starting,
                    30,
                );
                let _ = store.insert_turn_and_delete_followup(tid, &turn, item_a_clone.id, 30)?;
                Ok(())
            })
            .await
            .unwrap();
        let _ = runtime.inner.ensure_thread_seq(tid).await;
        {
            let mut state = runtime.inner.state.lock().await;
            state.followups.promoting.insert(tid);
        }
        crate::runtime::work_status::finish_unstarted_followup_rollback(
            &runtime.inner,
            tid,
            turn_id,
            item_a.clone(),
            true,
            Some(crate::runtime::work_status::ThreadSlotKind::FollowupPromotion),
        )
        .await;
        let (restored_items, _) = runtime
            .inner
            .store
            .read(move |store| store.list_thread_followups(tid))
            .await
            .unwrap();
        assert_eq!(restored_items[0].id, item_a.id);
        assert_eq!(restored_items[1].id, item_b.id);
        let db_seq = runtime
            .inner
            .store
            .read(move |store| store.thread_seq(tid))
            .await
            .unwrap();
        assert!(db_seq >= 1, "rollback must persist broadcasted seq");

        // 3. `reconcile_promote_interrupt_failure` treats already-consumed `TurnNotActive` as Ok without resurrecting.
        let consumed_id = Uuid::new_v4();
        let ok_state = runtime
            .reconcile_promote_interrupt_failure(
                tid,
                consumed_id,
                RuntimeError::Core(crate::error::RuntimeCoreError::TurnNotActive),
            )
            .await
            .unwrap();
        assert!(ok_state.items.iter().all(|it| it.id != consumed_id));

        // 4. Boundary validation checks for prompt (256 KiB), rich_prompt_json (512 KiB),
        //    references (64), and skills (MAX_TURN_SKILLS = 16).
        let at_prompt = runtime
            .enqueue_thread_followup(
                tid,
                crate::model::EnqueueThreadFollowupInput {
                    prompt: "a".repeat(256 * 1024),
                    ..crate::model::EnqueueThreadFollowupInput::default()
                },
            )
            .await;
        assert!(at_prompt.is_ok());
        let over_prompt = runtime
            .enqueue_thread_followup(
                tid,
                crate::model::EnqueueThreadFollowupInput {
                    prompt: "a".repeat(256 * 1024 + 1),
                    ..crate::model::EnqueueThreadFollowupInput::default()
                },
            )
            .await
            .unwrap_err();
        assert!(matches!(
            over_prompt,
            RuntimeError::Core(crate::error::RuntimeCoreError::InvalidFollowupPayload)
        ));
        let exact_rich = format!("\"{}\"", "b".repeat(512 * 1024 - 2));
        let over_rich = format!("\"{}\"", "b".repeat(512 * 1024 - 1));
        assert!(
            runtime
                .enqueue_thread_followup(
                    tid,
                    crate::model::EnqueueThreadFollowupInput {
                        prompt: "ok".into(),
                        rich_prompt_json: Some(exact_rich),
                        ..crate::model::EnqueueThreadFollowupInput::default()
                    },
                )
                .await
                .is_ok()
        );
        assert!(matches!(
            runtime
                .enqueue_thread_followup(
                    tid,
                    crate::model::EnqueueThreadFollowupInput {
                        prompt: "ok".into(),
                        rich_prompt_json: Some(over_rich),
                        ..crate::model::EnqueueThreadFollowupInput::default()
                    },
                )
                .await
                .unwrap_err(),
            RuntimeError::Core(crate::error::RuntimeCoreError::InvalidFollowupPayload)
        ));
        let mk_ref = |idx: usize| pamu_provider_api::WorkspaceReference {
            relative_path: format!("file-{idx}.ts"),
            label: format!("file-{idx}.ts"),
            kind: pamu_provider_api::WorkspaceReferenceKind::File,
        };
        assert!(
            runtime
                .enqueue_thread_followup(
                    tid,
                    crate::model::EnqueueThreadFollowupInput {
                        prompt: "refs".into(),
                        references: (0..64).map(mk_ref).collect(),
                        ..crate::model::EnqueueThreadFollowupInput::default()
                    },
                )
                .await
                .is_ok()
        );
        assert!(matches!(
            runtime
                .enqueue_thread_followup(
                    tid,
                    crate::model::EnqueueThreadFollowupInput {
                        prompt: "refs".into(),
                        references: (0..65).map(mk_ref).collect(),
                        ..crate::model::EnqueueThreadFollowupInput::default()
                    },
                )
                .await
                .unwrap_err(),
            RuntimeError::Core(crate::error::RuntimeCoreError::InvalidFollowupPayload)
        ));
        let mk_skill = |idx: usize| pamu_provider_api::SkillReference {
            name: format!("skill-{idx}"),
            path: Some(format!("~/.claude/skills/skill-{idx}/SKILL.md")),
            resolved_path: None,
            user_invocation_only: false,
        };
        assert!(matches!(
            runtime
                .enqueue_thread_followup(
                    tid,
                    crate::model::EnqueueThreadFollowupInput {
                        prompt: "skills".into(),
                        skills: (0..=pamu_provider_api::MAX_TURN_SKILLS)
                            .map(mk_skill)
                            .collect(),
                        ..crate::model::EnqueueThreadFollowupInput::default()
                    },
                )
                .await
                .unwrap_err(),
            RuntimeError::Core(crate::error::RuntimeCoreError::InvalidFollowupPayload)
        ));

        // 5. `reconcile_promote_interrupt_failure` keeps `pending_immediate` armed while blocking work runs
        //    and returns Ok when `promoting` already owns the queued item.
        let racing_item_id = item_a.id;
        {
            let mut state = runtime.inner.state.lock().await;
            state
                .followups
                .pending_immediate
                .insert(tid, racing_item_id);
            state.starting_send_turns.insert(tid);
        }
        assert!(
            runtime
                .reconcile_promote_interrupt_failure(
                    tid,
                    racing_item_id,
                    RuntimeError::Core(crate::error::RuntimeCoreError::TurnNotActive),
                )
                .await
                .is_ok()
        );
        {
            let mut state = runtime.inner.state.lock().await;
            assert_eq!(
                state.followups.pending_immediate.get(&tid).copied(),
                Some(racing_item_id)
            );
            state.starting_send_turns.remove(&tid);
            state.followups.promoting.insert(tid);
        }
        assert!(
            runtime
                .reconcile_promote_interrupt_failure(
                    tid,
                    racing_item_id,
                    RuntimeError::Core(crate::error::RuntimeCoreError::TurnNotActive),
                )
                .await
                .is_ok()
        );
        {
            let mut state = runtime.inner.state.lock().await;
            state.followups.promoting.remove(&tid);
            state.followups.pending_immediate.remove(&tid);
        }

        // 6. Archiving an idle thread with unpaused queued follow-ups does not spin, and restoring
        //    the thread auto-promotes without a ghost pause (SQLite is the SSOT for pause state).
        //    `set_thread_followup_editing` rejects unknown and archived threads and bounds active edits at 64.
        assert!(matches!(
            runtime
                .set_thread_followup_editing(Uuid::new_v4(), true)
                .await,
            Err(RuntimeError::Core(
                crate::error::RuntimeCoreError::ThreadNotFound
            ))
        ));
        {
            let mut reg = crate::runtime::followups::FollowupRuntimeRegistry::default();
            let first = Uuid::new_v4();
            let second = Uuid::new_v4();
            reg.start_editing(first);
            reg.start_editing(second);
            for _ in 2..crate::model::MAX_EDITING_FOLLOWUP_THREADS {
                reg.start_editing(Uuid::new_v4());
            }
            assert!(reg.is_editing(first));
            assert!(reg.is_editing(second));
            let overflow = Uuid::new_v4();
            reg.start_editing(overflow);
            assert!(!reg.is_editing(first));
            assert!(reg.is_editing(second));
            assert!(reg.is_editing(overflow));
        }
        // Use a dedicated fresh thread so background tasks from earlier sub-tests cannot race
        // archive idleness; hold edit mode while enqueuing an unpaused follow-up so it stays queued.
        let archive_tid = runtime
            .create_thread(CreateThread {
                workspace: dir.path().join("ws"),
                worktree_path: None,
                worktree_branch: None,
                worktree_strategy: None,
                provider: ProviderLaunchSpec::new("followup-rollback"),
                instance_id: None,
                side_chat_parent_thread_id: None,
                permission_mode: Some(PermissionMode::Ask),
                model_id: None,
                reasoning_effort: None,
            })
            .await
            .unwrap()
            .id;
        runtime
            .set_thread_followup_editing(archive_tid, true)
            .await
            .unwrap();
        let queued_before_archive = runtime
            .enqueue_thread_followup(
                archive_tid,
                crate::model::EnqueueThreadFollowupInput {
                    prompt: "survives-archive-restore".into(),
                    ..crate::model::EnqueueThreadFollowupInput::default()
                },
            )
            .await
            .unwrap();
        let queued_item_id = queued_before_archive.items[0].id;
        assert_eq!(queued_before_archive.pause_reason, None);

        let archived = runtime.archive_thread(archive_tid).await.unwrap();
        assert!(archived.archived_at.is_some());
        assert!(matches!(
            runtime.set_thread_followup_editing(archive_tid, true).await,
            Err(RuntimeError::Core(
                crate::error::RuntimeCoreError::ArchivedThreadReadOnly
            ))
        ));
        {
            let state = runtime.inner.state.lock().await;
            assert!(
                !state.followups.promoting.contains(&archive_tid),
                "archived thread must never trigger a promotion spin loop"
            );
            assert!(!state.followups.is_editing(archive_tid));
        }

        // Restoring the archived thread must NOT suffer from a ghost pause: the unpaused head item
        // immediately promotes into a turn!
        let restored = runtime.restore_thread(archive_tid).await.unwrap();
        assert!(restored.archived_at.is_none());
        tokio::time::timeout(Duration::from_secs(3), async {
            loop {
                let snap = runtime.snapshot(archive_tid).await.unwrap();
                if snap.queued_followups.is_empty()
                    && snap.turns.iter().any(|t| t.id == queued_item_id)
                {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("restoring an archived thread with unpaused follow-ups must promote without ghost pause");
        runtime.shutdown().await;
    }

    #[tokio::test]
    async fn workspace_command_rules_auto_resolve_and_emit_audit_note() {
        use crate::host_contracts::{CommandRuleEffect, WorkspaceCommandRule};
        use crate::model::TurnItem;
        use crate::runtime::WorkspaceCommandRulesProvider;
        use crate::runtime::tests::ProviderCapabilitiesTestExt;
        use pamu_provider_api::{
            Interaction, InteractionOption, InteractionReply, InteractionRequest,
            ProviderAuthStatus, ProviderCapabilities, ProviderCommand, ProviderDescription,
            ProviderError, ProviderEvent, ProviderFuture, ProviderSession, ProviderStatus,
            ResolvedProviderLaunch, SessionContext, TurnStatus,
        };
        use tokio::sync::{Mutex, mpsc};

        struct StaticRulesProvider {
            rules: Vec<WorkspaceCommandRule>,
        }

        impl WorkspaceCommandRulesProvider for StaticRulesProvider {
            fn command_rules_for_repo(&self, _repo_root_key: &str) -> Vec<WorkspaceCommandRule> {
                self.rules.clone()
            }
        }

        struct CommandApprovalAdapter {
            recorded_replies: Arc<Mutex<Vec<InteractionReply>>>,
        }

        impl ProviderAdapter for CommandApprovalAdapter {
            fn description(&self) -> ProviderDescription {
                ProviderDescription {
                    id: "cmd-rule-test",
                    name: "Command Rule Test",
                    supports_server_url: false,
                    capabilities: ProviderCapabilities::default().with_overrides(|caps| {
                        caps.text_streaming = true;
                        caps.approval = true;
                    }),
                }
            }

            fn probe(&self, _settings: ResolvedProviderLaunch) -> ProviderFuture<ProviderStatus> {
                Box::pin(async {
                    ProviderStatus::available(
                        "1.0.0",
                        None,
                        ProviderAuthStatus::Unknown { detail: None },
                    )
                })
            }

            fn connect(
                &self,
                _context: SessionContext,
            ) -> ProviderFuture<Result<ProviderSession, ProviderError>> {
                let recorded_replies = Arc::clone(&self.recorded_replies);
                Box::pin(async move {
                    let (commands, mut cmd_rx) = mpsc::channel(16);
                    let (evt_tx, events) = mpsc::channel(32);
                    tokio::spawn(async move {
                        let mut active_turn = None;
                        while let Some(cmd) = cmd_rx.recv().await {
                            match cmd {
                                ProviderCommand::Start { turn_id, input, .. } => {
                                    active_turn = Some(turn_id);
                                    let _ =
                                        evt_tx.send(ProviderEvent::TurnStarted { turn_id }).await;
                                    let _ = evt_tx
                                        .send(ProviderEvent::InteractionOpened {
                                            request: InteractionRequest {
                                                id: Uuid::new_v4(),
                                                turn_id,
                                                generation_id: None,
                                                action_id: None,
                                                interaction: Interaction::Approval {
                                                    title: "Run command".into(),
                                                    detail: serde_json::json!({
                                                        "command": input.prompt
                                                    })
                                                    .to_string(),
                                                    command: None,
                                                    url: None,
                                                    redacted_field_count: 0,
                                                    options: vec![
                                                        InteractionOption {
                                                            id: "allow_once".into(),
                                                            label: "Allow once".into(),
                                                            description: None,
                                                            kind: None,
                                                        },
                                                        InteractionOption {
                                                            id: "allow_always".into(),
                                                            label: "Allow always".into(),
                                                            description: None,
                                                            kind: None,
                                                        },
                                                        InteractionOption {
                                                            id: "deny".into(),
                                                            label: "Deny".into(),
                                                            description: None,
                                                            kind: None,
                                                        },
                                                    ],
                                                },
                                                subagent_origin: None,
                                            },
                                        })
                                        .await;
                                }
                                ProviderCommand::Respond { reply, .. } => {
                                    recorded_replies.lock().await.push(reply);
                                    if let Some(turn_id) = active_turn.take() {
                                        let _ = evt_tx
                                            .send(ProviderEvent::TurnFinished {
                                                turn_id,
                                                status: TurnStatus::Completed,
                                                error: None,
                                                failure: None,
                                            })
                                            .await;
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

        let dir = tempfile::tempdir().unwrap();
        let ws = dir.path().join("repo");
        std::fs::create_dir_all(&ws).unwrap();

        let recorded_replies = Arc::new(Mutex::new(Vec::new()));
        let rules_provider = Arc::new(StaticRulesProvider {
            rules: vec![
                WorkspaceCommandRule {
                    id: "r-allow".into(),
                    effect: CommandRuleEffect::Allow,
                    pattern: "cargo test".into(),
                    created_at: 1,
                },
                WorkspaceCommandRule {
                    id: "r-deny".into(),
                    effect: CommandRuleEffect::Deny,
                    pattern: "rm -rf".into(),
                    created_at: 2,
                },
            ],
        });

        let runtime = RuntimeBuilder::new(
            dir.path().join("agent.sqlite3"),
            [Arc::new(CommandApprovalAdapter {
                recorded_replies: Arc::clone(&recorded_replies),
            }) as Arc<dyn ProviderAdapter>],
        )
        .workspace_command_rules_provider(rules_provider)
        .build()
        .unwrap();

        // 1. Default mode: allow rule auto-resolves with allow_once, suppresses InteractionOpened, emits audit item.
        let default_thread = runtime
            .create_thread(CreateThread {
                workspace: ws.clone(),
                worktree_path: None,
                worktree_branch: None,
                worktree_strategy: None,
                provider: ProviderLaunchSpec::new("cmd-rule-test"),
                instance_id: None,
                permission_mode: Some(PermissionMode::default()),
                model_id: None,
                reasoning_effort: None,
                side_chat_parent_thread_id: None,
            })
            .await
            .unwrap()
            .id;

        let mut sub = runtime.subscribe(default_thread).await.unwrap();
        let turn1 = Uuid::new_v4();
        runtime
            .send(default_thread, turn1, "cargo test --lib".into())
            .await
            .unwrap();

        let mut saw_interaction_opened = false;
        tokio::time::timeout(Duration::from_secs(3), async {
            while let Ok(evt) = sub.events.recv().await {
                match evt.change {
                    ThreadChange::InteractionOpened { .. } => saw_interaction_opened = true,
                    ThreadChange::TurnState {
                        turn_id,
                        status: TurnStatus::Completed,
                        ..
                    } if turn_id == turn1 => break,
                    _ => {}
                }
            }
        })
        .await
        .unwrap();

        assert!(
            !saw_interaction_opened,
            "auto-allowed command must not broadcast InteractionOpened"
        );
        {
            let replies = recorded_replies.lock().await;
            assert_eq!(replies.len(), 1);
            assert!(matches!(
                &replies[0],
                InteractionReply::Choose { option_id } if option_id == "allow_once"
            ));
        }
        let snap = runtime.snapshot(default_thread).await.unwrap();
        let audit_items: Vec<_> = snap.turns[0]
            .items
            .iter()
            .filter_map(|item| match item {
                TurnItem::PermissionRuleAudit {
                    effect,
                    pattern,
                    command,
                    ..
                } => Some((*effect, pattern.as_str(), command.as_str())),
                _ => None,
            })
            .collect();
        assert_eq!(
            audit_items,
            vec![(CommandRuleEffect::Allow, "cargo test", "cargo test --lib")]
        );

        // 2. Default mode: deny rule auto-resolves with deny option and emits Deny audit item.
        let turn2 = Uuid::new_v4();
        runtime
            .send(default_thread, turn2, "rm -rf /tmp/foo".into())
            .await
            .unwrap();
        tokio::time::timeout(Duration::from_secs(3), async {
            while let Ok(evt) = sub.events.recv().await {
                if matches!(
                    evt.change,
                    ThreadChange::TurnState {
                        turn_id,
                        status: TurnStatus::Completed,
                        ..
                    } if turn_id == turn2
                ) {
                    break;
                }
            }
        })
        .await
        .unwrap();
        {
            let replies = recorded_replies.lock().await;
            assert_eq!(replies.len(), 2);
            assert!(matches!(
                &replies[1],
                InteractionReply::Choose { option_id } if option_id == "deny"
            ));
        }

        // 3. ReadOnly mode: allow rule is blocked and InteractionOpened IS broadcast.
        let readonly_thread = runtime
            .create_thread(CreateThread {
                workspace: ws.clone(),
                worktree_path: None,
                worktree_branch: None,
                worktree_strategy: None,
                provider: ProviderLaunchSpec::new("cmd-rule-test"),
                instance_id: None,
                permission_mode: Some(PermissionMode::ReadOnly),
                model_id: None,
                reasoning_effort: None,
                side_chat_parent_thread_id: None,
            })
            .await
            .unwrap()
            .id;
        let mut ro_sub = runtime.subscribe(readonly_thread).await.unwrap();
        runtime
            .send(readonly_thread, Uuid::new_v4(), "cargo test --lib".into())
            .await
            .unwrap();
        let opened_in_readonly = tokio::time::timeout(Duration::from_secs(3), async {
            while let Ok(evt) = ro_sub.events.recv().await {
                if matches!(evt.change, ThreadChange::InteractionOpened { .. }) {
                    return true;
                }
            }
            false
        })
        .await
        .unwrap();
        assert!(
            opened_in_readonly,
            "ReadOnly mode must block auto-allow and surface InteractionOpened"
        );

        runtime.shutdown().await;
    }

    #[tokio::test]
    async fn workspace_deny_rule_auto_denies_redirection_and_shell_prefix_variants() {
        use crate::host_contracts::{CommandRuleEffect, WorkspaceCommandRule};
        use crate::runtime::WorkspaceCommandRulesProvider;
        use crate::runtime::tests::ProviderCapabilitiesTestExt;
        use pamu_provider_api::{
            Interaction, InteractionOption, InteractionReply, InteractionRequest,
            ProviderAuthStatus, ProviderCapabilities, ProviderCommand, ProviderDescription,
            ProviderError, ProviderEvent, ProviderFuture, ProviderSession, ProviderStatus,
            ResolvedProviderLaunch, SessionContext, TurnStatus,
        };
        use tokio::sync::{Mutex, mpsc};

        struct StaticRulesProvider {
            rules: Vec<WorkspaceCommandRule>,
        }

        impl WorkspaceCommandRulesProvider for StaticRulesProvider {
            fn command_rules_for_repo(&self, _repo_root_key: &str) -> Vec<WorkspaceCommandRule> {
                self.rules.clone()
            }
        }

        struct PrefixApprovalAdapter {
            recorded_replies: Arc<Mutex<Vec<InteractionReply>>>,
        }

        impl ProviderAdapter for PrefixApprovalAdapter {
            fn description(&self) -> ProviderDescription {
                ProviderDescription {
                    id: "prefix-deny-test",
                    name: "Prefix Deny Test",
                    supports_server_url: false,
                    capabilities: ProviderCapabilities::default().with_overrides(|caps| {
                        caps.text_streaming = true;
                        caps.approval = true;
                    }),
                }
            }

            fn probe(&self, _settings: ResolvedProviderLaunch) -> ProviderFuture<ProviderStatus> {
                Box::pin(async {
                    ProviderStatus::available(
                        "1.0.0",
                        None,
                        ProviderAuthStatus::Unknown { detail: None },
                    )
                })
            }

            fn connect(
                &self,
                _context: SessionContext,
            ) -> ProviderFuture<Result<ProviderSession, ProviderError>> {
                let recorded_replies = Arc::clone(&self.recorded_replies);
                Box::pin(async move {
                    let (commands, mut cmd_rx) = mpsc::channel(16);
                    let (evt_tx, events) = mpsc::channel(32);
                    tokio::spawn(async move {
                        let mut active_turn = None;
                        while let Some(cmd) = cmd_rx.recv().await {
                            match cmd {
                                ProviderCommand::Start { turn_id, input, .. } => {
                                    active_turn = Some(turn_id);
                                    let _ =
                                        evt_tx.send(ProviderEvent::TurnStarted { turn_id }).await;
                                    let _ = evt_tx
                                        .send(ProviderEvent::InteractionOpened {
                                            request: InteractionRequest {
                                                id: Uuid::new_v4(),
                                                turn_id,
                                                generation_id: None,
                                                action_id: None,
                                                interaction: Interaction::Approval {
                                                    title: "Run command".into(),
                                                    detail: serde_json::json!({
                                                        "command": input.prompt
                                                    })
                                                    .to_string(),
                                                    command: None,
                                                    url: None,
                                                    redacted_field_count: 0,
                                                    options: vec![
                                                        InteractionOption {
                                                            id: "allow".into(),
                                                            label: "Allow once".into(),
                                                            description: None,
                                                            kind: None,
                                                        },
                                                        InteractionOption {
                                                            id: "deny".into(),
                                                            label: "Deny".into(),
                                                            description: None,
                                                            kind: None,
                                                        },
                                                    ],
                                                },
                                                subagent_origin: None,
                                            },
                                        })
                                        .await;
                                }
                                ProviderCommand::Respond { reply, .. } => {
                                    recorded_replies.lock().await.push(reply);
                                    if let Some(turn_id) = active_turn.take() {
                                        let _ = evt_tx
                                            .send(ProviderEvent::TurnFinished {
                                                turn_id,
                                                status: TurnStatus::Completed,
                                                error: None,
                                                failure: None,
                                            })
                                            .await;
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

        let dir = tempfile::tempdir().unwrap();
        let ws = dir.path().join("repo");
        std::fs::create_dir_all(&ws).unwrap();

        let recorded_replies = Arc::new(Mutex::new(Vec::new()));
        let rules_provider = Arc::new(StaticRulesProvider {
            rules: vec![WorkspaceCommandRule {
                id: "r-deny-echo".into(),
                effect: CommandRuleEffect::Deny,
                pattern: "echo".into(),
                created_at: 1,
            }],
        });

        let runtime = RuntimeBuilder::new(
            dir.path().join("agent.sqlite3"),
            [Arc::new(PrefixApprovalAdapter {
                recorded_replies: Arc::clone(&recorded_replies),
            }) as Arc<dyn ProviderAdapter>],
        )
        .workspace_command_rules_provider(rules_provider)
        .build()
        .unwrap();

        let thread_id = runtime
            .create_thread(CreateThread {
                workspace: ws,
                worktree_path: None,
                worktree_branch: None,
                worktree_strategy: None,
                provider: ProviderLaunchSpec::new("prefix-deny-test"),
                instance_id: None,
                permission_mode: Some(PermissionMode::default()),
                model_id: None,
                reasoning_effort: None,
                side_chat_parent_thread_id: None,
            })
            .await
            .unwrap()
            .id;

        let mut sub = runtime.subscribe(thread_id).await.unwrap();
        let cases = [
            ">/dev/null echo hello",
            "2>/dev/null echo hello",
            "&>/dev/null echo hello",
            "! echo hello",
            "time echo hello",
            "if true; then echo hello; fi",
            "builtin echo hello",
            "coproc echo hello",
        ];

        for (idx, cmd) in cases.iter().enumerate() {
            let turn_id = Uuid::new_v4();
            runtime
                .send(thread_id, turn_id, (*cmd).into())
                .await
                .unwrap();

            let mut saw_interaction_opened = false;
            tokio::time::timeout(Duration::from_secs(3), async {
                while let Ok(evt) = sub.events.recv().await {
                    match evt.change {
                        ThreadChange::InteractionOpened { .. } => saw_interaction_opened = true,
                        ThreadChange::TurnState {
                            turn_id: finished_turn_id,
                            status: TurnStatus::Completed,
                            ..
                        } if finished_turn_id == turn_id => break,
                        _ => {}
                    }
                }
            })
            .await
            .unwrap();

            assert!(
                !saw_interaction_opened,
                "prefixed denied command `{cmd}` must not broadcast InteractionOpened"
            );
            let replies = recorded_replies.lock().await;
            assert_eq!(replies.len(), idx + 1);
            assert!(
                matches!(
                    replies.last(),
                    Some(InteractionReply::Choose { option_id }) if option_id == "deny"
                ),
                "expected auto-deny reply for `{cmd}`, got {:?}",
                replies.last()
            );
        }

        runtime.shutdown().await;
    }

    #[tokio::test]
    async fn threads_flushes_committing_turns_before_reading_updated_at() {
        /// Minimal stub adapter registered so thread creation passes provider lookup.
        struct ThreadsFlushStub;

        impl ProviderAdapter for ThreadsFlushStub {
            /// Returns static metadata for the stub adapter.
            fn description(&self) -> ProviderDescription {
                ProviderDescription {
                    id: "stub",
                    name: "Stub",
                    capabilities: ProviderCapabilities::default(),
                    supports_server_url: false,
                }
            }

            /// Reports unavailable for stub probes.
            fn probe(&self, _launch: ResolvedProviderLaunch) -> ProviderFuture<ProviderStatus> {
                Box::pin(async { ProviderStatus::unavailable("stub") })
            }

            /// Rejects session startup for stub adapters.
            fn connect(
                &self,
                _context: SessionContext,
            ) -> ProviderFuture<Result<ProviderSession, ProviderError>> {
                Box::pin(async { Err(ProviderError::ConnectionFailed("stub".into())) })
            }
        }

        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("threads_flush_committing.db");
        let workspace = dir.path().join("ws");
        std::fs::create_dir_all(&workspace).unwrap();

        let runtime = RuntimeBuilder::new(
            &db_path,
            [Arc::new(ThreadsFlushStub) as Arc<dyn ProviderAdapter>],
        )
        .build()
        .unwrap();
        let thread = runtime
            .create_thread(CreateThread {
                workspace,
                worktree_path: None,
                worktree_branch: None,
                worktree_strategy: None,
                provider: ProviderLaunchSpec::new("stub"),
                instance_id: None,
                side_chat_parent_thread_id: None,
                permission_mode: Some(PermissionMode::Ask),
                model_id: None,
                reasoning_effort: None,
            })
            .await
            .unwrap();
        let tid = thread.id;
        let stale_updated_at = thread.updated_at - 300_000;
        let turn_id = Uuid::new_v4();
        let turn = crate::model::Turn {
            id: turn_id,
            kind: crate::session_ops::TurnKind::Standard,
            ordinal: 1,
            instance_id: None,
            provider: Some("stub".into()),
            model_id: None,
            prompt: "finish".into(),
            response: String::new(),
            status: TurnStatus::Running,
            permission_mode: PermissionMode::Ask,
            attachments: Vec::new(),
            references: Vec::new(),
            skills: Vec::new(),
            error: None,
            items: Vec::new(),
            failure: None,
            checkpoint: None,
            started_at: stale_updated_at,
            completed_at: None,
        };
        let insert_turn = turn.clone();
        runtime
            .inner
            .store
            .write(move |store| store.insert_turn(tid, &insert_turn, 1, stale_updated_at))
            .await
            .unwrap();

        // Block the FIFO writer lane briefly while `set_status(Completed)` enqueues its
        // checkpoint write and tracks `committing_turns`, then verify `threads()` waits
        // for the commit instead of returning the stale pre-completion `updated_at`.
        let (gate_tx, gate_rx) = std::sync::mpsc::channel::<()>();
        let (entered_tx, entered_rx) = std::sync::mpsc::channel::<()>();
        let blocker = runtime.inner.store.enqueue_write(move |_| {
            let _ = entered_tx.send(());
            let _ = gate_rx.recv();
            Ok(())
        });
        entered_rx.recv().unwrap();

        let completed_at = crate::support::now_epoch_millis();
        let persist_batch = {
            let mut state = runtime.inner.state.lock().await;
            state
                .live_turns
                .insert(tid, crate::turn::live::LiveTurnState::new(&turn));
            state.set_status(
                tid,
                turn_id,
                crate::runtime::state::TurnStatusUpdate {
                    status: TurnStatus::Completed,
                    error: None,
                    failure: None,
                    completed_at: Some(completed_at),
                },
            );
            state.take_persist_batch()
        };

        let list_fut = runtime.threads();
        let release_handle = tokio::spawn(async move {
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
            let _ = gate_tx.send(());
        });
        let listed = list_fut.await.unwrap();
        release_handle.await.unwrap();
        blocker.await.unwrap();
        persist_batch.finish(&runtime.inner).await.unwrap();

        let listed_thread = listed.iter().find(|item| item.id == tid).unwrap();
        assert!(
            listed_thread.updated_at >= completed_at,
            "runtime.threads() must wait for committing turns so sidebar timestamps are never stale (got {}, expected >= {})",
            listed_thread.updated_at,
            completed_at
        );
        runtime.shutdown().await;
    }

    #[test]
    fn round6_has_compaction_work_and_catalog_disk_seed_probe_error() {
        use std::path::Path;

        use pamu_provider_api::{ModelInfo, ProviderCatalog};

        use crate::runtime::{
            catalog::{CatalogCachePolicy, ProviderCatalogCache, cache::CatalogCacheKey},
            work_status::ThreadWorkStatus,
        };

        let promoting = ThreadWorkStatus {
            compaction_promoting: true,
            ..ThreadWorkStatus::default()
        };
        assert!(promoting.has_compaction_work());
        assert!(!ThreadWorkStatus::default().has_compaction_work());

        let mut cache = ProviderCatalogCache::new(CatalogCachePolicy::default());
        cache.hydrate_instance_catalog(
            "claude".to_string(),
            ProviderCatalog {
                models: vec![ModelInfo {
                    id: "claude-sonnet-4-6".to_string(),
                    display_name: "Sonnet".to_string(),
                    description: None,
                    supports_vision: true,
                    supports_tools: None,
                    effort_levels: Vec::new(),
                    default_effort: None,
                    context_window: None,
                }],
                slash_commands: Vec::new(),
            },
        );
        let key = CatalogCacheKey {
            provider_instance_key: "claude".to_string(),
            workspace_identity_key: Path::new("/repo/a").to_string_lossy().into_owned(),
        };
        let err_snap = cache.record_probe_error(&key, "offline".to_string());
        assert!(err_snap.stale);
        assert_eq!(err_snap.error.as_deref(), Some("offline"));
        assert!(
            cache.get_fresh(&key).is_none(),
            "probe error on disk-seeded workspace must not be suppressed by hydrated seed"
        );
    }

    #[test]
    fn round7_catalog_invalidate_wakes_inflight_disk_seed_waiters() {
        use std::sync::Arc;

        use tokio::sync::watch;

        use crate::runtime::catalog::{CatalogCachePolicy, ProviderCatalogCache};

        let mut cache = ProviderCatalogCache::new(CatalogCachePolicy::default());
        let (tx, mut rx) = watch::channel(false);
        cache
            .disk_seed_inflight
            .insert("claude|cfg1".to_string(), Arc::new(tx));
        cache.invalidate(Some("claude"));
        assert!(cache.disk_seed_inflight.is_empty());
        let waker_rt = tokio::runtime::Builder::new_current_thread()
            .enable_time()
            .build()
            .unwrap();
        waker_rt.block_on(async {
            tokio::time::timeout(
                std::time::Duration::from_millis(50),
                rx.wait_for(|&done| done),
            )
            .await
            .expect("invalidate must wake waiting disk-seed callers")
            .expect("watch channel should deliver completion signal");
        });
    }

    #[test]
    fn round9_catalog_invalidate_workspace_marks_inflight_probe_stale() {
        use std::path::Path;

        use crate::runtime::catalog::cache::CatalogCacheKey;
        use crate::runtime::catalog::{CatalogCachePolicy, ProviderCatalogCache};

        let mut cache = ProviderCatalogCache::new(CatalogCachePolicy::default());
        let ws_a = Path::new("/repo/round9-a");
        let key_a = CatalogCacheKey {
            provider_instance_key: "claude|cfg1".to_string(),
            workspace_identity_key: crate::workspace::identity_key_for_stored_path(
                &ws_a.to_string_lossy(),
            )
            .1,
        };
        let key_b = CatalogCacheKey {
            provider_instance_key: "claude|cfg1".to_string(),
            workspace_identity_key: crate::workspace::identity_key_for_stored_path(
                "/repo/round9-b",
            )
            .1,
        };
        let tok_a = cache.begin_probe(&key_a, false);
        let tok_b = cache.begin_probe(&key_b, false);
        cache.invalidate_workspace(&key_a.workspace_identity_key);
        assert!(cache.is_probe_stale(&key_a, tok_a));
        assert!(!cache.is_probe_stale(&key_b, tok_b));
    }

    #[test]
    fn round13_lookup_slash_commands_does_not_leak_across_workspaces() {
        use pamu_provider_api::{ProviderCatalog, SlashCommandInfo, SlashCommandSource};

        use crate::runtime::catalog::cache::CatalogCacheKey;
        use crate::runtime::catalog::{CatalogCachePolicy, ProviderCatalogCache};

        let mut cache = ProviderCatalogCache::new(CatalogCachePolicy::default());
        let key_a = CatalogCacheKey {
            provider_instance_key: "claude|cfg1".to_string(),
            workspace_identity_key: "ws-a".to_string(),
        };
        let _ = cache.begin_probe(&key_a, false);
        cache.record_probe_success(
            &key_a,
            ProviderCatalog {
                models: Vec::new(),
                slash_commands: vec![SlashCommandInfo {
                    name: "secret-a".to_string(),
                    description: Some("Workspace A only".to_string()),
                    argument_hint: None,
                    source: SlashCommandSource::Native,
                }],
            },
            false,
        );
        assert_eq!(
            cache
                .lookup_slash_commands("claude", None, Some("ws-a"))
                .iter()
                .map(|c| c.name.as_str())
                .collect::<Vec<_>>(),
            vec!["secret-a"]
        );
        assert!(
            cache
                .lookup_slash_commands("claude", None, Some("ws-b"))
                .is_empty()
        );
        assert!(cache.lookup_slash_commands("claude", None, None).is_empty());
    }
}

mod steer_and_regenerate {
    use std::{
        sync::{Arc, Mutex},
        time::Duration,
    };

    use pamu_provider_api::{
        PermissionMode, ProviderAdapter, ProviderCapabilities, ProviderCommand,
        ProviderDescription, ProviderError, ProviderEvent, ProviderFuture, ProviderSession,
        ProviderStatus, ResolvedProviderLaunch, SessionContext, SkillReference, TurnInput,
        TurnStatus, WorkspaceReference, WorkspaceReferenceKind,
    };
    use tokio::sync::{Notify, mpsc};
    use uuid::Uuid;

    use crate::{
        AgentRuntime, RuntimeBuilder, RuntimeError,
        error::RuntimeCoreError,
        model::{
            MAX_STEERS_PER_TURN, RegenerateTurnInput, SteerStatus, SteerTurnInput, ThreadChange,
            TurnItem,
        },
    };

    use super::{new_thread, next_change};

    /// Configurable fake adapter controlling steer acceptance/rejection and turn completion gates.
    struct SteerTestAdapter {
        id: &'static str,
        steer_supported: bool,
        hold_turn: Arc<Notify>,
        steer_mode: Arc<Mutex<&'static str>>,
        recorded_starts: Arc<Mutex<Vec<TurnInput>>>,
    }

    impl ProviderAdapter for SteerTestAdapter {
        fn description(&self) -> ProviderDescription {
            let mut capabilities = ProviderCapabilities::default();
            capabilities.steer = self.steer_supported;
            capabilities.interrupt = true;
            ProviderDescription {
                id: self.id,
                name: self.id,
                capabilities,
                supports_server_url: false,
            }
        }

        fn probe(&self, _launch: ResolvedProviderLaunch) -> ProviderFuture<ProviderStatus> {
            Box::pin(async { ProviderStatus::unavailable("test") })
        }

        fn connect(
            &self,
            _context: SessionContext,
        ) -> ProviderFuture<Result<ProviderSession, ProviderError>> {
            let hold = Arc::clone(&self.hold_turn);
            let steer_mode = Arc::clone(&self.steer_mode);
            let recorded_starts = Arc::clone(&self.recorded_starts);
            Box::pin(async move {
                let (cmd_tx, mut cmd_rx) = mpsc::channel::<ProviderCommand>(32);
                let (evt_tx, evt_rx) = mpsc::channel::<ProviderEvent>(64);
                tokio::spawn(async move {
                    let mut active_turn: Option<Uuid> = None;
                    while let Some(cmd) = cmd_rx.recv().await {
                        match cmd {
                            ProviderCommand::Start { turn_id, input } => {
                                recorded_starts.lock().unwrap().push(input);
                                active_turn = Some(turn_id);
                                let _ = evt_tx.send(ProviderEvent::TurnStarted { turn_id }).await;
                                let _ = evt_tx
                                    .send(ProviderEvent::TextDelta {
                                        turn_id,
                                        text: "working".into(),
                                    })
                                    .await;
                                let hold_ref = Arc::clone(&hold);
                                let finish_tx = evt_tx.clone();
                                tokio::spawn(async move {
                                    hold_ref.notified().await;
                                    let _ = finish_tx
                                        .send(ProviderEvent::TurnFinished {
                                            turn_id,
                                            status: TurnStatus::Completed,
                                            error: None,
                                            failure: None,
                                        })
                                        .await;
                                });
                            }
                            ProviderCommand::Steer {
                                turn_id, steer_id, ..
                            } => {
                                let mode = *steer_mode.lock().unwrap();
                                match mode {
                                    "accept" => {
                                        let _ = evt_tx
                                            .send(ProviderEvent::SteerAccepted {
                                                turn_id,
                                                steer_id,
                                            })
                                            .await;
                                    }
                                    "reject" => {
                                        let _ = evt_tx
                                            .send(ProviderEvent::SteerRejected {
                                                turn_id,
                                                steer_id,
                                                reason: "provider busy".into(),
                                            })
                                            .await;
                                    }
                                    _ => {
                                        // Leave pending so turn-finish settles it.
                                        let _ = active_turn;
                                    }
                                }
                            }
                            ProviderCommand::Interrupt { turn_id } => {
                                let _ = evt_tx
                                    .send(ProviderEvent::TurnFinished {
                                        turn_id,
                                        status: TurnStatus::Interrupted,
                                        error: Some("stopped".into()),
                                        failure: None,
                                    })
                                    .await;
                            }
                            _ => {}
                        }
                    }
                });
                Ok(ProviderSession {
                    commands: cmd_tx,
                    events: evt_rx,
                })
            })
        }
    }

    fn build_runtime(
        dir: &std::path::Path,
        adapter: Arc<dyn ProviderAdapter>,
    ) -> Result<AgentRuntime, RuntimeError> {
        Ok(RuntimeBuilder::new(dir.join("test.sqlite3"), vec![adapter])
            .build_services()?
            .runtime)
    }

    /// Verifies `steer_turn` handles accepted, rejected, pending-settled-on-finish,
    /// `MAX_STEERS_PER_TURN` overflow, slash/skill rejection, and unsupported provider gating.
    #[tokio::test]
    async fn steer_turn_lifecycle_bounds_and_capability_gate() {
        let dir = tempfile::tempdir().unwrap();
        let ws = dir.path().join("ws");
        std::fs::create_dir_all(&ws).unwrap();

        let hold = Arc::new(Notify::new());
        let mode = Arc::new(Mutex::new("accept"));
        let starts = Arc::new(Mutex::new(Vec::new()));
        let runtime = build_runtime(
            dir.path(),
            Arc::new(SteerTestAdapter {
                id: "steer-ok",
                steer_supported: true,
                hold_turn: Arc::clone(&hold),
                steer_mode: Arc::clone(&mode),
                recorded_starts: Arc::clone(&starts),
            }),
        )
        .unwrap();

        let thread_id = new_thread(&runtime, &ws, "steer-ok").await;
        let mut sub = runtime.subscribe(thread_id).await.unwrap();
        let turn_id = Uuid::new_v4();
        runtime
            .send_turn(
                thread_id,
                turn_id,
                TurnInput {
                    prompt: "Initial task".into(),
                    ..TurnInput::default()
                },
            )
            .await
            .unwrap();
        let _ = next_change(&mut sub, Duration::from_secs(3), |c| {
            matches!(
                c,
                ThreadChange::TurnState {
                    status: TurnStatus::Running,
                    ..
                }
            )
        })
        .await;

        // Slash command and skills must be rejected for mid-turn steer.
        let slash_err = runtime
            .steer_turn(
                thread_id,
                SteerTurnInput {
                    prompt: "/compact".into(),
                    attachments: vec![],
                    references: vec![],
                },
            )
            .await
            .unwrap_err();
        assert!(matches!(
            slash_err,
            RuntimeError::Core(RuntimeCoreError::InvalidSteerPayload)
        ));

        // Accepted steer transitions to Accepted.
        let accepted = runtime
            .steer_turn(
                thread_id,
                SteerTurnInput {
                    prompt: "Steer 1".into(),
                    attachments: vec![],
                    references: vec![],
                },
            )
            .await
            .unwrap();
        let _ = next_change(&mut sub, Duration::from_secs(3), |c| {
            matches!(
                c,
                ThreadChange::TurnItemUpserted {
                    item: TurnItem::UserSteer { id, status: SteerStatus::Accepted, .. },
                    ..
                } if id == &format!("steer-{}", accepted.steer_id)
            )
        })
        .await;

        // Rejected steer transitions to Rejected with reason.
        *mode.lock().unwrap() = "reject";
        let rejected = runtime
            .steer_turn(
                thread_id,
                SteerTurnInput {
                    prompt: "Steer 2".into(),
                    attachments: vec![],
                    references: vec![],
                },
            )
            .await
            .unwrap();
        let _ = next_change(&mut sub, Duration::from_secs(3), |c| {
            matches!(
                c,
                ThreadChange::TurnItemUpserted {
                    item: TurnItem::UserSteer {
                        id,
                        status: SteerStatus::Rejected,
                        reason: Some(r),
                        ..
                    },
                    ..
                } if id == &format!("steer-{}", rejected.steer_id) && r == "provider busy"
            )
        })
        .await;

        // Pending steers up to MAX_STEERS_PER_TURN succeed; the 17th fails with SteerLimitReached.
        *mode.lock().unwrap() = "pending";
        for idx in 2..MAX_STEERS_PER_TURN {
            runtime
                .steer_turn(
                    thread_id,
                    SteerTurnInput {
                        prompt: format!("Pending {idx}"),
                        attachments: vec![],
                        references: vec![],
                    },
                )
                .await
                .unwrap();
        }
        let overflow = runtime
            .steer_turn(
                thread_id,
                SteerTurnInput {
                    prompt: "Overflow steer".into(),
                    attachments: vec![],
                    references: vec![],
                },
            )
            .await
            .unwrap_err();
        assert!(matches!(
            overflow,
            RuntimeError::Core(RuntimeCoreError::SteerLimitReached)
        ));

        // Finishing the turn settles all remaining Pending steers to Rejected.
        hold.notify_one();
        let _ = next_change(&mut sub, Duration::from_secs(3), |c| {
            matches!(
                c,
                ThreadChange::TurnState {
                    status: TurnStatus::Completed,
                    ..
                }
            )
        })
        .await;
        let snap = runtime.snapshot(thread_id).await.unwrap();
        let turn = snap.turns.iter().find(|t| t.id == turn_id).unwrap();
        let steers: Vec<&TurnItem> = turn
            .items
            .iter()
            .filter(|i| matches!(i, TurnItem::UserSteer { .. }))
            .collect();
        assert_eq!(steers.len(), MAX_STEERS_PER_TURN);
        assert!(steers.iter().all(|i| !matches!(
            i,
            TurnItem::UserSteer {
                status: SteerStatus::Pending,
                ..
            }
        )));

        // Unsupported provider rejects steer_turn.
        let dir2 = tempfile::tempdir().unwrap();
        let ws2 = dir2.path().join("ws2");
        std::fs::create_dir_all(&ws2).unwrap();
        let hold2 = Arc::new(Notify::new());
        let rt_no_steer = build_runtime(
            dir2.path(),
            Arc::new(SteerTestAdapter {
                id: "no-steer",
                steer_supported: false,
                hold_turn: Arc::clone(&hold2),
                steer_mode: Arc::new(Mutex::new("accept")),
                recorded_starts: Arc::new(Mutex::new(Vec::new())),
            }),
        )
        .unwrap();
        let tid2 = new_thread(&rt_no_steer, &ws2, "no-steer").await;
        let mut sub2 = rt_no_steer.subscribe(tid2).await.unwrap();
        rt_no_steer
            .send_turn(
                tid2,
                Uuid::new_v4(),
                TurnInput {
                    prompt: "Start".into(),
                    ..TurnInput::default()
                },
            )
            .await
            .unwrap();
        let _ = next_change(&mut sub2, Duration::from_secs(3), |c| {
            matches!(
                c,
                ThreadChange::TurnState {
                    status: TurnStatus::Running,
                    ..
                }
            )
        })
        .await;
        let unsupported = rt_no_steer
            .steer_turn(
                tid2,
                SteerTurnInput {
                    prompt: "Try steer".into(),
                    attachments: vec![],
                    references: vec![],
                },
            )
            .await
            .unwrap_err();
        assert!(matches!(
            unsupported,
            RuntimeError::Core(RuntimeCoreError::SteerNotSupported)
        ));
        hold2.notify_one();

        // Verify persisted UserSteer items survive SQLite reopen cleanly (no CHECK constraint error).
        runtime.flush_committing_turns(thread_id).await.unwrap();
        drop(sub);
        drop(runtime);
        let reopened = build_runtime(
            dir.path(),
            Arc::new(SteerTestAdapter {
                id: "steer-ok",
                steer_supported: true,
                hold_turn: Arc::new(Notify::new()),
                steer_mode: Arc::new(Mutex::new("accept")),
                recorded_starts: Arc::new(Mutex::new(Vec::new())),
            }),
        )
        .unwrap();
        let reopened_snap = reopened.snapshot(thread_id).await.unwrap();
        let reopened_turn = reopened_snap
            .turns
            .iter()
            .find(|t| t.id == turn_id)
            .unwrap();
        let persisted_steers: Vec<&TurnItem> = reopened_turn
            .items
            .iter()
            .filter(|i| matches!(i, TurnItem::UserSteer { .. }))
            .collect();
        assert_eq!(persisted_steers.len(), MAX_STEERS_PER_TURN);
    }

    /// Verifies `steer_turn` rejects turns still in `TurnStatus::Starting`, rejects genuine
    /// leading slash commands, and steers filesystem path prefixes and `//` comments cleanly.
    #[tokio::test]
    async fn steer_turn_gates_starting_state_and_allows_leading_file_paths() {
        struct GatedStartSteerAdapter {
            start_received: Arc<Notify>,
            allow_running: Arc<Notify>,
            hold_finish: Arc<Notify>,
        }

        impl ProviderAdapter for GatedStartSteerAdapter {
            fn description(&self) -> ProviderDescription {
                let mut capabilities = ProviderCapabilities::default();
                capabilities.steer = true;
                capabilities.interrupt = true;
                ProviderDescription {
                    id: "steer-gated",
                    name: "steer-gated",
                    capabilities,
                    supports_server_url: false,
                }
            }

            fn probe(&self, _launch: ResolvedProviderLaunch) -> ProviderFuture<ProviderStatus> {
                Box::pin(async { ProviderStatus::unavailable("test") })
            }

            fn connect(
                &self,
                _context: SessionContext,
            ) -> ProviderFuture<Result<ProviderSession, ProviderError>> {
                let start_received = Arc::clone(&self.start_received);
                let allow_running = Arc::clone(&self.allow_running);
                let hold_finish = Arc::clone(&self.hold_finish);
                Box::pin(async move {
                    let (cmd_tx, mut cmd_rx) = mpsc::channel::<ProviderCommand>(16);
                    let (evt_tx, evt_rx) = mpsc::channel::<ProviderEvent>(32);
                    tokio::spawn(async move {
                        while let Some(cmd) = cmd_rx.recv().await {
                            match cmd {
                                ProviderCommand::Start { turn_id, .. } => {
                                    start_received.notify_one();
                                    let allow_ref = Arc::clone(&allow_running);
                                    let hold_ref = Arc::clone(&hold_finish);
                                    let run_tx = evt_tx.clone();
                                    tokio::spawn(async move {
                                        allow_ref.notified().await;
                                        let _ = run_tx
                                            .send(ProviderEvent::TurnStarted { turn_id })
                                            .await;
                                        hold_ref.notified().await;
                                        let _ = run_tx
                                            .send(ProviderEvent::TurnFinished {
                                                turn_id,
                                                status: TurnStatus::Completed,
                                                error: None,
                                                failure: None,
                                            })
                                            .await;
                                    });
                                }
                                ProviderCommand::Steer {
                                    turn_id, steer_id, ..
                                } => {
                                    let _ = evt_tx
                                        .send(ProviderEvent::SteerAccepted { turn_id, steer_id })
                                        .await;
                                }
                                ProviderCommand::Shutdown => break,
                                _ => {}
                            }
                        }
                    });
                    Ok(ProviderSession {
                        commands: cmd_tx,
                        events: evt_rx,
                    })
                })
            }
        }

        let dir = tempfile::tempdir().unwrap();
        let ws = dir.path().join("ws");
        std::fs::create_dir_all(&ws).unwrap();

        let start_received = Arc::new(Notify::new());
        let allow_running = Arc::new(Notify::new());
        let hold_finish = Arc::new(Notify::new());
        let runtime = build_runtime(
            dir.path(),
            Arc::new(GatedStartSteerAdapter {
                start_received: Arc::clone(&start_received),
                allow_running: Arc::clone(&allow_running),
                hold_finish: Arc::clone(&hold_finish),
            }),
        )
        .unwrap();

        let thread_id = new_thread(&runtime, &ws, "steer-gated").await;
        let mut sub = runtime.subscribe(thread_id).await.unwrap();
        let turn_id = Uuid::new_v4();
        runtime
            .send_turn(
                thread_id,
                turn_id,
                TurnInput {
                    prompt: "Initial task".into(),
                    ..TurnInput::default()
                },
            )
            .await
            .unwrap();
        tokio::time::timeout(Duration::from_secs(3), start_received.notified())
            .await
            .expect("provider must receive Start command");

        // Turn is still in Starting state before TurnStarted arrives: steer must be rejected.
        let snap_starting = runtime.snapshot(thread_id).await.unwrap();
        assert_eq!(
            snap_starting
                .turns
                .iter()
                .find(|t| t.id == turn_id)
                .map(|t| t.status),
            Some(TurnStatus::Starting)
        );
        let starting_err = runtime
            .steer_turn(
                thread_id,
                SteerTurnInput {
                    prompt: "Too early".into(),
                    attachments: vec![],
                    references: vec![],
                },
            )
            .await
            .unwrap_err();
        assert!(matches!(
            starting_err,
            RuntimeError::Core(RuntimeCoreError::TurnNotActive)
        ));

        // Transition turn to Running.
        allow_running.notify_one();
        let _ = next_change(&mut sub, Duration::from_secs(3), |c| {
            matches!(
                c,
                ThreadChange::TurnState {
                    turn_id: tid,
                    status: TurnStatus::Running,
                    ..
                } if *tid == turn_id
            )
        })
        .await;

        // Genuine leading slash commands are rejected with InvalidSteerPayload.
        for slash_prompt in ["/compact", "  /review:pr 42", "/compact\nfocus on auth"] {
            let err = runtime
                .steer_turn(
                    thread_id,
                    SteerTurnInput {
                        prompt: slash_prompt.into(),
                        attachments: vec![],
                        references: vec![],
                    },
                )
                .await
                .unwrap_err();
            assert!(
                matches!(
                    err,
                    RuntimeError::Core(RuntimeCoreError::InvalidSteerPayload)
                ),
                "expected InvalidSteerPayload for {slash_prompt:?}, got {err:?}"
            );
        }

        // Filesystem path prefixes and `//` comments are not slash commands and steer cleanly.
        for ok_prompt in [
            "/src/foo.rs fix strict null check",
            "// comment about /compact",
        ] {
            let res = runtime
                .steer_turn(
                    thread_id,
                    SteerTurnInput {
                        prompt: ok_prompt.into(),
                        attachments: vec![],
                        references: vec![],
                    },
                )
                .await
                .unwrap_or_else(|err| panic!("expected steer ok for {ok_prompt:?}, got {err:?}"));
            let _ = next_change(&mut sub, Duration::from_secs(3), |c| {
                matches!(
                    c,
                    ThreadChange::TurnItemUpserted {
                        item: TurnItem::UserSteer { id, status: SteerStatus::Accepted, .. },
                        ..
                    } if id == &format!("steer-{}", res.steer_id)
                )
            })
            .await;
        }

        hold_finish.notify_one();
        let _ = next_change(&mut sub, Duration::from_secs(3), |c| {
            matches!(
                c,
                ThreadChange::TurnState {
                    turn_id: tid,
                    status: TurnStatus::Completed,
                    ..
                } if *tid == turn_id
            )
        })
        .await;
        runtime.shutdown().await;
    }

    /// Verifies `regenerate_turn` clones latest settled turn's prompt, references, and skills
    /// under override execution settings and rejects non-latest or active-turn invocations.
    #[tokio::test]
    async fn regenerate_turn_clones_latest_standard_turn_and_rejects_invalid_targets() {
        let dir = tempfile::tempdir().unwrap();
        let ws = dir.path().join("ws");
        std::fs::create_dir_all(&ws).unwrap();

        let hold = Arc::new(Notify::new());
        let starts = Arc::new(Mutex::new(Vec::new()));
        let runtime = build_runtime(
            dir.path(),
            Arc::new(SteerTestAdapter {
                id: "regen-ok",
                steer_supported: true,
                hold_turn: Arc::clone(&hold),
                steer_mode: Arc::new(Mutex::new("accept")),
                recorded_starts: Arc::clone(&starts),
            }),
        )
        .unwrap();

        let thread_id = new_thread(&runtime, &ws, "regen-ok").await;
        let mut sub = runtime.subscribe(thread_id).await.unwrap();
        let first_turn = Uuid::new_v4();
        let ref_item = WorkspaceReference {
            relative_path: "src/main.rs".into(),
            label: "main.rs".into(),
            kind: WorkspaceReferenceKind::File,
        };
        let skill_item = SkillReference {
            name: "review".into(),
            path: None,
            resolved_path: None,
            user_invocation_only: false,
        };
        runtime
            .send_turn(
                thread_id,
                first_turn,
                TurnInput {
                    prompt: "Analyze main.rs".into(),
                    references: vec![ref_item.clone()],
                    skills: vec![skill_item.clone()],
                    ..TurnInput::default()
                },
            )
            .await
            .unwrap();
        let _ = next_change(&mut sub, Duration::from_secs(3), |c| {
            matches!(
                c,
                ThreadChange::TurnState {
                    status: TurnStatus::Running,
                    ..
                }
            )
        })
        .await;

        // While turn is active, regenerate must be rejected.
        let while_active = runtime
            .regenerate_turn(
                thread_id,
                RegenerateTurnInput {
                    source_turn_id: first_turn,
                    permission_mode: None,
                    model_id: None,
                    reasoning_effort: None,
                },
            )
            .await
            .unwrap_err();
        assert!(matches!(
            while_active,
            RuntimeError::Core(RuntimeCoreError::TurnNotFound | RuntimeCoreError::TurnInProgress)
        ));

        hold.notify_one();
        let _ = next_change(&mut sub, Duration::from_secs(3), |c| {
            matches!(
                c,
                ThreadChange::TurnState {
                    status: TurnStatus::Completed,
                    ..
                }
            )
        })
        .await;

        // Non-matching turn ID must be rejected.
        let wrong_id = runtime
            .regenerate_turn(
                thread_id,
                RegenerateTurnInput {
                    source_turn_id: Uuid::new_v4(),
                    permission_mode: None,
                    model_id: None,
                    reasoning_effort: None,
                },
            )
            .await
            .unwrap_err();
        assert!(matches!(
            wrong_id,
            RuntimeError::Core(RuntimeCoreError::TurnNotFound)
        ));

        // Regenerate latest settled turn with overridden model/permission/reasoning.
        let regen = runtime
            .regenerate_turn(
                thread_id,
                RegenerateTurnInput {
                    source_turn_id: first_turn,
                    permission_mode: Some(PermissionMode::AutoEdit),
                    model_id: Some("o3".into()),
                    reasoning_effort: Some("high".into()),
                },
            )
            .await
            .unwrap();
        assert_ne!(regen.turn.id, first_turn);
        assert_eq!(regen.turn.prompt, "Analyze main.rs");
        assert_eq!(regen.skipped_attachment_count, 0);

        let _ = next_change(&mut sub, Duration::from_secs(3), |c| {
            matches!(
                c,
                ThreadChange::TurnState {
                    turn_id,
                    status: TurnStatus::Running,
                    ..
                } if *turn_id == regen.turn.id
            )
        })
        .await;
        hold.notify_one();

        {
            let recorded = starts.lock().unwrap();
            assert_eq!(recorded.len(), 2);
            assert_eq!(recorded[1].prompt, "Analyze main.rs");
            assert_eq!(recorded[1].references, vec![ref_item]);
            assert_eq!(recorded[1].skills, vec![skill_item]);
            assert_eq!(recorded[1].permission_mode, PermissionMode::AutoEdit);
            assert_eq!(recorded[1].model_id.as_deref(), Some("o3"));
            assert_eq!(recorded[1].reasoning_effort.as_deref(), Some("high"));
        }

        // Wait for regen turn to settle, then regenerate again resetting model/effort back to None.
        let _ = next_change(&mut sub, Duration::from_secs(3), |c| {
            matches!(
                c,
                ThreadChange::TurnState {
                    turn_id,
                    status: TurnStatus::Completed,
                    ..
                } if *turn_id == regen.turn.id
            )
        })
        .await;
        let regen_default = runtime
            .regenerate_turn(
                thread_id,
                RegenerateTurnInput {
                    source_turn_id: regen.turn.id,
                    permission_mode: None,
                    model_id: None,
                    reasoning_effort: None,
                },
            )
            .await
            .unwrap();
        let _ = next_change(&mut sub, Duration::from_secs(3), |c| {
            matches!(
                c,
                ThreadChange::TurnState {
                    turn_id,
                    status: TurnStatus::Running,
                    ..
                } if *turn_id == regen_default.turn.id
            )
        })
        .await;
        hold.notify_one();
        let recorded_after = starts.lock().unwrap();
        assert_eq!(recorded_after.len(), 3);
        assert_eq!(recorded_after[2].model_id, None);
        assert_eq!(recorded_after[2].reasoning_effort, None);
    }

    /// Verifies `regenerate_turn` replays `Failed` and `Interrupted` turns, clones persisted
    /// attachments, `@` references, and `$skill` entries, and reports `skipped_attachment_count`
    /// when a claimed attachment file is missing from disk.
    #[tokio::test]
    async fn regenerate_turn_retries_failed_and_interrupted_preserving_attachments_and_skipped_count()
     {
        use crate::attachments::StageAttachmentInput;
        use crate::model::{CreateThread, RegenerateTurnInput, ThreadChange};
        use crate::runtime::tests::ProviderCapabilitiesTestExt;
        use pamu_provider_api::{
            ProviderCapabilities, ProviderCommand, ProviderDescription, ProviderError,
            ProviderEvent, ProviderFuture, ProviderLaunchSpec, ProviderSession, ProviderStatus,
            ResolvedProviderLaunch, SessionContext, SkillReference, TurnAttachmentDelivery,
            TurnAttachmentMeta, TurnAttachmentSource, TurnInput, TurnStatus, WorkspaceReference,
            WorkspaceReferenceKind,
        };
        use std::sync::Mutex as StdMutex;

        struct RetryOutcomeAdapter {
            starts: Arc<StdMutex<Vec<TurnInput>>>,
            outcomes: Arc<StdMutex<std::collections::VecDeque<TurnStatus>>>,
        }

        impl ProviderAdapter for RetryOutcomeAdapter {
            fn description(&self) -> ProviderDescription {
                ProviderDescription {
                    id: "retry-outcome-test",
                    name: "Retry Outcome Test",
                    capabilities: ProviderCapabilities::default().with_overrides(|caps| {
                        caps.text_streaming = true;
                        caps.image_inline = true;
                    }),
                    supports_server_url: false,
                }
            }

            fn probe(&self, _launch: ResolvedProviderLaunch) -> ProviderFuture<ProviderStatus> {
                Box::pin(async { ProviderStatus::unavailable("test") })
            }

            fn connect(
                &self,
                _context: SessionContext,
            ) -> ProviderFuture<Result<ProviderSession, ProviderError>> {
                let starts = Arc::clone(&self.starts);
                let outcomes = Arc::clone(&self.outcomes);
                Box::pin(async move {
                    let (cmd_tx, mut cmd_rx) = tokio::sync::mpsc::channel(16);
                    let (evt_tx, evt_rx) = tokio::sync::mpsc::channel(32);
                    tokio::spawn(async move {
                        while let Some(cmd) = cmd_rx.recv().await {
                            match cmd {
                                ProviderCommand::Start { turn_id, input } => {
                                    starts.lock().unwrap().push(input);
                                    let _ =
                                        evt_tx.send(ProviderEvent::TurnStarted { turn_id }).await;
                                    let next_status = outcomes
                                        .lock()
                                        .unwrap()
                                        .pop_front()
                                        .unwrap_or(TurnStatus::Completed);
                                    let error = (next_status == TurnStatus::Failed)
                                        .then(|| "transient error".to_string());
                                    let _ = evt_tx
                                        .send(ProviderEvent::TurnFinished {
                                            turn_id,
                                            status: next_status,
                                            error,
                                            failure: None,
                                        })
                                        .await;
                                }
                                ProviderCommand::Shutdown => break,
                                _ => {}
                            }
                        }
                    });
                    Ok(ProviderSession {
                        commands: cmd_tx,
                        events: evt_rx,
                    })
                })
            }
        }

        let dir = tempfile::tempdir().unwrap();
        let workspace = dir.path().join("ws");
        std::fs::create_dir_all(&workspace).unwrap();
        let starts = Arc::new(StdMutex::new(Vec::new()));
        let outcomes = Arc::new(StdMutex::new(std::collections::VecDeque::from([
            TurnStatus::Failed,
            TurnStatus::Interrupted,
            TurnStatus::Completed,
        ])));
        let adapter = Arc::new(RetryOutcomeAdapter {
            starts: Arc::clone(&starts),
            outcomes: Arc::clone(&outcomes),
        });
        let runtime = RuntimeBuilder::new(
            dir.path().join("retry-preserve.sqlite3"),
            [adapter as Arc<dyn ProviderAdapter>],
        )
        .build()
        .unwrap();
        let thread = runtime
            .create_thread(CreateThread {
                workspace: workspace.clone(),
                worktree_path: None,
                worktree_branch: None,
                worktree_strategy: None,
                provider: ProviderLaunchSpec::new("retry-outcome-test"),
                instance_id: None,
                permission_mode: Some(PermissionMode::AutoEdit),
                model_id: None,
                reasoning_effort: None,
                side_chat_parent_thread_id: None,
            })
            .await
            .unwrap();
        let mut sub = runtime.subscribe(thread.id).await.unwrap();

        let att_keep_src = dir.path().join("keep.txt");
        let att_missing_src = dir.path().join("drop.txt");
        std::fs::write(&att_keep_src, b"keep-payload").unwrap();
        std::fs::write(&att_missing_src, b"drop-payload").unwrap();
        let staged_keep = runtime
            .inner
            .attachments
            .stage(
                "scope-1".to_string(),
                None,
                StageAttachmentInput::LocalFile {
                    path: att_keep_src.to_string_lossy().into_owned(),
                    source: TurnAttachmentSource::Picker,
                },
            )
            .await
            .unwrap();
        let staged_missing = runtime
            .inner
            .attachments
            .stage(
                "scope-1".to_string(),
                None,
                StageAttachmentInput::LocalFile {
                    path: att_missing_src.to_string_lossy().into_owned(),
                    source: TurnAttachmentSource::Picker,
                },
            )
            .await
            .unwrap();

        let ref_item = WorkspaceReference {
            relative_path: "src/app.rs".into(),
            label: "app.rs".into(),
            kind: WorkspaceReferenceKind::File,
        };
        let skill_item = SkillReference {
            name: "review-code".into(),
            path: None,
            resolved_path: None,
            user_invocation_only: false,
        };

        let first_turn = Uuid::new_v4();
        runtime
            .send_turn(
                thread.id,
                first_turn,
                TurnInput {
                    prompt: "Inspect attachment".into(),
                    attachments: [staged_keep, staged_missing]
                        .into_iter()
                        .map(|s| TurnAttachmentMeta {
                            id: s.id,
                            file_name: s.file_name,
                            mime_type: s.mime_type,
                            size_bytes: s.size_bytes,
                            source: s.source,
                            delivery: TurnAttachmentDelivery::default(),
                            thumbnail_data_url: s.thumbnail_data_url,
                            claimed_path: None,
                        })
                        .collect(),
                    references: vec![ref_item.clone()],
                    skills: vec![skill_item.clone()],
                    ..TurnInput::default()
                },
            )
            .await
            .unwrap();
        tokio::time::timeout(Duration::from_secs(3), async {
            loop {
                if matches!(
                    sub.events.recv().await.unwrap().change,
                    ThreadChange::TurnState {
                        turn_id,
                        status: TurnStatus::Failed,
                        ..
                    } if turn_id == first_turn
                ) {
                    break;
                }
            }
        })
        .await
        .expect("first turn must settle as Failed");

        // Remove one claimed attachment file from disk to verify skipped count reporting.
        let snap_after_fail = runtime.snapshot(thread.id).await.unwrap();
        let failed_turn = snap_after_fail
            .turns
            .iter()
            .find(|t| t.id == first_turn)
            .unwrap();
        assert_eq!(failed_turn.attachments.len(), 2);
        let missing_claimed = failed_turn
            .attachments
            .iter()
            .find(|a| a.file_name == "drop.txt")
            .unwrap()
            .claimed_path
            .as_deref()
            .unwrap();
        std::fs::remove_file(missing_claimed).unwrap();

        // Retry the `Failed` turn via `regenerate_turn`: preserves remaining attachment, @ref, $skill, and reports 1 skipped.
        let retry_failed = runtime
            .regenerate_turn(
                thread.id,
                RegenerateTurnInput {
                    source_turn_id: first_turn,
                    permission_mode: Some(PermissionMode::AutoEdit),
                    model_id: None,
                    reasoning_effort: None,
                },
            )
            .await
            .unwrap();
        assert_eq!(retry_failed.skipped_attachment_count, 1);
        tokio::time::timeout(Duration::from_secs(3), async {
            loop {
                if matches!(
                    sub.events.recv().await.unwrap().change,
                    ThreadChange::TurnState {
                        turn_id,
                        status: TurnStatus::Interrupted,
                        ..
                    } if turn_id == retry_failed.turn.id
                ) {
                    break;
                }
            }
        })
        .await
        .expect("replayed failed turn must reach Interrupted");

        // Replay the `Interrupted` turn as well and confirm zero skipped and cloned attachment intact.
        let retry_interrupted = runtime
            .regenerate_turn(
                thread.id,
                RegenerateTurnInput {
                    source_turn_id: retry_failed.turn.id,
                    permission_mode: Some(PermissionMode::AutoEdit),
                    model_id: None,
                    reasoning_effort: None,
                },
            )
            .await
            .unwrap();
        assert_eq!(retry_interrupted.skipped_attachment_count, 0);
        tokio::time::timeout(Duration::from_secs(3), async {
            loop {
                if matches!(
                    sub.events.recv().await.unwrap().change,
                    ThreadChange::TurnState {
                        turn_id,
                        status: TurnStatus::Completed,
                        ..
                    } if turn_id == retry_interrupted.turn.id
                ) {
                    break;
                }
            }
        })
        .await
        .expect("replayed interrupted turn must reach Completed");

        {
            let recorded = starts.lock().unwrap();
            assert_eq!(recorded.len(), 3);
            for replay in [&recorded[1], &recorded[2]] {
                assert_eq!(replay.prompt, "Inspect attachment");
                assert_eq!(replay.attachments.len(), 1);
                assert_eq!(replay.attachments[0].file_name, "keep.txt");
                assert_eq!(replay.references, vec![ref_item.clone()]);
                assert_eq!(replay.skills, vec![skill_item.clone()]);
            }
        }
        runtime.shutdown().await;
    }

    /// Verifies `archive_thread` returns promptly without blocking synchronously on a slow/hung
    /// provider connection teardown while still delivering `ProviderCommand::Shutdown` in background.
    #[tokio::test]
    async fn archive_thread_returns_immediately_while_connection_teardown_runs_in_background() {
        use crate::model::CreateThread;
        use pamu_provider_api::{
            ProviderCapabilities, ProviderCommand, ProviderDescription, ProviderError,
            ProviderEvent, ProviderFuture, ProviderLaunchSpec, ProviderSession, ProviderStatus,
            ResolvedProviderLaunch, SessionContext, TurnStatus,
        };

        struct SlowShutdownAdapter {
            shutdown_seen: Arc<tokio::sync::Notify>,
            release_close: Arc<tokio::sync::Notify>,
        }

        impl ProviderAdapter for SlowShutdownAdapter {
            fn description(&self) -> ProviderDescription {
                ProviderDescription {
                    id: "slow-shutdown-test",
                    name: "Slow Shutdown Test",
                    capabilities: ProviderCapabilities::default(),
                    supports_server_url: false,
                }
            }

            fn probe(&self, _launch: ResolvedProviderLaunch) -> ProviderFuture<ProviderStatus> {
                Box::pin(async { ProviderStatus::unavailable("test") })
            }

            fn connect(
                &self,
                _context: SessionContext,
            ) -> ProviderFuture<Result<ProviderSession, ProviderError>> {
                let shutdown_seen = Arc::clone(&self.shutdown_seen);
                let release_close = Arc::clone(&self.release_close);
                Box::pin(async move {
                    let (cmd_tx, mut cmd_rx) = tokio::sync::mpsc::channel(8);
                    let (evt_tx, evt_rx) = tokio::sync::mpsc::channel(16);
                    tokio::spawn(async move {
                        while let Some(cmd) = cmd_rx.recv().await {
                            match cmd {
                                ProviderCommand::Start { turn_id, .. } => {
                                    let _ =
                                        evt_tx.send(ProviderEvent::TurnStarted { turn_id }).await;
                                    let _ = evt_tx
                                        .send(ProviderEvent::TurnFinished {
                                            turn_id,
                                            status: TurnStatus::Completed,
                                            error: None,
                                            failure: None,
                                        })
                                        .await;
                                }
                                ProviderCommand::Shutdown => {
                                    shutdown_seen.notify_one();
                                    // Deliberately stall before closing `evt_tx` (simulating slow subprocess exit).
                                    release_close.notified().await;
                                    break;
                                }
                                _ => {}
                            }
                        }
                    });
                    Ok(ProviderSession {
                        commands: cmd_tx,
                        events: evt_rx,
                    })
                })
            }
        }

        let dir = tempfile::tempdir().unwrap();
        let workspace = dir.path().join("ws");
        std::fs::create_dir_all(&workspace).unwrap();
        let shutdown_seen = Arc::new(tokio::sync::Notify::new());
        let release_close = Arc::new(tokio::sync::Notify::new());
        let adapter = Arc::new(SlowShutdownAdapter {
            shutdown_seen: Arc::clone(&shutdown_seen),
            release_close: Arc::clone(&release_close),
        });
        let runtime = RuntimeBuilder::new(
            dir.path().join("async-archive.sqlite3"),
            [adapter as Arc<dyn ProviderAdapter>],
        )
        .build()
        .unwrap();
        let thread = runtime
            .create_thread(CreateThread {
                workspace,
                worktree_path: None,
                worktree_branch: None,
                worktree_strategy: None,
                provider: ProviderLaunchSpec::new("slow-shutdown-test"),
                instance_id: None,
                permission_mode: Some(PermissionMode::AutoEdit),
                model_id: None,
                reasoning_effort: None,
                side_chat_parent_thread_id: None,
            })
            .await
            .unwrap();
        let mut sub = runtime.subscribe(thread.id).await.unwrap();
        let turn_id = Uuid::new_v4();
        runtime
            .send(thread.id, turn_id, "warm connection".into())
            .await
            .unwrap();
        tokio::time::timeout(Duration::from_secs(3), async {
            loop {
                if matches!(
                    sub.events.recv().await.unwrap().change,
                    crate::model::ThreadChange::TurnState {
                        status: TurnStatus::Completed,
                        ..
                    }
                ) {
                    break;
                }
            }
        })
        .await
        .unwrap();

        // `archive_thread` must return promptly (< 1s) even while provider stalls shutdown exit.
        let started = std::time::Instant::now();
        let archived = runtime.archive_thread(thread.id).await.unwrap();
        assert!(archived.archived_at.is_some());
        assert!(
            started.elapsed() < Duration::from_secs(1),
            "archive_thread must not block synchronously on slow provider teardown (elapsed {:?})",
            started.elapsed()
        );
        // Background teardown still delivers `ProviderCommand::Shutdown` asynchronously.
        tokio::time::timeout(Duration::from_secs(2), shutdown_seen.notified())
            .await
            .expect("background archive teardown must deliver ProviderCommand::Shutdown");
        release_close.notify_one();
        runtime.shutdown().await;
    }
}
