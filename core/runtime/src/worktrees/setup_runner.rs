//! Backend runner for `.pamu/worktree-setup.json` executing multiline setup scripts as the root
//! process of a dedicated `TerminalManager` PTY session backed by a `0600` ephemeral temp script file.
//! Authoritative completion and exit codes come directly from the OS child process rather than
//! terminal line injection or output sentinels.

use std::{
    io::Write,
    path::{Path, PathBuf},
};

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

/// PowerShell `-File` trailer preserving native command `$LASTEXITCODE` and cmdlet failure status.
const POWERSHELL_EXIT_TRAILER: &str = "\nif ($null -ne $LASTEXITCODE -and $LASTEXITCODE -ne 0) { exit $LASTEXITCODE }\nif (-not $?) { exit 1 }\n";

/// Function pointer building shell-specific script launch arguments from a temp script path.
type ScriptArgsBuilder = fn(&str) -> Vec<String>;

/// Writes `script` to an ephemeral `0600` temp file tailored for `effective_shell`, closes the
/// write handle before spawning (required on Windows), and returns its `PtyLaunchCommand`.
pub(super) fn write_temp_setup_script(
    effective_shell: &str,
    script: &str,
) -> Result<PtyLaunchCommand, RuntimeError> {
    let base_name = normalized_shell_basename(effective_shell);
    let (suffix, content, make_args): (&str, String, ScriptArgsBuilder) = match base_name.as_str() {
        "pwsh" | "powershell" => {
            let mut body = String::new();
            if cfg!(windows) {
                body.push('\u{FEFF}');
            }
            body.push_str(script);
            body.push_str(POWERSHELL_EXIT_TRAILER);
            (".ps1", body, powershell_script_args)
        }
        "cmd" => {
            let crlf_body = script.replace("\r\n", "\n").replace('\n', "\r\n");
            let body = format!("@echo off\r\n{crlf_body}\r\n");
            (".cmd", body, cmd_script_args)
        }
        _ => {
            let body = format!("{}\n", script.replace("\r\n", "\n"));
            (".sh", body, posix_script_args)
        }
    };

    let mut temp_file = tempfile::Builder::new()
        .prefix("pamu-worktree-setup-")
        .suffix(suffix)
        .tempfile()
        .map_err(|err| {
            RuntimeError::Worktree(WorktreeError::SetupHookUnavailable(err.to_string()))
        })?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let perms = std::fs::Permissions::from_mode(0o600);
        let _ = std::fs::set_permissions(temp_file.path(), perms);
    }
    temp_file.write_all(content.as_bytes()).map_err(|err| {
        RuntimeError::Worktree(WorktreeError::SetupHookUnavailable(err.to_string()))
    })?;
    temp_file.flush().map_err(|err| {
        RuntimeError::Worktree(WorktreeError::SetupHookUnavailable(err.to_string()))
    })?;

    // Close the OS write handle before launching the shell so Windows never hits sharing violations.
    let temp_path = temp_file.into_temp_path();
    let script_path = temp_path.to_string_lossy().into_owned();
    let args = make_args(&script_path);
    Ok(PtyLaunchCommand {
        program: effective_shell.to_string(),
        args,
        temp_script: Some(temp_path),
    })
}

/// Extracts the lowercase shell executable stem without trailing `.exe`.
fn normalized_shell_basename(effective_shell: &str) -> String {
    let file_name = Path::new(effective_shell)
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or(effective_shell)
        .to_ascii_lowercase();
    file_name
        .strip_suffix(".exe")
        .unwrap_or(&file_name)
        .to_string()
}

/// Builds non-interactive PowerShell `-File` launch arguments.
fn powershell_script_args(script_path: &str) -> Vec<String> {
    if cfg!(windows) {
        vec![
            "-NoProfile".to_string(),
            "-ExecutionPolicy".to_string(),
            "Bypass".to_string(),
            "-File".to_string(),
            script_path.to_string(),
        ]
    } else {
        vec![
            "-NoProfile".to_string(),
            "-File".to_string(),
            script_path.to_string(),
        ]
    }
}

/// Builds `cmd.exe /d /c <script>` launch arguments.
fn cmd_script_args(script_path: &str) -> Vec<String> {
    vec!["/d".to_string(), "/c".to_string(), script_path.to_string()]
}

/// Builds POSIX/shell script invocation arguments (`<shell> <script>`).
fn posix_script_args(script_path: &str) -> Vec<String> {
    vec![script_path.to_string()]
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
                let candidate = dunce::canonicalize(&candidate_raw).unwrap_or(candidate_raw);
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
