/**
 * Read-only Zustand projection store for live conversation threads and bounded on-demand item details.
 * Only subscription, snapshot-recovery, and detail-fetch callbacks inside this module write projections;
 * UI components read via selectors.
 */

import type { TurnItemDetail } from "@pamu/contracts";
import { useStore } from "zustand";
import { createStore, type StoreApi } from "zustand/vanilla";
import { subscribeThread } from "@/agent/client";
import { extractErrorMessage } from "@/i18n";
import { upsertLruRecord } from "@/lib/utils";
import {
  buildProjectionEntry,
  createProjectionHistoryActions,
  type ProjectionHistoryActions,
} from "./historyActions";
import {
  MAX_CACHED_ITEM_DETAILS_PER_THREAD,
  MAX_CACHED_THREAD_PROJECTIONS,
  type ThreadProjection,
  type TurnItemDetailEntry,
  turnItemDetailKey,
} from "./historyMerge";
import {
  type ActiveMutatingExecutionRoot,
  reconcileActiveMutatingExecutionRoots,
} from "./mutatingRoots";
import {
  commitStreamDeltaBatch,
  fetchAndCommitMonotonicSnapshot,
  flushPendingStreamDeltas,
  handleIncomingStreamMessage,
  loadCachedTurnItemDetail,
  type ProjectionStoreSession,
  type ProjectionStreamContext,
} from "./snapshotSync";
import {
  createStreamDeltaBatcher,
  defaultStreamFrameScheduler,
  type StreamFrameScheduler,
} from "./streamBatcher";

export interface ActivateThreadOptions {
  anchorTurnId?: string | null;
}

export interface CreateThreadProjectionStoreOptions {
  frameScheduler?: StreamFrameScheduler;
}

export interface ThreadProjectionStoreState extends ProjectionHistoryActions {
  activeThreadId: string | null;
  projections: Record<string, ThreadProjection>;
  projectionOrder: string[];
  activeMutatingExecutionRoots: Readonly<
    Record<string, ActiveMutatingExecutionRoot>
  >;
  activateThread: (
    threadId: string | null,
    options?: ActivateThreadOptions,
  ) => Promise<void>;
  evictThread: (threadId: string) => Promise<void>;
  clearActiveMutatingRoot: (threadId: string) => void;
  retryActiveSubscription: () => Promise<void>;
  syncActiveThreadSnapshot: () => Promise<void>;
  loadTurnItemDetail: (
    threadId: string,
    turnId: string,
    itemId: string,
  ) => Promise<TurnItemDetail | null>;
  subscribeMetadataChanges: (
    listener: (threadId: string) => void,
  ) => () => void;
  reset: () => void;
}

type ProjectionStoreSet = StoreApi<ThreadProjectionStoreState>["setState"];
type ProjectionStoreGet = StoreApi<ThreadProjectionStoreState>["getState"];

// Safely closes the currently open runtime subscription if any.
async function releaseActiveHandle(
  session: ProjectionStoreSession,
): Promise<void> {
  const handle = session.activeHandle;
  session.activeHandle = null;
  if (handle) {
    await handle.unsubscribe();
  }
}

// Builds LRU-bounded projection and item-detail writers bound to one store instance.
function createProjectionWriters(
  set: ProjectionStoreSet,
  maxCachedThreads: number,
  maxCachedItemDetailsPerThread: number,
) {
  // Updates one thread projection while enforcing the bounded LRU cache cap.
  const writeProjection = (
    threadId: string,
    updater: (previous: ThreadProjection | undefined) => ThreadProjection,
  ): void => {
    set((state) => {
      const nextEntry = updater(state.projections[threadId]);
      const { record, order } = upsertLruRecord(
        state.projections,
        state.projectionOrder,
        threadId,
        nextEntry,
        state.activeThreadId,
        maxCachedThreads,
      );
      const nextActiveMutatingRoots = reconcileActiveMutatingExecutionRoots(
        state.activeMutatingExecutionRoots,
        state.projections,
        record,
        threadId,
      );
      if (nextActiveMutatingRoots === state.activeMutatingExecutionRoots) {
        return { projections: record, projectionOrder: order };
      }
      return {
        projections: record,
        projectionOrder: order,
        activeMutatingExecutionRoots: nextActiveMutatingRoots,
      };
    });
  };

  // Updates one cached item detail entry inside an already-cached thread projection without resurrecting evicted threads.
  const writeItemDetail = (
    threadId: string,
    detailKey: string,
    entry: TurnItemDetailEntry,
  ): void => {
    set((state) => {
      const existing = state.projections[threadId];
      if (!existing) return state;
      const { record, order } = upsertLruRecord(
        existing.itemDetails,
        existing.itemDetailOrder,
        detailKey,
        entry,
        null,
        maxCachedItemDetailsPerThread,
      );
      return {
        projections: {
          ...state.projections,
          [threadId]: {
            ...existing,
            itemDetails: record,
            itemDetailOrder: order,
          },
        },
      };
    });
  };

  return { writeProjection, writeItemDetail };
}

