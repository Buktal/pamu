//! Binary entrypoint forwarding CLI arguments to the `xtask` library dispatcher.

#![forbid(unsafe_code)]

use std::process::ExitCode;

/// Runs the selected `xtask` subcommand and exits non-zero on any failure.
fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    match xtask::run_cli(&args) {
        Ok(()) => ExitCode::SUCCESS,
        Err(message) => {
            eprintln!("xtask error: {message}");
            ExitCode::FAILURE
        }
    }
}
