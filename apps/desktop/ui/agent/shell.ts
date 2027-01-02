/**
 * Desktop shell command entry bound directly to the generated `tauri-specta` IPC bindings
 * alongside client-side external URL protocol validation.
 */
import {
  BROWSER_PREVIEW_EVENT,
  type BrowserMoreMenuItem,
  type BrowserPreviewEventPayload,
  type BrowserViewportBounds,
  DEEP_LINK_RECEIVED_EVENT,
  EXIT_PROMPT_DISMISSED_EVENT,
  EXIT_PROMPT_EVENT,
  EXIT_SETTLING_EVENT,
  HOST_WAKE_EVENT,
  type HostWakeEvent,
  commands as ipcCommands,
  MENU_ACTION_EVENT,
  NOTIFICATION_CLICKED_EVENT,
  type NotificationClickedEvent,
  type PendingDeepLinkEvent,
  PROVIDER_AUTH_CHANGED_EVENT,
  RUNTIME_THREAD_ACTIVITY_EVENT,
  THREADS_AUTO_ARCHIVED_EVENT,
  type ThreadActivityEvent,
  type ThreadsAutoArchivedEvent,
  UPDATER_STATE_EVENT,
  WORKSPACE_LAUNCH_REQUESTED_EVENT,
  type WorkspaceLaunchRequestedEvent,
} from "@pamu/contracts";
import { classifyExternalUrl } from "@/lib/externalUrl";
import {
  getCurrentWindow,
  isDesktopHost,
  listenEvent,
  unwrapCommand,
  unwrapHostPromise,
  unwrapVoidCommand,
} from "./bridge";
import { CommandFailure } from "./errors";
import {
  bindCommand,
  type UnfocusedAttentionNotification,
  type WindowDragDropEvent,
} from "./transport";

export type { UnfocusedAttentionNotification, WindowDragDropEvent };
export { isDesktopHost };

// Settings & provider instances
export const getDesktopSettings = bindCommand("getDesktopSettings", () =>
  unwrapCommand(() => ipcCommands.shellGetSettings()),
);

export const updateDesktopSettings = bindCommand(
  "updateDesktopSettings",
  (patch) => unwrapCommand(() => ipcCommands.shellUpdateSettings(patch)),
);

export const setShortcutRecording = bindCommand(
  "setShortcutRecording",
  (recording) =>
    unwrapVoidCommand(() => ipcCommands.shellSetShortcutRecording(recording)),
);

export const getTerminalShellInfo = bindCommand("getTerminalShellInfo", () =>
  unwrapCommand(() => ipcCommands.shellGetTerminalShellInfo()),
);

export const pickTerminalShell = bindCommand("pickTerminalShell", () =>
  unwrapCommand(() => ipcCommands.shellPickTerminalShell()),
);

export const getWorktreesDirectoryInfo = bindCommand(
  "getWorktreesDirectoryInfo",
  () => unwrapCommand(() => ipcCommands.shellGetWorktreesDirectoryInfo()),
);

export const getCliPathStatus = bindCommand("getCliPathStatus", () =>
  unwrapCommand(() => ipcCommands.shellGetCliPathStatus()),
);

export const installCliPath = bindCommand("installCliPath", () =>
  unwrapCommand(() => ipcCommands.shellInstallCliPath()),
);

export const uninstallCliPath = bindCommand("uninstallCliPath", () =>
  unwrapCommand(() => ipcCommands.shellUninstallCliPath()),
);

// Local MCP Service
export const getLocalMcpState = bindCommand("getLocalMcpState", () =>
  unwrapCommand(() => ipcCommands.shellGetLocalMcpState()),
);

export const updateLocalMcpSettings = bindCommand(
  "updateLocalMcpSettings",
  (patch) =>
    unwrapCommand(() => ipcCommands.shellUpdateLocalMcpSettings(patch)),
);

export const rebindLocalMcpHttpPort = bindCommand(
  "rebindLocalMcpHttpPort",
  () => unwrapCommand(() => ipcCommands.shellRebindLocalMcpHttpPort()),
);

export const readLocalMcpHttpToken = bindCommand("readLocalMcpHttpToken", () =>
  unwrapCommand(() => ipcCommands.shellReadLocalMcpHttpToken()),
);

