/**
 * Stream frame processing, monotonic snapshot reconciliation, bounded seq-gap recovery,
 * and on-demand turn-item detail caching helpers for the thread projection store.
 */

import type {
  StreamMessage,
  ThreadSnapshot,
  TurnItemDetail,
} from "@pamu/contracts";
import { delay } from "es-toolkit";
import { fetchThreadSnapshot, getTurnItemDetail } from "@/agent/client";
import i18n, { extractErrorMessage } from "@/i18n";
import { buildProjectionEntry } from "./historyActions";
import {
  isTurnStatusTerminal,
  reconcileIncomingSnapshot,
  type ThreadProjection,
  type TurnItemDetailEntry,
  turnItemDetailKey,
} from "./historyMerge";
import { applyStreamMessage, changeAffectsThreadMetadata } from "./reducer";
import {
  clearSlotTimers,
  MAX_RECOVERY_BUFFER_FRAMES,
  nextSlotGeneration,
  type ProjectionStoreSession,
  readThreadGeneration,
  STREAM_RECONNECT_BACKOFF_MS,
  STREAM_RECONNECT_STABLE_WINDOW_MS,
  type ThreadStreamSlot,
} from "./slots";
import {
  applyStreamDeltaBatch,
  isBatchableDeltaMessage,
  type StreamEventMessage,
} from "./streamBatcher";

export interface ProjectionStreamContext {
  session: ProjectionStoreSession;
  getProjection: (threadId: string) => ThreadProjection | undefined;
  writeProjection: (
    threadId: string,
    updater: (previous: ThreadProjection | undefined) => ThreadProjection,
  ) => void;
  writeItemDetail: (
    threadId: string,
    detailKey: string,
    entry: TurnItemDetailEntry,
  ) => void;
  loadHistoryAroundTurn: (threadId: string, turnId: string) => Promise<boolean>;
  resubscribeSlot: (slot: ThreadStreamSlot) => Promise<void>;
  evictDeletedThread: (threadId: string) => void;
}

const MAX_GAP_RECOVERY_ATTEMPTS = 4;

// Notifies external observers (such as React Query thread lists) when title or terminal state changed.
export function notifyProjectionMetadata(
  session: ProjectionStoreSession,
  threadId: string,
): void {
  for (const listener of session.metadataListeners) {
    listener(threadId);
  }
}

// Notifies external lifecycle observers when a turn checkpoint transitions to `pruned`.
function notifyCheckpointPruned(
  session: ProjectionStoreSession,
  threadId: string,
  turnId: string,
): void {
  for (const listener of session.checkpointPrunedListeners) {
    listener(threadId, turnId);
  }
}

// Scans a committed snapshot for any pruned turn checkpoints when observers are attached.
function notifyPrunedCheckpointsInSnapshot(
  session: ProjectionStoreSession,
  threadId: string,
  snapshot: ThreadSnapshot,
): void {
  if (session.checkpointPrunedListeners.size === 0) return;
  for (const turn of snapshot.turns) {
    if (turn.checkpoint?.status === "pruned") {
      notifyCheckpointPruned(session, threadId, turn.id);
    }
  }
}

// Notifies external lifecycle observers when a live stream closes due to thread deletion.
function notifyThreadDeleted(
  session: ProjectionStoreSession,
  threadId: string,
): void {
  for (const listener of session.threadDeletedListeners) {
    listener(threadId);
  }
}

// Writes an authoritative live snapshot update for `threadId`.
function writeLiveProjectionSnapshot(
  ctx: ProjectionStreamContext,
  threadId: string,
  snapshot: ThreadSnapshot,
): void {
  ctx.writeProjection(threadId, (prev) =>
    buildProjectionEntry(threadId, prev, {
      snapshot,
      status: "live",
      error: null,
    }),
  );
}

// Returns whether `slot` is still the live slot for its thread at `expectedGen`.
function isSlotCurrent(
  ctx: ProjectionStreamContext,
  slot: ThreadStreamSlot,
  expectedGen: number,
): boolean {
  return (
    ctx.session.slots.get(slot.threadId) === slot &&
    slot.generation === expectedGen
  );
}

