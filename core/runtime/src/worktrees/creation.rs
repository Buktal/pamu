//! In-memory active creation registry, atomic `<8-hex>/<repoName>` bucket allocation,
//! cancellable `git worktree add --lock --reason pamu-create-<opId>` runner with 120s timeout
//! and OS process-tree reclamation, and clean rollback of partial directories and temporary branches.

use std::{
    collections::HashMap,
    fs, io,
    path::{Path, PathBuf},
    process::Stdio,
    sync::{Arc, Mutex},
    time::Duration,
};

use pamu_platform::process::{ManagedChild, command as build_tokio_process_command};
use tokio::{
    io::{AsyncRead, AsyncReadExt},
    process::Command,
    sync::{broadcast, mpsc},
};
use tokio_util::{sync::CancellationToken, task::AbortOnDropHandle};
use uuid::Uuid;

use crate::{
    RuntimeError,
    error::{GitError, WorktreeError},
    git::cli::{GitCli, apply_hardened_git_env_async},
    host_contracts::CommandFailureCode,
    support::now_epoch_millis,
    workspace::normalize_identity_key,
};

use super::{
    git_ops::{
        SourceRepo, delete_branch_for_rollback_if_unused, prune_worktrees, random_8_hex,
        unlock_worktree_best_effort,
    },
    types::{
        ActiveWorktreeCreationSummary, MAX_RETAINED_WORKTREE_CREATIONS,
        PAMU_CREATE_LOCK_REASON_PREFIX, WORKTREE_CREATION_OUTPUT_MAX_BYTES,
        WorktreeBootstrapSummary, WorktreeCreationPhase, WorktreeCreationProgressEvent,
        WorktreeCreationRecord,
    },
};

/// Maximum non-recursive atomic bucket allocation collision retries before failing.
const MAX_BUCKET_ATTEMPTS: usize = 64;

/// Bounded pipe-to-aggregator channel capacity enforcing backpressure on noisy `git worktree add` output.
const WORKTREE_OUTPUT_CHANNEL_CAPACITY: usize = 64;

/// Coalescing interval for streaming creation progress broadcasts so bursts do not clone the 32 KiB tail per chunk.
const WORKTREE_OUTPUT_BROADCAST_INTERVAL: Duration = Duration::from_millis(50);

/// Spotlight exclusion marker written in the managed worktrees root on macOS (ADR 0011).
#[cfg(target_os = "macos")]
const SPOTLIGHT_MARKER_FILE: &str = ".metadata_never_index";

/// Internal entry stored inside `ActiveCreationRegistry`.
struct CreationEntry {
    record: WorktreeCreationRecord,
    cancel: Option<CancellationToken>,
}

/// Thread-safe in-memory registry tracking active and recently settled managed worktree creations.
pub(crate) struct ActiveCreationRegistry {
    entries: Mutex<HashMap<Uuid, CreationEntry>>,
    events_tx: broadcast::Sender<WorktreeCreationProgressEvent>,
}

impl ActiveCreationRegistry {
    /// Creates an empty creation registry broadcasting progress events over `events_tx`.
    pub(crate) fn new(events_tx: broadcast::Sender<WorktreeCreationProgressEvent>) -> Self {
        Self {
            entries: Mutex::new(HashMap::new()),
            events_tx,
        }
    }

    /// Registers a new active `Creating` operation linked to an optional parent cancellation token.
    pub(crate) fn start_with_parent(
        &self,
        operation_id: Uuid,
        workspace_id: Uuid,
        start_ref: Option<String>,
        branch_name: Option<String>,
        parent_cancel: Option<&CancellationToken>,
    ) -> CancellationToken {
        let now_ms = now_epoch_millis();
        let cancel = match parent_cancel {
            Some(parent) => parent.child_token(),
            None => CancellationToken::new(),
        };
        let record = WorktreeCreationRecord {
            operation_id,
            workspace_id,
            phase: WorktreeCreationPhase::Creating,
            start_ref,
            branch_name,
            worktree_path: None,
            execution_path: None,
            bootstrap: None,
            output: String::new(),
            failure_code: None,
            error_detail: None,
            started_at: now_ms,
            updated_at: now_ms,
        };
        {
            let mut guard = self.entries.lock().expect("lock poisoned");
            guard.insert(
                operation_id,
                CreationEntry {
                    record: record.clone(),
                    cancel: Some(cancel.clone()),
                },
            );
            prune_settled_entries(&mut guard);
        }
        let _ = self
            .events_tx
            .send(WorktreeCreationProgressEvent { record });
        cancel
    }

