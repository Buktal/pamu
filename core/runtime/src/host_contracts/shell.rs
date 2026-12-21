//! Desktop shell host metadata, native menu actions, external auth change notifications,
//! and renderer fatal failure category contracts shared across Tauri IPC.

use serde::{Deserialize, Serialize};
use ts_rs::TS;
use uuid::Uuid;

use super::HOST_CONTRACTS_FILE;

/// Lightweight activity phase of a thread emitted globally without message bodies or secrets.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export_to = HOST_CONTRACTS_FILE)]
pub enum ThreadActivityStatus {
    Running,
    Completed,
    Failed,
    Interrupted,
    Idle,
}

/// Non-sensitive global thread activity envelope consumed by the sidebar dots and notification coordinator.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = HOST_CONTRACTS_FILE)]
pub struct ThreadActivityEvent {
    pub thread_id: Uuid,
    pub workspace_id: Option<Uuid>,
    pub turn_id: Option<Uuid>,
    pub status: ThreadActivityStatus,
    pub has_pending_interaction: bool,
    // Timestamps travel as JSON numbers; override ts-rs's default bigint mapping for i64.
    #[ts(type = "number | null")]
    pub completed_at: Option<i64>,
}

/// Target navigation payload emitted when the user activates an OS thread notification.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = HOST_CONTRACTS_FILE)]
pub struct NotificationClickedEvent {
    pub thread_id: Uuid,
    pub workspace_id: Option<Uuid>,
}

/// Operating system family reported by the desktop host in diagnostics and About metadata.
/// Serialized in lowercase to match renderer platform branching.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "lowercase")]
#[ts(export_to = HOST_CONTRACTS_FILE)]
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
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = HOST_CONTRACTS_FILE)]
pub struct HostInfo {
    pub version: String,
    pub platform: HostPlatform,
    pub log_dir: Option<String>,
}

/// Native macOS menu bar actions emitted to the main window on `pamu://menu-action`.
/// Serialized in kebab-case to match native menu item identifiers.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS, specta::Type)]
#[serde(rename_all = "kebab-case")]
#[ts(export_to = HOST_CONTRACTS_FILE)]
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
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = HOST_CONTRACTS_FILE)]
pub struct ProviderAuthChangedEvent {
    pub instance_id: String,
    pub driver: String,
}

/// Controlled failure categories accepted from the React root and browser error handlers.
/// Only categories cross IPC so exception messages and stacks stay out of local diagnostics.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export_to = HOST_CONTRACTS_FILE)]
pub enum UiFailure {
    Render,
    Recoverable,
    Script,
    UnhandledRejection,
}
