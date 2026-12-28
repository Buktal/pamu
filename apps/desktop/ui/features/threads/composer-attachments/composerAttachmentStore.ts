/**
 * Pure in-memory Zustand store managing per-scope staged composer attachments with concurrency-2 scheduling,
 * cancellation cleanup, one-click retry, bounded 64-scope LRU retention, and Home-to-Thread failure handoff.
 */

import type { TurnAttachmentSource } from "@pamu/contracts";
import { Semaphore } from "es-toolkit";
import { create } from "zustand";
import { cancelStagedAttachment, stageAttachment } from "@/agent/client";
import { extractErrorMessage, type TranslationKey } from "@/i18n";
import { extractPathBasename } from "@/lib/executionRoot";
import {
  MAX_CACHED_THREADS,
  setBoundedRecordEntry,
  upsertLruRecord,
} from "@/lib/utils";
import { HOME_COMPOSER_SCOPE } from "@/state";
import {
  type ComposerAttachmentItem,
  createPastedTextFilename,
  inferTentativeMime,
  MAX_STAGING_CONCURRENCY_PER_SCOPE,
  MAX_TURN_ATTACHMENTS,
  MAX_TURN_ATTACHMENTS_TOTAL_BYTES,
  utf8ByteLength,
} from "./attachmentModel";

export const HOME_ATTACHMENT_SCOPE = HOME_COMPOSER_SCOPE;

// Returns the workspace-scoped Home attachment staging key, falling back to `HOME_ATTACHMENT_SCOPE`.
export function homeAttachmentScope(workspaceId?: string | null): string {
  return workspaceId
    ? `${HOME_ATTACHMENT_SCOPE}:${workspaceId}`
    : HOME_ATTACHMENT_SCOPE;
}

interface ComposerAttachmentStoreState {
  scopes: Record<string, ComposerAttachmentItem[]>;
  scopeOrder: string[];
  scopeErrors: Record<string, TranslationKey | null>;
  scopeErrorOrder: string[];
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

interface ScopeSemaphoreEntry {
  semaphore: Semaphore;
  pending: number;
}

let nextAttachmentOrder = 1;
const scopeSemaphores = new Map<string, ScopeSemaphoreEntry>();
const scheduledItemIds = new Set<string>();
const activePermitReleasers = new Map<string, () => void>();
const itemScopeMap = new Map<string, string>();
const cancelledItemIds = new Set<string>();
const protectedStagedIdsByScope = new Map<string, Set<string>>();

// Returns or initializes the per-scope `Semaphore(2)` governing concurrent attachment staging.
function acquireScopeSemaphore(scopeKey: string): ScopeSemaphoreEntry {
  let entry = scopeSemaphores.get(scopeKey);
  if (!entry) {
    entry = {
      semaphore: new Semaphore(MAX_STAGING_CONCURRENCY_PER_SCOPE),
      pending: 0,
    };
    scopeSemaphores.set(scopeKey, entry);
  }
  entry.pending += 1;
  return entry;
}

// Releases a scope semaphore entry from the map once no jobs remain queued or active on it.
function releaseScopeSemaphoreRef(
  scopeKey: string,
  entry: ScopeSemaphoreEntry,
): void {
  entry.pending -= 1;
  if (entry.pending === 0 && scopeSemaphores.get(scopeKey) === entry) {
    scopeSemaphores.delete(scopeKey);
  }
}

interface EvictedScopeItem {
  scopeKey: string;
  item: ComposerAttachmentItem;
}

interface ScopeWriteResult {
  scopes: Record<string, ComposerAttachmentItem[]>;
  scopeOrder: string[];
  scopeErrors: Record<string, TranslationKey | null>;
  scopeErrorOrder: string[];
  evictedItems: EvictedScopeItem[];
}

// Clears module-level staging tracking and releases any held semaphore permit for a cancelled/removed item.
function retireItemTracking(itemId: string, cancelInFlight: boolean): void {
  if (cancelInFlight) {
    cancelledItemIds.add(itemId);
  }
  scheduledItemIds.delete(itemId);
  itemScopeMap.delete(itemId);
  const releasePermit = activePermitReleasers.get(itemId);
  if (releasePermit) {
    activePermitReleasers.delete(itemId);
    releasePermit();
  }
}

// Retires tracking, prunes protected-ID retention, and deletes host temp files for LRU-evicted scopes.
function cleanupEvictedItems(evicted: EvictedScopeItem[]): void {
  const evictedScopes = new Set<string>();
  for (const { scopeKey, item } of evicted) {
    evictedScopes.add(scopeKey);
    retireItemTracking(
      item.id,
      item.status === "staging" || item.status === "queued",
    );
    void cancelStagedAttachment(item.stagedId).catch(() => {});
  }
  for (const scopeKey of evictedScopes) {
    protectedStagedIdsByScope.delete(scopeKey);
  }
}

// Sets or deletes a scope error entry while keeping `scopeErrors` strictly LRU-bounded via `scopeErrorOrder`.
function withBoundedScopeError(
  scopeErrors: Record<string, TranslationKey | null>,
  scopeErrorOrder: readonly string[],
  scopeKey: string,
  error: TranslationKey | null,
): {
  record: Record<string, TranslationKey | null>;
  order: string[];
} {
  return setBoundedRecordEntry(
    scopeErrors,
    scopeErrorOrder,
    scopeKey,
    error ?? undefined,
    scopeKey,
    MAX_CACHED_THREADS,
  );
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
      scopeErrorOrder: state.scopeErrorOrder,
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
  let nextErrorOrder = state.scopeErrorOrder;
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
      nextErrorOrder = nextErrorOrder.filter((key) => key !== prevKey);
    }
  }
  return {
    scopes: record,
    scopeOrder: order,
    scopeErrors: nextErrors,
    scopeErrorOrder: nextErrorOrder,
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
    const errorPatch =
      plan.nextError !== undefined
        ? withBoundedScopeError(
            written.scopeErrors,
            written.scopeErrorOrder,
            plan.scopeKey,
            plan.nextError,
          )
        : { record: written.scopeErrors, order: written.scopeErrorOrder };
    return {
      scopes: written.scopes,
      scopeOrder: written.scopeOrder,
      scopeErrors: errorPatch.record,
      scopeErrorOrder: errorPatch.order,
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
    cancelledItemIds.delete(itemId);
    scheduledItemIds.delete(itemId);
    itemScopeMap.delete(itemId);
  }
}

