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
  | "errors.loadDraftFailed"
  | "errors.saveDraftFailed"
  | "errors.openLogDirFailed"
  | "errors.openExternalEditorFailed"
  | "errors.revealPathFailed"
  | "errors.gitWatchFailed"
  | "errors.windowControlFailed"
  | "errors.refreshExtensionsFailed"
  | "errors.pickExecutableFailed"
  | "errors.pickWorkspaceFailed"
  | "errors.registerWorkspaceFailed"
  | "errors.relocateWorkspaceFailed"
  | "errors.removeWorkspaceFailed"
  | "errors.createThreadFailed"
  | "errors.forkThreadFailed"
  | "errors.renameThreadFailed"
  | "errors.pinThreadFailed"
  | "errors.archiveThreadFailed"
  | "errors.restoreThreadFailed"
  | "errors.previewDeleteFailed"
  | "errors.deleteThreadFailed"
  | "errors.openDocsFailed";

export type AppToastTone = "success" | "info" | "error";

export interface AppToastAction {
  label: string;
  onClick: () => void;
}

export interface AppToastData {
  tone: AppToastTone;
  errorKey?: NoticeErrorKey;
  failureEnvelope?: CommandFailureEnvelope;
  action?: AppToastAction;
}

interface QueuedToastEntry {
  description: string;
  timeout: number;
  data: AppToastData;
}

export interface ToastSnapshot {
  latestNotice: string | null;
  latestError: string | null;
  latestErrorKey: NoticeErrorKey | null;
  queuedCount: number;
}

// Single global Base UI toast manager consumed by `<AppToaster>`.
export const appToastManager = Toast.createToastManager<AppToastData>();

let hostMounted = false;
const startupQueue: QueuedToastEntry[] = [];
let latestNotice: string | null = null;
let latestError: string | null = null;
let latestErrorKey: NoticeErrorKey | null = null;

// Normalizes structured command failures into plain serializable envelopes without retaining raw thrown objects.
function extractFailureEnvelope(
  error: unknown,
): CommandFailureEnvelope | undefined {
  if (isCommandFailure(error) || isCommandFailureEnvelope(error)) {
    return {
      code: error.code,
      errorId: error.errorId ?? "",
      message: error.message.trim(),
    };
  }
  return undefined;
}

// Zero-i18n fallback extracting plain messages from CommandFailure envelopes, Errors, and strings.
export function extractPlainErrorMessage(error: unknown): string | null {
  if (isCommandFailure(error) || isCommandFailureEnvelope(error)) {
    const message = error.message.trim();
    if (!message) return null;
    return error.errorId ? `${message}\n${error.errorId}` : message;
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

// Returns the latest emitted notice/error metadata and pending startup buffer count.
export function getToastSnapshot(): ToastSnapshot {
  return {
    latestNotice,
    latestError,
    latestErrorKey,
    queuedCount: startupQueue.length,
  };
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
  if (tone === "error") {
    latestError = trimmed;
    latestErrorKey = null;
  } else {
    latestNotice = trimmed;
  }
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
    latestError = null;
    latestErrorKey = key;
    enqueueOrEmit({
      description: "",
      timeout: TOAST_ERROR_TIMEOUT_MS,
      data: { tone: "error", errorKey: key },
    });
  },

  // Emits a recoverable error toast from an unknown thrown value with a localized fallback key.
  errorFromUnknown(error: unknown, fallbackKey: NoticeErrorKey): void {
    const failureEnvelope = extractFailureEnvelope(error);
    const plain = extractPlainErrorMessage(error);
    latestError = plain;
    latestErrorKey = plain ? null : fallbackKey;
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
    latestNotice = null;
    latestError = null;
    latestErrorKey = null;
    appToastManager.close();
  },
};
