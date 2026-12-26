//! Runtime integration replay harness: drives adapters through the real `AgentRuntime` for
//! end-to-end acceptance of probing, thread creation, two-stage interactions, interrupts,
//! and restart recovery; protocol work packages reuse it as a dev-dependency.

use std::{
    collections::{BTreeMap, HashMap},
    path::Path,
    sync::{Arc, RwLock},
    time::Duration,
};

use pamu_agent_runtime::{
    AgentRuntime, RuntimeBuilder, RuntimeError, StorageError, StorageFailureKind,
    ThreadSubscription,
    model::{CreateThread, ThreadChange, Turn},
};
use pamu_provider_api::{
    InstanceResolveError, Interaction, InteractionReply, PermissionMode, ProviderAdapter,
    ProviderInstanceResolver, ProviderLaunchSpec, ProviderStatus, QuestionAnswer,
    ResolvedProviderInstance, TurnStatus,
};
use tokio::time::timeout;
use uuid::Uuid;

/// Thread-safe in-memory `ProviderInstanceResolver` reused across adapter integration tests.
pub struct MapInstanceResolver {
    instances: RwLock<HashMap<String, ResolvedProviderInstance>>,
}

impl MapInstanceResolver {
    /// Creates an in-memory resolver seeded with an iterator of resolved provider instances.
    pub fn new(entries: impl IntoIterator<Item = ResolvedProviderInstance>) -> Self {
        let map = entries
            .into_iter()
            .map(|entry| (entry.instance_id.clone(), entry))
            .collect();
        Self {
            instances: RwLock::new(map),
        }
    }

    /// Creates an in-memory resolver from a pre-built map keyed by `instance_id`.
    pub fn from_map(instances: HashMap<String, ResolvedProviderInstance>) -> Self {
        Self {
            instances: RwLock::new(instances),
        }
    }

    /// Creates an in-memory resolver containing a single resolved provider instance.
    pub fn single(instance: ResolvedProviderInstance) -> Self {
        Self::new([instance])
    }

    /// Inserts or replaces one resolved provider instance in the resolver table.
    pub fn insert(&self, instance: ResolvedProviderInstance) {
        self.instances
            .write()
            .expect("instance resolver lock")
            .insert(instance.instance_id.clone(), instance);
    }
}

impl ProviderInstanceResolver for MapInstanceResolver {
    /// Looks up a configured provider instance by ID.
    fn resolve(&self, instance_id: &str) -> Result<ResolvedProviderInstance, InstanceResolveError> {
        self.instances
            .read()
            .expect("instance resolver lock")
            .get(instance_id)
            .cloned()
            .ok_or_else(|| InstanceResolveError::NotFound(instance_id.to_string()))
    }
}

// Reopens a database right after the previous runtime was dropped: detached background tasks may
// still hold the runtime's file lock for a few milliseconds, so retry `DatabaseLocked` briefly.
pub async fn reopen_runtime(database: &Path, adapter: Arc<dyn ProviderAdapter>) -> AgentRuntime {
    reopen_with(|| RuntimeBuilder::new(database, [adapter.clone()]).build()).await
}

// Reopens a database with a custom provider instance resolver, retrying transient `DatabaseLocked`.
pub async fn reopen_runtime_with_resolver(
    database: &Path,
    adapter: Arc<dyn ProviderAdapter>,
    resolver: Arc<dyn ProviderInstanceResolver>,
) -> AgentRuntime {
    reopen_with(|| {
        RuntimeBuilder::new(database, [adapter.clone()])
            .instance_resolver(resolver.clone())
            .build()
    })
    .await
}

