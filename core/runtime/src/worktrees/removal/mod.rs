//! Managed worktree removal facade assembling lock-free filesystem/trash cleanup helpers
//! and `ManagedWorktreeService` staged removal/prune orchestration.

pub(super) mod fs_cleanup;
mod ops;

pub(crate) use self::fs_cleanup::{
    WorktreeRemovalSafetyCheck, inspect_linked_worktree_for_removal, remove_entry_no_follow,
};
pub(super) use self::ops::RemovalTarget;
