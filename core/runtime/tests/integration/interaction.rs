//! Protocol-replay and watchdog-boundary tests for multi-question interactions, FIFO queue
//! preservation, duplicate clicks, expired requests, and the 15-second interrupt deadline.

use crate::common;
use crate::common::ProviderCapabilitiesTestExt;

use std::{
    collections::BTreeMap,
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
    time::Duration,
};

use pamu_agent_runtime::{INTERRUPT_DEADLINE, RuntimeError, model::ThreadChange};
use pamu_provider_api::{
    Interaction, InteractionOption, InteractionReply, InteractionRequest, ProviderAdapter,
    ProviderCapabilities, ProviderCommand, ProviderDescription, ProviderEvent, ProviderFuture,
    ProviderSession, ProviderStatus, Question, QuestionAnswer, SessionContext, TurnStatus,
};
use tokio::{sync::mpsc, time::advance};
use uuid::Uuid;

use common::{new_thread, next_change};

/// Adapter supporting multi-question replay, FIFO multi-request queues, and unresponsive interrupts.
struct InteractionReplayAdapter {
    shutdowns: Arc<AtomicUsize>,
}

impl InteractionReplayAdapter {
    // Creates a replay adapter with a shared counter tracking graceful Shutdown deliveries.
    fn new() -> (Self, Arc<AtomicUsize>) {
        let shutdowns = Arc::new(AtomicUsize::new(0));
        (
            Self {
                shutdowns: shutdowns.clone(),
            },
            shutdowns,
        )
    }
}

impl ProviderAdapter for InteractionReplayAdapter {
    // Returns adapter metadata declaring full approval, question, and interrupt support.
    fn description(&self) -> ProviderDescription {
        ProviderDescription {
            id: "interaction-replay",
            name: "Interaction Replay",
            supports_server_url: false,
            capabilities: ProviderCapabilities::default().with_overrides(|caps| {
                caps.text_streaming = true;
                caps.interrupt = true;
                caps.approval = true;
                caps.question = true;
                caps.resume = false;
            }),
        }
    }

    // Reports unavailable for probe since this adapter is strictly for deterministic protocol replay.
    fn probe(
        &self,
        _settings: pamu_provider_api::ResolvedProviderLaunch,
    ) -> ProviderFuture<ProviderStatus> {
        Box::pin(async { ProviderStatus::unavailable("interaction-replay") })
    }

    // Spawns a deterministic session handling multi-question prompts, FIFO queues, and hanging interrupts.
    fn connect(
        &self,
        _context: SessionContext,
    ) -> ProviderFuture<Result<ProviderSession, pamu_provider_api::ProviderError>> {
        let shutdowns = self.shutdowns.clone();
        Box::pin(async move {
            let (commands, input) = mpsc::channel(16);
            let (output, events) = mpsc::channel(32);
            tokio::spawn(drive_replay_session(input, output, shutdowns));
            Ok(ProviderSession { commands, events })
        })
    }
}

