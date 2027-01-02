//! Backend runner for `.pamu/worktree-setup.json` executing multiline setup scripts as the root
//! process of a dedicated `TerminalManager` PTY session backed by a `0600` ephemeral temp script file,
//! plus the single shared helper assembling `PAMU_*` context environment variables for both
//! interactive Setup PTY sessions and scheduled-task headless setup execution.

use std::path::{Path, PathBuf};

use uuid::Uuid;

use crate::{
    RuntimeError,
    error::WorktreeError,
    git::cli::run_git_blocking,
    terminal::{CreateTerminalInput, PtyLaunchCommand, resolve_terminal_shell},
    workspace::{
        GitHeadState, extract_managed_worktree_parts, read_git_head_state,
        verify_linked_git_worktree,
    },
};

use super::{
    bootstrap::discover_worktree_setup_hook_detailed,
    service::ManagedWorktreeService,
    types::{StartWorktreeSetupRequest, WorktreeSetupStartResult, WorktreeSetupWaitResult},
};

/// Environment variable exposing the owning workspace root path to worktree setup scripts.
pub const PAMU_ROOT_PATH_ENV: &str = "PAMU_ROOT_PATH";
/// Environment variable exposing the managed worktree root path to worktree setup scripts.
pub const PAMU_WORKTREE_PATH_ENV: &str = "PAMU_WORKTREE_PATH";
/// Environment variable exposing the managed worktree branch name (empty if detached HEAD).
pub const PAMU_BRANCH_ENV: &str = "PAMU_BRANCH";
/// Environment variable exposing the managed worktree `<8-hex>` bucket directory identifier.
pub const PAMU_WORKTREE_BUCKET_ENV: &str = "PAMU_WORKTREE_BUCKET";

/// Inputs describing one managed worktree setup context for `build_worktree_setup_env`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct WorktreeSetupEnvInput<'a> {
    pub root_path: &'a Path,
    pub worktree_path: &'a Path,
    pub branch: Option<&'a str>,
    pub bucket: &'a str,
}

/// Assembles the four standard `PAMU_*` context environment variables injected into both
/// interactive Setup PTY sessions and scheduled-task headless worktree setup runs.
pub fn build_worktree_setup_env(input: WorktreeSetupEnvInput<'_>) -> Vec<(String, String)> {
    let root_path =
        dunce::canonicalize(input.root_path).unwrap_or_else(|_| input.root_path.to_path_buf());
    let worktree_path = dunce::canonicalize(input.worktree_path)
        .unwrap_or_else(|_| input.worktree_path.to_path_buf());
    vec![
        (
            PAMU_ROOT_PATH_ENV.to_string(),
            root_path.to_string_lossy().into_owned(),
        ),
        (
            PAMU_WORKTREE_PATH_ENV.to_string(),
            worktree_path.to_string_lossy().into_owned(),
        ),
        (
            PAMU_BRANCH_ENV.to_string(),
            input.branch.unwrap_or_default().to_string(),
        ),
        (
            PAMU_WORKTREE_BUCKET_ENV.to_string(),
            input.bucket.to_string(),
        ),
    ]
}

/// Writes `script` to an ephemeral `0600` temp file tailored for `effective_shell`, closes the
/// write handle before spawning (required on Windows), and returns its `PtyLaunchCommand`.
pub(super) fn write_temp_setup_script(
    effective_shell: &str,
    script: &str,
) -> Result<PtyLaunchCommand, RuntimeError> {
    crate::terminal::write_temp_setup_script(effective_shell, script, "pamu-worktree-setup-")
        .map_err(|err| RuntimeError::Worktree(WorktreeError::SetupHookUnavailable(err.to_string())))
}

impl ManagedWorktreeService {
    /// Re-discovers `.pamu/worktree-setup.json` from the verified managed worktree root, writes it
    /// to an ephemeral `0600` temp script, and spawns a dedicated Setup PTY session executing it directly.
    pub async fn start_setup(
        &self,
        request: StartWorktreeSetupRequest,
        configured_shell: Option<String>,
    ) -> Result<WorktreeSetupStartResult, RuntimeError> {
        self.inner.runtime.ensure_not_shutting_down().await?;
        let workspace_path = self
            .inner
            .runtime
            .workspace_path(request.workspace_id)
            .await?;
        let managed_roots = self.inner.runtime.managed_worktree_roots();
        let candidate_raw = PathBuf::from(request.worktree_path.trim());
        let effective_shell = resolve_terminal_shell(configured_shell.as_deref()).effective_shell;

        let shell_for_script = effective_shell.clone();
        let (worktree_toplevel, command, launch) =
            run_git_blocking("worktree setup script prepare failed", move || {
                let candidate = pamu_platform::paths::canonicalize_normalized(&candidate_raw)
                    .unwrap_or(candidate_raw);
                let Some((bucket, _)) = extract_managed_worktree_parts(&candidate, &managed_roots)
                else {
                    return Err(RuntimeError::Worktree(WorktreeError::NotManaged));
                };
                let verified = verify_linked_git_worktree(&workspace_path, &candidate)
                    .ok_or(RuntimeError::Worktree(WorktreeError::NotManaged))?;
                let (hook, diagnostic) =
                    discover_worktree_setup_hook_detailed(&verified.worktree_toplevel);
                let Some(hook) = hook else {
                    let detail = diagnostic.map(|diag| diag.message).unwrap_or_else(|| {
                        "No .pamu/worktree-setup.json setup command found".into()
                    });
                    return Err(RuntimeError::Worktree(WorktreeError::SetupHookUnavailable(
                        detail,
                    )));
                };
                let branch = match read_git_head_state(&verified.git_dir) {
                    GitHeadState::Branch(name) => Some(name),
                    _ => None,
                };
                let mut launch = write_temp_setup_script(&shell_for_script, &hook.command)?;
                launch.extra_env = build_worktree_setup_env(WorktreeSetupEnvInput {
                    root_path: &workspace_path,
                    worktree_path: &verified.worktree_toplevel,
                    branch: branch.as_deref(),
                    bucket: &bucket,
                });
                Ok((verified.worktree_toplevel, hook.command, launch))
            })
            .await?;

        let label = request
            .label
            .filter(|value| !value.trim().is_empty())
            .unwrap_or_else(|| "Worktree Setup".to_string());
        let terminal = self
            .inner
            .terminals
            .create_script_session(
                CreateTerminalInput {
                    workspace_id: request.workspace_id,
                    worktree_path: Some(worktree_toplevel.to_string_lossy().into_owned()),
                    cwd: None,
                    shell: Some(effective_shell),
                    label: Some(label),
                    cols: request.cols,
                    rows: request.rows,
                },
                configured_shell,
                launch,
            )
            .await?;

        Ok(WorktreeSetupStartResult { terminal, command })
    }

    /// Awaits settlement of a Setup PTY session and returns its authoritative OS exit code and cancel flag.
    pub async fn wait_setup(
        &self,
        terminal_id: Uuid,
    ) -> Result<WorktreeSetupWaitResult, RuntimeError> {
        let (info, cancelled) = self.inner.terminals.wait_settled(terminal_id).await?;
        Ok(WorktreeSetupWaitResult {
            terminal_id: info.terminal_id,
            status: info.status,
            exit_code: info.exit_code,
            exit_signal: info.exit_signal,
            cancelled,
        })
    }
}
