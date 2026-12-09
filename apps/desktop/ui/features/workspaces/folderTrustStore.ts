/**
 * Ephemeral in-memory confirmation queue for the Layer 1 "Trust this folder?" modal.
 * Strictly non-persistent: confirming only unblocks the single in-flight workspace registration
 * and NEVER persists folder trust or authorizes workspace extensions.
 */
import { create } from "zustand";

export interface PendingFolderTrustRequest {
  path: string;
  resolve: (trusted: boolean) => void;
}

interface FolderTrustStoreState {
  pending: PendingFolderTrustRequest | null;
  requestConfirmation: (path: string) => Promise<boolean>;
  respond: (trusted: boolean) => void;
  reset: () => void;
}

// Holds at most one in-flight folder-trust confirmation prompt in memory only.
export const useFolderTrustStore = create<FolderTrustStoreState>(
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

// Opens the Layer 1 "Trust this folder?" modal and resolves with true only on explicit confirm.
export function requestFolderTrustConfirmation(path: string): Promise<boolean> {
  return useFolderTrustStore.getState().requestConfirmation(path);
}
