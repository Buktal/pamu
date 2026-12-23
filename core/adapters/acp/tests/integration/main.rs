//! Single integration test binary entry point for `acp`.

#![expect(
    clippy::too_many_lines,
    reason = "test suites and Tauri IPC builder assemble long declarative fixtures or registrations"
)]

mod compaction;
mod elicitation_and_settings;
mod fork;
mod probe;
mod registry_and_auth;
mod round_trip;
mod sessions;
