/**
 * History pagination and cross-page anchor actions for the thread projection store.
 * Keeps cursor paging, anchor-window loading, repeat-jump nonces, and latest-tail resets cohesive and testable.
 */

import type {
  HistoryPageDirection,
  ThreadHistoryPage,
  ThreadSnapshot,
} from "@pamu/contracts";
import { extractErrorMessage } from "@/i18n";
import {
  appendHistoryPage,
  applyAnchoredHistoryPage,
  prependHistoryPage,
  pruneTurnItemDetailsForSnapshot,
  type ThreadProjection,
} from "./reducer";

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

export interface ProjectionHistoryTransport {
  fetchThreadSnapshot: (threadId: string) => Promise<ThreadSnapshot>;
  getThreadHistoryPage: (params: {
    threadId: string;
    cursor: string;
    direction?: HistoryPageDirection;
  }) => Promise<ThreadHistoryPage>;
  getThreadHistoryAroundTurn: (params: {
    threadId: string;
    turnId: string;
  }) => Promise<ThreadHistoryPage>;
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

interface HistoryActionDeps {
  transport: ProjectionHistoryTransport;
  getGeneration: () => number;
  getActiveThreadId: () => string | null;
  getProjection: (threadId: string) => ThreadProjection | undefined;
  hasProjection: (threadId: string) => boolean;
  flushPendingDeltas: (threadId: string) => void;
  writeProjection: (
    threadId: string,
    updater: (previous: ThreadProjection | undefined) => ThreadProjection,
  ) => void;
  syncActiveThreadSnapshot: () => Promise<void>;
  fetchAndCommitMonotonicSnapshot: (
    threadId: string,
    expectedGen: number,
    nextStatus: (
      prev: ThreadProjection | undefined,
    ) => ThreadProjection["status"],
    options?: { resetToLatest?: boolean; shouldCommit?: () => boolean },
  ) => Promise<ThreadSnapshot | null>;
}

interface AnchorSequenceTracker {
  current: number;
}

// Loads the next older history page via cursor and prepends it ahead of currently loaded turns.
async function loadOlderHistoryPage(
  deps: HistoryActionDeps,
  threadId: string,
): Promise<boolean> {
  deps.flushPendingDeltas(threadId);
  const currentProj = deps.getProjection(threadId);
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
  deps.writeProjection(threadId, (prev) =>
    buildProjectionEntry(threadId, prev, {
      status: prev?.status ?? "live",
      error: prev?.error ?? null,
      loadingOlder: true,
      historyError: null,
    }),
  );
  try {
    const page = await deps.transport.getThreadHistoryPage({
      threadId,
      cursor: requestCursor,
      direction: "older",
    });
    deps.flushPendingDeltas(threadId);
    const latestProj = deps.getProjection(threadId);
    if (!latestProj?.snapshot) return false;
    // Discard stale page completion if the thread was replaced with a different anchor window mid-flight.
    if (latestProj.snapshot.olderCursor !== requestCursor) {
      deps.writeProjection(threadId, (prev) =>
        buildProjectionEntry(threadId, prev, {
          status: prev?.status ?? "live",
          error: prev?.error ?? null,
          loadingOlder: false,
        }),
      );
      return false;
    }
    const merged = prependHistoryPage(latestProj.snapshot, page);
    deps.writeProjection(threadId, (prev) =>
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
    if (!deps.hasProjection(threadId)) return false;
    deps.writeProjection(threadId, (prev) =>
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
  deps: HistoryActionDeps,
  threadId: string,
): Promise<boolean> {
  deps.flushPendingDeltas(threadId);
  const currentProj = deps.getProjection(threadId);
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
  deps.writeProjection(threadId, (prev) =>
    buildProjectionEntry(threadId, prev, {
      status: prev?.status ?? "live",
      error: prev?.error ?? null,
      loadingNewer: true,
      historyError: null,
    }),
  );
  try {
    const page = await deps.transport.getThreadHistoryPage({
      threadId,
      cursor: requestCursor,
      direction: "newer",
    });
    deps.flushPendingDeltas(threadId);
    const latestProj = deps.getProjection(threadId);
    if (!latestProj?.snapshot) return false;
    if (latestProj.newerCursor !== requestCursor) {
      deps.writeProjection(threadId, (prev) =>
        buildProjectionEntry(threadId, prev, {
          status: prev?.status ?? "live",
          error: prev?.error ?? null,
          loadingNewer: false,
        }),
      );
      return false;
    }
    const appended = appendHistoryPage(latestProj.snapshot, page);
    deps.writeProjection(threadId, (prev) =>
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
    if (!appended.hasNewerHistory && deps.getActiveThreadId() === threadId) {
      void deps.syncActiveThreadSnapshot();
    }
    return true;
  } catch (error) {
    if (!deps.hasProjection(threadId)) return false;
    deps.writeProjection(threadId, (prev) =>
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
  deps: HistoryActionDeps,
  anchorSeq: AnchorSequenceTracker,
  threadId: string,
  turnId: string,
): Promise<boolean> {
  deps.flushPendingDeltas(threadId);
  const expectedGen = deps.getGeneration();
  const requestSeq = ++anchorSeq.current;
  const existing = deps.getProjection(threadId);
  if (existing?.snapshot?.turns.some((turn) => turn.id === turnId)) {
    deps.writeProjection(threadId, (prev) =>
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
  deps.writeProjection(threadId, (prev) =>
    buildProjectionEntry(threadId, prev, {
      status: prev?.status ?? "connecting",
      error: prev?.error ?? null,
      loadingOlder: true,
      historyError: null,
    }),
  );
  try {
    const baseSnapshot =
      deps.getProjection(threadId)?.snapshot ??
      (await deps.transport.fetchThreadSnapshot(threadId));
    if (
      deps.getGeneration() !== expectedGen ||
      requestSeq !== anchorSeq.current
    ) {
      return false;
    }
    const page = await deps.transport.getThreadHistoryAroundTurn({
      threadId,
      turnId,
    });
    if (
      deps.getGeneration() !== expectedGen ||
      requestSeq !== anchorSeq.current
    ) {
      return false;
    }
    deps.flushPendingDeltas(threadId);
    const latestSnapshot =
      deps.getProjection(threadId)?.snapshot ?? baseSnapshot;
    const anchored = applyAnchoredHistoryPage(latestSnapshot, page);
    deps.writeProjection(threadId, (prev) =>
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
      deps.getGeneration() !== expectedGen ||
      requestSeq !== anchorSeq.current ||
      !deps.hasProjection(threadId)
    ) {
      return false;
    }
    deps.writeProjection(threadId, (prev) =>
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
  deps: HistoryActionDeps,
  anchorSeq: AnchorSequenceTracker,
  threadId: string,
): Promise<void> {
  deps.flushPendingDeltas(threadId);
  const expectedGen = deps.getGeneration();
  const requestSeq = ++anchorSeq.current;
  try {
    await deps.fetchAndCommitMonotonicSnapshot(
      threadId,
      expectedGen,
      (prev) => (prev?.status === "error" ? "live" : (prev?.status ?? "live")),
      {
        resetToLatest: true,
        shouldCommit: () =>
          deps.getGeneration() === expectedGen &&
          requestSeq === anchorSeq.current,
      },
    );
  } catch (error) {
    if (
      deps.getGeneration() !== expectedGen ||
      requestSeq !== anchorSeq.current ||
      !deps.hasProjection(threadId)
    ) {
      return;
    }
    deps.writeProjection(threadId, (prev) =>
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
  deps: HistoryActionDeps,
  threadId: string,
): void {
  if (!deps.getProjection(threadId)?.anchoredTurnId) return;
  deps.writeProjection(threadId, (prev) =>
    buildProjectionEntry(threadId, prev, {
      status: prev?.status ?? "live",
      error: prev?.error ?? null,
      anchoredTurnId: null,
    }),
  );
}

// Creates cursor-pagination, anchor-window, and latest-reset actions bound to a projection store instance.
export function createProjectionHistoryActions(
  deps: HistoryActionDeps,
): ProjectionHistoryActions {
  const anchorSeq: AnchorSequenceTracker = { current: 0 };

  return {
    loadOlderHistory: (threadId) => loadOlderHistoryPage(deps, threadId),
    loadNewerHistory: (threadId) => loadNewerHistoryPage(deps, threadId),
    loadHistoryAroundTurn: (threadId, turnId) =>
      loadHistoryWindowAroundTurn(deps, anchorSeq, threadId, turnId),
    jumpToLatestHistory: (threadId) =>
      resetHistoryToLatest(deps, anchorSeq, threadId),
    clearAnchoredTurn: (threadId) =>
      clearProjectionAnchoredTurn(deps, threadId),
  };
}
