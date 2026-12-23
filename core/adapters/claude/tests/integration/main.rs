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

/// Resolves the built Claude SDK bridge entrypoint under `packages/claude-bridge/dist`.
pub(crate) fn claude_bridge_path() -> PathBuf {
    let raw = Path::new(env!("PAMU_WORKSPACE_ROOT"))
        .join("packages/claude-bridge/dist/claude-bridge.mjs");
    dunce::canonicalize(&raw).unwrap_or_else(|err| {
        panic!(
            "built Claude bridge missing at {} (run `bun run build:claude` first): {err}",
            raw.display()
        )
    })
}
