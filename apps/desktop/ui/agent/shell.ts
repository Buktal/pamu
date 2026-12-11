/**
 * Desktop shell command entry destructured from the single desktop backend entry.
 * Pure pass-through host commands are bound directly from `desktopTransport` without repeating
 * signatures; pure desktop settings helpers live in `desktopSettingsModel.ts` and are re-exported
 * here alongside client-side external URL protocol validation.
 */
import { classifyExternalUrl } from "@/lib/externalUrl";
import { desktopTransport, isDesktopHost } from "./desktop";
import {
  isDesktopUpdateState,
  isProviderAuthChangedEvent,
  isRuntimeExitSummary,
} from "./eventGuards";
import type { WindowDragDropEvent } from "./transport";

export {
  applySettingsPatch,
  createDefaultBuiltinInstances,
  DEFAULT_DESKTOP_SETTINGS,
  getInstanceExecutablePath,
  normalizePathInput,
} from "./desktopSettingsModel";
export type { WindowDragDropEvent };
export {
  isDesktopHost,
  isDesktopUpdateState,
  isProviderAuthChangedEvent,
  isRuntimeExitSummary,
};

export const {
  getDesktopSettings,
  updateDesktopSettings,
  getTerminalShellInfo,
  pickTerminalShell,
  getWorktreesDirectoryInfo,
  pickWorktreesDirectory,
  listProviderInstances,
  createProviderInstance,
  updateProviderInstance,
  deleteProviderInstance,
  setDefaultProviderInstance,
  subscribeProviderAuthChanged,
  pickProviderExecutable,
  pickWorkspaceDirectory,
  pickAttachments,
  subscribeDragDrop,
  openProviderDocs,
  openWorkspacePath,
  revealWorkspacePath,
  getHostInfo,
  openLocalLogDir,
  previewDiagnosticBundle,
  exportDiagnosticBundle,
  getUpdateState,
  checkForUpdates,
  downloadUpdate,
  installUpdateAndRestart,
  subscribeUpdateState,
  minimizeWindow,
  toggleMaximizeWindow,
  closeWindow,
  subscribeWindowMaximized,
  subscribeMenuActions,
  getStartupRecovery,
  requestAppExit,
  cancelAppExit,
  confirmAppExit,
  subscribeExitPrompt,
  subscribeExitSettling,
  getPendingExitSummary,
  openUserDataDirectory,
  getLocalStorageOverview,
  createDatabaseBackup,
  exportDatabaseSnapshot,
  resetLocalData,
  deleteDatabaseBackup,
  runQuickCleanup,
  pickDatabaseSnapshot,
  restoreDatabaseSnapshot,
  runPreUninstallCleanup,
} = desktopTransport;

// Opens a validated http:, https:, or mailto: external URL via the desktop host opener.
export function openExternalUrl(url: string): Promise<void> {
  const classified = classifyExternalUrl(url);
  if (classified.kind !== "allowed") {
    return Promise.reject(new Error("Unsupported external URL protocol"));
  }
  return desktopTransport.openExternalUrl(classified.url);
}

export {
  cancelProviderInstall,
  getProviderInstallStatus,
  inspectProviderInstallPlan,
  isManualUpdateGuidance,
  isProviderInstallProgressEvent,
  isTerminalInstallStage,
  startProviderInstall,
  startProviderUpgrade,
  subscribeProviderInstallProgress,
} from "./installer";
