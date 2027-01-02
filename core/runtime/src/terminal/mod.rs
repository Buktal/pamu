//! Host-independent integrated terminal engine backed by `portable-pty`, bounded 10,000-line /
//! 4 MiB in-memory scrollback, 256 KiB per-subscriber backpressure resync, OS-verified process-tree
//! reclamation, and 3-tier default shell resolution.

mod backpressure;
mod live_pty;
mod manager;
mod model;
mod pty_session;
mod registry;
mod scrollback;
mod setup;
mod shell;

#[cfg(test)]
mod tests;
pub use backpressure::TerminalSubscription;
pub(crate) use live_pty::PtyLaunchCommand;
pub use manager::TerminalManager;
pub use model::{
    CreateSetupTerminalInput, CreateTerminalInput, MAX_ACTIVE_TERMINALS_GLOBAL,
    MAX_TERMINAL_SHELL_CHARS, SetupTerminalAction, TERMINAL_BACKPRESSURE_HIGH_WATER_BYTES,
    TERMINAL_BACKPRESSURE_LOW_WATER_BYTES, TERMINAL_BACKPRESSURE_PAUSE_MAX_MS,
    TERMINAL_DEFAULT_COLS, TERMINAL_DEFAULT_ROWS, TERMINAL_MAX_COLS, TERMINAL_MAX_ROWS,
    TERMINAL_MAX_WRITE_BYTES, TERMINAL_MICRO_BATCH_WINDOW_MS, TERMINAL_MIN_COLS, TERMINAL_MIN_ROWS,
    TERMINAL_RECONNECT_SNAPSHOT_MAX_BYTES, TERMINAL_SCROLLBACK_MAX_BYTES,
    TERMINAL_SCROLLBACK_MAX_LINES, TERMINAL_SHELL_ENV_VAR, TERMINAL_STOP_GRACE_MS,
    TERMINAL_SUBSCRIBER_MAX_PENDING_BYTES, TerminalPolicy, TerminalSessionInfo, TerminalShellInfo,
    TerminalShellSource, TerminalSnapshot, TerminalStatus, TerminalStreamEvent,
};
pub use scrollback::ScrollbackBuffer;
pub(crate) use setup::write_temp_setup_script;
pub use setup::{
    SETUP_TERMINAL_EXECUTION_ROOT_KEY, SetupCommandSpec, SetupShellKind, validate_setup_command,
};
pub use shell::{
    is_valid_terminal_shell, normalize_terminal_shell_input, resolve_terminal_shell,
    resolve_terminal_shell_with, strip_outer_quotes,
};