    /// Updates allocated paths and branch name on an active creation record and emits a progress update.
    pub(crate) fn set_allocated(
        &self,
        operation_id: Uuid,
        branch_name: String,
        worktree_path: String,
        execution_path: String,
    ) {
        let snapshot = {
            let mut guard = self.entries.lock().expect("lock poisoned");
            let Some(entry) = guard.get_mut(&operation_id) else {
                return;
            };
            entry.record.branch_name = Some(branch_name);
            entry.record.worktree_path = Some(worktree_path);
            entry.record.execution_path = Some(execution_path);
            entry.record.updated_at = now_epoch_millis();
            entry.record.clone()
        };
        let _ = self
            .events_tx
            .send(WorktreeCreationProgressEvent { record: snapshot });
    }

    /// Appends streaming git output to an active creation record (capped at 32 KiB tail) and broadcasts progress.
    pub(crate) fn append_output(&self, operation_id: Uuid, chunk: &str) {
        if chunk.is_empty() {
            return;
        }
        let snapshot = {
            let mut guard = self.entries.lock().expect("lock poisoned");
            let Some(entry) = guard.get_mut(&operation_id) else {
                return;
            };
            append_capped_utf8_tail(
                &mut entry.record.output,
                chunk,
                WORKTREE_CREATION_OUTPUT_MAX_BYTES,
            );
            entry.record.updated_at = now_epoch_millis();
            entry.record.clone()
        };
        let _ = self
            .events_tx
            .send(WorktreeCreationProgressEvent { record: snapshot });
    }

    /// Transitions an active creation record into `Completed`, attaching its `WorktreeBootstrapSummary`.
    pub(crate) fn finish_completed(&self, operation_id: Uuid, bootstrap: WorktreeBootstrapSummary) {
        let snapshot = {
            let mut guard = self.entries.lock().expect("lock poisoned");
            let Some(entry) = guard.get_mut(&operation_id) else {
                return;
            };
            entry.record.phase = WorktreeCreationPhase::Completed;
            entry.record.bootstrap = Some(bootstrap);
            entry.record.failure_code = None;
            entry.record.error_detail = None;
            entry.record.updated_at = now_epoch_millis();
            entry.cancel = None;
            let snapshot = entry.record.clone();
            prune_settled_entries(&mut guard);
            snapshot
        };
        let _ = self
            .events_tx
            .send(WorktreeCreationProgressEvent { record: snapshot });
    }

    /// Transitions an active creation record into a terminal phase (`Completed`, `Failed`, or `Cancelled`).
    pub(crate) fn finish(
        &self,
        operation_id: Uuid,
        phase: WorktreeCreationPhase,
        failure_code: Option<CommandFailureCode>,
        error_detail: Option<String>,
    ) {
        let snapshot = {
            let mut guard = self.entries.lock().expect("lock poisoned");
            let Some(entry) = guard.get_mut(&operation_id) else {
                return;
            };
            entry.record.phase = phase;
            entry.record.failure_code = failure_code;
            entry.record.error_detail = error_detail;
            entry.record.updated_at = now_epoch_millis();
            entry.cancel = None;
            let record = entry.record.clone();
            prune_settled_entries(&mut guard);
            record
        };
        let _ = self
            .events_tx
            .send(WorktreeCreationProgressEvent { record: snapshot });
    }

