//! Terminal session contracts, capacity upper bounds, policy configuration, and stream event DTOs
//! exported to `@pamu/contracts` via `specta`.

use std::time::Duration;

use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::host_contracts::BuiltinProvider;

/// Maximum simultaneously active (`starting` or `running`) PTY processes across all workspaces.
/// Exited tabs do not count toward this active concurrency cap.
/// Generated into the `constants.ts` contract consumed by the frontend.
pub const MAX_ACTIVE_TERMINALS_GLOBAL: usize = 64;

/// Maximum retained logical lines in one terminal session's in-memory scrollback buffer.
/// Generated into the `constants.ts` contract consumed by the frontend.
pub const TERMINAL_SCROLLBACK_MAX_LINES: usize = 10_000;

/// Maximum retained UTF-8 byte length (4 MiB) in one terminal session's in-memory scrollback buffer.
/// Generated into the `constants.ts` contract consumed by the frontend.
pub const TERMINAL_SCROLLBACK_MAX_BYTES: usize = 4 * 1024 * 1024;

/// Maximum UTF-8 byte length (128 KiB) replayed in an attach or reconnect tail snapshot.
/// Generated into the `constants.ts` contract consumed by the frontend.
pub const TERMINAL_RECONNECT_SNAPSHOT_MAX_BYTES: usize = 128 * 1024;

/// Maximum pending output bytes (256 KiB) queued for one slow subscriber before triggering snapshot resync.
/// Generated into the `constants.ts` contract consumed by the frontend.
pub const TERMINAL_SUBSCRIBER_MAX_PENDING_BYTES: usize = 256 * 1024;

/// High-watermark pending output bytes (128 KiB) at which the PTY reader throttles reads.
pub const TERMINAL_BACKPRESSURE_HIGH_WATER_BYTES: usize = 128 * 1024;

/// Low-watermark pending output bytes (32 KiB) at which PTY reader throttling releases.
pub const TERMINAL_BACKPRESSURE_LOW_WATER_BYTES: usize = 32 * 1024;

/// Bounded wait duration (milliseconds) per PTY reader backpressure pause so shutdown and overflow stay responsive.
pub const TERMINAL_BACKPRESSURE_PAUSE_MAX_MS: u64 = 50;

/// Maximum UTF-8 byte length (64 KiB) accepted by a single `TerminalManager::write` invocation.
/// Generated into the `constants.ts` contract consumed by the frontend.
pub const TERMINAL_MAX_WRITE_BYTES: usize = 64 * 1024;

/// Coalescing window (milliseconds) for micro-batching PTY output frames to avoid ConPTY line floods.
pub const TERMINAL_MICRO_BATCH_WINDOW_MS: u64 = 6;

/// Maximum bytes accumulated inside one micro-batch before flushing immediately to subscribers.
pub const TERMINAL_MICRO_BATCH_MAX_BYTES: usize = 32 * 1024;

/// Graceful shutdown wait (milliseconds) before force-reclaiming a stopping PTY process tree.
pub const TERMINAL_STOP_GRACE_MS: u64 = 2_000;

/// Environment variable overriding desktop settings and platform auto-detection for the default shell.
pub const TERMINAL_SHELL_ENV_VAR: &str = "PAMU_TERMINAL_SHELL";

/// Maximum permitted character length for `terminalShell` in desktop settings.
/// Generated into the `constants.ts` contract consumed by the frontend.
pub const MAX_TERMINAL_SHELL_CHARS: usize = 1_024;

/// Default initial PTY column count when callers omit `cols`.
pub const TERMINAL_DEFAULT_COLS: u16 = 80;

/// Default initial PTY row count when callers omit `rows`.
pub const TERMINAL_DEFAULT_ROWS: u16 = 24;

/// Minimum permitted PTY column width.
/// Generated into the `constants.ts` contract consumed by the frontend.
pub const TERMINAL_MIN_COLS: u16 = 2;

/// Maximum permitted PTY column width.
/// Generated into the `constants.ts` contract consumed by the frontend.
pub const TERMINAL_MAX_COLS: u16 = 1_000;

/// Minimum permitted PTY row height.
/// Generated into the `constants.ts` contract consumed by the frontend.
pub const TERMINAL_MIN_ROWS: u16 = 1;

/// Maximum permitted PTY row height.
/// Generated into the `constants.ts` contract consumed by the frontend.
pub const TERMINAL_MAX_ROWS: u16 = 500;

/// Configurable capacity and timing policy injected into `TerminalManager` and `RuntimeOptions`.
/// Production uses `Default` (the authoritative ADR 0008 bounds); tests may override tightly via this seam.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct TerminalPolicy {
    pub max_global_active: usize,
    pub scrollback_max_lines: usize,
    pub scrollback_max_bytes: usize,
    pub reconnect_snapshot_max_bytes: usize,
    pub subscriber_max_pending_bytes: usize,
    pub backpressure_high_water_bytes: usize,
    pub backpressure_low_water_bytes: usize,
    pub backpressure_pause_max: Duration,
    pub max_write_bytes: usize,
    pub micro_batch_window: Duration,
    pub stop_grace_timeout: Duration,
}

