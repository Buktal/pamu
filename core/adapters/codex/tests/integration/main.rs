//! Single integration test binary entry point for `codex`.

#![expect(
    clippy::too_many_lines,
    reason = "test suites and Tauri IPC builder assemble long declarative fixtures or registrations"
)]

mod fork;
mod probe;
mod round_trip;
mod sessions;
