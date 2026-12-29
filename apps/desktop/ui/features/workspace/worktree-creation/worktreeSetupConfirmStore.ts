/**
 * Ephemeral in-memory confirmation queue for the lightweight Worktree Setup script prompt.
 * Captures user choice to run once, run and remember `auto_run_worktree_setup` for the workspace,
 * or skip execution without touching persistent state.
 */
import { create } from "zustand";

export interface WorktreeSetupConfirmRequest {
  workspaceId: string;
  workspaceName: string;
  command: string;
}

export interface WorktreeSetupConfirmDecision {
  run: boolean;
  rememberAutoRun: boolean;
}

interface PendingWorktreeSetupConfirm extends WorktreeSetupConfirmRequest {
  resolve: (decision: WorktreeSetupConfirmDecision) => void;
}

interface WorktreeSetupConfirmStoreState {
  pending: PendingWorktreeSetupConfirm | null;
  queue: PendingWorktreeSetupConfirm[];
  requestConfirmation: (
    request: WorktreeSetupConfirmRequest,
  ) => Promise<WorktreeSetupConfirmDecision>;
  respond: (decision: WorktreeSetupConfirmDecision) => void;
  reset: () => void;
}

const SKIP_DECISION: WorktreeSetupConfirmDecision = {
  run: false,
  rememberAutoRun: false,
};

// Holds queued in-flight worktree setup confirmation prompts in FIFO order, exposing the head as `pending`.
export const useWorktreeSetupConfirmStore =
  create<WorktreeSetupConfirmStoreState>((set, get) => ({
    pending: null,
    queue: [],
    requestConfirmation: (request) => {
      return new Promise<WorktreeSetupConfirmDecision>((resolve) => {
        set((state) => {
          const nextQueue = [...state.queue, { ...request, resolve }];
          return { queue: nextQueue, pending: nextQueue[0] ?? null };
        });
      });
    },
    respond: (decision) => {
      const [current, ...rest] = get().queue;
      if (!current) return;
      set({ queue: rest, pending: rest[0] ?? null });
      current.resolve(decision);
    },
    reset: () => {
      const pendingItems = get().queue;
      if (pendingItems.length === 0) return;
      set({ queue: [], pending: null });
      for (const item of pendingItems) {
        item.resolve(SKIP_DECISION);
      }
    },
  }));

// Opens the lightweight Worktree Setup confirmation modal and resolves the user's decision.
export function requestWorktreeSetupConfirmation(
  request: WorktreeSetupConfirmRequest,
): Promise<WorktreeSetupConfirmDecision> {
  return useWorktreeSetupConfirmStore.getState().requestConfirmation(request);
}
