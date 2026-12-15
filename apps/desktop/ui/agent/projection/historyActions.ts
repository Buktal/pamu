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

// Creates cursor-pagination, anchor-window, and latest-reset actions bound to a projection store instance.
export function createProjectionHistoryActions(deps: {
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
}): ProjectionHistoryActions {
  const {
    transport,
    getGeneration,
    getActiveThreadId,
    getProjection,
    hasProjection,
    flushPendingDeltas,
    writeProjection,
    syncActiveThreadSnapshot,
    fetchAndCommitMonotonicSnapshot,
  } = deps;
  let anchorRequestSeq = 0;

  return {
    // Loads the next older history page via cursor and prepends it ahead of currently loaded turns.
    loadOlderHistory: async (threadId) => {
      flushPendingDeltas(threadId);
      const currentProj = getProjection(threadId);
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
      writeProjection(threadId, (prev) =>
        buildProjectionEntry(threadId, prev, {
          status: prev?.status ?? "live",
          error: prev?.error ?? null,
          loadingOlder: true,
          historyError: null,
        }),
      );
      try {
        const page = await transport.getThreadHistoryPage({
          threadId,
          cursor: requestCursor,
          direction: "older",
        });
        flushPendingDeltas(threadId);
        const latestProj = getProjection(threadId);
        if (!latestProj?.snapshot) return false;
        // Discard stale page completion if the thread was replaced with a different anchor window mid-flight.
        if (latestProj.snapshot.olderCursor !== requestCursor) {
          writeProjection(threadId, (prev) =>
            buildProjectionEntry(threadId, prev, {
              status: prev?.status ?? "live",
              error: prev?.error ?? null,
              loadingOlder: false,
            }),
          );
          return false;
        }
        const merged = prependHistoryPage(latestProj.snapshot, page);
        writeProjection(threadId, (prev) =>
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
        if (!hasProjection(threadId)) return false;
        writeProjection(threadId, (prev) =>
          buildProjectionEntry(threadId, prev, {
            status: prev?.status ?? "live",
            error: prev?.error ?? null,
            loadingOlder: false,
            historyError: extractErrorMessage(error),
          }),
        );
        return false;
      }
    },

    // Loads the next newer history page from an anchored window and re-syncs live tail once reached.
    loadNewerHistory: async (threadId) => {
      flushPendingDeltas(threadId);
      const currentProj = getProjection(threadId);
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
      writeProjection(threadId, (prev) =>
        buildProjectionEntry(threadId, prev, {
          status: prev?.status ?? "live",
          error: prev?.error ?? null,
          loadingNewer: true,
          historyError: null,
        }),
      );
      try {
        const page = await transport.getThreadHistoryPage({
          threadId,
          cursor: requestCursor,
          direction: "newer",
        });
        flushPendingDeltas(threadId);
        const latestProj = getProjection(threadId);
        if (!latestProj?.snapshot) return false;
        if (latestProj.newerCursor !== requestCursor) {
          writeProjection(threadId, (prev) =>
            buildProjectionEntry(threadId, prev, {
              status: prev?.status ?? "live",
              error: prev?.error ?? null,
              loadingNewer: false,
            }),
          );
          return false;
        }
        const appended = appendHistoryPage(latestProj.snapshot, page);
        writeProjection(threadId, (prev) =>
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
        if (!appended.hasNewerHistory && getActiveThreadId() === threadId) {
          void syncActiveThreadSnapshot();
        }
        return true;
      } catch (error) {
        if (!hasProjection(threadId)) return false;
        writeProjection(threadId, (prev) =>
          buildProjectionEntry(threadId, prev, {
            status: prev?.status ?? "live",
            error: prev?.error ?? null,
            loadingNewer: false,
            historyError: extractErrorMessage(error),
          }),
        );
        return false;
      }
    },

    // Loads a contiguous history window centered on turnId (or bumps anchorNonce if already loaded for repeat jumps).
    loadHistoryAroundTurn: async (threadId, turnId) => {
      flushPendingDeltas(threadId);
      const expectedGen = getGeneration();
      const requestSeq = ++anchorRequestSeq;
      const existing = getProjection(threadId);
      if (existing?.snapshot?.turns.some((turn) => turn.id === turnId)) {
        writeProjection(threadId, (prev) =>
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
      writeProjection(threadId, (prev) =>
        buildProjectionEntry(threadId, prev, {
          status: prev?.status ?? "connecting",
          error: prev?.error ?? null,
          loadingOlder: true,
          historyError: null,
        }),
      );
      try {
        const baseSnapshot =
          getProjection(threadId)?.snapshot ??
          (await transport.fetchThreadSnapshot(threadId));
        if (
          getGeneration() !== expectedGen ||
          requestSeq !== anchorRequestSeq
        ) {
          return false;
        }
        const page = await transport.getThreadHistoryAroundTurn({
          threadId,
          turnId,
        });
        if (
          getGeneration() !== expectedGen ||
          requestSeq !== anchorRequestSeq
        ) {
          return false;
        }
        flushPendingDeltas(threadId);
        const latestSnapshot =
          getProjection(threadId)?.snapshot ?? baseSnapshot;
        const anchored = applyAnchoredHistoryPage(latestSnapshot, page);
        writeProjection(threadId, (prev) =>
          buildProjectionEntry(threadId, prev, {
            snapshot: anchored.snapshot,
            status:
              prev?.status === "error" ? "live" : (prev?.status ?? "live"),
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
          getGeneration() !== expectedGen ||
          requestSeq !== anchorRequestSeq ||
          !hasProjection(threadId)
        ) {
          return false;
        }
        writeProjection(threadId, (prev) =>
          buildProjectionEntry(threadId, prev, {
            status: prev?.status ?? "live",
            error: prev?.error ?? null,
            loadingOlder: false,
            historyError: extractErrorMessage(error),
          }),
        );
        return false;
      }
    },

    // Resets an anchored historical window back to the authoritative latest live snapshot.
    jumpToLatestHistory: async (threadId) => {
      flushPendingDeltas(threadId);
      const expectedGen = getGeneration();
      const requestSeq = ++anchorRequestSeq;
      try {
        await fetchAndCommitMonotonicSnapshot(
          threadId,
          expectedGen,
          (prev) =>
            prev?.status === "error" ? "live" : (prev?.status ?? "live"),
          {
            resetToLatest: true,
            shouldCommit: () =>
              getGeneration() === expectedGen &&
              requestSeq === anchorRequestSeq,
          },
        );
      } catch (error) {
        if (
          getGeneration() !== expectedGen ||
          requestSeq !== anchorRequestSeq ||
          !hasProjection(threadId)
        ) {
          return;
        }
        writeProjection(threadId, (prev) =>
          buildProjectionEntry(threadId, prev, {
            status: prev?.status ?? "live",
            error: prev?.error ?? null,
            loadingOlder: false,
            loadingNewer: false,
            historyError: extractErrorMessage(error),
          }),
        );
      }
    },

    // Clears the visual anchored-turn highlight once the jump settles or the user scrolls away.
    clearAnchoredTurn: (threadId) => {
      if (!getProjection(threadId)?.anchoredTurnId) return;
      writeProjection(threadId, (prev) =>
        buildProjectionEntry(threadId, prev, {
          status: prev?.status ?? "live",
          error: prev?.error ?? null,
          anchoredTurnId: null,
        }),
      );
    },
  };
}
