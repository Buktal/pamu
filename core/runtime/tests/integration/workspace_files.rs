//! Integration tests for `AgentRuntime` workspace file search, zero-hit forced rescan,
//! batch reference validation, and non-blocking structured reference forwarding during `send_turn`.

use crate::common;
use crate::common::ProviderCapabilitiesTestExt;

use std::{
    fs,
    sync::{Arc, Mutex},
};

use pamu_agent_runtime::{
    ExecutionRoot, WorkspaceFilesService, WorkspaceRoots, workspace_files::WorkspaceReferenceIssue,
};
use pamu_provider_api::{
    PermissionMode, ProviderAdapter, ProviderCapabilities, ProviderCommand, ProviderDescription,
    ProviderEvent, ProviderFuture, ProviderSession, ProviderStatus, SessionContext, TurnInput,
    TurnStatus, WorkspaceReference, WorkspaceReferenceKind,
};
use tokio::sync::mpsc;
use uuid::Uuid;

use common::{new_thread, wait_turn_terminal};

/// Verifies text previews expose bounded display data alongside optimistic-concurrency version tokens.
#[tokio::test]
async fn read_only_preview_exposes_only_bounded_display_data() {
    let directory = tempfile::tempdir().unwrap();
    fs::write(directory.path().join("note.txt"), "\u{feff}hello\r\n").unwrap();
    let workspace_id = Uuid::new_v4();
    let files = WorkspaceFilesService::new(WorkspaceRoots::in_memory([(
        workspace_id,
        directory.path().to_path_buf(),
    )]));
    let preview = files
        .read_file_preview(ExecutionRoot::new(workspace_id, None), "note.txt".into())
        .await
        .unwrap();

    let mut json = serde_json::to_value(preview).unwrap();
    let modified = json
        .as_object_mut()
        .unwrap()
        .remove("modifiedUnixMs")
        .unwrap();
    assert!(modified.as_u64().is_some());
    assert_eq!(
        json,
        serde_json::json!({
            "kind": "text",
            "relativePath": "note.txt",
            "content": "hello\r\n",
            "byteLength": 10,
            "lineCount": 1,
            "truncated": false,
            "limitBytes": 8 * 1024 * 1024,
            "extension": "txt",
            "contentSha256": "ce1147fdc2c0b2bae8886109c9ea731213a5bd591e0755f1fc3ec699b5f0b003",
            "editable": true
        })
    );
}

/// Minimal mock provider recording received `TurnInput` payloads and completing turns immediately.
struct RecordingAdapter {
    id: &'static str,
    received: Arc<Mutex<Vec<TurnInput>>>,
}

impl RecordingAdapter {
    /// Creates a new recording mock provider with a shared received-input log.
    fn new(id: &'static str) -> (Arc<Self>, Arc<Mutex<Vec<TurnInput>>>) {
        let received = Arc::new(Mutex::new(Vec::new()));
        (
            Arc::new(Self {
                id,
                received: received.clone(),
            }),
            received,
        )
    }
}

