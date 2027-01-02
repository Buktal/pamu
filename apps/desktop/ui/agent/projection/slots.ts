/**
 * Per-thread stream slot registry backing bounded multi-lease subscriptions
 * inside the thread projection store.
 */

import { LRUCache } from "lru-cache";
import type { ThreadSubscriptionHandle } from "@/agent/client";
import {
  createStreamDeltaBatcher,
  type StreamDeltaBatcher,
  type StreamEventMessage,
  type StreamFrameScheduler,
} from "./streamBatcher";

/** Explicit upper bound on concurrent live thread event streams retained by the renderer. */
export const MAX_CONCURRENT_PROJECTION_STREAMS = 16;

/** Explicit upper bound on retired thread stream generation counters retained to prevent ABA collisions. */
export const MAX_RETIRED_PROJECTION_GENERATIONS = 128;

/** Explicit upper bound on out-of-band events buffered while gap recovery fetches an authoritative snapshot. */
export const MAX_RECOVERY_BUFFER_FRAMES = 512;

/** Exponential backoff delays (ms) used when reconnecting after an unexpected `channel_closed` stream frame. */
export const STREAM_RECONNECT_BACKOFF_MS = [
  250, 500, 1000, 2000, 4000,
] as const;

/** Minimum continuous live duration (ms) before resetting exponential reconnect backoff. */
export const STREAM_RECONNECT_STABLE_WINDOW_MS = 10_000;

/** Reserved lease identifier held by the main stage (`activateThread`). */
export const PRIMARY_STAGE_LEASE_ID = "__primary_stage__";

/** Independent generation, transport handle, delta batcher, and gap-recovery state for one thread stream. */
export interface ThreadStreamSlot {
  threadId: string;
  generation: number;
  handle: ThreadSubscriptionHandle | null;
  connecting: boolean;
  leaseIds: Set<string>;
  deltaBatcher: StreamDeltaBatcher;
  recoveringGeneration: number | null;
  highestGapSeq: number;
  recoveryBuffer: StreamEventMessage[];
  reconnectAttempts: number;
  reconnectTimer: ReturnType<typeof setTimeout> | null;
  stableTimer: ReturnType<typeof setTimeout> | null;
  pendingAnchor: { generation: number; turnId: string } | null;
  lastTouchedAt: number;
}

/** Mutable session coordinator owning bounded stream slots, retired generations, and lifecycle observers. */
export interface ProjectionStoreSession {
  slots: Map<string, ThreadStreamSlot>;
  retiredGenerations: LRUCache<string, number>;
  generationFloor: number;
  nextGenerationSeq: number;
  nextLeaseSeq: number;
  nextTouchSeq: number;
  metadataListeners: Set<(threadId: string) => void>;
  checkpointPrunedListeners: Set<(threadId: string, turnId: string) => void>;
  threadDeletedListeners: Set<(threadId: string) => void>;
  onSlotMembershipChange?: (threadId: string, active: boolean) => void;
}

// Creates a fresh multi-lease projection session with monotonic generation tracking.
export function createProjectionSession(
  onSlotMembershipChange?: (threadId: string, active: boolean) => void,
): ProjectionStoreSession {
  return {
    slots: new Map(),
    retiredGenerations: new LRUCache<string, number>({
      max: MAX_RETIRED_PROJECTION_GENERATIONS,
    }),
    generationFloor: 0,
    nextGenerationSeq: 0,
    nextLeaseSeq: 0,
    nextTouchSeq: 0,
    metadataListeners: new Set(),
    checkpointPrunedListeners: new Set(),
    threadDeletedListeners: new Set(),
    onSlotMembershipChange,
  };
}

// Allocates a strictly monotonic generation token across slot resets, evictions, and store resets.
export function nextSlotGeneration(session: ProjectionStoreSession): number {
  session.nextGenerationSeq += 1;
  return session.nextGenerationSeq;
}

// Advances the monotonic touch sequence and updates `slot.lastTouchedAt` for deterministic LRU eviction.
export function touchSlot(
  session: ProjectionStoreSession,
  slot: ThreadStreamSlot,
): void {
  session.nextTouchSeq += 1;
  slot.lastTouchedAt = session.nextTouchSeq;
}

