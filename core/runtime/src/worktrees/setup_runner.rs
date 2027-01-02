//! Backend runner for `.pamu/worktree-setup.json` executing multiline setup scripts as the root
//! process of a dedicated `TerminalManager` PTY session backed by a `0600` ephemeral temp script file.
//! Authoritative completion and exit codes come directly from the OS child process rather than
//! terminal line injection or output sentinels.

use std::path::PathBuf;

use uuid::Uuid;

use crate::{
    RuntimeError,
    error::WorktreeError,
    git::cli::run_git_blocking,
    terminal::{CreateTerminalInput, PtyLaunchCommand, resolve_terminal_shell},
    workspace::{extract_managed_worktree_parts, verify_linked_git_worktree},
};

use super::{
    bootstrap::discover_worktree_setup_hook_detailed,
    service::ManagedWorktreeService,
    types::{StartWorktreeSetupRequest, WorktreeSetupStartResult, WorktreeSetupWaitResult},
};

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
                if extract_managed_worktree_parts(&candidate, &managed_roots).is_none() {
                    return Err(RuntimeError::Worktree(WorktreeError::NotManaged));
                }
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
                let launch = write_temp_setup_script(&shell_for_script, &hook.command)?;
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
