/**
 * Desktop shell command entry bound directly to the typed Tauri IPC bridge.
 * Pure desktop settings helpers live in `desktopSettingsModel.ts` and are re-exported here
 * alongside client-side external URL protocol validation.
 */
import {
  type DatabaseRestoreResult,
  type DataExportResult,
  type DesktopSettings,
  type DesktopUpdateInstallOutcome,
  type DesktopUpdateState,
  type DiagnosticBundleExportResult,
  EXIT_PROMPT_EVENT,
  EXIT_SETTLING_EVENT,
  type HostInfo,
  type ManagedWorktreeRootsInfo,
  MENU_ACTION_EVENT,
  NOTIFICATION_CLICKED_EVENT,
  type NotificationClickedEvent,
  PROVIDER_AUTH_CHANGED_EVENT,
  type ProviderInstanceConfig,
  type ReconciledTurn,
  RUNTIME_THREAD_ACTIVITY_EVENT,
  type RuntimeExitSummary,
  type TerminalShellInfo,
  type ThreadActivityEvent,
  UPDATER_STATE_EVENT,
} from "@pamu/contracts";
import { classifyExternalUrl } from "@/lib/externalUrl";
import {
  getCurrentWindow,
  invokeCommand,
  isDesktopHost,
  listenEvent,
} from "./bridge";
import {
  bindCommand,
  type UnfocusedAttentionNotification,
  type WindowDragDropEvent,
} from "./transport";

export {
  applySettingsPatch,
  createDefaultBuiltinInstances,
  DEFAULT_DESKTOP_SETTINGS,
  getInstanceExecutablePath,
  normalizePathInput,
} from "./desktopSettingsModel";
export type { UnfocusedAttentionNotification, WindowDragDropEvent };
export { isDesktopHost };

// Settings & provider instances
export const getDesktopSettings = bindCommand("getDesktopSettings", () =>
  invokeCommand<DesktopSettings>("shell_get_settings"),
);

export const updateDesktopSettings = bindCommand(
  "updateDesktopSettings",
  (patch) => invokeCommand<DesktopSettings>("shell_update_settings", { patch }),
);

export const getTerminalShellInfo = bindCommand("getTerminalShellInfo", () =>
  invokeCommand<TerminalShellInfo>("shell_get_terminal_shell_info"),
);

export const pickTerminalShell = bindCommand("pickTerminalShell", () =>
  invokeCommand<string | null>("shell_pick_terminal_shell"),
);

export const getWorktreesDirectoryInfo = bindCommand(
  "getWorktreesDirectoryInfo",
  () =>
    invokeCommand<ManagedWorktreeRootsInfo>(
      "shell_get_worktrees_directory_info",
    ),
);

export const pickWorktreesDirectory = bindCommand(
  "pickWorktreesDirectory",
  () => invokeCommand<string | null>("shell_pick_worktrees_directory"),
);

export const listProviderInstances = bindCommand("listProviderInstances", () =>
  invokeCommand<ProviderInstanceConfig[]>("shell_list_provider_instances"),
);

export const createProviderInstance = bindCommand(
  "createProviderInstance",
  (input) =>
    invokeCommand<ProviderInstanceConfig>("shell_create_provider_instance", {
      input,
    }),
);

export const updateProviderInstance = bindCommand(
  "updateProviderInstance",
  (input) =>
    invokeCommand<ProviderInstanceConfig>("shell_update_provider_instance", {
      input,
    }),
);

export const deleteProviderInstance = bindCommand(
  "deleteProviderInstance",
  async (instanceId) => {
    await invokeCommand("shell_delete_provider_instance", { instanceId });
  },
);

export const setDefaultProviderInstance = bindCommand(
  "setDefaultProviderInstance",
  (instanceId) =>
    invokeCommand<DesktopSettings>("shell_set_default_provider_instance", {
      instanceId,
    }),
);

export const subscribeProviderAuthChanged = bindCommand(
  "subscribeProviderAuthChanged",
  (onEvent) => listenEvent(PROVIDER_AUTH_CHANGED_EVENT, onEvent),
);