    /// Requests cancellation of one active creation operation, returning `true` if it was active.
    pub(crate) fn cancel(&self, operation_id: Uuid) -> bool {
        let handle = {
            let guard = self.entries.lock().expect("lock poisoned");
            guard
                .get(&operation_id)
                .filter(|entry| entry.record.phase == WorktreeCreationPhase::Creating)
                .and_then(|entry| entry.cancel.clone())
        };
        if let Some(handle) = handle {
            handle.cancel();
            true
        } else {
            false
        }
    }

    /// Signals cancellation to every currently active creation operation (invoked during shutdown).
    pub(crate) fn cancel_all(&self) {
        let tokens: Vec<CancellationToken> = {
            let guard = self.entries.lock().expect("lock poisoned");
            guard
                .values()
                .filter(|entry| entry.record.phase == WorktreeCreationPhase::Creating)
                .filter_map(|entry| entry.cancel.clone())
                .collect()
        };
        for token in tokens {
            token.cancel();
        }
    }

    /// Lists all active and recently retained creation records, optionally filtered by `workspace_id`.
    pub(crate) fn list(&self, workspace_id: Option<Uuid>) -> Vec<WorktreeCreationRecord> {
        let guard = self.entries.lock().expect("lock poisoned");
        let mut records: Vec<WorktreeCreationRecord> = guard
            .values()
            .filter(|entry| workspace_id.is_none_or(|id| entry.record.workspace_id == id))
            .map(|entry| entry.record.clone())
            .collect();
        records.sort_by_key(|record| (record.started_at, record.operation_id));
        records
    }

    /// Returns all currently active (`Creating`) creation records, optionally filtered by `workspace_id`.
    pub(crate) fn active_records(&self, workspace_id: Option<Uuid>) -> Vec<WorktreeCreationRecord> {
        self.list(workspace_id)
            .into_iter()
            .filter(|record| record.phase == WorktreeCreationPhase::Creating)
            .collect()
    }

    /// Returns whether any active (`Creating`) creation targets `worktree_path`.
    pub(crate) fn active_for_path(&self, worktree_path: &Path) -> Vec<WorktreeCreationRecord> {
        let wanted_key = normalize_identity_key(&worktree_path.to_string_lossy());
        let canonical_key = pamu_platform::paths::canonicalize_normalized(worktree_path)
            .ok()
            .map(|path| normalize_identity_key(&path.to_string_lossy()));
        self.active_records(None)
            .into_iter()
            .filter(|record| {
                record.worktree_path.as_deref().is_some_and(|raw| {
                    let key = normalize_identity_key(raw);
                    key == wanted_key || canonical_key.as_deref() == Some(key.as_str())
                })
            })
            .collect()
    }

    /// Builds exit-barrier summaries for all currently active (`Creating`) worktree operations.
    pub(crate) fn active_exit_summaries(
        &self,
        workspace_name_lookup: &dyn Fn(Uuid) -> Option<String>,
    ) -> Vec<ActiveWorktreeCreationSummary> {
        self.active_records(None)
            .into_iter()
            .map(|record| ActiveWorktreeCreationSummary {
                operation_id: record.operation_id,
                workspace_id: record.workspace_id,
                workspace_name: workspace_name_lookup(record.workspace_id),
                branch_name: record.branch_name,
                worktree_path: record.worktree_path,
            })
            .collect()
    }
}

/// Ensures the active managed worktree root exists (writing `.metadata_never_index` on macOS)
/// and returns its canonical directory path.
pub(crate) fn ensure_active_managed_root(active_root: &Path) -> Result<PathBuf, RuntimeError> {
    fs::create_dir_all(active_root)?;
    #[cfg(target_os = "macos")]
    {
        let marker = active_root.join(SPOTLIGHT_MARKER_FILE);
        if !marker.exists() {
            let _ = fs::write(&marker, b"");
        }
    }
    Ok(pamu_platform::paths::canonicalize_normalized(active_root)?)
}

