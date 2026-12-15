/**
 * Frame-batched streaming delta coalescer and scheduler for the thread projection store.
 * Collapses high-frequency text, reasoning, and tool-output chunks per animation frame while
 * keeping leading-edge first tokens immediate and guaranteeing zero lost seq transitions.
 */

import type {
  StreamMessage,
  ThreadChange,
  ThreadSnapshot,
} from "@pamu/contracts";
import { applyThreadChangeAtSeq } from "./reducer";

export type StreamEventMessage = Extract<StreamMessage, { type: "event" }>;
export type BatchableDeltaChange = Extract<
  ThreadChange,
  { type: "textDelta" | "turnItemDelta" }
>;
export type StreamDeltaMessage = StreamEventMessage & {
  change: BatchableDeltaChange;
};

/** Pluggable frame scheduler enabling deterministic or custom frame scheduling. */
export interface StreamFrameScheduler {
  schedule: (callback: () => void) => () => void;
}

export type ApplyStreamBatchResult =
  | { kind: "applied"; snapshot: ThreadSnapshot }
  | { kind: "ignored-stale"; snapshot: ThreadSnapshot }
  | {
      kind: "gap-detected";
      appliedSnapshot: ThreadSnapshot | null;
      expectedSeq: number;
      receivedSeq: number;
    };

interface PendingCoalescedDelta {
  firstSeq: number;
  lastSeq: number;
  change: BatchableDeltaChange;
}

const FALLBACK_FRAME_INTERVAL_MS = 16;

/** Explicit upper bound on buffered streaming delta events per frame to prevent unbounded memory growth. */
export const MAX_PENDING_DELTA_BATCH_SIZE = 256;

/** Uses browser `requestAnimationFrame` when visible, falling back to timers when hidden or in headless hosts. */
export const defaultStreamFrameScheduler: StreamFrameScheduler = {
  schedule(callback) {
    const doc = (globalThis as { document?: { hidden?: boolean } }).document;
    if (
      doc?.hidden !== true &&
      typeof globalThis.requestAnimationFrame === "function" &&
      typeof globalThis.cancelAnimationFrame === "function"
    ) {
      const handle = globalThis.requestAnimationFrame(() => callback());
      return () => {
        globalThis.cancelAnimationFrame(handle);
      };
    }
    const timer = setTimeout(callback, FALLBACK_FRAME_INTERVAL_MS);
    return () => {
      clearTimeout(timer);
    };
  },
};

// Identifies streaming delta frames eligible for animation-frame coalescing.
export function isBatchableDeltaMessage(
  message: StreamMessage,
): message is StreamDeltaMessage {
  return (
    message.type === "event" &&
    (message.change.type === "textDelta" ||
      message.change.type === "turnItemDelta")
  );
}

// Combines adjacent delta events targeting the exact same turn/item/field while preserving replace semantics.
function mergeAdjacentDelta(
  pending: PendingCoalescedDelta,
  seq: number,
  incoming: BatchableDeltaChange,
): PendingCoalescedDelta | null {
  if (
    pending.change.type === "textDelta" &&
    incoming.type === "textDelta" &&
    pending.change.turnId === incoming.turnId &&
    pending.change.itemId === incoming.itemId
  ) {
    return {
      firstSeq: pending.firstSeq,
      lastSeq: seq,
      change: {
        type: "textDelta",
        turnId: pending.change.turnId,
        itemId: pending.change.itemId,
        text: pending.change.text + incoming.text,
      },
    };
  }

  if (
    pending.change.type === "turnItemDelta" &&
    incoming.type === "turnItemDelta" &&
    pending.change.turnId === incoming.turnId &&
    pending.change.itemId === incoming.itemId &&
    pending.change.field === incoming.field
  ) {
    if (incoming.replace) {
      return {
        firstSeq: pending.firstSeq,
        lastSeq: seq,
        change: { ...incoming },
      };
    }
    const combinedSpans =
      pending.change.spans?.length || incoming.spans?.length
        ? [...(pending.change.spans ?? []), ...(incoming.spans ?? [])]
        : undefined;
    return {
      firstSeq: pending.firstSeq,
      lastSeq: seq,
      change: {
        type: "turnItemDelta",
        turnId: incoming.turnId,
        itemId: incoming.itemId,
        field: incoming.field,
        text: pending.change.text + incoming.text,
        replace: pending.change.replace,
        truncated: incoming.truncated,
        ...(combinedSpans ? { spans: combinedSpans } : {}),
      },
    };
  }

  return null;
}

interface BatchReducerAccumulator {
  running: ThreadSnapshot;
  hasApplied: boolean;
  pending: PendingCoalescedDelta | null;
}

