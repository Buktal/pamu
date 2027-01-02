//! Local workspace canonicalization, read-only Git probing, and registered root resolution
//! shared across the runtime core and sibling filesystem/Git/terminal services.

mod canonical;
pub mod roots;
#[cfg(test)]
mod tests;
pub mod worktree_roots;

pub(crate) use canonical::{
    CanonicalWorkspace, GitHeadState, canonicalize_local_workspace, find_git_dir,
    find_git_toplevel_and_dir, identity_key_for_stored_path, inspect_workspace,
    normalize_stored_path_identity_key, read_git_head_state,
};
pub use canonical::{normalize_identity_key, resolve_canonical_repo_root_key};
pub(crate) use roots::resolve_validated_execution_root;
pub use roots::{
    ExecutionRoot, ExecutionRootFuture, ResolvedExecutionRoot, WorkspaceRootFuture,
    WorkspaceRootResolver, WorkspaceRoots,
};
pub(crate) use worktree_roots::verify_linked_git_worktree_for_cleanup;
pub use worktree_roots::{
    MAX_PREVIOUS_WORKTREE_DIRS, ManagedWorktreeRootsProvider, StaticManagedWorktreeRoots,
    VerifiedLinkedWorktree, WORKTREE_CREATE_TIMEOUT_SECS, default_worktrees_directory,
    extract_managed_worktree_parts, is_managed_worktree_layout, is_valid_worktrees_directory,
    managed_worktree_roots_union, normalize_and_validate_worktrees_directory,
    verify_linked_git_worktree,
};
