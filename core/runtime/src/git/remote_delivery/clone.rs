//! Cancellable streaming `git clone --progress` runner preserving native user SSH keys and
//! Git credential helpers, redacting embedded URL credentials, rejecting non-empty target
//! directories before spawning, and cleaning up partial directories only when newly created.

use std::{
    collections::VecDeque,
    fs,
    path::{Path, PathBuf},
    process::Stdio,
    sync::Arc,
    time::Duration,
};

use pamu_platform::process::{
    DEFAULT_PIPE_DRAIN_TIMEOUT, ManagedChild, command as build_tokio_process_command,
};
use pamu_provider_api::redaction::{UrlRedactionPolicy, redact_url};
use tokio::{
    io::{AsyncRead, AsyncReadExt},
    process::Command,
};
use tokio_util::task::AbortOnDropHandle;
use uuid::Uuid;

use crate::{
    RuntimeError,
    git::{
        GitService,
        cli::{GitCli, apply_interactive_remote_git_env_async},
    },
    git_delivery::{
        ActiveGitDeliveryEntry, ActiveGitDeliveryRegistry, GIT_CLONE_MAX_OUTPUT_BYTES,
        GIT_CLONE_TIMEOUT_MS, GitCloneFailureKind, GitCloneProgressEvent,
        GitCloneRepositoryRequest, GitCloneRepositoryResult, GitCloneStatus, GitDeliveryKind,
        GitPushFailureKind,
    },
};

impl GitService {
    /// Clones a remote Git repository with streaming progress and cooperative cancellation.
    pub async fn clone_repository(
        &self,
        request: GitCloneRepositoryRequest,
        on_progress: impl Fn(GitCloneProgressEvent) + Send + Sync + 'static,
    ) -> Result<GitCloneRepositoryResult, RuntimeError> {
        let operation_id = super::resolve_operation_id(request.operation_id.as_deref());
        run_clone_repository(
            Arc::clone(&self.inner.cli),
            Arc::clone(&self.inner.delivery_registry),
            request,
            operation_id,
            default_clone_timeout(),
            Arc::new(on_progress),
        )
        .await
    }

    /// Signals cancellation for an in-flight `git clone`, reclaiming its subprocess tree.
    pub fn cancel_git_clone(&self, operation_id: &str) -> bool {
        self.inner.delivery_registry.cancel(operation_id)
    }
}

use super::{
    push::classify_git_push_failure,
    runner::{
        BoundedStreamResult, CANCELLED_STREAM_DRAIN_TIMEOUT, REMOTE_OUTPUT_EXCERPT_MAX_BYTES,
        drain_remote_streams_bounded, format_redacted_output_excerpt,
    },
};

/// Callback invoked for each redacted progress line emitted by `git clone --progress`.
pub(crate) type CloneProgressCallback = Arc<dyn Fn(GitCloneProgressEvent) + Send + Sync>;

/// Validated remote URL and filesystem destination resolved before spawning `git clone`.
struct ValidatedCloneTarget {
    remote_url: String,
    parent_dir: PathBuf,
    target_path: PathBuf,
    existed_before: bool,
}

/// Wait outcome for one spawned `git clone` child process.
enum CloneWaitState {
    Exited(std::io::Result<std::process::ExitStatus>),
    Cancelled,
    TimedOut,
}

