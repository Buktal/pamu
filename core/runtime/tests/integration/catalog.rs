//! Black-box integration tests for `AgentRuntime` provider catalog caching, bounded LRU eviction,
//! TTL & stale-cache fallback on refresh error/empty response, live `CatalogUpdated` push merging,
//! mid-turn `apply_on_next_turn` switching, and automatic `restart_and_resume` when hot-switching
//! models is unsupported by a provider adapter.

use crate::common;
use crate::common::ProviderCapabilitiesTestExt;

use std::{
    collections::VecDeque,
    path::PathBuf,
    sync::{
        Arc, Mutex,
        atomic::{AtomicUsize, Ordering},
    },
    time::Duration,
};

use pamu_agent_runtime::{CatalogCachePolicy, RuntimeOptions, model::ThreadChange};
use pamu_provider_api::{
    ModelInfo, ProviderAdapter, ProviderCapabilities, ProviderCatalog, ProviderCommand,
    ProviderDescription, ProviderEvent, ProviderFuture, ProviderLaunchSpec, ProviderSession,
    ProviderStatus, SessionContext, SlashCommandInfo, SlashCommandSource, TurnStatus,
};
use tokio::sync::{Notify, mpsc};
use uuid::Uuid;

use common::{new_thread, next_change, wait_turn_terminal};

/// Scripted test adapter tracking catalog probe invocations, connect count, resumed sessions,
type ConnectLogEntry = (Option<String>, Option<String>, Option<String>);
type TurnLogEntry = (String, Option<String>, Option<String>);
type ConnectCatalogPush = (Option<Vec<ModelInfo>>, Option<Vec<SlashCommandInfo>>);

/// Test adapter recording probe count, session connect parameters (session/model/effort),
/// and submitted turn model/effort overrides across turns.
struct CatalogTestAdapter {
    id: &'static str,
    hot_switch_model: bool,
    catalog_probes: AtomicUsize,
    catalog_responses: Mutex<VecDeque<Result<ProviderCatalog, String>>>,
    connect_log: Mutex<Vec<ConnectLogEntry>>,
    turn_log: Mutex<Vec<TurnLogEntry>>,
    hold_first_turn: Option<Arc<Notify>>,
    first_turn_started: Option<Arc<Notify>>,
    push_on_connect: Mutex<Option<ConnectCatalogPush>>,
}

impl CatalogTestAdapter {
    /// Builds a scripted catalog test adapter with configurable hot-switch capability.
    fn new(id: &'static str, hot_switch_model: bool) -> Arc<Self> {
        Arc::new(Self {
            id,
            hot_switch_model,
            catalog_probes: AtomicUsize::new(0),
            catalog_responses: Mutex::new(VecDeque::new()),
            connect_log: Mutex::new(Vec::new()),
            turn_log: Mutex::new(Vec::new()),
            hold_first_turn: None,
            first_turn_started: None,
            push_on_connect: Mutex::new(None),
        })
    }

    /// Enqueues the next result to return from `list_catalog`.
    fn push_catalog_response(&self, response: Result<ProviderCatalog, String>) {
        self.catalog_responses.lock().unwrap().push_back(response);
    }

    /// Returns total number of times `list_catalog` was called on this adapter.
    fn probe_count(&self) -> usize {
        self.catalog_probes.load(Ordering::SeqCst)
    }
}

impl ProviderAdapter for CatalogTestAdapter {
    fn description(&self) -> ProviderDescription {
        ProviderDescription {
            id: self.id,
            name: "Catalog Test Provider",
            supports_server_url: false,
            capabilities: ProviderCapabilities::default().with_overrides(|caps| {
                caps.text_streaming = true;
                caps.interrupt = true;
                caps.approval = false;
                caps.question = false;
                caps.resume = true;
                caps.model_catalog = true;
                caps.slash_commands = true;
                caps.hot_switch_model = self.hot_switch_model;
                caps.hot_switch_permission = true;
            }),
        }
    }

    fn probe(
        &self,
        _settings: pamu_provider_api::ResolvedProviderLaunch,
    ) -> ProviderFuture<ProviderStatus> {
        Box::pin(async { ProviderStatus::unavailable("test") })
    }

    fn list_catalog(
        &self,
        _workspace: PathBuf,
        _settings: pamu_provider_api::ResolvedProviderLaunch,
    ) -> ProviderFuture<Result<ProviderCatalog, pamu_provider_api::ProviderError>> {
        self.catalog_probes.fetch_add(1, Ordering::SeqCst);
        let next = self
            .catalog_responses
            .lock()
            .unwrap()
            .pop_front()
            .unwrap_or_else(|| Ok(ProviderCatalog::default()));
        Box::pin(async move { next.map_err(pamu_provider_api::ProviderError::ConnectionFailed) })
    }

