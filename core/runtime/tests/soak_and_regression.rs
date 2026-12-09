//! Deterministic runtime soak and cross-subsystem regression suite.
//! Exercises sustained multi-workspace long-session workloads (200+ turns, backward/forward
//! pagination, FTS5 search, 512/513 subscription lag resync), concurrent managed worktree
//! write leases, integrated PTY terminal exit-barrier/reclamation, and crash-restart turn
//! reconciliation, asserting zero leaked tasks and `PRAGMA integrity_check == "ok"`.
#![allow(clippy::disallowed_methods)]

mod common;

use std::{
    fs,
    path::Path,
    process::Command,
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
    time::Duration,
};

use pamu_agent_runtime::{
    AgentRuntime, HISTORY_PAGE_MAX_TURNS, RuntimeOptions, RuntimeServices, RuntimeServicesOptions,
    SUBSCRIPTION_BUFFER_CAPACITY, StaticManagedWorktreeRoots, StreamingConfig, TerminalPolicy,
    ThreadSearchQuery,
    model::{
        CreateThread, HistoryPageDirection, PermissionMode, ProviderAuthStatus,
        ProviderCapabilities, ProviderDescription, ProviderSettings, ProviderStatus, TurnStatus,
    },
    terminal::CreateTerminalInput,
};
use pamu_provider_api::{
    ProviderAdapter, ProviderCommand, ProviderEvent, ProviderFuture, ProviderSession,
    SessionContext, ToolKind,
};
use rusqlite::{Connection, params};
use tokio::sync::{Notify, broadcast, mpsc, watch};
use uuid::Uuid;

use common::{new_thread, seed_completed_turns_in_db, wait_turn_terminal};

/// Fast deterministic adapter supporting burst lag streams and gated concurrent write turns.
struct SoakProviderAdapter {
    active: Arc<AtomicUsize>,
    max_active: Arc<AtomicUsize>,
    burst_ready: Arc<Notify>,
    burst_gate: Arc<Notify>,
    hold_release_tx: watch::Sender<bool>,
}

impl SoakProviderAdapter {
    /// Creates a new soak adapter with synchronization handles for burst and concurrency checks.
    fn new() -> Self {
        let (hold_release_tx, _) = watch::channel(false);
        Self {
            active: Arc::new(AtomicUsize::new(0)),
            max_active: Arc::new(AtomicUsize::new(0)),
            burst_ready: Arc::new(Notify::new()),
            burst_gate: Arc::new(Notify::new()),
            hold_release_tx,
        }
    }

    /// Releases all turns paused on `"hold-write"` using a sticky watch signal (zero lost-wakeup race).
    fn release_held_writes(&self) {
        let _ = self.hold_release_tx.send(true);
    }
}

impl ProviderAdapter for SoakProviderAdapter {
    /// Returns the static descriptor for the soak regression provider.
    fn description(&self) -> ProviderDescription {
        ProviderDescription {
            id: "soak-fixture",
            name: "Soak Fixture",
            supports_server_url: false,
            capabilities: ProviderCapabilities {
                text_streaming: true,
                interrupt: true,
                approval: false,
                question: false,
                resume: true,
                ..ProviderCapabilities::default()
            },
        }
    }

    /// Reports authenticated availability for soak tests.
    fn probe(&self, _settings: ProviderSettings) -> ProviderFuture<ProviderStatus> {
        Box::pin(async {
            ProviderStatus::available(
                "1.0.0",
                None,
                ProviderAuthStatus::Authenticated {
                    label: Some("Soak".into()),
                    account: None,
                },
            )
        })
    }