/// Validates inputs, runs a cancellable `git clone --progress` subprocess, streams redacted
/// progress lines, and cleans up partial target directories on failure or cancellation.
pub(crate) async fn run_clone_repository(
    cli: Arc<GitCli>,
    delivery_registry: Arc<ActiveGitDeliveryRegistry>,
    request: GitCloneRepositoryRequest,
    operation_id: String,
    timeout: Duration,
    on_progress: CloneProgressCallback,
) -> Result<GitCloneRepositoryResult, RuntimeError> {
    let Some(git_binary) = cli.resolve_binary() else {
        return Ok(failed_result(
            operation_id,
            GitCloneFailureKind::GitUnavailable,
            None,
            "Git executable was not found on this machine.".into(),
            None,
            false,
        ));
    };

    let target = match validate_clone_request(&request) {
        Ok(validated) => validated,
        Err((kind, message)) => {
            return Ok(failed_result(
                operation_id,
                kind,
                None,
                message,
                None,
                false,
            ));
        }
    };

    let guard = delivery_registry.register(ActiveGitDeliveryEntry {
        operation_id: operation_id.clone(),
        kind: GitDeliveryKind::Clone,
        workspace_id: Uuid::nil(),
        execution_root: target.target_path.to_string_lossy().into_owned(),
        branch_name: None,
        remote_name: Some(redact_url(
            &target.remote_url,
            UrlRedactionPolicy::GitRemote,
        )),
    });
    if guard.is_cancelled() {
        return Ok(cancelled_result(operation_id, None, false));
    }

    let command = build_clone_command(&git_binary, &target);
    let mut child = match ManagedChild::spawn(command) {
        Ok(child) => child,
        Err(error) => {
            cleanup_partial_target(&target.target_path, target.existed_before);
            let msg = redact_url(&error, UrlRedactionPolicy::GitRemote);
            return Ok(failed_result(
                operation_id,
                GitCloneFailureKind::Unknown,
                None,
                msg,
                None,
                false,
            ));
        }
    };

    let stdout_pipe = child.take_stdout();
    let stderr_pipe = child.take_stderr();
    let op_out = operation_id.clone();
    let op_err = operation_id.clone();
    let cb_out = Arc::clone(&on_progress);
    let cb_err = Arc::clone(&on_progress);

    let stdout_task = AbortOnDropHandle::new(tokio::spawn(async move {
        stream_bounded_clone_pipe(stdout_pipe, GIT_CLONE_MAX_OUTPUT_BYTES, op_out, cb_out).await
    }));
    let stderr_task = AbortOnDropHandle::new(tokio::spawn(async move {
        stream_bounded_clone_pipe(stderr_pipe, GIT_CLONE_MAX_OUTPUT_BYTES, op_err, cb_err).await
    }));

    let wait_state = tokio::select! {
        biased;
        _ = guard.cancelled() => CloneWaitState::Cancelled,
        _ = tokio::time::sleep(timeout) => CloneWaitState::TimedOut,
        status = child.wait() => CloneWaitState::Exited(status),
    };
    drop(guard);

    Ok(settle_clone_command(
        wait_state,
        &mut child,
        stdout_task,
        stderr_task,
        &target,
        operation_id,
        timeout,
    )
    .await)
}

/// Returns the default production timeout for `git clone --progress`.
pub(crate) const fn default_clone_timeout() -> Duration {
    Duration::from_millis(GIT_CLONE_TIMEOUT_MS)
}

/// Builds a `git clone --progress` command preserving native user SSH and credential helpers.
fn build_clone_command(git_binary: &Path, target: &ValidatedCloneTarget) -> Command {
    let mut command = build_tokio_process_command(git_binary);
    command
        .current_dir(&target.parent_dir)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .arg("-c")
        .arg("safe.bareRepository=explicit")
        .arg("-c")
        .arg("core.longpaths=true")
        .arg("-c")
        .arg("core.quotepath=false")
        .arg("clone")
        .arg("--progress")
        .arg("--")
        .arg(&target.remote_url)
        .arg(&target.target_path);
    apply_interactive_remote_git_env_async(&mut command);
    command
}