    fn connect(
        &self,
        context: SessionContext,
    ) -> ProviderFuture<Result<ProviderSession, pamu_provider_api::ProviderError>> {
        self.connect_log.lock().unwrap().push((
            context.native_session_id.clone(),
            context.model_id.clone(),
            context.reasoning_effort.clone(),
        ));
        let (commands, mut rx) = mpsc::channel(32);
        let (tx, events) = mpsc::channel(64);
        let turn_log = self.turn_log.lock().unwrap().clone();
        let _ = turn_log;
        let is_initial = context.native_session_id.is_none();
        let hold = if is_initial {
            self.hold_first_turn.clone()
        } else {
            None
        };
        let started_signal = if is_initial {
            self.first_turn_started.clone()
        } else {
            None
        };
        let push_payload = self.push_on_connect.lock().unwrap().take();
        let native_id = context
            .native_session_id
            .unwrap_or_else(|| "native-session-1".to_string());
        // Capture pointer to log vector via Arc-free helper by cloning Arc in a separate path;
        // instead emit model/effort in TextDelta so test observes exact applied TurnInput over the seam!
        tokio::spawn(async move {
            if let Some((models, slash_commands)) = push_payload {
                let _ = tx
                    .send(ProviderEvent::CatalogUpdated {
                        models,
                        slash_commands,
                    })
                    .await;
            }
            let mut held_once = false;
            while let Some(command) = rx.recv().await {
                match command {
                    ProviderCommand::Start { turn_id, input } => {
                        let _ = tx
                            .send(ProviderEvent::SessionBound {
                                turn_id,
                                native_session_id: native_id.clone(),
                            })
                            .await;
                        let _ = tx.send(ProviderEvent::TurnStarted { turn_id }).await;
                        if !held_once && let Some(notify) = hold.as_ref() {
                            held_once = true;
                            if let Some(signal) = started_signal.as_ref() {
                                signal.notify_waiters();
                            }
                            notify.notified().await;
                        }
                        let payload = serde_json::json!({
                            "prompt": input.prompt,
                            "model": input.model_id,
                            "effort": input.reasoning_effort,
                            "session": native_id,
                        })
                        .to_string();
                        let _ = tx
                            .send(ProviderEvent::TextDelta {
                                turn_id,
                                text: payload,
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
            let _ = tx
                .send(ProviderEvent::Disconnected {
                    reason: "closed".into(),
                })
                .await;
        });
        Box::pin(async { Ok(ProviderSession { commands, events }) })
    }
}

fn sample_model(id: &str, name: &str) -> ModelInfo {
    ModelInfo {
        id: id.into(),
        display_name: name.into(),
        description: Some("Test model".into()),
        supports_vision: true,
        supports_tools: None,
        effort_levels: vec!["low".into(), "medium".into(), "high".into()],
        default_effort: Some("medium".into()),
        context_window: None,
    }
}

fn sample_command(name: &str) -> SlashCommandInfo {
    SlashCommandInfo {
        name: name.into(),
        description: Some("Native command".into()),
        argument_hint: Some("[path]".into()),
        source: SlashCommandSource::Native,
    }
}

/// Verifies cold startup never probes provider catalogs, on-demand calls cache within TTL,
/// force refresh re-probes, and errors or empty refresh results preserve previous non-empty cache.
#[tokio::test]
async fn catalog_is_on_demand_cached_and_preserves_stale_data_on_error_or_empty() {
    let dir = tempfile::tempdir().unwrap();
    let ws = dir.path().join("workspace");
    std::fs::create_dir_all(&ws).unwrap();
    let db = dir.path().join("runtime.sqlite3");

    let adapter = CatalogTestAdapter::new("mock-cat", true);
    adapter.push_catalog_response(Ok(ProviderCatalog {
        models: vec![sample_model("m1", "Model One")],
        slash_commands: vec![sample_command("review")],
    }));
    adapter.push_catalog_response(Err("CLI timed out".into()));
    adapter.push_catalog_response(Ok(ProviderCatalog::default()));

    let runtime =
        pamu_agent_runtime::RuntimeBuilder::new(&db, [adapter.clone() as Arc<dyn ProviderAdapter>])
            .build()
            .unwrap();
    // Cold startup must NEVER invoke list_catalog.
    assert_eq!(adapter.probe_count(), 0);

    let settings = ProviderLaunchSpec::new("mock-cat");

    // 1. First on-demand fetch probes once and populates cache.
    let first = runtime
        .list_provider_catalog(settings.clone(), ws.clone(), false)
        .await
        .unwrap();
    assert_eq!(adapter.probe_count(), 1);
    assert_eq!(first.models.len(), 1);
    assert_eq!(first.models[0].id, "m1");
    assert_eq!(first.slash_commands.len(), 1);
    assert!(!first.stale);
    assert!(first.error.is_none());

    // 2. Second non-forced fetch within 5-minute TTL hits cache without re-probing.
    let cached = runtime
        .list_provider_catalog(settings.clone(), ws.clone(), false)
        .await
        .unwrap();
    assert_eq!(adapter.probe_count(), 1);
    assert_eq!(cached.models, first.models);

    // 3. Explicit force refresh that errors preserves prior non-empty catalog marked stale + error.
    let errored = runtime
        .list_provider_catalog(settings.clone(), ws.clone(), true)
        .await
        .unwrap();
    assert_eq!(adapter.probe_count(), 2);
    assert_eq!(errored.models.len(), 1);
    assert_eq!(errored.models[0].id, "m1");
    assert_eq!(errored.slash_commands.len(), 1);
    assert!(errored.stale);
    assert_eq!(errored.error.as_deref(), Some("CLI timed out"));

    // 4. Refresh returning empty catalog preserves prior non-empty models and slash commands.
    let empty_refresh = runtime
        .list_provider_catalog(settings, ws, true)
        .await
        .unwrap();
    assert_eq!(adapter.probe_count(), 3);
    assert_eq!(empty_refresh.models.len(), 1);
    assert_eq!(empty_refresh.models[0].id, "m1");
    assert_eq!(empty_refresh.slash_commands.len(), 1);
    assert!(!empty_refresh.stale);
    assert!(empty_refresh.error.is_none());

    runtime.shutdown().await;
}

/// Verifies the per-provider 16-workspace LRU cache bound evicts the oldest workspace on the 17th entry.
#[tokio::test]
async fn catalog_cache_evicts_oldest_workspace_past_max_bound() {
    let dir = tempfile::tempdir().unwrap();
    let db = dir.path().join("runtime.sqlite3");
    let adapter = CatalogTestAdapter::new("mock-lru", true);
    for i in 0..20 {
        adapter.push_catalog_response(Ok(ProviderCatalog {
            models: vec![sample_model(&format!("m-{i}"), &format!("Model {i}"))],
            slash_commands: Vec::new(),
        }));
    }

    let runtime =
        pamu_agent_runtime::RuntimeBuilder::new(&db, [adapter.clone() as Arc<dyn ProviderAdapter>])
            .runtime_options(RuntimeOptions {
                catalog: CatalogCachePolicy {
                    max_workspaces_per_provider: 16,
                    ttl: Duration::from_secs(300),
                    ..CatalogCachePolicy::default()
                },
                ..RuntimeOptions::default()
            })
            .build()
            .unwrap();
    let settings = ProviderLaunchSpec::new("mock-lru");

    let mut workspaces = Vec::new();
    for i in 0..17 {
        let ws = dir.path().join(format!("ws-{i}"));
        std::fs::create_dir_all(&ws).unwrap();
        workspaces.push(ws.clone());
        let _ = runtime
            .list_provider_catalog(settings.clone(), ws, false)
            .await
            .unwrap();
    }
    assert_eq!(adapter.probe_count(), 17);

    // Workspace 16 (most recent) must still be cached (no new probe).
    let _ = runtime
        .list_provider_catalog(settings.clone(), workspaces[16].clone(), false)
        .await
        .unwrap();
    assert_eq!(adapter.probe_count(), 17);

    // Workspace 0 (oldest, evicted when 17th workspace entered) must trigger a fresh probe.
    let _ = runtime
        .list_provider_catalog(settings, workspaces[0].clone(), false)
        .await
        .unwrap();
    assert_eq!(adapter.probe_count(), 18);

    runtime.shutdown().await;
}

/// Verifies mid-turn `apply_on_next_turn` switching persists cleanly without affecting other threads,
/// merges live `CatalogUpdated` events, and triggers automatic `restart_and_resume` preserving
/// `native_session` when the provider does not support hot-switching models.
#[tokio::test]
async fn apply_on_next_turn_and_restart_resume_preserve_native_session_and_thread_isolation() {
    let dir = tempfile::tempdir().unwrap();
    let ws = dir.path().join("repo");
    std::fs::create_dir_all(&ws).unwrap();
    let db = dir.path().join("runtime.sqlite3");

    let hold = Arc::new(Notify::new());
    let started = Arc::new(Notify::new());
    let adapter = Arc::new(CatalogTestAdapter {
        id: "mock-no-hot",
        hot_switch_model: false,
        catalog_probes: AtomicUsize::new(0),
        catalog_responses: Mutex::new(VecDeque::new()),
        connect_log: Mutex::new(Vec::new()),
        turn_log: Mutex::new(Vec::new()),
        hold_first_turn: Some(hold.clone()),
        first_turn_started: Some(started.clone()),
        push_on_connect: Mutex::new(Some((
            Some(vec![sample_model("pushed-model", "Pushed Model")]),
            Some(vec![sample_command("plan")]),
        ))),
    });

    let runtime =
        pamu_agent_runtime::RuntimeBuilder::new(&db, [adapter.clone() as Arc<dyn ProviderAdapter>])
            .build()
            .unwrap();
    let thread_a = new_thread(&runtime, &ws, "mock-no-hot").await;
    let thread_b = new_thread(&runtime, &ws, "mock-no-hot").await;
    let mut sub_a = runtime.subscribe(thread_a).await.unwrap();

    // Start turn 1 on thread A and wait until it is actively running.
    let turn1 = Uuid::new_v4();
    runtime.send(thread_a, turn1, "first".into()).await.unwrap();
    started.notified().await;

    // Switch model + reasoning effort on thread A WHILE turn 1 is still running (`apply_on_next_turn`).
    let updated = runtime
        .set_thread_execution_settings(
            thread_a,
            None,
            Some(Some("model-next".into())),
            Some(Some("high".into())),
        )
        .await
        .unwrap();
    assert_eq!(updated.model_id.as_deref(), Some("model-next"));
    assert_eq!(updated.reasoning_effort.as_deref(), Some("high"));

    // Thread B must stay completely isolated with its original None model/effort.
    let snap_b = runtime.snapshot(thread_b).await.unwrap();
    assert!(snap_b.thread.model_id.is_none());
    assert!(snap_b.thread.reasoning_effort.is_none());

    // Live subscribers on Thread A must receive ThreadMetadataUpdated with the new model/effort.
    let change = next_change(&mut sub_a, Duration::from_secs(3), |c| {
        matches!(
            c,
            ThreadChange::ThreadMetadataUpdated {
                model_id: Some(m),
                reasoning_effort: Some(e),
                ..
            } if m == "model-next" && e == "high"
        )
    })
    .await;
    assert!(matches!(change, ThreadChange::ThreadMetadataUpdated { .. }));

    // Release turn 1 and wait for completion.
    hold.notify_waiters();
    assert_eq!(
        wait_turn_terminal(&runtime, thread_a, turn1).await,
        TurnStatus::Completed
    );

    // Live `CatalogUpdated` emitted during connect must have populated the cache without probing `list_catalog`.
    let settings = ProviderLaunchSpec::new("mock-no-hot");
    let catalog = runtime
        .list_provider_catalog(settings, ws.clone(), false)
        .await
        .unwrap();
    assert_eq!(adapter.probe_count(), 0);
    assert_eq!(catalog.models[0].id, "pushed-model");
    assert_eq!(catalog.slash_commands[0].name, "plan");

    // Submit turn 2 on thread A: since `hot_switch_model == false`, Runtime must automatically
    // restart the connection preserving `native_session` and passing the new model & effort.
    let turn2 = Uuid::new_v4();
    runtime
        .send(thread_a, turn2, "second".into())
        .await
        .unwrap();
    assert_eq!(
        wait_turn_terminal(&runtime, thread_a, turn2).await,
        TurnStatus::Completed
    );

    let snap_a = runtime.snapshot(thread_a).await.unwrap();
    let second_turn = snap_a.turns.iter().find(|t| t.id == turn2).unwrap();
    let parsed: serde_json::Value = serde_json::from_str(&second_turn.response).unwrap();
    assert_eq!(parsed["model"], "model-next");
    assert_eq!(parsed["effort"], "high");
    assert_eq!(parsed["session"], "native-session-1");

    {
        let connects = adapter.connect_log.lock().unwrap();
        assert_eq!(connects.len(), 2, "Expected restart_and_resume reconnect");
        assert_eq!(connects[0].0, None);
        assert_eq!(connects[1].0.as_deref(), Some("native-session-1"));
        assert_eq!(connects[1].1.as_deref(), Some("model-next"));
        assert_eq!(connects[1].2.as_deref(), Some("high"));
    }

    runtime.shutdown().await;
}

/// Scripted adapter that blocks the first `list_catalog` call behind a `Notify` gate so tests
/// can race a slow background probe against a newer `force_refresh` or `invalidate_provider_catalog`.
struct GatedCatalogAdapter {
    id: &'static str,
    calls: AtomicUsize,
    first_started: Arc<Notify>,
    release_first: Arc<Notify>,
}

impl ProviderAdapter for GatedCatalogAdapter {
    fn description(&self) -> ProviderDescription {
        ProviderDescription {
            id: self.id,
            name: "Gated Catalog Provider",
            supports_server_url: false,
            capabilities: ProviderCapabilities::default().with_overrides(|caps| {
                caps.model_catalog = true;
            }),
        }
    }

    fn probe(
        &self,
        _settings: pamu_provider_api::ResolvedProviderLaunch,
    ) -> ProviderFuture<ProviderStatus> {
        Box::pin(async { ProviderStatus::unavailable("test") })
    }

    fn list_catalog(
        &self,
        _workspace: PathBuf,
        _settings: pamu_provider_api::ResolvedProviderLaunch,
    ) -> ProviderFuture<Result<ProviderCatalog, pamu_provider_api::ProviderError>> {
        let call_index = self.calls.fetch_add(1, Ordering::SeqCst);
        let first_started = Arc::clone(&self.first_started);
        let release_first = Arc::clone(&self.release_first);
        Box::pin(async move {
            if call_index == 0 {
                first_started.notify_one();
                release_first.notified().await;
                return Ok(ProviderCatalog {
                    models: vec![ModelInfo {
                        id: "stale-startup-model".into(),
                        display_name: "Stale Startup Model".into(),
                        description: None,
                        supports_vision: false,
                        supports_tools: None,
                        effort_levels: Vec::new(),
                        default_effort: None,
                        context_window: None,
                    }],
                    slash_commands: Vec::new(),
                });
            }
            Ok(ProviderCatalog {
                models: vec![ModelInfo {
                    id: "fresh-manual-model".into(),
                    display_name: "Fresh Manual Model".into(),
                    description: None,
                    supports_vision: true,
                    supports_tools: None,
                    effort_levels: vec!["high".into()],
                    default_effort: Some("high".into()),
                    context_window: None,
                }],
                slash_commands: Vec::new(),
            })
        })
    }

    fn connect(
        &self,
        _context: SessionContext,
    ) -> ProviderFuture<Result<ProviderSession, pamu_provider_api::ProviderError>> {
        Box::pin(async {
            Err(pamu_provider_api::ProviderError::ConnectionFailed(
                "unused".into(),
            ))
        })
    }
}

#[tokio::test]
async fn stale_background_probe_does_not_overwrite_newer_force_refresh() {
    let dir = tempfile::tempdir().unwrap();
    let ws = dir.path().join("workspace");
    std::fs::create_dir_all(&ws).unwrap();

    let first_started = Arc::new(Notify::new());
    let release_first = Arc::new(Notify::new());
    let adapter = Arc::new(GatedCatalogAdapter {
        id: "gated-catalog",
        calls: AtomicUsize::new(0),
        first_started: Arc::clone(&first_started),
        release_first: Arc::clone(&release_first),
    });

    let db = dir.path().join("runtime.sqlite3");
    let runtime = Arc::new(
        pamu_agent_runtime::RuntimeBuilder::new(&db, [adapter as Arc<dyn ProviderAdapter>])
            .build()
            .unwrap(),
    );
    let settings = ProviderLaunchSpec::new("gated-catalog");

    // Start a slow passive (startup-like) catalog probe.
    let slow_runtime = Arc::clone(&runtime);
    let slow_settings = settings.clone();
    let slow_ws = ws.clone();
    let slow_handle = tokio::spawn(async move {
        slow_runtime
            .list_provider_catalog(slow_settings, slow_ws, false)
            .await
            .unwrap()
    });
    first_started.notified().await;

    // Run a newer manual `force_refresh = true` probe that completes first.
    let fresh = runtime
        .list_provider_catalog(settings.clone(), ws.clone(), true)
        .await
        .unwrap();
    assert_eq!(fresh.models.len(), 1);
    assert_eq!(fresh.models[0].id, "fresh-manual-model");

    // Release the slow passive probe and confirm it does not overwrite the newer cache entry.
    release_first.notify_one();
    let slow_result = slow_handle.await.unwrap();
    assert_eq!(slow_result.models[0].id, "fresh-manual-model");

    let cached = runtime
        .list_provider_catalog(settings, ws, false)
        .await
        .unwrap();
    assert_eq!(cached.models.len(), 1);
    assert_eq!(cached.models[0].id, "fresh-manual-model");

    runtime.shutdown().await;
}