// Opens a subscription for one thread under the current generation token.
async function openThreadSubscription(
  ctx: ProjectionStreamContext,
  threadId: string,
  expectedGen: number,
): Promise<void> {
  ctx.writeProjection(threadId, (prev) =>
    buildProjectionEntry(threadId, prev, {
      status: "connecting",
      error: null,
    }),
  );

  try {
    const handle = await subscribeThread(threadId, (message) =>
      handleIncomingStreamMessage(ctx, threadId, expectedGen, message),
    );
    if (ctx.session.generation !== expectedGen) {
      await handle.unsubscribe();
      return;
    }
    ctx.session.activeHandle = handle;
  } catch (error) {
    if (ctx.session.generation !== expectedGen) return;
    ctx.writeProjection(threadId, (prev) =>
      buildProjectionEntry(threadId, prev, {
        status: "error",
        error: extractErrorMessage(error),
      }),
    );
  }
}

// Resets the generation token, closes any prior handle, and opens a fresh subscription when threadId is non-null.
async function resetAndSubscribeThread(
  ctx: ProjectionStreamContext,
  set: ProjectionStoreSet,
  threadId: string | null,
  anchorTurnId: string | null = null,
): Promise<void> {
  ctx.session.generation += 1;
  const currentGen = ctx.session.generation;
  ctx.deltaBatcher.clear();
  ctx.session.recoveringGeneration = null;
  ctx.session.highestGapSeq = 0;
  ctx.session.pendingAnchor =
    threadId !== null && anchorTurnId
      ? { generation: currentGen, threadId, turnId: anchorTurnId }
      : null;
  set({ activeThreadId: threadId });
  await releaseActiveHandle(ctx.session);
  if (threadId === null || ctx.session.generation !== currentGen) return;
  await openThreadSubscription(ctx, threadId, currentGen);
}

// Releases any active subscription for a deleted thread and purges its cached projection and item details.
async function evictThreadProjection(
  ctx: ProjectionStreamContext,
  set: ProjectionStoreSet,
  get: ProjectionStoreGet,
  threadId: string,
): Promise<void> {
  if (get().activeThreadId === threadId) {
    ctx.session.generation += 1;
    ctx.deltaBatcher.clear();
    ctx.session.recoveringGeneration = null;
    ctx.session.highestGapSeq = 0;
    ctx.session.pendingAnchor = null;
    set({ activeThreadId: null });
    await releaseActiveHandle(ctx.session);
  }
  set((state) => {
    if (!(threadId in state.projections)) return state;
    const nextProjections = { ...state.projections };
    delete nextProjections[threadId];
    const nextOrder = state.projectionOrder.filter((id) => id !== threadId);
    if (!(threadId in state.activeMutatingExecutionRoots)) {
      return {
        projections: nextProjections,
        projectionOrder: nextOrder,
      };
    }
    const nextActiveMutatingRoots = { ...state.activeMutatingExecutionRoots };
    delete nextActiveMutatingRoots[threadId];
    return {
      projections: nextProjections,
      projectionOrder: nextOrder,
      activeMutatingExecutionRoots: nextActiveMutatingRoots,
    };
  });
}

// Removes one thread entry from `activeMutatingExecutionRoots` when present.
function clearActiveMutatingRootState(
  set: ProjectionStoreSet,
  threadId: string,
): void {
  set((state) => {
    if (!(threadId in state.activeMutatingExecutionRoots)) {
      return state;
    }
    const nextActiveMutatingRoots = {
      ...state.activeMutatingExecutionRoots,
    };
    delete nextActiveMutatingRoots[threadId];
    return { activeMutatingExecutionRoots: nextActiveMutatingRoots };
  });
}

// Bumps session generation, releases active handles, clears transient caches, and resets store slices.
function resetProjectionStoreState(
  streamCtx: ProjectionStreamContext,
  set: ProjectionStoreSet,
): void {
  streamCtx.session.generation += 1;
  streamCtx.deltaBatcher.clear();
  void releaseActiveHandle(streamCtx.session);
  streamCtx.session.recoveringGeneration = null;
  streamCtx.session.highestGapSeq = 0;
  streamCtx.session.pendingAnchor = null;
  streamCtx.session.metadataListeners.clear();
  set(
    {
      activeThreadId: null,
      projections: {},
      projectionOrder: [],
      activeMutatingExecutionRoots: {},
    },
    false,
  );
}

