/**
 * Bounded per-thread composer draft store synchronized with SQLite `composer_drafts`
 * plus per-thread ephemeral send-error state.
 * Enforces the Rust-exported 64-thread LRU eviction cap (`MAX_COMPOSER_DRAFTS`) and
 * 256 KiB UTF-8 per-draft byte limit (`COMPOSER_DRAFT_MAX_BYTES`) with Unicode-scalar-safe
 * truncation so surrogate pairs and CJK characters are never corrupted.
 */

import { MAX_COMPOSER_DRAFTS, type WorkspaceReference } from "@pamu/contracts";
import { debounce, Mutex } from "es-toolkit";
import { LRUCache } from "lru-cache";
import { z } from "zod";
import { create, type StoreApi } from "zustand";
import {
  deleteComposerDraft,
  getComposerDraft,
  upsertComposerDraft,
} from "@/agent/client";
import { hasCommandFailureCode } from "@/agent/errors";
import { isDesktopHost } from "@/agent/shell";
import { MAX_CACHED_THREADS, upsertLruRecord } from "@/lib/utils";
import { useNavigationStore } from "@/state/navigationStore";
import { appToast, extractPlainErrorMessage } from "@/state/toast";
import {
  type ComposerRichDraft,
  clearDraftTruncatedNotice,
  MAX_THREAD_DRAFT_BYTES,
  MAX_THREAD_DRAFTS,
  removeBoundedDraft,
  upsertBoundedDraft,
} from "./draftBounds";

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
const draftWriteMutexes = new Map<string, { mutex: Mutex; pending: number }>();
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

// Serializes SQLite draft writes per `threadId` in FIFO order via `es-toolkit` `Mutex`.
async function enqueueDraftWrite(
  threadId: string,
  task: () => Promise<void>,
): Promise<void> {
  let entry = draftWriteMutexes.get(threadId);
  if (!entry) {
    entry = { mutex: new Mutex(), pending: 0 };
    draftWriteMutexes.set(threadId, entry);
  }
  entry.pending += 1;
  await entry.mutex.acquire();
  try {
    await task();
  } finally {
    entry.mutex.release();
    entry.pending -= 1;
    if (entry.pending === 0 && draftWriteMutexes.get(threadId) === entry) {
      draftWriteMutexes.delete(threadId);
    }
  }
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

/** Maximum queued composer insert commands buffered before dropping oldest entries FIFO. */
export const MAX_PENDING_COMPOSER_INSERTS = 32;

export type ComposerInsertRequest =
  | {
      kind: "reference";
      reference: WorkspaceReference;
    }
  | {
      kind: "text";
      text: string;
      source: "terminal";
    };

export type ComposerInsertItem = ComposerInsertRequest & {
  seq: number;
};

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
  pendingComposerInserts: ComposerInsertItem[];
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
  enqueueComposerInsert: (request: ComposerInsertRequest) => boolean;
  consumeComposerInsert: (seq: number) => void;
  clearThreadEphemeralState: (threadId: string) => void;
  reset: () => void;
}

type DraftStoreSet = StoreApi<DraftStoreState>["setState"];

let nextComposerInsertSeq = 0;

const INITIAL_DRAFT_STATE = {
  threadDrafts: {} as Record<string, string>,
  threadRichDrafts: {} as Record<string, ComposerRichDraft>,
  threadDraftOrder: [] as string[],
  threadDraftTruncated: {} as Record<string, true>,
  threadDraftErrors: {} as Record<string, ThreadDraftError>,
  threadDraftErrorOrder: [] as string[],
  threadSendErrors: {} as Record<string, string>,
  threadSendErrorOrder: [] as string[],
  composerReferenceTargetCount: 0,
  pendingComposerInserts: [] as ComposerInsertItem[],
  lastClearedThread: null as ClearedThreadSignal | null,
};

// Parses persisted JSON workspace references safely, falling back to an empty list on invalid payloads.
function parseStoredReferences(
  referencesJson: string | null | undefined,
): WorkspaceReference[] {
  if (!referencesJson) return [];
  try {
    const parsed = WorkspaceReferenceListSchema.safeParse(
      JSON.parse(referencesJson),
    );
    return parsed.success ? parsed.data : [];
  } catch {
    return [];
  }
}

