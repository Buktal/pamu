//! Integration tests for multi-instance provider resolution, deleted/disabled instance
//! handling, catalog cache isolation across instances/config fingerprints, runtime secret
//! redaction, and dynamic `CapabilitiesUpdated` broadcasts.

use crate::common;
use crate::common::ProviderCapabilitiesTestExt;

use std::{
    collections::HashMap,
    path::PathBuf,
    sync::{
        Arc, Mutex,
        atomic::{AtomicUsize, Ordering},
    },
    time::Duration,
};

use common::{next_change, wait_turn_terminal};
use pamu_agent_runtime::{
    AgentRuntime, RuntimeError,
    export::ThreadExportFormat,
    model::{CreateThread, ThreadChange},
};
use pamu_provider_api::{
    ClaudeInstanceConfig, ModelInfo, ProviderAccentColor, ProviderAdapter, ProviderAuthStatus,
    ProviderCapabilities, ProviderCatalog, ProviderCommand, ProviderConfig, ProviderDescription,
    ProviderEvent, ProviderFuture, ProviderInstanceConfig, ProviderInstanceResolver, ProviderKind,
    ProviderLaunchSpec, ProviderSession, ProviderStatus, ResolvedProviderInstance,
    ResolvedRuntimeContext, SessionContext, TurnStatus, compute_config_fingerprint,
};
use tokio::sync::mpsc;
use uuid::Uuid;

/// In-memory `ProviderInstanceResolver` allowing tests to mutate, disable, or delete instances live.
struct MemoryInstanceResolver {
    data_dir: PathBuf,
    instances: Mutex<HashMap<String, (ProviderInstanceConfig, Option<String>)>>,
}

impl MemoryInstanceResolver {
    /// Creates an empty in-memory resolver backed by `data_dir`.
    fn new(data_dir: PathBuf) -> Self {
        Self {
            data_dir,
            instances: Mutex::new(HashMap::new()),
        }
    }

    /// Inserts or replaces an instance along with an optional runtime secret value.
    fn upsert(&self, config: ProviderInstanceConfig, api_key: Option<String>) {
        self.instances
            .lock()
            .unwrap()
            .insert(config.id.clone(), (config, api_key));
    }

    /// Removes an instance to simulate user deletion after threads were already created.
    fn delete(&self, instance_id: &str) {
        self.instances.lock().unwrap().remove(instance_id);
    }
}

impl ProviderInstanceResolver for MemoryInstanceResolver {
    /// Resolves `instance_id` into secret-free and hydrated runtime settings with `data_dir`.
    fn resolve(
        &self,
        instance_id: &str,
    ) -> Result<ResolvedProviderInstance, pamu_provider_api::InstanceResolveError> {
        let guard = self.instances.lock().unwrap();
        let (instance, api_key) = guard.get(instance_id).ok_or_else(|| {
            pamu_provider_api::InstanceResolveError::NotFound(format!(
                "Provider instance '{instance_id}' not found"
            ))
        })?;
        let fingerprint = compute_config_fingerprint(
            instance.provider_kind,
            &instance.config,
            &instance.environment,
        );
        let sanitized_spec = ProviderLaunchSpec {
            provider: instance.provider_kind.as_str().to_string(),
            instance_id: Some(instance.id.clone()),
            executable_path: instance.config.binary_or_command_path().map(PathBuf::from),
            server_url: instance.config.server_url().map(ToOwned::to_owned),
            provider_config: Some(instance.config.clone()),
        };
        let runtime_launch = pamu_provider_api::ResolvedProviderLaunch {
            spec: sanitized_spec.clone(),
            runtime: ResolvedRuntimeContext {
                environment: Vec::new(),
                server_password: None,
                api_key: api_key.clone(),
                data_dir: Some(self.data_dir.clone()),
                config_fingerprint: Some(fingerprint),
                secret_values: api_key.clone().into_iter().collect(),
                acp_registry_launch: None,
            },
        };
        Ok(ResolvedProviderInstance {
            instance_id: instance.id.clone(),
            display_name: instance.display_name.clone(),
            accent_color: instance.accent_color,
            enabled: instance.enabled,
            sanitized_spec,
            runtime_launch,
        })
    }