impl ProviderAdapter for RecordingAdapter {
    /// Returns mock provider capabilities.
    fn description(&self) -> ProviderDescription {
        ProviderDescription {
            id: self.id,
            name: self.id,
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

    /// Reports a static unavailable probe status not exercised by runtime send tests.
    fn probe(
        &self,
        _settings: pamu_provider_api::ResolvedProviderLaunch,
    ) -> ProviderFuture<ProviderStatus> {
        Box::pin(async { ProviderStatus::unavailable("mock") })
    }

    /// Spawns a mock session loop that records every `TurnInput` and completes the turn.
    fn connect(
        &self,
        _context: SessionContext,
    ) -> ProviderFuture<Result<ProviderSession, pamu_provider_api::ProviderError>> {
        let received = self.received.clone();
        Box::pin(async move {
            let (cmd_tx, mut cmd_rx) = mpsc::channel(16);
            let (ev_tx, ev_rx) = mpsc::channel(32);
            tokio::spawn(async move {
                while let Some(command) = cmd_rx.recv().await {
                    match command {
                        ProviderCommand::Start { turn_id, input } => {
                            received.lock().unwrap().push(input);
                            let _ = ev_tx.send(ProviderEvent::TurnStarted { turn_id }).await;
                            let _ = ev_tx
                                .send(ProviderEvent::TextDelta {
                                    turn_id,
                                    text: "ok".into(),
                                })
                                .await;
                            let _ = ev_tx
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
                events: ev_rx,
            })
        })
    }
}

/// Verifies `AgentRuntime::search_workspace_files` excludes ignored dirs and rescans once on zero hits.
#[tokio::test]
async fn runtime_search_workspace_files_excludes_ignored_and_rescans_on_zero_hit() {
    let dir = tempfile::tempdir().unwrap();
    let workspace = dir.path().join("repo");
    fs::create_dir_all(workspace.join(".git")).unwrap();
    fs::write(workspace.join(".git/HEAD"), "ref: refs/heads/main\n").unwrap();
    fs::write(workspace.join(".gitignore"), "node_modules/\n").unwrap();
    fs::create_dir_all(workspace.join("node_modules/dep")).unwrap();
    fs::write(workspace.join("node_modules/dep/index.js"), "").unwrap();
    fs::create_dir_all(workspace.join("src")).unwrap();
    fs::write(workspace.join("src/app.ts"), "export const x = 1;").unwrap();

    let workspace_files = WorkspaceFilesService::new(WorkspaceRoots::in_memory([]));

    let initial = workspace_files
        .search_files(workspace.clone(), String::new(), false, Some(50))
        .await
        .unwrap();
    let paths: Vec<&str> = initial
        .entries
        .iter()
        .map(|entry| entry.relative_path.as_str())
        .collect();
    assert!(paths.contains(&"src/app.ts"));
    assert!(paths.contains(&".gitignore"));
    assert!(!paths.iter().any(|p| *p == ".git" || p.starts_with(".git/")));
    assert!(!paths.iter().any(|p| p.contains("node_modules")));

    // Create a file after caching; a non-empty zero-hit query must trigger one automatic forced rescan.
    fs::write(workspace.join("src/external_created.ts"), "export {}").unwrap();
    let rescan = workspace_files
        .search_files(workspace, "external_created".into(), false, Some(50))
        .await
        .unwrap();
    assert!(rescan.rescanned);
    assert_eq!(rescan.entries.len(), 1);
    assert_eq!(rescan.entries[0].relative_path, "src/external_created.ts");
}

/// Verifies `AgentRuntime::send_turn` persists valid structured references and blocks invalid ones at the runtime boundary.
#[tokio::test]
async fn runtime_send_turn_passes_missing_and_escaping_references_non_blocking() {
    let dir = tempfile::tempdir().unwrap();
    let workspace = dir.path().join("repo");
    fs::create_dir_all(workspace.join("src")).unwrap();
    fs::write(workspace.join("src/main.rs"), "fn main() {}").unwrap();

    let (adapter, received) = RecordingAdapter::new("fake");
    let services = pamu_agent_runtime::RuntimeBuilder::new(
        dir.path().join("agent.sqlite3"),
        [adapter as Arc<dyn ProviderAdapter>],
    )
    .build_services()
    .unwrap();
    let runtime = &services.runtime;
    let thread_id = new_thread(runtime, &workspace, "fake").await;

    // Missing and escaping structured references remain non-blocking and are preserved verbatim.
    let missing_turn_id = Uuid::new_v4();
    runtime
        .send_turn(
            thread_id,
            missing_turn_id,
            TurnInput {
                prompt: "Inspect [missing.rs](./src/missing.rs)".into(),
                attachments: vec![],
                references: vec![WorkspaceReference {
                    relative_path: "src/missing.rs".into(),
                    label: "missing.rs".into(),
                    kind: WorkspaceReferenceKind::File,
                }],
                permission_mode: PermissionMode::ReadOnly,
                model_id: None,
                reasoning_effort: None,
                skills: Vec::new(),
                handoff_context: None,
            },
        )
        .await
        .unwrap();
    assert_eq!(
        wait_turn_terminal(runtime, thread_id, missing_turn_id).await,
        TurnStatus::Completed
    );

    let escape_turn_id = Uuid::new_v4();
    runtime
        .send_turn(
            thread_id,
            escape_turn_id,
            TurnInput {
                prompt: "Inspect outside".into(),
                attachments: vec![],
                references: vec![WorkspaceReference {
                    relative_path: "../outside.txt".into(),
                    label: "outside.txt".into(),
                    kind: WorkspaceReferenceKind::File,
                }],
                permission_mode: PermissionMode::ReadOnly,
                model_id: None,
                reasoning_effort: None,
                skills: Vec::new(),
                handoff_context: None,
            },
        )
        .await
        .unwrap();
    assert_eq!(
        wait_turn_terminal(runtime, thread_id, escape_turn_id).await,
        TurnStatus::Completed
    );
    let snap = runtime.snapshot(thread_id).await.unwrap();
    let escape_turn = snap.turns.iter().find(|t| t.id == escape_turn_id).unwrap();
    assert_eq!(escape_turn.references[0].relative_path, "../outside.txt");

    // Plain-text `@everyone` and emails with an empty `references` list are never treated as structured references.
    let plain_turn_id = Uuid::new_v4();
    runtime
        .send_turn(
            thread_id,
            plain_turn_id,
            TurnInput {
                prompt: "Notify @everyone and dev@example.com about @Component".into(),
                attachments: vec![],
                references: vec![],
                permission_mode: PermissionMode::ReadOnly,
                model_id: None,
                reasoning_effort: None,
                skills: Vec::new(),
                handoff_context: None,
            },
        )
        .await
        .unwrap();
    assert_eq!(
        wait_turn_terminal(runtime, thread_id, plain_turn_id).await,
        TurnStatus::Completed
    );

    // Valid structured workspace references pass validation, reach the provider, and persist on the turn snapshot.
    let valid_ref = WorkspaceReference {
        relative_path: "src/main.rs".into(),
        label: "main.rs".into(),
        kind: WorkspaceReferenceKind::File,
    };
    let validated = services
        .workspace_files
        .validate_references(workspace.clone(), vec![valid_ref.clone()])
        .await
        .unwrap();
    assert_eq!(validated.len(), 1);
    assert!(validated[0].valid);
    assert_eq!(validated[0].issue, None);

    let valid_turn_id = Uuid::new_v4();
    runtime
        .send_turn(
            thread_id,
            valid_turn_id,
            TurnInput {
                prompt: "Review [main.rs](./src/main.rs)".into(),
                attachments: vec![],
                references: vec![valid_ref.clone()],
                permission_mode: PermissionMode::ReadOnly,
                model_id: None,
                reasoning_effort: None,
                skills: Vec::new(),
                handoff_context: None,
            },
        )
        .await
        .unwrap();
    assert_eq!(
        wait_turn_terminal(runtime, thread_id, valid_turn_id).await,
        TurnStatus::Completed
    );

    let snapshot = runtime.snapshot(thread_id).await.unwrap();
    let persisted = snapshot
        .turns
        .iter()
        .find(|turn| turn.id == valid_turn_id)
        .unwrap();
    assert_eq!(persisted.references, vec![valid_ref.clone()]);
    assert_eq!(
        received.lock().unwrap().last().unwrap().references,
        vec![valid_ref]
    );

    // Deleting the file afterwards causes batch validation to report `Missing`.
    fs::remove_file(workspace.join("src/main.rs")).unwrap();
    let after_delete = services
        .workspace_files
        .validate_references(
            workspace,
            vec![WorkspaceReference {
                relative_path: "src/main.rs".into(),
                label: "main.rs".into(),
                kind: WorkspaceReferenceKind::File,
            }],
        )
        .await
        .unwrap();
    assert!(!after_delete[0].valid);
    assert_eq!(
        after_delete[0].issue,
        Some(WorkspaceReferenceIssue::Missing)
    );
}
