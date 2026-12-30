//! Execution-root resolution, optional managed worktree creation with trusted setup-hook
//! execution, `@` reference filtering, and clean ephemeral worktree reclamation for scheduled runs.

use std::{
    path::{Path, PathBuf},
    sync::Arc,
};

use pamu_provider_api::WorkspaceReference;

use crate::{
    git::cli::GitCli,
    scheduled_tasks::{
        ScheduledTask, ScheduledTaskSkipReason, ScheduledTaskWorktreeConfig,
        gate::run_gate_command,
        runner::{FinalizedRunOutcome, RunnerContext},
    },
    worktrees::{CreateManagedWorktreeRequest, RemoveManagedWorktreeRequest},
};

/// Resolved execution root and optional ephemeral managed worktree created strictly for this run.
pub(super) struct RunExecutionTarget {
    pub workspace_path: String,
    pub execution_root: PathBuf,
    pub worktree_path: Option<PathBuf>,
    pub worktree_branch: Option<String>,
    pub ephemeral_head_oid: Option<String>,
}

/// Checks whether a newly created scheduled-run worktree remains clean at its starting commit.
fn is_ephemeral_worktree_untouched(cli: &GitCli, wt_path: &Path, initial_head: &str) -> bool {
    let Ok(status_out) = cli.run(
        wt_path,
        &[
            "-c",
            "status.showUntrackedFiles=normal",
            "status",
            "--porcelain",
        ],
        &[],
        64 * 1024,
        None,
    ) else {
        return false;
    };
    if !status_out.succeeded() || !status_out.stdout.is_empty() {
        return false;
    }
    let Ok(head_out) = cli.run(wt_path, &["rev-parse", "HEAD"], &[], 1024, None) else {
        return false;
    };
    if !head_out.succeeded() {
        return false;
    }
    head_out.stdout_lossy().trim() == initial_head.trim()
}

/// Reclaims an ephemeral managed worktree created by this run when clean and unchanged.
/// When a bound thread was temporarily attached to it, detaches that thread back to the workspace root first.
pub(super) async fn maybe_reclaim_ephemeral_worktree(
    ctx: &RunnerContext,
    workspace_id: uuid::Uuid,
    target: &RunExecutionTarget,
    attached_thread_id: Option<uuid::Uuid>,
) {
    let (Some(wt_path), Some(initial_head)) = (
        target.worktree_path.clone(),
        target.ephemeral_head_oid.clone(),
    ) else {
        return;
    };
    let cli = Arc::clone(&ctx.git_cli);
    let check_path = wt_path.clone();
    let untouched = tokio::task::spawn_blocking(move || {
        is_ephemeral_worktree_untouched(&cli, &check_path, &initial_head)
    })
    .await
    .unwrap_or(false);
    if !untouched {
        return;
    }
    if let Some(thread_id) = attached_thread_id {
        let _ = ctx
            .runtime
            .detach_idle_scheduled_thread_worktree(thread_id, Path::new(&target.workspace_path))
            .await;
    }
    let _ = ctx
        .worktrees
        .remove(RemoveManagedWorktreeRequest {
            workspace_id,
            worktree_path: wt_path.to_string_lossy().into_owned(),
            force: false,
            delete_merged_branch: true,
        })
        .await;
}

