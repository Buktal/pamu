//! Smoke-test SQLite fixture generator driven exclusively through `pamu-agent-runtime` public APIs.
//!
//! Produces disposable `current`, `higher-version`, and `corrupt` fixtures for packaged desktop
//! startup verification while preserving `AgentRuntime`'s exclusive ownership of `agent.sqlite3`.

use std::{
    fs,
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};

use pamu_agent_runtime::{
    CURRENT_SCHEMA_VERSION, RuntimeBuilder,
    model::{CreateThread, ThreadChange, UpsertComposerDraftInput},
};
use pamu_provider_api::{
    ProviderAdapter, ProviderAuthStatus, ProviderCapabilities, ProviderCommand,
    ProviderDescription, ProviderError, ProviderEvent, ProviderFuture, ProviderLaunchSpec,
    ProviderSession, ProviderStatus, ResolvedProviderLaunch, SessionContext, TurnStatus,
};
use rusqlite::Connection;
use tokio::sync::mpsc;
use uuid::Uuid;

use crate::SmokeDbKind;

/// Deterministic non-SQLite payload written for `corrupt` startup-failure smoke tests.
pub const CORRUPT_FIXTURE_BYTES: &[u8] = b"Pamu smoke fixture: invalid SQLite database\n";

/// Prompt persisted into the seeded turn through `AgentRuntime::send`.
pub const SMOKE_TURN_PROMPT: &str = "Smoke check: current baseline";

/// Assistant text emitted by `SmokeSeedAdapter` so `turn_items` and FTS5 indexing execute end-to-end.
pub const SMOKE_ASSISTANT_REPLY: &str = "Smoke check response verified.";

/// Composer draft text persisted through `AgentRuntime::upsert_composer_draft`.
pub const SMOKE_COMPOSER_DRAFT: &str = "Smoke draft";

/// Upper bound waited for the deterministic in-process smoke turn to finish.
const SMOKE_TURN_TIMEOUT: Duration = Duration::from_secs(10);

/// Minimal deterministic provider adapter used solely to complete one real turn through `AgentRuntime`.
struct SmokeSeedAdapter;

impl ProviderAdapter for SmokeSeedAdapter {
    /// Returns static metadata matching a built-in provider identifier.
    fn description(&self) -> ProviderDescription {
        ProviderDescription {
            id: "claude",
            name: "Smoke Seed Provider",
            supports_server_url: false,
            capabilities: ProviderCapabilities {
                text_streaming: true,
                ..ProviderCapabilities::default()
            },
        }
    }

    /// Reports the smoke seed adapter as immediately available.
    fn probe(&self, _launch: ResolvedProviderLaunch) -> ProviderFuture<ProviderStatus> {
        Box::pin(async {
            ProviderStatus::available(
                "1.0.0",
                None,
                ProviderAuthStatus::Authenticated {
                    label: Some("Smoke".into()),
                    account: None,
                },
            )
        })
    }

