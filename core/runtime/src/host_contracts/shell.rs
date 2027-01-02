//! Desktop shell host metadata, native menu actions, external auth change notifications,
//! and renderer fatal failure category contracts shared across Tauri IPC.

use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::{
    host_contracts::CommandFailureCode,
    model::{ReconciledTurn, RuntimeExitSummary},
};

/// Metadata describing an unclean previous host exit detected from a leftover `RunMarker`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct UncleanExitInfo {
    pub previous_run_id: String,
}

/// Outcome category recorded when startup recovers a partially or fully corrupted `settings.json`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "snake_case")]
pub enum SettingsRecoveryKind {
    Quarantined,
    RepairedPartial,
}

/// Non-sensitive notice surfaced once via `shell_startup_recovery` after tolerant settings recovery.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct SettingsRecoveryNotice {
    pub kind: SettingsRecoveryKind,
    pub dropped_keys: Vec<String>,
    pub dropped_entries: Vec<String>,
    pub backup_file: Option<String>,
}

/// Controlled credential-vault or OS keyring failure captured at startup until credentials recover or reset.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct StartupVaultError {
    pub code: CommandFailureCode,
    pub error_id: String,
}

/// Startup recovery summary returned by `shell_startup_recovery`, combining turns reconciled
/// during SQLite open, any unclean previous exit detected from the host `RunMarker`, any
/// tolerant `settings.json` recovery notice, and any active startup credential-vault error.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct StartupRecoveryState {
    pub reconciled_turns: Vec<ReconciledTurn>,
    pub unclean_exit: Option<UncleanExitInfo>,
    #[serde(default)]
    pub settings_recovery: Option<SettingsRecoveryNotice>,
    #[serde(default)]
    pub vault_error: Option<StartupVaultError>,
}

/// Lightweight activity phase of a thread emitted globally without message bodies or secrets.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "snake_case")]
pub enum ThreadActivityStatus {
    Running,
    Completed,
    Failed,
    Interrupted,
    Idle,
}

/// Non-sensitive global thread activity envelope consumed by the sidebar dots and notification coordinator.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct ThreadActivityEvent {
    pub thread_id: Uuid,
    pub workspace_id: Option<Uuid>,
    #[serde(default)]
    pub side_chat_parent_thread_id: Option<Uuid>,
    pub turn_id: Option<Uuid>,
    pub status: ThreadActivityStatus,
    pub has_pending_interaction: bool,
    // Timestamps travel as JSON numbers (`specta` maps `i64` to TypeScript `number`).
    pub completed_at: Option<i64>,
}

/// Target navigation payload emitted when the user activates an OS thread notification.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct NotificationClickedEvent {
    pub thread_id: Uuid,
    pub workspace_id: Option<Uuid>,
}

/// Target canonical local workspace directory requested by a terminal `pamu .` / `pamu <dir>` launch.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceLaunchRequestedEvent {
    pub path: String,
}

/// Installation ownership state of the admin-free user-level `pamu` CLI command on `PATH`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "snake_case")]
pub enum CliPathInstallState {
    NotInstalled,
    InstalledManaged,
    InstalledExternal,
}

/// Status snapshot for user-level `pamu` CLI `PATH` registration, external shadowing conflicts,
/// shell `PATH` reachability, and portable local MCP command readiness.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct CliPathStatus {
    pub state: CliPathInstallState,
    pub entry_path: String,
    pub target_executable: String,
    pub on_path: bool,
    pub conflict_path: Option<String>,
    pub portable_mcp_ready: bool,
    pub shell_path_hint: Option<String>,
}

/// Non-sensitive notification emitted when background auto-archive moves idle threads into the archive.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct ThreadsAutoArchivedEvent {
    pub thread_ids: Vec<Uuid>,
}

/// Request payload opening a validated workspace path or user-global extension file in an external editor.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct OpenInExternalEditorRequest {
    #[serde(default)]
    pub workspace_id: Option<Uuid>,
    #[serde(default)]
    pub relative_path: Option<String>,
    #[serde(default)]
    pub line: Option<u32>,
    #[serde(default)]
    pub column: Option<u32>,
    #[serde(default)]
    pub worktree_path: Option<String>,
    #[serde(default)]
    pub user_extension_path: Option<String>,
}

/// Non-sensitive notification emitted whenever local scheduled tasks or run history change.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct ScheduledTasksChangedEvent {
    pub task_id: Option<Uuid>,
}

/// Lightweight non-sensitive payload emitted on `pamu://host-wake` after an OS sleep/wake clock jump.
/// Drives local relative-time and cached countdown recomputation without network or CLI polling.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct HostWakeEvent {
    pub wall_time_ms: i64,
    pub sleep_delta_ms: i64,
}

/// Operating system family reported by the desktop host in diagnostics and About metadata.
/// Serialized in lowercase to match renderer platform branching.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "lowercase")]
pub enum HostPlatform {
    Windows,
    Macos,
    Linux,
}

impl HostPlatform {
    /// Returns the compile-time operating system family for the current host binary.
    pub const fn current() -> Self {
        if cfg!(target_os = "windows") {
            Self::Windows
        } else if cfg!(target_os = "macos") {
            Self::Macos
        } else {
            Self::Linux
        }
    }

    /// Returns the canonical lowercase wire identifier for this platform.
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Windows => "windows",
            Self::Macos => "macos",
            Self::Linux => "linux",
        }
    }
}

/// Read-only host diagnostics metadata surfaced in Settings and the About dialog.
/// Keeps log directory ownership on the host so the renderer never passes arbitrary paths.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct HostInfo {
    pub version: String,
    pub platform: HostPlatform,
    pub log_dir: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub windows_build_number: Option<u32>,
    pub tray_available: bool,
}

/// Event payload emitted on `pamu://exit-requested` pairing a monotonic prompt ID
/// with the live runtime exit-blocker summary.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct ExitPromptPayload {
    pub prompt_id: u64,
    pub summary: RuntimeExitSummary,
}

/// Event payload emitted on `pamu://exit-prompt-dismissed` dismissing a stale or superseded
/// WebView exit confirmation prompt.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct ExitPromptDismissedPayload {
    pub prompt_id: u64,
}

/// Native macOS menu bar actions emitted to the main window on `pamu://menu-action`.
/// Serialized in kebab-case to match native menu item identifiers.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "kebab-case")]
pub enum MenuAction {
    OpenSettings,
    OpenAbout,
    ToggleSidebar,
}

impl MenuAction {
    /// Returns the canonical kebab-case identifier shared by native menu items and IPC events.
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::OpenSettings => "open-settings",
            Self::OpenAbout => "open-about",
            Self::ToggleSidebar => "toggle-sidebar",
        }
    }
}

/// Event payload emitted on `pamu://provider-auth-changed` when external credential files change.
/// Prompts the renderer to re-probe provider status without passing secret material over IPC.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct ProviderAuthChangedEvent {
    pub instance_id: String,
    pub provider_kind: String,
}

/// Controlled failure categories accepted from the React root and browser error handlers.
/// Only categories cross IPC so exception messages and stacks stay out of local diagnostics.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "snake_case")]
pub enum UiFailure {
    Render,
    Recoverable,
    Script,
    UnhandledRejection,
}
