//! Integration tests for thread organization operations:
//! rename validation and title locking, pin/unpin ordering, delete impact previews,
//! and safe hard deletion of both idle and in-flight/pending-approval threads with page reclamation.

use crate::common;
use crate::common::ProviderCapabilitiesTestExt;

use std::{
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
    time::Duration,
};

use pamu_agent_runtime::{
    MAX_THREAD_TITLE_CHARS, RuntimeError, ThreadSearchQuery, ThreadSubscription,
    model::{ArchivedThreadSort, ArchivedThreadsQuery, ThreadChange, ThreadEvent},
};
use pamu_provider_api::{
    Interaction, InteractionOption, InteractionRequest, ProviderAdapter, ProviderAuthStatus,
    ProviderCapabilities, ProviderCommand, ProviderDescription, ProviderEvent, ProviderFuture,
    ProviderSession, ProviderStatus, SessionContext, TurnStatus,
};
use tokio::sync::mpsc;
use uuid::Uuid;

use common::new_thread;

/// Configurable provider fixture recording interrupt/shutdown signals and holding turns open on demand.
struct OrgFixtureAdapter {
    id: &'static str,
    interrupt_signals: Arc<AtomicUsize>,
    shutdown_signals: Arc<AtomicUsize>,
}

impl OrgFixtureAdapter {
    /// Creates a new organization fixture adapter with zeroed lifecycle counters.
    fn new(id: &'static str) -> Self {
        Self {
            id,
            interrupt_signals: Arc::new(AtomicUsize::new(0)),
            shutdown_signals: Arc::new(AtomicUsize::new(0)),
        }
    }
}

