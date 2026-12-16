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
  replaceScopeItems: (
    scopeKey: string,
    items: readonly ComposerAttachmentItem[],
    options?: { protectExistingStagedIds?: boolean },
  ) => void;
  handoffScope: (fromScope: string, toScope: string) => void;
  setScopeError: (scopeKey: string, error: TranslationKey | null) => void;
  resetAll: () => void;
}

let nextAttachmentOrder = 1;
const activeStagingByScope = new Map<string, Set<string>>();
const itemScopeMap = new Map<string, string>();
const cancelledItemIds = new Set<string>();
const protectedStagedIdsByScope = new Map<string, Set<string>>();

// Returns the active in-flight item ID set for one scope.
function activeSetForScope(scopeKey: string): Set<string> {
  let set = activeStagingByScope.get(scopeKey);
  if (!set) {
    set = new Set();
    activeStagingByScope.set(scopeKey, set);
  }
  return set;
}

interface EvictedScopeItem {
  scopeKey: string;
  item: ComposerAttachmentItem;
}

interface ScopeWriteResult {
  scopes: Record<string, ComposerAttachmentItem[]>;
  scopeOrder: string[];
  scopeErrors: Record<string, TranslationKey | null>;
  evictedItems: EvictedScopeItem[];
}

// Deletes empty scope entries from `activeStagingByScope` so finished scopes never accumulate.
function releaseScopeIfIdle(scopeKey: string): void {
  const activeSet = activeStagingByScope.get(scopeKey);
  if (activeSet && activeSet.size === 0) {
    activeStagingByScope.delete(scopeKey);
  }
}

// Clears module-level staging slot & scope tracking for a removed/cancelled/evicted item.
function retireItemTracking(
  itemId: string,
  fallbackScope: string,
  cancelInFlight: boolean,
): boolean {
  if (cancelInFlight) {
    cancelledItemIds.add(itemId);
  }
  const liveScope = itemScopeMap.get(itemId) ?? fallbackScope;
  itemScopeMap.delete(itemId);
  const freedLive =
    activeStagingByScope.get(liveScope)?.delete(itemId) ?? false;
  const freedFallback =
    liveScope !== fallbackScope
      ? (activeStagingByScope.get(fallbackScope)?.delete(itemId) ?? false)
      : false;
  releaseScopeIfIdle(liveScope);
  releaseScopeIfIdle(fallbackScope);
  return freedLive || freedFallback;
}

