/**
 * Imperative `@base-ui/react/toast` manager with a bounded startup buffer queue.
 * Emits non-layout-shifting notifications once `<AppToaster>` mounts while buffering
 * early startup notifications in a fixed-capacity FIFO queue.
 */
import { Toast } from "@base-ui/react/toast";
import type { CommandFailureEnvelope } from "@pamu/contracts";
import { isCommandFailure, isCommandFailureEnvelope } from "@/agent/errors";

/** Default auto-dismiss duration (ms) for success and informational toasts. */
export const TOAST_DEFAULT_TIMEOUT_MS = 3_000;

/** Auto-dismiss duration (ms) for recoverable error toasts. */
export const TOAST_ERROR_TIMEOUT_MS = 8_000;

/** Persistent timeout value (`0`) keeping critical error toasts visible until manually dismissed. */
export const TOAST_PERSISTENT_TIMEOUT_MS = 0;

/** Upper bound on buffered toasts emitted before `<AppToaster>` mounts (FIFO drop-oldest). */
export const MAX_STARTUP_TOAST_QUEUE = 16;

/** Localized static error keys owned by `ui/i18n/errors.ts` without importing `@/i18n`. */
export type NoticeErrorKey =
  | "errors.exportThreadFailed"
  | "errors.sendTurnFailed"
  | "errors.respondInteractionFailed"
  | "errors.interruptTurnFailed"
  | "errors.cancelSubagentFailed"
  | "errors.loadSettingsFailed"
  | "errors.saveSettingsFailed"
  | "errors.testProviderConnectionFailed"
  | "errors.loadDraftFailed"
  | "errors.saveDraftFailed"
  | "errors.openLogDirFailed"
  | "errors.openExternalEditorFailed"
  | "errors.revealPathFailed"
  | "errors.gitWatchFailed"
  | "errors.windowControlFailed"
  | "errors.refreshExtensionsFailed"
  | "errors.importSkillFailed"
  | "errors.syncSkillFailed"
  | "errors.uninstallSkillFailed"
  | "errors.searchRemoteSkillsFailed"
  | "errors.installRemoteSkillFailed"
  | "errors.pickExecutableFailed"
  | "errors.pickWorkspaceFailed"
  | "errors.registerWorkspaceFailed"
  | "errors.relocateWorkspaceFailed"
  | "errors.removeWorkspaceFailed"
  | "errors.reorderWorkspacesFailed"
  | "errors.createThreadFailed"
  | "errors.forkThreadFailed"
  | "errors.renameThreadFailed"
  | "errors.pinThreadFailed"
  | "errors.updateThreadTagsFailed"
  | "errors.archiveThreadFailed"
  | "errors.restoreThreadFailed"
  | "errors.previewDeleteFailed"
  | "errors.deleteThreadFailed"
  | "errors.openDocsFailed"
  | "errors.openExternalUrlFailed"
  | "errors.codes.host_command_failed";

/** Localized static informational keys resolved by `<AppToaster>` without importing `@/i18n` in `ui/state/`. */
export type NoticeInfoKey =
  | "errors.settingsRecoveredPartial"
  | "errors.settingsRecoveredQuarantined"
  | "browserPreview.tabEvictedNotice"
  | "browserPreview.tabLimitEvictedNotice";

export type AppToastTone = "success" | "info" | "error";

export interface AppToastAction {
  label: string;
  onClick: () => void;
}

export interface AppToastData {
  tone: AppToastTone;
  errorKey?: NoticeErrorKey;
  infoKey?: NoticeInfoKey;
  infoParams?: Record<string, string | number>;
  failureEnvelope?: CommandFailureEnvelope;
  action?: AppToastAction;
}

interface QueuedToastEntry {
  description: string;
  timeout: number;
  data: AppToastData;
}

// Single global Base UI toast manager consumed by `<AppToaster>`.
export const appToastManager = Toast.createToastManager<AppToastData>();

let hostMounted = false;
const startupQueue: QueuedToastEntry[] = [];

// Normalizes structured command failures into plain serializable envelopes without retaining raw thrown objects.
function extractFailureEnvelope(
  error: unknown,
): CommandFailureEnvelope | undefined {
  if (isCommandFailure(error) || isCommandFailureEnvelope(error)) {
    return {
      code: error.code,
      errorId: error.errorId ?? "",
      detail: error.detail?.trim() || null,
    };
  }
  return undefined;
}