/// Reclaims the child process tree if needed, drains pipes, cleans partial targets, and maps result.
async fn settle_clone_command(
    wait_state: CloneWaitState,
    child: &mut ManagedChild,
    stdout_task: AbortOnDropHandle<BoundedStreamResult>,
    stderr_task: AbortOnDropHandle<BoundedStreamResult>,
    target: &ValidatedCloneTarget,
    operation_id: String,
    timeout: Duration,
) -> GitCloneRepositoryResult {
    match wait_state {
        CloneWaitState::Cancelled => {
            let _ = child.kill_tree().await;
            let (stdout, stderr) = drain_remote_streams_bounded(
                stdout_task,
                stderr_task,
                CANCELLED_STREAM_DRAIN_TIMEOUT,
            )
            .await;
            cleanup_partial_target(&target.target_path, target.existed_before);
            cancelled_result(
                operation_id,
                format_redacted_output_excerpt(&stdout.text, &stderr.text),
                stdout.truncated || stderr.truncated,
            )
        }
        CloneWaitState::TimedOut => {
            let _ = child.kill_tree().await;
            let (stdout, stderr) = drain_remote_streams_bounded(
                stdout_task,
                stderr_task,
                CANCELLED_STREAM_DRAIN_TIMEOUT,
            )
            .await;
            cleanup_partial_target(&target.target_path, target.existed_before);
            GitCloneRepositoryResult {
                ok: false,
                status: GitCloneStatus::Timeout,
                operation_id,
                failure_kind: Some(GitCloneFailureKind::Timeout),
                target_path: None,
                message: Some(format!(
                    "Repository clone timed out after {} seconds.",
                    timeout.as_secs().max(1)
                )),
                output_excerpt: format_redacted_output_excerpt(&stdout.text, &stderr.text),
                output_truncated: stdout.truncated || stderr.truncated,
            }
        }
        CloneWaitState::Exited(Ok(status)) => {
            let (stdout, stderr) =
                drain_remote_streams_bounded(stdout_task, stderr_task, DEFAULT_PIPE_DRAIN_TIMEOUT)
                    .await;
            let excerpt = format_redacted_output_excerpt(&stdout.text, &stderr.text);
            let truncated = stdout.truncated || stderr.truncated;
            if status.success() {
                let canonical = dunce::canonicalize(&target.target_path)
                    .unwrap_or_else(|_| target.target_path.clone());
                GitCloneRepositoryResult {
                    ok: true,
                    status: GitCloneStatus::Ok,
                    operation_id,
                    failure_kind: None,
                    target_path: Some(canonical.to_string_lossy().into_owned()),
                    message: None,
                    output_excerpt: excerpt,
                    output_truncated: truncated,
                }
            } else {
                cleanup_partial_target(&target.target_path, target.existed_before);
                let failure_kind = classify_clone_failure(&stderr.text);
                let message = extract_clone_error_message(&stderr.text, failure_kind);
                failed_result(
                    operation_id,
                    failure_kind,
                    None,
                    message,
                    excerpt,
                    truncated,
                )
            }
        }
        CloneWaitState::Exited(Err(error)) => {
            let _ = child.kill_tree().await;
            let _ = drain_remote_streams_bounded(
                stdout_task,
                stderr_task,
                CANCELLED_STREAM_DRAIN_TIMEOUT,
            )
            .await;
            cleanup_partial_target(&target.target_path, target.existed_before);
            let msg = redact_url(&error.to_string(), UrlRedactionPolicy::GitRemote);
            failed_result(
                operation_id,
                GitCloneFailureKind::Unknown,
                None,
                msg,
                None,
                false,
            )
        }
    }
}

