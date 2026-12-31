//! Workspace checkpoint subsystem facade exposing `CheckpointService`, `CheckpointPolicy`,
//! lightweight hidden Git ref capture, direct `before -> after` diffs, conflict-classified
//! restore previews, single-call worktree-only restore with `pre-restore` rollback, and DTOs.

mod backoff;
mod capture_lifecycle;
mod classify;
mod cleanup;
pub(crate) mod diff_ops;
mod git_batch;
pub(crate) mod git_capture;
mod preview;
mod restore;
mod scope_aggregate;
mod service;
pub mod types;
mod worktree_apply;

#[cfg(test)]
mod tests;

pub(crate) use self::restore::StagedCurrentRootRestore;
pub use self::service::{CheckpointPolicy, CheckpointService};
pub use self::types::{
    ActiveCheckpointRestoreSummary, CHECKPOINT_AUTHOR_EMAIL, CHECKPOINT_AUTHOR_NAME,
    CHECKPOINT_BASELINE_TIMEOUT_MS, CHECKPOINT_DIFF_MAX_BYTES, CHECKPOINT_DIFF_TRUNCATED_MARKER,
    CHECKPOINT_GIT_OP_TIMEOUT_MS, CHECKPOINT_NESTED_REPO_BUDGET_MS,
    CHECKPOINT_NESTED_REPO_MAX_CANDIDATES, CHECKPOINT_REFS_PREFIX, CheckpointDiffMode,
    CheckpointDiffRequest, CheckpointDiffResult, CheckpointFileChangeKind, CheckpointFileSummary,
    CheckpointRestoreBlockedReason, CheckpointRestoreFileClassification,
    CheckpointRestoreFileReason, CheckpointRestorePreview, CheckpointRestorePreviewFile,
    CheckpointRestoreScope, CheckpointStatus, MAX_CHECKPOINT_FILES_SUMMARY,
    MAX_CHECKPOINTS_PER_THREAD, PreviewCheckpointRestoreRequest, RestoreCheckpointRequest,
    RestoreCheckpointResult, TurnCheckpointSummary, after_ref_name, before_ref_name,
    pre_restore_ref_name, thread_ref_prefix,
};