// Commits a coalesced batch of contiguous streaming deltas onto `threadId` in one Zustand store write.
export function commitStreamDeltaBatch(
  ctx: ProjectionStreamContext,
  threadId: string,
  expectedGen: number,
  messages: StreamEventMessage[],
): void {
  const slot = ctx.session.slots.get(threadId);
  if (!slot || slot.generation !== expectedGen || messages.length === 0) return;
  const existing = ctx.getProjection(threadId);
  const current = existing?.snapshot ?? null;
  const detachedTail = existing?.hasNewerHistory ?? false;
  const result = applyStreamDeltaBatch(current, messages, Date.now(), {
    detachedTail,
  });

  if (result.kind === "applied") {
    writeLiveProjectionSnapshot(ctx, threadId, result.snapshot);
    return;
  }

  if (result.kind === "gap-detected") {
    handleStreamGap(
      ctx,
      slot,
      expectedGen,
      result.receivedSeq,
      result.appliedSnapshot,
    );
  }
}

// Synchronously commits any frame-buffered deltas for `threadId` before snapshot/history operations read state.
export function flushPendingStreamDeltas(
  ctx: ProjectionStreamContext,
  threadId: string,
): void {
  const slot = ctx.session.slots.get(threadId);
  if (!slot) return;
  const buffered = slot.deltaBatcher.drainFor(slot.generation, threadId);
  if (buffered.length > 0) {
    commitStreamDeltaBatch(ctx, threadId, slot.generation, buffered);
  }
}

// Fetches an authoritative snapshot and commits it monotonically, preserving contiguous older pages unless resetToLatest is true.
export async function fetchAndCommitMonotonicSnapshot(
  ctx: ProjectionStreamContext,
  threadId: string,
  expectedGen: number,
  nextStatus: (
    prev: ThreadProjection | undefined,
  ) => ThreadProjection["status"],
  options?: { resetToLatest?: boolean; shouldCommit?: () => boolean },
): Promise<ThreadSnapshot | null> {
  const canCommit = (): boolean =>
    readThreadGeneration(ctx.session, threadId) === expectedGen &&
    (options?.shouldCommit?.() ?? true);

  let fetched = await fetchThreadSnapshot(threadId);
  if (!canCommit()) return null;

  flushPendingStreamDeltas(ctx, threadId);
  let prevProjection = ctx.getProjection(threadId);
  let current = prevProjection?.snapshot ?? null;
  if (options?.resetToLatest && current !== null && current.seq > fetched.seq) {
    fetched = await fetchThreadSnapshot(threadId);
    if (!canCommit()) return null;
    flushPendingStreamDeltas(ctx, threadId);
    prevProjection = ctx.getProjection(threadId);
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
    ctx.session.slots.get(threadId)?.deltaBatcher.clear();
  }

  ctx.writeProjection(threadId, (prev) =>
    buildProjectionEntry(threadId, prev, {
      snapshot: authoritative,
      status: nextStatus(prev),
      error: null,
      pruneForSnapshot: authoritative,
      loadingOlder: false,
      loadingNewer: false,
      ...(shouldResetTail
        ? {
            hasNewerHistory: false,
            newerCursor: null,
            historyError: null,
            anchoredTurnId: null,
          }
        : options?.resetToLatest
          ? {
              historyError: null,
            }
          : {}),
    }),
  );
  notifyPrunedCheckpointsInSnapshot(ctx.session, threadId, authoritative);
  notifyProjectionMetadata(ctx.session, threadId);
  return authoritative;
}

