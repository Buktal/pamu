//! Thread-facing worktree orchestration facade assembling thread creation/fork/deletion
//! coordination and missing-worktree rebuild recovery.

mod create_and_delete;
mod rebuild;