// Retries opening an AgentRuntime while a just-dropped instance finishes releasing its lock file.
async fn reopen_with<F>(mut open: F) -> AgentRuntime
where
    F: FnMut() -> Result<AgentRuntime, RuntimeError>,
{
    let mut attempts = 0;
    loop {
        match open() {
            Ok(runtime) => return runtime,
            Err(RuntimeError::Storage(StorageError::OpenFailed(ref failure)))
                if failure.kind == StorageFailureKind::DatabaseLocked && attempts < 100 =>
            {
                attempts += 1;
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
            Err(error) => panic!("failed to reopen runtime database: {error}"),
        }
    }
}

// Creates a thread with the given provider in the workspace and returns its ID.
pub async fn new_thread(runtime: &AgentRuntime, workspace: &Path, provider: &str) -> Uuid {
    runtime
        .create_thread(CreateThread {
            workspace: workspace.into(),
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

// Waits for the next thread change matching the predicate, also asserting event sequence continuity.
pub async fn next_change(
    subscription: &mut ThreadSubscription,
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

// Sends one turn, waits for a terminal state, and returns the persisted turn.
pub async fn send_complete(
    runtime: &AgentRuntime,
    thread_id: Uuid,
    turn_id: Uuid,
    prompt: &str,
    limit: Duration,
) -> Turn {
    let mut subscription = runtime.subscribe(thread_id).await.unwrap();
    runtime
        .send(thread_id, turn_id, prompt.into())
        .await
        .unwrap();
    next_change(
        &mut subscription,
        limit,
        |event| matches!(event, ThreadChange::TurnState { status, .. } if status.is_terminal()),
    )
    .await;
    runtime
        .snapshot(thread_id)
        .await
        .unwrap()
        .turns
        .into_iter()
        .find(|turn| turn.id == turn_id)
        .unwrap()
}

/// Exercises the approval and color-choice interaction flow on an open thread.
async fn verify_round_trip_interactions(
    runtime: &AgentRuntime,
    subscription: &mut ThreadSubscription,
    thread: Uuid,
    limit: Duration,
) {
    runtime
        .send(thread, Uuid::new_v4(), "approve".into())
        .await
        .unwrap();
    let ThreadChange::InteractionOpened { request } = next_change(subscription, limit, |event| {
        matches!(event, ThreadChange::InteractionOpened { .. })
    })
    .await
    else {
        unreachable!()
    };
    let Interaction::Approval { options, .. } = request.interaction else {
        panic!("Expected the fixture to ask for approval");
    };
    runtime
        .respond(
            thread,
            request.id,
            InteractionReply::Choose {
                option_id: options[0].id.clone(),
            },
        )
        .await
        .unwrap();
    let ThreadChange::InteractionOpened { request } = next_change(subscription, limit, |event| {
        matches!(event, ThreadChange::InteractionOpened { .. })
    })
    .await
    else {
        unreachable!()
    };
    // The second interaction is a question in native protocols; ACP carries options on a permission request.
    let reply = match request.interaction {
        Interaction::Approval { options, .. } => {
            let chosen = options
                .iter()
                .find(|option| option.label == "Blue")
                .unwrap();
            InteractionReply::Choose {
                option_id: chosen.id.clone(),
            }
        }
        Interaction::Question { questions } => {
            let question = &questions[0];
            let chosen = question
                .options
                .iter()
                .find(|option| option.label == "Blue")
                .unwrap();
            InteractionReply::Answer {
                answers: BTreeMap::from([(
                    question.id.clone(),
                    QuestionAnswer::Choices {
                        option_ids: vec![chosen.id.clone()],
                    },
                )]),
            }
        }
    };
    runtime.respond(thread, request.id, reply).await.unwrap();
    next_change(subscription, limit, |event| {
        matches!(
            event,
            ThreadChange::TurnState {
                status: TurnStatus::Completed,
                ..
            }
        )
    })
    .await;
    assert_eq!(
        runtime.snapshot(thread).await.unwrap().turns[0]
            .response
            .to_lowercase(),
        "blue"
    );
}

// Full round trip: probe availability, approval and question interactions in two stages, interrupt, and native session resume after restart.
pub async fn protocol_round_trip(adapter: Arc<dyn ProviderAdapter>, executable: &Path) {
    let folder = tempfile::tempdir().unwrap();
    let database = folder.path().join("runtime.sqlite3");
    let provider = ProviderLaunchSpec {
        provider: adapter.description().id.into(),
        executable_path: Some(executable.into()),
        ..ProviderLaunchSpec::default()
    };
    let runtime = RuntimeBuilder::new(&database, [adapter.clone()])
        .build()
        .unwrap();
    assert!(matches!(
        runtime.probe(provider.clone()).await.unwrap(),
        ProviderStatus::Available { .. }
    ));
    let thread = runtime
        .create_thread(CreateThread {
            workspace: folder.path().into(),
            worktree_path: None,
            worktree_branch: None,
            worktree_strategy: None,
            provider,
            instance_id: None,
            permission_mode: Some(PermissionMode::Ask),
            model_id: None,
            reasoning_effort: None,
            side_chat_parent_thread_id: None,
        })
        .await
        .unwrap()
        .id;
    let limit = Duration::from_secs(25);
    let mut subscription = runtime.subscribe(thread).await.unwrap();
    verify_round_trip_interactions(&runtime, &mut subscription, thread, limit).await;

    let interrupted = Uuid::new_v4();
    runtime
        .send(thread, interrupted, "interrupt".into())
        .await
        .unwrap();
    runtime.interrupt(thread, interrupted).await.unwrap();
    next_change(&mut subscription, limit, |event| {
        matches!(
            event,
            ThreadChange::TurnState {
                status: TurnStatus::Interrupted,
                ..
            }
        )
    })
    .await;
    runtime.shutdown().await;
    drop(runtime);

    let reopened = reopen_runtime(&database, adapter).await;
    let resumed = send_complete(&reopened, thread, Uuid::new_v4(), "resume", limit).await;
    assert_eq!(resumed.response, "resumed");
    reopened.shutdown().await;
}

// Process death is a provider-agnostic runtime path: active turns fail, pending requests
// clear, and resending on the thread starts a new process and resumes the native session.
pub async fn crash_scenarios(adapter: Arc<dyn ProviderAdapter>, executable: &Path) {
    let folder = tempfile::tempdir().unwrap();
    let database = folder.path().join("runtime.sqlite3");
    let provider = ProviderLaunchSpec {
        provider: adapter.description().id.into(),
        executable_path: Some(executable.into()),
        ..ProviderLaunchSpec::default()
    };
    let runtime = RuntimeBuilder::new(&database, [adapter]).build().unwrap();
    let thread = runtime
        .create_thread(CreateThread {
            workspace: folder.path().into(),
            worktree_path: None,
            worktree_branch: None,
            worktree_strategy: None,
            provider,
            instance_id: None,
            permission_mode: Some(PermissionMode::Ask),
            model_id: None,
            reasoning_effort: None,
            side_chat_parent_thread_id: None,
        })
        .await
        .unwrap()
        .id;
    let limit = Duration::from_secs(25);
    let mut subscription = runtime.subscribe(thread).await.unwrap();

    let mid_turn = Uuid::new_v4();
    runtime
        .send(thread, mid_turn, "crash".into())
        .await
        .unwrap();
    let failed = next_change(&mut subscription, limit, |event| {
        matches!(
            event,
            ThreadChange::TurnState {
                status: TurnStatus::Failed,
                ..
            }
        )
    })
    .await;
    let ThreadChange::TurnState { turn_id, .. } = failed else {
        unreachable!()
    };
    assert_eq!(turn_id, mid_turn);

    // Process death while awaiting approval: whether the approval request is delivered
    // depends on the race, so both outcomes are valid; the contract is a failed turn with
    // no lingering requests.
    let during_approval = Uuid::new_v4();
    runtime
        .send(thread, during_approval, "crash-approval".into())
        .await
        .unwrap();
    let crashed = next_change(&mut subscription, limit, |event| {
        matches!(
            event,
            ThreadChange::TurnState {
                status: TurnStatus::Failed,
                ..
            }
        )
    })
    .await;
    let ThreadChange::TurnState { turn_id, .. } = crashed else {
        unreachable!()
    };
    assert_eq!(turn_id, during_approval);
    assert!(runtime.snapshot(thread).await.unwrap().requests.is_empty());

    let recovered = send_complete(&runtime, thread, Uuid::new_v4(), "resume", limit).await;
    assert_eq!(
        recovered.status,
        TurnStatus::Completed,
        "{:?}",
        recovered.error
    );
    assert_eq!(recovered.response, "resumed");
    assert!(
        runtime
            .snapshot(thread)
            .await
            .unwrap()
            .thread
            .native_session_id
            .is_some()
    );
    runtime.shutdown().await;
}
