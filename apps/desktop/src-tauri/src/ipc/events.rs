//! Typed `tauri-specta` v2 backend push event wrappers matching all 19 `pamu://*` host event names.

use pamu_agent_runtime::{
    git::GitChangedEvent,
    host_contracts::{
        AntigravityAuthEventPayload, BrowserPreviewEventPayload, ExitPromptDismissedPayload,
        ExitPromptPayload, HostWakeEvent, MenuAction, NotificationClickedEvent,
        PendingDeepLinkEvent, ProviderAuthChangedEvent, ScheduledTasksChangedEvent,
        ThreadActivityEvent, ThreadsAutoArchivedEvent, WorkspaceLaunchRequestedEvent,
    },
    updater::DesktopUpdateState,
    usage::RuntimeQuotaUpdatedEvent,
    workspace_files::WorkspaceDirectoriesChangedEvent,
    worktrees::WorktreeCreationProgressEvent,
};
use serde::{Deserialize, Serialize};
use tauri_specta::{Event, Events, collect_events};

/// Typed backend push event for `pamu://antigravity-auth-event`.
#[derive(Clone, Debug, Deserialize, Serialize, specta::Type, Event)]
#[tauri_specta(event_name = "pamu://antigravity-auth-event")]
pub struct AntigravityAuthPushEvent(pub AntigravityAuthEventPayload);

/// Typed backend push event for `pamu://browser-preview-event`.
#[derive(Clone, Debug, Deserialize, Serialize, specta::Type, Event)]
#[tauri_specta(event_name = "pamu://browser-preview-event")]
pub struct BrowserPreviewPushEvent(pub BrowserPreviewEventPayload);

/// Typed backend push event for `pamu://deep-link-received`.
#[derive(Clone, Debug, Deserialize, Serialize, specta::Type, Event)]
#[tauri_specta(event_name = "pamu://deep-link-received")]
pub struct DeepLinkReceivedPushEvent(pub PendingDeepLinkEvent);

/// Typed backend push event for `pamu://exit-requested`.
#[derive(Clone, Debug, Deserialize, Serialize, specta::Type, Event)]
#[tauri_specta(event_name = "pamu://exit-requested")]
pub struct ExitPromptEvent(pub ExitPromptPayload);

/// Typed backend push event for `pamu://exit-prompt-dismissed`.
#[derive(Clone, Debug, Deserialize, Serialize, specta::Type, Event)]
#[tauri_specta(event_name = "pamu://exit-prompt-dismissed")]
pub struct ExitPromptDismissedEvent(pub ExitPromptDismissedPayload);

/// Typed backend push event for `pamu://exit-settling`.
#[derive(Clone, Debug, Deserialize, Serialize, specta::Type, Event)]
#[tauri_specta(event_name = "pamu://exit-settling")]
pub struct ExitSettlingEvent(pub ());

/// Typed backend push event for `pamu://git-changed`.
#[derive(Clone, Debug, Deserialize, Serialize, specta::Type, Event)]
#[tauri_specta(event_name = "pamu://git-changed")]
pub struct GitChangedPushEvent(pub GitChangedEvent);

/// Typed backend push event for `pamu://host-wake`.
#[derive(Clone, Debug, Deserialize, Serialize, specta::Type, Event)]
#[tauri_specta(event_name = "pamu://host-wake")]
pub struct HostWakePushEvent(pub HostWakeEvent);

/// Typed backend push event for `pamu://menu-action`.
#[derive(Clone, Debug, Deserialize, Serialize, specta::Type, Event)]
#[tauri_specta(event_name = "pamu://menu-action")]
pub struct MenuActionEvent(pub MenuAction);

/// Typed backend push event for `pamu://notification-clicked`.
#[derive(Clone, Debug, Deserialize, Serialize, specta::Type, Event)]
#[tauri_specta(event_name = "pamu://notification-clicked")]
pub struct NotificationClickedPushEvent(pub NotificationClickedEvent);