// Updates in-memory bounded draft (64-thread LRU, 256 KiB cap) and debounces SQLite persistence.
function applyThreadDraftUpdate(
  set: DraftStoreSet,
  threadId: string,
  draft: string,
  richDraft?: ComposerRichDraft | null,
): void {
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
}

// Hydrates one thread's persisted SQLite draft into memory once if no local edit exists yet.
async function hydratePersistedThreadDraft(
  set: DraftStoreSet,
  threadId: string,
): Promise<void> {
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
  if (threadId in latest.threadDrafts || threadId in latest.threadRichDrafts) {
    return;
  }
  const parsedRefs = parseStoredReferences(stored.referencesJson);
  const richDraft: ComposerRichDraft | null = stored.richDocJson
    ? {
        editorStateJson: stored.richDocJson,
        references: parsedRefs,
      }
    : parsedRefs.length > 0
      ? {
          editorStateJson: "",
          references: parsedRefs,
        }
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
}

// Immediately flushes any pending debounced draft write for `threadId` and awaits its SQLite settle.
async function flushSingleThreadDraft(threadId: string): Promise<void> {
  const persister = pendingDraftPersisters.get(threadId);
  if (persister) {
    persister.flush();
    persister.cancel();
    pendingDraftPersisters.delete(threadId);
  }
  if (draftWriteMutexes.has(threadId)) {
    await enqueueDraftWrite(threadId, async () => {});
  }
}

// Immediately flushes every pending debounced draft write across all threads before blur/unload/exit.
async function flushEveryPendingDraft(): Promise<void> {
  for (const [threadId, persister] of [...pendingDraftPersisters.entries()]) {
    persister.flush();
    persister.cancel();
    pendingDraftPersisters.delete(threadId);
  }
  const activeThreadIds = [...draftWriteMutexes.keys()];
  if (activeThreadIds.length > 0) {
    await Promise.allSettled(
      activeThreadIds.map((threadId) =>
        enqueueDraftWrite(threadId, async () => {}),
      ),
    );
  }
}

// Purges ephemeral composer drafts and send errors for one thread and signals subscribed feature stores.
function purgeThreadEphemeralState(set: DraftStoreSet, threadId: string): void {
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
}

// Cancels pending draft persisters, clears write mutexes and hydration caches, and resets draft state.
function resetDraftStoreState(set: DraftStoreSet): void {
  for (const persister of pendingDraftPersisters.values()) {
    persister.cancel();
  }
  pendingDraftPersisters.clear();
  draftWriteMutexes.clear();
  hydratedDraftThreads.clear();
  inFlightDraftHydrations.clear();
  draftMutationEpochs.clear();
  set({ ...INITIAL_DRAFT_STATE, pendingComposerInserts: [] });
}

// Zustand store owning bounded per-thread composer drafts synced with SQLite and ephemeral send errors.
export const useDraftStore = create<DraftStoreState>((set) => ({
  ...INITIAL_DRAFT_STATE,

  setThreadDraft: (threadId, draft, richDraft) =>
    applyThreadDraftUpdate(set, threadId, draft, richDraft),

  hydrateThreadDraft: (threadId) => hydratePersistedThreadDraft(set, threadId),

  flushThreadDraft: (threadId) => flushSingleThreadDraft(threadId),

  flushAllPendingDrafts: () => flushEveryPendingDraft(),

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

  // Queues one typed reference or text insert for the active editable composer; returns false when no composer is mounted.
  enqueueComposerInsert: (request) => {
    const state = useDraftStore.getState();
    if (state.composerReferenceTargetCount <= 0) {
      return false;
    }
    nextComposerInsertSeq += 1;
    const item: ComposerInsertItem = { ...request, seq: nextComposerInsertSeq };
    set((current) => {
      const next = [...current.pendingComposerInserts, item];
      if (next.length > MAX_PENDING_COMPOSER_INSERTS) {
        next.splice(0, next.length - MAX_PENDING_COMPOSER_INSERTS);
      }
      return { pendingComposerInserts: next };
    });
    return true;
  },

  // Removes one queued composer insert once the active composer editor has applied it.
  consumeComposerInsert: (seq) =>
    set((state) => {
      const next = state.pendingComposerInserts.filter(
        (item) => item.seq !== seq,
      );
      return next.length === state.pendingComposerInserts.length
        ? state
        : { pendingComposerInserts: next };
    }),

  clearThreadEphemeralState: (threadId) =>
    purgeThreadEphemeralState(set, threadId),

  reset: () => resetDraftStoreState(set),
}));