export const regenerateLocalMcpHttpToken = bindCommand(
  "regenerateLocalMcpHttpToken",
  () => unwrapCommand(() => ipcCommands.shellRegenerateLocalMcpHttpToken()),
);

export const previewLocalMcpClientConfig = bindCommand(
  "previewLocalMcpClientConfig",
  (client) =>
    unwrapCommand(() => ipcCommands.shellPreviewLocalMcpClientConfig(client)),
);

export const writeLocalMcpClientConfig = bindCommand(
  "writeLocalMcpClientConfig",
  (client) =>
    unwrapCommand(() => ipcCommands.shellWriteLocalMcpClientConfig(client)),
);

export const createProviderInstance = bindCommand(
  "createProviderInstance",
  (input) =>
    unwrapCommand(() => ipcCommands.shellCreateProviderInstance(input)),
);

export const updateProviderInstance = bindCommand(
  "updateProviderInstance",
  (input) =>
    unwrapCommand(() => ipcCommands.shellUpdateProviderInstance(input)),
);

export const deleteProviderInstance = bindCommand(
  "deleteProviderInstance",
  (instanceId) =>
    unwrapVoidCommand(() =>
      ipcCommands.shellDeleteProviderInstance(instanceId),
    ),
);

export const setDefaultProviderInstance = bindCommand(
  "setDefaultProviderInstance",
  (instanceId) =>
    unwrapCommand(() =>
      ipcCommands.shellSetDefaultProviderInstance(instanceId),
    ),
);

export const testProviderConnection = bindCommand(
  "testProviderConnection",
  (input) =>
    unwrapCommand(() => ipcCommands.shellTestProviderConnection(input)),
);

export const subscribeProviderAuthChanged = bindCommand(
  "subscribeProviderAuthChanged",
  (onEvent) => listenEvent(PROVIDER_AUTH_CHANGED_EVENT, onEvent),
);

// Native dialogs
export const pickProviderExecutable = bindCommand(
  "pickProviderExecutable",
  () => unwrapCommand(() => ipcCommands.shellPickProviderExecutable()),
);

export const pickWorkspaceDirectory = bindCommand(
  "pickWorkspaceDirectory",
  () => unwrapCommand(() => ipcCommands.shellPickWorkspaceDirectory()),
);

export const pickSkillArchive = bindCommand("pickSkillArchive", () =>
  unwrapCommand(() => ipcCommands.shellPickSkillArchive()),
);

export const pickCaCertificate = bindCommand("pickCaCertificate", () =>
  unwrapCommand(() => ipcCommands.shellPickCaCertificate()),
);

export const pickAttachments = bindCommand("pickAttachments", () =>
  unwrapCommand(() => ipcCommands.shellPickAttachments()),
);

// Host system & diagnostics
export const openProviderDocs = bindCommand("openProviderDocs", (providerId) =>
  unwrapVoidCommand(() => ipcCommands.shellOpenProviderDocs(providerId)),
);

const invokeOpenExternalUrl = bindCommand("openExternalUrl", (url) =>
  unwrapVoidCommand(() => ipcCommands.shellOpenExternalUrl(url)),
);

// Opens a validated http:, https:, or mailto: external URL via the desktop host opener.
export function openExternalUrl(url: string): Promise<void> {
  const classified = classifyExternalUrl(url);
  if (classified.kind !== "allowed") {
    return Promise.reject(
      new CommandFailure({
        code: "invalid_external_url",
        message: "Unsupported external URL protocol",
      }),
    );
  }
  return invokeOpenExternalUrl(classified.url);
}

export const revealWorkspacePath = bindCommand(
  "revealWorkspacePath",
  (params) =>
    unwrapVoidCommand(() =>
      ipcCommands.shellRevealWorkspacePath(
        params.workspaceId,
        params.relativePath,
        params.worktreePath ?? null,
      ),
    ),
);

export const openInExternalEditor = bindCommand(
  "openInExternalEditor",
  (params) => {
    if ("userExtensionPath" in params) {
      return unwrapVoidCommand(() =>
        ipcCommands.shellOpenInExternalEditor({
          workspaceId: null,
          relativePath: null,
          line: params.line ?? null,
          column: params.column ?? null,
          worktreePath: null,
          userExtensionPath: params.userExtensionPath,
        }),
      );
    }
    return unwrapVoidCommand(() =>
      ipcCommands.shellOpenInExternalEditor({
        workspaceId: params.workspaceId,
        relativePath: params.relativePath ?? null,
        line: params.line ?? null,
        column: params.column ?? null,
        worktreePath: params.worktreePath ?? null,
        userExtensionPath: null,
      }),
    );
  },
);

