/**
 * Dedicated Zustand store tracking desktop exit confirmation, unsaved-buffer settlement,
 * settling lock state, and startup recovery reconciliation.
 * Keeps lifecycle state bounded, registers its exit-settling releaser with `continuationBarrier.ts`,
 * and delegates save/discard exit barriers without reverse dependencies from other feature stores.
 */

import type {
  ReconciledTurn,
  RuntimeExitSummary,
  UnsavedFileBufferSummary,
} from "@pamu/contracts";
import { create, type StoreApi, type UseBoundStore } from "zustand";
import {
  cancelAppExit,
  confirmAppExit,
  getStartupRecovery,
  subscribeExitPrompt,
  subscribeExitSettling,
} from "@/agent/shell";
import type { WorkspaceFileEditorStoreState } from "@/features/workspace-pane/file-editor";
import {
  type FailedSaveOutcome,
  type FailedSaveTabTarget,
  registerExitSettlingReleaser,
  runDiscardAndContinueBarrier,
  runSaveAndContinueBarrier,
} from "./continuationBarrier";

/** Maximum number of dismissed recovery turn IDs retained in memory during one run. */
export const MAX_DISMISSED_RECOVERY_IDS = 200;

export interface ExitActionOverrides {
  editorStore?: UseBoundStore<StoreApi<WorkspaceFileEditorStoreState>>;
  syncUnsavedFn?: (files: UnsavedFileBufferSummary[]) => Promise<void>;
  confirmHostExitFn?: () => Promise<void>;
  cancelHostExitFn?: () => Promise<void>;
}

export type SaveAllAndExitOutcome =
  | { ok: true }
  | { ok: false; aborted: false }
  | {
      ok: false;
      aborted: true;
      failedTab: FailedSaveTabTarget;
      outcome: FailedSaveOutcome;
    };

interface LifecycleState {
  exitPrompt: RuntimeExitSummary | null;
  exitSettling: boolean;
  exitSaving: boolean;
  reconciledTurns: ReconciledTurn[];
  dismissedRecoveryOrder: string[];
  dismissedRecoveryTurnIds: Record<string, true>;
  loadStartupRecovery: () => Promise<void>;
  subscribe: () => Promise<() => void>;
  openExitPrompt: (summary: RuntimeExitSummary) => void;
  markExitSettling: () => void;
  clearExitSettling: () => void;
  cancelExit: (
    overrides?: Pick<ExitActionOverrides, "cancelHostExitFn">,
  ) => Promise<void>;
  confirmExit: (
    overrides?: Pick<ExitActionOverrides, "confirmHostExitFn">,
  ) => Promise<void>;
  saveAllAndExit: (
    overrides?: ExitActionOverrides,
  ) => Promise<SaveAllAndExitOutcome>;
  discardUnsavedAndExit: (
    overrides?: Pick<
      ExitActionOverrides,
      "editorStore" | "syncUnsavedFn" | "confirmHostExitFn"
    >,
  ) => Promise<void>;
  dismissRecoveryTurn: (turnId: string) => void;
}