// Replays buffered contiguous events captured during gap recovery on top of `authoritative`.
function drainRecoveryBuffer(
  ctx: ProjectionStreamContext,
  slot: ThreadStreamSlot,
  authoritative: ThreadSnapshot,
): number {
  if (slot.recoveryBuffer.length === 0) return authoritative.seq;
  const queued = slot.recoveryBuffer.slice().sort((a, b) => a.seq - b.seq);
  slot.recoveryBuffer = [];
  const detachedTail =
    ctx.getProjection(slot.threadId)?.hasNewerHistory ?? false;
  let running = authoritative;
  let metadataChanged = false;
  const remaining: StreamEventMessage[] = [];
  let sawGap = false;

  for (const frame of queued) {
    if (
      frame.change.type === "turnCheckpointUpdated" &&
      frame.change.checkpoint?.status === "pruned"
    ) {
      notifyCheckpointPruned(ctx.session, slot.threadId, frame.change.turnId);
    }
    if (frame.seq <= running.seq) continue;
    if (sawGap || frame.seq > running.seq + 1) {
      sawGap = true;
      slot.highestGapSeq = Math.max(slot.highestGapSeq, frame.seq);
      remaining.push(frame);
      continue;
    }
    const applied = applyStreamMessage(running, frame, Date.now(), {
      detachedTail,
    });
    if (applied.kind === "applied") {
      running = applied.snapshot;
      if (changeAffectsThreadMetadata(applied.change)) {
        metadataChanged = true;
      }
    } else if (applied.kind === "gap-detected") {
      sawGap = true;
      slot.highestGapSeq = Math.max(slot.highestGapSeq, frame.seq);
      remaining.push(frame);
    }
  }

  slot.recoveryBuffer = remaining;
  if (running !== authoritative) {
    writeLiveProjectionSnapshot(ctx, slot.threadId, running);
    if (metadataChanged) {
      notifyProjectionMetadata(ctx.session, slot.threadId);
    }
  }
  return running.seq;
}

// Re-fetches an authoritative snapshot on seq gap without guessing, preserving monotonicity across bounded retries.
async function recoverStreamGap(
  ctx: ProjectionStreamContext,
  slot: ThreadStreamSlot,
  expectedGen: number,
  observedSeq: number,
): Promise<void> {
  const { threadId } = slot;
  slot.highestGapSeq = Math.max(slot.highestGapSeq, observedSeq);
  if (slot.recoveringGeneration === expectedGen) return;
  slot.recoveringGeneration = expectedGen;

  let lastAuthoritativeSeq = 0;
  try {
    for (let attempt = 1; attempt <= MAX_GAP_RECOVERY_ATTEMPTS; attempt++) {
      if (!isSlotCurrent(ctx, slot, expectedGen)) return;
      if (attempt > 2) {
        await delay(50 * (attempt - 2));
        if (!isSlotCurrent(ctx, slot, expectedGen)) return;
      }

      ctx.writeProjection(threadId, (prev) =>
        buildProjectionEntry(threadId, prev, {
          status: "recovering",
          error: null,
          gapRecoveries: (prev?.gapRecoveries ?? 0) + 1,
        }),
      );

      try {
        const authoritative = await fetchAndCommitMonotonicSnapshot(
          ctx,
          threadId,
          expectedGen,
          () => "live",
        );
        if (!authoritative || !isSlotCurrent(ctx, slot, expectedGen)) return;
        lastAuthoritativeSeq = drainRecoveryBuffer(ctx, slot, authoritative);
        if (slot.highestGapSeq <= lastAuthoritativeSeq) return;
      } catch (error) {
        if (!isSlotCurrent(ctx, slot, expectedGen)) return;
        ctx.writeProjection(threadId, (prev) =>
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
      isSlotCurrent(ctx, slot, expectedGen) &&
      slot.highestGapSeq > lastAuthoritativeSeq
    ) {
      ctx.writeProjection(threadId, (prev) =>
        buildProjectionEntry(threadId, prev, {
          status: "error",
          error: String(i18n.t("errors.streamSyncStalled")),
          gapRecoveries: prev?.gapRecoveries ?? MAX_GAP_RECOVERY_ATTEMPTS,
        }),
      );
    }
  } finally {
    if (slot.recoveringGeneration === expectedGen) {
      slot.recoveringGeneration = null;
      slot.recoveryBuffer = [];
    }
  }
}

// Commits any partial contiguous prefix, clears open delta batch frames, and initiates gap recovery.
function handleStreamGap(
  ctx: ProjectionStreamContext,
  slot: ThreadStreamSlot,
  expectedGen: number,
  receivedSeq: number,
  partialSnapshot?: ThreadSnapshot | null,
): void {
  if (partialSnapshot) {
    writeLiveProjectionSnapshot(ctx, slot.threadId, partialSnapshot);
  }
  slot.deltaBatcher.clear();
  void recoverStreamGap(ctx, slot, expectedGen, receivedSeq);
}

// Folds any buffered deltas ahead of an immediate non-delta event and applies it atomically.
function applyImmediateStreamEvent(
  ctx: ProjectionStreamContext,
  slot: ThreadStreamSlot,
  expectedGen: number,
  message: StreamEventMessage,
): void {
  const { threadId } = slot;
  if (
    message.change.type === "turnCheckpointUpdated" &&
    message.change.checkpoint?.status === "pruned"
  ) {
    notifyCheckpointPruned(ctx.session, threadId, message.change.turnId);
  }
  const nowMs = Date.now();
  const buffered = slot.deltaBatcher.drainFor(expectedGen, threadId);
  const existing = ctx.getProjection(threadId);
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
        ctx,
        slot,
        expectedGen,
        Math.max(batchResult.receivedSeq, message.seq),
        batchResult.appliedSnapshot,
      );
      return;
    }
  }

  const result = applyStreamMessage(current, message, nowMs, { detachedTail });

  if (result.kind === "applied") {
    writeLiveProjectionSnapshot(ctx, threadId, result.snapshot);
    if (changeAffectsThreadMetadata(result.change)) {
      notifyProjectionMetadata(ctx.session, threadId);
    }
    if (
      message.change.type === "turnState" &&
      isTurnStatusTerminal(message.change.status)
    ) {
      slot.deltaBatcher.clear();
    }
    return;
  }

  if (result.kind === "ignored-stale") {
    if (flushedPrefix && current) {
      writeLiveProjectionSnapshot(ctx, threadId, current);
    }
    return;
  }

  if (result.kind === "gap-detected") {
    handleStreamGap(
      ctx,
      slot,
      expectedGen,
      result.receivedSeq,
      flushedPrefix ? current : null,
    );
  }
}