export const getHostInfo = bindCommand("getHostInfo", () =>
  unwrapCommand(() => ipcCommands.shellHostInfo()),
);

export const openLocalLogDir = bindCommand("openLocalLogDir", () =>
  unwrapVoidCommand(() => ipcCommands.shellOpenLogDir()),
);

export const exportDiagnosticBundle = bindCommand(
  "exportDiagnosticBundle",
  () => unwrapCommand(() => ipcCommands.shellExportDiagnosticBundle()),
);

// Desktop auto-updater
export const getUpdateState = bindCommand("getUpdateState", () =>
  unwrapCommand(() => ipcCommands.shellGetUpdateState()),
);

export const checkForUpdates = bindCommand("checkForUpdates", () =>
  unwrapCommand(() => ipcCommands.shellCheckForUpdates()),
);

export const downloadUpdate = bindCommand("downloadUpdate", () =>
  unwrapCommand(() => ipcCommands.shellDownloadUpdate()),
);

export const installUpdateAndRestart = bindCommand(
  "installUpdateAndRestart",
  (options) =>
    unwrapCommand(() =>
      ipcCommands.shellInstallUpdateAndRestart(options?.confirmed ?? false),
    ),
);

export const subscribeUpdateState = bindCommand(
  "subscribeUpdateState",
  (onState) => listenEvent(UPDATER_STATE_EVENT, onState),
);

// Window controls, drag-drop & menu events
export const minimizeWindow = bindCommand("minimizeWindow", () =>
  unwrapHostPromise(() => getCurrentWindow().minimize()),
);

export const isWindowMinimized = bindCommand("isWindowMinimized", () =>
  unwrapHostPromise(() => getCurrentWindow().isMinimized()),
);

export const toggleMaximizeWindow = bindCommand("toggleMaximizeWindow", () =>
  unwrapHostPromise(async () => {
    const current = getCurrentWindow();
    await current.toggleMaximize();
    return current.isMaximized();
  }),
);

export const closeWindow = bindCommand("closeWindow", () =>
  unwrapHostPromise(() => getCurrentWindow().close()),
);

export const requestUnfocusedAttention = bindCommand(
  "requestUnfocusedAttention",
  (critical = false, notification?: UnfocusedAttentionNotification) =>
    unwrapCommand(() =>
      ipcCommands.shellRequestUnfocusedAttention(
        critical,
        notification?.title ?? null,
        notification?.body ?? null,
        notification?.threadId ?? null,
        notification?.workspaceId ?? null,
      ),
    ),
);

export const setUnreadBadge = bindCommand("setUnreadBadge", (count: number) =>
  unwrapVoidCommand(() => ipcCommands.shellSetUnreadBadge(count)),
);

export const setWindowTitle = bindCommand(
  "setWindowTitle",
  (title: string | null) =>
    unwrapVoidCommand(() => ipcCommands.shellSetWindowTitle(title)),
);

export const subscribeHostWake = bindCommand(
  "subscribeHostWake",
  (onEvent: (event: HostWakeEvent) => void) =>
    listenEvent(HOST_WAKE_EVENT, onEvent),
);

export const subscribeThreadActivity = bindCommand(
  "subscribeThreadActivity",
  (onEvent: (event: ThreadActivityEvent) => void) =>
    listenEvent(RUNTIME_THREAD_ACTIVITY_EVENT, onEvent),
);

export const subscribeThreadsAutoArchived = bindCommand(
  "subscribeThreadsAutoArchived",
  (onEvent: (event: ThreadsAutoArchivedEvent) => void) =>
    listenEvent(THREADS_AUTO_ARCHIVED_EVENT, onEvent),
);

export const subscribeNotificationClicked = bindCommand(
  "subscribeNotificationClicked",
  (onClick: (event: NotificationClickedEvent) => void) =>
    listenEvent(NOTIFICATION_CLICKED_EVENT, onClick),
);

export const takePendingWorkspaceLaunch = bindCommand(
  "takePendingWorkspaceLaunch",
  () => unwrapCommand(() => ipcCommands.shellTakePendingWorkspaceLaunch()),
);