impl Default for TerminalPolicy {
    /// Returns the production terminal policy defined in ADR 0008.
    fn default() -> Self {
        Self {
            max_global_active: MAX_ACTIVE_TERMINALS_GLOBAL,
            scrollback_max_lines: TERMINAL_SCROLLBACK_MAX_LINES,
            scrollback_max_bytes: TERMINAL_SCROLLBACK_MAX_BYTES,
            reconnect_snapshot_max_bytes: TERMINAL_RECONNECT_SNAPSHOT_MAX_BYTES,
            subscriber_max_pending_bytes: TERMINAL_SUBSCRIBER_MAX_PENDING_BYTES,
            backpressure_high_water_bytes: TERMINAL_BACKPRESSURE_HIGH_WATER_BYTES,
            backpressure_low_water_bytes: TERMINAL_BACKPRESSURE_LOW_WATER_BYTES,
            backpressure_pause_max: Duration::from_millis(TERMINAL_BACKPRESSURE_PAUSE_MAX_MS),
            max_write_bytes: TERMINAL_MAX_WRITE_BYTES,
            micro_batch_window: Duration::from_millis(TERMINAL_MICRO_BATCH_WINDOW_MS),
            stop_grace_timeout: Duration::from_millis(TERMINAL_STOP_GRACE_MS),
        }
    }
}

/// Deterministic lifecycle state of a host-managed terminal session.
#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub enum TerminalStatus {
    Starting,
    Running,
    Exited,
    Error,
}

impl TerminalStatus {
    /// Returns whether this status occupies an active PTY process slot toward the global active PTY cap.
    pub fn is_active_pty(self) -> bool {
        matches!(self, Self::Starting | Self::Running)
    }
}

/// Authoritative metadata describing one managed terminal session.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct TerminalSessionInfo {
    pub terminal_id: Uuid,
    pub workspace_id: Uuid,
    #[serde(default)]
    pub worktree_path: Option<String>,
    #[serde(default)]
    pub execution_root_key: String,
    pub cwd: String,
    pub shell: String,
    pub label: String,
    pub status: TerminalStatus,
    pub pid: Option<u32>,
    pub exit_code: Option<i32>,
    pub exit_signal: Option<String>,
    pub cols: u16,
    pub rows: u16,
    pub error: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
}

/// Request payload for spawning a new terminal session inside a validated execution root.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct CreateTerminalInput {
    pub workspace_id: Uuid,
    #[serde(default)]
    pub worktree_path: Option<String>,
    #[serde(default)]
    pub cwd: Option<String>,
    #[serde(default)]
    pub shell: Option<String>,
    #[serde(default)]
    pub label: Option<String>,
    #[serde(default)]
    pub cols: Option<u16>,
    #[serde(default)]
    pub rows: Option<u16>,
}

/// Supported host-resolved setup actions executed inside a workspace-free provider setup PTY.
#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "lowercase")]
pub enum SetupTerminalAction {
    Install,
    Upgrade,
    Login,
}

/// Request payload for spawning a workspace-free setup terminal session in the user home directory.
/// The host resolves the official CLI command from `(provider, action)` and rejects arbitrary commands.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct CreateSetupTerminalInput {
    pub provider: BuiltinProvider,
    pub action: SetupTerminalAction,
    #[serde(default)]
    pub label: Option<String>,
    #[serde(default)]
    pub cols: Option<u16>,
    #[serde(default)]
    pub rows: Option<u16>,
}

/// Sequenced bounded snapshot returned when attaching or resynchronizing a terminal viewport.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct TerminalSnapshot {
    pub session: TerminalSessionInfo,
    pub seq: u64,
    pub scrollback: String,
    pub truncated: bool,
}

/// Tagged live event frame delivered over a terminal attachment stream.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum TerminalStreamEvent {
    Snapshot {
        snapshot: TerminalSnapshot,
    },
    Output {
        terminal_id: Uuid,
        seq: u64,
        data: String,
    },
    StateChanged {
        session: TerminalSessionInfo,
        seq: u64,
    },
    ResyncRequired {
        terminal_id: Uuid,
        seq: u64,
        dropped_bytes: usize,
    },
    Cleared {
        terminal_id: Uuid,
        seq: u64,
    },
    Closed {
        terminal_id: Uuid,
        seq: u64,
    },
}

/// Indicates which tier of the 3-level shell resolution precedence produced the effective terminal shell.
#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub enum TerminalShellSource {
    EnvOverride,
    Settings,
    AutoDetected,
}

/// Diagnostic summary of resolved terminal shell precedence surfaced in Settings -> General.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct TerminalShellInfo {
    pub effective_shell: String,
    pub source: TerminalShellSource,
    pub env_override: Option<String>,
    pub configured_shell: Option<String>,
    pub auto_detected_shell: String,
}
