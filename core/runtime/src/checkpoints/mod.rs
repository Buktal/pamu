//! Workspace checkpoint subsystem facade exposing `CheckpointService`, `CheckpointPolicy`,
//! hidden Git ref capture, scratch capture index caching, `HEAD` reflog attribution filtering,
//! conflict-classified restore previews, transactional worktree-only restore, and cross-layer DTOs.

pub(crate) mod attribution;
pub(crate) mod capture_index;
mod capture_lifecycle;
mod classify;
pub(crate) mod diff_ops;
pub(crate) mod git_capture;
pub(crate) mod git_exec;
pub(crate) mod object_publish;
mod preview;
mod restore;
mod service;
pub mod types;
mod worktree_apply;

#[cfg(test)]
mod tests;

pub use self::service::{CheckpointPolicy, CheckpointService};
pub use self::types::{
    ActiveCheckpointRestoreSummary, CAPTURE_INDEX_IDLE_TTL_MS, CHECKPOINT_AUTHOR_EMAIL,
    CHECKPOINT_AUTHOR_NAME, CHECKPOINT_BASELINE_TIMEOUT_MS, CHECKPOINT_DIFF_MAX_BYTES,
    CHECKPOINT_DIFF_TRUNCATED_MARKER, CHECKPOINT_GIT_OP_TIMEOUT_MS,
    CHECKPOINT_HEAD_REFLOG_SCAN_LIMIT, CHECKPOINT_NESTED_REPO_BUDGET_MS,
    CHECKPOINT_NESTED_REPO_MAX_CANDIDATES, CHECKPOINT_REFS_PREFIX, CheckpointDiffMode,
    CheckpointDiffRequest, CheckpointDiffResult, CheckpointFileChangeKind, CheckpointFileSummary,
    CheckpointRestoreBlockedReason, CheckpointRestoreFileClassification,
    CheckpointRestoreFileReason, CheckpointRestorePreview, CheckpointRestorePreviewFile,
    CheckpointRestoreScope, CheckpointRestoreTxStatus, CheckpointStatus,
    InterruptedCheckpointRestore, MAX_CAPTURE_INDEXES_PER_REPO, MAX_CHECKPOINT_FILES_SUMMARY,
    MAX_CHECKPOINTS_PER_THREAD, PreviewCheckpointRestoreRequest, RestoreCheckpointRequest,
    RestoreCheckpointResult, RollbackInterruptedRestoreResult, TurnCheckpointSummary,
    after_ref_name, before_ref_name, pre_restore_ref_name, thread_ref_prefix,
};