// Builds a `gap-detected` batch outcome while preserving any contiguous prefix snapshot already reduced.
function makeBatchGapResult(
  acc: BatchReducerAccumulator,
  receivedSeq: number,
): ApplyStreamBatchResult {
  return {
    kind: "gap-detected",
    appliedSnapshot: acc.hasApplied ? acc.running : null,
    expectedSeq: acc.running.seq + 1,
    receivedSeq,
  };
}

// Flushes any accumulated coalesced delta run onto `acc.running`, returning a gap descriptor on miss.
function flushCoalescedDeltaRun(
  acc: BatchReducerAccumulator,
  nowMs: number | undefined,
  detachedTail: boolean,
): ApplyStreamBatchResult | null {
  const pending = acc.pending;
  if (!pending) return null;
  const next = applyThreadChangeAtSeq(
    acc.running,
    pending.lastSeq,
    pending.change,
    nowMs,
    detachedTail,
  );
  if (!next) {
    return makeBatchGapResult(acc, pending.firstSeq);
  }
  acc.running = next;
  acc.hasApplied = true;
  acc.pending = null;
  return null;
}

// Processes one stream event inside `applyStreamDeltaBatch`, returning a gap result if seq continuity breaks.
function stepBatchMessage(
  acc: BatchReducerAccumulator,
  message: StreamEventMessage,
  nowMs: number | undefined,
  detachedTail: boolean,
): ApplyStreamBatchResult | null {
  const expectedSeq = (acc.pending ? acc.pending.lastSeq : acc.running.seq) + 1;
  if (message.seq < expectedSeq) {
    return null;
  }
  if (message.seq !== expectedSeq) {
    return (
      flushCoalescedDeltaRun(acc, nowMs, detachedTail) ??
      makeBatchGapResult(acc, message.seq)
    );
  }

  if (isBatchableDeltaMessage(message)) {
    if (acc.pending) {
      const merged = mergeAdjacentDelta(
        acc.pending,
        message.seq,
        message.change,
      );
      if (merged) {
        acc.pending = merged;
        return null;
      }
      const flushGap = flushCoalescedDeltaRun(acc, nowMs, detachedTail);
      if (flushGap) return flushGap;
    }
    acc.pending = {
      firstSeq: message.seq,
      lastSeq: message.seq,
      change: message.change,
    };
    return null;
  }

  const flushGap = flushCoalescedDeltaRun(acc, nowMs, detachedTail);
  if (flushGap) return flushGap;
  const applied = applyThreadChangeAtSeq(
    acc.running,
    message.seq,
    message.change,
    nowMs,
    detachedTail,
  );
  if (!applied) {
    return makeBatchGapResult(acc, message.seq);
  }
  acc.running = applied;
  acc.hasApplied = true;
  return null;
}

// Reduces an ordered slice of contiguous stream event messages in one pass by coalescing adjacent same-target deltas.
export function applyStreamDeltaBatch(
  current: ThreadSnapshot | null,
  messages: readonly StreamEventMessage[],
  nowMs?: number,
  options?: { detachedTail?: boolean },
): ApplyStreamBatchResult {
  if (current === null) {
    return {
      kind: "gap-detected",
      appliedSnapshot: null,
      expectedSeq: 1,
      receivedSeq: messages[0]?.seq ?? 1,
    };
  }

  const detachedTail = Boolean(options?.detachedTail);
  const acc: BatchReducerAccumulator = {
    running: current,
    hasApplied: false,
    pending: null,
  };

  for (const message of messages) {
    const gap = stepBatchMessage(acc, message, nowMs, detachedTail);
    if (gap) return gap;
  }

  const tailGap = flushCoalescedDeltaRun(acc, nowMs, detachedTail);
  if (tailGap) return tailGap;

  return acc.hasApplied
    ? { kind: "applied", snapshot: acc.running }
    : { kind: "ignored-stale", snapshot: acc.running };
}

/** Coordinates leading-edge paint and per-frame delta batching windows per active subscription generation. */
export interface StreamDeltaBatcher {
  getEffectiveSeq: (
    expectedGen: number,
    threadId: string,
    committedSeq: number | null,
  ) => number | null;
  enqueue: (
    expectedGen: number,
    threadId: string,
    message: StreamEventMessage,
  ) => void;
  drainFor: (expectedGen: number, threadId: string) => StreamEventMessage[];
  clear: () => void;
}

interface PendingFrameBatch {
  generation: number;
  threadId: string;
  messages: StreamEventMessage[];
  lastSeq: number;
}