// Processes replay commands for one deterministic provider session and records Shutdown teardown.
async fn drive_replay_session(
    mut input: mpsc::Receiver<ProviderCommand>,
    output: mpsc::Sender<ProviderEvent>,
    shutdowns: Arc<AtomicUsize>,
) {
    let mut pending: Option<(Uuid, Uuid)> = None;
    let mut ignore_interrupt = false;
    while let Some(command) = input.recv().await {
        match command {
            ProviderCommand::Start { turn_id, input } => {
                let prompt = input.prompt;
                output
                    .send(ProviderEvent::TurnStarted { turn_id })
                    .await
                    .unwrap();
                match prompt.as_str() {
                    "multi-question" => {
                        let request = build_multi_question_request(turn_id);
                        pending = Some((turn_id, request.id));
                        output
                            .send(ProviderEvent::InteractionOpened { request })
                            .await
                            .unwrap();
                    }
                    "fifo-queue" => {
                        // First request intentionally has a larger UUID than the second to prove FIFO beats UUID sorting.
                        let first = make_approval_request(Uuid::from_u128(20), turn_id, "First");
                        let second = make_approval_request(Uuid::from_u128(10), turn_id, "Second");
                        output
                            .send(ProviderEvent::InteractionOpened { request: first })
                            .await
                            .unwrap();
                        output
                            .send(ProviderEvent::InteractionOpened { request: second })
                            .await
                            .unwrap();
                    }
                    "hang-on-interrupt" => {
                        ignore_interrupt = true;
                        let request = make_approval_request(Uuid::new_v4(), turn_id, "Bash");
                        pending = Some((turn_id, request.id));
                        output
                            .send(ProviderEvent::InteractionOpened { request })
                            .await
                            .unwrap();
                    }
                    "sensitive-approval" => {
                        let request = InteractionRequest {
                            id: Uuid::new_v4(),
                            turn_id,
                            subagent_origin: None,
                            generation_id: None,
                            action_id: None,
                            interaction: Interaction::Approval {
                                title: "MCP OAuth".into(),
                                detail:
                                    r#"{"server":"github","api_key":"demo_value_aaa","authorization":"Bearer demo_bbb","scope":"repo"}"#
                                        .into(),
                                command: Some(
                                    r#"{"password":"demo_password","action":"login"}"#.into(),
                                ),
                                url: Some("https://example.com/oauth".into()),
                                redacted_field_count: 0,
                                options: vec![
                                    InteractionOption {
                                        id: "accept".into(),
                                        label: "Approve".into(),
                                        kind: None,
                                        description: None,
                                    },
                                    InteractionOption {
                                        id: "decline".into(),
                                        label: "Decline".into(),
                                        kind: None,
                                        description: None,
                                    },
                                ],
                            },
                        };
                        pending = Some((turn_id, request.id));
                        output
                            .send(ProviderEvent::InteractionOpened { request })
                            .await
                            .unwrap();
                    }
                    _ => emit_completed(&output, turn_id, format!("echo:{prompt}")).await,
                }
            }
            ProviderCommand::Respond { request_id, reply } => {
                let Some((turn_id, pending_id)) = pending.take() else {
                    continue;
                };
                assert_eq!(request_id, pending_id);
                emit_completed(&output, turn_id, summarize_reply(reply)).await;
            }
            ProviderCommand::Interrupt { turn_id } => {
                if ignore_interrupt {
                    continue;
                }
                pending = None;
                output
                    .send(ProviderEvent::TurnFinished {
                        turn_id,
                        status: TurnStatus::Interrupted,
                        error: None,
                        failure: None,
                    })
                    .await
                    .unwrap();
            }
            ProviderCommand::Shutdown => {
                shutdowns.fetch_add(1, Ordering::SeqCst);
                break;
            }
            ProviderCommand::Compact { .. }
            | ProviderCommand::CancelSubagent { .. }
            | ProviderCommand::Steer { .. } => {}
        }
    }
}

// Emits one text delta and completes the turn cleanly.
async fn emit_completed(output: &mpsc::Sender<ProviderEvent>, turn_id: Uuid, text: String) {
    output
        .send(ProviderEvent::TextDelta { turn_id, text })
        .await
        .unwrap();
    output
        .send(ProviderEvent::TurnFinished {
            turn_id,
            status: TurnStatus::Completed,
            error: None,
            failure: None,
        })
        .await
        .unwrap();
}