/// Atomically reserves a unique `<8-hex>` bucket directory directly inside `real_active_root`
/// using non-recursive `create_dir`, retrying on `AlreadyExists` collisions.
pub(crate) fn allocate_bucket_dir(
    real_active_root: &Path,
) -> Result<(PathBuf, String), RuntimeError> {
    for _ in 0..MAX_BUCKET_ATTEMPTS {
        let bucket = random_8_hex();
        let candidate = real_active_root.join(&bucket);
        match fs::create_dir(&candidate) {
            Ok(()) => return Ok((candidate, bucket)),
            Err(err) if err.kind() == io::ErrorKind::AlreadyExists => continue,
            Err(err) => return Err(RuntimeError::from(err)),
        }
    }
    Err(RuntimeError::Storage(crate::error::StorageError::Io(
        io::Error::new(
            io::ErrorKind::AlreadyExists,
            "failed to allocate unique managed worktree bucket directory",
        ),
    )))
}

/// Selects whether `git worktree add` creates a new branch or checks out an existing local branch.
pub(crate) enum WorktreeAddMode<'a> {
    CreateBranch {
        branch_name: &'a str,
        start_commit: &'a str,
        no_checkout: bool,
        hooks_dir: Option<&'a Path>,
    },
    CheckoutExistingBranch {
        branch_name: &'a str,
    },
}

/// Parameters configuring one cancellable `git worktree add` invocation.
pub(crate) struct WorktreeAddSpec<'a> {
    pub cli: &'a GitCli,
    pub source: &'a SourceRepo,
    pub operation_id: Uuid,
    pub mode: WorktreeAddMode<'a>,
    pub worktree_path: &'a Path,
    pub timeout: Duration,
    pub cancel: &'a CancellationToken,
    pub registry: &'a Arc<ActiveCreationRegistry>,
}

/// Builds the hardened async `git worktree add --lock --reason pamu-create-<opId>` command.
fn build_worktree_add_command(binary: &Path, spec: &WorktreeAddSpec<'_>) -> Command {
    let lock_reason = format!("{PAMU_CREATE_LOCK_REASON_PREFIX}{}", spec.operation_id);
    let mut command = build_tokio_process_command(binary);
    command
        .current_dir(&spec.source.checkout_root)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .args([
            "-c",
            "safe.bareRepository=explicit",
            "-c",
            "core.longpaths=true",
        ]);
    match spec.mode {
        WorktreeAddMode::CreateBranch {
            branch_name,
            start_commit,
            no_checkout,
            hooks_dir,
        } => {
            if let Some(hooks_dir) = hooks_dir {
                command
                    .arg("-c")
                    .arg(format!("core.hooksPath={}", hooks_dir.to_string_lossy()));
            }
            command.args(["worktree", "add", "--no-track"]);
            if no_checkout {
                command.arg("--no-checkout");
            }
            command
                .args(["--lock", "--reason", &lock_reason, "-b", branch_name, "--"])
                .arg(spec.worktree_path)
                .arg(start_commit);
        }
        WorktreeAddMode::CheckoutExistingBranch { branch_name } => {
            command
                .args(["worktree", "add", "--lock", "--reason", &lock_reason, "--"])
                .arg(spec.worktree_path)
                .arg(branch_name);
        }
    }
    apply_hardened_git_env_async(&mut command);
    command
}

/// Outcome observed while awaiting a cancellable, time-bounded `git worktree add` child process.
enum WaitOutcome {
    Exited(io::Result<std::process::ExitStatus>),
    TimedOut,
    Cancelled,
}

