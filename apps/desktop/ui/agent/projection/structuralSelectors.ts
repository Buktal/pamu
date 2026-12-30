/**
 * Structural thread projection selectors isolating parent shells (`DesktopShell`, `ThreadView`)
 * from high-frequency active-turn `textDelta` and `turnItemDelta` streaming mutations while
 * providing an O(1)-fast-path `useLiveTailTurns` hook for isolated live-tail regions.
 */

import type { ThreadSnapshot, Turn } from "@pamu/contracts";
import { useCallback, useRef, useSyncExternalStore } from "react";
import { isTurnStatusActive, type ThreadProjection } from "./historyMerge";
import { threadProjectionStore } from "./store";

// Returns whether an active turn contains a running or queued inline compaction item.
function hasInlineActiveCompactionItem(turn: Turn): boolean {
  return turn.items.some(
    (item) =>
      item.kind === "compaction" &&
      (item.status === "running" || item.status === "queued"),
  );
}

// Returns whether an active turn contains a queued compaction item.
function hasQueuedCompactionItem(turn: Turn): boolean {
  return turn.items.some(
    (item) => item.kind === "compaction" && item.status === "queued",
  );
}

// Compares subagent items across two active turns by reference in order without allocating intermediate arrays.
function areActiveTurnSubagentsEqual(prev: Turn, next: Turn): boolean {
  let prevIdx = 0;
  let nextIdx = 0;
  const prevItems = prev.items;
  const nextItems = next.items;
  while (true) {
    while (
      prevIdx < prevItems.length &&
      prevItems[prevIdx]?.kind !== "subagent_summary"
    ) {
      prevIdx += 1;
    }
    while (
      nextIdx < nextItems.length &&
      nextItems[nextIdx]?.kind !== "subagent_summary"
    ) {
      nextIdx += 1;
    }
    const prevDone = prevIdx >= prevItems.length;
    const nextDone = nextIdx >= nextItems.length;
    if (prevDone && nextDone) return true;
    if (prevDone !== nextDone) return false;
    if (prevItems[prevIdx] !== nextItems[nextIdx]) return false;
    prevIdx += 1;
    nextIdx += 1;
  }
}

// Checks whether two active tail turns are structurally identical while ignoring textDelta and turnItemDelta content updates.
function areActiveTurnsStructurallyEqual(prev: Turn, next: Turn): boolean {
  if (prev === next) return true;
  return (
    prev.id === next.id &&
    prev.status === next.status &&
    prev.kind === next.kind &&
    prev.prompt === next.prompt &&
    prev.error === next.error &&
    prev.failure === next.failure &&
    prev.checkpoint === next.checkpoint &&
    prev.completedAt === next.completedAt &&
    hasInlineActiveCompactionItem(prev) ===
      hasInlineActiveCompactionItem(next) &&
    hasQueuedCompactionItem(prev) === hasQueuedCompactionItem(next) &&
    areActiveTurnSubagentsEqual(prev, next)
  );
}

// Checks whether two turn lists share identical frozen turn references and structurally equal trailing active turns.
function areTurnListsStructurallyEqual(
  prevTurns: readonly Turn[],
  nextTurns: readonly Turn[],
): boolean {
  if (prevTurns === nextTurns) return true;
  if (prevTurns.length !== nextTurns.length) return false;

  let splitIndex = prevTurns.length;
  while (
    splitIndex > 0 &&
    isTurnStatusActive(prevTurns[splitIndex - 1]?.status ?? "completed")
  ) {
    splitIndex -= 1;
  }

  for (let index = 0; index < splitIndex; index += 1) {
    if (prevTurns[index] !== nextTurns[index]) return false;
  }

  for (let index = splitIndex; index < prevTurns.length; index += 1) {
    const prevTurn = prevTurns[index];
    const nextTurn = nextTurns[index];
    if (!prevTurn || !nextTurn) return false;
    if (!isTurnStatusActive(nextTurn.status)) return false;
    if (!areActiveTurnsStructurallyEqual(prevTurn, nextTurn)) return false;
  }
  return true;
}

