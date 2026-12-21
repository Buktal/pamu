/**
 * Bounded per-thread composer draft store synchronized with SQLite `composer_drafts`
 * plus per-thread ephemeral send-error state.
 * Enforces the Rust-exported 64-thread LRU eviction cap (`MAX_COMPOSER_DRAFTS`) and
 * 256 KiB UTF-8 per-draft byte limit (`COMPOSER_DRAFT_MAX_BYTES`) with Unicode-scalar-safe
 * truncation so surrogate pairs and CJK characters are never corrupted.
 */

import {
  COMPOSER_DRAFT_MAX_BYTES,
  MAX_COMPOSER_DRAFTS,
  type WorkspaceReference,
} from "@pamu/contracts";
import { debounce } from "es-toolkit";
import { LRUCache } from "lru-cache";
import { z } from "zod";
import { create } from "zustand";
import {
  deleteComposerDraft,
  getComposerDraft,
  upsertComposerDraft,
} from "@/agent/client";
import { hasCommandFailureCode } from "@/agent/errors";
import { isDesktopHost } from "@/agent/shell";
import {
  MAX_CACHED_THREADS,
  upsertLruRecord,
  utf8ByteLength,
} from "@/lib/utils";
import { useNavigationStore } from "./navigationStore";
import { appToast, extractPlainErrorMessage } from "./toast";

const WorkspaceReferenceSchema = z.object({
  relativePath: z.string(),
  label: z.string(),
  kind: z.enum(["file", "directory"]),
});
const WorkspaceReferenceListSchema = z.array(WorkspaceReferenceSchema);

type DraftPersistTask = (
  text: string,
  richDraft: ComposerRichDraft | null | undefined,
) => void;
type DebouncedDraftPersister = ReturnType<typeof debounce<DraftPersistTask>>;

export const DRAFT_PERSIST_DEBOUNCE_MS = 300;
const pendingDraftPersisters = new Map<string, DebouncedDraftPersister>();
const inFlightDraftWriteChains = new Map<string, Promise<void>>();
const hydratedDraftThreads = new LRUCache<string, true>({
  max: MAX_COMPOSER_DRAFTS,
});
const inFlightDraftHydrations = new Set<string>();
const draftMutationEpochs = new LRUCache<string, number>({
  max: MAX_COMPOSER_DRAFTS,
});

// Removes one thread entry from a bounded `{ record, order }` map, returning `null` if absent.
function omitBoundedThreadKey<T>(
  record: Record<string, T>,
  order: string[],
  threadId: string,
): { record: Record<string, T>; order: string[] } | null {
  if (!(threadId in record)) return null;
  const next = { ...record };
  delete next[threadId];
  return { record: next, order: order.filter((id) => id !== threadId) };
}

// Updates or deletes a bounded per-thread state entry capped to `MAX_CACHED_THREADS`.
function updateBoundedThreadMap<T>(
  record: Record<string, T>,
  order: string[],
  threadId: string,
  value: T | null,
): { record: Record<string, T>; order: string[] } | null {
  if (!value) {
    return omitBoundedThreadKey(record, order, threadId);
  }
  return upsertLruRecord(
    record,
    order,
    threadId,
    value,
    useNavigationStore.getState().activeThreadId,
    MAX_CACHED_THREADS,
  );
}

// Records a localized error key and toast once per distinct failure transition without spamming every debounce tick.
function recordDraftPersistenceFailure(
  threadId: string,
  key: ThreadDraftError["key"],
  error: unknown,
): void {
  const existing = useDraftStore.getState().threadDraftErrors[threadId];
  useDraftStore.setState((state) => {
    const next = updateBoundedThreadMap(
      state.threadDraftErrors,
      state.threadDraftErrorOrder,
      threadId,
      { key, detail: extractPlainErrorMessage(error) },
    );
    return next
      ? { threadDraftErrors: next.record, threadDraftErrorOrder: next.order }
      : state;
  });
  if (existing?.key !== key) {
    appToast.errorFromUnknown(error, key);
  }
}

// Serializes SQLite draft writes per `threadId` in FIFO order so clear and upsert never reorder on disk.
function enqueueDraftWrite(
  threadId: string,
  task: () => Promise<void>,
): Promise<void> {
  const prev = inFlightDraftWriteChains.get(threadId) ?? Promise.resolve();
  const next = prev.catch(() => {}).then(task);
  let guarded: Promise<void>;
  guarded = next.finally(() => {
    if (inFlightDraftWriteChains.get(threadId) === guarded) {
      inFlightDraftWriteChains.delete(threadId);
    }
  });
  inFlightDraftWriteChains.set(threadId, guarded);
  return guarded;
}

