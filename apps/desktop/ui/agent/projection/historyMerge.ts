/**
 * Pure history-window merge, snapshot reconciliation, and on-demand TurnItemDetail cache
 * pruning helpers separated from real-time stream delta reduction (`reducer.ts`).
 */
import type {
  ThreadHistoryPage,
  ThreadSnapshot,
  TurnItemDetail,
  TurnStatus,
} from "@pamu/contracts";
import { MAX_CACHED_THREADS } from "@/lib/utils";

/** Upper bound on cached thread projections kept in renderer memory across thread switches. */
export const MAX_CACHED_THREAD_PROJECTIONS = MAX_CACHED_THREADS;

/** Upper bound on on-demand full item details cached per thread in renderer memory; overflow evicts least-recently-used entries. */
export const MAX_CACHED_ITEM_DETAILS_PER_THREAD = 64;

export type ThreadConnectionStatus =
  "idle" | "connecting" | "live" | "recovering" | "error";

export interface TurnItemDetailEntry {
  status: "loading" | "loaded" | "error";
  detail: TurnItemDetail | null;
  error: string | null;
}

export interface ThreadProjection {
  threadId: string;
  snapshot: ThreadSnapshot | null;
  status: ThreadConnectionStatus;
  error: string | null;
  gapRecoveries: number;
  itemDetails: Record<string, TurnItemDetailEntry>;
  itemDetailOrder: string[];
  hasNewerHistory: boolean;
  newerCursor: string | null;
  loadingOlder: boolean;
  loadingNewer: boolean;
  historyError: string | null;
  anchoredTurnId: string | null;
  anchorNonce: number;
}

// Checks whether a turn status is still in progress and has not reached a terminal state.
export function isTurnStatusActive(status: TurnStatus): boolean {
  return status === "starting" || status === "running" || status === "stopping";
}

// Checks whether a turn status is terminal (completed, interrupted, or failed).
export function isTurnStatusTerminal(status: TurnStatus): boolean {
  return !isTurnStatusActive(status);
}

// Builds the composite cache key for one on-demand turn item detail record.
export function turnItemDetailKey(turnId: string, itemId: string): string {
  return `${turnId}:${itemId}`;
}

// Retains only cached details belonging to terminal turns that still exist in the replacement snapshot.
export function pruneTurnItemDetailsForSnapshot(
  itemDetails: Record<string, TurnItemDetailEntry>,
  itemDetailOrder: string[],
  snapshot: ThreadSnapshot,
): {
  itemDetails: Record<string, TurnItemDetailEntry>;
  itemDetailOrder: string[];
} {
  if (itemDetailOrder.length === 0) {
    return { itemDetails, itemDetailOrder };
  }
  const terminalTurnIds = new Set<string>();
  for (const turn of snapshot.turns) {
    if (isTurnStatusTerminal(turn.status)) {
      terminalTurnIds.add(turn.id);
    }
  }
  const nextRecord: Record<string, TurnItemDetailEntry> = {};
  const nextOrder: string[] = [];
  for (const key of itemDetailOrder) {
    const separator = key.indexOf(":");
    const turnId = separator === -1 ? "" : key.slice(0, separator);
    const entry = itemDetails[key];
    if (entry && terminalTurnIds.has(turnId)) {
      nextRecord[key] = entry;
      nextOrder.push(key);
    }
  }
  return { itemDetails: nextRecord, itemDetailOrder: nextOrder };
}

