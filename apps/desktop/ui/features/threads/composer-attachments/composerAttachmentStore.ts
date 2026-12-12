/**
 * Pure in-memory Zustand store managing per-scope staged composer attachments with concurrency-2 scheduling,
 * cancellation cleanup, one-click retry, bounded 64-scope LRU retention, and Home-to-Thread failure handoff.
 */

import type { TurnAttachmentSource } from "@pamu/contracts";
import { create } from "zustand";
import { cancelStagedAttachment, stageAttachment } from "@/agent/client";
import { extractErrorMessage, type TranslationKey } from "@/i18n";
import { MAX_CACHED_THREADS, upsertLruRecord } from "@/lib/utils";
import { useDraftStore } from "@/state";
import {
  basenameFromPath,
  type ComposerAttachmentItem,
  createPastedTextFilename,
  inferTentativeMime,
  MAX_STAGING_CONCURRENCY_PER_SCOPE,
  MAX_TURN_ATTACHMENTS,
  MAX_TURN_ATTACHMENTS_TOTAL_BYTES,
  utf8ByteLength,
} from "./attachmentModel";

export const HOME_ATTACHMENT_SCOPE = "home";

interface ComposerAttachmentStoreState {
  scopes: Record<string, ComposerAttachmentItem[]>;
  scopeOrder: string[];
  scopeErrors: Record<string, TranslationKey | null>;
  enqueueLocalPaths: (
    scopeKey: string,
    paths: readonly string[],
    source: TurnAttachmentSource,
  ) => void;
  enqueueInlineFile: (
    scopeKey: string,
    payload: {
      fileName: string;
      mimeType: string;
      dataBase64: string;
      sizeBytes: number;
      source: TurnAttachmentSource;
      previewUrl?: string | null;
    },
  ) => void;
  enqueueOversizedText: (scopeKey: string, text: string) => void;
  removeAttachment: (scopeKey: string, id: string) => void;
  retryAttachment: (scopeKey: string, id: string) => void;
  clearScope: (scopeKey: string, options?: { cancelRemote?: boolean }) => void;
  handoffScope: (fromScope: string, toScope: string) => void;
  setScopeError: (scopeKey: string, error: TranslationKey | null) => void;
  resetAll: () => void;
}

let nextAttachmentOrder = 1;
const activeStagingByScope = new Map<string, Set<string>>();
const cancelledItemIds = new Set<string>();

// Returns the active in-flight item ID set for one scope.
function activeSetForScope(scopeKey: string): Set<string> {
  let set = activeStagingByScope.get(scopeKey);
  if (!set) {
    set = new Set();
    activeStagingByScope.set(scopeKey, set);
  }
  return set;
}

// Deletes empty scope entries from `activeStagingByScope` so finished scopes never accumulate.
function releaseScopeIfIdle(scopeKey: string): void {
  const activeSet = activeStagingByScope.get(scopeKey);
  if (activeSet && activeSet.size === 0) {
    activeStagingByScope.delete(scopeKey);
  }
}

// Reports the current number of scopes with active in-flight staging (exposed for upper-bound tests).
export function getActiveStagingScopeCount(): number {
  return activeStagingByScope.size;
}

// Sets or deletes a scope error entry while keeping `scopeErrors` bounded to MAX_CACHED_THREADS.
function withBoundedScopeError(
  scopeErrors: Record<string, TranslationKey | null>,
  scopeKey: string,
  error: TranslationKey | null,
): Record<string, TranslationKey | null> {
  const next = { ...scopeErrors };
  if (error === null) {
    delete next[scopeKey];
    return next;
  }
  delete next[scopeKey];
  next[scopeKey] = error;
  const keys = Object.keys(next);
  while (keys.length > MAX_CACHED_THREADS) {
    const oldest = keys.shift();
    if (oldest === undefined || oldest === scopeKey) break;
    delete next[oldest];
  }
  return next;
}

