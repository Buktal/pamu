/**
 * Dedicated Zustand store for the desktop auto-updater.
 * Hydrates from and subscribes to host updater state behind `ui/agent/shell.ts` while coordinating
 * safe-exit confirmation prompts and unsaved-buffer continuation barriers before handing off
 * verified updates to the OS installer.
 */

import type {
  DesktopUpdateInstallOutcome,
  DesktopUpdateState,
  RuntimeExitSummary,
  UnsavedFileBufferSummary,
} from "@pamu/contracts";
import { create, type StoreApi, type UseBoundStore } from "zustand";
import {
  checkForUpdates as checkHostForUpdates,
  downloadUpdate as downloadHostUpdate,
  getUpdateState,
  installUpdateAndRestart as installHostUpdateAndRestart,
  subscribeUpdateState,
  syncUnsavedBuffers,
} from "@/agent/shell";
import {
  type FailedSaveOutcome,
  type FailedSaveTabTarget,
  releaseExitSettlingLock,
  runDiscardAndContinueBarrier,
  runSaveAndContinueBarrier,
} from "@/features/shell/lifecycle";
import {
  useWorkspaceFileEditorStore,
  type WorkspaceFileEditorStoreState,
} from "@/features/workspace-pane/file-editor";
import { extractErrorMessage } from "@/i18n";
import { isUpdateDialogLocked } from "./updaterFormat";

export {
  createStartupUpdateCheckScheduler,
  type StartupUpdateCheckInput,
  type StartupUpdateCheckScheduler,
  type StartupUpdateCheckSchedulerOptions,
  useStartupUpdateCheck,
} from "./useStartupUpdateCheck";

export interface PendingUpdateInstallConfirmation {
  activeTurns: number;
  pendingApprovals: number;
  unsavedFiles: number;
  summary: RuntimeExitSummary;
}

export interface UpdaterUnsavedActionOverrides {
  editorStore?: UseBoundStore<StoreApi<WorkspaceFileEditorStoreState>>;
  syncUnsavedFn?: (files: UnsavedFileBufferSummary[]) => Promise<void>;
}

export type SaveAndInstallUpdateOutcome =
  | DesktopUpdateInstallOutcome
  | {
      kind: "aborted";
      failedTab: FailedSaveTabTarget;
      outcome: FailedSaveOutcome;
    };

interface UpdaterStoreState {
  hydrated: boolean;
  state: DesktopUpdateState;
  dialogOpen: boolean;
  actionPending: boolean;
  savingUnsaved: boolean;
  pendingInstallConfirmation: PendingUpdateInstallConfirmation | null;
  hydrate: () => Promise<DesktopUpdateState>;
  subscribe: () => Promise<() => void>;
  applyUpdateState: (next: DesktopUpdateState) => void;
  checkForUpdates: () => Promise<DesktopUpdateState>;
  downloadUpdate: () => Promise<DesktopUpdateState>;
  installUpdateAndRestart: (
    confirmed: boolean,
    overrides?: UpdaterUnsavedActionOverrides,
  ) => Promise<DesktopUpdateInstallOutcome>;
  saveAllAndInstallUpdate: (
    overrides?: UpdaterUnsavedActionOverrides,
  ) => Promise<SaveAndInstallUpdateOutcome>;
  discardUnsavedAndInstallUpdate: (
    overrides?: UpdaterUnsavedActionOverrides,
  ) => Promise<DesktopUpdateInstallOutcome>;
  setDialogOpen: (open: boolean) => void;
  clearPendingInstallConfirmation: () => void;
  returnToEditing: () => void;
}

// Builds the clean initial updater snapshot before host hydration completes.
export function createInitialUpdateState(): DesktopUpdateState {
  return {
    status: "idle",
    currentVersion: "0.1.0",
    availableVersion: null,
    downloadedVersion: null,
    releaseNotes: null,
    releaseDate: null,
    downloadUrl: null,
    inAppUpdateSupported: false,
    packagingKind: "unknown",
    checkedAt: null,
    downloadProgress: null,
    message: null,
    errorContext: null,
    errorId: null,
    canRetry: false,
    endpointOverridden: false,
  };
}

// Builds a fail-safe local confirmation outcome when host unsaved sync fails while dirty buffers exist.
function buildLocalUnsavedInstallOutcome(
  localUnsaved: RuntimeExitSummary["unsavedFiles"],
): Extract<DesktopUpdateInstallOutcome, { kind: "needs_confirmation" }> {
  return {
    kind: "needs_confirmation",
    activeTurns: 0,
    pendingApprovals: 0,
    unsavedFiles: localUnsaved.length,
    summary: {
      shuttingDown: false,
      activeTurns: [],
      pendingInteractions: [],
      unsavedFiles: localUnsaved,
      activeWorktreeCreations: [],
      activeCheckpointRestores: [],
      activeGitDeliveries: [],
      activeCompactions: [],
    },
  };
}