// Handles terminal and recoverable `closed` stream frames with monotonic generation guards and bounded backoff.
function handleStreamClosed(
  ctx: ProjectionStreamContext,
  slot: ThreadStreamSlot,
  reason: Extract<StreamMessage, { type: "closed" }>["reason"],
): void {
  const { threadId } = slot;
  slot.deltaBatcher.clear();
  slot.recoveryBuffer = [];
  clearSlotTimers(slot);
  slot.connecting = false;
  const staleHandle = slot.handle;
  slot.handle = null;
  if (staleHandle) {
    void Promise.resolve(staleHandle.unsubscribe()).catch(() => {});
  }
  if (reason === "thread_deleted") {
    ctx.evictDeletedThread(threadId);
    notifyThreadDeleted(ctx.session, threadId);
    notifyProjectionMetadata(ctx.session, threadId);
    return;
  }
  const closedGen = nextSlotGeneration(ctx.session);
  slot.generation = closedGen;
  if (reason === "shutdown") {
    if (!ctx.getProjection(threadId)?.snapshot) {
      ctx.writeProjection(threadId, (prev) =>
        buildProjectionEntry(threadId, prev, {
          status: "error",
          error: String(i18n.t("thread.streamErrorFallback")),
          loadingOlder: false,
          loadingNewer: false,
        }),
      );
    }
    return;
  }
  const backoffDelay = STREAM_RECONNECT_BACKOFF_MS[slot.reconnectAttempts];
  if (backoffDelay === undefined) {
    ctx.writeProjection(threadId, (prev) =>
      buildProjectionEntry(threadId, prev, {
        status: "error",
        error: String(i18n.t("thread.streamErrorFallback")),
        loadingOlder: false,
        loadingNewer: false,
      }),
    );
    return;
  }
  slot.reconnectAttempts += 1;
  ctx.writeProjection(threadId, (prev) =>
    buildProjectionEntry(threadId, prev, {
      status: "recovering",
      error: null,
    }),
  );
  slot.reconnectTimer = setTimeout(() => {
    slot.reconnectTimer = null;
    if (!isSlotCurrent(ctx, slot, closedGen)) return;
    void ctx.resubscribeSlot(slot);
  }, backoffDelay);
}

// Arms the stable-survival timer so reconnect backoff resets only after sustained live uptime.
function armReconnectStableTimer(
  ctx: ProjectionStreamContext,
  slot: ThreadStreamSlot,
  expectedGen: number,
): void {
  if (slot.reconnectAttempts <= 0 || slot.stableTimer !== null) return;
  slot.stableTimer = setTimeout(() => {
    slot.stableTimer = null;
    if (!isSlotCurrent(ctx, slot, expectedGen)) return;
    slot.reconnectAttempts = 0;
  }, STREAM_RECONNECT_STABLE_WINDOW_MS);
}