/// Spawns `git worktree add --no-track --lock --reason pamu-create-<opId> -b <branch> -- <path> <commit>`
/// inside a `ManagedChild` process tree, streaming progress output and enforcing timeout + cancellation.
pub(crate) async fn run_cancellable_worktree_add(
    spec: WorktreeAddSpec<'_>,
) -> Result<(), RuntimeError> {
    if spec.cancel.is_cancelled() {
        return Err(RuntimeError::Worktree(WorktreeError::CreateCancelled));
    }
    let binary = spec
        .cli
        .resolve_binary()
        .ok_or(RuntimeError::Git(GitError::Unavailable))?;

    let command = build_worktree_add_command(&binary, &spec);
    let mut child = ManagedChild::spawn(command)
        .map_err(|detail| RuntimeError::Git(GitError::CommandFailed(detail)))?;

    let (chunk_tx, chunk_rx) = mpsc::channel::<String>(WORKTREE_OUTPUT_CHANNEL_CAPACITY);
    let stdout_task = child.take_stdout().map(|pipe| {
        AbortOnDropHandle::new(tokio::spawn(drain_pipe_to_channel(pipe, chunk_tx.clone())))
    });
    let stderr_task = child.take_stderr().map(|pipe| {
        AbortOnDropHandle::new(tokio::spawn(drain_pipe_to_channel(pipe, chunk_tx.clone())))
    });
    drop(chunk_tx);

    let registry_for_stream = Arc::clone(spec.registry);
    let operation_id = spec.operation_id;
    let stream_task = AbortOnDropHandle::new(tokio::spawn(coalesce_creation_output_stream(
        chunk_rx,
        registry_for_stream,
        operation_id,
    )));

    let deadline = tokio::time::sleep(spec.timeout);
    tokio::pin!(deadline);
    let outcome = tokio::select! {
        biased;
        _ = spec.cancel.cancelled() => WaitOutcome::Cancelled,
        _ = &mut deadline => WaitOutcome::TimedOut,
        status = child.wait() => WaitOutcome::Exited(status),
    };

    settle_worktree_add_outcome(outcome, &mut child, stdout_task, stderr_task, stream_task).await
}

/// Translates child wait outcome into `Result`, killing the process tree on cancel/timeout and flushing pipe tasks.
async fn settle_worktree_add_outcome(
    outcome: WaitOutcome,
    child: &mut ManagedChild,
    stdout_task: Option<AbortOnDropHandle<()>>,
    stderr_task: Option<AbortOnDropHandle<()>>,
    stream_task: AbortOnDropHandle<String>,
) -> Result<(), RuntimeError> {
    let result = match outcome {
        WaitOutcome::Cancelled => {
            let _ = child.kill_tree().await;
            Err(RuntimeError::Worktree(WorktreeError::CreateCancelled))
        }
        WaitOutcome::TimedOut => {
            let _ = child.kill_tree().await;
            Err(RuntimeError::Worktree(WorktreeError::CreateTimeout))
        }
        WaitOutcome::Exited(Ok(status)) => {
            if status.success() {
                Ok(())
            } else {
                let output = finish_stream_tasks(stdout_task, stderr_task, stream_task).await;
                let detail = output.trim();
                let message = if detail.is_empty() {
                    format!("git worktree add exited with {:?}", status.code())
                } else {
                    detail.to_string()
                };
                return Err(RuntimeError::Git(GitError::CommandFailed(message)));
            }
        }
        WaitOutcome::Exited(Err(err)) => Err(RuntimeError::from(err)),
    };
    let _ = finish_stream_tasks(stdout_task, stderr_task, stream_task).await;
    result
}

/// Rolls back Git metadata after a cancelled, timed-out, or failed worktree creation:
/// unlocks any crash-lock, prunes Git metadata, and deletes the newly created temporary branch
/// if unused elsewhere. Callers remove the bucket directory lock-free beforehand.
pub(crate) fn rollback_failed_creation(
    cli: &GitCli,
    source: &SourceRepo,
    worktree_path: &Path,
    created_branch: Option<&str>,
) {
    unlock_worktree_best_effort(cli, &source.git_common_dir, worktree_path);
    let _ = prune_worktrees(cli, &source.git_common_dir);
    if let Some(branch) = created_branch {
        delete_branch_for_rollback_if_unused(
            cli,
            &source.checkout_root,
            &source.git_common_dir,
            branch,
        );
    }
}

