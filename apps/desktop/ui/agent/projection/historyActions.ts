/**
 * History pagination and cross-page anchor actions for the thread projection store.
 * Keeps cursor paging, anchor-window loading, repeat-jump nonces, and latest-tail resets cohesive and testable.
 */

import type { ThreadSnapshot } from "@pamu/contracts";
import { LRUCache } from "lru-cache";
import {
  fetchThreadSnapshot,
  getThreadHistoryAroundTurn,
  getThreadHistoryPage,
} from "@/agent/client";
import { extractErrorMessage } from "@/i18n";
import {
  appendHistoryPage,
  applyAnchoredHistoryPage,
  prependHistoryPage,
  pruneTurnItemDetailsForSnapshot,
  type ThreadProjection,
} from "./historyMerge";

export interface ProjectionEntryFields {
  snapshot?: ThreadSnapshot | null;
  status: ThreadProjection["status"];
  error: string | null;
  gapRecoveries?: number;
  pruneForSnapshot?: ThreadSnapshot;
  hasNewerHistory?: boolean;
  newerCursor?: string | null;
  loadingOlder?: boolean;
  loadingNewer?: boolean;
  historyError?: string | null;
  anchoredTurnId?: string | null;
  anchorNonce?: number;
}

export interface ProjectionHistoryActions {
  loadOlderHistory: (threadId: string) => Promise<boolean>;
  loadNewerHistory: (threadId: string) => Promise<boolean>;
  loadHistoryAroundTurn: (threadId: string, turnId: string) => Promise<boolean>;
  jumpToLatestHistory: (threadId: string) => Promise<void>;
  clearAnchoredTurn: (threadId: string) => void;
}

// Builds a ThreadProjection entry while preserving existing detail caches and pagination flags unless overridden.
export function buildProjectionEntry(
  threadId: string,
  previous: ThreadProjection | undefined,
  fields: ProjectionEntryFields,
): ThreadProjection {
  const details = fields.pruneForSnapshot
    ? pruneTurnItemDetailsForSnapshot(
        previous?.itemDetails ?? {},
        previous?.itemDetailOrder ?? [],
        fields.pruneForSnapshot,
      )
    : {
        itemDetails: previous?.itemDetails ?? {},
        itemDetailOrder: previous?.itemDetailOrder ?? [],
      };
  return {
    threadId,
    snapshot:
      fields.snapshot !== undefined
        ? fields.snapshot
        : (previous?.snapshot ?? null),
    status: fields.status,
    error: fields.error,
    gapRecoveries: fields.gapRecoveries ?? previous?.gapRecoveries ?? 0,
    itemDetails: details.itemDetails,
    itemDetailOrder: details.itemDetailOrder,
    hasNewerHistory:
      fields.hasNewerHistory ?? previous?.hasNewerHistory ?? false,
    newerCursor:
      fields.newerCursor !== undefined
        ? fields.newerCursor
        : (previous?.newerCursor ?? null),
    loadingOlder: fields.loadingOlder ?? previous?.loadingOlder ?? false,
    loadingNewer: fields.loadingNewer ?? previous?.loadingNewer ?? false,
    historyError:
      fields.historyError !== undefined
        ? fields.historyError
        : (previous?.historyError ?? null),
    anchoredTurnId:
      fields.anchoredTurnId !== undefined
        ? fields.anchoredTurnId
        : (previous?.anchoredTurnId ?? null),
    anchorNonce: fields.anchorNonce ?? previous?.anchorNonce ?? 0,
  };
}

interface HistoryActionContext {
  getGeneration: (threadId: string) => number;
  hasActiveStream: (threadId: string) => boolean;
  getProjection: (threadId: string) => ThreadProjection | undefined;
  hasProjection: (threadId: string) => boolean;
  flushPendingDeltas: (threadId: string) => void;
  writeProjection: (
    threadId: string,
    updater: (previous: ThreadProjection | undefined) => ThreadProjection,
  ) => void;
  syncThreadSnapshot: (threadId: string) => Promise<void>;
  fetchAndCommitMonotonicSnapshot: (
    threadId: string,
    expectedGen: number,
    nextStatus: (
      prev: ThreadProjection | undefined,
    ) => ThreadProjection["status"],
    options?: { resetToLatest?: boolean; shouldCommit?: () => boolean },
  ) => Promise<ThreadSnapshot | null>;
}