// Builds a minimal two-option approval request with a caller-specified ID and tool title.
fn make_approval_request(id: Uuid, turn_id: Uuid, title: &str) -> InteractionRequest {
    InteractionRequest {
        id,
        turn_id,
        subagent_origin: None,
        generation_id: None,
        action_id: None,
        interaction: Interaction::Approval {
            title: title.into(),
            detail: "{\"command\":\"echo hi\"}".into(),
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
    }
}

// Constructs a 3-question interaction covering single-select, multi-select, free-text, and sensitive fields.
fn build_multi_question_request(turn_id: Uuid) -> InteractionRequest {
    InteractionRequest {
        id: Uuid::new_v4(),
        turn_id,
        subagent_origin: None,
        generation_id: None,
        action_id: None,
        interaction: Interaction::Question {
            questions: vec![
                Question {
                    id: "q-env".into(),
                    prompt: "Select target environment".into(),
                    options: vec![
                        InteractionOption {
                            id: "opt-staging".into(),
                            label: "Staging".into(),
                            description: Some("Pre-production cluster".into()),
                            kind: None,
                        },
                        InteractionOption {
                            id: "opt-prod".into(),
                            label: "Production".into(),
                            description: None,
                            kind: None,
                        },
                    ],
                    multiple: false,
                    allows_text: false,
                    sensitive: false,
                    ..Question::default()
                },
                Question {
                    id: "q-checks".into(),
                    prompt: "Which checks should run?".into(),
                    options: vec![
                        InteractionOption {
                            id: "chk-lint".into(),
                            label: "Lint".into(),
                            description: None,
                            kind: None,
                        },
                        InteractionOption {
                            id: "chk-test".into(),
                            label: "Tests".into(),
                            description: None,
                            kind: None,
                        },
                    ],
                    multiple: true,
                    allows_text: true,
                    sensitive: false,
                    ..Question::default()
                },
                Question {
                    id: "q-token".into(),
                    prompt: "Provide deploy token".into(),
                    options: vec![],
                    multiple: false,
                    allows_text: true,
                    sensitive: true,
                    ..Question::default()
                },
            ],
        },
    }
}

// Encodes an accepted InteractionReply into a deterministic text assertion string.
fn summarize_reply(reply: InteractionReply) -> String {
    match reply {
        InteractionReply::Dismiss => "dismissed".into(),
        InteractionReply::Choose { option_id } => format!("choose:{option_id}"),
        InteractionReply::Answer { answers } => answers
            .into_iter()
            .map(|(question_id, answer)| match answer {
                QuestionAnswer::Choices { option_ids } => {
                    format!("{question_id}={}", option_ids.join("+"))
                }
                QuestionAnswer::Text { text } => format!("{question_id}={text}"),
            })
            .collect::<Vec<_>>()
            .join(";"),
    }
}

/// Verifies multi-question validation, verbatim option IDs, dismiss, and duplicate-click rejection.
#[tokio::test]
async fn question_interaction_validates_multi_question_replies_and_duplicate_clicks() {
    let folder = tempfile::tempdir().unwrap();
    let (adapter, _) = InteractionReplayAdapter::new();
    let runtime = pamu_agent_runtime::RuntimeBuilder::new(
        folder.path().join("questions.sqlite3"),
        [Arc::new(adapter) as _],
    )
    .build()
    .unwrap();
    let thread = new_thread(&runtime, folder.path(), "interaction-replay").await;
    let mut sub = runtime.subscribe(thread).await.unwrap();
    let limit = Duration::from_secs(3);

    runtime
        .send(thread, Uuid::new_v4(), "multi-question".into())
        .await
        .unwrap();
    let ThreadChange::InteractionOpened { request } = next_change(&mut sub, limit, |c| {
        matches!(c, ThreadChange::InteractionOpened { .. })
    })
    .await
    else {
        unreachable!()
    };

    // Missing questions and invalid single-select/blank-text answers must fail with InvalidReply.
    assert!(matches!(
        runtime
            .respond(
                thread,
                request.id,
                InteractionReply::Answer {
                    answers: BTreeMap::from([(
                        "q-env".into(),
                        QuestionAnswer::Choices {
                            option_ids: vec!["opt-staging".into()],
                        },
                    )]),
                },
            )
            .await,
        Err(RuntimeError::Core(
            pamu_agent_runtime::RuntimeCoreError::InvalidReply
        ))
    ));
    let invalid = BTreeMap::from([
        (
            "q-env".into(),
            QuestionAnswer::Choices {
                option_ids: vec!["opt-staging".into(), "opt-prod".into()],
            },
        ),
        (
            "q-checks".into(),
            QuestionAnswer::Choices {
                option_ids: vec!["chk-lint".into()],
            },
        ),
        (
            "q-token".into(),
            QuestionAnswer::Text { text: "   ".into() },
        ),
    ]);
    assert!(matches!(
        runtime
            .respond(
                thread,
                request.id,
                InteractionReply::Answer { answers: invalid }
            )
            .await,
        Err(RuntimeError::Core(
            pamu_agent_runtime::RuntimeCoreError::InvalidReply
        ))
    ));

    // Valid answers for all 3 questions succeed and immediate duplicate click returns RequestClosed.
    let valid = BTreeMap::from([
        (
            "q-env".into(),
            QuestionAnswer::Choices {
                option_ids: vec!["opt-prod".into()],
            },
        ),
        (
            "q-checks".into(),
            QuestionAnswer::Choices {
                option_ids: vec!["chk-lint".into(), "chk-test".into()],
            },
        ),
        (
            "q-token".into(),
            QuestionAnswer::Text {
                text: "secret-42".into(),
            },
        ),
    ]);
    runtime
        .respond(
            thread,
            request.id,
            InteractionReply::Answer {
                answers: valid.clone(),
            },
        )
        .await
        .unwrap();
    assert!(matches!(
        runtime
            .respond(
                thread,
                request.id,
                InteractionReply::Answer { answers: valid }
            )
            .await,
        Err(RuntimeError::Core(
            pamu_agent_runtime::RuntimeCoreError::RequestClosed
        ))
    ));
    next_change(&mut sub, limit, |c| {
        matches!(
            c,
            ThreadChange::TurnState {
                status: TurnStatus::Completed,
                ..
            }
        )
    })
    .await;
    let snap = runtime.snapshot(thread).await.unwrap();
    assert!(snap.requests.is_empty());
    assert_eq!(
        snap.turns[0].response,
        "q-checks=chk-lint+chk-test;q-env=opt-prod;q-token=secret-42"
    );

    // Dismiss settles an open question cleanly.
    runtime
        .send(thread, Uuid::new_v4(), "multi-question".into())
        .await
        .unwrap();
    let ThreadChange::InteractionOpened { request: req2 } = next_change(&mut sub, limit, |c| {
        matches!(c, ThreadChange::InteractionOpened { .. })
    })
    .await
    else {
        unreachable!()
    };
    runtime
        .respond(thread, req2.id, InteractionReply::Dismiss)
        .await
        .unwrap();
    next_change(&mut sub, limit, |c| {
        matches!(
            c,
            ThreadChange::TurnState {
                status: TurnStatus::Completed,
                ..
            }
        )
    })
    .await;
    assert_eq!(
        runtime.snapshot(thread).await.unwrap().turns[1].response,
        "dismissed"
    );
    runtime.shutdown().await;
}

/// Verifies snapshot() preserves exact FIFO arrival order regardless of request UUID sorting.
#[tokio::test]
async fn snapshot_preserves_fifo_interaction_queue_order() {
    let folder = tempfile::tempdir().unwrap();
    let (adapter, _) = InteractionReplayAdapter::new();
    let runtime = pamu_agent_runtime::RuntimeBuilder::new(
        folder.path().join("fifo.sqlite3"),
        [Arc::new(adapter) as _],
    )
    .build()
    .unwrap();
    let thread = new_thread(&runtime, folder.path(), "interaction-replay").await;
    let mut sub = runtime.subscribe(thread).await.unwrap();
    let limit = Duration::from_secs(3);

    runtime
        .send(thread, Uuid::new_v4(), "fifo-queue".into())
        .await
        .unwrap();
    next_change(&mut sub, limit, |c| {
        matches!(c, ThreadChange::InteractionOpened { request } if request.id == Uuid::from_u128(10))
    })
    .await;

    let snap = runtime.snapshot(thread).await.unwrap();
    let ids: Vec<Uuid> = snap.requests.iter().map(|request| request.id).collect();
    assert_eq!(ids, vec![Uuid::from_u128(20), Uuid::from_u128(10)]);
    runtime.shutdown().await;
}

/// Verifies the 15-second interrupt watchdog settles an unresponsive provider, sends Shutdown, and restores usability.
#[tokio::test(start_paused = true)]
async fn interrupt_watchdog_settles_unresponsive_provider_at_deadline() {
    let folder = tempfile::tempdir().unwrap();
    let (adapter, shutdowns) = InteractionReplayAdapter::new();
    let runtime = pamu_agent_runtime::RuntimeBuilder::new(
        folder.path().join("watchdog.sqlite3"),
        [Arc::new(adapter) as _],
    )
    .build()
    .unwrap();
    let thread = new_thread(&runtime, folder.path(), "interaction-replay").await;
    let mut sub = runtime.subscribe(thread).await.unwrap();
    let limit = Duration::from_secs(3);

    let turn_id = Uuid::new_v4();
    runtime
        .send(thread, turn_id, "hang-on-interrupt".into())
        .await
        .unwrap();
    let ThreadChange::InteractionOpened { request } = next_change(&mut sub, limit, |c| {
        matches!(c, ThreadChange::InteractionOpened { .. })
    })
    .await
    else {
        unreachable!()
    };

    // Interrupt immediately enters Stopping, is idempotent on repeat, and closes pending requests.
    runtime.interrupt(thread, turn_id).await.unwrap();
    runtime.interrupt(thread, turn_id).await.unwrap();
    // Yield once so the spawned stop_watchdog task registers its 15-second deadline at t = 0.
    tokio::task::yield_now().await;

    next_change(&mut sub, limit, |c| {
        matches!(c, ThreadChange::InteractionClosed { request_id } if *request_id == request.id)
    })
    .await;
    assert!(runtime.snapshot(thread).await.unwrap().requests.is_empty());
    assert!(matches!(
        runtime
            .respond(
                thread,
                request.id,
                InteractionReply::Choose {
                    option_id: "allow".into(),
                },
            )
            .await,
        Err(RuntimeError::Core(
            pamu_agent_runtime::RuntimeCoreError::RequestClosed
        ))
    ));

    // Just before 15s, turn remains Stopping; crossing 15s forces Interrupted and tears down hung session.
    advance(INTERRUPT_DEADLINE - Duration::from_millis(100)).await;
    tokio::task::yield_now().await;
    assert_eq!(
        runtime.snapshot(thread).await.unwrap().turns[0].status,
        TurnStatus::Stopping
    );

    advance(Duration::from_millis(200)).await;
    next_change(&mut sub, limit, |c| {
        matches!(
            c,
            ThreadChange::TurnState {
                status: TurnStatus::Interrupted,
                ..
            }
        )
    })
    .await;
    tokio::task::yield_now().await;
    assert_eq!(shutdowns.load(Ordering::SeqCst), 1);
    assert!(matches!(
        runtime.interrupt(thread, turn_id).await,
        Err(RuntimeError::Core(
            pamu_agent_runtime::RuntimeCoreError::TurnNotActive
        ))
    ));

    // Reclaimed thread cleanly accepts a fresh follow-up turn.
    let follow_up = Uuid::new_v4();
    runtime
        .send(thread, follow_up, "after-watchdog".into())
        .await
        .unwrap();
    next_change(&mut sub, limit, |c| {
        matches!(
            c,
            ThreadChange::TurnState {
                turn_id: id,
                status: TurnStatus::Completed,
                ..
            } if *id == follow_up
        )
    })
    .await;
    assert_eq!(
        runtime.snapshot(thread).await.unwrap().turns[1].response,
        "echo:after-watchdog"
    );
    runtime.shutdown().await;
}

/// Verifies sensitive approval fields are redacted with an accurate hidden-field count and that
/// `respond_guarded` rejects stale `generation_id`/`action_id` replies without closing the request.
#[tokio::test]
async fn interaction_redacts_sensitive_fields_and_rejects_stale_generation_or_action_replies() {
    let folder = tempfile::tempdir().unwrap();
    let (adapter, _shutdowns) = InteractionReplayAdapter::new();
    let runtime = pamu_agent_runtime::RuntimeBuilder::new(
        folder.path().join("redaction.sqlite3"),
        [Arc::new(adapter) as _],
    )
    .build()
    .unwrap();
    let thread = new_thread(&runtime, folder.path(), "interaction-replay").await;
    let mut sub = runtime.subscribe(thread).await.unwrap();
    let limit = Duration::from_secs(5);

    let turn_id = Uuid::new_v4();
    runtime
        .send(thread, turn_id, "sensitive-approval".into())
        .await
        .unwrap();

    let opened = next_change(&mut sub, limit, |c| {
        matches!(c, ThreadChange::InteractionOpened { .. })
    })
    .await;
    let request = match opened {
        ThreadChange::InteractionOpened { request } => request,
        other => panic!("expected InteractionOpened, got {other:?}"),
    };

    let generation_id = request
        .generation_id
        .expect("runtime stamps connection generation_id");
    let action_id = request.action_id.expect("runtime stamps unique action_id");

    match &request.interaction {
        Interaction::Approval {
            detail,
            command,
            url,
            redacted_field_count,
            ..
        } => {
            assert_eq!(url.as_deref(), Some("https://example.com/oauth"));
            assert_eq!(*redacted_field_count, 3);
            let detail_text = detail.as_str();
            assert!(!detail_text.contains("demo_value_aaa"));
            assert!(!detail_text.contains("demo_bbb"));
            assert!(detail_text.contains("github"));
            let command_text = command.as_deref().unwrap_or_default();
            assert!(!command_text.contains("demo_password"));
            assert!(command_text.contains("login"));
        }
        other => panic!("expected Approval interaction, got {other:?}"),
    }

    let reply = InteractionReply::Choose {
        option_id: "accept".into(),
    };

    // Wrong generation_id must be rejected without closing the live interaction.
    let stale_gen = runtime
        .respond_guarded(
            thread,
            request.id,
            reply.clone(),
            Some(Uuid::new_v4()),
            Some(action_id),
        )
        .await;
    assert!(matches!(
        stale_gen,
        Err(RuntimeError::Core(
            pamu_agent_runtime::RuntimeCoreError::RequestClosed
        ))
    ));

    // Wrong action_id must be rejected without closing the live interaction.
    let stale_action = runtime
        .respond_guarded(
            thread,
            request.id,
            reply.clone(),
            Some(generation_id),
            Some(Uuid::new_v4()),
        )
        .await;
    assert!(matches!(
        stale_action,
        Err(RuntimeError::Core(
            pamu_agent_runtime::RuntimeCoreError::RequestClosed
        ))
    ));

    // Matching generation_id and action_id succeeds and completes the turn.
    runtime
        .respond_guarded(
            thread,
            request.id,
            reply,
            Some(generation_id),
            Some(action_id),
        )
        .await
        .unwrap();

    next_change(&mut sub, limit, |c| {
        matches!(
            c,
            ThreadChange::TurnState {
                turn_id: id,
                status: TurnStatus::Completed,
                ..
            } if *id == turn_id
        )
    })
    .await;
    assert_eq!(
        runtime.snapshot(thread).await.unwrap().turns[0].response,
        "choose:accept"
    );
    runtime.shutdown().await;
}