    /// Connects a scripted session handling `"burst-lag"`, `"hold-write"`, and instant turns.
    fn connect(&self, _context: SessionContext) -> ProviderFuture<Result<ProviderSession, String>> {
        let active = self.active.clone();
        let max_active = self.max_active.clone();
        let burst_ready = self.burst_ready.clone();
        let burst_gate = self.burst_gate.clone();
        let mut hold_release_rx = self.hold_release_tx.subscribe();

        Box::pin(async move {
            let (commands, mut input) = mpsc::channel(16);
            let (output, events) = mpsc::channel(1024);
            tokio::spawn(async move {
                while let Some(command) = input.recv().await {
                    match command {
                        ProviderCommand::Start { turn_id, input } => {
                            let current = active.fetch_add(1, Ordering::SeqCst) + 1;
                            max_active.fetch_max(current, Ordering::SeqCst);
                            let _ = output.send(ProviderEvent::TurnStarted { turn_id }).await;

                            if input.prompt == "burst-lag" {
                                let _ = output
                                    .send(ProviderEvent::ToolCallStarted {
                                        turn_id,
                                        call_id: "soak-burst".into(),
                                        kind: ToolKind::Other,
                                        tool_name: "Burst".into(),
                                        title: "step-0".into(),
                                        command: None,
                                        input: None,
                                    })
                                    .await;
                                for step in 1..=(SUBSCRIPTION_BUFFER_CAPACITY + 25) {
                                    let _ = output
                                        .send(ProviderEvent::ToolCallUpdated {
                                            turn_id,
                                            call_id: "soak-burst".into(),
                                            kind: None,
                                            title: Some(format!("step-{step}")),
                                            command: None,
                                            input: None,
                                            status: None,
                                        })
                                        .await;
                                }
                                let _ = output
                                    .send(ProviderEvent::TextDelta {
                                        turn_id,
                                        text: "burst-complete".into(),
                                    })
                                    .await;
                                burst_ready.notify_one();
                                burst_gate.notified().await;
                            } else if input.prompt == "hold-write" {
                                let _ = hold_release_rx.wait_for(|&released| released).await;
                                let _ = output
                                    .send(ProviderEvent::TextDelta {
                                        turn_id,
                                        text: "write-complete".into(),
                                    })
                                    .await;
                            } else {
                                let _ = output
                                    .send(ProviderEvent::TextDelta {
                                        turn_id,
                                        text: format!("ok:{}", input.prompt),
                                    })
                                    .await;
                            }

                            let _ = output
                                .send(ProviderEvent::TurnFinished {
                                    turn_id,
                                    status: TurnStatus::Completed,
                                    error: None,
                                    failure: None,
                                })
                                .await;
                            active.fetch_sub(1, Ordering::SeqCst);
                        }
                        ProviderCommand::Interrupt { .. }
                        | ProviderCommand::Respond { .. }
                        | ProviderCommand::Compact { .. }
                        | ProviderCommand::CancelSubagent { .. }
                        | ProviderCommand::InjectHistory { .. } => {}
                        ProviderCommand::Shutdown => break,
                    }
                }
            });
            Ok(ProviderSession { commands, events })
        })
    }
}

/// Runs a local git command and asserts zero exit status.
fn run_git(cwd: &Path, args: &[&str]) {
    let output = Command::new("git")
        .current_dir(cwd)
        .args(args)
        .env("GIT_AUTHOR_NAME", "Pamu Soak")
        .env("GIT_AUTHOR_EMAIL", "soak@pamu.local")
        .env("GIT_COMMITTER_NAME", "Pamu Soak")
        .env("GIT_COMMITTER_EMAIL", "soak@pamu.local")
        .output()
        .expect("spawn git");
    assert!(
        output.status.success(),
        "git {:?} failed: {}",
        args,
        String::from_utf8_lossy(&output.stderr)
    );
}

/// Initializes a minimal Git repository with one commit on `main`.
fn init_git_repo(repo: &Path) {
    fs::create_dir_all(repo).unwrap();
    run_git(repo, &["init", "-b", "main"]);
    run_git(repo, &["config", "user.name", "Pamu Soak"]);
    run_git(repo, &["config", "user.email", "soak@pamu.local"]);
    fs::write(repo.join("README.md"), "# soak\n").unwrap();
    run_git(repo, &["add", "README.md"]);
    run_git(repo, &["commit", "-m", "init"]);
}

