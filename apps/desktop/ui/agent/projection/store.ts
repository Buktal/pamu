/**
 * Read-only Zustand projection store for live conversation threads and bounded on-demand item details.
 * Maintains bounded multi-lease concurrent stream slots (`MAX_CONCURRENT_PROJECTION_STREAMS`) so the
 * main stage and right-pane side-chat tabs stream independently without starving or resetting one another.
 */

import type { ThreadFollowupQueueState, TurnItemDetail } from "@pamu/contracts";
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
  clearSlotTimers,
  closeAndDeleteSlot,
  createProjectionSession,
  detachAndCloseSlot,
  ensureStreamSlot,
  evictOldestNonPrimarySlot,
  MAX_CONCURRENT_PROJECTION_STREAMS,
  nextSlotGeneration,
  PRIMARY_STAGE_LEASE_ID,
  type ProjectionStoreSession,
  readThreadGeneration,
  releaseAllSlots,
  retireThreadGeneration,
  type ThreadStreamSlot,
  touchSlot,
} from "./slots";
import {
  commitStreamDeltaBatch,
  fetchAndCommitMonotonicSnapshot,
  flushPendingStreamDeltas,
  handleIncomingStreamMessage,
  loadCachedTurnItemDetail,
  type ProjectionStreamContext,
} from "./snapshotSync";
import {
  defaultStreamFrameScheduler,
  type StreamFrameScheduler,
} from "./streamBatcher";

export { MAX_CONCURRENT_PROJECTION_STREAMS };

export interface ActivateThreadOptions {
  anchorTurnId?: string | null;
}

export interface CreateThreadProjectionStoreOptions {
  frameScheduler?: StreamFrameScheduler;
}

export interface ThreadProjectionStoreState extends ProjectionHistoryActions {
  activeThreadId: string | null;
  activeStreamIds: Record<string, true>;
  projections: Record<string, ThreadProjection>;
  projectionOrder: string[];
  activateThread: (
    threadId: string | null,
    options?: ActivateThreadOptions,
  ) => Promise<void>;
  retainThreadLease: (threadId: string) => () => void;
  hasActiveStream: (threadId: string) => boolean;
  evictThread: (threadId: string) => Promise<void>;
  retryActiveSubscription: () => Promise<void>;
  retryThreadSubscription: (threadId: string) => Promise<void>;
  syncActiveThreadSnapshot: () => Promise<void>;
  syncThreadSnapshot: (threadId: string) => Promise<void>;
  applyFollowupQueueState: (
    threadId: string,
    nextState: ThreadFollowupQueueState,
  ) => void;
  loadTurnItemDetail: (
    threadId: string,
    turnId: string,
    itemId: string,
  ) => Promise<TurnItemDetail | null>;
  subscribeMetadataChanges: (
    listener: (threadId: string) => void,
  ) => () => void;
  subscribeCheckpointPruned: (
    listener: (threadId: string, turnId: string) => void,
  ) => () => void;
  subscribeThreadDeleted: (listener: (threadId: string) => void) => () => void;
  reset: () => void;
}

type ProjectionStoreSet = StoreApi<ThreadProjectionStoreState>["setState"];
type ProjectionStoreGet = StoreApi<ThreadProjectionStoreState>["getState"];

