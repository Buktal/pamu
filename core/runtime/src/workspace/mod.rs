//! Local workspace canonicalization, read-only Git probing, and registered root resolution
//! shared across the runtime core and sibling filesystem/Git/terminal services.

mod canonical;
pub mod roots;
#[cfg(test)]
mod tests;
pub mod worktree_roots;

#[cfg(test)]
pub(crate) use canonical::WorkspaceProbe;
pub use canonical::normalize_identity_key;
pub(crate) use canonical::{
    CanonicalWorkspace, GitHeadState, canonicalize_local_workspace, find_git_dir,
    identity_key_for_stored_path, inspect_workspace, read_git_head_state,
};
pub(crate) use roots::resolve_validated_execution_root;
pub use roots::{
    ExecutionRoot, ExecutionRootFuture, InMemoryWorkspaceRoots, ResolvedExecutionRoot,
    WorkspaceRootFuture, WorkspaceRootResolver, WorkspaceRoots,
};
pub use worktree_roots::{
    DEFAULT_WORKTREES_DIR_NAME, MAX_MANAGED_WORKTREES_GLOBAL, MAX_MANAGED_WORKTREES_PER_WORKSPACE,
    MAX_PREVIOUS_WORKTREE_DIRS, MAX_WORKTREE_DIRECTORY_CHARS, ManagedWorktreeRootsProvider,
    StaticManagedWorktreeRoots, VerifiedLinkedWorktree, WORKTREE_CREATE_TIMEOUT_SECS,
    default_worktrees_directory, extract_managed_worktree_parts, is_managed_worktree_layout,
    is_valid_worktrees_directory, managed_worktree_roots_union,
    normalize_and_validate_worktrees_directory, verify_linked_git_worktree,
};