/// Validates the remote URL, parent directory, folder name, and non-empty target safeguard.
fn validate_clone_request(
    request: &GitCloneRepositoryRequest,
) -> Result<ValidatedCloneTarget, (GitCloneFailureKind, String)> {
    let remote_url = validate_remote_clone_url(&request.remote_url)?;
    let parent_raw = request.parent_directory.trim();
    if parent_raw.is_empty() || parent_raw.contains('\0') {
        return Err((
            GitCloneFailureKind::InvalidTarget,
            "Choose an existing destination parent folder.".into(),
        ));
    }
    let parent_dir = PathBuf::from(parent_raw);
    if !parent_dir.is_dir() {
        return Err((
            GitCloneFailureKind::InvalidTarget,
            "Destination parent folder does not exist or is not a directory.".into(),
        ));
    }

    let folder_name = match request
        .folder_name
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        Some(explicit) => validate_folder_name(explicit)?,
        None => derive_folder_name_from_url(&remote_url).ok_or_else(|| {
            (
                GitCloneFailureKind::InvalidTarget,
                "Could not derive a folder name from the repository URL.".into(),
            )
        })?,
    };

    let target_path = parent_dir.join(&folder_name);
    let existed_before = target_path.exists();
    if existed_before {
        if !target_path.is_dir() {
            return Err((
                GitCloneFailureKind::TargetNotEmpty,
                "A file already exists at the destination path.".into(),
            ));
        }
        let mut entries = fs::read_dir(&target_path).map_err(|error| {
            (
                GitCloneFailureKind::InvalidTarget,
                format!("Could not inspect destination directory: {error}"),
            )
        })?;
        if entries.next().is_some() {
            return Err((
                GitCloneFailureKind::TargetNotEmpty,
                "Destination directory already exists and is not empty.".into(),
            ));
        }
    }

    Ok(ValidatedCloneTarget {
        remote_url,
        parent_dir,
        target_path,
        existed_before,
    })
}

/// Validates a Git clone URL, blocking option injection, control characters, and `ext::` helpers.
pub(crate) fn validate_remote_clone_url(
    raw: &str,
) -> Result<String, (GitCloneFailureKind, String)> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err((
            GitCloneFailureKind::InvalidUrl,
            "Enter a Git repository URL.".into(),
        ));
    }
    if trimmed.starts_with('-')
        || trimmed
            .chars()
            .any(|ch| ch.is_control() || ch.is_whitespace())
    {
        return Err((
            GitCloneFailureKind::InvalidUrl,
            "Repository URL contains invalid characters.".into(),
        ));
    }
    let lower = trimmed.to_ascii_lowercase();
    if lower.starts_with("ext::") {
        return Err((
            GitCloneFailureKind::InvalidUrl,
            "Unsupported Git transport scheme.".into(),
        ));
    }
    let has_valid_scheme = lower.starts_with("https://")
        || lower.starts_with("http://")
        || lower.starts_with("ssh://")
        || lower.starts_with("git://")
        || lower.starts_with("file://");
    if has_valid_scheme {
        let rest = trimmed
            .split_once("://")
            .map(|(_, after)| after)
            .unwrap_or("");
        if rest.is_empty() || (!lower.starts_with("file://") && !rest.contains('/')) {
            return Err((
                GitCloneFailureKind::InvalidUrl,
                "Enter a complete repository URL including owner and repository name.".into(),
            ));
        }
        return Ok(trimmed.to_string());
    }
    if is_valid_scp_git_url(trimmed) {
        return Ok(trimmed.to_string());
    }
    Err((
        GitCloneFailureKind::InvalidUrl,
        "Enter a valid HTTPS, SSH, or Git repository URL.".into(),
    ))
}

/// Checks SCP-style Git URLs such as `git@github.com:owner/repo.git`.
fn is_valid_scp_git_url(value: &str) -> bool {
    let Some((user_host, path)) = value.split_once(':') else {
        return false;
    };
    if user_host.contains('/') || path.is_empty() || path.starts_with('/') {
        return false;
    }
    if let Some((user, host)) = user_host.split_once('@') {
        !user.is_empty() && !host.is_empty() && !host.contains('@')
    } else {
        false
    }
}

/// Validates a single child directory segment so clone paths stay inside the chosen parent folder.
fn validate_folder_name(raw: &str) -> Result<String, (GitCloneFailureKind, String)> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed == "."
        || trimmed == ".."
        || trimmed.contains('/')
        || trimmed.contains('\\')
        || trimmed.contains('\0')
    {
        return Err((
            GitCloneFailureKind::InvalidTarget,
            "Folder name must be a single directory name without path separators.".into(),
        ));
    }
    Ok(trimmed.to_string())
}

