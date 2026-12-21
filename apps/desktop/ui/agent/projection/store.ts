/**
 * Read-only Zustand projection store for live conversation threads and bounded on-demand item details.
 * Only subscription, snapshot-recovery, and detail-fetch callbacks inside this module write projections;
 * UI components read via selectors.
 */

import type {
  StreamMessage,
  ThreadSnapshot,
  TurnItemDetail,
} from "@pamu/contracts";
import { useStore } from "zustand";
import { createStore } from "zustand/vanilla";
import {
  fetchThreadSnapshot,
  getThreadHistoryAroundTurn,
  getThreadHistoryPage,
  getTurnItemDetail,
  subscribeThread,
  type ThreadSubscriptionHandle,
} from "@/agent/client";
import { extractErrorMessage } from "@/i18n";
import { upsertLruRecord } from "@/lib/utils";
import {
  buildProjectionEntry,
  createProjectionHistoryActions,
  type ProjectionHistoryActions,
  type ProjectionHistoryTransport,
} from "./historyActions";
import {
  applyStreamMessage,
  changeAffectsThreadMetadata,
  isTurnStatusTerminal,
  MAX_CACHED_ITEM_DETAILS_PER_THREAD,
  MAX_CACHED_THREAD_PROJECTIONS,
  reconcileIncomingSnapshot,
  type ThreadProjection,
  type TurnItemDetailEntry,
  turnItemDetailKey,
} from "./reducer";
import {
  applyStreamDeltaBatch,
  createStreamDeltaBatcher,
  defaultStreamFrameScheduler,
  isBatchableDeltaMessage,
  type StreamEventMessage,
  type StreamFrameScheduler,
} from "./streamBatcher";

export interface ThreadStreamTransport extends ProjectionHistoryTransport {
  subscribeThread: (
    threadId: string,
    onMessage: (message: StreamMessage) => void,
  ) => Promise<ThreadSubscriptionHandle>;
  getTurnItemDetail: (params: {
    threadId: string;
    turnId: string;
    itemId: string;
  }) => Promise<TurnItemDetail>;
}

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
  activateThread: (
    threadId: string | null,
    options?: ActivateThreadOptions,
  ) => Promise<void>;
  evictThread: (threadId: string) => Promise<void>;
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
}

