//! Controlled remote Git delivery (`push`, `fetch`, `pull`) facade and shared subprocess runner.

mod push;
pub(super) mod runner;
mod sync;

pub use self::push::classify_git_push_failure;
pub(crate) use self::push::run_push_for_resolved_root;
pub(crate) use self::sync::{run_fetch_for_resolved_root, run_pull_for_resolved_root};
