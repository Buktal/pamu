//! Single integration test binary entry point for `claude`.

#![expect(
    clippy::too_many_lines,
    reason = "test suites and Tauri IPC builder assemble long declarative fixtures or registrations"
)]

use std::path::{Path, PathBuf};

mod fork;
mod probe;
mod round_trip;
mod sessions;

/// Resolves the staged Claude SDK bridge entrypoint produced by `mise run build:claude`.
pub(crate) fn claude_bridge_path() -> PathBuf {
    let raw = Path::new(env!("PAMU_WORKSPACE_ROOT"))
        .join("apps/desktop/.stage/providers/claude-bridge.mjs");
    dunce::canonicalize(&raw).unwrap_or_else(|err| {
        panic!(
            "built Claude bridge missing at {} (run `mise run build:claude` first): {err}",
            raw.display()
        )
    })
}