// Zustand store managing exit confirmation prompts, unsaved buffer exit settlement, and post-restart recovery notices.
export const useLifecycleStore = create<LifecycleState>((set, get) => ({
  exitPrompt: null,
  exitSettling: false,
  exitSaving: false,
  reconciledTurns: [],
  dismissedRecoveryOrder: [],
  dismissedRecoveryTurnIds: {},

  // Hydrates startup reconciled turns once after the desktop host opens SQLite.
  loadStartupRecovery: async () => {
    try {
      const reconciledTurns = await getStartupRecovery();
      set({ reconciledTurns });
    } catch {
      set({ reconciledTurns: [] });
    }
  },

  // Subscribes to desktop host exit confirmation and settling lifecycle events with disposal race safety.
  subscribe: async () => {
    let active = true;
    const results = await Promise.allSettled([
      subscribeExitPrompt((summary) => {
        if (active) get().openExitPrompt(summary);
      }),
      subscribeExitSettling(() => {
        if (active) get().markExitSettling();
      }),
    ]);
    const unlisteners = results
      .filter(
        (result): result is PromiseFulfilledResult<() => void> =>
          result.status === "fulfilled",
      )
      .map((result) => result.value);
    return () => {
      active = false;
      for (const dispose of unlisteners) dispose();
    };
  },

  // Opens the exit confirmation modal with the host-reported active turns, pending interactions, and unsaved files.
  openExitPrompt: (summary) =>
    set((state) => ({
      exitPrompt: summary,
      exitSettling: state.exitSettling || summary.shuttingDown,
    })),

  // Locks controls during shutdown without opening an empty modal when exiting while idle.
  markExitSettling: () =>
    set((state) => ({
      exitSettling: true,
      exitSaving: false,
      exitPrompt: state.exitPrompt
        ? { ...state.exitPrompt, shuttingDown: true }
        : null,
    })),

  // Releases settling lock when a recoverable installer handoff fails before process termination.
  clearExitSettling: () =>
    set((state) => ({
      exitSettling: false,
      exitSaving: false,
      exitPrompt: state.exitPrompt
        ? { ...state.exitPrompt, shuttingDown: false }
        : null,
    })),

  // Dismisses the exit confirmation prompt and resets host exit state if shutdown or batch saving has not started.
  cancelExit: async (overrides) => {
    if (get().exitSettling || get().exitSaving) return;
    set({ exitPrompt: null });
    const cancelHost = overrides?.cancelHostExitFn ?? cancelAppExit;
    await cancelHost().catch(() => {});
  },

  // Confirms desktop exit, locks UI controls, and triggers bounded 15-second host settlement.
  confirmExit: async (overrides) => {
    if (get().exitSettling) return;
    set((state) => ({
      exitSettling: true,
      exitSaving: false,
      exitPrompt: state.exitPrompt
        ? { ...state.exitPrompt, shuttingDown: true }
        : {
            shuttingDown: true,
            activeTurns: [],
            pendingInteractions: [],
            unsavedFiles: [],
            activeWorktreeCreations: [],
            activeCheckpointRestores: [],
            activeGitDeliveries: [],
            activeCompactions: [],
          },
    }));
    const confirmHost = overrides?.confirmHostExitFn ?? confirmAppExit;
    await confirmHost().catch(() => {});
  },

  // Saves all unsaved editor buffers sequentially across all workspaces; aborts exit and focuses offending tab on first error/conflict.
  saveAllAndExit: async (overrides) => {
    if (get().exitSettling || get().exitSaving) {
      return { ok: false, aborted: false };
    }
    const cancelHost = overrides?.cancelHostExitFn ?? cancelAppExit;

    set({ exitSaving: true });
    try {
      const barrierOutcome = await runSaveAndContinueBarrier({
        scope: { kind: "all" },
        editorStore: overrides?.editorStore,
        syncUnsavedFn: overrides?.syncUnsavedFn,
        syncAfterProceed: false,
        onBeforeFocusFailure: async () => {
          set({ exitSaving: false, exitPrompt: null });
          await cancelHost().catch(() => {});
        },
        onBeforeProceed: () => {
          set({ exitSaving: false });
        },
        onProceed: () =>
          get().confirmExit({
            confirmHostExitFn: overrides?.confirmHostExitFn,
          }),
      });

      if (barrierOutcome.status === "aborted") {
        return {
          ok: false,
          aborted: true,
          failedTab: barrierOutcome.failedTab,
          outcome: barrierOutcome.outcome,
        };
      }

      return { ok: true };
    } finally {
      if (get().exitSaving) {
        set({ exitSaving: false });
      }
    }
  },

  // Discards all unsaved editor buffers across every workspace, clears host barrier state, and confirms desktop exit.
  discardUnsavedAndExit: async (overrides) => {
    if (get().exitSettling || get().exitSaving) return;
    await runDiscardAndContinueBarrier({
      scope: { kind: "all" },
      editorStore: overrides?.editorStore,
      syncUnsavedFn: overrides?.syncUnsavedFn,
      onProceed: () =>
        get().confirmExit({
          confirmHostExitFn: overrides?.confirmHostExitFn,
        }),
    });
  },

  // Marks one interrupted recovery turn as acknowledged so its banner stays closed within this run.
  dismissRecoveryTurn: (turnId) =>
    set((state) => {
      if (state.dismissedRecoveryTurnIds[turnId]) return state;
      const nextOrder = [...state.dismissedRecoveryOrder, turnId];
      const nextMap: Record<string, true> = {
        ...state.dismissedRecoveryTurnIds,
        [turnId]: true,
      };
      while (nextOrder.length > MAX_DISMISSED_RECOVERY_IDS) {
        const evicted = nextOrder.shift();
        if (evicted) delete nextMap[evicted];
      }
      return {
        dismissedRecoveryOrder: nextOrder,
        dismissedRecoveryTurnIds: nextMap,
      };
    }),
}));

// Register the settling-lock releaser on module load so updater recovery never imports lifecycleStore directly.
registerExitSettlingReleaser(() => {
  useLifecycleStore.getState().clearExitSettling();
});