    /// Returns whether `instance_id` currently exists in the in-memory store.
    fn exists(&self, instance_id: &str) -> bool {
        self.instances.lock().unwrap().contains_key(instance_id)
    }
}

/// Deterministic fixture adapter exercising `CapabilitiesUpdated`, secret leakage scrubbing,
/// and per-instance catalog probe counting.
struct MultiInstanceFixtureAdapter {
    catalog_probes: AtomicUsize,
    seen_data_dirs: Mutex<Vec<Option<PathBuf>>>,
}

impl MultiInstanceFixtureAdapter {
    /// Creates a new fixture adapter registered under the `"claude"` driver ID.
    fn new() -> Self {
        Self {
            catalog_probes: AtomicUsize::new(0),
            seen_data_dirs: Mutex::new(Vec::new()),
        }
    }

    /// Returns how many times `list_catalog` was invoked.
    fn catalog_probe_count(&self) -> usize {
        self.catalog_probes.load(Ordering::SeqCst)
    }
}

impl ProviderAdapter for MultiInstanceFixtureAdapter {
    fn description(&self) -> ProviderDescription {
        ProviderDescription {
            id: "claude",
            name: "Claude Code",
            supports_server_url: false,
            capabilities: ProviderCapabilities::default().with_overrides(|caps| {
                caps.text_streaming = true;
                caps.interrupt = true;
                caps.resume = true;
                caps.tool_progress = true;
            }),
        }
    }

    fn probe(
        &self,
        settings: pamu_provider_api::ResolvedProviderLaunch,
    ) -> ProviderFuture<ProviderStatus> {
        self.seen_data_dirs
            .lock()
            .unwrap()
            .push(settings.runtime.data_dir.clone());
        Box::pin(async move {
            ProviderStatus::available(
                "1.0.0",
                settings.spec.executable_path,
                ProviderAuthStatus::Authenticated {
                    label: Some("Fixture".into()),
                    account: None,
                },
            )
        })
    }

