//! Backend runner for `.pamu/worktree-setup.json` executing multiline setup scripts as the root
//! process of a dedicated `TerminalManager` PTY session backed by a `0600` ephemeral temp script file.
//! Authoritative completion and exit codes come directly from the OS child process rather than
//! terminal line injection or output sentinels.

use std::path::{Path, PathBuf};

use uuid::Uuid;

use crate::{
    RuntimeError,
    error::WorktreeError,
    git::cli::run_git_blocking,
    terminal::{CreateTerminalInput, PtyLaunchCommand, resolve_terminal_shell},
    workspace::{
        extract_managed_worktree_parts, normalize_identity_key, verify_linked_git_worktree,
    },
};

use super::{
    bootstrap::{discover_workspace_scripts_config, discover_worktree_setup_hook_detailed},
    service::ManagedWorktreeService,
    types::{
        MAX_WORKSPACE_SCRIPTS, ResolvedWorkspaceScript, StartWorkspaceScriptRequest,
        StartWorktreeSetupRequest, WorkspaceScriptDefinition, WorkspaceScriptRunMode,
        WorkspaceScriptSource, WorkspaceScriptStartResult, WorkspaceScriptsSnapshot,
        WorktreeSetupStartResult, WorktreeSetupWaitResult,
    },
};

/// Writes `script` to an ephemeral `0600` temp file tailored for `effective_shell`, closes the
/// write handle before spawning (required on Windows), and returns its `PtyLaunchCommand`.
pub(super) fn write_temp_setup_script(
    effective_shell: &str,
    script: &str,
) -> Result<PtyLaunchCommand, RuntimeError> {
    write_temp_script_with_prefix(effective_shell, script, "pamu-worktree-setup-")
}

/// Writes `script` to an ephemeral `0600` temp file using `prefix` and returns its launch command.
fn write_temp_script_with_prefix(
    effective_shell: &str,
    script: &str,
    prefix: &str,
) -> Result<PtyLaunchCommand, RuntimeError> {
    crate::terminal::write_temp_setup_script(effective_shell, script, prefix)
        .map_err(|err| RuntimeError::Worktree(WorktreeError::SetupHookUnavailable(err.to_string())))
}

/// Resolves the canonical execution root for a workspace or a verified managed worktree.
fn resolve_script_execution_root(
    workspace_path: &Path,
    worktree_path: Option<&str>,
    managed_roots: &[PathBuf],
) -> Result<(PathBuf, Option<String>), RuntimeError> {
    let trimmed = worktree_path
        .map(str::trim)
        .filter(|value| !value.is_empty());
    let Some(raw_worktree) = trimmed else {
        let canonical =
            dunce::canonicalize(workspace_path).unwrap_or_else(|_| workspace_path.to_path_buf());
        return Ok((canonical, None));
    };
    let candidate_raw = PathBuf::from(raw_worktree);
    let candidate = dunce::canonicalize(&candidate_raw).unwrap_or(candidate_raw);
    if extract_managed_worktree_parts(&candidate, managed_roots).is_none() {
        return Err(RuntimeError::Worktree(WorktreeError::NotManaged));
    }
    let verified = verify_linked_git_worktree(workspace_path, &candidate)
        .ok_or(RuntimeError::Worktree(WorktreeError::NotManaged))?;
    let toplevel_str = verified.worktree_toplevel.to_string_lossy().into_owned();
    Ok((verified.worktree_toplevel, Some(toplevel_str)))
}

/// Merges repository-defined scripts with local SQLite overrides, preserving repo order and
/// replacing matching script IDs in place with `WorkspaceScriptSource::Local`.
fn merge_resolved_scripts(
    repo_scripts: Vec<WorkspaceScriptDefinition>,
    local_scripts: Vec<WorkspaceScriptDefinition>,
) -> Vec<ResolvedWorkspaceScript> {
    let mut resolved: Vec<ResolvedWorkspaceScript> = repo_scripts
        .into_iter()
        .map(|script| ResolvedWorkspaceScript {
            id: script.id,
            name: script.name,
            command: script.command,
            cwd: script.cwd,
            run_mode: script.run_mode,
            source: WorkspaceScriptSource::Repo,
        })
        .collect();
    for local in local_scripts {
        let entry = ResolvedWorkspaceScript {
            id: local.id,
            name: local.name,
            command: local.command,
            cwd: local.cwd,
            run_mode: local.run_mode,
            source: WorkspaceScriptSource::Local,
        };
        if let Some(existing) = resolved.iter_mut().find(|item| item.id == entry.id) {
            *existing = entry;
        } else if resolved.len() < MAX_WORKSPACE_SCRIPTS {
            resolved.push(entry);
        }
    }
    resolved
}