    /// Completes each started turn immediately with deterministic assistant text and exits on shutdown.
    fn connect(
        &self,
        _context: SessionContext,
    ) -> ProviderFuture<Result<ProviderSession, ProviderError>> {
        Box::pin(async move {
            let (cmd_tx, mut cmd_rx) = mpsc::channel(8);
            let (evt_tx, evt_rx) = mpsc::channel(16);
            tokio::spawn(async move {
                while let Some(command) = cmd_rx.recv().await {
                    match command {
                        ProviderCommand::Start { turn_id, .. } => {
                            let _ = evt_tx.send(ProviderEvent::TurnStarted { turn_id }).await;
                            let _ = evt_tx
                                .send(ProviderEvent::TextDelta {
                                    turn_id,
                                    text: SMOKE_ASSISTANT_REPLY.to_string(),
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
            Ok(ProviderSession {
                commands: cmd_tx,
                events: evt_rx,
            })
        })
    }
}

/// Removes an existing database file along with any SQLite WAL/SHM sidecars.
fn remove_database_and_sidecars(path: &Path) -> Result<(), String> {
    let base = path.as_os_str().to_os_string();
    for suffix in ["", "-wal", "-shm"] {
        let mut candidate = base.clone();
        candidate.push(suffix);
        let candidate_path = PathBuf::from(candidate);
        match fs::remove_file(&candidate_path) {
            Ok(()) => {}
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
            Err(err) => {
                return Err(format!(
                    "Failed to remove prior fixture file {}: {err}",
                    candidate_path.display()
                ));
            }
        }
    }
    Ok(())
}

/// Populates a fresh runtime database through public `AgentRuntime` APIs and shuts it down cleanly.
async fn populate_via_agent_runtime(
    output_path: &Path,
    workspace_dir: &Path,
) -> Result<(), String> {
    let adapters: Vec<Arc<dyn ProviderAdapter>> = vec![Arc::new(SmokeSeedAdapter)];
    let runtime = RuntimeBuilder::new(output_path, adapters)
        .build()
        .map_err(|err| format!("Failed to open AgentRuntime for smoke seeding: {err}"))?;

    let seed_result = async {
        let thread = runtime
            .create_thread(CreateThread {
                workspace: workspace_dir.to_path_buf(),
                worktree_path: None,
                worktree_branch: None,
                worktree_strategy: None,
                provider: ProviderLaunchSpec::new("claude"),
                instance_id: None,
                permission_mode: None,
                model_id: None,
                reasoning_effort: None,
            })
            .await
            .map_err(|err| format!("Failed to create smoke thread: {err}"))?;

        let mut subscription = runtime
            .subscribe(thread.id)
            .await
            .map_err(|err| format!("Failed to subscribe to smoke thread: {err}"))?;

        let turn_id = Uuid::new_v4();
        runtime
            .send(thread.id, turn_id, SMOKE_TURN_PROMPT.to_string())
            .await
            .map_err(|err| format!("Failed to send smoke turn: {err}"))?;

        let terminal_status = tokio::time::timeout(SMOKE_TURN_TIMEOUT, async {
            loop {
                let event = subscription
                    .events
                    .recv()
                    .await
                    .map_err(|err| format!("Smoke thread event stream interrupted: {err}"))?;
                if let ThreadChange::TurnState {
                    turn_id: changed_id,
                    status,
                    ..
                } = event.change
                    && changed_id == turn_id
                    && status.is_terminal()
                {
                    return Ok::<TurnStatus, String>(status);
                }
            }
        })
        .await
        .map_err(|_| "Timed out waiting for smoke turn to finish".to_string())??;

        if terminal_status != TurnStatus::Completed {
            return Err(format!(
                "Expected smoke turn to complete, observed {terminal_status:?}"
            ));
        }

        runtime
            .upsert_composer_draft(UpsertComposerDraftInput {
                thread_id: thread.id,
                text: SMOKE_COMPOSER_DRAFT.to_string(),
                rich_doc_json: None,
                references_json: None,
            })
            .await
            .map_err(|err| format!("Failed to upsert smoke composer draft: {err}"))?;

        drop(subscription);
        Ok(())
    }
    .await;

    let outcome = runtime.shutdown().await;
    drop(runtime);
    seed_result?;
    if !outcome.graceful {
        return Err(format!(
            "Smoke runtime shutdown was not graceful (forced_turns={})",
            outcome.forced_turns
        ));
    }
    Ok(())
}

/// Switches journal mode to DELETE and bumps `user_version` on an already-closed database file.
fn bump_closed_db_schema_version(output_path: &Path) -> Result<(), String> {
    let connection = Connection::open(output_path).map_err(|err| {
        format!(
            "Failed to reopen closed smoke fixture {}: {err}",
            output_path.display()
        )
    })?;
    connection
        .pragma_update(None, "journal_mode", "DELETE")
        .map_err(|err| format!("Failed to switch smoke fixture journal_mode to DELETE: {err}"))?;
    connection
        .pragma_update(None, "user_version", CURRENT_SCHEMA_VERSION + 1)
        .map_err(|err| format!("Failed to bump smoke fixture user_version: {err}"))?;
    connection
        .close()
        .map_err(|(_, err)| format!("Failed to close higher-version smoke fixture cleanly: {err}"))
}

/// Generates a `current`, `higher-version`, or `corrupt` smoke database at `output_path`.
pub fn seed_smoke_db(output_path: &Path, kind: SmokeDbKind) -> Result<(), String> {
    let parent = output_path
        .parent()
        .filter(|dir| !dir.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    fs::create_dir_all(parent)
        .map_err(|err| format!("Failed to create directory {}: {err}", parent.display()))?;
    remove_database_and_sidecars(output_path)?;

    if kind == SmokeDbKind::Corrupt {
        fs::write(output_path, CORRUPT_FIXTURE_BYTES).map_err(|err| {
            format!(
                "Failed to write corrupt fixture {}: {err}",
                output_path.display()
            )
        })?;
        return Ok(());
    }

    let workspace_dir = tempfile::tempdir()
        .map_err(|err| format!("Failed to create temporary smoke workspace: {err}"))?;

    let tokio_rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .map_err(|err| format!("Failed to initialize Tokio runtime for smoke seeding: {err}"))?;
    tokio_rt.block_on(populate_via_agent_runtime(
        output_path,
        workspace_dir.path(),
    ))?;
    drop(tokio_rt);
    drop(workspace_dir);

    if kind == SmokeDbKind::HigherVersion {
        bump_closed_db_schema_version(output_path)?;
    }
    Ok(())
}
