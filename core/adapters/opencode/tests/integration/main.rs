//! Single integration test binary entry point for `opencode`.

#![expect(
    clippy::too_many_lines,
    reason = "test suites and Tauri IPC builder assemble long declarative fixtures or registrations"
)]

mod connection;
mod fork;
mod opencode_v2;
mod sessions;