/// Extracts the default local directory name from an HTTPS, SSH, SCP, or `file://` Git URL.
pub(crate) fn derive_folder_name_from_url(url: &str) -> Option<String> {
    let trimmed = url.trim().trim_end_matches(['/', '\\']);
    let segment = trimmed.rsplit(['/', ':']).next()?.trim();
    let without_git = segment
        .strip_suffix(".git")
        .or_else(|| segment.strip_suffix(".GIT"))
        .unwrap_or(segment)
        .trim();
    validate_folder_name(without_git).ok()
}

/// Removes a partially cloned target directory only when it did not exist prior to cloning.
fn cleanup_partial_target(target_path: &Path, existed_before: bool) {
    if existed_before || !target_path.exists() {
        return;
    }
    let _ = fs::remove_dir_all(target_path);
}

/// Reads an async clone output stream while emitting redacted `\r`/`\n`-delimited progress lines
/// and retaining bounded diagnostic output with a preserved tail.
async fn stream_bounded_clone_pipe<R: AsyncRead + Unpin>(
    mut pipe: Option<R>,
    max_bytes: usize,
    operation_id: String,
    on_progress: CloneProgressCallback,
) -> BoundedStreamResult {
    let Some(ref mut reader) = pipe else {
        return BoundedStreamResult {
            text: String::new(),
            truncated: false,
        };
    };
    let mut collected = Vec::new();
    let tail_budget = max_bytes.min(REMOTE_OUTPUT_EXCERPT_MAX_BYTES);
    let mut tail: VecDeque<u8> = VecDeque::new();
    let mut truncated = false;
    let mut line_buf = Vec::new();
    let mut chunk = [0u8; 4096];

    loop {
        match reader.read(&mut chunk).await {
            Ok(0) | Err(_) => break,
            Ok(n) => {
                append_bounded_bytes(
                    &chunk[..n],
                    max_bytes,
                    tail_budget,
                    &mut collected,
                    &mut tail,
                    &mut truncated,
                );
                emit_progress_lines(&chunk[..n], &mut line_buf, &operation_id, &on_progress);
            }
        }
    }
    if !line_buf.is_empty() {
        flush_progress_line(&mut line_buf, &operation_id, &on_progress);
    }
    if truncated && !tail.is_empty() {
        let keep_head = max_bytes.saturating_sub(tail.len().saturating_add(1));
        collected.truncate(keep_head);
        if keep_head > 0 {
            collected.push(b'\n');
        }
        collected.extend(tail);
    }
    BoundedStreamResult {
        text: String::from_utf8_lossy(&collected).into_owned(),
        truncated,
    }
}

/// Appends bytes into a bounded buffer while tracking overflow in a ring-buffer tail.
fn append_bounded_bytes(
    bytes: &[u8],
    max_bytes: usize,
    tail_budget: usize,
    collected: &mut Vec<u8>,
    tail: &mut VecDeque<u8>,
    truncated: &mut bool,
) {
    if collected.len() < max_bytes {
        let take = (max_bytes - collected.len()).min(bytes.len());
        collected.extend_from_slice(&bytes[..take]);
        if take < bytes.len() {
            *truncated = true;
            push_tail(tail, &bytes[take..], tail_budget);
        }
    } else if !bytes.is_empty() {
        *truncated = true;
        push_tail(tail, bytes, tail_budget);
    }
}

/// Pushes bytes into a capped ring buffer retaining at most `cap` trailing bytes.
fn push_tail(tail: &mut VecDeque<u8>, bytes: &[u8], cap: usize) {
    if cap == 0 || bytes.is_empty() {
        return;
    }
    let slice = if bytes.len() >= cap {
        tail.clear();
        &bytes[bytes.len() - cap..]
    } else {
        let overflow = tail.len().saturating_add(bytes.len()).saturating_sub(cap);
        if overflow > 0 {
            tail.drain(..overflow);
        }
        bytes
    };
    tail.extend(slice.iter().copied());
}

/// Splits incoming bytes on `\r` or `\n` and dispatches non-empty redacted progress lines.
fn emit_progress_lines(
    bytes: &[u8],
    line_buf: &mut Vec<u8>,
    operation_id: &str,
    on_progress: &CloneProgressCallback,
) {
    for &byte in bytes {
        if byte == b'\n' || byte == b'\r' {
            flush_progress_line(line_buf, operation_id, on_progress);
        } else if line_buf.len() < 4096 {
            line_buf.push(byte);
        }
    }
}

