/**
 * Authoritative desktop exit prompt, settlement state, and bounded startup recovery acknowledgements.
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
import { extractErrorMessage } from "@/i18n";
import { appToast, useDialogStore } from "@/state";

export const MAX_DISMISSED_RECOVERY_IDS = 200;

export interface ExitActionOverrides {
  confirmHostExitFn?: () => Promise<void>;
  cancelHostExitFn?: () => Promise<void>;
}

interface LifecycleState {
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
  cancelExit: (
    overrides?: Pick<ExitActionOverrides, "cancelHostExitFn">,
  ) => Promise<void>;
  confirmExit: (
    overrides?: Pick<ExitActionOverrides, "confirmHostExitFn">,
  ) => Promise<void>;
  dismissRecoveryTurn: (turnId: string) => void;
}

// Creates desktop lifecycle state and delegates shutdown settlement to the native host.
export const useLifecycleStore = create<LifecycleState>((set, get) => ({
  exitPrompt: null,
  exitSettling: false,
  reconciledTurns: [],
  dismissedRecoveryOrder: [],
  dismissedRecoveryTurnIds: {},
  loadStartupRecovery: async () => {
    try {
      set({ reconciledTurns: await getStartupRecovery() });
    } catch (error) {
      const message = extractErrorMessage(error);
      if (message) appToast.error(message);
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
  openExitPrompt: (exitPrompt) =>
    set({ exitPrompt, exitSettling: exitPrompt.shuttingDown }),
  markExitSettling: () =>
    set((state) => ({
      exitSettling: true,
      exitPrompt: state.exitPrompt
        ? { ...state.exitPrompt, shuttingDown: true }
        : null,
    })),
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
      const message = extractErrorMessage(error);
      if (message) appToast.error(message);
    }
  },
  confirmExit: async (overrides) => {
    if (get().exitSettling) return;
    get().markExitSettling();
    try {
      await (overrides?.confirmHostExitFn ?? confirmAppExit)();
    } catch (error) {
      get().clearExitSettling();
      const message = extractErrorMessage(error);
      if (message) appToast.error(message);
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