// Runs one queued attachment staging job inside its scope's `Semaphore(2)` permit with idempotent cancel release.
async function scheduleAttachmentStagingJob(
  initialScopeKey: string,
  queuedItem: ComposerAttachmentItem,
): Promise<void> {
  const itemId = queuedItem.id;
  const semEntry = acquireScopeSemaphore(initialScopeKey);
  await semEntry.semaphore.acquire();
  let released = false;
  const releasePermitOnce = () => {
    if (released) return;
    released = true;
    semEntry.semaphore.release();
  };
  activePermitReleasers.set(itemId, releasePermitOnce);
  try {
    if (cancelledItemIds.has(itemId)) {
      cancelledItemIds.delete(itemId);
      scheduledItemIds.delete(itemId);
      itemScopeMap.delete(itemId);
      return;
    }
    const liveScope = itemScopeMap.get(itemId) ?? initialScopeKey;
    const liveItems = useComposerAttachmentStore.getState().scopes[liveScope];
    if (
      !liveItems?.some((item) => item.id === itemId && item.status === "queued")
    ) {
      scheduledItemIds.delete(itemId);
      itemScopeMap.delete(itemId);
      return;
    }
    commitScopeWrite((state) => {
      const list = state.scopes[liveScope] ?? [];
      const updated = list.map((item) =>
        item.id === itemId
          ? { ...item, status: "staging" as const, error: null }
          : item,
      );
      return { scopeKey: liveScope, items: updated };
    });
    await runAttachmentStagingJob(liveScope, queuedItem);
  } finally {
    activePermitReleasers.delete(itemId);
    releasePermitOnce();
    releaseScopeSemaphoreRef(initialScopeKey, semEntry);
  }
}

// Schedules queued attachment staging items for `scopeKey` against its concurrency-2 `Semaphore`.
function pumpScopeQueue(scopeKey: string): void {
  const current = useComposerAttachmentStore.getState().scopes[scopeKey] ?? [];
  for (const item of current) {
    if (item.status !== "queued" || scheduledItemIds.has(item.id)) continue;
    scheduledItemIds.add(item.id);
    itemScopeMap.set(item.id, scopeKey);
    void scheduleAttachmentStagingJob(scopeKey, item);
  }
}