impl ProviderAdapter for OrgFixtureAdapter {
    fn description(&self) -> ProviderDescription {
        ProviderDescription {
            id: self.id,
            name: "Org Fixture",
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
        let interrupt_signals = Arc::clone(&self.interrupt_signals);
        let shutdown_signals = Arc::clone(&self.shutdown_signals);
        Box::pin(async move {
            let (commands, mut input) = mpsc::channel(16);
            let (output, events) = mpsc::channel(32);
            tokio::spawn(async move {
                while let Some(command) = input.recv().await {
                    match command {
                        ProviderCommand::Start { turn_id, input } => {
                            let prompt = input.prompt;
                            let _ = output
                                .send(ProviderEvent::SessionBound {
                                    turn_id,
                                    native_session_id: "native-org-session".into(),
                                })
                                .await;
                            let _ = output.send(ProviderEvent::TurnStarted { turn_id }).await;
                            if prompt == "hold-with-approval" {
                                let _ = output
                                    .send(ProviderEvent::InteractionOpened {
                                        request: InteractionRequest {
                                            id: Uuid::new_v4(),
                                            turn_id,
                                            subagent_origin: None,
                                            generation_id: None,
                                            action_id: None,
                                            interaction: Interaction::Approval {
                                                title: "Delete temp files".into(),
                                                detail: "rm -rf /tmp/demo".into(),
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
                                        },
                                    })
                                    .await;
                                continue;
                            }
                            let reply = if prompt.starts_with("bulk:") {
                                "payload-block-".repeat(800)
                            } else {
                                format!("echo:{prompt}")
                            };
                            let _ = output
                                .send(ProviderEvent::TextDelta {
                                    turn_id,
                                    text: reply,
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
                            interrupt_signals.fetch_add(1, Ordering::AcqRel);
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
                        ProviderCommand::Shutdown => {
                            shutdown_signals.fetch_add(1, Ordering::AcqRel);
                            break;
                        }
                    }
                }
            });
            Ok(ProviderSession { commands, events })
        })
    }
}

/// Receives the next live `ThreadEvent` within a bounded test timeout.
async fn recv_event(sub: &mut ThreadSubscription) -> ThreadEvent {
    tokio::time::timeout(Duration::from_secs(3), sub.events.recv())
        .await
        .expect("timed out waiting for thread event")
        .expect("subscription channel closed unexpectedly")
}

/// Verifies rename validation boundaries (empty, 120-char cap, 121-char rejection) and title lock protection.
#[tokio::test]
async fn renames_thread_with_validation_title_lock_and_fts_sync() {
    let dir = tempfile::tempdir().unwrap();
    let workspace = dir.path().join("repo");
    std::fs::create_dir_all(&workspace).unwrap();
    let adapter: Arc<dyn ProviderAdapter> = Arc::new(OrgFixtureAdapter::new("org-rename"));
    let runtime =
        pamu_agent_runtime::RuntimeBuilder::new(dir.path().join("agent.sqlite3"), [adapter])
            .build()
            .unwrap();

    let thread_id = new_thread(&runtime, &workspace, "org-rename").await;
    let mut sub = runtime.subscribe(thread_id).await.unwrap();

    // Blank / whitespace-only titles are rejected cleanly.
    let err_empty = runtime
        .rename_thread(thread_id, "   \n\t  ".into())
        .await
        .unwrap_err();
    assert!(matches!(
        err_empty,
        RuntimeError::Core(pamu_agent_runtime::RuntimeCoreError::EmptyThreadTitle)
    ));

    // Exact 120-character title succeeds; 121-character title is rejected.
    let exact_120 = "字".repeat(MAX_THREAD_TITLE_CHARS);
    let renamed_120 = runtime
        .rename_thread(thread_id, format!("  {exact_120}  "))
        .await
        .unwrap();
    assert_eq!(renamed_120.title.as_deref(), Some(exact_120.as_str()));
    assert!(renamed_120.is_title_locked);

    let over_120 = "字".repeat(MAX_THREAD_TITLE_CHARS + 1);
    let err_long = runtime
        .rename_thread(thread_id, over_120)
        .await
        .unwrap_err();
    assert!(matches!(
        err_long,
        RuntimeError::Core(pamu_agent_runtime::RuntimeCoreError::ThreadTitleTooLong)
    ));

    // Broadcasted metadata event carries updated title and lock state.
    let event = recv_event(&mut sub).await;
    assert!(matches!(
        event.change,
        ThreadChange::ThreadMetadataUpdated {
            title: Some(ref t),
            is_title_locked: true,
            pinned_at: None,
            archived_at: None,
            ..
        } if t == &exact_120
    ));

    // Rename to a distinct custom title, then send a first turn and confirm auto-title does NOT overwrite it.
    let locked = runtime
        .rename_thread(thread_id, "自定义核心架构讨论".into())
        .await
        .unwrap();
    assert_eq!(locked.title.as_deref(), Some("自定义核心架构讨论"));
    assert!(locked.is_title_locked);

    let turn_id = Uuid::new_v4();
    runtime
        .send(thread_id, turn_id, "首条消息不应覆盖手动标题".into())
        .await
        .unwrap();
    loop {
        if let ThreadChange::TurnState {
            status: TurnStatus::Completed,
            ..
        } = recv_event(&mut sub).await.change
        {
            break;
        }
    }

    let snapshot = runtime.snapshot(thread_id).await.unwrap();
    assert_eq!(snapshot.thread.title.as_deref(), Some("自定义核心架构讨论"));
    assert!(snapshot.thread.is_title_locked);
    assert_eq!(
        snapshot.thread.native_session_id.as_deref(),
        Some("native-org-session")
    );

    // FTS5 index reflects the renamed title and turn content.
    let fts_res = runtime
        .search_threads(ThreadSearchQuery {
            query: "核心架构".into(),
            workspace_id: None,
            limit: None,
            include_archived: false,
        })
        .await
        .unwrap();
    assert_eq!(
        fts_res.hits.iter().map(|h| h.thread_id).collect::<Vec<_>>(),
        vec![thread_id]
    );
}

/// Verifies pin/unpin ordering (pinned first by most recently pinned, then unpinned by updated_at DESC)
/// and rejects pinning an archived thread.
#[tokio::test]
async fn orders_pinned_threads_first_and_rejects_pinning_archived_thread() {
    let dir = tempfile::tempdir().unwrap();
    let workspace = dir.path().join("repo");
    std::fs::create_dir_all(&workspace).unwrap();
    let adapter: Arc<dyn ProviderAdapter> = Arc::new(OrgFixtureAdapter::new("org-pin"));
    let runtime =
        pamu_agent_runtime::RuntimeBuilder::new(dir.path().join("agent.sqlite3"), [adapter])
            .build()
            .unwrap();

    let t1_id = new_thread(&runtime, &workspace, "org-pin").await;
    let t1_updated = runtime.snapshot(t1_id).await.unwrap().thread.updated_at;
    tokio::time::sleep(Duration::from_millis(5)).await;
    let t2_id = new_thread(&runtime, &workspace, "org-pin").await;
    let t2_updated = runtime.snapshot(t2_id).await.unwrap().thread.updated_at;
    tokio::time::sleep(Duration::from_millis(5)).await;
    let t3_id = new_thread(&runtime, &workspace, "org-pin").await;

    // Default unpinned order: most recently updated first (t3, t2, t1).
    let initial: Vec<Uuid> = runtime
        .threads()
        .await
        .unwrap()
        .into_iter()
        .map(|t| t.id)
        .collect();
    assert_eq!(initial, vec![t3_id, t2_id, t1_id]);

    // Pin t1 first, then pin t2 later -> t2 (most recently pinned) -> t1 -> t3 (unpinned).
    let pinned_t1 = runtime.set_thread_pinned(t1_id, true).await.unwrap();
    assert!(pinned_t1.pinned_at.is_some());
    assert_eq!(pinned_t1.updated_at, t1_updated);
    tokio::time::sleep(Duration::from_millis(5)).await;
    let pinned_t2 = runtime.set_thread_pinned(t2_id, true).await.unwrap();
    assert!(pinned_t2.pinned_at.unwrap() >= pinned_t1.pinned_at.unwrap());

    let pinned_order: Vec<Uuid> = runtime
        .threads()
        .await
        .unwrap()
        .into_iter()
        .map(|t| t.id)
        .collect();
    assert_eq!(pinned_order, vec![t2_id, t1_id, t3_id]);

    // Unpinning t2 returns it below pinned t1 and preserves recency relative to t3 (t1, t3, t2).
    let unpinned_t2 = runtime.set_thread_pinned(t2_id, false).await.unwrap();
    assert_eq!(unpinned_t2.pinned_at, None);
    assert_eq!(unpinned_t2.updated_at, t2_updated);
    let after_unpin: Vec<Uuid> = runtime
        .threads()
        .await
        .unwrap()
        .into_iter()
        .map(|t| t.id)
        .collect();
    assert_eq!(after_unpin, vec![t1_id, t3_id, t2_id]);

    // Archive t3 through the public interface and confirm pinning it is rejected.
    runtime.archive_thread(t3_id).await.unwrap();
    let pin_err = runtime.set_thread_pinned(t3_id, true).await.unwrap_err();
    assert!(matches!(
        pin_err,
        RuntimeError::Core(pamu_agent_runtime::RuntimeCoreError::ArchivedThreadCannotPin)
    ));
    // Active thread list excludes archived t3.
    let active_ids: Vec<Uuid> = runtime
        .threads()
        .await
        .unwrap()
        .into_iter()
        .map(|t| t.id)
        .collect();
    assert_eq!(active_ids, vec![t1_id, t2_id]);
}

/// Verifies delete preview and hard delete of an idle populated thread cascade-cleans local records,
/// preserves sibling threads, clears FTS5 entries, and reclaims SQLite pages via `incremental_vacuum`.
#[tokio::test]
async fn previews_and_hard_deletes_idle_thread_reclaiming_sqlite_pages() {
    let dir = tempfile::tempdir().unwrap();
    let workspace = dir.path().join("repo");
    std::fs::create_dir_all(&workspace).unwrap();
    let adapter: Arc<dyn ProviderAdapter> = Arc::new(OrgFixtureAdapter::new("org-del"));
    let runtime =
        pamu_agent_runtime::RuntimeBuilder::new(dir.path().join("agent.sqlite3"), [adapter])
            .build()
            .unwrap();

    let victim_id = new_thread(&runtime, &workspace, "org-del").await;
    let survivor_id = new_thread(&runtime, &workspace, "org-del").await;
    runtime
        .rename_thread(victim_id, "待删除大型会话".into())
        .await
        .unwrap();
    let mut sub = runtime.subscribe(victim_id).await.unwrap();

    // Populate several bulk turns so SQLite allocates enough pages to measurably reclaim on delete.
    for index in 0..8 {
        let turn_id = Uuid::new_v4();
        runtime
            .send(victim_id, turn_id, format!("bulk:{index}"))
            .await
            .unwrap();
        loop {
            if let ThreadChange::TurnState {
                status: TurnStatus::Completed,
                ..
            } = recv_event(&mut sub).await.change
            {
                break;
            }
        }
    }
    drop(sub);

    let preview = runtime.preview_thread_delete(victim_id).await.unwrap();
    assert_eq!(preview.thread_id, victim_id);
    assert_eq!(preview.thread_title.as_deref(), Some("待删除大型会话"));
    assert_eq!(preview.local_turn_count, 8);
    assert!(!preview.has_active_turn);
    assert_eq!(preview.pending_interaction_count, 0);
    assert!(preview.has_native_session);
    assert!(!preview.is_archived);

    let result = runtime.delete_thread(victim_id).await.unwrap();
    assert_eq!(result.thread_id, victim_id);
    assert!(!result.stopped_active_turn);
    assert_eq!(result.closed_pending_interactions, 0);
    assert!(
        result.reclaimed_pages > 0,
        "expected incremental_vacuum to reclaim freed pages after deleting populated thread"
    );

    // Victim is completely gone from threads, turns, turn_items, and FTS5, while survivor remains intact.
    assert!(matches!(
        runtime.snapshot(victim_id).await,
        Err(RuntimeError::Core(
            pamu_agent_runtime::RuntimeCoreError::ThreadNotFound
        ))
    ));
    let remaining = runtime.threads().await.unwrap();
    assert_eq!(remaining.len(), 1);
    assert_eq!(remaining[0].id, survivor_id);

    let title_hits = runtime
        .search_threads(ThreadSearchQuery {
            query: "待删除大型会话".into(),
            workspace_id: None,
            limit: None,
            include_archived: false,
        })
        .await
        .unwrap();
    assert!(title_hits.hits.is_empty());
    let body_hits = runtime
        .search_threads(ThreadSearchQuery {
            query: "payload-block".into(),
            workspace_id: None,
            limit: None,
            include_archived: false,
        })
        .await
        .unwrap();
    assert!(body_hits.hits.is_empty());
}

/// Verifies deleting a thread with an active turn and pending approval stops the turn,
/// shuts down the provider session cleanly, closes interactions, and removes all local records.
#[tokio::test]
async fn hard_deletes_running_thread_with_pending_approval_and_reclaims_session() {
    let dir = tempfile::tempdir().unwrap();
    let workspace = dir.path().join("repo");
    std::fs::create_dir_all(&workspace).unwrap();
    let adapter = Arc::new(OrgFixtureAdapter::new("org-live"));
    let interrupt_signals = Arc::clone(&adapter.interrupt_signals);
    let shutdown_signals = Arc::clone(&adapter.shutdown_signals);
    let provider: Arc<dyn ProviderAdapter> = adapter;
    let runtime =
        pamu_agent_runtime::RuntimeBuilder::new(dir.path().join("agent.sqlite3"), [provider])
            .build()
            .unwrap();

    let thread_id = new_thread(&runtime, &workspace, "org-live").await;
    let mut sub = runtime.subscribe(thread_id).await.unwrap();

    let turn_id = Uuid::new_v4();
    runtime
        .send(thread_id, turn_id, "hold-with-approval".into())
        .await
        .unwrap();
    loop {
        if matches!(
            recv_event(&mut sub).await.change,
            ThreadChange::InteractionOpened { .. }
        ) {
            break;
        }
    }

    let preview = runtime.preview_thread_delete(thread_id).await.unwrap();
    assert!(preview.has_active_turn);
    assert_eq!(preview.pending_interaction_count, 1);
    assert!(preview.has_native_session);
    assert_eq!(preview.local_turn_count, 1);

    let result = runtime.delete_thread(thread_id).await.unwrap();
    assert!(result.stopped_active_turn);
    assert_eq!(result.closed_pending_interactions, 1);
    assert!(interrupt_signals.load(Ordering::Acquire) >= 1);
    assert_eq!(shutdown_signals.load(Ordering::Acquire), 1);

    // Live connection, exit summary, and SQLite records are all completely cleared.
    let exit_summary = runtime.exit_summary().await;
    assert!(!exit_summary.has_pending_work());
    assert!(matches!(
        runtime.snapshot(thread_id).await,
        Err(RuntimeError::Core(
            pamu_agent_runtime::RuntimeCoreError::ThreadNotFound
        ))
    ));
    assert!(runtime.threads().await.unwrap().is_empty());
}

/// Verifies archive rejects threads with active turns or pending interactions,
/// auto-unpins idle threads, enforces read-only send protection, and restores cleanly.
#[tokio::test]
async fn archives_idle_thread_with_auto_unpin_readonly_guard_and_restore() {
    let dir = tempfile::tempdir().unwrap();
    let workspace = dir.path().join("repo");
    std::fs::create_dir_all(&workspace).unwrap();
    let adapter = Arc::new(OrgFixtureAdapter::new("org-archive"));
    let shutdown_signals = Arc::clone(&adapter.shutdown_signals);
    let provider: Arc<dyn ProviderAdapter> = adapter;
    let runtime =
        pamu_agent_runtime::RuntimeBuilder::new(dir.path().join("agent.sqlite3"), [provider])
            .build()
            .unwrap();

    let thread_id = new_thread(&runtime, &workspace, "org-archive").await;
    runtime
        .rename_thread(thread_id, "归档生命周期测试".into())
        .await
        .unwrap();
    let pinned = runtime.set_thread_pinned(thread_id, true).await.unwrap();
    assert!(pinned.pinned_at.is_some());

    let mut sub = runtime.subscribe(thread_id).await.unwrap();

    // Start a turn that pauses on a pending approval interaction.
    let active_turn_id = Uuid::new_v4();
    runtime
        .send(thread_id, active_turn_id, "hold-with-approval".into())
        .await
        .unwrap();
    loop {
        if matches!(
            recv_event(&mut sub).await.change,
            ThreadChange::InteractionOpened { .. }
        ) {
            break;
        }
    }

    // Archiving while an active turn / pending interaction exists is rejected.
    let busy_err = runtime.archive_thread(thread_id).await.unwrap_err();
    assert!(matches!(
        busy_err,
        RuntimeError::Core(pamu_agent_runtime::RuntimeCoreError::ActiveTurnCannotArchive)
    ));

    // Interrupt the turn and wait until it reaches terminal Interrupted state.
    runtime.interrupt(thread_id, active_turn_id).await.unwrap();
    loop {
        if let ThreadChange::TurnState { status, .. } = recv_event(&mut sub).await.change
            && status.is_terminal()
        {
            break;
        }
    }

    // Now archiving succeeds: sets archived_at, clears pinned_at, tears down idle connection in background, and broadcasts update.
    let archived = runtime.archive_thread(thread_id).await.unwrap();
    assert!(archived.archived_at.is_some());
    assert_eq!(archived.pinned_at, None);
    let teardown_deadline = std::time::Instant::now() + Duration::from_secs(2);
    while shutdown_signals.load(Ordering::Acquire) < 1 {
        assert!(
            std::time::Instant::now() < teardown_deadline,
            "background archive teardown must deliver ProviderCommand::Shutdown"
        );
        tokio::time::sleep(Duration::from_millis(10)).await;
    }

    // Active thread list excludes the archived thread.
    assert!(runtime.threads().await.unwrap().is_empty());

    // Snapshot remains readable for read-only viewing.
    let snapshot = runtime.snapshot(thread_id).await.unwrap();
    assert!(snapshot.thread.archived_at.is_some());
    assert_eq!(snapshot.turns.len(), 1);

    // Archived thread rejects sending new turns (and retrying failed turns) and rejects pinning.
    let send_err = runtime
        .send(thread_id, Uuid::new_v4(), "should fail".into())
        .await
        .unwrap_err();
    assert!(matches!(
        send_err,
        RuntimeError::Core(pamu_agent_runtime::RuntimeCoreError::ArchivedThreadReadOnly)
    ));

    let pin_err = runtime
        .set_thread_pinned(thread_id, true)
        .await
        .unwrap_err();
    assert!(matches!(
        pin_err,
        RuntimeError::Core(pamu_agent_runtime::RuntimeCoreError::ArchivedThreadCannotPin)
    ));

    // Restoring clears archived_at, returns the thread to active list, and re-enables sending.
    let restored = runtime.restore_thread(thread_id).await.unwrap();
    assert_eq!(restored.archived_at, None);
    assert_eq!(restored.pinned_at, None);
    let active = runtime.threads().await.unwrap();
    assert_eq!(active.len(), 1);
    assert_eq!(active[0].id, thread_id);

    let follow_up_id = Uuid::new_v4();
    runtime
        .send(thread_id, follow_up_id, "after-restore".into())
        .await
        .unwrap();
    loop {
        if let ThreadChange::TurnState {
            turn_id,
            status: TurnStatus::Completed,
            ..
        } = recv_event(&mut sub).await.change
            && turn_id == follow_up_id
        {
            break;
        }
    }
}

/// Verifies archived thread query/sort/filter, workspace removal protection while archived threads remain,
/// batch delete impact preview, and batch hard deletion with SQLite page reclamation.
#[tokio::test]
async fn filters_archived_threads_previews_and_cascades_workspace_removal_with_reclaim() {
    let dir = tempfile::tempdir().unwrap();
    let ws_a = dir.path().join("alpha");
    let ws_b = dir.path().join("beta");
    std::fs::create_dir_all(&ws_a).unwrap();
    std::fs::create_dir_all(&ws_b).unwrap();
    let adapter: Arc<dyn ProviderAdapter> = Arc::new(OrgFixtureAdapter::new("org-batch"));
    let runtime =
        pamu_agent_runtime::RuntimeBuilder::new(dir.path().join("agent.sqlite3"), [adapter])
            .build()
            .unwrap();

    let t1 = new_thread(&runtime, &ws_a, "org-batch").await;
    tokio::time::sleep(Duration::from_millis(8)).await;
    let t2 = new_thread(&runtime, &ws_a, "org-batch").await;
    tokio::time::sleep(Duration::from_millis(8)).await;
    let t3 = new_thread(&runtime, &ws_b, "org-batch").await;
    let t_active = new_thread(&runtime, &ws_b, "org-batch").await;

    runtime
        .rename_thread(t1, "支付接口排查".into())
        .await
        .unwrap();
    runtime
        .rename_thread(t2, "前端样式修复".into())
        .await
        .unwrap();
    runtime
        .rename_thread(t3, "支付回调日志".into())
        .await
        .unwrap();

    // Send bulk turns on t1 (newest updatedAt, oldest createdAt) so updatedAt vs createdAt order diverges
    // and SQLite allocates enough pages to measurably reclaim on batch delete.
    let mut sub1 = runtime.subscribe(t1).await.unwrap();
    for idx in 0..6 {
        let tid = Uuid::new_v4();
        runtime
            .send(t1, tid, format!("bulk:archive-{idx}"))
            .await
            .unwrap();
        loop {
            if let ThreadChange::TurnState {
                turn_id,
                status: TurnStatus::Completed,
                ..
            } = recv_event(&mut sub1).await.change
                && turn_id == tid
            {
                break;
            }
        }
    }
    drop(sub1);

    runtime.archive_thread(t1).await.unwrap();
    runtime.archive_thread(t2).await.unwrap();
    runtime.archive_thread(t3).await.unwrap();

    let workspaces = runtime.workspaces().await.unwrap();
    let ws_a_id = workspaces.iter().find(|w| w.name == "alpha").unwrap().id;
    let ws_b_id = workspaces.iter().find(|w| w.name == "beta").unwrap().id;

    // Preview for alpha reports archived threads while beta holds one active and one archived thread.
    let alpha_preview = runtime.preview_workspace_remove(ws_a_id).await.unwrap();
    assert_eq!(alpha_preview.active_thread_count, 0);
    assert_eq!(alpha_preview.archived_thread_count, 2);
    assert_eq!(alpha_preview.scheduled_task_count, 0);

    // Default sort (UpdatedAt DESC): t1 was updated most recently via bulk turns.
    let by_updated = runtime
        .list_archived_threads(ArchivedThreadsQuery::default())
        .await
        .unwrap();
    assert_eq!(by_updated.items.len(), 3);
    assert_eq!(by_updated.total_count, 3);
    assert!(!by_updated.has_more);
    assert_eq!(by_updated.items[0].id, t1);

    // CreatedAt DESC: t3 was created last, then t2, then t1.
    let by_created = runtime
        .list_archived_threads(ArchivedThreadsQuery {
            sort: ArchivedThreadSort::CreatedAt,
            ..Default::default()
        })
        .await
        .unwrap();
    let created_ids: Vec<Uuid> = by_created.items.into_iter().map(|t| t.id).collect();
    assert_eq!(created_ids, vec![t3, t2, t1]);

    // Filter by workspace alpha.
    let alpha_only = runtime
        .list_archived_threads(ArchivedThreadsQuery {
            workspace_id: Some(ws_a_id),
            ..Default::default()
        })
        .await
        .unwrap();
    let alpha_ids: Vec<Uuid> = alpha_only.items.into_iter().map(|t| t.id).collect();
    assert_eq!(alpha_ids, vec![t1, t2]);

    // Filter by CJK keyword across workspaces.
    let keyword_hits = runtime
        .list_archived_threads(ArchivedThreadsQuery {
            query: Some("支付".into()),
            sort: ArchivedThreadSort::CreatedAt,
            ..Default::default()
        })
        .await
        .unwrap();
    let keyword_ids: Vec<Uuid> = keyword_hits.items.into_iter().map(|t| t.id).collect();
    assert_eq!(keyword_ids, vec![t3, t1]);

    // Preview batch delete impact for alpha's archived threads.
    let preview = runtime
        .preview_batch_thread_delete(vec![t1, t2, t1])
        .await
        .unwrap();
    assert_eq!(preview.thread_count, 2);
    assert_eq!(preview.total_local_turn_count, 6);
    assert_eq!(preview.native_session_count, 1);
    assert_eq!(preview.active_turn_count, 0);
    assert_eq!(preview.pending_interaction_count, 0);

    // Batch delete t1, t2, plus an active thread (must be skipped) and unknown ID (must be skipped).
    let missing_id = Uuid::new_v4();
    let batch_result = runtime
        .delete_archived_threads(vec![t1, t2, t_active, missing_id])
        .await
        .unwrap();
    assert_eq!(batch_result.deleted_thread_ids, vec![t1, t2]);
    assert_eq!(batch_result.skipped_thread_ids, vec![t_active, missing_id]);
    assert!(
        batch_result.reclaimed_pages > 0,
        "expected incremental_vacuum to reclaim pages after batch delete"
    );

    // Active sibling in beta and archived t3 in beta remain intact.
    assert_eq!(runtime.threads().await.unwrap().len(), 1);
    let remaining_archived = runtime
        .list_archived_threads(ArchivedThreadsQuery {
            workspace_id: Some(ws_b_id),
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(remaining_archived.items.len(), 1);
    assert_eq!(remaining_archived.items[0].id, t3);

    // Workspace alpha is now empty and can still be removed cleanly.
    runtime.remove_workspace(ws_a_id).await.unwrap();

    // Removing non-empty workspace beta cascades its remaining active and archived threads while keeping disk files intact.
    let beta_preview = runtime.preview_workspace_remove(ws_b_id).await.unwrap();
    assert_eq!(beta_preview.active_thread_count, 1);
    assert_eq!(beta_preview.archived_thread_count, 1);
    runtime.remove_workspace(ws_b_id).await.unwrap();
    assert!(runtime.threads().await.unwrap().is_empty());
    assert!(
        runtime
            .list_archived_threads(ArchivedThreadsQuery::default())
            .await
            .unwrap()
            .items
            .is_empty()
    );
    assert!(
        ws_b.is_dir(),
        "workspace directory on disk must remain intact"
    );
}

/// Verifies auto-archive archives only unpinned idle threads older than the cutoff, skips pinned,
/// recent, and active-turn threads, preserves `updated_at`, and protects manually restored threads
/// from being re-archived by a subsequent sweep.
#[tokio::test]
async fn auto_archive_skips_pinned_recent_and_active_threads_and_respects_restore() {
    let dir = tempfile::tempdir().unwrap();
    let ws = dir.path().join("auto-ws");
    std::fs::create_dir_all(&ws).unwrap();
    let db_path = dir.path().join("agent.sqlite3");
    let adapter: Arc<dyn ProviderAdapter> = Arc::new(OrgFixtureAdapter::new("org-auto"));
    let runtime = pamu_agent_runtime::RuntimeBuilder::new(db_path.clone(), [adapter])
        .build()
        .unwrap();

    let t_old_idle = new_thread(&runtime, &ws, "org-auto").await;
    let t_old_pinned = new_thread(&runtime, &ws, "org-auto").await;
    let t_old_active = new_thread(&runtime, &ws, "org-auto").await;
    let t_recent_idle = new_thread(&runtime, &ws, "org-auto").await;

    runtime.set_thread_pinned(t_old_pinned, true).await.unwrap();

    let now_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_millis() as i64;
    let old_ts = now_ms - 40 * 86_400_000;
    let cutoff_ms = now_ms - 30 * 86_400_000;

    // Backdate `updated_at` directly on disk to simulate aged threads without sleeping.
    {
        let conn = rusqlite::Connection::open(&db_path).unwrap();
        for id in [t_old_idle, t_old_pinned, t_old_active] {
            conn.execute(
                "UPDATE threads SET updated_at = ?1 WHERE id = ?2",
                rusqlite::params![old_ts, id],
            )
            .unwrap();
        }
    }

    // Start an in-flight turn on `t_old_active` so it must be skipped during the sweep.
    let mut sub_active = runtime.subscribe(t_old_active).await.unwrap();
    let active_turn_id = Uuid::new_v4();
    runtime
        .send(t_old_active, active_turn_id, "hold-with-approval".into())
        .await
        .unwrap();
    loop {
        if let ThreadChange::TurnState {
            turn_id,
            status: TurnStatus::Running,
            ..
        } = recv_event(&mut sub_active).await.change
            && turn_id == active_turn_id
        {
            break;
        }
    }

    let archived = runtime
        .auto_archive_inactive_threads(cutoff_ms)
        .await
        .unwrap();
    let archived_ids: Vec<Uuid> = archived.iter().map(|t| t.id).collect();
    assert_eq!(archived_ids, vec![t_old_idle]);
    assert_eq!(archived[0].updated_at, old_ts);

    let remaining_active: Vec<Uuid> = runtime
        .threads()
        .await
        .unwrap()
        .into_iter()
        .map(|t| t.id)
        .collect();
    assert!(remaining_active.contains(&t_old_pinned));
    assert!(remaining_active.contains(&t_old_active));
    assert!(remaining_active.contains(&t_recent_idle));
    assert!(!remaining_active.contains(&t_old_idle));

    // Restoring `t_old_idle` advances `updated_at`, so a subsequent sweep must not re-archive it.
    let restored = runtime.restore_thread(t_old_idle).await.unwrap();
    assert!(restored.updated_at >= cutoff_ms);
    let second_pass = runtime
        .auto_archive_inactive_threads(cutoff_ms)
        .await
        .unwrap();
    assert!(second_pass.is_empty());

    runtime
        .interrupt(t_old_active, active_turn_id)
        .await
        .unwrap();
    loop {
        if let ThreadChange::TurnState {
            turn_id,
            status: TurnStatus::Interrupted,
            ..
        } = recv_event(&mut sub_active).await.change
            && turn_id == active_turn_id
        {
            break;
        }
    }
}

/// Verifies removing a non-empty workspace stops active turns, cascades side chats and archived
/// threads, cleans attachment directories and hidden checkpoint refs, preserves usage tables,
/// and never deletes workspace source files or managed worktree directories on disk.
#[tokio::test]
async fn cascade_remove_workspace_stops_active_turn_cleans_attachments_and_keeps_disk_files() {
    let dir = tempfile::tempdir().unwrap();
    let db_path = dir.path().join("agent.sqlite3");
    let ws_dir = dir.path().join("cascade-ws");
    common::clone_template_git_repo(&ws_dir);
    let sentinel = ws_dir.join("keep.txt");
    std::fs::write(&sentinel, "do not delete").unwrap();

    // Create a linked managed worktree directory outside `ws_dir` that must survive removal.
    let wt_dir = dir.path().join("worktrees").join("wt-1").join("repo");
    std::fs::create_dir_all(wt_dir.parent().unwrap()).unwrap();
    common::run_git(
        &ws_dir,
        &[
            "worktree",
            "add",
            "-b",
            "pamu/wt-1",
            wt_dir.to_str().unwrap(),
        ],
    );
    let wt_sentinel = wt_dir.join("wt-keep.txt");
    std::fs::write(&wt_sentinel, "keep worktree copy").unwrap();

    let adapter: Arc<dyn ProviderAdapter> = Arc::new(OrgFixtureAdapter::new("org-cascade"));
    let services = pamu_agent_runtime::RuntimeBuilder::new(db_path.clone(), [adapter])
        .build_services()
        .unwrap();
    let runtime = &services.runtime;

    let ws = runtime.register_workspace(ws_dir.clone()).await.unwrap();
    let parent_id = new_thread(runtime, &ws_dir, "org-cascade").await;
    let side_chat = runtime
        .create_thread(pamu_agent_runtime::model::CreateThread {
            workspace: ws_dir.clone(),
            worktree_path: None,
            worktree_branch: None,
            worktree_strategy: None,
            provider: pamu_provider_api::ProviderLaunchSpec::new("org-cascade"),
            instance_id: None,
            permission_mode: Some(pamu_provider_api::PermissionMode::Ask),
            model_id: None,
            reasoning_effort: None,
            side_chat_parent_thread_id: Some(parent_id),
        })
        .await
        .unwrap();
    let archived_id = new_thread(runtime, &ws_dir, "org-cascade").await;
    runtime.archive_thread(archived_id).await.unwrap();

    // Seed a claimed attachment folder under `<data_dir>/attachments/<parent_id>/`.
    let attachment_dir = dir.path().join("attachments").join(parent_id.to_string());
    std::fs::create_dir_all(&attachment_dir).unwrap();
    std::fs::write(attachment_dir.join("note.txt"), "attached").unwrap();

    // Hold an active turn on the parent thread before removing the workspace.
    let mut sub = runtime.subscribe(parent_id).await.unwrap();
    let active_turn_id = Uuid::new_v4();
    runtime
        .send(parent_id, active_turn_id, "hold-with-approval".into())
        .await
        .unwrap();
    loop {
        if matches!(
            recv_event(&mut sub).await.change,
            ThreadChange::InteractionOpened { .. }
        ) {
            break;
        }
    }

    // Seed a hidden checkpoint Git ref + DB row and usage records/rollups tied to this workspace.
    let head_sha = common::run_git(&ws_dir, &["rev-parse", "HEAD"]);
    let before_ref = pamu_agent_runtime::checkpoints::before_ref_name(parent_id, active_turn_id);
    common::run_git(&ws_dir, &["update-ref", &before_ref, &head_sha]);
    let usage_turn_id = Uuid::new_v4();
    {
        let conn = rusqlite::Connection::open(&db_path).unwrap();
        let canonical_ws = dunce::canonicalize(&ws_dir).unwrap();
        let ws_str = canonical_ws.to_string_lossy().into_owned();
        conn.execute(
            "INSERT INTO turn_checkpoints (
                 turn_id, execution_root_path, repo_root_path, status, before_ref,
                 before_commit, created_at, updated_at
             ) VALUES (?1, ?2, ?2, 'ready', ?3, ?4, 1000, 1000)
             ON CONFLICT(turn_id) DO UPDATE SET
                 execution_root_path = excluded.execution_root_path,
                 repo_root_path = excluded.repo_root_path,
                 status = 'ready',
                 before_ref = excluded.before_ref,
                 before_commit = excluded.before_commit",
            rusqlite::params![active_turn_id, ws_str, before_ref, head_sha],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO usage_records (
                 turn_id, thread_id, workspace_id, provider_id, started_at, completed_at,
                 input_tokens, output_tokens
             ) VALUES (?1, ?2, ?3, 'org-cascade', 1000, 2000, 120, 45)",
            rusqlite::params![usage_turn_id, parent_id, ws.id],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO usage_daily_rollups (
                 local_date, workspace_id, provider_id, instance_id, model_id,
                 turn_count, input_tokens, output_tokens
             ) VALUES ('2026-01-15', ?1, 'org-cascade', '', '', 1, 120, 45)",
            rusqlite::params![ws.id],
        )
        .unwrap();
    }

    let preview = runtime.preview_workspace_remove(ws.id).await.unwrap();
    assert_eq!(preview.active_thread_count, 1);
    assert_eq!(preview.archived_thread_count, 1);
    assert_eq!(preview.scheduled_task_count, 0);

    runtime.remove_workspace(ws.id).await.unwrap();
    assert!(runtime.workspaces().await.unwrap().is_empty());
    assert!(runtime.threads().await.unwrap().is_empty());
    assert!(
        runtime
            .list_archived_threads(ArchivedThreadsQuery::default())
            .await
            .unwrap()
            .items
            .is_empty()
    );
    assert!(
        matches!(
            runtime.snapshot(side_chat.id).await,
            Err(RuntimeError::Core(
                pamu_agent_runtime::RuntimeCoreError::ThreadNotFound
            ))
        ),
        "side chat must cascade away with its parent thread"
    );
    assert!(
        !attachment_dir.exists(),
        "attachment directory owned by deleted workspace thread must be cleaned up"
    );
    assert_eq!(
        std::fs::read_to_string(&sentinel).unwrap(),
        "do not delete",
        "workspace source files on disk must never be deleted"
    );
    assert_eq!(
        std::fs::read_to_string(&wt_sentinel).unwrap(),
        "keep worktree copy",
        "managed worktree directory on disk must never be deleted"
    );
    let remaining_refs = common::run_git_raw(
        &ws_dir,
        &["for-each-ref", "--format=%(refname)", &before_ref],
    );
    assert!(
        remaining_refs.trim().is_empty(),
        "hidden checkpoint ref {before_ref} must be removed on workspace removal"
    );
    {
        let conn = rusqlite::Connection::open(&db_path).unwrap();
        let (ws_id_after, input_tokens): (Option<Uuid>, i64) = conn
            .query_row(
                "SELECT workspace_id, input_tokens FROM usage_records WHERE turn_id = ?1",
                [usage_turn_id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .unwrap();
        assert_eq!(
            ws_id_after, None,
            "usage_records.workspace_id must SET NULL"
        );
        assert_eq!(input_tokens, 120);
        let rollup_turns: i64 = conn
            .query_row(
                "SELECT turn_count FROM usage_daily_rollups WHERE local_date = '2026-01-15' AND workspace_id = ?1",
                [ws.id],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(rollup_turns, 1, "usage_daily_rollups must be preserved");
    }
    runtime.shutdown().await;
}

/// Verifies paginated `list_archived_threads`, bounded execution-root status annotation,
/// and `list_archived_thread_ids` across multiple archived pages.
#[tokio::test]
async fn list_archived_threads_paginates_runtime_pages_and_resolves_full_id_set() {
    let dir = tempfile::tempdir().unwrap();
    let ws_a = dir.path().join("page-alpha");
    let ws_b = dir.path().join("page-beta");
    std::fs::create_dir_all(&ws_a).unwrap();
    std::fs::create_dir_all(&ws_b).unwrap();
    let db_path = dir.path().join("agent.sqlite3");
    let adapter: Arc<dyn ProviderAdapter> = Arc::new(OrgFixtureAdapter::new("org-page"));
    let runtime = pamu_agent_runtime::RuntimeBuilder::new(db_path, [adapter])
        .build()
        .unwrap();

    let mut expected_ids = Vec::new();
    for idx in 0..5 {
        let ws = if idx < 3 { &ws_a } else { &ws_b };
        let tid = new_thread(&runtime, ws, "org-page").await;
        runtime
            .rename_thread(tid, format!("Page thread {idx}"))
            .await
            .unwrap();
        runtime.archive_thread(tid).await.unwrap();
        expected_ids.push(tid);
    }
    let workspaces = runtime.workspaces().await.unwrap();
    let ws_a_id = workspaces
        .iter()
        .find(|w| w.name == "page-alpha")
        .unwrap()
        .id;

    let page1 = runtime
        .list_archived_threads(ArchivedThreadsQuery {
            sort: ArchivedThreadSort::CreatedAt,
            limit: Some(2),
            offset: Some(0),
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(page1.items.len(), 2);
    assert_eq!(page1.total_count, 5);
    assert!(page1.has_more);
    assert!(page1.items.iter().all(|t| t.execution_root_available));

    let page2 = runtime
        .list_archived_threads(ArchivedThreadsQuery {
            sort: ArchivedThreadSort::CreatedAt,
            limit: Some(2),
            offset: Some(2),
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(page2.items.len(), 2);
    assert!(page2.has_more);

    let page3 = runtime
        .list_archived_threads(ArchivedThreadsQuery {
            sort: ArchivedThreadSort::CreatedAt,
            limit: Some(2),
            offset: Some(4),
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(page3.items.len(), 1);
    assert!(!page3.has_more);

    // Full ID query returns all 3 IDs for page-alpha in one call.
    let alpha_ids = runtime
        .list_archived_thread_ids(ArchivedThreadsQuery {
            workspace_id: Some(ws_a_id),
            sort: ArchivedThreadSort::CreatedAt,
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(alpha_ids.len(), 3);
    runtime.shutdown().await;
}

/// Verifies batch tag updates persist across threads, deduplicate case-insensitively,
/// and validate max tag length.
#[tokio::test]
async fn batch_update_thread_tags_persists_deduplicates_and_validates() {
    let dir = tempfile::tempdir().unwrap();
    let workspace = dir.path().join("tags-repo");
    std::fs::create_dir_all(&workspace).unwrap();
    let adapter: Arc<dyn ProviderAdapter> = Arc::new(OrgFixtureAdapter::new("org-tags"));
    let runtime =
        pamu_agent_runtime::RuntimeBuilder::new(dir.path().join("agent.sqlite3"), [adapter])
            .build()
            .unwrap();

    let t1 = new_thread(&runtime, &workspace, "org-tags").await;
    let t2 = new_thread(&runtime, &workspace, "org-tags").await;

    let added = runtime
        .batch_update_thread_tags(
            vec![t1, t2],
            vec!["BugFix".into(), "  bugfix ".into(), "release".into()],
            vec![],
        )
        .await
        .unwrap();
    assert_eq!(added.updated_threads.len(), 2);
    for thread in &added.updated_threads {
        assert_eq!(
            thread.tags,
            vec!["BugFix".to_string(), "release".to_string()]
        );
    }

    // Remove a tag case-insensitively from t1 only.
    let removed = runtime
        .batch_update_thread_tags(vec![t1], vec![], vec!["BUGFIX".into()])
        .await
        .unwrap();
    assert_eq!(removed.updated_threads.len(), 1);
    assert_eq!(removed.updated_threads[0].tags, vec!["release".to_string()]);

    // Verify list_threads reflects the persisted tags.
    let listed = runtime.threads().await.unwrap();
    let listed_t1 = listed.iter().find(|t| t.id == t1).unwrap();
    let listed_t2 = listed.iter().find(|t| t.id == t2).unwrap();
    assert_eq!(listed_t1.tags, vec!["release".to_string()]);
    assert_eq!(
        listed_t2.tags,
        vec!["BugFix".to_string(), "release".to_string()]
    );

    // Tags at MAX_THREAD_TAG_CHARS (32) are stored; tags exceeding 32 chars are ignored.
    let exact_32 = "a".repeat(pamu_agent_runtime::MAX_THREAD_TAG_CHARS);
    let too_long = "x".repeat(pamu_agent_runtime::MAX_THREAD_TAG_CHARS + 1);
    let bounded = runtime
        .batch_update_thread_tags(vec![t1], vec![exact_32.clone(), too_long], vec![])
        .await
        .unwrap();
    assert_eq!(
        bounded.updated_threads[0].tags,
        vec!["release".to_string(), exact_32]
    );

    runtime.shutdown().await;
}

/// Verifies `archive_threads_batch` archives idle threads while skipping threads with
/// running turns or pending approvals.
#[tokio::test]
async fn archive_threads_batch_archives_idle_and_skips_active_threads() {
    let dir = tempfile::tempdir().unwrap();
    let workspace = dir.path().join("batch-archive-repo");
    std::fs::create_dir_all(&workspace).unwrap();
    let adapter: Arc<dyn ProviderAdapter> = Arc::new(OrgFixtureAdapter::new("org-batch-archive"));
    let runtime =
        pamu_agent_runtime::RuntimeBuilder::new(dir.path().join("agent.sqlite3"), [adapter])
            .build()
            .unwrap();

    let idle_a = new_thread(&runtime, &workspace, "org-batch-archive").await;
    let idle_b = new_thread(&runtime, &workspace, "org-batch-archive").await;
    let active = new_thread(&runtime, &workspace, "org-batch-archive").await;

    let mut sub = runtime.subscribe(active).await.unwrap();
    let turn_id = Uuid::new_v4();
    runtime
        .send(active, turn_id, "hold-with-approval".into())
        .await
        .unwrap();
    loop {
        let ev = recv_event(&mut sub).await;
        if matches!(ev.change, ThreadChange::InteractionOpened { .. }) {
            break;
        }
    }

    let result = runtime
        .archive_threads_batch(vec![idle_a, active, idle_b])
        .await
        .unwrap();
    assert_eq!(result.archived_thread_ids, vec![idle_a, idle_b]);
    assert_eq!(result.skipped_thread_ids, vec![active]);

    // Only the active thread remains in the active thread list.
    let remaining = runtime.threads().await.unwrap();
    assert_eq!(remaining.len(), 1);
    assert_eq!(remaining[0].id, active);

    runtime.shutdown().await;
}

/// Verifies `delete_threads_batch` deletes active (non-archived) threads in one transaction
/// and cascades tag cleanup.
#[tokio::test]
async fn delete_threads_batch_deletes_active_threads_in_single_transaction() {
    let dir = tempfile::tempdir().unwrap();
    let workspace = dir.path().join("batch-delete-repo");
    std::fs::create_dir_all(&workspace).unwrap();
    let adapter: Arc<dyn ProviderAdapter> = Arc::new(OrgFixtureAdapter::new("org-batch-delete"));
    let runtime =
        pamu_agent_runtime::RuntimeBuilder::new(dir.path().join("agent.sqlite3"), [adapter])
            .build()
            .unwrap();

    let t1 = new_thread(&runtime, &workspace, "org-batch-delete").await;
    let t2 = new_thread(&runtime, &workspace, "org-batch-delete").await;
    let keep = new_thread(&runtime, &workspace, "org-batch-delete").await;

    runtime
        .batch_update_thread_tags(vec![t1, t2], vec!["cleanup".into()], vec![])
        .await
        .unwrap();

    let deleted = runtime.delete_threads_batch(vec![t1, t2]).await.unwrap();
    assert_eq!(deleted.deleted_thread_ids.len(), 2);
    assert!(deleted.deleted_thread_ids.contains(&t1));
    assert!(deleted.deleted_thread_ids.contains(&t2));
    assert!(deleted.skipped_thread_ids.is_empty());

    let remaining = runtime.threads().await.unwrap();
    assert_eq!(remaining.len(), 1);
    assert_eq!(remaining[0].id, keep);

    runtime.shutdown().await;
}