// Returns the existing slot for `threadId` or creates one continuing from its last retired generation.
export function ensureStreamSlot(params: {
  session: ProjectionStoreSession;
  threadId: string;
  frameScheduler: StreamFrameScheduler;
  onCommitBatch: (
    threadId: string,
    expectedGen: number,
    messages: StreamEventMessage[],
  ) => void;
}): ThreadStreamSlot {
  const { session, threadId, frameScheduler, onCommitBatch } = params;
  const existing = session.slots.get(threadId);
  if (existing) {
    touchSlot(session, existing);
    return existing;
  }
  const initialGen = nextSlotGeneration(session);
  session.retiredGenerations.delete(threadId);
  let slotRef: ThreadStreamSlot | null = null;
  const deltaBatcher = createStreamDeltaBatcher({
    frameScheduler,
    getGeneration: () => slotRef?.generation ?? initialGen,
    onCommitBatch,
  });
  const slot: ThreadStreamSlot = {
    threadId,
    generation: initialGen,
    handle: null,
    connecting: false,
    leaseIds: new Set(),
    deltaBatcher,
    recoveringGeneration: null,
    highestGapSeq: 0,
    recoveryBuffer: [],
    reconnectAttempts: 0,
    reconnectTimer: null,
    stableTimer: null,
    pendingAnchor: null,
    lastTouchedAt: 0,
  };
  slotRef = slot;
  touchSlot(session, slot);
  session.slots.set(threadId, slot);
  session.onSlotMembershipChange?.(threadId, true);
  return slot;
}

// Clears both reconnect backoff and stable-window timers armed on `slot`.
export function clearSlotTimers(slot: ThreadStreamSlot): void {
  if (slot.reconnectTimer !== null) {
    clearTimeout(slot.reconnectTimer);
    slot.reconnectTimer = null;
  }
  if (slot.stableTimer !== null) {
    clearTimeout(slot.stableTimer);
    slot.stableTimer = null;
  }
}

// Invalidates, records the retired generation, clears, and detaches one stream slot synchronously.
function detachSlotHandle(
  session: ProjectionStoreSession,
  threadId: string,
  notify = true,
): ThreadSubscriptionHandle | null {
  const slot = session.slots.get(threadId);
  if (!slot) return null;
  slot.generation = nextSlotGeneration(session);
  session.retiredGenerations.set(threadId, slot.generation);
  slot.connecting = false;
  slot.recoveringGeneration = null;
  slot.highestGapSeq = 0;
  slot.recoveryBuffer = [];
  clearSlotTimers(slot);
  slot.pendingAnchor = null;
  slot.deltaBatcher.clear();
  slot.leaseIds.clear();
  const handle = slot.handle;
  slot.handle = null;
  session.slots.delete(threadId);
  if (notify) {
    session.onSlotMembershipChange?.(threadId, false);
  }
  return handle;
}

// Invalidates, detaches, and awaits unsubscription for one thread stream slot.
export async function closeAndDeleteSlot(
  session: ProjectionStoreSession,
  threadId: string,
): Promise<void> {
  const handle = detachSlotHandle(session, threadId);
  if (handle) {
    await handle.unsubscribe();
  }
}

// Invalidates and detaches one stream slot synchronously, letting unsubscribe settle in the background.
export function detachAndCloseSlot(
  session: ProjectionStoreSession,
  threadId: string,
): void {
  const handle = detachSlotHandle(session, threadId);
  if (handle) {
    void Promise.resolve(handle.unsubscribe()).catch(() => {});
  }
}

// Evicts the least-recently-touched non-primary stream slot when capacity is reached.
export function evictOldestNonPrimarySlot(
  session: ProjectionStoreSession,
  maxStreams: number = MAX_CONCURRENT_PROJECTION_STREAMS,
): void {
  while (session.slots.size >= maxStreams) {
    let victimId: string | null = null;
    let oldestTouch = Number.POSITIVE_INFINITY;
    for (const [id, slot] of session.slots.entries()) {
      if (slot.leaseIds.has(PRIMARY_STAGE_LEASE_ID)) continue;
      if (slot.lastTouchedAt < oldestTouch) {
        oldestTouch = slot.lastTouchedAt;
        victimId = id;
      }
    }
    if (!victimId) break;
    detachAndCloseSlot(session, victimId);
  }
}

// Bumps and records a retired generation token for `threadId` even when no stream slot is active.
export function retireThreadGeneration(
  session: ProjectionStoreSession,
  threadId: string,
): number {
  const retired = nextSlotGeneration(session);
  session.retiredGenerations.set(threadId, retired);
  return retired;
}

// Detaches and clears every open stream slot and advances the session generation floor across reset.
export function releaseAllSlots(session: ProjectionStoreSession): void {
  for (const threadId of [...session.slots.keys()]) {
    const handle = detachSlotHandle(session, threadId, false);
    if (handle) {
      void Promise.resolve(handle.unsubscribe()).catch(() => {});
    }
  }
  session.nextGenerationSeq += 1;
  session.generationFloor = session.nextGenerationSeq;
  session.retiredGenerations.clear();
}

// Returns the active slot generation, last retired generation, or post-reset generation floor.
export function readThreadGeneration(
  session: ProjectionStoreSession,
  threadId: string,
): number {
  return (
    session.slots.get(threadId)?.generation ??
    session.retiredGenerations.get(threadId) ??
    session.generationFloor
  );
}