/** Explicit upper bound on per-thread history anchor sequence counters retained by the projection store. */
export const MAX_TRACKED_ANCHOR_SEQUENCES = 64;

type AnchorSequenceMap = LRUCache<string, number>;

let nextGlobalAnchorSeq = 0;

// Assigns a strictly monotonic anchor request sequence number across LRU evictions and store resets.
function nextAnchorSeq(map: AnchorSequenceMap, threadId: string): number {
  nextGlobalAnchorSeq += 1;
  map.set(threadId, nextGlobalAnchorSeq);
  return nextGlobalAnchorSeq;
}

// Loads the next older history page via cursor and prepends it ahead of currently loaded turns.
async function loadOlderHistoryPage(
  ctx: HistoryActionContext,
  threadId: string,
): Promise<boolean> {
  ctx.flushPendingDeltas(threadId);
  const currentProj = ctx.getProjection(threadId);
  const snapshot = currentProj?.snapshot;
  if (
    !currentProj ||
    !snapshot?.hasMoreHistory ||
    !snapshot.olderCursor ||
    currentProj.loadingOlder
  ) {
    return false;
  }
  const requestCursor = snapshot.olderCursor;
  ctx.writeProjection(threadId, (prev) =>
    buildProjectionEntry(threadId, prev, {
      status: prev?.status ?? "live",
      error: prev?.error ?? null,
      loadingOlder: true,
      historyError: null,
    }),
  );
  try {
    const page = await getThreadHistoryPage({
      threadId,
      cursor: requestCursor,
      direction: "older",
    });
    ctx.flushPendingDeltas(threadId);
    const latestProj = ctx.getProjection(threadId);
    if (!latestProj?.snapshot) return false;
    // Discard stale page completion if the thread was replaced with a different anchor window mid-flight.
    if (latestProj.snapshot.olderCursor !== requestCursor) {
      ctx.writeProjection(threadId, (prev) =>
        buildProjectionEntry(threadId, prev, {
          status: prev?.status ?? "live",
          error: prev?.error ?? null,
          loadingOlder: false,
        }),
      );
      return false;
    }
    const merged = prependHistoryPage(latestProj.snapshot, page);
    ctx.writeProjection(threadId, (prev) =>
      buildProjectionEntry(threadId, prev, {
        snapshot: merged,
        status: prev?.status ?? "live",
        error: prev?.error ?? null,
        loadingOlder: false,
        historyError: null,
      }),
    );
    return true;
  } catch (error) {
    if (!ctx.hasProjection(threadId)) return false;
    ctx.writeProjection(threadId, (prev) =>
      buildProjectionEntry(threadId, prev, {
        status: prev?.status ?? "live",
        error: prev?.error ?? null,
        loadingOlder: false,
        historyError: extractErrorMessage(error),
      }),
    );
    return false;
  }
}