// Validates count and total-byte caps before appending a single inline/text attachment.
function checkSingleAttachmentLimit(
  existing: readonly ComposerAttachmentItem[],
  additionalBytes: number,
): TranslationKey | null {
  if (existing.length >= MAX_TURN_ATTACHMENTS) {
    return "attachments.countLimitExceeded";
  }
  const existingBytes = existing.reduce((sum, item) => sum + item.sizeBytes, 0);
  if (existingBytes + additionalBytes > MAX_TURN_ATTACHMENTS_TOTAL_BYTES) {
    return "attachments.sizeLimitExceeded";
  }
  return null;
}

// Appends local file paths from native file picker or OS drag-drop and starts bounded staging.
function enqueueLocalPathsAction(
  scopeKey: string,
  paths: readonly string[],
  source: TurnAttachmentSource,
): void {
  const cleaned = paths.map((p) => p.trim()).filter(Boolean);
  if (cleaned.length === 0) return;

  const existing = useComposerAttachmentStore.getState().scopes[scopeKey] ?? [];
  const remainingSlots = MAX_TURN_ATTACHMENTS - existing.length;
  if (remainingSlots <= 0) {
    useComposerAttachmentStore
      .getState()
      .setScopeError(scopeKey, "attachments.countLimitExceeded");
    return;
  }

  const accepted = cleaned.slice(0, remainingSlots);
  const overflowed = cleaned.length > remainingSlots;
  const added: ComposerAttachmentItem[] = accepted.map((filePath) => {
    const id = crypto.randomUUID();
    const fileName = extractPathBasename(filePath);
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
}

// Appends a single pre-validated attachment item to `scopeKey` and kicks its staging queue.
function enqueueSingleAttachmentAction(
  scopeKey: string,
  sizeBytes: number,
  buildItem: () => ComposerAttachmentItem,
): void {
  const existing = useComposerAttachmentStore.getState().scopes[scopeKey] ?? [];
  const limitError = checkSingleAttachmentLimit(existing, sizeBytes);
  if (limitError) {
    useComposerAttachmentStore.getState().setScopeError(scopeKey, limitError);
    return;
  }
  const item = buildItem();
  commitScopeWrite((state) => ({
    scopeKey,
    items: [...(state.scopes[scopeKey] ?? []), item],
    nextError: null,
  }));
  pumpScopeQueue(scopeKey);
}

// Immediately removes an attachment from the composer, aborts in-flight staging, and deletes staged disk files.
function removeAttachmentAction(scopeKey: string, id: string): void {
  const existing = useComposerAttachmentStore.getState().scopes[scopeKey] ?? [];
  const target = existing.find((item) => item.id === id);
  if (!target) return;

  retireItemTracking(
    id,
    target.status === "staging" || target.status === "queued",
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
    const totalBytes = remaining.reduce((sum, item) => sum + item.sizeBytes, 0);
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
}

// Swaps staged attachment entries for a scope in memory without deleting staged files on disk.
function replaceScopeItemsAction(
  scopeKey: string,
  items: readonly ComposerAttachmentItem[],
  options?: { protectExistingStagedIds?: boolean },
): void {
  const existing = useComposerAttachmentStore.getState().scopes[scopeKey] ?? [];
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
    retireItemTracking(
      item.id,
      item.status === "staging" || item.status === "queued",
    );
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
}

// Transfers staged attachments cleanly from one scope to another, rebinding in-flight callbacks and pumping queues.
function handoffScopeAction(fromScope: string, toScope: string): void {
  if (fromScope === toScope) return;
  const sourceItems = useComposerAttachmentStore.getState().scopes[fromScope];
  if (!sourceItems || sourceItems.length === 0) return;

  const fromProtected = protectedStagedIdsByScope.get(fromScope);
  if (fromProtected) {
    protectedStagedIdsByScope.delete(fromScope);
    const existingProtected = protectedStagedIdsByScope.get(toScope);
    if (existingProtected) {
      for (const stagedId of fromProtected) existingProtected.add(stagedId);
    } else {
      protectedStagedIdsByScope.set(toScope, new Set(fromProtected));
    }
  }
  for (const item of sourceItems) {
    itemScopeMap.set(item.id, toScope);
  }

  const evicted: EvictedScopeItem[] = [];
  useComposerAttachmentStore.setState((state) => {
    const existingTarget = state.scopes[toScope] ?? [];
    const movedIds = new Set(existingTarget.map((item) => item.id));
    const mergedTarget = [
      ...existingTarget,
      ...sourceItems.filter((item) => !movedIds.has(item.id)),
    ];
    const cleared = writeScopeItems(state, fromScope, []);
    const clearedErrors = withBoundedScopeError(
      cleared.scopeErrors,
      cleared.scopeErrorOrder,
      fromScope,
      null,
    );
    const merged = writeScopeItems(
      {
        ...state,
        scopes: cleared.scopes,
        scopeOrder: cleared.scopeOrder,
        scopeErrors: clearedErrors.record,
        scopeErrorOrder: clearedErrors.order,
      },
      toScope,
      mergedTarget,
    );
    evicted.push(...merged.evictedItems);
    return {
      scopes: merged.scopes,
      scopeOrder: merged.scopeOrder,
      scopeErrors: merged.scopeErrors,
      scopeErrorOrder: merged.scopeErrorOrder,
    };
  });
  cleanupEvictedItems(evicted);
  pumpScopeQueue(toScope);
}

// Clears one scope's staged attachments, tracking entries, protected IDs, and bounded error entry.
function clearScopeAction(
  scopeKey: string,
  options?: { cancelRemote?: boolean },
): void {
  const existing = useComposerAttachmentStore.getState().scopes[scopeKey] ?? [];
  protectedStagedIdsByScope.delete(scopeKey);
  for (const item of existing) {
    retireItemTracking(
      item.id,
      item.status === "staging" || item.status === "queued",
    );
    if (options?.cancelRemote) {
      void cancelStagedAttachment(item.stagedId).catch(() => {});
    }
  }
  useComposerAttachmentStore.setState((state) => {
    const written = writeScopeItems(state, scopeKey, []);
    const nextErrors = withBoundedScopeError(
      written.scopeErrors,
      written.scopeErrorOrder,
      scopeKey,
      null,
    );
    return {
      scopes: written.scopes,
      scopeOrder: written.scopeOrder,
      scopeErrors: nextErrors.record,
      scopeErrorOrder: nextErrors.order,
    };
  });
}

/** Shared pure in-memory store holding staged composer attachments across Home and open threads. */
export const useComposerAttachmentStore = create<ComposerAttachmentStoreState>(
  (set, get) => ({
    scopes: {},
    scopeOrder: [],
    scopeErrors: {},
    scopeErrorOrder: [],

    enqueueLocalPaths: enqueueLocalPathsAction,

    enqueueInlineFile: (scopeKey, payload) =>
      enqueueSingleAttachmentAction(scopeKey, payload.sizeBytes, () => {
        const id = crypto.randomUUID();
        return {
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
      }),

    enqueueOversizedText: (scopeKey, text) => {
      const sizeBytes = utf8ByteLength(text);
      enqueueSingleAttachmentAction(scopeKey, sizeBytes, () => {
        const id = crypto.randomUUID();
        const fileName = createPastedTextFilename();
        return {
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
      });
    },

    removeAttachment: removeAttachmentAction,

    retryAttachment: (scopeKey, id) => {
      if (!(get().scopes[scopeKey] ?? []).some((item) => item.id === id)) {
        return;
      }
      cancelledItemIds.delete(id);
      commitScopeWrite((state) => ({
        scopeKey,
        items: (state.scopes[scopeKey] ?? []).map((item) =>
          item.id === id
            ? { ...item, status: "queued" as const, error: null }
            : item,
        ),
      }));
      pumpScopeQueue(scopeKey);
    },

    clearScope: clearScopeAction,
    replaceScopeItems: replaceScopeItemsAction,
    handoffScope: handoffScopeAction,

    setScopeError: (scopeKey, error) => {
      set((state) => {
        const next = withBoundedScopeError(
          state.scopeErrors,
          state.scopeErrorOrder,
          scopeKey,
          error,
        );
        return {
          scopeErrors: next.record,
          scopeErrorOrder: next.order,
        };
      });
    },

    resetAll: () => {
      scopeSemaphores.clear();
      scheduledItemIds.clear();
      activePermitReleasers.clear();
      itemScopeMap.clear();
      cancelledItemIds.clear();
      protectedStagedIdsByScope.clear();
      set({
        scopes: {},
        scopeOrder: [],
        scopeErrors: {},
        scopeErrorOrder: [],
      });
    },
  }),
);