// Native dialogs
export const pickProviderExecutable = bindCommand(
  "pickProviderExecutable",
  () => invokeCommand<string | null>("shell_pick_provider_executable"),
);

export const pickWorkspaceDirectory = bindCommand(
  "pickWorkspaceDirectory",
  () => invokeCommand<string | null>("shell_pick_workspace_directory"),
);

export const pickAttachments = bindCommand("pickAttachments", () =>
  invokeCommand<string[]>("shell_pick_attachments"),
);

// Host system & diagnostics
export const openProviderDocs = bindCommand(
  "openProviderDocs",
  async (providerId) => {
    await invokeCommand("shell_open_provider_docs", { providerId });
  },
);

const invokeOpenExternalUrl = bindCommand("openExternalUrl", async (url) => {
  await invokeCommand("shell_open_external_url", { url });
});

// Opens a validated http:, https:, or mailto: external URL via the desktop host opener.
export function openExternalUrl(url: string): Promise<void> {
  const classified = classifyExternalUrl(url);
  if (classified.kind !== "allowed") {
    return Promise.reject(new Error("Unsupported external URL protocol"));
  }
  return invokeOpenExternalUrl(classified.url);
}

export const openWorkspacePath = bindCommand(
  "openWorkspacePath",
  async (params) => {
    await invokeCommand("shell_open_workspace_path", {
      workspaceId: params.workspaceId,
      relativePath: params.relativePath,
      worktreePath: params.worktreePath ?? null,
    });
  },
);

export const revealWorkspacePath = bindCommand(
  "revealWorkspacePath",
  async (params) => {
    await invokeCommand("shell_reveal_workspace_path", {
      workspaceId: params.workspaceId,
      relativePath: params.relativePath,
      worktreePath: params.worktreePath ?? null,
    });
  },
);

export const openInExternalEditor = bindCommand(
  "openInExternalEditor",
  async (params) => {
    if ("userExtensionPath" in params) {
      await invokeCommand("shell_open_in_external_editor", {
        workspaceId: null,
        relativePath: null,
        line: params.line ?? null,
        worktreePath: null,
        userExtensionPath: params.userExtensionPath,
      });
      return;
    }
    await invokeCommand("shell_open_in_external_editor", {
      workspaceId: params.workspaceId,
      relativePath: params.relativePath ?? null,
      line: params.line ?? null,
      worktreePath: params.worktreePath ?? null,
      userExtensionPath: null,
    });
  },
);

export const getHostInfo = bindCommand("getHostInfo", () =>
  invokeCommand<HostInfo>("shell_host_info"),
);

export const openLocalLogDir = bindCommand("openLocalLogDir", async () => {
  await invokeCommand("shell_open_log_dir");
});

export const exportDiagnosticBundle = bindCommand(
  "exportDiagnosticBundle",
  () =>
    invokeCommand<DiagnosticBundleExportResult>(
      "shell_export_diagnostic_bundle",
    ),
);

// Desktop auto-updater
export const getUpdateState = bindCommand("getUpdateState", () =>
  invokeCommand<DesktopUpdateState>("shell_get_update_state"),
);

export const checkForUpdates = bindCommand("checkForUpdates", () =>
  invokeCommand<DesktopUpdateState>("shell_check_for_updates"),
);

export const downloadUpdate = bindCommand("downloadUpdate", () =>
  invokeCommand<DesktopUpdateState>("shell_download_update"),
);

export const installUpdateAndRestart = bindCommand(
  "installUpdateAndRestart",
  (options) =>
    invokeCommand<DesktopUpdateInstallOutcome>(
      "shell_install_update_and_restart",
      { confirmed: options?.confirmed ?? false },
    ),
);

export const subscribeUpdateState = bindCommand(
  "subscribeUpdateState",
  (onState) => listenEvent(UPDATER_STATE_EVENT, onState),
);

// Window controls, drag-drop & menu events
export const minimizeWindow = bindCommand("minimizeWindow", async () => {
  await getCurrentWindow().minimize();
});