// Handles each incoming stream frame strictly for the slot's current generation.
export function handleIncomingStreamMessage(
  ctx: ProjectionStreamContext,
  slot: ThreadStreamSlot,
  expectedGen: number,
  message: StreamMessage,
): void {
  if (!isSlotCurrent(ctx, slot, expectedGen)) return;
  const { threadId } = slot;

  if (message.type === "closed") {
    handleStreamClosed(ctx, slot, message.reason);
    return;
  }

  if (message.type === "snapshot") {
    slot.recoveryBuffer = [];
    if (slot.reconnectTimer !== null) {
      clearTimeout(slot.reconnectTimer);
      slot.reconnectTimer = null;
    }
    armReconnectStableTimer(ctx, slot, expectedGen);
    slot.deltaBatcher.clear();
    const existing = ctx.getProjection(threadId);
    const wasDetached = Boolean(existing?.hasNewerHistory);
    const result = applyStreamMessage(
      existing?.snapshot ?? null,
      message,
      Date.now(),
      { detachedTail: wasDetached },
    );
    if (result.kind !== "replaced") return;
    slot.highestGapSeq = Math.max(slot.highestGapSeq, result.snapshot.seq);
    ctx.writeProjection(threadId, (prev) =>
      buildProjectionEntry(threadId, prev, {
        snapshot: result.snapshot,
        status: "live",
        error: null,
        loadingOlder: false,
        loadingNewer: false,
        ...(wasDetached
          ? {}
          : {
              pruneForSnapshot: result.snapshot,
              hasNewerHistory: false,
              newerCursor: null,
              anchoredTurnId: null,
            }),
      }),
    );
    notifyPrunedCheckpointsInSnapshot(ctx.session, threadId, result.snapshot);
    const pendingAnchor = slot.pendingAnchor;
    if (pendingAnchor && pendingAnchor.generation === expectedGen) {
      const targetTurnId = pendingAnchor.turnId;
      slot.pendingAnchor = null;
      void ctx.loadHistoryAroundTurn(threadId, targetTurnId);
    }
    return;
  }

  if (slot.recoveringGeneration === expectedGen) {
    if (slot.recoveryBuffer.length >= MAX_RECOVERY_BUFFER_FRAMES) {
      slot.recoveryBuffer = [];
      slot.highestGapSeq = Math.max(slot.highestGapSeq, message.seq);
    } else {
      slot.recoveryBuffer.push(message);
    }
    return;
  }

  if (isBatchableDeltaMessage(message)) {
    const effectiveSeq = slot.deltaBatcher.getEffectiveSeq(
      expectedGen,
      threadId,
      ctx.getProjection(threadId)?.snapshot?.seq ?? null,
    );
    if (effectiveSeq !== null && message.seq <= effectiveSeq) {
      return;
    }
    if (effectiveSeq === null || message.seq !== effectiveSeq + 1) {
      flushPendingStreamDeltas(ctx, threadId);
      slot.deltaBatcher.clear();
      void recoverStreamGap(ctx, slot, expectedGen, message.seq);
      return;
    }
    slot.deltaBatcher.enqueue(expectedGen, threadId, message);
    return;
  }

  applyImmediateStreamEvent(ctx, slot, expectedGen, message);
}

// Fetches and caches the full retained payload of one historical reasoning or tool item on demand.
export async function loadCachedTurnItemDetail(
  ctx: ProjectionStreamContext,
  threadId: string,
  turnId: string,
  itemId: string,
): Promise<TurnItemDetail | null> {
  const projection = ctx.getProjection(threadId);
  if (!projection) return null;
  const detailKey = turnItemDetailKey(turnId, itemId);
  const existing = projection.itemDetails[detailKey];
  if (existing?.status === "loaded" && existing.detail) {
    return existing.detail;
  }
  if (existing?.status === "loading") {
    return null;
  }

  ctx.writeItemDetail(threadId, detailKey, {
    status: "loading",
    detail: null,
    error: null,
  });

  try {
    const detail = await getTurnItemDetail({
      threadId,
      turnId,
      itemId,
    });
    ctx.writeItemDetail(threadId, detailKey, {
      status: "loaded",
      detail,
      error: null,
    });
    return detail;
  } catch (error) {
    ctx.writeItemDetail(threadId, detailKey, {
      status: "error",
      detail: null,
      error: extractErrorMessage(error),
    });
    return null;
  }
}
