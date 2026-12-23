/**
 * Ephemeral in-memory confirmation queue for the Layer 1 "Trust this workspace?" modal.
 * Strictly non-persistent: confirming only unblocks the single in-flight workspace registration
 * and NEVER persists workspace trust or authorizes workspace extensions.
 */
import { create } from "zustand";

export interface PendingWorkspaceTrustRequest {
  path: string;
  resolve: (trusted: boolean) => void;
}

interface WorkspaceTrustStoreState {
  pending: PendingWorkspaceTrustRequest | null;
  requestConfirmation: (path: string) => Promise<boolean>;
  respond: (trusted: boolean) => void;
  reset: () => void;
}

// Holds at most one in-flight workspace-trust confirmation prompt in memory only.
export const useWorkspaceTrustStore = create<WorkspaceTrustStoreState>(
  (set, get) => ({
    pending: null,
    requestConfirmation: (path: string) => {
      const existing = get().pending;
      if (existing) {
        existing.resolve(false);
      }
      return new Promise<boolean>((resolve) => {
        set({ pending: { path, resolve } });
      });
    },
    respond: (trusted: boolean) => {
      const current = get().pending;
      if (!current) return;
      set({ pending: null });
      current.resolve(trusted);
    },
    reset: () => {
      const current = get().pending;
      if (current) {
        set({ pending: null });
        current.resolve(false);
      }
    },
  }),
);

// Opens the Layer 1 "Trust this workspace?" modal and resolves with true only on explicit confirm.
export function requestWorkspaceTrustConfirmation(
  path: string,
): Promise<boolean> {
  return useWorkspaceTrustStore.getState().requestConfirmation(path);
}