// Loads the next newer history page from an anchored window and re-syncs live tail once reached.
async function loadNewerHistoryPage(
  ctx: HistoryActionContext,
  threadId: string,
): Promise<boolean> {
  ctx.flushPendingDeltas(threadId);
  const currentProj = ctx.getProjection(threadId);
  const snapshot = currentProj?.snapshot;
  if (
    !currentProj ||
    !snapshot ||
    !currentProj.hasNewerHistory ||
    !currentProj.newerCursor ||
    currentProj.loadingNewer
  ) {
    return false;
  }
  const requestCursor = currentProj.newerCursor;
  ctx.writeProjection(threadId, (prev) =>
    buildProjectionEntry(threadId, prev, {
      status: prev?.status ?? "live",
      error: prev?.error ?? null,
      loadingNewer: true,
      historyError: null,
    }),
  );
  try {
    const page = await getThreadHistoryPage({
      threadId,
      cursor: requestCursor,
      direction: "newer",
    });
    ctx.flushPendingDeltas(threadId);
    const latestProj = ctx.getProjection(threadId);
    if (!latestProj?.snapshot) return false;
    if (latestProj.newerCursor !== requestCursor) {
      ctx.writeProjection(threadId, (prev) =>
        buildProjectionEntry(threadId, prev, {
          status: prev?.status ?? "live",
          error: prev?.error ?? null,
          loadingNewer: false,
        }),
      );
      return false;
    }
    const appended = appendHistoryPage(latestProj.snapshot, page);
    ctx.writeProjection(threadId, (prev) =>
      buildProjectionEntry(threadId, prev, {
        snapshot: appended.snapshot,
        status: prev?.status ?? "live",
        error: prev?.error ?? null,
        hasNewerHistory: appended.hasNewerHistory,
        newerCursor: appended.newerCursor,
        loadingNewer: false,
        historyError: null,
      }),
    );
    if (!appended.hasNewerHistory && ctx.hasActiveStream(threadId)) {
      void ctx.syncThreadSnapshot(threadId);
    }
    return true;
  } catch (error) {
    if (!ctx.hasProjection(threadId)) return false;
    ctx.writeProjection(threadId, (prev) =>
      buildProjectionEntry(threadId, prev, {
        status: prev?.status ?? "live",
        error: prev?.error ?? null,
        loadingNewer: false,
        historyError: extractErrorMessage(error),
      }),
    );
    return false;
  }
}

// Loads a contiguous history window centered on turnId (or bumps anchorNonce if already loaded for repeat jumps).
async function loadHistoryWindowAroundTurn(
  ctx: HistoryActionContext,
  anchorSeq: AnchorSequenceMap,
  threadId: string,
  turnId: string,
): Promise<boolean> {
  ctx.flushPendingDeltas(threadId);
  const expectedGen = ctx.getGeneration(threadId);
  const requestSeq = nextAnchorSeq(anchorSeq, threadId);
  const existing = ctx.getProjection(threadId);
  if (existing?.snapshot?.turns.some((turn) => turn.id === turnId)) {
    ctx.writeProjection(threadId, (prev) =>
      buildProjectionEntry(threadId, prev, {
        status: prev?.status ?? "live",
        error: prev?.error ?? null,
        loadingOlder: false,
        anchoredTurnId: turnId,
        anchorNonce: (prev?.anchorNonce ?? 0) + 1,
        historyError: null,
      }),
    );
    return true;
  }
  ctx.writeProjection(threadId, (prev) =>
    buildProjectionEntry(threadId, prev, {
      status: prev?.status ?? "connecting",
      error: prev?.error ?? null,
      loadingOlder: true,
      historyError: null,
    }),
  );
  try {
    const baseSnapshot =
      ctx.getProjection(threadId)?.snapshot ??
      (await fetchThreadSnapshot(threadId));
    if (
      ctx.getGeneration(threadId) !== expectedGen ||
      requestSeq !== anchorSeq.peek(threadId)
    ) {
      return false;
    }
    const page = await getThreadHistoryAroundTurn({
      threadId,
      turnId,
    });
    if (
      ctx.getGeneration(threadId) !== expectedGen ||
      requestSeq !== anchorSeq.peek(threadId)
    ) {
      return false;
    }
    ctx.flushPendingDeltas(threadId);
    const latestSnapshot =
      ctx.getProjection(threadId)?.snapshot ?? baseSnapshot;
    const anchored = applyAnchoredHistoryPage(latestSnapshot, page);
    ctx.writeProjection(threadId, (prev) =>
      buildProjectionEntry(threadId, prev, {
        snapshot: anchored.snapshot,
        status: prev?.status === "error" ? "live" : (prev?.status ?? "live"),
        error: null,
        pruneForSnapshot: anchored.snapshot,
        hasNewerHistory: anchored.hasNewerHistory,
        newerCursor: anchored.newerCursor,
        loadingOlder: false,
        loadingNewer: false,
        historyError: null,
        anchoredTurnId: anchored.anchoredTurnId ?? turnId,
        anchorNonce: (prev?.anchorNonce ?? 0) + 1,
      }),
    );
    return true;
  } catch (error) {
    if (
      ctx.getGeneration(threadId) !== expectedGen ||
      requestSeq !== anchorSeq.peek(threadId) ||
      !ctx.hasProjection(threadId)
    ) {
      return false;
    }
    ctx.writeProjection(threadId, (prev) =>
      buildProjectionEntry(threadId, prev, {
        status: prev?.status ?? "live",
        error: prev?.error ?? null,
        loadingOlder: false,
        historyError: extractErrorMessage(error),
      }),
    );
    return false;
  }
}