// Checks whether two thread snapshots are structurally equivalent for shell and ThreadView rendering.
function areSnapshotsStructurallyEqual(
  prev: ThreadSnapshot | null,
  next: ThreadSnapshot | null,
): boolean {
  if (prev === next) return true;
  if (!prev || !next) return false;
  return (
    prev.thread === next.thread &&
    prev.totalTurnCount === next.totalTurnCount &&
    prev.hasMoreHistory === next.hasMoreHistory &&
    prev.requests === next.requests &&
    prev.plan === next.plan &&
    prev.notices === next.notices &&
    prev.capabilities === next.capabilities &&
    prev.compactionStarting === next.compactionStarting &&
    prev.queuedFollowups === next.queuedFollowups &&
    prev.followupPauseReason === next.followupPauseReason &&
    prev.pendingImmediateFollowupId === next.pendingImmediateFollowupId &&
    areTurnListsStructurallyEqual(prev.turns, next.turns)
  );
}

// Compares two ThreadProjection records structurally, ignoring active-turn textDelta and turnItemDelta mutations.
export function areThreadProjectionsStructurallyEqual(
  prev: ThreadProjection | null,
  next: ThreadProjection | null,
): boolean {
  if (prev === next) return true;
  if (!prev || !next) return false;
  return (
    prev.threadId === next.threadId &&
    prev.status === next.status &&
    prev.error === next.error &&
    prev.hasNewerHistory === next.hasNewerHistory &&
    prev.loadingOlder === next.loadingOlder &&
    prev.loadingNewer === next.loadingNewer &&
    prev.historyError === next.historyError &&
    prev.anchoredTurnId === next.anchoredTurnId &&
    prev.anchorNonce === next.anchorNonce &&
    areSnapshotsStructurallyEqual(prev.snapshot, next.snapshot)
  );
}

// Subscribes to threadProjectionStore and notifies only when structural thread fields or frozen turns change.
export function useThreadStructuralProjection(
  threadId: string | null,
): ThreadProjection | null {
  const cacheRef = useRef<{
    threadId: string | null;
    lastRaw: ThreadProjection | null;
    stable: ThreadProjection | null;
  }>({ threadId: null, lastRaw: null, stable: null });

  const subscribe = useCallback(
    (onStoreChange: () => void) =>
      threadProjectionStore.subscribe(onStoreChange),
    [],
  );

  const getSnapshot = useCallback((): ThreadProjection | null => {
    const current = threadId
      ? (threadProjectionStore.getState().projections[threadId] ?? null)
      : null;
    const cache = cacheRef.current;
    if (cache.threadId === threadId && Object.is(cache.lastRaw, current)) {
      return cache.stable;
    }
    cache.threadId = threadId;
    cache.lastRaw = current;
    if (!areThreadProjectionsStructurallyEqual(cache.stable, current)) {
      cache.stable = current;
    }
    return cache.stable;
  }, [threadId]);

  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

// Subscribes directly to active live-tail Turn records by ID with an O(1) storeTurns reference fast-path.
export function useLiveTailTurns(
  threadId: string,
  turnIds: readonly string[],
): readonly (Turn | null)[] {
  const cacheRef = useRef<{
    threadId: string;
    lastTurnIds: readonly string[];
    lastStoreTurns: readonly Turn[] | undefined;
    turns: readonly (Turn | null)[];
  }>({
    threadId: "",
    lastTurnIds: [],
    lastStoreTurns: undefined,
    turns: [],
  });

  const subscribe = useCallback(
    (onStoreChange: () => void) =>
      threadProjectionStore.subscribe(onStoreChange),
    [],
  );

  const getSnapshot = useCallback((): readonly (Turn | null)[] => {
    const storeTurns =
      threadProjectionStore.getState().projections[threadId]?.snapshot?.turns;
    const prev = cacheRef.current;
    if (
      prev.threadId === threadId &&
      prev.lastTurnIds === turnIds &&
      prev.lastStoreTurns === storeTurns
    ) {
      return prev.turns;
    }
    const nextTurns = turnIds.map((turnId) => {
      if (!storeTurns) return null;
      for (let i = storeTurns.length - 1; i >= 0; i -= 1) {
        const candidate = storeTurns[i];
        if (candidate?.id === turnId) return candidate;
      }
      return null;
    });
    if (
      prev.threadId === threadId &&
      prev.turns.length === nextTurns.length &&
      prev.turns.every((turn, index) => turn === nextTurns[index])
    ) {
      cacheRef.current = {
        threadId,
        lastTurnIds: turnIds,
        lastStoreTurns: storeTurns,
        turns: prev.turns,
      };
      return prev.turns;
    }
    cacheRef.current = {
      threadId,
      lastTurnIds: turnIds,
      lastStoreTurns: storeTurns,
      turns: nextTurns,
    };
    return nextTurns;
  }, [threadId, turnIds]);

  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