/// Resolves the target execution root and optionally provisions an ephemeral managed worktree.
pub(super) async fn resolve_run_execution_target(
    ctx: &RunnerContext,
    task: &ScheduledTask,
    cancel: &tokio_util::sync::CancellationToken,
) -> Result<RunExecutionTarget, FinalizedRunOutcome> {
    let ws_path = PathBuf::from(&task.workspace_path);
    let ws_exists = tokio::task::spawn_blocking({
        let p = ws_path.clone();
        move || p.is_dir()
    })
    .await
    .unwrap_or(false);
    if !ws_exists {
        return Err(FinalizedRunOutcome::skipped(
            ScheduledTaskSkipReason::WorkspaceUnavailable,
            None,
            None,
            Some("Workspace directory is unavailable".to_string()),
        ));
    }

    match &task.worktree_config {
        ScheduledTaskWorktreeConfig::WorkspaceRoot => Ok(RunExecutionTarget {
            workspace_path: task.workspace_path.clone(),
            execution_root: ws_path,
            worktree_path: None,
            worktree_branch: None,
            ephemeral_head_oid: None,
        }),
        ScheduledTaskWorktreeConfig::ExistingWorktree { worktree_path } => {
            let wt = PathBuf::from(worktree_path);
            let exists = tokio::task::spawn_blocking({
                let p = wt.clone();
                move || p.is_dir()
            })
            .await
            .unwrap_or(false);
            if !exists {
                return Err(FinalizedRunOutcome::skipped(
                    ScheduledTaskSkipReason::WorkspaceUnavailable,
                    None,
                    None,
                    Some("Configured worktree directory is unavailable".to_string()),
                ));
            }
            Ok(RunExecutionTarget {
                workspace_path: task.workspace_path.clone(),
                execution_root: wt.clone(),
                worktree_path: Some(wt),
                worktree_branch: None,
                ephemeral_head_oid: None,
            })
        }
        ScheduledTaskWorktreeConfig::NewWorktree {
            start_ref,
            branch_name,
        } => {
            provision_ephemeral_worktree(ctx, task, start_ref.clone(), branch_name.clone(), cancel)
                .await
        }
    }
}

/// Provisions an ephemeral managed worktree and runs any setup hook when auto-run is enabled.
async fn provision_ephemeral_worktree(
    ctx: &RunnerContext,
    task: &ScheduledTask,
    start_ref: Option<String>,
    branch_name: Option<String>,
    cancel: &tokio_util::sync::CancellationToken,
) -> Result<RunExecutionTarget, FinalizedRunOutcome> {
    let created = ctx
        .worktrees
        .create_cancellable(
            CreateManagedWorktreeRequest {
                operation_id: None,
                workspace_id: task.workspace_id,
                start_ref,
                branch_name,
            },
            Some(cancel),
        )
        .await
        .map_err(|err| FinalizedRunOutcome::failed(err.summary().to_string(), None, None))?;
    let wt_path = PathBuf::from(&created.worktree.path);
    let exec_path = PathBuf::from(&created.worktree.execution_path);
    let target = RunExecutionTarget {
        workspace_path: task.workspace_path.clone(),
        execution_root: exec_path,
        worktree_path: Some(wt_path),
        worktree_branch: created.worktree.branch,
        ephemeral_head_oid: created.worktree.head_oid,
    };
    if let Some(hook) = created.bootstrap.setup_hook.as_ref()
        && hook.auto_run_enabled
    {
        let hook_res = run_gate_command(
            &hook.command,
            &target.execution_root,
            ctx.policy.gate_timeout,
            ctx.policy.gate_output_max_bytes,
            cancel,
        )
        .await;
        if hook_res.interrupted {
            if !cancel.is_cancelled() {
                maybe_reclaim_ephemeral_worktree(ctx, task.workspace_id, &target, None).await;
            }
            return Err(FinalizedRunOutcome::interrupted(
                crate::INTERRUPTED_BY_EXIT_REASON.to_string(),
                None,
                None,
            ));
        }
        if hook_res.failure_message.is_some() || !hook_res.passed {
            if !cancel.is_cancelled() {
                maybe_reclaim_ephemeral_worktree(ctx, task.workspace_id, &target, None).await;
            }
            let message = hook_res
                .failure_message
                .unwrap_or_else(|| "Worktree setup hook exited with non-zero status".to_string());
            return Err(FinalizedRunOutcome::failed(message, None, None));
        }
    }
    Ok(target)
}

/// Filters stored `@` workspace references to those currently valid in the resolved execution root.
pub(super) async fn filter_valid_references(
    ctx: &RunnerContext,
    task: &ScheduledTask,
    target: &RunExecutionTarget,
) -> Vec<WorkspaceReference> {
    if task.references.is_empty() {
        return Vec::new();
    }
    let Ok(validations) = ctx
        .workspace_files
        .validate_references_in_root(
            crate::workspace::ExecutionRoot {
                workspace_id: task.workspace_id,
                worktree_path: target
                    .worktree_path
                    .as_ref()
                    .map(|p| p.to_string_lossy().into_owned()),
            },
            task.references.clone(),
        )
        .await
    else {
        return Vec::new();
    };
    task.references
        .iter()
        .zip(validations)
        .filter_map(|(reference, check)| check.valid.then(|| reference.clone()))
        .collect()
}