interface DeltaBatcherRuntime {
  frameWindowOpen: boolean;
  cancelScheduledFrame: (() => void) | null;
  pendingBatch: PendingFrameBatch | null;
  frameScheduler: StreamFrameScheduler;
  getGeneration: () => number;
  onCommitBatch: (
    threadId: string,
    expectedGen: number,
    messages: StreamEventMessage[],
  ) => void;
}

// Cancels any armed frame callback and discards buffered deltas cleanly.
function clearBatcherState(rt: DeltaBatcherRuntime): void {
  if (rt.cancelScheduledFrame) {
    rt.cancelScheduledFrame();
    rt.cancelScheduledFrame = null;
  }
  rt.frameWindowOpen = false;
  rt.pendingBatch = null;
}

// Arms the trailing frame timer for `expectedGen` and keeps re-arming while deltas stay queued.
function openBatcherFrameWindow(
  rt: DeltaBatcherRuntime,
  expectedGen: number,
): void {
  rt.frameWindowOpen = true;
  if (rt.cancelScheduledFrame) {
    rt.cancelScheduledFrame();
    rt.cancelScheduledFrame = null;
  }
  let settled = false;
  const cancel = rt.frameScheduler.schedule(() => {
    settled = true;
    if (rt.cancelScheduledFrame === cancel) {
      rt.cancelScheduledFrame = null;
    }
    if (rt.getGeneration() !== expectedGen) {
      if (rt.pendingBatch?.generation === expectedGen) {
        rt.pendingBatch = null;
      }
      return;
    }
    const batch = rt.pendingBatch;
    if (
      !batch ||
      batch.generation !== expectedGen ||
      batch.messages.length === 0
    ) {
      rt.frameWindowOpen = false;
      rt.pendingBatch = null;
      return;
    }
    rt.pendingBatch = null;
    rt.onCommitBatch(batch.threadId, expectedGen, batch.messages);
    if (rt.getGeneration() === expectedGen && rt.frameWindowOpen) {
      openBatcherFrameWindow(rt, expectedGen);
    }
  });
  if (!settled) {
    rt.cancelScheduledFrame = cancel;
  }
}

// Creates a generation-scoped leading+trailing animation-frame batcher for streaming deltas.
export function createStreamDeltaBatcher(params: {
  frameScheduler: StreamFrameScheduler;
  getGeneration: () => number;
  onCommitBatch: (
    threadId: string,
    expectedGen: number,
    messages: StreamEventMessage[],
  ) => void;
}): StreamDeltaBatcher {
  const rt: DeltaBatcherRuntime = {
    frameWindowOpen: false,
    cancelScheduledFrame: null,
    pendingBatch: null,
    frameScheduler: params.frameScheduler,
    getGeneration: params.getGeneration,
    onCommitBatch: params.onCommitBatch,
  };

  return {
    getEffectiveSeq: (expectedGen, threadId, committedSeq) =>
      rt.getGeneration() === expectedGen &&
      rt.pendingBatch &&
      rt.pendingBatch.generation === expectedGen &&
      rt.pendingBatch.threadId === threadId
        ? rt.pendingBatch.lastSeq
        : committedSeq,

    enqueue: (expectedGen, threadId, message) => {
      if (rt.getGeneration() !== expectedGen) return;
      if (!rt.frameWindowOpen) {
        rt.frameWindowOpen = true;
        rt.onCommitBatch(threadId, expectedGen, [message]);
        if (rt.getGeneration() === expectedGen && rt.frameWindowOpen) {
          openBatcherFrameWindow(rt, expectedGen);
        }
        return;
      }
      if (
        !rt.pendingBatch ||
        rt.pendingBatch.generation !== expectedGen ||
        rt.pendingBatch.threadId !== threadId
      ) {
        rt.pendingBatch = {
          generation: expectedGen,
          threadId,
          messages: [message],
          lastSeq: message.seq,
        };
        return;
      }
      rt.pendingBatch.messages.push(message);
      rt.pendingBatch.lastSeq = message.seq;
      if (rt.pendingBatch.messages.length >= MAX_PENDING_DELTA_BATCH_SIZE) {
        const overflow = rt.pendingBatch;
        rt.pendingBatch = null;
        rt.onCommitBatch(overflow.threadId, expectedGen, overflow.messages);
      }
    },

    drainFor: (expectedGen, threadId) => {
      if (
        rt.getGeneration() !== expectedGen ||
        !rt.pendingBatch ||
        rt.pendingBatch.generation !== expectedGen ||
        rt.pendingBatch.threadId !== threadId
      ) {
        return [];
      }
      const drained = rt.pendingBatch.messages;
      rt.pendingBatch = null;
      return drained;
    },

    clear: () => clearBatcherState(rt),
  };
}