// Updates one scope's attachment list inside the bounded LRU map and prunes errors for evicted scopes.
function writeScopeItems(
  state: ComposerAttachmentStoreState,
  scopeKey: string,
  nextItems: ComposerAttachmentItem[],
): Pick<ComposerAttachmentStoreState, "scopes" | "scopeOrder" | "scopeErrors"> {
  if (nextItems.length === 0) {
    const nextScopes = { ...state.scopes };
    delete nextScopes[scopeKey];
    return {
      scopes: nextScopes,
      scopeOrder: state.scopeOrder.filter((key) => key !== scopeKey),
      scopeErrors: state.scopeErrors,
    };
  }
  const { record, order } = upsertLruRecord(
    state.scopes,
    state.scopeOrder,
    scopeKey,
    nextItems,
    scopeKey,
    MAX_CACHED_THREADS,
  );
  // Prune any scope error entries belonging to scopes evicted by the LRU cap.
  let nextErrors = state.scopeErrors;
  let pruned = false;
  for (const prevKey of Object.keys(state.scopes)) {
    if (!(prevKey in record) && prevKey in nextErrors) {
      if (!pruned) {
        nextErrors = { ...nextErrors };
        pruned = true;
      }
      delete nextErrors[prevKey];
    }
  }
  return { scopes: record, scopeOrder: order, scopeErrors: nextErrors };
}

// Pumps queued attachment staging items for `scopeKey` while respecting concurrency <= 2.
function pumpScopeQueue(scopeKey: string): void {
  const activeSet = activeSetForScope(scopeKey);
  while (activeSet.size < MAX_STAGING_CONCURRENCY_PER_SCOPE) {
    const current =
      useComposerAttachmentStore.getState().scopes[scopeKey] ?? [];
    const nextQueued = current.find(
      (item) => item.status === "queued" && !activeSet.has(item.id),
    );
    if (!nextQueued) break;

    activeSet.add(nextQueued.id);
    useComposerAttachmentStore.setState((state) => {
      const list = state.scopes[scopeKey] ?? [];
      const updated = list.map((item) =>
        item.id === nextQueued.id
          ? { ...item, status: "staging" as const, error: null }
          : item,
      );
      return writeScopeItems(state, scopeKey, updated);
    });

    void (async () => {
      try {
        const staged = await stageAttachment({
          scopeKey,
          stagingId: nextQueued.stagedId,
          input: nextQueued.retryInput,
        });
        if (cancelledItemIds.has(nextQueued.id)) {
          cancelledItemIds.delete(nextQueued.id);
          void cancelStagedAttachment(staged.id).catch(() => {});
          return;
        }
        useComposerAttachmentStore.setState((state) => {
          const list = state.scopes[scopeKey] ?? [];
          if (!list.some((item) => item.id === nextQueued.id)) return state;
          const updated = list.map((item) =>
            item.id === nextQueued.id
              ? {
                  ...item,
                  stagedId: staged.id,
                  fileName: staged.fileName,
                  mimeType: staged.mimeType,
                  sizeBytes: staged.sizeBytes,
                  thumbnailDataUrl:
                    staged.thumbnailDataUrl ?? item.thumbnailDataUrl,
                  status: "ready" as const,
                  error: null,
                }
              : item,
          );
          const totalBytes = updated.reduce(
            (sum, item) => sum + item.sizeBytes,
            0,
          );
          const nextError =
            totalBytes > MAX_TURN_ATTACHMENTS_TOTAL_BYTES
              ? "attachments.sizeLimitExceeded"
              : (state.scopeErrors[scopeKey] ?? null);
          const written = writeScopeItems(state, scopeKey, updated);
          return {
            ...written,
            scopeErrors: withBoundedScopeError(
              written.scopeErrors,
              scopeKey,
              nextError,
            ),
          };
        });
      } catch (error) {
        if (cancelledItemIds.has(nextQueued.id)) {
          cancelledItemIds.delete(nextQueued.id);
          return;
        }
        const message = extractErrorMessage(error) ?? "附件接入失败，请重试";
        useComposerAttachmentStore.setState((state) => {
          const list = state.scopes[scopeKey] ?? [];
          if (!list.some((item) => item.id === nextQueued.id)) return state;
          const updated = list.map((item) =>
            item.id === nextQueued.id
              ? { ...item, status: "failed" as const, error: message }
              : item,
          );
          return writeScopeItems(state, scopeKey, updated);
        });
      } finally {
        activeSet.delete(nextQueued.id);
        pumpScopeQueue(scopeKey);
        releaseScopeIfIdle(scopeKey);
      }
    })();
  }
  releaseScopeIfIdle(scopeKey);
}

