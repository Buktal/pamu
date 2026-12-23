/**
 * Ephemeral bounded Zustand store tracking per-workspace dismissed untrusted extension digests
 * so subsequent `.mcp.json` changes re-surface the Composer Extensions unread indicator.
 */

import { create } from "zustand";
import { upsertLruRecord } from "@/lib/utils";

/** Maximum distinct workspace/root scopes retaining dismissed untrusted extension digests in memory. */
export const MAX_DISMISSED_EXTENSION_DIGESTS = 64;

export interface ExtensionUnreadStoreState {
  dismissedDigestByScope: Record<string, string>;
  dismissedDigestOrder: string[];
  dismissUntrustedDigest: (scopeKey: string, digest: string) => void;
  isUntrustedDigestDismissed: (scopeKey: string, digest: string) => boolean;
  reset: () => void;
}

// Ephemeral bounded Zustand store tracking per-workspace dismissed `untrustedDigest` values so new `.mcp.json` edits re-surface the dot.
export const useExtensionUnreadStore = create<ExtensionUnreadStoreState>(
  (set, get) => ({
    dismissedDigestByScope: {},
    dismissedDigestOrder: [],
    dismissUntrustedDigest: (scopeKey, digest) => {
      if (!scopeKey || !digest) return;
      set((state) => {
        const next = upsertLruRecord(
          state.dismissedDigestByScope,
          state.dismissedDigestOrder,
          scopeKey,
          digest,
          null,
          MAX_DISMISSED_EXTENSION_DIGESTS,
        );
        return {
          dismissedDigestByScope: next.record,
          dismissedDigestOrder: next.order,
        };
      });
    },
    isUntrustedDigestDismissed: (scopeKey, digest) => {
      if (!scopeKey || !digest) return false;
      return get().dismissedDigestByScope[scopeKey] === digest;
    },
    reset: () => set({ dismissedDigestByScope: {}, dismissedDigestOrder: [] }),
  }),
);
