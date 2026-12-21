//! Binary entrypoint forwarding CLI arguments to the `xtask` library dispatcher.

#![forbid(unsafe_code)]

use std::process::ExitCode;

/// Runs the selected `xtask` subcommand and exits non-zero on any failure.
fn main() -> ExitCode {
    match xtask::run_cli(std::env::args_os()) {
        Ok(()) => ExitCode::SUCCESS,
        Err(message) => {
            eprintln!("{message}");
            ExitCode::FAILURE
        }
    }
}