export const toggleMaximizeWindow = bindCommand(
  "toggleMaximizeWindow",
  async () => {
    const current = getCurrentWindow();
    await current.toggleMaximize();
    return current.isMaximized();
  },
);

export const closeWindow = bindCommand("closeWindow", async () => {
  await getCurrentWindow().close();
});

export const requestUnfocusedAttention = bindCommand(
  "requestUnfocusedAttention",
  (critical = false, notification?: UnfocusedAttentionNotification) =>
    invokeCommand<boolean>("shell_request_unfocused_attention", {
      critical,
      title: notification?.title ?? null,
      body: notification?.body ?? null,
      threadId: notification?.threadId ?? null,
      workspaceId: notification?.workspaceId ?? null,
    }),
);

export const subscribeThreadActivity = bindCommand(
  "subscribeThreadActivity",
  (onEvent: (event: ThreadActivityEvent) => void) =>
    listenEvent(RUNTIME_THREAD_ACTIVITY_EVENT, onEvent),
);

export const subscribeNotificationClicked = bindCommand(
  "subscribeNotificationClicked",
  (onClick: (event: NotificationClickedEvent) => void) =>
    listenEvent(NOTIFICATION_CLICKED_EVENT, onClick),
);

export const subscribeWindowMaximized = bindCommand(
  "subscribeWindowMaximized",
  async (onChange) => {
    const current = getCurrentWindow();
    onChange(await current.isMaximized());
    return current.onResized(async () => {
      onChange(await current.isMaximized());
    });
  },
);

export const subscribeDragDrop = bindCommand("subscribeDragDrop", (onEvent) =>
  getCurrentWindow().onDragDropEvent((event) => {
    const payload = event.payload;
    if (payload.type === "leave") {
      onEvent({ type: "leave" });
      return;
    }
    if (payload.type === "over") {
      onEvent({
        type: "over",
        paths: [],
        position: payload.position,
      });
      return;
    }
    onEvent({
      type: payload.type,
      paths: payload.paths,
      position: payload.position,
    });
  }),
);

export const subscribeMenuActions = bindCommand(
  "subscribeMenuActions",
  (onAction) => listenEvent(MENU_ACTION_EVENT, onAction),
);

// App lifecycle & exit barrier
export const getStartupRecovery = bindCommand("getStartupRecovery", () =>
  invokeCommand<ReconciledTurn[]>("shell_startup_recovery"),
);

export const requestAppExit = bindCommand("requestAppExit", async () => {
  await invokeCommand("shell_request_exit");
});

export const cancelAppExit = bindCommand("cancelAppExit", async () => {
  await invokeCommand("shell_cancel_exit");
});

export const confirmAppExit = bindCommand("confirmAppExit", async () => {
  await invokeCommand("shell_confirm_exit");
});

export const subscribeExitPrompt = bindCommand(
  "subscribeExitPrompt",
  (onPrompt) => listenEvent(EXIT_PROMPT_EVENT, onPrompt),
);

export const subscribeExitSettling = bindCommand(
  "subscribeExitSettling",
  (onSettling) => listenEvent(EXIT_SETTLING_EVENT, () => onSettling()),
);

// Data recovery
export const getPendingExitSummary = bindCommand("getPendingExitSummary", () =>
  invokeCommand<RuntimeExitSummary>("shell_get_pending_exit_summary"),
);

export const exportDatabaseSnapshot = bindCommand(
  "exportDatabaseSnapshot",
  () => invokeCommand<DataExportResult>("shell_export_database_snapshot"),
);

export const pickDatabaseSnapshot = bindCommand("pickDatabaseSnapshot", () =>
  invokeCommand<string | null>("shell_pick_database_snapshot"),
);

export const restoreDatabaseSnapshot = bindCommand(
  "restoreDatabaseSnapshot",
  (request) =>
    invokeCommand<DatabaseRestoreResult>("shell_restore_database_snapshot", {
      request,
    }),
);

export const resetLocalData = bindCommand("resetLocalData", async () => {
  await invokeCommand("shell_reset_local_data");
});