// Zero-i18n fallback extracting plain messages from CommandFailure envelopes, Errors, and strings.
export function extractPlainErrorMessage(error: unknown): string | null {
  if (isCommandFailure(error) || isCommandFailureEnvelope(error)) {
    const detail = error.detail?.trim() || "";
    if (!detail) return null;
    return error.errorId ? `${detail}\n${error.errorId}` : detail;
  }
  if (typeof error === "string" && error.trim().length > 0) {
    return error.trim();
  }
  if (error instanceof Error && error.message.trim().length > 0) {
    return error.message.trim();
  }
  return null;
}

// Dispatches one toast immediately when `<AppToaster>` is mounted, or buffers it in FIFO order during startup.
function enqueueOrEmit(entry: QueuedToastEntry): void {
  if (hostMounted) {
    appToastManager.add({
      description: entry.description,
      timeout: entry.timeout,
      type: entry.data.tone,
      data: entry.data,
    });
    return;
  }
  while (startupQueue.length >= MAX_STARTUP_TOAST_QUEUE) {
    startupQueue.shift();
  }
  startupQueue.push(entry);
}

// Marks `<AppToaster>` mounted and flushes any buffered startup toasts in FIFO order.
export function mountToastHost(): void {
  hostMounted = true;
  if (startupQueue.length === 0) return;
  const buffered = startupQueue.splice(0, startupQueue.length);
  for (const entry of buffered) {
    appToastManager.add({
      description: entry.description,
      timeout: entry.timeout,
      type: entry.data.tone,
      data: entry.data,
    });
  }
}

// Marks `<AppToaster>` unmounted so subsequent emissions buffer cleanly until remount.
export function unmountToastHost(): void {
  hostMounted = false;
}

// Emits one toned toast with optional action and timeout when `message` is non-empty.
function emitTonedToast(
  tone: AppToastTone,
  message: string,
  options?: { action?: AppToastAction; timeout?: number },
): void {
  const trimmed = message.trim();
  if (!trimmed) return;
  const defaultTimeout =
    tone === "error" ? TOAST_ERROR_TIMEOUT_MS : TOAST_DEFAULT_TIMEOUT_MS;
  const timeout = options?.timeout ?? defaultTimeout;
  enqueueOrEmit({
    description: trimmed,
    timeout,
    data: { tone, action: options?.action },
  });
}

// Imperative notification facade backed by `@base-ui/react/toast` with startup buffering.
export const appToast = {
  // Emits a transient success confirmation toast, optionally attaching one explicit action button.
  success(
    message: string,
    options?: { action?: AppToastAction; timeout?: number },
  ): void {
    emitTonedToast("success", message, options);
  },

  // Emits a transient informational toast, optionally attaching one explicit action button.
  info(
    message: string,
    options?: { action?: AppToastAction; timeout?: number },
  ): void {
    emitTonedToast("info", message, options);
  },

  // Emits a recoverable error toast with a preformatted/host-numbered message and optional action.
  error(
    message: string,
    options?: { action?: AppToastAction; timeout?: number },
  ): void {
    emitTonedToast("error", message, options);
  },

  // Emits a recoverable error toast resolved from a localized static error key.
  errorKey(key: NoticeErrorKey): void {
    enqueueOrEmit({
      description: "",
      timeout: TOAST_ERROR_TIMEOUT_MS,
      data: { tone: "error", errorKey: key },
    });
  },

  // Emits an informational toast resolved from a localized static key without importing `@/i18n` in `ui/state/`.
  infoKey(
    key: NoticeInfoKey,
    options?: { timeout?: number; params?: Record<string, string | number> },
  ): void {
    enqueueOrEmit({
      description: "",
      timeout: options?.timeout ?? TOAST_DEFAULT_TIMEOUT_MS,
      data: {
        tone: "info",
        infoKey: key,
        ...(options?.params ? { infoParams: options.params } : {}),
      },
    });
  },

  // Emits a recoverable error toast from an unknown thrown value with a localized fallback key.
  errorFromUnknown(error: unknown, fallbackKey: NoticeErrorKey): void {
    const failureEnvelope = extractFailureEnvelope(error);
    const plain = extractPlainErrorMessage(error);
    enqueueOrEmit({
      description: plain ?? "",
      timeout: TOAST_ERROR_TIMEOUT_MS,
      data: {
        tone: "error",
        errorKey: fallbackKey,
        failureEnvelope,
      },
    });
  },

  // Dismisses all active toasts and clears buffered startup notifications.
  dismissAll(): void {
    startupQueue.length = 0;
    appToastManager.close();
  },
};