// Reconciles an incoming latest-page snapshot against already-loaded older pages without creating gaps or preserving stale data.
export function reconcileIncomingSnapshot(
  current: ThreadSnapshot | null,
  incoming: ThreadSnapshot,
  detachedTail = false,
): ThreadSnapshot {
  if (
    detachedTail &&
    current !== null &&
    current.thread.id === incoming.thread.id
  ) {
    if (incoming.seq < current.seq) {
      return current;
    }
    return {
      ...incoming,
      seq: Math.max(current.seq, incoming.seq),
      turns: current.turns,
      olderCursor: current.olderCursor,
      hasMoreHistory: current.hasMoreHistory,
      totalTurnCount: Math.max(current.totalTurnCount, incoming.totalTurnCount),
      compactionStarting: incoming.compactionStarting,
      queuedFollowups: incoming.queuedFollowups,
      followupPauseReason: incoming.followupPauseReason,
      pendingImmediateFollowupId: incoming.pendingImmediateFollowupId,
    };
  }

  if (
    !current ||
    current.thread.id !== incoming.thread.id ||
    !incoming.hasMoreHistory ||
    incoming.seq < current.seq ||
    incoming.turns.length === 0
  ) {
    return incoming;
  }

  const firstIncomingId = incoming.turns[0]?.id;
  if (!firstIncomingId) {
    return incoming;
  }
  const overlapIndex = current.turns.findIndex(
    (turn) => turn.id === firstIncomingId,
  );
  if (overlapIndex <= 0) {
    return incoming;
  }

  const preservedPrefix = current.turns.slice(0, overlapIndex);
  const mergedTurns = [...preservedPrefix, ...incoming.turns];
  return {
    ...incoming,
    turns: mergedTurns,
    olderCursor: current.olderCursor,
    hasMoreHistory: current.hasMoreHistory,
    totalTurnCount: Math.max(incoming.totalTurnCount, mergedTurns.length),
  };
}

// Prepends an older history page ahead of currently loaded turns without duplicates, out-of-order entries, or seq mutation.
export function prependHistoryPage(
  current: ThreadSnapshot,
  page: ThreadHistoryPage,
): ThreadSnapshot {
  const existingIds = new Set(current.turns.map((turn) => turn.id));
  const uniqueOlder = page.turns.filter((turn) => !existingIds.has(turn.id));
  const mergedTurns =
    uniqueOlder.length > 0 ? [...uniqueOlder, ...current.turns] : current.turns;
  return {
    ...current,
    turns: mergedTurns,
    olderCursor: page.olderCursor,
    hasMoreHistory: page.hasMoreHistory,
    totalTurnCount: Math.max(
      current.totalTurnCount,
      page.totalTurnCount,
      mergedTurns.length,
    ),
  };
}

// Appends a newer history page after an anchored window without duplicates or seq mutation.
export function appendHistoryPage(
  current: ThreadSnapshot,
  page: ThreadHistoryPage,
): {
  snapshot: ThreadSnapshot;
  hasNewerHistory: boolean;
  newerCursor: string | null;
} {
  const merged = current.turns.slice();
  const indexById = new Map<string, number>();
  for (let index = 0; index < merged.length; index += 1) {
    const turn = merged[index];
    if (turn) indexById.set(turn.id, index);
  }
  for (const incoming of page.turns) {
    const existingIndex = indexById.get(incoming.id);
    if (existingIndex !== undefined) {
      merged[existingIndex] = incoming;
    } else {
      indexById.set(incoming.id, merged.length);
      merged.push(incoming);
    }
  }
  return {
    snapshot: {
      ...current,
      turns: merged,
      totalTurnCount: Math.max(
        current.totalTurnCount,
        page.totalTurnCount,
        merged.length,
      ),
    },
    hasNewerHistory: page.hasNewerHistory,
    newerCursor: page.newerCursor,
  };
}

// Replaces the visible turn window with an anchor-loaded page while preserving thread metadata and stream seq continuity.
export function applyAnchoredHistoryPage(
  current: ThreadSnapshot,
  page: ThreadHistoryPage,
): {
  snapshot: ThreadSnapshot;
  hasNewerHistory: boolean;
  newerCursor: string | null;
  anchoredTurnId: string | null;
} {
  return {
    snapshot: {
      ...current,
      turns: page.turns,
      olderCursor: page.olderCursor,
      hasMoreHistory: page.hasMoreHistory,
      totalTurnCount: Math.max(
        current.totalTurnCount,
        page.totalTurnCount,
        page.turns.length,
      ),
    },
    hasNewerHistory: page.hasNewerHistory,
    newerCursor: page.newerCursor,
    anchoredTurnId: page.anchorTurnId,
  };
}