// Builds LRU-bounded projection and item-detail writers protecting all active leased stream slots.
function createProjectionWriters(
  session: ProjectionStoreSession,
  set: ProjectionStoreSet,
  maxCachedThreads: number,
  maxCachedItemDetailsPerThread: number,
) {
  const writeProjection = (
    threadId: string,
    updater: (previous: ThreadProjection | undefined) => ThreadProjection,
  ): void => {
    set((state) => {
      const nextEntry = updater(state.projections[threadId]);
      const protectedKeys = new Set<string>(session.slots.keys());
      if (state.activeThreadId) protectedKeys.add(state.activeThreadId);
      const { record, order } = upsertLruRecord(
        state.projections,
        state.projectionOrder,
        threadId,
        nextEntry,
        protectedKeys,
        maxCachedThreads,
      );
      return { projections: record, projectionOrder: order };
    });
  };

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

// Opens a subscription for one stream slot under its current generation token.
async function openSlotSubscription(
  ctx: ProjectionStreamContext,
  slot: ThreadStreamSlot,
  expectedGen: number,
): Promise<void> {
  const { threadId } = slot;
  slot.connecting = true;
  ctx.writeProjection(threadId, (prev) =>
    buildProjectionEntry(threadId, prev, {
      status: "connecting",
      error: null,
    }),
  );

  try {
    const handle = await subscribeThread(threadId, (message) =>
      handleIncomingStreamMessage(ctx, slot, expectedGen, message),
    );
    if (
      ctx.session.slots.get(threadId) !== slot ||
      slot.generation !== expectedGen
    ) {
      await handle.unsubscribe();
      return;
    }
    slot.handle = handle;
  } catch (error) {
    if (
      ctx.session.slots.get(threadId) !== slot ||
      slot.generation !== expectedGen
    ) {
      return;
    }
    ctx.writeProjection(threadId, (prev) =>
      buildProjectionEntry(threadId, prev, {
        status: "error",
        error: extractErrorMessage(error),
        loadingOlder: false,
        loadingNewer: false,
      }),
    );
  } finally {
    if (
      ctx.session.slots.get(threadId) === slot &&
      slot.generation === expectedGen
    ) {
      slot.connecting = false;
    }
  }
}

// Resets a slot's generation, clears its buffered deltas, closes its stale handle, and resubscribes.
async function resetAndSubscribeSlot(
  ctx: ProjectionStreamContext,
  slot: ThreadStreamSlot,
  anchorTurnId: string | null = null,
): Promise<void> {
  slot.generation = nextSlotGeneration(ctx.session);
  const currentGen = slot.generation;
  slot.deltaBatcher.clear();
  slot.recoveringGeneration = null;
  slot.highestGapSeq = 0;
  slot.recoveryBuffer = [];
  clearSlotTimers(slot);
  slot.pendingAnchor = anchorTurnId
    ? { generation: currentGen, turnId: anchorTurnId }
    : null;
  slot.connecting = true;
  const staleHandle = slot.handle;
  slot.handle = null;
  if (staleHandle) {
    try {
      await staleHandle.unsubscribe();
    } finally {
      if (
        ctx.session.slots.get(slot.threadId) === slot &&
        slot.generation === currentGen
      ) {
        slot.connecting = false;
      }
    }
  }
  if (
    ctx.session.slots.get(slot.threadId) !== slot ||
    slot.generation !== currentGen
  ) {
    return;
  }
  await openSlotSubscription(ctx, slot, currentGen);
}

// Detaches and closes the slot asynchronously when its last lease is dropped without blocking callers.
function releaseLeaseFromSlotAsync(
  session: ProjectionStoreSession,
  threadId: string,
  leaseId: string,
): void {
  const slot = session.slots.get(threadId);
  if (!slot) return;
  slot.leaseIds.delete(leaseId);
  if (slot.leaseIds.size === 0) {
    detachAndCloseSlot(session, threadId);
  }
}

// Purges cached projection state and activeThreadId synchronously for an evicted or deleted thread.
function purgeProjectionState(
  set: ProjectionStoreSet,
  get: ProjectionStoreGet,
  threadId: string,
): void {
  if (get().activeThreadId === threadId) {
    set({ activeThreadId: null });
  }
  set((state) => {
    if (!(threadId in state.projections)) return state;
    const nextProjections = { ...state.projections };
    delete nextProjections[threadId];
    const nextOrder = state.projectionOrder.filter((id) => id !== threadId);
    return {
      projections: nextProjections,
      projectionOrder: nextOrder,
    };
  });
}

// Synchronously detaches the slot and removes cached projection state after a `thread_deleted` frame.
function evictDeletedThreadProjection(
  session: ProjectionStoreSession,
  set: ProjectionStoreSet,
  get: ProjectionStoreGet,
  threadId: string,
): void {
  const hadSlot = session.slots.has(threadId);
  detachAndCloseSlot(session, threadId);
  if (!hadSlot) {
    retireThreadGeneration(session, threadId);
  }
  purgeProjectionState(set, get, threadId);
}

// Releases the slot subscription (if any) and purges cached projection and mutating-root entries.
async function evictThreadProjection(
  session: ProjectionStoreSession,
  set: ProjectionStoreSet,
  get: ProjectionStoreGet,
  threadId: string,
): Promise<void> {
  const hadSlot = session.slots.has(threadId);
  const unsubscribePromise = closeAndDeleteSlot(session, threadId);
  if (!hadSlot) {
    retireThreadGeneration(session, threadId);
  }
  purgeProjectionState(set, get, threadId);
  await unsubscribePromise;
}

// Creates stream-lease acquisition and stage-activation actions bound to one projection store session.
function createStreamLeaseActions(params: {
  session: ProjectionStoreSession;
  streamCtx: ProjectionStreamContext;
  frameScheduler: StreamFrameScheduler;
  set: ProjectionStoreSet;
  get: ProjectionStoreGet;
}) {
  const { session, streamCtx, frameScheduler, set, get } = params;
  const getOrCreateSlot = (threadId: string): ThreadStreamSlot => {
    if (!session.slots.has(threadId)) {
      evictOldestNonPrimarySlot(session, MAX_CONCURRENT_PROJECTION_STREAMS);
    }
    return ensureStreamSlot({
      session,
      threadId,
      frameScheduler,
      onCommitBatch: (id, expectedGen, messages) =>
        commitStreamDeltaBatch(streamCtx, id, expectedGen, messages),
    });
  };

  let activationSeq = 0;

  const activateThread = async (
    threadId: string | null,
    options?: ActivateThreadOptions,
  ) => {
    const seq = ++activationSeq;
    const anchorTurnId = options?.anchorTurnId ?? null;
    const prevActiveId = get().activeThreadId;
    set({ activeThreadId: threadId });
    if (prevActiveId !== null && prevActiveId !== threadId) {
      releaseLeaseFromSlotAsync(session, prevActiveId, PRIMARY_STAGE_LEASE_ID);
    }
    if (
      threadId === null ||
      seq !== activationSeq ||
      get().activeThreadId !== threadId
    ) {
      return;
    }
    const slot = getOrCreateSlot(threadId);
    slot.leaseIds.add(PRIMARY_STAGE_LEASE_ID);
    touchSlot(session, slot);
    const isLiveOrConnecting = slot.handle !== null || slot.connecting;
    if (isLiveOrConnecting && get().projections[threadId]?.status !== "error") {
      if (anchorTurnId) {
        if (slot.connecting && !get().projections[threadId]?.snapshot) {
          slot.pendingAnchor = {
            generation: slot.generation,
            turnId: anchorTurnId,
          };
        } else {
          await get().loadHistoryAroundTurn(threadId, anchorTurnId);
        }
      } else {
        slot.pendingAnchor = null;
      }
      return;
    }
    await resetAndSubscribeSlot(streamCtx, slot, anchorTurnId);
  };

  return {
    activateThread,

    retainThreadLease: (threadId: string) => {
      session.nextLeaseSeq += 1;
      const leaseId = `lease-${session.nextLeaseSeq}`;
      const slot = getOrCreateSlot(threadId);
      slot.leaseIds.add(leaseId);
      touchSlot(session, slot);
      if (
        (!slot.connecting && slot.handle === null) ||
        get().projections[threadId]?.status === "error"
      ) {
        void resetAndSubscribeSlot(streamCtx, slot, null);
      }
      let released = false;
      return () => {
        if (released) return;
        released = true;
        const current = session.slots.get(threadId);
        if (!current) return;
        current.leaseIds.delete(leaseId);
        if (current.leaseIds.size === 0) {
          detachAndCloseSlot(session, threadId);
        }
      };
    },

    retryThreadSubscription: async (threadId: string) => {
      const slot = session.slots.get(threadId);
      if (!slot) {
        await activateThread(threadId);
        return;
      }
      slot.reconnectAttempts = 0;
      await resetAndSubscribeSlot(streamCtx, slot, null);
    },
  };
}

// Applies a Runtime follow-up queue snapshot onto an existing projection, ignoring stale `seq` responses.
function mergeFollowupQueueProjection(
  threadId: string,
  prev: ThreadProjection | undefined,
  nextState: ThreadFollowupQueueState,
): ThreadProjection {
  if (!prev?.snapshot) {
    return (
      prev ??
      buildProjectionEntry(threadId, undefined, {
        status: "idle",
        error: null,
      })
    );
  }
  if (nextState.seq > 0 && nextState.seq < prev.snapshot.seq) {
    return prev;
  }
  return {
    ...prev,
    snapshot: {
      ...prev.snapshot,
      queuedFollowups: nextState.items,
      followupPauseReason: nextState.pauseReason,
      pendingImmediateFollowupId: nextState.pendingImmediateItemId,
    },
  };
}

// Runs an opportunistic monotonic snapshot refresh without throwing into UI event handlers.
async function syncProjectionSnapshot(
  streamCtx: ProjectionStreamContext,
  threadId: string,
): Promise<void> {
  try {
    await fetchAndCommitMonotonicSnapshot(
      streamCtx,
      threadId,
      readThreadGeneration(streamCtx.session, threadId),
      (prev) => (prev?.status === "error" ? "live" : (prev?.status ?? "live")),
    );
  } catch {
    // Keep the existing projection intact if an opportunistic re-sync fails.
  }
}

// Returns a fresh empty projection data slice for initial mount and store reset.
function createEmptyProjectionSlice() {
  return {
    activeThreadId: null,
    activeStreamIds: {} as Record<string, true>,
    projections: {} as Record<string, ThreadProjection>,
    projectionOrder: [] as string[],
  };
}

// Builds lifecycle observer registration and reset actions for one projection session.
function createProjectionObserverActions(
  session: ProjectionStoreSession,
  resetAnchorSequences: () => void,
  set: ProjectionStoreSet,
) {
  return {
    subscribeMetadataChanges: (listener: (threadId: string) => void) => {
      session.metadataListeners.add(listener);
      return () => {
        session.metadataListeners.delete(listener);
      };
    },
    subscribeCheckpointPruned: (
      listener: (threadId: string, turnId: string) => void,
    ) => {
      session.checkpointPrunedListeners.add(listener);
      return () => {
        session.checkpointPrunedListeners.delete(listener);
      };
    },
    subscribeThreadDeleted: (listener: (threadId: string) => void) => {
      session.threadDeletedListeners.add(listener);
      return () => {
        session.threadDeletedListeners.delete(listener);
      };
    },
    reset: () => {
      releaseAllSlots(session);
      resetAnchorSequences();
      session.metadataListeners.clear();
      session.checkpointPrunedListeners.clear();
      session.threadDeletedListeners.clear();
      set(createEmptyProjectionSlice(), false);
    },
  };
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
    session,
    set,
    maxCachedThreads,
    maxCachedItemDetailsPerThread,
  );

  const streamCtx: ProjectionStreamContext = {
    session,
    getProjection: (threadId) => get().projections[threadId],
    writeProjection,
    writeItemDetail,
    loadHistoryAroundTurn: (threadId, turnId) =>
      get().loadHistoryAroundTurn(threadId, turnId),
    resubscribeSlot: (slot) => resetAndSubscribeSlot(streamCtx, slot, null),
    evictDeletedThread: (threadId) =>
      evictDeletedThreadProjection(session, set, get, threadId),
  };

  const syncThreadSnapshot = (threadId: string): Promise<void> =>
    syncProjectionSnapshot(streamCtx, threadId);

  const applyFollowupQueueState = (
    threadId: string,
    nextState: ThreadFollowupQueueState,
  ): void => {
    if (!get().projections[threadId]?.snapshot) return;
    writeProjection(threadId, (prev) =>
      mergeFollowupQueueProjection(threadId, prev, nextState),
    );
  };

  const hasActiveStream = (threadId: string): boolean =>
    session.slots.has(threadId);

  const { resetAnchorSequences, ...historyActions } =
    createProjectionHistoryActions({
      getGeneration: (threadId) => readThreadGeneration(session, threadId),
      hasActiveStream,
      getProjection: (threadId) => get().projections[threadId],
      hasProjection: (threadId) => threadId in get().projections,
      flushPendingDeltas: (threadId) =>
        flushPendingStreamDeltas(streamCtx, threadId),
      writeProjection,
      syncThreadSnapshot,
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

  const leaseActions = createStreamLeaseActions({
    session,
    streamCtx,
    frameScheduler,
    set,
    get,
  });

  return {
    ...createEmptyProjectionSlice(),
    ...leaseActions,
    hasActiveStream,
    evictThread: (threadId) =>
      evictThreadProjection(session, set, get, threadId),
    retryActiveSubscription: async () => {
      const threadId = get().activeThreadId;
      if (threadId) await leaseActions.retryThreadSubscription(threadId);
    },
    syncActiveThreadSnapshot: async () => {
      const threadId = get().activeThreadId;
      if (threadId) await syncThreadSnapshot(threadId);
    },
    syncThreadSnapshot,
    applyFollowupQueueState,
    ...historyActions,
    loadTurnItemDetail: (threadId, turnId, itemId) =>
      loadCachedTurnItemDetail(streamCtx, threadId, turnId, itemId),
    ...createProjectionObserverActions(session, resetAnchorSequences, set),
  };
}

// Mirrors live stream-slot membership into Zustand state so selectors react even without snapshot changes.
function syncActiveStreamMembership(
  set: ProjectionStoreSet,
  threadId: string,
  active: boolean,
): void {
  set((state) => {
    const currentlyActive = Boolean(state.activeStreamIds[threadId]);
    if (currentlyActive === active) return state;
    if (active) {
      return {
        activeStreamIds: { ...state.activeStreamIds, [threadId]: true },
      };
    }
    const next = { ...state.activeStreamIds };
    delete next[threadId];
    return { activeStreamIds: next };
  });
}

// Creates an isolated read-only thread projection store backed by the active desktop transport.
export function createThreadProjectionStore(
  maxCachedThreads: number = MAX_CACHED_THREAD_PROJECTIONS,
  maxCachedItemDetailsPerThread: number = MAX_CACHED_ITEM_DETAILS_PER_THREAD,
  options?: CreateThreadProjectionStoreOptions,
) {
  return createStore<ThreadProjectionStoreState>((set, get) => {
    const session = createProjectionSession((threadId, active) =>
      syncActiveStreamMembership(set, threadId, active),
    );
    return buildProjectionStoreState({
      session,
      maxCachedThreads,
      maxCachedItemDetailsPerThread,
      frameScheduler: options?.frameScheduler ?? defaultStreamFrameScheduler,
      set,
      get,
    });
  });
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