// Creates an isolated read-only thread projection store bound to the given stream transport.
export function createThreadProjectionStore(
  transport: ThreadStreamTransport,
  maxCachedThreads: number = MAX_CACHED_THREAD_PROJECTIONS,
  maxCachedItemDetailsPerThread: number = MAX_CACHED_ITEM_DETAILS_PER_THREAD,
  options?: CreateThreadProjectionStoreOptions,
) {
  // Generation counter discards stale async completions when threads switch rapidly.
  let generation = 0;
  let activeHandle: ThreadSubscriptionHandle | null = null;
  let recoveringGeneration: number | null = null;
  // Tracks the highest seq observed during an in-flight gap recovery so trailing events trigger a follow-up sync.
  let highestGapSeq = 0;
  // Queues a target turn jump to run immediately after the initial subscription snapshot lands for the same generation.
  let pendingAnchor: {
    generation: number;
    threadId: string;
    turnId: string;
  } | null = null;
  const metadataListeners = new Set<(threadId: string) => void>();

  // Notifies external observers (such as React Query thread lists) when title or terminal state changed.
  function notifyMetadataChanged(threadId: string): void {
    for (const listener of metadataListeners) {
      listener(threadId);
    }
  }

  // Safely closes the currently open runtime subscription if any.
  async function releaseActiveHandle(): Promise<void> {
    const handle = activeHandle;
    activeHandle = null;
    if (handle) {
      await handle.unsubscribe();
    }
  }

  const store = createStore<ThreadProjectionStoreState>((set, get) => {
    // Updates one thread projection while enforcing the bounded LRU cache cap.
    function writeProjection(
      threadId: string,
      updater: (previous: ThreadProjection | undefined) => ThreadProjection,
    ): void {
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
        return {
          projections: record,
          projectionOrder: order,
        };
      });
    }

    // Updates one cached item detail entry inside an already-cached thread projection without resurrecting evicted threads.
    function writeItemDetail(
      threadId: string,
      detailKey: string,
      entry: TurnItemDetailEntry,
    ): void {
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
    }

    // Fetches an authoritative snapshot and commits it monotonically, preserving contiguous older pages unless resetToLatest is true.
    async function fetchAndCommitMonotonicSnapshot(
      threadId: string,
      expectedGen: number,
      nextStatus: (
        prev: ThreadProjection | undefined,
      ) => ThreadProjection["status"],
      options?: { resetToLatest?: boolean; shouldCommit?: () => boolean },
    ): Promise<ThreadSnapshot | null> {
      const canCommit = (): boolean =>
        generation === expectedGen && (options?.shouldCommit?.() ?? true);

      let fetched = await transport.fetchThreadSnapshot(threadId);
      if (!canCommit()) return null;

      flushPendingDeltas(threadId);
      let prevProjection = get().projections[threadId];
      let current = prevProjection?.snapshot ?? null;
      if (
        options?.resetToLatest &&
        current !== null &&
        current.seq > fetched.seq
      ) {
        fetched = await transport.fetchThreadSnapshot(threadId);
        if (!canCommit()) return null;
        flushPendingDeltas(threadId);
        prevProjection = get().projections[threadId];
        current = prevProjection?.snapshot ?? null;
      }

      // Never overwrite a fresher live backend snapshot unless resetting away from a detached historical window.
      const authoritative: ThreadSnapshot =
        current !== null &&
        current.seq > fetched.seq &&
        !(options?.resetToLatest && prevProjection?.hasNewerHistory)
          ? current
          : options?.resetToLatest
            ? fetched
            : reconcileIncomingSnapshot(
                current,
                fetched,
                prevProjection?.hasNewerHistory ?? false,
              );
      const replacedDetachedWindow =
        Boolean(prevProjection?.hasNewerHistory) && authoritative === fetched;
      const shouldResetTail =
        (options?.resetToLatest && authoritative === fetched) ||
        replacedDetachedWindow;

      if (!canCommit()) return null;
      if (authoritative !== current || shouldResetTail) {
        deltaBatcher.clear();
      }

      writeProjection(threadId, (prev) =>
        buildProjectionEntry(threadId, prev, {
          snapshot: authoritative,
          status: nextStatus(prev),
          error: null,
          pruneForSnapshot: authoritative,
          ...(shouldResetTail
            ? {
                hasNewerHistory: false,
                newerCursor: null,
                loadingOlder: false,
                loadingNewer: false,
                historyError: null,
                anchoredTurnId: null,
              }
            : options?.resetToLatest
              ? {
                  loadingOlder: false,
                  loadingNewer: false,
                  historyError: null,
                }
              : {}),
        }),
      );
      notifyMetadataChanged(threadId);
      return authoritative;
    }

    // Re-fetches an authoritative snapshot on seq gap without guessing, preserving monotonicity across bounded retries.
    async function recoverGap(
      threadId: string,
      expectedGen: number,
      observedSeq: number,
    ): Promise<void> {
      const MAX_GAP_RECOVERY_ATTEMPTS = 4;
      highestGapSeq = Math.max(highestGapSeq, observedSeq);
      if (recoveringGeneration === expectedGen) return;
      recoveringGeneration = expectedGen;

      let lastAuthoritativeSeq = 0;
      try {
        for (let attempt = 1; attempt <= MAX_GAP_RECOVERY_ATTEMPTS; attempt++) {
          if (generation !== expectedGen) return;
          if (attempt > 2) {
            await new Promise((resolve) =>
              setTimeout(resolve, 50 * (attempt - 2)),
            );
            if (generation !== expectedGen) return;
          }

          writeProjection(threadId, (prev) =>
            buildProjectionEntry(threadId, prev, {
              status: "recovering",
              error: null,
              gapRecoveries: (prev?.gapRecoveries ?? 0) + 1,
            }),
          );

          try {
            const authoritative = await fetchAndCommitMonotonicSnapshot(
              threadId,
              expectedGen,
              () => "live",
            );
            if (!authoritative || generation !== expectedGen) return;
            lastAuthoritativeSeq = authoritative.seq;
            if (highestGapSeq <= lastAuthoritativeSeq) return;
          } catch (error) {
            if (generation !== expectedGen) return;
            writeProjection(threadId, (prev) =>
              buildProjectionEntry(threadId, prev, {
                status: "error",
                error: extractErrorMessage(error),
                gapRecoveries: prev?.gapRecoveries ?? 1,
              }),
            );
            return;
          }
        }

        if (
          generation === expectedGen &&
          highestGapSeq > lastAuthoritativeSeq
        ) {
          writeProjection(threadId, (prev) =>
            buildProjectionEntry(threadId, prev, {
              status: "error",
              error: "Stream synchronization stalled behind newer events",
              gapRecoveries: prev?.gapRecoveries ?? MAX_GAP_RECOVERY_ATTEMPTS,
            }),
          );
        }
      } finally {
        if (recoveringGeneration === expectedGen) {
          recoveringGeneration = null;
        }
      }
    }

    // Writes an authoritative live snapshot update for `threadId`.
    function writeLiveSnapshot(
      threadId: string,
      snapshot: ThreadSnapshot,
    ): void {
      writeProjection(threadId, (prev) =>
        buildProjectionEntry(threadId, prev, {
          snapshot,
          status: "live",
          error: null,
        }),
      );
    }

    // Commits any partial contiguous prefix, clears open delta batch frames, and initiates gap recovery.
    function handleStreamGap(
      threadId: string,
      expectedGen: number,
      receivedSeq: number,
      partialSnapshot?: ThreadSnapshot | null,
    ): void {
      if (partialSnapshot) {
        writeLiveSnapshot(threadId, partialSnapshot);
      }
      deltaBatcher.clear();
      void recoverGap(threadId, expectedGen, receivedSeq);
    }

    // Commits a coalesced batch of contiguous streaming deltas onto `threadId` in one Zustand store write.
    function commitDeltaBatch(
      threadId: string,
      expectedGen: number,
      messages: StreamEventMessage[],
    ): void {
      if (generation !== expectedGen || messages.length === 0) return;
      const existing = get().projections[threadId];
      const current = existing?.snapshot ?? null;
      const detachedTail = existing?.hasNewerHistory ?? false;
      const result = applyStreamDeltaBatch(current, messages, Date.now(), {
        detachedTail,
      });

      if (result.kind === "applied") {
        writeLiveSnapshot(threadId, result.snapshot);
        return;
      }

      if (result.kind === "gap-detected") {
        handleStreamGap(
          threadId,
          expectedGen,
          result.receivedSeq,
          result.appliedSnapshot,
        );
      }
    }

    const deltaBatcher = createStreamDeltaBatcher({
      frameScheduler: options?.frameScheduler ?? defaultStreamFrameScheduler,
      getGeneration: () => generation,
      onCommitBatch: commitDeltaBatch,
    });

    // Synchronously commits any frame-buffered deltas for `threadId` before snapshot/history operations read state.
    function flushPendingDeltas(threadId: string): void {
      const buffered = deltaBatcher.drainFor(generation, threadId);
      if (buffered.length > 0) {
        commitDeltaBatch(threadId, generation, buffered);
      }
    }

    // Folds any buffered deltas ahead of an immediate non-delta event and applies it atomically.
    function applyImmediateEvent(
      threadId: string,
      expectedGen: number,
      message: StreamEventMessage,
    ): void {
      const nowMs = Date.now();
      const buffered = deltaBatcher.drainFor(expectedGen, threadId);
      const existing = get().projections[threadId];
      let current = existing?.snapshot ?? null;
      const detachedTail = existing?.hasNewerHistory ?? false;
      let flushedPrefix = false;

      if (buffered.length > 0) {
        const batchResult = applyStreamDeltaBatch(current, buffered, nowMs, {
          detachedTail,
        });
        if (batchResult.kind === "applied") {
          current = batchResult.snapshot;
          flushedPrefix = true;
        } else if (batchResult.kind === "gap-detected") {
          handleStreamGap(
            threadId,
            expectedGen,
            Math.max(batchResult.receivedSeq, message.seq),
            batchResult.appliedSnapshot,
          );
          return;
        }
      }

      const result = applyStreamMessage(current, message, nowMs, {
        detachedTail,
      });

      if (result.kind === "applied") {
        writeLiveSnapshot(threadId, result.snapshot);
        if (changeAffectsThreadMetadata(result.change)) {
          notifyMetadataChanged(threadId);
        }
        if (
          message.change.type === "turnState" &&
          isTurnStatusTerminal(message.change.status)
        ) {
          deltaBatcher.clear();
        }
        return;
      }

      if (result.kind === "ignored-stale") {
        if (flushedPrefix && current) {
          writeLiveSnapshot(threadId, current);
        }
        return;
      }

      if (result.kind === "gap-detected") {
        handleStreamGap(
          threadId,
          expectedGen,
          result.receivedSeq,
          flushedPrefix ? current : null,
        );
      }
    }

    // Handles each incoming stream frame strictly for the current subscription generation.
    function handleStreamMessage(
      threadId: string,
      expectedGen: number,
      message: StreamMessage,
    ): void {
      if (generation !== expectedGen) return;

      if (message.type === "snapshot") {
        deltaBatcher.clear();
        const existing = get().projections[threadId];
        const result = applyStreamMessage(
          existing?.snapshot ?? null,
          message,
          Date.now(),
          { detachedTail: existing?.hasNewerHistory ?? false },
        );
        if (result.kind !== "replaced") return;
        highestGapSeq = Math.max(highestGapSeq, result.snapshot.seq);
        writeProjection(threadId, (prev) =>
          buildProjectionEntry(threadId, prev, {
            snapshot: result.snapshot,
            status: "live",
            error: null,
            pruneForSnapshot: result.snapshot,
            hasNewerHistory: false,
            newerCursor: null,
            anchoredTurnId: null,
          }),
        );
        if (
          pendingAnchor &&
          pendingAnchor.generation === expectedGen &&
          pendingAnchor.threadId === threadId
        ) {
          const targetTurnId = pendingAnchor.turnId;
          pendingAnchor = null;
          void get().loadHistoryAroundTurn(threadId, targetTurnId);
        }
        return;
      }

      if (isBatchableDeltaMessage(message)) {
        const effectiveSeq = deltaBatcher.getEffectiveSeq(
          expectedGen,
          threadId,
          get().projections[threadId]?.snapshot?.seq ?? null,
        );
        if (effectiveSeq !== null && message.seq <= effectiveSeq) {
          return;
        }
        if (effectiveSeq === null || message.seq !== effectiveSeq + 1) {
          flushPendingDeltas(threadId);
          deltaBatcher.clear();
          void recoverGap(threadId, expectedGen, message.seq);
          return;
        }
        deltaBatcher.enqueue(expectedGen, threadId, message);
        return;
      }

      applyImmediateEvent(threadId, expectedGen, message);
    }

    // Opens a subscription for one thread under the current generation token.
    async function openSubscription(
      threadId: string,
      expectedGen: number,
    ): Promise<void> {
      writeProjection(threadId, (prev) =>
        buildProjectionEntry(threadId, prev, {
          status: "connecting",
          error: null,
        }),
      );

      try {
        const handle = await transport.subscribeThread(threadId, (message) =>
          handleStreamMessage(threadId, expectedGen, message),
        );
        if (generation !== expectedGen) {
          await handle.unsubscribe();
          return;
        }
        activeHandle = handle;
      } catch (error) {
        if (generation !== expectedGen) return;
        writeProjection(threadId, (prev) =>
          buildProjectionEntry(threadId, prev, {
            status: "error",
            error: extractErrorMessage(error),
          }),
        );
      }
    }

    // Resets the generation token, closes any prior handle, and opens a fresh subscription when threadId is non-null.
    async function resetAndSubscribe(
      threadId: string | null,
      anchorTurnId: string | null = null,
    ): Promise<void> {
      generation += 1;
      const currentGen = generation;
      deltaBatcher.clear();
      recoveringGeneration = null;
      highestGapSeq = 0;
      pendingAnchor =
        threadId !== null && anchorTurnId
          ? { generation: currentGen, threadId, turnId: anchorTurnId }
          : null;
      set({ activeThreadId: threadId });
      await releaseActiveHandle();
      if (threadId === null || generation !== currentGen) return;
      await openSubscription(threadId, currentGen);
    }

    // Pulls an authoritative monotonic snapshot for the active thread (e.g. after a stale interaction rejection).
    const syncActiveThreadSnapshot = async (): Promise<void> => {
      const threadId = get().activeThreadId;
      if (!threadId) return;
      try {
        await fetchAndCommitMonotonicSnapshot(threadId, generation, (prev) =>
          prev?.status === "error" ? "live" : (prev?.status ?? "live"),
        );
      } catch {
        // Keep the existing projection intact if an opportunistic re-sync fails.
      }
    };

    const historyActions = createProjectionHistoryActions({
      transport,
      getGeneration: () => generation,
      getActiveThreadId: () => get().activeThreadId,
      getProjection: (threadId) => get().projections[threadId],
      hasProjection: (threadId) => threadId in get().projections,
      flushPendingDeltas,
      writeProjection,
      syncActiveThreadSnapshot,
      fetchAndCommitMonotonicSnapshot,
    });

    return {
      activeThreadId: null,
      projections: {},
      projectionOrder: [],

      // Switches the sole active subscription to threadId (or releases it when null), optionally anchoring on a target turn.
      activateThread: async (threadId, options) => {
        const anchorTurnId = options?.anchorTurnId ?? null;
        if (
          threadId !== null &&
          get().activeThreadId === threadId &&
          activeHandle !== null &&
          get().projections[threadId]?.status !== "error"
        ) {
          if (anchorTurnId) {
            await get().loadHistoryAroundTurn(threadId, anchorTurnId);
          }
          return;
        }
        await resetAndSubscribe(threadId, anchorTurnId);
      },

      // Releases any active subscription for a deleted thread and purges its cached projection and item details.
      evictThread: async (threadId) => {
        if (get().activeThreadId === threadId) {
          generation += 1;
          deltaBatcher.clear();
          recoveringGeneration = null;
          highestGapSeq = 0;
          pendingAnchor = null;
          set({ activeThreadId: null });
          await releaseActiveHandle();
        }
        set((state) => {
          if (!(threadId in state.projections)) return state;
          const nextProjections = { ...state.projections };
          delete nextProjections[threadId];
          return {
            projections: nextProjections,
            projectionOrder: state.projectionOrder.filter(
              (id) => id !== threadId,
            ),
          };
        });
      },

      // Retries subscribing to the currently active thread after a connection or recovery failure.
      retryActiveSubscription: async () => {
        const threadId = get().activeThreadId;
        if (!threadId) return;
        await resetAndSubscribe(threadId);
      },

      syncActiveThreadSnapshot,
      ...historyActions,

      // Fetches and caches the full retained payload of one historical reasoning or tool item on demand.
      loadTurnItemDetail: async (threadId, turnId, itemId) => {
        const projection = get().projections[threadId];
        if (!projection) return null;
        const detailKey = turnItemDetailKey(turnId, itemId);
        const existing = projection.itemDetails[detailKey];
        if (existing?.status === "loaded" && existing.detail) {
          return existing.detail;
        }
        if (existing?.status === "loading") {
          return null;
        }

        writeItemDetail(threadId, detailKey, {
          status: "loading",
          detail: null,
          error: null,
        });

        try {
          const detail = await transport.getTurnItemDetail({
            threadId,
            turnId,
            itemId,
          });
          writeItemDetail(threadId, detailKey, {
            status: "loaded",
            detail,
            error: null,
          });
          return detail;
        } catch (error) {
          writeItemDetail(threadId, detailKey, {
            status: "error",
            detail: null,
            error: extractErrorMessage(error),
          });
          return null;
        }
      },

      // Registers a listener invoked whenever a subscribed thread's title or terminal status updates.
      subscribeMetadataChanges: (listener) => {
        metadataListeners.add(listener);
        return () => {
          metadataListeners.delete(listener);
        };
      },
    };
  });

  return store;
}

const defaultTransport: ThreadStreamTransport = {
  subscribeThread,
  fetchThreadSnapshot,
  getThreadHistoryPage,
  getThreadHistoryAroundTurn,
  getTurnItemDetail,
};

/** Singleton read-only thread projection store shared across the desktop renderer. */
export const threadProjectionStore = createThreadProjectionStore(
  defaultTransport,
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