// Persists one non-empty draft to SQLite and surfaces real storage failures to the UI.
async function persistUpsertDraft(
  threadId: string,
  text: string,
  richDraft: ComposerRichDraft | null | undefined,
): Promise<void> {
  try {
    await upsertComposerDraft({
      threadId,
      text,
      richDocJson: richDraft?.editorStateJson ?? null,
      referencesJson:
        richDraft && richDraft.references.length > 0
          ? JSON.stringify(richDraft.references)
          : null,
    });
    useDraftStore.getState().clearThreadDraftError(threadId);
  } catch (error) {
    recordDraftPersistenceFailure(threadId, "errors.saveDraftFailed", error);
  }
}

// Deletes one cleared draft from SQLite, ignoring benign `thread_not_found` after thread deletion.
async function persistDeleteDraft(threadId: string): Promise<void> {
  try {
    await deleteComposerDraft(threadId);
    useDraftStore.getState().clearThreadDraftError(threadId);
  } catch (error) {
    if (hasCommandFailureCode(error, "thread_not_found")) {
      useDraftStore.getState().clearThreadDraftError(threadId);
      return;
    }
    recordDraftPersistenceFailure(threadId, "errors.saveDraftFailed", error);
  }
}

// Advances a thread's local mutation epoch so any in-flight SQLite hydration resolves as stale.
function bumpDraftMutationEpoch(threadId: string): void {
  const next = (draftMutationEpochs.get(threadId) ?? 0) + 1;
  draftMutationEpochs.set(threadId, next);
}

// Marks `threadId` as hydrated while keeping `hydratedDraftThreads` bounded to `MAX_THREAD_DRAFTS`.
function markDraftThreadHydrated(threadId: string): void {
  hydratedDraftThreads.set(threadId, true);
}

// Removes threads evicted by the in-memory draft LRU so reopening them can re-hydrate from SQLite.
function pruneEvictedHydrationKeys(
  previousOrder: readonly string[],
  nextOrder: readonly string[],
): void {
  const retained = new Set(nextOrder);
  for (const id of previousOrder) {
    if (!retained.has(id)) {
      hydratedDraftThreads.delete(id);
    }
  }
}

// Cancels any pending debounced SQLite draft write for `threadId`.
function cancelPendingDraftPersist(threadId: string): void {
  const persister = pendingDraftPersisters.get(threadId);
  if (persister) {
    persister.cancel();
    pendingDraftPersisters.delete(threadId);
  }
}

// Schedules a debounced SQLite upsert or immediate delete for `threadId` when running in the desktop host.
function scheduleDraftPersistence(
  threadId: string,
  text: string,
  richDraft: ComposerRichDraft | null | undefined,
): void {
  if (!isDesktopHost()) return;
  const hasReferences = Boolean(richDraft && richDraft.references.length > 0);
  if (text.length === 0 && !hasReferences) {
    cancelPendingDraftPersist(threadId);
    void enqueueDraftWrite(threadId, () => persistDeleteDraft(threadId));
    return;
  }
  let persister = pendingDraftPersisters.get(threadId);
  if (!persister) {
    persister = debounce<DraftPersistTask>((nextText, nextRich) => {
      pendingDraftPersisters.delete(threadId);
      void enqueueDraftWrite(threadId, () =>
        persistUpsertDraft(threadId, nextText, nextRich),
      );
    }, DRAFT_PERSIST_DEBOUNCE_MS);
    pendingDraftPersisters.set(threadId, persister);
  }
  persister(text, richDraft);
}

export { utf8ByteLength };

/** Maximum number of threads whose unsent composer drafts are retained simultaneously in memory. */
export const MAX_THREAD_DRAFTS = MAX_COMPOSER_DRAFTS;

/** Maximum UTF-8 byte length allowed for one thread's composer draft (256 KiB). */
export const MAX_THREAD_DRAFT_BYTES = COMPOSER_DRAFT_MAX_BYTES;

export interface ComposerRichDraft {
  editorStateJson: string;
  references: WorkspaceReference[];
}

export type ComposerRichDraftPayload = ComposerRichDraft;

export interface DraftTruncationResult {
  text: string;
  truncated: boolean;
  byteLength: number;
}

