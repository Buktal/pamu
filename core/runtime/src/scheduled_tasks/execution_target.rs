//! Execution-root resolution, optional managed worktree creation with trusted setup-hook
//! execution, `@` reference filtering, and clean ephemeral worktree reclamation for scheduled runs.

use std::path::{Path, PathBuf};

use pamu_provider_api::WorkspaceReference;

use crate::{
    scheduled_tasks::{
        ScheduledTask, ScheduledTaskSkipReason, ScheduledTaskWorktreeConfig,
        gate::run_worktree_setup_command,
        runner::{FinalizedRunOutcome, RunnerContext},
    },
    worktrees::{CreateManagedWorktreeRequest, WorktreeSetupEnvInput, build_worktree_setup_env},
};

/// Resolved execution root and optional ephemeral managed worktree created strictly for this run.
pub(super) struct RunExecutionTarget {
    pub workspace_path: String,
    pub execution_root: PathBuf,
    pub worktree_path: Option<PathBuf>,
    pub worktree_branch: Option<String>,
    pub ephemeral_head_oid: Option<String>,
}

/// Reclaims an ephemeral managed worktree created by this run when clean and unchanged.
/// Delegates to `ManagedWorktreeService::maybe_reclaim_ephemeral_worktree` for single-source reuse.
pub(super) async fn maybe_reclaim_ephemeral_worktree(
    ctx: &RunnerContext,
    workspace_id: uuid::Uuid,
    target: &RunExecutionTarget,
    attached_thread_id: Option<uuid::Uuid>,
) {
    let (Some(wt_path), Some(initial_head)) = (
        target.worktree_path.as_deref(),
        target.ephemeral_head_oid.as_deref(),
    ) else {
        return;
    };
    let detach = attached_thread_id.map(|thread_id| (thread_id, Path::new(&target.workspace_path)));
    let _ = ctx
        .worktrees
        .maybe_reclaim_ephemeral_worktree(workspace_id, wt_path, initial_head, detach)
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
    let worktree_bucket = created.worktree.bucket;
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
        let setup_env = build_worktree_setup_env(WorktreeSetupEnvInput {
            root_path: Path::new(&task.workspace_path),
            worktree_path: target
                .worktree_path
                .as_deref()
                .unwrap_or(&target.execution_root),
            branch: target.worktree_branch.as_deref(),
            bucket: &worktree_bucket,
        });
        let hook_res = run_worktree_setup_command(
            &hook.command,
            &target.execution_root,
            &setup_env,
            ctx.policy.worktree_setup_timeout,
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
                .unwrap_or_else(|| match hook_res.exit_code {
                    Some(code) => format!("Worktree setup hook exited with status {code}"),
                    None => "Worktree setup hook exited with non-zero status".to_string(),
                });
            return Err(FinalizedRunOutcome::failed_with_command_output(
                message,
                hook_res.exit_code,
                hook_res.output,
            ));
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