// Resets an anchored historical window back to the authoritative latest live snapshot.
async function resetHistoryToLatest(
  ctx: HistoryActionContext,
  anchorSeq: AnchorSequenceMap,
  threadId: string,
): Promise<void> {
  ctx.flushPendingDeltas(threadId);
  const expectedGen = ctx.getGeneration(threadId);
  const requestSeq = nextAnchorSeq(anchorSeq, threadId);
  try {
    await ctx.fetchAndCommitMonotonicSnapshot(
      threadId,
      expectedGen,
      (prev) => (prev?.status === "error" ? "live" : (prev?.status ?? "live")),
      {
        resetToLatest: true,
        shouldCommit: () =>
          ctx.getGeneration(threadId) === expectedGen &&
          requestSeq === anchorSeq.peek(threadId),
      },
    );
  } catch (error) {
    if (
      ctx.getGeneration(threadId) !== expectedGen ||
      requestSeq !== anchorSeq.peek(threadId) ||
      !ctx.hasProjection(threadId)
    ) {
      return;
    }
    ctx.writeProjection(threadId, (prev) =>
      buildProjectionEntry(threadId, prev, {
        status: prev?.status ?? "live",
        error: prev?.error ?? null,
        loadingOlder: false,
        loadingNewer: false,
        historyError: extractErrorMessage(error),
      }),
    );
  }
}

// Clears the visual anchored-turn highlight once the jump settles or the user scrolls away.
function clearProjectionAnchoredTurn(
  ctx: HistoryActionContext,
  threadId: string,
): void {
  if (!ctx.getProjection(threadId)?.anchoredTurnId) return;
  ctx.writeProjection(threadId, (prev) =>
    buildProjectionEntry(threadId, prev, {
      status: prev?.status ?? "live",
      error: prev?.error ?? null,
      anchoredTurnId: null,
    }),
  );
}

// Creates cursor-pagination, anchor-window, and latest-reset actions bound to a projection store instance.
export function createProjectionHistoryActions(
  ctx: HistoryActionContext,
): ProjectionHistoryActions & { resetAnchorSequences: () => void } {
  const anchorSeq: AnchorSequenceMap = new LRUCache<string, number>({
    max: MAX_TRACKED_ANCHOR_SEQUENCES,
  });

  return {
    loadOlderHistory: (threadId) => loadOlderHistoryPage(ctx, threadId),
    loadNewerHistory: (threadId) => loadNewerHistoryPage(ctx, threadId),
    loadHistoryAroundTurn: (threadId, turnId) =>
      loadHistoryWindowAroundTurn(ctx, anchorSeq, threadId, turnId),
    jumpToLatestHistory: (threadId) =>
      resetHistoryToLatest(ctx, anchorSeq, threadId),
    clearAnchoredTurn: (threadId) => clearProjectionAnchoredTurn(ctx, threadId),
    resetAnchorSequences: () => anchorSeq.clear(),
  };
}