// Assembles the Zustand state slice and actions bound to one projection store session.
function buildProjectionStoreState(params: {
  session: ProjectionStoreSession;
  maxCachedThreads: number;
  maxCachedItemDetailsPerThread: number;
  frameScheduler: StreamFrameScheduler;
  set: ProjectionStoreSet;
  get: ProjectionStoreGet;
}): ThreadProjectionStoreState {
  const {
    session,
    maxCachedThreads,
    maxCachedItemDetailsPerThread,
    frameScheduler,
    set,
    get,
  } = params;
  const { writeProjection, writeItemDetail } = createProjectionWriters(
    set,
    maxCachedThreads,
    maxCachedItemDetailsPerThread,
  );

  let streamCtx: ProjectionStreamContext;
  const deltaBatcher = createStreamDeltaBatcher({
    frameScheduler,
    getGeneration: () => session.generation,
    onCommitBatch: (threadId, expectedGen, messages) =>
      commitStreamDeltaBatch(streamCtx, threadId, expectedGen, messages),
  });

  streamCtx = {
    session,
    deltaBatcher,
    getProjection: (threadId) => get().projections[threadId],
    writeProjection,
    writeItemDetail,
    loadHistoryAroundTurn: (threadId, turnId) =>
      get().loadHistoryAroundTurn(threadId, turnId),
  };

  // Pulls an authoritative monotonic snapshot for the active thread (e.g. after a stale interaction rejection).
  const syncActiveThreadSnapshot = async (): Promise<void> => {
    const threadId = get().activeThreadId;
    if (!threadId) return;
    try {
      await fetchAndCommitMonotonicSnapshot(
        streamCtx,
        threadId,
        session.generation,
        (prev) =>
          prev?.status === "error" ? "live" : (prev?.status ?? "live"),
      );
    } catch {
      // Keep the existing projection intact if an opportunistic re-sync fails.
    }
  };

  const historyActions = createProjectionHistoryActions({
    getGeneration: () => session.generation,
    getActiveThreadId: () => get().activeThreadId,
    getProjection: (threadId) => get().projections[threadId],
    hasProjection: (threadId) => threadId in get().projections,
    flushPendingDeltas: (threadId) =>
      flushPendingStreamDeltas(streamCtx, threadId),
    writeProjection,
    syncActiveThreadSnapshot,
    fetchAndCommitMonotonicSnapshot: (
      threadId,
      expectedGen,
      nextStatus,
      options,
    ) =>
      fetchAndCommitMonotonicSnapshot(
        streamCtx,
        threadId,
        expectedGen,
        nextStatus,
        options,
      ),
  });

  return {
    activeThreadId: null,
    projections: {},
    projectionOrder: [],
    activeMutatingExecutionRoots: {},
    activateThread: async (threadId, options) => {
      const anchorTurnId = options?.anchorTurnId ?? null;
      if (
        threadId !== null &&
        get().activeThreadId === threadId &&
        session.activeHandle !== null &&
        get().projections[threadId]?.status !== "error"
      ) {
        if (anchorTurnId) {
          await get().loadHistoryAroundTurn(threadId, anchorTurnId);
        }
        return;
      }
      await resetAndSubscribeThread(streamCtx, set, threadId, anchorTurnId);
    },
    evictThread: (threadId) =>
      evictThreadProjection(streamCtx, set, get, threadId),
    clearActiveMutatingRoot: (threadId) =>
      clearActiveMutatingRootState(set, threadId),
    retryActiveSubscription: async () => {
      const threadId = get().activeThreadId;
      if (!threadId) return;
      await resetAndSubscribeThread(streamCtx, set, threadId);
    },
    syncActiveThreadSnapshot,
    ...historyActions,
    loadTurnItemDetail: (threadId, turnId, itemId) =>
      loadCachedTurnItemDetail(streamCtx, threadId, turnId, itemId),
    subscribeMetadataChanges: (listener) => {
      session.metadataListeners.add(listener);
      return () => {
        session.metadataListeners.delete(listener);
      };
    },
    reset: () => resetProjectionStoreState(streamCtx, set),
  };
}

// Creates an isolated read-only thread projection store backed by the active desktop transport.
export function createThreadProjectionStore(
  maxCachedThreads: number = MAX_CACHED_THREAD_PROJECTIONS,
  maxCachedItemDetailsPerThread: number = MAX_CACHED_ITEM_DETAILS_PER_THREAD,
  options?: CreateThreadProjectionStoreOptions,
) {
  const session: ProjectionStoreSession = {
    generation: 0,
    activeHandle: null,
    recoveringGeneration: null,
    highestGapSeq: 0,
    pendingAnchor: null,
    metadataListeners: new Set(),
  };

  return createStore<ThreadProjectionStoreState>((set, get) =>
    buildProjectionStoreState({
      session,
      maxCachedThreads,
      maxCachedItemDetailsPerThread,
      frameScheduler: options?.frameScheduler ?? defaultStreamFrameScheduler,
      set,
      get,
    }),
  );
}

/** Singleton read-only thread projection store shared across the desktop renderer. */
export const threadProjectionStore = createThreadProjectionStore(
  MAX_CACHED_THREAD_PROJECTIONS,
);

// React selector hook exposing read-only projection state for one thread.
export function useThreadProjection(
  threadId: string | null,
): ThreadProjection | null {
  return useStore(threadProjectionStore, (state) =>
    threadId ? (state.projections[threadId] ?? null) : null,
  );
}

// React selector hook exposing the on-demand detail load state for one turn item.
export function useTurnItemDetail(
  threadId: string | null,
  turnId: string,
  itemId: string,
): TurnItemDetailEntry | null {
  const key = turnItemDetailKey(turnId, itemId);
  return useStore(threadProjectionStore, (state) =>
    threadId ? (state.projections[threadId]?.itemDetails[key] ?? null) : null,
  );
}
