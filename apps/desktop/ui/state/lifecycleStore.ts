/**
 * Authoritative desktop exit prompt, settlement state, and bounded startup recovery acknowledgements.
 * Lives in `ui/state/` so shell, threads, and updater share lifecycle state without cross-feature imports.
 */
import type { ReconciledTurn, RuntimeExitSummary } from "@pamu/contracts";
import { create } from "zustand";
import {
  cancelAppExit,
  confirmAppExit,
  getStartupRecovery,
  subscribeExitPrompt,
  subscribeExitSettling,
} from "@/agent/shell";
import { useDialogStore } from "./dialogStore";
import { useDraftStore } from "./draftStore";
import { appToast } from "./toast";

export const MAX_DISMISSED_RECOVERY_IDS = 200;

export interface ExitActionOverrides {
  confirmHostExitFn?: () => Promise<void>;
  cancelHostExitFn?: () => Promise<void>;
}

interface LifecycleStoreState {
  exitPrompt: RuntimeExitSummary | null;
  exitSettling: boolean;
  reconciledTurns: ReconciledTurn[];
  dismissedRecoveryOrder: string[];
  dismissedRecoveryTurnIds: Record<string, true>;
  loadStartupRecovery: () => Promise<void>;
  subscribe: () => Promise<() => void>;
  openExitPrompt: (summary: RuntimeExitSummary) => void;
  markExitSettling: () => void;
  clearExitSettling: () => void;
  cancelExit: (overrides?: ExitActionOverrides) => Promise<void>;
  confirmExit: (overrides?: ExitActionOverrides) => Promise<void>;
  dismissRecoveryTurn: (turnId: string) => void;
}

export const useLifecycleStore = create<LifecycleStoreState>((set, get) => ({
  exitPrompt: null,
  exitSettling: false,
  reconciledTurns: [],
  dismissedRecoveryOrder: [],
  dismissedRecoveryTurnIds: {},
  loadStartupRecovery: async () => {
    try {
      set({ reconciledTurns: await getStartupRecovery() });
    } catch (error) {
      appToast.errorFromUnknown(error, "errors.loadSettingsFailed");
    }
  },
  subscribe: async () => {
    let active = true;
    const unlisteners = await Promise.all([
      subscribeExitPrompt((summary) => {
        if (active) get().openExitPrompt(summary);
      }),
      subscribeExitSettling(() => {
        if (active) get().markExitSettling();
      }),
    ]);
    return () => {
      active = false;
      for (const dispose of unlisteners) dispose();
    };
  },
  openExitPrompt: (exitPrompt) => {
    void useDraftStore.getState().flushAllPendingDrafts();
    set({ exitPrompt, exitSettling: exitPrompt.shuttingDown });
  },
  markExitSettling: () => {
    void useDraftStore.getState().flushAllPendingDrafts();
    set((state) => ({
      exitSettling: true,
      exitPrompt: state.exitPrompt
        ? { ...state.exitPrompt, shuttingDown: true }
        : null,
    }));
  },
  clearExitSettling: () =>
    set((state) => ({
      exitSettling: false,
      exitPrompt: state.exitPrompt
        ? { ...state.exitPrompt, shuttingDown: false }
        : null,
    })),
  cancelExit: async (overrides) => {
    if (get().exitSettling) return;
    try {
      await (overrides?.cancelHostExitFn ?? cancelAppExit)();
      set({ exitPrompt: null });
    } catch (error) {
      appToast.errorFromUnknown(error, "errors.saveSettingsFailed");
    }
  },
  confirmExit: async (overrides) => {
    if (get().exitSettling) return;
    set((state) => ({
      exitSettling: true,
      exitPrompt: state.exitPrompt
        ? { ...state.exitPrompt, shuttingDown: true }
        : null,
    }));
    try {
      await useDraftStore.getState().flushAllPendingDrafts();
      await (overrides?.confirmHostExitFn ?? confirmAppExit)();
    } catch (error) {
      get().clearExitSettling();
      appToast.errorFromUnknown(error, "errors.saveSettingsFailed");
    }
  },
  dismissRecoveryTurn: (turnId) =>
    set((state) => {
      if (state.dismissedRecoveryTurnIds[turnId]) return state;
      const nextOrder = [...state.dismissedRecoveryOrder, turnId];
      const nextMap: Record<string, true> = {
        ...state.dismissedRecoveryTurnIds,
        [turnId]: true,
      };
      if (nextOrder.length > MAX_DISMISSED_RECOVERY_IDS) {
        const oldest = nextOrder[0];
        nextOrder.shift();
        delete nextMap[oldest];
      }
      return {
        dismissedRecoveryOrder: nextOrder,
        dismissedRecoveryTurnIds: nextMap,
      };
    }),
}));

useLifecycleStore.subscribe((state) => {
  useDialogStore
    .getState()
    .setModalScope("exit-confirm-dialog", state.exitPrompt !== null);
});