export interface BoundedDraftState {
  drafts: Record<string, string>;
  richDrafts?: Record<string, ComposerRichDraft>;
  order: string[];
  truncated: Record<string, true>;
}

export interface PendingReferenceInsert {
  seq: number;
  reference: WorkspaceReference;
}

export interface ClearedThreadSignal {
  seq: number;
  threadId: string;
}

export interface ThreadDraftError {
  key: "errors.loadDraftFailed" | "errors.saveDraftFailed";
  detail: string | null;
}

export interface DraftStoreState {
  threadDrafts: Record<string, string>;
  threadRichDrafts: Record<string, ComposerRichDraft>;
  threadDraftOrder: string[];
  threadDraftTruncated: Record<string, true>;
  threadDraftErrors: Record<string, ThreadDraftError>;
  threadDraftErrorOrder: string[];
  threadSendErrors: Record<string, string>;
  threadSendErrorOrder: string[];
  composerReferenceTargetCount: number;
  pendingReferenceInsert: PendingReferenceInsert | null;
  lastClearedThread: ClearedThreadSignal | null;
  setThreadDraft: (
    threadId: string,
    draft: string,
    richDraft?: ComposerRichDraft | null,
  ) => void;
  hydrateThreadDraft: (threadId: string) => Promise<void>;
  flushThreadDraft: (threadId: string) => Promise<void>;
  flushAllPendingDrafts: () => Promise<void>;
  clearThreadDraftError: (threadId: string) => void;
  dismissThreadDraftTruncated: (threadId: string) => void;
  setThreadSendError: (threadId: string, error: string | null) => void;
  attachComposerReferenceTarget: () => () => void;
  requestReferenceInsert: (reference: WorkspaceReference) => boolean;
  consumePendingReferenceInsert: (seq: number) => void;
  clearThreadEphemeralState: (threadId: string) => void;
  reset: () => void;
}

// Truncates text on a Unicode scalar boundary so its UTF-8 encoding never exceeds maxBytes.
export function truncateDraftToUtf8ByteLimit(
  text: string,
  maxBytes: number = MAX_THREAD_DRAFT_BYTES,
): DraftTruncationResult {
  // Each UTF-16 code unit encodes to at most 3 UTF-8 bytes (surrogate pairs take 2 code units -> 4 UTF-8 bytes).
  if (text.length * 3 <= maxBytes) {
    return { text, truncated: false, byteLength: utf8ByteLength(text) };
  }

  const fullBytes = utf8ByteLength(text);
  if (fullBytes <= maxBytes) {
    return { text, truncated: false, byteLength: fullBytes };
  }

  let usedBytes = 0;
  let offset = 0;
  while (offset < text.length) {
    const codePoint = text.codePointAt(offset);
    if (codePoint === undefined) break;
    const stepUnits = codePoint > 0xffff ? 2 : 1;
    const charBytes =
      codePoint <= 0x7f
        ? 1
        : codePoint <= 0x7ff
          ? 2
          : codePoint <= 0xffff
            ? 3
            : 4;
    if (usedBytes + charBytes > maxBytes) {
      break;
    }
    usedBytes += charBytes;
    offset += stepUnits;
  }

  return {
    text: text.slice(0, offset),
    truncated: true,
    byteLength: usedBytes,
  };
}

// Upserts one thread's draft (and optional serialized Lexical state) with 256 KiB UTF-8 truncation and 64-thread LRU eviction.
export function upsertBoundedDraft(
  state: BoundedDraftState,
  threadId: string,
  rawDraft: string,
  maxThreads: number = MAX_THREAD_DRAFTS,
  maxBytes: number = MAX_THREAD_DRAFT_BYTES,
  richDraft?: ComposerRichDraft | null,
): BoundedDraftState {
  const hasReferences = Boolean(richDraft && richDraft.references.length > 0);
  if (rawDraft.length === 0 && !hasReferences) {
    return removeBoundedDraft(state, threadId);
  }

  const { text, truncated } = truncateDraftToUtf8ByteLimit(rawDraft, maxBytes);
  const nextDrafts: Record<string, string> = {
    ...state.drafts,
    [threadId]: text,
  };
  const nextRichDrafts: Record<string, ComposerRichDraft> = {
    ...(state.richDrafts ?? {}),
  };
  // Retain serialized Lexical JSON (or structured references for remount reconstruction) within the 256 KiB UTF-8 budget.
  if (
    !truncated &&
    richDraft &&
    (richDraft.editorStateJson.length > 0 || richDraft.references.length > 0) &&
    utf8ByteLength(richDraft.editorStateJson) <= maxBytes
  ) {
    nextRichDrafts[threadId] = {
      editorStateJson: richDraft.editorStateJson,
      references: richDraft.references.map((ref) => ({ ...ref })),
    };
  } else {
    delete nextRichDrafts[threadId];
  }

  const nextOrder = state.order.filter((id) => id !== threadId);
  nextOrder.push(threadId);

  const nextTruncated: Record<string, true> = { ...state.truncated };
  if (truncated) {
    nextTruncated[threadId] = true;
  } else {
    delete nextTruncated[threadId];
  }

  while (nextOrder.length > maxThreads) {
    const victim = nextOrder.shift();
    if (victim !== undefined) {
      delete nextDrafts[victim];
      delete nextRichDrafts[victim];
      delete nextTruncated[victim];
    }
  }

  return {
    drafts: nextDrafts,
    richDrafts: nextRichDrafts,
    order: nextOrder,
    truncated: nextTruncated,
  };
}

