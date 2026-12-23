//! Single integration test binary entry point for `antigravity`.

#![expect(
    clippy::too_many_lines,
    reason = "test suites and Tauri IPC builder assemble long declarative fixtures or registrations"
)]

mod antigravity;
mod antigravity_matrix;