export const subscribeWorkspaceLaunchRequested = bindCommand(
  "subscribeWorkspaceLaunchRequested",
  (onEvent: (event: WorkspaceLaunchRequestedEvent) => void) =>
    listenEvent(WORKSPACE_LAUNCH_REQUESTED_EVENT, onEvent),
);

export const peekPendingDeepLink = bindCommand("peekPendingDeepLink", () =>
  unwrapCommand(() => ipcCommands.shellPeekPendingDeepLink()),
);

export const ackPendingDeepLink = bindCommand(
  "ackPendingDeepLink",
  (seq: number) =>
    unwrapCommand(() => ipcCommands.shellAckPendingDeepLink(seq)),
);

export const subscribeDeepLinkReceived = bindCommand(
  "subscribeDeepLinkReceived",
  (onEvent: (event: PendingDeepLinkEvent) => void) =>
    listenEvent(DEEP_LINK_RECEIVED_EVENT, onEvent),
);

export const subscribeWindowMaximized = bindCommand(
  "subscribeWindowMaximized",
  (onChange) =>
    unwrapHostPromise(async () => {
      const current = getCurrentWindow();
      onChange(await current.isMaximized());
      return current.onResized(async () => {
        onChange(await current.isMaximized());
      });
    }),
);

export const subscribeDragDrop = bindCommand("subscribeDragDrop", (onEvent) =>
  unwrapHostPromise(() =>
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
  ),
);

export const subscribeMenuActions = bindCommand(
  "subscribeMenuActions",
  (onAction) => listenEvent(MENU_ACTION_EVENT, onAction),
);

// App lifecycle & exit barrier
export const getStartupRecovery = bindCommand("getStartupRecovery", () =>
  unwrapCommand(() => ipcCommands.shellStartupRecovery()),
);

export const dismissUncleanExit = bindCommand("dismissUncleanExit", () =>
  unwrapVoidCommand(() => ipcCommands.shellDismissUncleanExit()),
);

export const requestAppExit = bindCommand("requestAppExit", () =>
  unwrapVoidCommand(() => ipcCommands.shellRequestExit()),
);

export const cancelAppExit = bindCommand("cancelAppExit", (promptId) =>
  unwrapVoidCommand(() => ipcCommands.shellCancelExit(promptId)),
);

export const confirmAppExit = bindCommand("confirmAppExit", (promptId) =>
  unwrapVoidCommand(() => ipcCommands.shellConfirmExit(promptId)),
);

export const ackExitPrompt = bindCommand("ackExitPrompt", (promptId) =>
  unwrapVoidCommand(() => ipcCommands.shellAckExitPrompt(promptId)),
);

export const ackDraftsFlushed = bindCommand("ackDraftsFlushed", () =>
  unwrapVoidCommand(() => ipcCommands.shellAckDraftsFlushed()),
);

export const subscribeExitPrompt = bindCommand(
  "subscribeExitPrompt",
  (onPrompt) => listenEvent(EXIT_PROMPT_EVENT, onPrompt),
);

export const subscribeExitPromptDismissed = bindCommand(
  "subscribeExitPromptDismissed",
  (onDismissed) => listenEvent(EXIT_PROMPT_DISMISSED_EVENT, onDismissed),
);

export const subscribeExitSettling = bindCommand(
  "subscribeExitSettling",
  (onSettling) => listenEvent(EXIT_SETTLING_EVENT, () => onSettling()),
);

// Data recovery
export const getPendingExitSummary = bindCommand("getPendingExitSummary", () =>
  unwrapCommand(() => ipcCommands.shellGetPendingExitSummary()),
);

export const getLocalStorageInfo = bindCommand("getLocalStorageInfo", () =>
  unwrapCommand(() => ipcCommands.shellGetStorageInfo()),
);

export const openLocalDataDir = bindCommand("openLocalDataDir", () =>
  unwrapVoidCommand(() => ipcCommands.shellOpenDataDir()),
);

export const openSettingsFile = bindCommand("openSettingsFile", () =>
  unwrapVoidCommand(() => ipcCommands.shellOpenSettingsFile()),
);

export const exportSettings = bindCommand("exportSettings", () =>
  unwrapCommand(() => ipcCommands.shellExportSettings()),
);

export const pickSettingsImport = bindCommand("pickSettingsImport", () =>
  unwrapCommand(() => ipcCommands.shellPickSettingsImport()),
);