// Removes a thread's draft, serialized rich state, LRU entry, and truncation notice immediately.
export function removeBoundedDraft(
  state: BoundedDraftState,
  threadId: string,
): BoundedDraftState {
  const hasDraft = threadId in state.drafts;
  const hasRich = Boolean(state.richDrafts && threadId in state.richDrafts);
  const hasTruncated = threadId in state.truncated;
  if (!hasDraft && !hasRich && !hasTruncated) {
    return state;
  }
  const nextDrafts = hasDraft ? { ...state.drafts } : state.drafts;
  if (hasDraft) delete nextDrafts[threadId];
  const nextRichDrafts = hasRich
    ? { ...(state.richDrafts ?? {}) }
    : state.richDrafts;
  if (hasRich && nextRichDrafts) delete nextRichDrafts[threadId];
  const nextTruncated = hasTruncated ? { ...state.truncated } : state.truncated;
  if (hasTruncated) delete nextTruncated[threadId];
  return {
    drafts: nextDrafts,
    richDrafts: nextRichDrafts,
    order:
      hasDraft || hasRich
        ? state.order.filter((id) => id !== threadId)
        : state.order,
    truncated: nextTruncated,
  };
}

// Dismisses the truncation warning banner for a thread without clearing its draft text.
export function clearDraftTruncatedNotice(
  state: BoundedDraftState,
  threadId: string,
): BoundedDraftState {
  if (!(threadId in state.truncated)) {
    return state;
  }
  const nextTruncated = { ...state.truncated };
  delete nextTruncated[threadId];
  return {
    drafts: state.drafts,
    richDrafts: state.richDrafts,
    order: state.order,
    truncated: nextTruncated,
  };
}