/** Shared pure in-memory store holding staged composer attachments across Home and open threads. */
export const useComposerAttachmentStore = create<ComposerAttachmentStoreState>(
  (set, get) => ({
    scopes: {},
    scopeOrder: [],
    scopeErrors: {},

    // Appends local file paths from native file picker or OS drag-drop and starts bounded staging.
    enqueueLocalPaths: (scopeKey, paths, source) => {
      const cleaned = paths.map((p) => p.trim()).filter(Boolean);
      if (cleaned.length === 0) return;

      const existing = get().scopes[scopeKey] ?? [];
      const remainingSlots = MAX_TURN_ATTACHMENTS - existing.length;
      if (remainingSlots <= 0) {
        set((state) => ({
          scopeErrors: withBoundedScopeError(
            state.scopeErrors,
            scopeKey,
            "attachments.countLimitExceeded",
          ),
        }));
        return;
      }

      const accepted = cleaned.slice(0, remainingSlots);
      const overflowed = cleaned.length > remainingSlots;
      const added: ComposerAttachmentItem[] = accepted.map((filePath) => {
        const id = crypto.randomUUID();
        const fileName = basenameFromPath(filePath);
        return {
          id,
          stagedId: `pending-${id}`,
          fileName,
          mimeType: inferTentativeMime(fileName),
          sizeBytes: 0,
          source,
          status: "queued",
          error: null,
          thumbnailDataUrl: null,
          retryInput: { kind: "localFile", path: filePath, source },
          order: nextAttachmentOrder++,
        };
      });

      set((state) => {
        const written = writeScopeItems(state, scopeKey, [
          ...existing,
          ...added,
        ]);
        return {
          ...written,
          scopeErrors: withBoundedScopeError(
            written.scopeErrors,
            scopeKey,
            overflowed ? "attachments.countLimitExceeded" : null,
          ),
        };
      });
      pumpScopeQueue(scopeKey);
    },

    // Appends an inline clipboard/dropped file payload (e.g. screenshot PNG) and stages it in Rust.
    enqueueInlineFile: (scopeKey, payload) => {
      const existing = get().scopes[scopeKey] ?? [];
      if (existing.length >= MAX_TURN_ATTACHMENTS) {
        set((state) => ({
          scopeErrors: withBoundedScopeError(
            state.scopeErrors,
            scopeKey,
            "attachments.countLimitExceeded",
          ),
        }));
        return;
      }
      const existingBytes = existing.reduce(
        (sum, item) => sum + item.sizeBytes,
        0,
      );
      if (
        existingBytes + payload.sizeBytes >
        MAX_TURN_ATTACHMENTS_TOTAL_BYTES
      ) {
        set((state) => ({
          scopeErrors: withBoundedScopeError(
            state.scopeErrors,
            scopeKey,
            "attachments.sizeLimitExceeded",
          ),
        }));
        return;
      }

      const id = crypto.randomUUID();
      const item: ComposerAttachmentItem = {
        id,
        stagedId: `pending-${id}`,
        fileName: payload.fileName,
        mimeType: payload.mimeType || inferTentativeMime(payload.fileName),
        sizeBytes: payload.sizeBytes,
        source: payload.source,
        status: "queued",
        error: null,
        thumbnailDataUrl: payload.previewUrl ?? null,
        retryInput: {
          kind: "inlineBytes",
          fileName: payload.fileName,
          mimeType: payload.mimeType || null,
          dataBase64: payload.dataBase64,
          source: payload.source,
        },
        order: nextAttachmentOrder++,
      };

      set((state) => {
        const written = writeScopeItems(state, scopeKey, [...existing, item]);
        return {
          ...written,
          scopeErrors: withBoundedScopeError(
            written.scopeErrors,
            scopeKey,
            null,
          ),
        };
      });
      pumpScopeQueue(scopeKey);
    },

    // Converts oversized (>= 15 KiB) pasted plain text into a `.txt` attachment item and stages it.
    enqueueOversizedText: (scopeKey, text) => {
      const existing = get().scopes[scopeKey] ?? [];
      if (existing.length >= MAX_TURN_ATTACHMENTS) {
        set((state) => ({
          scopeErrors: withBoundedScopeError(
            state.scopeErrors,
            scopeKey,
            "attachments.countLimitExceeded",
          ),
        }));
        return;
      }
      const sizeBytes = utf8ByteLength(text);
      const existingBytes = existing.reduce(
        (sum, item) => sum + item.sizeBytes,
        0,
      );
      if (existingBytes + sizeBytes > MAX_TURN_ATTACHMENTS_TOTAL_BYTES) {
        set((state) => ({
          scopeErrors: withBoundedScopeError(
            state.scopeErrors,
            scopeKey,
            "attachments.sizeLimitExceeded",
          ),
        }));
        return;
      }

      const id = crypto.randomUUID();
      const fileName = createPastedTextFilename();
      const item: ComposerAttachmentItem = {
        id,
        stagedId: `pending-${id}`,
        fileName,
        mimeType: "text/plain",
        sizeBytes,
        source: "oversized_text",
        status: "queued",
        error: null,
        thumbnailDataUrl: null,
        retryInput: {
          kind: "text",
          fileName,
          text,
          source: "oversized_text",
        },
        order: nextAttachmentOrder++,
      };

      set((state) => {
        const written = writeScopeItems(state, scopeKey, [...existing, item]);
        return {
          ...written,
          scopeErrors: withBoundedScopeError(
            written.scopeErrors,
            scopeKey,
            null,
          ),
        };
      });
      pumpScopeQueue(scopeKey);
    },

    // Immediately removes an attachment from the composer, aborts in-flight staging, and deletes staged disk files.
    removeAttachment: (scopeKey, id) => {
      const existing = get().scopes[scopeKey] ?? [];
      const target = existing.find((item) => item.id === id);
      if (!target) return;

      if (target.status === "queued" || target.status === "staging") {
        cancelledItemIds.add(id);
      }
      void cancelStagedAttachment(target.stagedId).catch(() => {});

      const remaining = existing.filter((item) => item.id !== id);
      const totalBytes = remaining.reduce(
        (sum, item) => sum + item.sizeBytes,
        0,
      );
      set((state) => {
        const currentError = state.scopeErrors[scopeKey];
        const clearLimitError =
          (currentError === "attachments.countLimitExceeded" &&
            remaining.length < MAX_TURN_ATTACHMENTS) ||
          (currentError === "attachments.sizeLimitExceeded" &&
            totalBytes <= MAX_TURN_ATTACHMENTS_TOTAL_BYTES);
        const written = writeScopeItems(state, scopeKey, remaining);
        return {
          ...written,
          scopeErrors: clearLimitError
            ? withBoundedScopeError(written.scopeErrors, scopeKey, null)
            : written.scopeErrors,
        };
      });
    },

    // Resets a failed attachment back to queued and restarts its staging job in place.
    retryAttachment: (scopeKey, id) => {
      const existing = get().scopes[scopeKey] ?? [];
      if (!existing.some((item) => item.id === id)) return;
      cancelledItemIds.delete(id);
      set((state) => {
        const list = state.scopes[scopeKey] ?? [];
        const updated = list.map((item) =>
          item.id === id
            ? { ...item, status: "queued" as const, error: null }
            : item,
        );
        return writeScopeItems(state, scopeKey, updated);
      });
      pumpScopeQueue(scopeKey);
    },

    // Clears one scope's attachments (optionally deleting unsubmitted staged files on disk).
    clearScope: (scopeKey, options) => {
      const existing = get().scopes[scopeKey] ?? [];
      if (options?.cancelRemote) {
        for (const item of existing) {
          if (item.status === "queued" || item.status === "staging") {
            cancelledItemIds.add(item.id);
          }
          void cancelStagedAttachment(item.stagedId).catch(() => {});
        }
      }
      set((state) => {
        const nextErrors = { ...state.scopeErrors };
        delete nextErrors[scopeKey];
        return {
          ...writeScopeItems(state, scopeKey, []),
          scopeErrors: nextErrors,
        };
      });
    },

    // Transfers staged attachments from one scope (e.g. Home) to a thread scope on failed first-turn handoff.
    handoffScope: (fromScope, toScope) => {
      const sourceItems = get().scopes[fromScope];
      if (!sourceItems || sourceItems.length === 0) return;
      set((state) => {
        const cleared = writeScopeItems(state, fromScope, []);
        const nextState = { ...state, ...cleared };
        return writeScopeItems(nextState, toScope, sourceItems);
      });
    },

    // Sets or clears a scope-level validation/staging error banner while keeping scopeErrors bounded.
    setScopeError: (scopeKey, error) => {
      set((state) => ({
        scopeErrors: withBoundedScopeError(state.scopeErrors, scopeKey, error),
      }));
    },

    // Resets all scopes and active queues for unit test isolation.
    resetAll: () => {
      activeStagingByScope.clear();
      cancelledItemIds.clear();
      set({ scopes: {}, scopeOrder: [], scopeErrors: {} });
    },
  }),
);

// Automatically clears staged attachments whenever a thread's ephemeral draft state is purged.
useDraftStore.subscribe((state, prev) => {
  if (
    state.lastClearedThread &&
    state.lastClearedThread !== prev.lastClearedThread
  ) {
    useComposerAttachmentStore
      .getState()
      .clearScope(state.lastClearedThread.threadId, { cancelRemote: true });
  }
});