impl ManagedWorktreeService {
    /// Lists merged repository and local SQLite workspace scripts plus optional `archiveCommand`
    /// for either the main workspace root or a verified managed worktree.
    pub async fn list_workspace_scripts(
        &self,
        workspace_id: Uuid,
        worktree_path: Option<String>,
    ) -> Result<WorkspaceScriptsSnapshot, RuntimeError> {
        let workspace_path = self.inner.runtime.workspace_path(workspace_id).await?;
        let (local_scripts, trusted_repo_scripts) = self
            .inner
            .runtime
            .workspace_script_prefs(workspace_id)
            .await?;
        let managed_roots = self.inner.runtime.managed_worktree_roots();

        let (resolved_worktree, discovered, diagnostic) =
            run_git_blocking("workspace scripts discovery failed", move || {
                let (root, resolved_wt) = resolve_script_execution_root(
                    &workspace_path,
                    worktree_path.as_deref(),
                    &managed_roots,
                )?;
                let (discovered, diagnostic) = discover_workspace_scripts_config(&root);
                Ok((resolved_wt, discovered, diagnostic))
            })
            .await?;

        let scripts = merge_resolved_scripts(discovered.scripts, local_scripts);
        Ok(WorkspaceScriptsSnapshot {
            workspace_id,
            worktree_path: resolved_worktree,
            scripts,
            archive_command: discovered.archive_command,
            diagnostic,
            trusted_repo_scripts,
        })
    }

    /// Starts a named workspace script inside a dedicated PTY session for either the main
    /// workspace or a managed worktree. In `nonconcurrent` mode, stops any active session for
    /// that script in the same execution root before spawning the replacement.
    pub async fn start_workspace_script(
        &self,
        request: StartWorkspaceScriptRequest,
        configured_shell: Option<String>,
    ) -> Result<WorkspaceScriptStartResult, RuntimeError> {
        self.inner.runtime.ensure_not_shutting_down().await?;
        let workspace_path = self
            .inner
            .runtime
            .workspace_path(request.workspace_id)
            .await?;
        let (local_scripts, _) = self
            .inner
            .runtime
            .workspace_script_prefs(request.workspace_id)
            .await?;
        let managed_roots = self.inner.runtime.managed_worktree_roots();
        let effective_shell = resolve_terminal_shell(configured_shell.as_deref()).effective_shell;
        let shell_for_script = effective_shell.clone();
        let script_id = request.script_id.clone();
        let req_worktree = request.worktree_path.clone();

        let (execution_root_key, resolved_wt, script, launch) =
            run_git_blocking("workspace script prepare failed", move || {
                let (root, resolved_wt) = resolve_script_execution_root(
                    &workspace_path,
                    req_worktree.as_deref(),
                    &managed_roots,
                )?;
                let (discovered, _) = discover_workspace_scripts_config(&root);
                let scripts = merge_resolved_scripts(discovered.scripts, local_scripts);
                let script = scripts
                    .into_iter()
                    .find(|item| item.id == script_id)
                    .ok_or_else(|| {
                        RuntimeError::Worktree(WorktreeError::SetupHookUnavailable(format!(
                            "Workspace script '{script_id}' not found"
                        )))
                    })?;
                let launch = write_temp_script_with_prefix(
                    &shell_for_script,
                    &script.command,
                    "pamu-workspace-script-",
                )?;
                Ok((
                    normalize_identity_key(&root.to_string_lossy()),
                    resolved_wt,
                    script,
                    launch,
                ))
            })
            .await?;

        let stopped_terminal_ids = if script.run_mode == WorkspaceScriptRunMode::Nonconcurrent {
            self.inner
                .terminals
                .stop_active_script_sessions(request.workspace_id, &execution_root_key, &script.id)
                .await
        } else {
            Vec::new()
        };

        let terminal = self
            .inner
            .terminals
            .create_script_session_with_id(
                CreateTerminalInput {
                    workspace_id: request.workspace_id,
                    worktree_path: resolved_wt,
                    cwd: script.cwd.clone(),
                    shell: Some(effective_shell),
                    label: Some(script.name.clone()),
                    cols: request.cols,
                    rows: request.rows,
                },
                configured_shell,
                launch,
                Some(script.id.clone()),
            )
            .await?;

        Ok(WorkspaceScriptStartResult {
            terminal,
            script,
            stopped_terminal_ids,
        })
    }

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

    /// Re-discovers optional `archiveCommand` from `.pamu/scripts.json` or `.pamu/worktree-setup.json`
    /// in a verified managed worktree and runs it inside a dedicated labeled PTY session before removal.
    pub async fn start_archive(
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
            run_git_blocking("worktree archive script prepare failed", move || {
                let candidate = dunce::canonicalize(&candidate_raw).unwrap_or(candidate_raw);
                if extract_managed_worktree_parts(&candidate, &managed_roots).is_none() {
                    return Err(RuntimeError::Worktree(WorktreeError::NotManaged));
                }
                let verified = verify_linked_git_worktree(&workspace_path, &candidate)
                    .ok_or(RuntimeError::Worktree(WorktreeError::NotManaged))?;
                let (discovered, diagnostic) =
                    discover_workspace_scripts_config(&verified.worktree_toplevel);
                let Some(command) = discovered.archive_command else {
                    let detail = diagnostic
                        .map(|diag| diag.message)
                        .unwrap_or_else(|| "No archiveCommand found in .pamu config".into());
                    return Err(RuntimeError::Worktree(WorktreeError::SetupHookUnavailable(
                        detail,
                    )));
                };
                let launch = write_temp_script_with_prefix(
                    &shell_for_script,
                    &command,
                    "pamu-worktree-archive-",
                )?;
                Ok((verified.worktree_toplevel, command, launch))
            })
            .await?;

        let label = request
            .label
            .filter(|value| !value.trim().is_empty())
            .unwrap_or_else(|| "Worktree Archive".to_string());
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