// Zustand store owning host-synced desktop updater state, dialog visibility, and install confirmation handoff.
export const useUpdaterStore = create<UpdaterStoreState>((set, get) => ({
  hydrated: false,
  state: createInitialUpdateState(),
  dialogOpen: false,
  actionPending: false,
  savingUnsaved: false,
  pendingInstallConfirmation: null,

  // Hydrates the initial updater snapshot from the desktop host.
  hydrate: async () => {
    try {
      const next = await getUpdateState();
      set((prev) => ({
        hydrated: true,
        state: next,
        pendingInstallConfirmation:
          next.status === "downloaded" ? prev.pendingInstallConfirmation : null,
      }));
      return next;
    } catch {
      set({ hydrated: true });
      return get().state;
    }
  },

  // Subscribes to live `pamu://updater-state` pushes including streaming download progress.
  subscribe: async () =>
    subscribeUpdateState((next) => {
      get().applyUpdateState(next);
    }),

  // Applies an authoritative host updater snapshot and clears stale confirmation/exit-settling state on recovery.
  applyUpdateState: (next) => {
    const prevStatus = get().state.status;
    if (
      (isUpdateDialogLocked(prevStatus) || next.errorContext === "install") &&
      !isUpdateDialogLocked(next.status)
    ) {
      releaseExitSettlingLock();
    }
    set((prev) => ({
      hydrated: true,
      state: next,
      pendingInstallConfirmation:
        next.status === "downloaded" ? prev.pendingInstallConfirmation : null,
    }));
  },

  // Requests an on-demand update check from the desktop host without auto-downloading.
  checkForUpdates: async () => {
    if (get().actionPending) return get().state;
    set({ actionPending: true });
    try {
      const next = await checkHostForUpdates();
      set((prev) => ({
        hydrated: true,
        state: next,
        actionPending: false,
        pendingInstallConfirmation:
          next.status === "downloaded" ? prev.pendingInstallConfirmation : null,
      }));
      return next;
    } catch (error) {
      const fallback: DesktopUpdateState = {
        ...get().state,
        status: "error",
        message: extractErrorMessage(error) || null,
        errorContext: "check",
        canRetry: true,
      };
      set({ state: fallback, actionPending: false });
      return fallback;
    }
  },

  // Requests the desktop host to download and cryptographically verify the discovered update.
  downloadUpdate: async () => {
    if (get().actionPending) return get().state;
    set({ actionPending: true });
    try {
      const next = await downloadHostUpdate();
      set({
        hydrated: true,
        state: next,
        actionPending: false,
        pendingInstallConfirmation: null,
      });
      return next;
    } catch (error) {
      const prev = get().state;
      const fallback: DesktopUpdateState = {
        ...prev,
        status: prev.availableVersion ? "available" : "error",
        downloadProgress: null,
        message: extractErrorMessage(error) || null,
        errorContext: "download",
        canRetry: true,
      };
      set({ state: fallback, actionPending: false });
      return fallback;
    }
  },

  // Requests safe-exit verification and installer handoff; flushes unsaved buffers first and stores pending confirmation when work or dirty files exist.
  installUpdateAndRestart: async (confirmed, overrides) => {
    if (get().actionPending) {
      return { kind: "failed", state: get().state };
    }
    const editorStore = overrides?.editorStore ?? useWorkspaceFileEditorStore;
    const syncUnsavedFn = overrides?.syncUnsavedFn ?? syncUnsavedBuffers;

    set({ actionPending: true });
    try {
      const localUnsaved = confirmed
        ? []
        : editorStore.getState().getUnsavedFileSummaries();

      if (!confirmed) {
        try {
          await syncUnsavedFn(localUnsaved);
        } catch {
          // Fail safe: if host sync fails while dirty buffers exist, intercept locally instead of risking restart.
          if (localUnsaved.length > 0) {
            const localOutcome = buildLocalUnsavedInstallOutcome(localUnsaved);
            set({
              actionPending: false,
              dialogOpen: true,
              pendingInstallConfirmation: {
                activeTurns: 0,
                pendingApprovals: 0,
                unsavedFiles: localUnsaved.length,
                summary: localOutcome.summary,
              },
            });
            return localOutcome;
          }
        }
      }

      const outcome = await installHostUpdateAndRestart({ confirmed });
      if (outcome.kind === "needs_confirmation") {
        const mergedUnsaved =
          outcome.summary.unsavedFiles.length > 0
            ? outcome.summary.unsavedFiles
            : localUnsaved;
        const mergedSummary: RuntimeExitSummary = {
          ...outcome.summary,
          unsavedFiles: mergedUnsaved,
        };
        const mergedOutcome: DesktopUpdateInstallOutcome = {
          ...outcome,
          unsavedFiles: mergedUnsaved.length,
          summary: mergedSummary,
        };
        set({
          actionPending: false,
          dialogOpen: true,
          pendingInstallConfirmation: {
            activeTurns: mergedOutcome.activeTurns,
            pendingApprovals: mergedOutcome.pendingApprovals,
            unsavedFiles: mergedOutcome.unsavedFiles,
            summary: mergedSummary,
          },
        });
        return mergedOutcome;
      }

      if (!isUpdateDialogLocked(outcome.state.status)) {
        releaseExitSettlingLock();
      }
      set({
        hydrated: true,
        state: outcome.state,
        actionPending: false,
        savingUnsaved: false,
        pendingInstallConfirmation: null,
      });
      return outcome;
    } catch (error) {
      releaseExitSettlingLock();
      const fallback: DesktopUpdateState = {
        ...get().state,
        message: extractErrorMessage(error) || null,
        errorContext: "install",
        canRetry: true,
      };
      set({
        state: fallback,
        actionPending: false,
        savingUnsaved: false,
        pendingInstallConfirmation: null,
      });
      return { kind: "failed", state: fallback };
    }
  },

  // Saves all unsaved editor buffers across every workspace before restarting; aborts update and jumps to offending tab on first conflict/error.
  saveAllAndInstallUpdate: async (overrides) => {
    if (get().actionPending) {
      return { kind: "failed", state: get().state };
    }

    set({ actionPending: true, savingUnsaved: true });
    try {
      const barrierOutcome = await runSaveAndContinueBarrier({
        scope: { kind: "all" },
        editorStore: overrides?.editorStore,
        syncUnsavedFn: overrides?.syncUnsavedFn,
        syncAfterProceed: false,
        onBeforeFocusFailure: () => {
          set({
            actionPending: false,
            savingUnsaved: false,
            pendingInstallConfirmation: null,
            dialogOpen: false,
          });
        },
        onBeforeProceed: () => {
          set({ actionPending: false, savingUnsaved: false });
        },
        onProceed: () => get().installUpdateAndRestart(true, overrides),
      });

      if (barrierOutcome.status === "aborted") {
        return {
          kind: "aborted",
          failedTab: barrierOutcome.failedTab,
          outcome: barrierOutcome.outcome,
        };
      }

      return barrierOutcome.value;
    } catch (error) {
      set({ actionPending: false, savingUnsaved: false });
      throw error;
    }
  },

  // Discards all unsaved editor buffers across every workspace, clears host barrier state, and restarts to install the verified update.
  discardUnsavedAndInstallUpdate: async (overrides) => {
    if (get().actionPending) {
      return { kind: "failed", state: get().state };
    }
    set({ actionPending: true });
    try {
      return await runDiscardAndContinueBarrier({
        scope: { kind: "all" },
        editorStore: overrides?.editorStore,
        syncUnsavedFn: overrides?.syncUnsavedFn,
        onBeforeProceed: () => {
          set({ actionPending: false });
        },
        onProceed: () => get().installUpdateAndRestart(true, overrides),
      });
    } catch (error) {
      set({ actionPending: false });
      throw error;
    }
  },

  // Opens or closes the update status modal while keeping it locked during active host settlement/install or batch saving.
  setDialogOpen: (open) =>
    set((prev) => {
      if (
        !open &&
        (isUpdateDialogLocked(prev.state.status) || prev.savingUnsaved)
      ) {
        return prev;
      }
      return {
        dialogOpen: open,
        pendingInstallConfirmation: open
          ? prev.pendingInstallConfirmation
          : null,
      };
    }),

  // Dismisses the inline safe-exit confirmation step and returns to the normal ready-to-install dialog state.
  clearPendingInstallConfirmation: () =>
    set({ pendingInstallConfirmation: null }),

  // Closes the update confirmation modal completely so the user returns directly to editing unsaved files.
  returnToEditing: () =>
    set((prev) => {
      if (isUpdateDialogLocked(prev.state.status) || prev.savingUnsaved) {
        return prev;
      }
      return {
        dialogOpen: false,
        pendingInstallConfirmation: null,
      };
    }),
}));