// Zustand store owning bounded per-thread composer drafts synced with SQLite and ephemeral send errors.
export const useDraftStore = create<DraftStoreState>((set) => ({
  threadDrafts: {},
  threadRichDrafts: {},
  threadDraftOrder: [],
  threadDraftTruncated: {},
  threadDraftErrors: {},
  threadDraftErrorOrder: [],
  threadSendErrors: {},
  threadSendErrorOrder: [],
  composerReferenceTargetCount: 0,
  pendingReferenceInsert: null,
  lastClearedThread: null,

  // Updates in-memory bounded draft (64-thread LRU, 256 KiB cap) and debounces SQLite persistence.
  setThreadDraft: (threadId, draft, richDraft) => {
    bumpDraftMutationEpoch(threadId);
    markDraftThreadHydrated(threadId);
    let persistedText = draft;
    let persistedRich: ComposerRichDraft | null | undefined = richDraft;
    set((state) => {
      const next = upsertBoundedDraft(
        {
          drafts: state.threadDrafts,
          richDrafts: state.threadRichDrafts,
          order: state.threadDraftOrder,
          truncated: state.threadDraftTruncated,
        },
        threadId,
        draft,
        MAX_THREAD_DRAFTS,
        MAX_THREAD_DRAFT_BYTES,
        richDraft,
      );
      pruneEvictedHydrationKeys(state.threadDraftOrder, next.order);
      persistedText = next.drafts[threadId] ?? "";
      persistedRich = next.richDrafts?.[threadId] ?? null;
      return {
        threadDrafts: next.drafts,
        threadRichDrafts: next.richDrafts ?? {},
        threadDraftOrder: next.order,
        threadDraftTruncated: next.truncated,
      };
    });
    scheduleDraftPersistence(threadId, persistedText, persistedRich);
  },

  // Hydrates one thread's persisted SQLite draft into memory once if no local edit exists yet.
  hydrateThreadDraft: async (threadId) => {
    if (
      !isDesktopHost() ||
      hydratedDraftThreads.has(threadId) ||
      inFlightDraftHydrations.has(threadId)
    ) {
      return;
    }
    const current = useDraftStore.getState();
    if (
      threadId in current.threadDrafts ||
      threadId in current.threadRichDrafts
    ) {
      markDraftThreadHydrated(threadId);
      return;
    }
    const epochBefore = draftMutationEpochs.get(threadId) ?? 0;
    inFlightDraftHydrations.add(threadId);
    let stored: Awaited<ReturnType<typeof getComposerDraft>>;
    try {
      stored = await getComposerDraft(threadId);
    } catch (error) {
      // Transient IPC/SQLite errors must NOT permanently mark the thread hydrated.
      recordDraftPersistenceFailure(threadId, "errors.loadDraftFailed", error);
      return;
    } finally {
      inFlightDraftHydrations.delete(threadId);
    }
    if ((draftMutationEpochs.get(threadId) ?? 0) !== epochBefore) {
      return;
    }
    markDraftThreadHydrated(threadId);
    useDraftStore.getState().clearThreadDraftError(threadId);
    if (!stored) return;
    const latest = useDraftStore.getState();
    if (
      threadId in latest.threadDrafts ||
      threadId in latest.threadRichDrafts
    ) {
      return;
    }
    let parsedRefs: WorkspaceReference[] = [];
    if (stored.referencesJson) {
      try {
        const parsed = WorkspaceReferenceListSchema.safeParse(
          JSON.parse(stored.referencesJson),
        );
        if (parsed.success) parsedRefs = parsed.data;
      } catch {
        parsedRefs = [];
      }
    }
    const richDraft: ComposerRichDraft | null = stored.richDocJson
      ? { editorStateJson: stored.richDocJson, references: parsedRefs }
      : null;
    set((state) => {
      const next = upsertBoundedDraft(
        {
          drafts: state.threadDrafts,
          richDrafts: state.threadRichDrafts,
          order: state.threadDraftOrder,
          truncated: state.threadDraftTruncated,
        },
        threadId,
        stored.text,
        MAX_THREAD_DRAFTS,
        MAX_THREAD_DRAFT_BYTES,
        richDraft,
      );
      pruneEvictedHydrationKeys(state.threadDraftOrder, next.order);
      return {
        threadDrafts: next.drafts,
        threadRichDrafts: next.richDrafts ?? {},
        threadDraftOrder: next.order,
        threadDraftTruncated: stored.truncated
          ? { ...next.truncated, [threadId]: true }
          : next.truncated,
      };
    });
  },

  // Immediately flushes any pending debounced draft write for `threadId` and awaits its SQLite settle.
  flushThreadDraft: async (threadId) => {
    const persister = pendingDraftPersisters.get(threadId);
    if (persister) {
      persister.flush();
      persister.cancel();
      pendingDraftPersisters.delete(threadId);
    }
    const chain = inFlightDraftWriteChains.get(threadId);
    if (chain) {
      await chain.catch(() => {});
    }
  },

  // Immediately flushes every pending debounced draft write across all threads before blur/unload/exit.
  flushAllPendingDrafts: async () => {
    for (const [threadId, persister] of [...pendingDraftPersisters.entries()]) {
      persister.flush();
      persister.cancel();
      pendingDraftPersisters.delete(threadId);
    }
    const chains = [...inFlightDraftWriteChains.values()];
    if (chains.length > 0) {
      await Promise.allSettled(chains);
    }
  },

  // Clears a recorded draft persistence/hydration error for `threadId`.
  clearThreadDraftError: (threadId) =>
    set((state) => {
      const next = omitBoundedThreadKey(
        state.threadDraftErrors,
        state.threadDraftErrorOrder,
        threadId,
      );
      return next
        ? { threadDraftErrors: next.record, threadDraftErrorOrder: next.order }
        : state;
    }),

  // Dismisses the 256 KiB truncation banner for one thread without modifying its draft text.
  dismissThreadDraftTruncated: (threadId) =>
    set((state) => {
      const next = clearDraftTruncatedNotice(
        {
          drafts: state.threadDrafts,
          richDrafts: state.threadRichDrafts,
          order: state.threadDraftOrder,
          truncated: state.threadDraftTruncated,
        },
        threadId,
      );
      return { threadDraftTruncated: next.truncated };
    }),

  // Stores or clears an ephemeral per-thread send error, bounded by MAX_CACHED_THREADS LRU eviction.
  setThreadSendError: (threadId, error) =>
    set((state) => {
      const next = updateBoundedThreadMap(
        state.threadSendErrors,
        state.threadSendErrorOrder,
        threadId,
        error,
      );
      return next
        ? { threadSendErrors: next.record, threadSendErrorOrder: next.order }
        : state;
    }),

  // Marks an active editable composer as mounted so file-explorer reference inserts can be queued.
  attachComposerReferenceTarget: () => {
    set((state) => ({
      composerReferenceTargetCount: state.composerReferenceTargetCount + 1,
    }));
    let detached = false;
    return () => {
      if (detached) return;
      detached = true;
      set((state) => ({
        composerReferenceTargetCount: Math.max(
          0,
          state.composerReferenceTargetCount - 1,
        ),
      }));
    };
  },

  // Queues one workspace reference for the active editable composer; returns false when no composer is mounted.
  requestReferenceInsert: (reference) => {
    const state = useDraftStore.getState();
    if (state.composerReferenceTargetCount <= 0) {
      return false;
    }
    const nextSeq = (state.pendingReferenceInsert?.seq ?? 0) + 1;
    set({ pendingReferenceInsert: { seq: nextSeq, reference } });
    return true;
  },

  // Clears a queued reference insert once the active composer has applied it.
  consumePendingReferenceInsert: (seq) =>
    set((state) =>
      state.pendingReferenceInsert?.seq === seq
        ? { pendingReferenceInsert: null }
        : state,
    ),

  // Purges ephemeral composer drafts and send errors for one thread and signals subscribed feature stores.
  clearThreadEphemeralState: (threadId) => {
    bumpDraftMutationEpoch(threadId);
    cancelPendingDraftPersist(threadId);
    hydratedDraftThreads.delete(threadId);
    if (isDesktopHost()) {
      void enqueueDraftWrite(threadId, () => persistDeleteDraft(threadId));
    }
    set((state) => {
      const nextDraftState = removeBoundedDraft(
        {
          drafts: state.threadDrafts,
          richDrafts: state.threadRichDrafts,
          order: state.threadDraftOrder,
          truncated: state.threadDraftTruncated,
        },
        threadId,
      );
      const nextSendErrors = omitBoundedThreadKey(
        state.threadSendErrors,
        state.threadSendErrorOrder,
        threadId,
      );
      const nextDraftErrors = omitBoundedThreadKey(
        state.threadDraftErrors,
        state.threadDraftErrorOrder,
        threadId,
      );
      return {
        threadDrafts: nextDraftState.drafts,
        threadRichDrafts: nextDraftState.richDrafts ?? {},
        threadDraftOrder: nextDraftState.order,
        threadDraftTruncated: nextDraftState.truncated,
        threadDraftErrors: nextDraftErrors
          ? nextDraftErrors.record
          : state.threadDraftErrors,
        threadDraftErrorOrder: nextDraftErrors
          ? nextDraftErrors.order
          : state.threadDraftErrorOrder,
        threadSendErrors: nextSendErrors
          ? nextSendErrors.record
          : state.threadSendErrors,
        threadSendErrorOrder: nextSendErrors
          ? nextSendErrors.order
          : state.threadSendErrorOrder,
        lastClearedThread: {
          seq: (state.lastClearedThread?.seq ?? 0) + 1,
          threadId,
        },
      };
    });
  },

  // Resets all ephemeral drafts and send errors cleanly (primarily for test isolation).
  reset: () => {
    for (const persister of pendingDraftPersisters.values()) {
      persister.cancel();
    }
    pendingDraftPersisters.clear();
    inFlightDraftWriteChains.clear();
    hydratedDraftThreads.clear();
    inFlightDraftHydrations.clear();
    draftMutationEpochs.clear();
    set({
      threadDrafts: {},
      threadRichDrafts: {},
      threadDraftOrder: [],
      threadDraftTruncated: {},
      threadDraftErrors: {},
      threadDraftErrorOrder: [],
      threadSendErrors: {},
      threadSendErrorOrder: [],
      composerReferenceTargetCount: 0,
      pendingReferenceInsert: null,
      lastClearedThread: null,
    });
  },
}));