/// Reads chunks from an async child stdout/stderr pipe and forwards lossily decoded UTF-8 strings.
async fn drain_pipe_to_channel<R: AsyncRead + Unpin>(mut pipe: R, tx: mpsc::Sender<String>) {
    let mut buf = [0u8; 4096];
    loop {
        match pipe.read(&mut buf).await {
            Ok(0) | Err(_) => break,
            Ok(n) => {
                let text = String::from_utf8_lossy(&buf[..n]).into_owned();
                if tx.send(text).await.is_err() {
                    break;
                }
            }
        }
    }
}

/// Coalesces bounded streaming output chunks before publishing progress updates to `ActiveCreationRegistry`.
async fn coalesce_creation_output_stream(
    mut chunk_rx: mpsc::Receiver<String>,
    registry: Arc<ActiveCreationRegistry>,
    operation_id: Uuid,
) -> String {
    let mut collected = String::new();
    let mut pending = String::new();
    let flush_sleep = tokio::time::sleep(WORKTREE_OUTPUT_BROADCAST_INTERVAL);
    tokio::pin!(flush_sleep);
    let mut flush_armed = false;

    loop {
        tokio::select! {
            maybe_chunk = chunk_rx.recv() => {
                match maybe_chunk {
                    Some(chunk) => {
                        append_capped_utf8_tail(&mut collected, &chunk, WORKTREE_CREATION_OUTPUT_MAX_BYTES);
                        append_capped_utf8_tail(&mut pending, &chunk, WORKTREE_CREATION_OUTPUT_MAX_BYTES);
                        if !flush_armed {
                            flush_sleep.as_mut().reset(tokio::time::Instant::now() + WORKTREE_OUTPUT_BROADCAST_INTERVAL);
                            flush_armed = true;
                        }
                    }
                    None => break,
                }
            }
            () = &mut flush_sleep, if flush_armed => {
                if !pending.is_empty() {
                    registry.append_output(operation_id, &pending);
                    pending.clear();
                }
                flush_armed = false;
            }
        }
    }
    if !pending.is_empty() {
        registry.append_output(operation_id, &pending);
    }
    collected
}

/// Waits for stdout/stderr drain tasks and the aggregator task with the standard pipe drain bound,
/// aborting hung pipe readers so inherited hook FDs never stall worktree creation teardown.
pub(super) async fn finish_stream_tasks(
    stdout_task: Option<AbortOnDropHandle<()>>,
    stderr_task: Option<AbortOnDropHandle<()>>,
    stream_task: AbortOnDropHandle<String>,
) -> String {
    let drain_opt = |task: Option<AbortOnDropHandle<()>>| async {
        if let Some(handle) = task {
            let _ = pamu_platform::process::drain_pipe_task(handle).await;
        }
    };
    tokio::join!(drain_opt(stdout_task), drain_opt(stderr_task));
    pamu_platform::process::drain_pipe_task(stream_task)
        .await
        .unwrap_or_default()
}

/// Appends `chunk` to `buffer`, retaining at most `max_bytes` from the UTF-8 tail boundary.
pub(crate) fn append_capped_utf8_tail(buffer: &mut String, chunk: &str, max_bytes: usize) {
    buffer.push_str(chunk);
    if buffer.len() <= max_bytes {
        return;
    }
    let start = buffer.ceil_char_boundary(buffer.len() - max_bytes);
    buffer.drain(..start);
}

/// Keeps settled creation records bounded to `MAX_RETAINED_WORKTREE_CREATIONS` (oldest settled dropped first).
fn prune_settled_entries(entries: &mut HashMap<Uuid, CreationEntry>) {
    let mut settled: Vec<(i64, Uuid)> = entries
        .iter()
        .filter(|(_, entry)| entry.record.phase != WorktreeCreationPhase::Creating)
        .map(|(&id, entry)| (entry.record.updated_at, id))
        .collect();
    if settled.len() <= MAX_RETAINED_WORKTREE_CREATIONS {
        return;
    }
    settled.sort_by_key(|&(updated_at, id)| (updated_at, id));
    let excess = settled.len() - MAX_RETAINED_WORKTREE_CREATIONS;
    for (_, id) in settled.into_iter().take(excess) {
        entries.remove(&id);
    }
}