/// Flushes one buffered progress line after trimming and credential redaction.
fn flush_progress_line(
    line_buf: &mut Vec<u8>,
    operation_id: &str,
    on_progress: &CloneProgressCallback,
) {
    if line_buf.is_empty() {
        return;
    }
    let text = String::from_utf8_lossy(line_buf);
    let trimmed = text.trim();
    if !trimmed.is_empty() {
        let redacted = redact_url(trimmed, UrlRedactionPolicy::GitRemote);
        on_progress(GitCloneProgressEvent {
            operation_id: operation_id.to_string(),
            line: redacted,
        });
    }
    line_buf.clear();
}

/// Maps `git clone` stderr into a structured `GitCloneFailureKind`.
fn classify_clone_failure(stderr: &str) -> GitCloneFailureKind {
    let lower = stderr.to_ascii_lowercase();
    if lower.contains("already exists and is not an empty directory") {
        return GitCloneFailureKind::TargetNotEmpty;
    }
    match classify_git_push_failure(stderr).0 {
        GitPushFailureKind::AuthFailed => GitCloneFailureKind::AuthFailed,
        GitPushFailureKind::PermissionDenied => GitCloneFailureKind::PermissionDenied,
        GitPushFailureKind::HostKeyUnverified => GitCloneFailureKind::HostKeyUnverified,
        GitPushFailureKind::RemoteUnreachable => GitCloneFailureKind::RemoteUnreachable,
        _ => GitCloneFailureKind::Unknown,
    }
}

/// Produces a concise credential-redacted error message from `git clone` stderr.
fn extract_clone_error_message(stderr: &str, kind: GitCloneFailureKind) -> String {
    let redacted = redact_url(stderr, UrlRedactionPolicy::GitRemote);
    for line in redacted.lines().rev() {
        let trimmed = line.trim();
        if trimmed.to_ascii_lowercase().starts_with("fatal:")
            || trimmed.to_ascii_lowercase().starts_with("error:")
        {
            return trimmed.to_string();
        }
    }
    match kind {
        GitCloneFailureKind::AuthFailed => {
            "Authentication failed while cloning the repository.".into()
        }
        GitCloneFailureKind::PermissionDenied => {
            "Permission denied while accessing the remote repository.".into()
        }
        GitCloneFailureKind::HostKeyUnverified => {
            "SSH host key verification failed for the remote server.".into()
        }
        GitCloneFailureKind::RemoteUnreachable => {
            "Could not reach the remote repository. Check the URL and network connection.".into()
        }
        GitCloneFailureKind::TargetNotEmpty => {
            "Destination directory already exists and is not empty.".into()
        }
        _ => "Failed to clone repository.".into(),
    }
}

/// Builds a cancelled `GitCloneRepositoryResult`.
fn cancelled_result(
    operation_id: String,
    output_excerpt: Option<String>,
    output_truncated: bool,
) -> GitCloneRepositoryResult {
    GitCloneRepositoryResult {
        ok: false,
        status: GitCloneStatus::Cancelled,
        operation_id,
        failure_kind: Some(GitCloneFailureKind::Cancelled),
        target_path: None,
        message: Some("Repository clone was cancelled.".into()),
        output_excerpt,
        output_truncated,
    }
}

/// Builds a failed `GitCloneRepositoryResult`.
fn failed_result(
    operation_id: String,
    failure_kind: GitCloneFailureKind,
    target_path: Option<String>,
    message: String,
    output_excerpt: Option<String>,
    output_truncated: bool,
) -> GitCloneRepositoryResult {
    GitCloneRepositoryResult {
        ok: false,
        status: GitCloneStatus::Failed,
        operation_id,
        failure_kind: Some(failure_kind),
        target_path,
        message: Some(message),
        output_excerpt,
        output_truncated,
    }
}