export const previewSettingsImport = bindCommand(
  "previewSettingsImport",
  (request) =>
    unwrapCommand(() => ipcCommands.shellPreviewSettingsImport(request)),
);

export const importSettings = bindCommand("importSettings", (request) =>
  unwrapCommand(() => ipcCommands.shellImportSettings(request)),
);

export const exportDatabaseSnapshot = bindCommand(
  "exportDatabaseSnapshot",
  () => unwrapCommand(() => ipcCommands.shellExportDatabaseSnapshot()),
);

export const pickDatabaseSnapshot = bindCommand("pickDatabaseSnapshot", () =>
  unwrapCommand(() => ipcCommands.shellPickDatabaseSnapshot()),
);

export const restoreDatabaseSnapshot = bindCommand(
  "restoreDatabaseSnapshot",
  (request) =>
    unwrapCommand(() => ipcCommands.shellRestoreDatabaseSnapshot(request)),
);

export const resetLocalData = bindCommand("resetLocalData", () =>
  unwrapVoidCommand(() => ipcCommands.shellResetLocalData()),
);

export const resetCredentialsVault = bindCommand("resetCredentialsVault", () =>
  unwrapCommand(() => ipcCommands.shellResetCredentialsVault()),
);

// Right-pane built-in browser preview & cross-origin DOM element picker
export const navigateBrowserPreview = bindCommand(
  "navigateBrowserPreview",
  (params: { tabId: string; url: string; bounds: BrowserViewportBounds }) =>
    unwrapCommand(() =>
      ipcCommands.shellBrowserNavigate(params.tabId, params.url, params.bounds),
    ),
);

export const syncBrowserPreviewBounds = bindCommand(
  "syncBrowserPreviewBounds",
  (params: { tabId: string; bounds: BrowserViewportBounds }) =>
    unwrapCommand(() =>
      ipcCommands.shellBrowserSyncBounds(params.tabId, params.bounds),
    ),
);

export const reloadBrowserPreview = bindCommand(
  "reloadBrowserPreview",
  (tabId: string) =>
    unwrapVoidCommand(() => ipcCommands.shellBrowserReload(tabId)),
);

export const browserPreviewGoBack = bindCommand(
  "browserPreviewGoBack",
  (tabId: string) =>
    unwrapVoidCommand(() => ipcCommands.shellBrowserGoBack(tabId)),
);

export const browserPreviewGoForward = bindCommand(
  "browserPreviewGoForward",
  (tabId: string) =>
    unwrapVoidCommand(() => ipcCommands.shellBrowserGoForward(tabId)),
);

export const startBrowserElementPicker = bindCommand(
  "startBrowserElementPicker",
  (tabId: string) =>
    unwrapVoidCommand(() => ipcCommands.shellBrowserStartElementPicker(tabId)),
);

export const cancelBrowserElementPicker = bindCommand(
  "cancelBrowserElementPicker",
  (tabId: string) =>
    unwrapVoidCommand(() => ipcCommands.shellBrowserCancelElementPicker(tabId)),
);

export const closeBrowserPreview = bindCommand(
  "closeBrowserPreview",
  (tabId: string) =>
    unwrapVoidCommand(() => ipcCommands.shellBrowserClose(tabId)),
);

export const popupBrowserMoreMenu = bindCommand(
  "popupBrowserMoreMenu",
  (params: {
    tabId: string;
    x: number;
    y: number;
    items: BrowserMoreMenuItem[];
  }) =>
    unwrapVoidCommand(() =>
      ipcCommands.shellBrowserPopupMoreMenu(
        params.tabId,
        params.x,
        params.y,
        params.items,
      ),
    ),
);

export const prepareBrowserWorkspaceFile = bindCommand(
  "prepareBrowserWorkspaceFile",
  (params: {
    workspaceId: string;
    relativePath: string;
    worktreePath?: string | null;
  }) =>
    unwrapCommand(() =>
      ipcCommands.shellBrowserPrepareWorkspaceFile(
        params.workspaceId,
        params.relativePath,
        params.worktreePath ?? null,
      ),
    ),
);

export const subscribeBrowserPreviewEvents = bindCommand(
  "subscribeBrowserPreviewEvents",
  (onEvent: (event: BrowserPreviewEventPayload) => void) =>
    listenEvent(BROWSER_PREVIEW_EVENT, onEvent),
);