// Retires tracking, prunes protected-ID retention, and deletes host temp files for LRU-evicted scopes.
function cleanupEvictedItems(evicted: EvictedScopeItem[]): void {
  const evictedScopes = new Set<string>();
  for (const { scopeKey, item } of evicted) {
    evictedScopes.add(scopeKey);
    retireItemTracking(item.id, scopeKey, item.status === "staging");
    void cancelStagedAttachment(item.stagedId).catch(() => {});
  }
  for (const scopeKey of evictedScopes) {
    protectedStagedIdsByScope.delete(scopeKey);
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

// Purely computes updated scope items, LRU order, scope errors, and any evicted items to clean up post-commit.
function writeScopeItems(
  state: ComposerAttachmentStoreState,
  scopeKey: string,
  nextItems: ComposerAttachmentItem[],
): ScopeWriteResult {
  if (nextItems.length === 0) {
    const nextScopes = { ...state.scopes };
    delete nextScopes[scopeKey];
    return {
      scopes: nextScopes,
      scopeOrder: state.scopeOrder.filter((key) => key !== scopeKey),
      scopeErrors: state.scopeErrors,
      evictedItems: [],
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
  const evictedItems: EvictedScopeItem[] = [];
  let nextErrors = state.scopeErrors;
  let pruned = false;
  for (const prevKey of Object.keys(state.scopes)) {
    if (prevKey === scopeKey || prevKey in record) continue;
    for (const evictedItem of state.scopes[prevKey] ?? []) {
      evictedItems.push({ scopeKey: prevKey, item: evictedItem });
    }
    if (prevKey in nextErrors) {
      if (!pruned) {
        nextErrors = { ...nextErrors };
        pruned = true;
      }
      delete nextErrors[prevKey];
    }
  }
  return {
    scopes: record,
    scopeOrder: order,
    scopeErrors: nextErrors,
    evictedItems,
  };
}

// Applies a single-scope item update atomically and runs LRU eviction side effects outside `setState`.
function commitScopeWrite(
  compute: (state: ComposerAttachmentStoreState) => {
    scopeKey: string;
    items: ComposerAttachmentItem[];
    nextError?: TranslationKey | null;
  } | null,
): void {
  const evicted: EvictedScopeItem[] = [];
  useComposerAttachmentStore.setState((state) => {
    const plan = compute(state);
    if (!plan) return state;
    const written = writeScopeItems(state, plan.scopeKey, plan.items);
    evicted.push(...written.evictedItems);
    const scopeErrors =
      plan.nextError !== undefined
        ? withBoundedScopeError(
            written.scopeErrors,
            plan.scopeKey,
            plan.nextError,
          )
        : written.scopeErrors;
    return {
      scopes: written.scopes,
      scopeOrder: written.scopeOrder,
      scopeErrors,
    };
  });
  cleanupEvictedItems(evicted);
}

// Executes one async attachment staging request and settles its status onto whichever live scope owns it.
async function runAttachmentStagingJob(
  initialScopeKey: string,
  queuedItem: ComposerAttachmentItem,
): Promise<void> {
  const itemId = queuedItem.id;
  try {
    const staged = await stageAttachment({
      scopeKey: initialScopeKey,
      stagingId: queuedItem.stagedId,
      input: queuedItem.retryInput,
    });
    if (cancelledItemIds.has(itemId)) {
      void cancelStagedAttachment(staged.id).catch(() => {});
      return;
    }
    const liveScope = itemScopeMap.get(itemId) ?? initialScopeKey;
    commitScopeWrite((state) => {
      const list = state.scopes[liveScope] ?? [];
      if (!list.some((item) => item.id === itemId)) return null;
      const updated = list.map((item) =>
        item.id === itemId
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
      const totalBytes = updated.reduce((sum, item) => sum + item.sizeBytes, 0);
      return {
        scopeKey: liveScope,
        items: updated,
        nextError:
          totalBytes > MAX_TURN_ATTACHMENTS_TOTAL_BYTES
            ? "attachments.sizeLimitExceeded"
            : (state.scopeErrors[liveScope] ?? null),
      };
    });
  } catch (error) {
    if (cancelledItemIds.has(itemId)) {
      return;
    }
    const liveScope = itemScopeMap.get(itemId) ?? initialScopeKey;
    const message = extractErrorMessage(error);
    commitScopeWrite((state) => {
      const list = state.scopes[liveScope] ?? [];
      if (!list.some((item) => item.id === itemId)) return null;
      const updated = list.map((item) =>
        item.id === itemId
          ? { ...item, status: "failed" as const, error: message }
          : item,
      );
      return { scopeKey: liveScope, items: updated };
    });
  } finally {
    const wasCancelled = cancelledItemIds.delete(itemId);
    const liveScope = itemScopeMap.get(itemId);
    if (liveScope !== undefined) {
      itemScopeMap.delete(itemId);
      activeStagingByScope.get(liveScope)?.delete(itemId);
      releaseScopeIfIdle(liveScope);
      if (!wasCancelled) {
        pumpScopeQueue(liveScope);
      }
    } else if (!wasCancelled) {
      activeStagingByScope.get(initialScopeKey)?.delete(itemId);
      releaseScopeIfIdle(initialScopeKey);
      pumpScopeQueue(initialScopeKey);
    }
  }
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

    const itemId = nextQueued.id;
    activeSet.add(itemId);
    itemScopeMap.set(itemId, scopeKey);
    commitScopeWrite((state) => {
      const list = state.scopes[scopeKey] ?? [];
      const updated = list.map((item) =>
        item.id === itemId
          ? { ...item, status: "staging" as const, error: null }
          : item,
      );
      return { scopeKey, items: updated };
    });
    void runAttachmentStagingJob(scopeKey, nextQueued);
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

      commitScopeWrite((state) => ({
        scopeKey,
        items: [...(state.scopes[scopeKey] ?? []), ...added],
        nextError: overflowed ? "attachments.countLimitExceeded" : null,
      }));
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

      commitScopeWrite((state) => ({
        scopeKey,
        items: [...(state.scopes[scopeKey] ?? []), item],
        nextError: null,
      }));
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

      commitScopeWrite((state) => ({
        scopeKey,
        items: [...(state.scopes[scopeKey] ?? []), item],
        nextError: null,
      }));
      pumpScopeQueue(scopeKey);
    },

    // Immediately removes an attachment from the composer, aborts in-flight staging, and deletes staged disk files.
    removeAttachment: (scopeKey, id) => {
      const existing = get().scopes[scopeKey] ?? [];
      const target = existing.find((item) => item.id === id);
      if (!target) return;

      const freedSlot = retireItemTracking(
        id,
        scopeKey,
        target.status === "staging",
      );
      const isProtected =
        protectedStagedIdsByScope.get(scopeKey)?.has(target.stagedId) ?? false;
      if (!isProtected) {
        void cancelStagedAttachment(target.stagedId).catch(() => {});
      }

      commitScopeWrite((state) => {
        const remaining = (state.scopes[scopeKey] ?? []).filter(
          (item) => item.id !== id,
        );
        const totalBytes = remaining.reduce(
          (sum, item) => sum + item.sizeBytes,
          0,
        );
        const currentError = state.scopeErrors[scopeKey];
        const clearLimitError =
          (currentError === "attachments.countLimitExceeded" &&
            remaining.length < MAX_TURN_ATTACHMENTS) ||
          (currentError === "attachments.sizeLimitExceeded" &&
            totalBytes <= MAX_TURN_ATTACHMENTS_TOTAL_BYTES);
        return {
          scopeKey,
          items: remaining,
          ...(clearLimitError ? { nextError: null } : {}),
        };
      });
      if (freedSlot) {
        pumpScopeQueue(scopeKey);
      }
    },

    // Resets a failed attachment back to queued and restarts its staging job in place.
    retryAttachment: (scopeKey, id) => {
      const existing = get().scopes[scopeKey] ?? [];
      if (!existing.some((item) => item.id === id)) return;
      cancelledItemIds.delete(id);
      commitScopeWrite((state) => {
        const list = state.scopes[scopeKey] ?? [];
        const updated = list.map((item) =>
          item.id === id
            ? { ...item, status: "queued" as const, error: null }
            : item,
        );
        return { scopeKey, items: updated };
      });
      pumpScopeQueue(scopeKey);
    },

    // Clears one scope's attachments (optionally deleting unsubmitted staged files on disk).
    clearScope: (scopeKey, options) => {
      const existing = get().scopes[scopeKey] ?? [];
      protectedStagedIdsByScope.delete(scopeKey);
      for (const item of existing) {
        retireItemTracking(item.id, scopeKey, item.status === "staging");
        if (options?.cancelRemote) {
          void cancelStagedAttachment(item.stagedId).catch(() => {});
        }
      }
      set((state) => {
        const written = writeScopeItems(state, scopeKey, []);
        const nextErrors = { ...written.scopeErrors };
        delete nextErrors[scopeKey];
        return {
          scopes: written.scopes,
          scopeOrder: written.scopeOrder,
          scopeErrors: nextErrors,
        };
      });
    },

    // Swaps staged attachment entries for a scope in memory without deleting staged files on disk.
    replaceScopeItems: (scopeKey, items, options) => {
      const existing = get().scopes[scopeKey] ?? [];
      const cloned = items.map((item) => ({ ...item }));
      if (options?.protectExistingStagedIds) {
        protectedStagedIdsByScope.set(
          scopeKey,
          new Set(cloned.map((item) => item.stagedId)),
        );
      } else {
        protectedStagedIdsByScope.delete(scopeKey);
      }
      const preservedIds = new Set(cloned.map((item) => item.id));
      for (const item of existing) {
        if (preservedIds.has(item.id)) continue;
        retireItemTracking(item.id, scopeKey, item.status === "staging");
      }
      for (const item of cloned) {
        if (item.status === "staging" || item.status === "queued") {
          itemScopeMap.set(item.id, scopeKey);
        }
      }
      commitScopeWrite((state) => ({
        scopeKey,
        items: cloned,
        nextError: state.scopeErrors[scopeKey] ?? null,
      }));
      pumpScopeQueue(scopeKey);
    },

    // Transfers staged attachments cleanly from one scope to another, rebinding in-flight callbacks and pumping queues.
    handoffScope: (fromScope, toScope) => {
      if (fromScope === toScope) return;
      const sourceItems = get().scopes[fromScope];
      if (!sourceItems || sourceItems.length === 0) return;
      const fromProtected = protectedStagedIdsByScope.get(fromScope);
      if (fromProtected) {
        protectedStagedIdsByScope.delete(fromScope);
        const existingProtected = protectedStagedIdsByScope.get(toScope);
        if (existingProtected) {
          for (const stagedId of fromProtected) {
            existingProtected.add(stagedId);
          }
        } else {
          protectedStagedIdsByScope.set(toScope, new Set(fromProtected));
        }
      }
      const fromActive = activeStagingByScope.get(fromScope);
      const toActive = activeSetForScope(toScope);
      for (const item of sourceItems) {
        itemScopeMap.set(item.id, toScope);
        if (fromActive?.delete(item.id)) {
          toActive.add(item.id);
        }
      }
      releaseScopeIfIdle(fromScope);
      releaseScopeIfIdle(toScope);
      const evicted: EvictedScopeItem[] = [];
      set((state) => {
        const existingTarget = state.scopes[toScope] ?? [];
        const movedIds = new Set(existingTarget.map((item) => item.id));
        const mergedTarget = [
          ...existingTarget,
          ...sourceItems.filter((item) => !movedIds.has(item.id)),
        ];
        const cleared = writeScopeItems(state, fromScope, []);
        const clearedErrors = { ...cleared.scopeErrors };
        delete clearedErrors[fromScope];
        const merged = writeScopeItems(
          {
            ...state,
            scopes: cleared.scopes,
            scopeOrder: cleared.scopeOrder,
            scopeErrors: clearedErrors,
          },
          toScope,
          mergedTarget,
        );
        evicted.push(...merged.evictedItems);
        return {
          scopes: merged.scopes,
          scopeOrder: merged.scopeOrder,
          scopeErrors: merged.scopeErrors,
        };
      });
      cleanupEvictedItems(evicted);
      pumpScopeQueue(toScope);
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
      itemScopeMap.clear();
      cancelledItemIds.clear();
      protectedStagedIdsByScope.clear();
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
