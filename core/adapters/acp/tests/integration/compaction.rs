//! Contract tests verifying ACP dynamic `/compact` capability negotiation:
//! honest rejection when `/compact` is unadvertised, and structured compaction events
//! without plain `TextDelta` when `/compact` is advertised via `AvailableCommandsUpdate`.

use std::{path::Path, time::Duration};

use tokio::time::timeout;
use uuid::Uuid;

use pamu_adapter_acp::AcpAdapter;
use pamu_provider_api::{
    AcpInstanceConfig, AcpSourceKind, CompactionTrigger, PermissionMode, ProviderAdapter,
    ProviderCapabilities, ProviderCommand, ProviderConfig, ProviderEvent, ProviderLaunchSpec,
    ProviderSession, ResolvedProviderLaunch, SessionContext, TurnInput, TurnStatus,
};

/// Builds generic local ACP settings pointing at `tests/fixtures/acp.js` with optional extra flags.
fn acp_fixture_settings(
    peer: &Path,
    instance_id: &str,
    extra_args: Vec<&str>,
) -> ResolvedProviderLaunch {
    ResolvedProviderLaunch::from_spec(ProviderLaunchSpec {
        provider: "acp".into(),
        instance_id: Some(instance_id.into()),
        executable_path: Some(peer.to_path_buf()),
        server_url: None,
        provider_config: Some(ProviderConfig::Acp(AcpInstanceConfig {
            source: AcpSourceKind::Local,
            command_path: Some(peer.to_string_lossy().into_owned()),
            command_args: extra_args.into_iter().map(str::to_string).collect(),
            ..AcpInstanceConfig::default()
        })),
    })
}

/// Opens a direct ACP provider session, runs one initial turn to settle `AvailableCommandsUpdate`,
/// then returns the live session and the latest negotiated capabilities observed during bootstrap.
async fn open_and_bootstrap(
    settings: ResolvedProviderLaunch,
    workspace: &Path,
) -> (ProviderSession, ProviderCapabilities) {
    let adapter = AcpAdapter::generic();
    let mut caps = adapter.description().capabilities;
    let mut session = adapter
        .connect(SessionContext {
            workspace: workspace.to_path_buf(),
            launch: settings,
            native_session_id: None,
            permission_mode: PermissionMode::Ask,
            model_id: None,
            reasoning_effort: None,
            workspace_trust: Default::default(),
        })
        .await
        .expect("connect ACP fixture session");

    let init_turn = Uuid::new_v4();
    session
        .commands
        .send(ProviderCommand::Start {
            turn_id: init_turn,
            input: TurnInput {
                prompt: "hello".into(),
                attachments: Vec::new(),
                references: Vec::new(),
                skills: Vec::new(),
                handoff_context: None,
                permission_mode: PermissionMode::Ask,
                model_id: None,
                reasoning_effort: None,
            },
        })
        .await
        .expect("send bootstrap turn");

    timeout(Duration::from_secs(15), async {
        while let Some(event) = session.events.recv().await {
            match event {
                ProviderEvent::CapabilitiesUpdated { capabilities } => {
                    caps = capabilities;
                }
                ProviderEvent::TurnFinished {
                    turn_id, status, ..
                } if turn_id == init_turn => {
                    assert_eq!(status, TurnStatus::Completed);
                    break;
                }
                _ => {}
            }
        }
    })
    .await
    .expect("bootstrap turn should settle");

    (session, caps)
}

#[tokio::test]
async fn acp_compact_rejects_honestly_when_slash_command_is_unadvertised() {
    let peer = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/acp.js");
    let folder = tempfile::tempdir().unwrap();
    let settings = acp_fixture_settings(&peer, "acp-no-compact", vec![]);
    let (mut session, caps) = open_and_bootstrap(settings, folder.path()).await;

    assert!(
        !caps.compact,
        "ACP peer without /compact must keep compact=false"
    );
    assert!(!caps.compact_custom_instructions);

    let compact_turn = Uuid::new_v4();
    session
        .commands
        .send(ProviderCommand::Compact {
            turn_id: compact_turn,
            custom_instructions: Some("keep errors".into()),
        })
        .await
        .unwrap();

    let mut failed_message = None;
    let mut finished_status = None;
    timeout(Duration::from_secs(10), async {
        while let Some(event) = session.events.recv().await {
            match event {
                ProviderEvent::CompactionFailed { turn_id, message } if turn_id == compact_turn => {
                    failed_message = Some(message);
                }
                ProviderEvent::TurnFinished {
                    turn_id, status, ..
                } if turn_id == compact_turn => {
                    finished_status = Some(status);
                    break;
                }
                _ => {}
            }
        }
    })
    .await
    .expect("unadvertised compact should reject promptly");

    assert!(failed_message.is_some());
    assert_eq!(finished_status, Some(TurnStatus::Failed));
    let _ = session.commands.send(ProviderCommand::Shutdown).await;
}

#[tokio::test]
async fn acp_compact_emits_structured_lifecycle_when_slash_command_is_advertised() {
    let peer = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/acp.js");
    let folder = tempfile::tempdir().unwrap();
    let settings = acp_fixture_settings(&peer, "acp-with-compact", vec!["--with-compact"]);
    let (mut session, caps) = open_and_bootstrap(settings, folder.path()).await;

    assert!(
        caps.compact,
        "ACP peer advertising /compact must negotiate compact=true"
    );
    assert!(
        caps.compact_custom_instructions,
        "ACP peer advertising /compact input hint must negotiate compact_custom_instructions=true"
    );

    let compact_turn = Uuid::new_v4();
    session
        .commands
        .send(ProviderCommand::Compact {
            turn_id: compact_turn,
            custom_instructions: Some("keep API contracts".into()),
        })
        .await
        .unwrap();

    let mut saw_started = false;
    let mut completed_summary = None;
    let mut saw_text_delta = false;
    let mut finished_status = None;
    timeout(Duration::from_secs(10), async {
        while let Some(event) = session.events.recv().await {
            match event {
                ProviderEvent::CompactionStarted { turn_id, trigger }
                    if turn_id == compact_turn =>
                {
                    assert_eq!(trigger, CompactionTrigger::Manual);
                    saw_started = true;
                }
                ProviderEvent::CompactionCompleted {
                    turn_id, summary, ..
                } if turn_id == compact_turn => {
                    completed_summary = summary;
                }
                ProviderEvent::TextDelta { turn_id, .. } if turn_id == compact_turn => {
                    saw_text_delta = true;
                }
                ProviderEvent::TurnFinished {
                    turn_id, status, ..
                } if turn_id == compact_turn => {
                    finished_status = Some(status);
                    break;
                }
                _ => {}
            }
        }
    })
    .await
    .expect("advertised compact should settle");

    assert!(saw_started);
    assert_eq!(
        completed_summary.as_deref(),
        Some("acp-compacted:keep API contracts")
    );
    assert!(
        !saw_text_delta,
        "compact turn must not emit plain TextDelta"
    );
    assert_eq!(finished_status, Some(TurnStatus::Completed));
    let _ = session.commands.send(ProviderCommand::Shutdown).await;
}
