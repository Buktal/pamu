//! Controlled remote Git delivery (`push`, `fetch`, `pull`, `clone`) facade and shared subprocess runner.

mod clone;
mod push;
pub(super) mod runner;
mod sync;

use uuid::Uuid;

#[cfg(test)]
pub(crate) use self::clone::run_clone_repository;
pub use self::push::classify_git_push_failure;
pub(crate) use self::push::run_push_for_resolved_root;
pub(crate) use self::sync::{run_fetch_for_resolved_root, run_pull_for_resolved_root};

/// Returns the caller-supplied `operation_id` when non-blank, otherwise mints a fresh UUID v4.
pub(crate) fn resolve_operation_id(raw: Option<&str>) -> String {
    raw.map(str::trim)
        .filter(|id| !id.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| Uuid::new_v4().to_string())
}