/// Typed backend push event for `pamu://provider-auth-changed`.
#[derive(Clone, Debug, Deserialize, Serialize, specta::Type, Event)]
#[tauri_specta(event_name = "pamu://provider-auth-changed")]
pub struct ProviderAuthChangedPushEvent(pub ProviderAuthChangedEvent);

/// Typed backend push event for `pamu://runtime-quota-updated`.
#[derive(Clone, Debug, Deserialize, Serialize, specta::Type, Event)]
#[tauri_specta(event_name = "pamu://runtime-quota-updated")]
pub struct RuntimeQuotaUpdatedPushEvent(pub RuntimeQuotaUpdatedEvent);

/// Typed backend push event for `pamu://runtime-thread-activity`.
#[derive(Clone, Debug, Deserialize, Serialize, specta::Type, Event)]
#[tauri_specta(event_name = "pamu://runtime-thread-activity")]
pub struct RuntimeThreadActivityPushEvent(pub ThreadActivityEvent);

/// Typed backend push event for `pamu://scheduled-tasks-changed`.
#[derive(Clone, Debug, Deserialize, Serialize, specta::Type, Event)]
#[tauri_specta(event_name = "pamu://scheduled-tasks-changed")]
pub struct ScheduledTasksChangedPushEvent(pub ScheduledTasksChangedEvent);

/// Typed backend push event for `pamu://threads-auto-archived`.
#[derive(Clone, Debug, Deserialize, Serialize, specta::Type, Event)]
#[tauri_specta(event_name = "pamu://threads-auto-archived")]
pub struct ThreadsAutoArchivedPushEvent(pub ThreadsAutoArchivedEvent);

/// Typed backend push event for `pamu://updater-state`.
#[derive(Clone, Debug, Deserialize, Serialize, specta::Type, Event)]
#[tauri_specta(event_name = "pamu://updater-state")]
pub struct UpdaterStateEvent(pub DesktopUpdateState);

/// Typed backend push event for `pamu://workspace-dirs-changed`.
#[derive(Clone, Debug, Deserialize, Serialize, specta::Type, Event)]
#[tauri_specta(event_name = "pamu://workspace-dirs-changed")]
pub struct WorkspaceDirsChangedPushEvent(pub WorkspaceDirectoriesChangedEvent);

/// Typed backend push event for `pamu://workspace-launch-requested`.
#[derive(Clone, Debug, Deserialize, Serialize, specta::Type, Event)]
#[tauri_specta(event_name = "pamu://workspace-launch-requested")]
pub struct WorkspaceLaunchRequestedPushEvent(pub WorkspaceLaunchRequestedEvent);

/// Typed backend push event for `pamu://worktree-creation-progress`.
#[derive(Clone, Debug, Deserialize, Serialize, specta::Type, Event)]
#[tauri_specta(event_name = "pamu://worktree-creation-progress")]
pub struct WorktreeCreationProgressPushEvent(pub WorktreeCreationProgressEvent);

/// Collects all 19 authoritative typed backend push events for both production and mock runtimes.
pub(crate) fn collect_ipc_events() -> Events {
    collect_events![
        AntigravityAuthPushEvent,
        BrowserPreviewPushEvent,
        DeepLinkReceivedPushEvent,
        ExitPromptEvent,
        ExitPromptDismissedEvent,
        ExitSettlingEvent,
        GitChangedPushEvent,
        HostWakePushEvent,
        MenuActionEvent,
        NotificationClickedPushEvent,
        ProviderAuthChangedPushEvent,
        RuntimeQuotaUpdatedPushEvent,
        RuntimeThreadActivityPushEvent,
        ScheduledTasksChangedPushEvent,
        ThreadsAutoArchivedPushEvent,
        UpdaterStateEvent,
        WorkspaceDirsChangedPushEvent,
        WorkspaceLaunchRequestedPushEvent,
        WorktreeCreationProgressPushEvent,
    ]
}