    fn list_catalog(
        &self,
        _workspace: PathBuf,
        settings: pamu_provider_api::ResolvedProviderLaunch,
    ) -> ProviderFuture<Result<ProviderCatalog, pamu_provider_api::ProviderError>> {
        let count = self.catalog_probes.fetch_add(1, Ordering::SeqCst) + 1;
        let instance_id = settings.effective_instance_id().to_string();
        Box::pin(async move {
            Ok(ProviderCatalog {
                models: vec![ModelInfo {
                    id: format!("{instance_id}-model-{count}"),
                    display_name: format!("Model {count} for {instance_id}"),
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
        context: SessionContext,
    ) -> ProviderFuture<Result<ProviderSession, pamu_provider_api::ProviderError>> {
        let secret = context.launch.runtime.api_key.clone();
        self.seen_data_dirs
            .lock()
            .unwrap()
            .push(context.launch.runtime.data_dir.clone());
        Box::pin(async move {
            let (commands, mut input) = mpsc::channel(16);
            let (output, events) = mpsc::channel(32);
            tokio::spawn(async move {
                // Emit dynamic CapabilitiesUpdated right after connecting.
                let negotiated = ProviderCapabilities::default().with_overrides(|caps| {
                    caps.text_streaming = true;
                    caps.tool_progress = true;
                    caps.slash_commands = true;
                });
                let _ = output
                    .send(ProviderEvent::CapabilitiesUpdated {
                        capabilities: negotiated,
                    })
                    .await;

                while let Some(command) = input.recv().await {
                    match command {
                        ProviderCommand::Start { turn_id, input } => {
                            let _ = output.send(ProviderEvent::TurnStarted { turn_id }).await;
                            if input.prompt == "leak-secret" {
                                let leaked = secret.clone().unwrap_or_default();
                                let _ = output
                                    .send(ProviderEvent::TurnFinished {
                                        turn_id,
                                        status: TurnStatus::Failed,
                                        error: Some(format!("upstream rejected key {leaked}")),
                                        failure: None,
                                    })
                                    .await;
                                continue;
                            }
                            let _ = output
                                .send(ProviderEvent::TextDelta {
                                    turn_id,
                                    text: format!("ok:{}", input.prompt),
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

/// Helper building a `ProviderInstanceConfig` for the Claude driver.
fn claude_instance(
    id: &str,
    display_name: &str,
    accent: ProviderAccentColor,
    home_path: Option<&str>,
    enabled: bool,
) -> ProviderInstanceConfig {
    ProviderInstanceConfig {
        id: id.into(),
        provider_kind: ProviderKind::Claude,
        display_name: display_name.into(),
        accent_color: Some(accent),
        enabled,
        builtin_default: false,
        environment: Vec::new(),
        config: ProviderConfig::Claude(ClaudeInstanceConfig {
            home_path: home_path.map(ToOwned::to_owned),
            ..ClaudeInstanceConfig::default()
        }),
        hidden_models: Vec::new(),
        favorite_models: Vec::new(),
        cost_multiplier_bps: None,
        last_permission_mode: None,
        last_model_id: None,
        last_reasoning_effort: None,
    }
}

/// Verifies deleted-instance threads stay readable across all read APIs while rejecting new turns,
/// disabled instances reject both thread creation and sends, runtime secrets are scrubbed from
/// errors, and dynamic `CapabilitiesUpdated` events populate `ThreadSnapshot.capabilities`.
#[tokio::test]
async fn deleted_instance_threads_stay_readable_secrets_are_scrubbed_and_capabilities_update() {
    let dir = tempfile::tempdir().unwrap();
    let ws = dir.path().join("workspace");
    std::fs::create_dir_all(&ws).unwrap();
    let db = dir.path().join("runtime.sqlite3");

    let resolver = Arc::new(MemoryInstanceResolver::new(dir.path().to_path_buf()));
    let secret_value = "pamu-super-secret-token-991188";
    resolver.upsert(
        claude_instance(
            "claude-work",
            "Claude Work",
            ProviderAccentColor::Emerald,
            Some("https://work.example/api"),
            true,
        ),
        Some(secret_value.into()),
    );

    let adapter = Arc::new(MultiInstanceFixtureAdapter::new());
    let runtime =
        pamu_agent_runtime::RuntimeBuilder::new(&db, [adapter.clone() as Arc<dyn ProviderAdapter>])
            .instance_resolver(resolver.clone())
            .build()
            .unwrap();

    // 1. Create thread bound to `claude-work` and verify snapshot fields & zero leaked secrets.
    let thread = runtime
        .create_thread(CreateThread {
            workspace: ws.clone(),
            worktree_path: None,
            worktree_branch: None,
            worktree_strategy: None,
            provider: ProviderLaunchSpec::new("claude"),
            instance_id: Some("claude-work".into()),
            permission_mode: None,
            model_id: None,
            reasoning_effort: None,
            side_chat_parent_thread_id: None,
        })
        .await
        .unwrap();
    assert_eq!(thread.instance_id, "claude-work");
    assert_eq!(thread.instance_display_name.as_deref(), Some("Claude Work"));
    assert_eq!(
        thread.instance_accent_color,
        Some(ProviderAccentColor::Emerald)
    );
    assert!(!thread.instance_deleted);
    assert_eq!(thread.provider.provider, "claude");

    let mut sub = runtime.subscribe(thread.id).await.unwrap();

    // 2. Send a normal turn and verify dynamic CapabilitiesUpdated reached snapshot & subscribers.
    let turn1 = Uuid::new_v4();
    runtime
        .send(thread.id, turn1, "hello".into())
        .await
        .unwrap();
    let cap_change = next_change(&mut sub, Duration::from_secs(5), |change| {
        matches!(change, ThreadChange::CapabilitiesUpdated { .. })
    })
    .await;
    assert!(matches!(
        cap_change,
        ThreadChange::CapabilitiesUpdated { capabilities } if capabilities.slash_commands && capabilities.tool_progress
    ));
    assert_eq!(
        wait_turn_terminal(&runtime, thread.id, turn1).await,
        TurnStatus::Completed
    );
    let snap = runtime.snapshot(thread.id).await.unwrap();
    assert!(snap.capabilities.as_ref().is_some_and(|c| c.slash_commands));
    assert!(
        adapter
            .seen_data_dirs
            .lock()
            .unwrap()
            .iter()
            .any(|d| d.as_deref() == Some(dir.path()))
    );

    // 3. Adapter reflecting the runtime API key in an error must be scrubbed to [REDACTED].
    let turn2 = Uuid::new_v4();
    runtime
        .send(thread.id, turn2, "leak-secret".into())
        .await
        .unwrap();
    assert_eq!(
        wait_turn_terminal(&runtime, thread.id, turn2).await,
        TurnStatus::Failed
    );
    let after_fail = runtime.snapshot(thread.id).await.unwrap();
    let failed_turn = after_fail.turns.iter().find(|t| t.id == turn2).unwrap();
    assert!(
        !failed_turn
            .error
            .as_deref()
            .unwrap_or("")
            .contains(secret_value)
    );
    assert!(
        failed_turn
            .error
            .as_deref()
            .unwrap_or("")
            .contains("[REDACTED]")
    );
    assert!(
        !failed_turn
            .failure
            .as_ref()
            .unwrap()
            .summary
            .contains(secret_value)
    );

    // 4. Disable the instance -> send_turn and create_thread both fail with ProviderInstanceDisabled.
    resolver.upsert(
        claude_instance(
            "claude-work",
            "Claude Work",
            ProviderAccentColor::Emerald,
            Some("https://work.example/api"),
            false,
        ),
        Some(secret_value.into()),
    );
    assert!(matches!(
        runtime
            .send(thread.id, Uuid::new_v4(), "blocked".into())
            .await,
        Err(RuntimeError::Core(
            pamu_agent_runtime::RuntimeCoreError::ProviderInstanceDisabled(_),
        ))
    ));
    assert!(matches!(
        runtime
            .create_thread(CreateThread {
                workspace: ws.clone(),
                worktree_path: None,
                worktree_branch: None,
                worktree_strategy: None,
                provider: ProviderLaunchSpec::new("claude"),
                instance_id: Some("claude-work".into()),
                permission_mode: None,
                model_id: None,
                reasoning_effort: None,
                side_chat_parent_thread_id: None,
            })
            .await,
        Err(RuntimeError::Core(
            pamu_agent_runtime::RuntimeCoreError::ProviderInstanceDisabled(_),
        ))
    ));

    // 5. Delete the instance -> history remains readable with `instance_deleted == true`, while send fails cleanly.
    resolver.delete("claude-work");
    let listed = runtime.threads().await.unwrap();
    let listed_thread = listed.iter().find(|t| t.id == thread.id).unwrap();
    assert!(listed_thread.instance_deleted);
    assert_eq!(
        listed_thread.instance_display_name.as_deref(),
        Some("Claude Work")
    );
    assert_eq!(
        listed_thread.instance_accent_color,
        Some(ProviderAccentColor::Emerald)
    );

    let deleted_snap = runtime.snapshot(thread.id).await.unwrap();
    assert!(deleted_snap.thread.instance_deleted);
    assert_eq!(deleted_snap.turns.len(), 2);

    let exported = runtime
        .export_thread_content(thread.id, ThreadExportFormat::Markdown)
        .await
        .unwrap();
    assert!(exported.content.contains("ok:hello"));
    assert!(!exported.content.contains(secret_value));

    assert!(matches!(
        runtime
            .send(thread.id, Uuid::new_v4(), "cannot send".into())
            .await,
        Err(RuntimeError::Core(
            pamu_agent_runtime::RuntimeCoreError::ProviderInstanceDeleted(_),
        ))
    ));

    runtime.shutdown().await;
}

/// Verifies catalog cache keys isolate two instances of the same driver and invalidate on config edits.
#[tokio::test]
async fn catalog_cache_isolates_instances_and_invalidates_on_config_fingerprint_change() {
    let dir = tempfile::tempdir().unwrap();
    let ws = dir.path().join("workspace");
    std::fs::create_dir_all(&ws).unwrap();
    let db = dir.path().join("runtime.sqlite3");

    let resolver = Arc::new(MemoryInstanceResolver::new(dir.path().to_path_buf()));
    resolver.upsert(
        claude_instance(
            "claude-a",
            "Claude A",
            ProviderAccentColor::Blue,
            Some("https://a.example"),
            true,
        ),
        None,
    );
    resolver.upsert(
        claude_instance(
            "claude-b",
            "Claude B",
            ProviderAccentColor::Amber,
            Some("https://b.example"),
            true,
        ),
        None,
    );

    let adapter = Arc::new(MultiInstanceFixtureAdapter::new());
    let runtime =
        pamu_agent_runtime::RuntimeBuilder::new(&db, [adapter.clone() as Arc<dyn ProviderAdapter>])
            .instance_resolver(resolver.clone())
            .build()
            .unwrap();

    // First query for instance A and instance B must each trigger a separate probe.
    let cat_a = runtime
        .list_instance_catalog("claude-a", ws.clone(), false)
        .await
        .unwrap();
    let cat_b = runtime
        .list_instance_catalog("claude-b", ws.clone(), false)
        .await
        .unwrap();
    assert_eq!(adapter.catalog_probe_count(), 2);
    assert_eq!(cat_a.models[0].id, "claude-a-model-1");
    assert_eq!(cat_b.models[0].id, "claude-b-model-2");

    // Repeated query for instance A hits cache without re-probing.
    let cat_a_cached = runtime
        .list_instance_catalog("claude-a", ws.clone(), false)
        .await
        .unwrap();
    assert_eq!(adapter.catalog_probe_count(), 2);
    assert_eq!(cat_a_cached.models[0].id, "claude-a-model-1");

    // Editing instance A's driver config changes its fingerprint -> cache miss triggers fresh probe.
    resolver.upsert(
        claude_instance(
            "claude-a",
            "Claude A",
            ProviderAccentColor::Blue,
            Some("https://a-v2.example"),
            true,
        ),
        None,
    );
    let cat_a_updated = runtime
        .list_instance_catalog("claude-a", ws.clone(), false)
        .await
        .unwrap();
    assert_eq!(adapter.catalog_probe_count(), 3);
    assert_eq!(cat_a_updated.models[0].id, "claude-a-model-3");

    runtime.shutdown().await;
}

/// Verifies `AgentRuntime::open` wires `DefaultProviderInstanceResolver` so `probe_instance`
/// and `list_instance_catalog` resolve registered provider IDs and reject unknown IDs cleanly.
#[tokio::test]
async fn default_runtime_resolves_registered_providers_via_default_instance_resolver() {
    let dir = tempfile::tempdir().unwrap();
    let ws = dir.path().join("workspace");
    std::fs::create_dir_all(&ws).unwrap();
    let db = dir.path().join("runtime.sqlite3");

    let adapter = Arc::new(MultiInstanceFixtureAdapter::new());
    let runtime =
        pamu_agent_runtime::RuntimeBuilder::new(&db, [adapter.clone() as Arc<dyn ProviderAdapter>])
            .build()
            .unwrap();

    assert!(matches!(
        runtime.probe_instance("claude", false).await.unwrap(),
        ProviderStatus::Available { .. }
    ));
    let catalog = runtime
        .list_instance_catalog("claude", ws.clone(), false)
        .await
        .unwrap();
    assert_eq!(catalog.models[0].id, "claude-model-1");
    assert_eq!(adapter.catalog_probe_count(), 1);

    assert!(matches!(
        runtime.probe_instance("missing-instance", false).await,
        Err(RuntimeError::Core(
            pamu_agent_runtime::RuntimeCoreError::ProviderInstanceNotFound(id),
        )) if id == "missing-instance"
    ));
    assert!(matches!(
        runtime
            .list_instance_catalog("missing-instance", ws, false)
            .await,
        Err(RuntimeError::Core(
            pamu_agent_runtime::RuntimeCoreError::ProviderInstanceNotFound(id),
        )) if id == "missing-instance"
    ));

    runtime.shutdown().await;
}

/// Verifies `send_turn`, `snapshot`, `subscribe`, and `create_thread` invoke `ProviderInstanceResolver`
/// outside the global `RuntimeInner::state` mutex so synchronous secret I/O never stalls other threads.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn resolver_calls_in_send_turn_and_snapshot_do_not_hold_runtime_state_lock() {
    /// Resolver wrapper that proves `RuntimeInner::state` is unlocked by calling `runtime.workspaces()`
    /// synchronously from inside `resolve` and `exists` (which would deadlock if the mutex were held).
    struct NonBlockingAssertionResolver {
        inner: Arc<MemoryInstanceResolver>,
        runtime_slot: std::sync::OnceLock<AgentRuntime>,
        checked_calls: AtomicUsize,
    }

    impl NonBlockingAssertionResolver {
        /// Asserts `AgentRuntime::workspaces` acquires the runtime mutex without blocking.
        fn assert_runtime_mutex_unlocked(&self) {
            if let Some(runtime) = self.runtime_slot.get() {
                let runtime = runtime.clone();
                let result = tokio::task::block_in_place(|| {
                    tokio::runtime::Handle::current().block_on(async move {
                        tokio::time::timeout(Duration::from_secs(2), runtime.workspaces()).await
                    })
                });
                assert!(
                    result.is_ok(),
                    "ProviderInstanceResolver was invoked while holding RuntimeInner::state mutex"
                );
                self.checked_calls.fetch_add(1, Ordering::SeqCst);
            }
        }
    }

    impl ProviderInstanceResolver for NonBlockingAssertionResolver {
        /// Checks lock-freedom and delegates `resolve` to the in-memory resolver.
        fn resolve(
            &self,
            instance_id: &str,
        ) -> Result<ResolvedProviderInstance, pamu_provider_api::InstanceResolveError> {
            self.assert_runtime_mutex_unlocked();
            self.inner.resolve(instance_id)
        }

        /// Checks lock-freedom and delegates `exists` to the in-memory resolver.
        fn exists(&self, instance_id: &str) -> bool {
            self.assert_runtime_mutex_unlocked();
            self.inner.exists(instance_id)
        }
    }

    let dir = tempfile::tempdir().unwrap();
    let ws = dir.path().join("workspace");
    std::fs::create_dir_all(&ws).unwrap();
    let db = dir.path().join("runtime.sqlite3");

    let mem = Arc::new(MemoryInstanceResolver::new(dir.path().to_path_buf()));
    mem.upsert(
        claude_instance(
            "claude-lockfree",
            "Claude Lockfree",
            ProviderAccentColor::Emerald,
            None,
            true,
        ),
        None,
    );
    let resolver = Arc::new(NonBlockingAssertionResolver {
        inner: mem,
        runtime_slot: std::sync::OnceLock::new(),
        checked_calls: AtomicUsize::new(0),
    });

    let adapter = Arc::new(MultiInstanceFixtureAdapter::new());
    let runtime =
        pamu_agent_runtime::RuntimeBuilder::new(&db, [adapter as Arc<dyn ProviderAdapter>])
            .instance_resolver(resolver.clone())
            .build()
            .unwrap();
    let _ = resolver.runtime_slot.set(runtime.clone());

    let thread = runtime
        .create_thread(CreateThread {
            workspace: ws,
            worktree_path: None,
            worktree_branch: None,
            worktree_strategy: None,
            provider: ProviderLaunchSpec::new("claude"),
            instance_id: Some("claude-lockfree".into()),
            permission_mode: None,
            model_id: None,
            reasoning_effort: None,
            side_chat_parent_thread_id: None,
        })
        .await
        .unwrap();

    let _sub = runtime.subscribe(thread.id).await.unwrap();
    let _snap = runtime.snapshot(thread.id).await.unwrap();
    let turn_id = Uuid::new_v4();
    runtime
        .send(thread.id, turn_id, "hello".into())
        .await
        .unwrap();
    assert_eq!(
        wait_turn_terminal(&runtime, thread.id, turn_id).await,
        TurnStatus::Completed
    );
    assert!(
        resolver.checked_calls.load(Ordering::SeqCst) >= 4,
        "expected lock-free assertions across create_thread, subscribe, snapshot, and send_turn"
    );

    runtime.shutdown().await;
}