/// Asserts that `PRAGMA integrity_check` returns `"ok"` on `db_path`.
fn assert_sqlite_integrity(db_path: &Path) {
    let conn = Connection::open(db_path).unwrap();
    let result: String = conn
        .pragma_query_value(None, "integrity_check", |row| row.get(0))
        .unwrap();
    assert_eq!(result, "ok");
}

/// Returns a deterministic platform shell for PTY lifecycle checks.
fn test_shell() -> String {
    if cfg!(windows) {
        "cmd.exe".to_string()
    } else {
        "/bin/sh".to_string()
    }
}

/// Exercises 205-turn history pagination, multi-workspace FTS5 search, 512/513 live backpressure
/// resync, clean shutdown, and SQLite integrity in one sustained flow.
#[tokio::test]
async fn soak_long_session_pagination_fts5_search_and_backpressure_resync() {
    let dir = tempfile::tempdir().unwrap();
    let db_path = dir.path().join("agent.sqlite3");
    let ws_a = dir.path().join("ws-alpha");
    let ws_b = dir.path().join("ws-beta");
    fs::create_dir_all(&ws_a).unwrap();
    fs::create_dir_all(&ws_b).unwrap();

    // Phase 1: create threads in two workspaces, send one real earliest turn so FTS5 indexes it,
    // then bulk-seed 204 newer turns so turn #0 sits on the older page (> HISTORY_PAGE_MAX_TURNS).
    let (thread_a, thread_b) = {
        let adapter = Arc::new(SoakProviderAdapter::new());
        let runtime = AgentRuntime::open(&db_path, [adapter as Arc<dyn ProviderAdapter>]).unwrap();
        let a = new_thread(&runtime, &ws_a, "soak-fixture").await;
        let b = new_thread(&runtime, &ws_b, "soak-fixture").await;
        let earliest_turn = Uuid::new_v4();
        runtime
            .send(a, earliest_turn, "needle_earliest_turn".into())
            .await
            .unwrap();
        assert_eq!(
            wait_turn_terminal(&runtime, a, earliest_turn).await,
            TurnStatus::Completed
        );
        let _ = runtime.shutdown().await;
        (a, b)
    };

    let seeded = seed_completed_turns_in_db(&db_path, thread_a, HISTORY_PAGE_MAX_TURNS + 4, |i| {
        (
            format!("Prompt #{i} soak_body"),
            format!("Reply #{i} soak_body"),
        )
    });
    assert_eq!(seeded.len(), HISTORY_PAGE_MAX_TURNS + 4);

    // Phase 2: reopen, verify bounded pagination + FTS5 search + 512/513 live burst lag recovery.
    let adapter = Arc::new(SoakProviderAdapter::new());
    let runtime = AgentRuntime::open_with_options(
        &db_path,
        [adapter.clone() as Arc<dyn ProviderAdapter>],
        RuntimeOptions {
            streaming: StreamingConfig {
                batch_interval: Duration::from_millis(5),
                ..StreamingConfig::default()
            },
            ..RuntimeOptions::default()
        },
    )
    .unwrap();

    let latest_snap = runtime.snapshot(thread_a).await.unwrap();
    assert_eq!(latest_snap.turns.len(), HISTORY_PAGE_MAX_TURNS);
    assert!(latest_snap.has_more_history);
    let older_cursor = latest_snap
        .older_cursor
        .clone()
        .expect("expected older cursor for 205-turn thread");

    let older_page = runtime
        .get_thread_history_page(thread_a, older_cursor, HistoryPageDirection::Older)
        .await
        .unwrap();
    assert_eq!(older_page.turns.len(), 5);
    assert!(!older_page.has_more_history);

    let search = runtime
        .search_threads(ThreadSearchQuery {
            query: "needle_earliest_turn".into(),
            workspace_id: None,
            limit: None,
        })
        .await
        .unwrap();
    assert!(
        search.hits.iter().any(|hit| hit.thread_id == thread_a),
        "FTS5 search must locate earliest turn across 205-turn history"
    );

    // Trigger > 512 subscription events while a slow subscriber does not drain until the burst finishes.
    let mut sub = runtime.subscribe(thread_b).await.unwrap();
    let burst_turn_id = Uuid::new_v4();
    runtime
        .send(thread_b, burst_turn_id, "burst-lag".into())
        .await
        .unwrap();
    tokio::time::timeout(Duration::from_secs(10), adapter.burst_ready.notified())
        .await
        .expect("burst producer ready");
    // Wait until the runtime has ingested the final delta into the broadcast channel.
    tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            let snap = runtime.snapshot(thread_b).await.unwrap();
            if snap
                .turns
                .last()
                .is_some_and(|turn| turn.response == "burst-complete")
            {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("runtime must ingest burst events before lag check");

    let lag_outcome = sub.events.recv().await;
    assert!(
        matches!(lag_outcome, Err(broadcast::error::RecvError::Lagged(n)) if n > 0),
        "slow subscriber must observe explicit Lagged signal on > 512 event burst"
    );
    adapter.burst_gate.notify_one();

    let terminal = wait_turn_terminal(&runtime, thread_b, burst_turn_id).await;
    assert_eq!(terminal, TurnStatus::Completed);
    let resynced = runtime.snapshot(thread_b).await.unwrap();
    assert_eq!(resynced.turns.last().unwrap().response, "burst-complete");

    let exit_summary = runtime.exit_summary().await;
    assert!(!exit_summary.has_pending_work());
    let _ = runtime.shutdown().await;
    drop(runtime);

    assert_sqlite_integrity(&db_path);
}

/// Exercises concurrent authorized writes across two managed worktrees, integrated PTY terminal
/// exit-barrier accounting & reclamation, and crash-restart unfinished-turn reconciliation.
#[tokio::test]
async fn soak_concurrent_worktrees_terminals_and_restart_reconciliation() {
    let dir = tempfile::tempdir().unwrap();
    let db_path = dir.path().join("agent.sqlite3");
    let repo = dir.path().join("repo");
    let worktrees_root = dir.path().join("managed-worktrees");
    init_git_repo(&repo);
    let wt1_path = worktrees_root.join("wt1").join("repo");
    let wt2_path = worktrees_root.join("wt2").join("repo");
    fs::create_dir_all(wt1_path.parent().unwrap()).unwrap();
    fs::create_dir_all(wt2_path.parent().unwrap()).unwrap();
    run_git(
        &repo,
        &[
            "worktree",
            "add",
            "-b",
            "pamu/soak-1",
            wt1_path.to_str().unwrap(),
            "HEAD",
        ],
    );
    run_git(
        &repo,
        &[
            "worktree",
            "add",
            "-b",
            "pamu/soak-2",
            wt2_path.to_str().unwrap(),
            "HEAD",
        ],
    );
    let wt1_canon = dunce::canonicalize(&wt1_path).unwrap();
    let wt2_canon = dunce::canonicalize(&wt2_path).unwrap();
    let wt1_str = wt1_canon.to_string_lossy().into_owned();
    let wt2_str = wt2_canon.to_string_lossy().into_owned();

    let adapter = Arc::new(SoakProviderAdapter::new());
    let services = RuntimeServices::open_with_options(
        &db_path,
        [adapter.clone() as Arc<dyn ProviderAdapter>],
        RuntimeServicesOptions {
            terminal: TerminalPolicy::default(),
            ..RuntimeServicesOptions::default()
        },
    )
    .unwrap();
    services
        .runtime
        .set_worktree_roots_provider(Arc::new(StaticManagedWorktreeRoots::new([
            worktrees_root.clone()
        ])));

    let workspace = services
        .runtime
        .register_workspace(repo.clone())
        .await
        .unwrap();

    let t1 = services
        .runtime
        .create_thread(CreateThread {
            workspace: repo.clone(),
            worktree_path: Some(wt1_canon.clone()),
            worktree_branch: Some("pamu/soak-1".into()),
            worktree_strategy: None,
            provider: ProviderSettings::new("soak-fixture"),
            instance_id: None,
            permission_mode: Some(PermissionMode::AutoEdit),
            model_id: None,
            reasoning_effort: None,
        })
        .await
        .unwrap()
        .id;
    let t2 = services
        .runtime
        .create_thread(CreateThread {
            workspace: repo.clone(),
            worktree_path: Some(wt2_canon.clone()),
            worktree_branch: Some("pamu/soak-2".into()),
            worktree_strategy: None,
            provider: ProviderSettings::new("soak-fixture"),
            instance_id: None,
            permission_mode: Some(PermissionMode::AutoEdit),
            model_id: None,
            reasoning_effort: None,
        })
        .await
        .unwrap()
        .id;

    // Start concurrent authorized writes in two separate managed worktrees: both must run concurrently.
    let turn1_id = Uuid::new_v4();
    let turn2_id = Uuid::new_v4();
    services
        .runtime
        .send(t1, turn1_id, "hold-write".into())
        .await
        .unwrap();
    services
        .runtime
        .send(t2, turn2_id, "hold-write".into())
        .await
        .unwrap();
    tokio::time::timeout(Duration::from_secs(10), async {
        while adapter.active.load(Ordering::SeqCst) < 2 {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("two separate managed worktrees must allow concurrent writes");
    assert!(adapter.max_active.load(Ordering::SeqCst) >= 2);
    adapter.release_held_writes();

    assert_eq!(
        wait_turn_terminal(&services.runtime, t1, turn1_id).await,
        TurnStatus::Completed
    );
    assert_eq!(
        wait_turn_terminal(&services.runtime, t2, turn2_id).await,
        TurnStatus::Completed
    );

    // Spawn two real PTY terminals, confirm exit barrier sees them, then verify shutdown reclaims both.
    let term1 = services
        .terminals
        .create(
            CreateTerminalInput {
                workspace_id: workspace.id,
                worktree_path: Some(wt1_str.clone()),
                cwd: None,
                shell: Some(test_shell()),
                label: Some("soak-1".into()),
                cols: Some(80),
                rows: Some(24),
            },
            None,
        )
        .await
        .unwrap();
    let term2 = services
        .terminals
        .create(
            CreateTerminalInput {
                workspace_id: workspace.id,
                worktree_path: Some(wt2_str.clone()),
                cwd: None,
                shell: Some(test_shell()),
                label: Some("soak-2".into()),
                cols: Some(80),
                rows: Some(24),
            },
            None,
        )
        .await
        .unwrap();
    assert_eq!(
        services.runtime.exit_summary().await.active_terminals.len(),
        2
    );

    services.terminals.close(term1.terminal_id).await.unwrap();
    assert_eq!(
        services.runtime.exit_summary().await.active_terminals.len(),
        1
    );

    let _ = services.runtime.shutdown().await;
    services.terminals.shutdown_all().await;
    assert_eq!(
        services.runtime.exit_summary().await.active_terminals.len(),
        0
    );
    assert_ne!(term2.terminal_id, term1.terminal_id);
    drop(services);

    // Simulate an abrupt crash leaving an unfinished `running` turn in SQLite, then reopen and verify reconciliation.
    let crashed_turn_id = Uuid::new_v4();
    {
        let conn = Connection::open(&db_path).unwrap();
        conn.execute(
            "INSERT INTO turns (thread_id, id, prompt, response, status, started_at)
             VALUES (?, ?, 'crash-prompt', 'partial', 'running', 1700000000000)",
            params![t1, crashed_turn_id],
        )
        .unwrap();
    }

    let reopened = AgentRuntime::open(&db_path, []).unwrap();
    let snap = reopened.snapshot(t1).await.unwrap();
    let reconciled = snap
        .turns
        .iter()
        .find(|turn| turn.id == crashed_turn_id)
        .expect("reconciled turn present");
    assert_eq!(reconciled.status, TurnStatus::Interrupted);
    let _ = reopened.shutdown().await;
    drop(reopened);

    assert_sqlite_integrity(&db_path);
}
