/**
 * Shared thread live-activity store tracking per-thread running turns, pending approvals,
 * and bounded unread-completion badges for sidebar status dots and unfocused OS notifications.
 */

import type { ThreadSnapshot, TurnStatus } from "@pamu/contracts";
import { create } from "zustand";
import { focusMainWindow, requestUnfocusedAttention } from "@/agent/shell";

export type ThreadLiveStatus =
  | "pending-approval"
  | "running"
  | "unread-complete"
  | "idle";

export const MAX_UNREAD_THREADS = 128;

const ACTIVE_TURN_STATUSES: ReadonlySet<TurnStatus> = new Set([
  "queued",
  "starting",
  "running",
  "stopping",
]);

export interface ThreadActivitySnapshotOutcome {
  notify: "approval" | "completed" | null;
}

export interface ThreadActivityStoreState {
  runningThreadIds: Record<string, true>;
  pendingApprovalThreadIds: Record<string, true>;
  unreadCompleteThreadIds: Record<string, true>;
  unreadOrder: string[];
  syncProjectionSnapshot: (
    threadId: string,
    snapshot: ThreadSnapshot,
    activeViewedThreadId: string | null,
    windowFocused?: boolean,
  ) => ThreadActivitySnapshotOutcome;
  markThreadViewed: (threadId: string) => void;
  clearThreadActivity: (threadId: string) => void;
  reset: () => void;
}

// Resolves the highest-priority live status indicator for a single sidebar thread row.
export function resolveThreadLiveStatus(
  state: Pick<
    ThreadActivityStoreState,
    "runningThreadIds" | "pendingApprovalThreadIds" | "unreadCompleteThreadIds"
  >,
  threadId: string,
): ThreadLiveStatus {
  if (state.pendingApprovalThreadIds[threadId]) return "pending-approval";
  if (state.runningThreadIds[threadId]) return "running";
  if (state.unreadCompleteThreadIds[threadId]) return "unread-complete";
  return "idle";
}

// Returns whether any turn inside a snapshot is currently queued, starting, running, or stopping.
export function snapshotHasActiveTurn(snapshot: ThreadSnapshot): boolean {
  return snapshot.turns.some((turn) => ACTIVE_TURN_STATUSES.has(turn.status));
}

// Appends an unread thread marker while enforcing the 128-entry FIFO cap.
function addBoundedUnread(
  unreadMap: Record<string, true>,
  unreadOrder: string[],
  threadId: string,
): { nextMap: Record<string, true>; nextOrder: string[] } {
  const nextOrder = unreadOrder.filter((id) => id !== threadId);
  nextOrder.push(threadId);
  const nextMap: Record<string, true> = { ...unreadMap, [threadId]: true };
  while (nextOrder.length > MAX_UNREAD_THREADS) {
    const evicted = nextOrder.shift();
    if (evicted) delete nextMap[evicted];
  }
  return { nextMap, nextOrder };
}

export const useThreadActivityStore = create<ThreadActivityStoreState>(
  (set, get) => ({
    runningThreadIds: {},
    pendingApprovalThreadIds: {},
    unreadCompleteThreadIds: {},
    unreadOrder: [],

    syncProjectionSnapshot: (
      threadId,
      snapshot,
      activeViewedThreadId,
      windowFocused = true,
    ) => {
      const prev = get();
      const wasRunning = Boolean(prev.runningThreadIds[threadId]);
      const hadPending = Boolean(prev.pendingApprovalThreadIds[threadId]);
      const isRunning = snapshotHasActiveTurn(snapshot);
      const hasPending = snapshot.requests.length > 0;

      let notify: "approval" | "completed" | null = null;
      if (!hadPending && hasPending) {
        notify = "approval";
      } else if (wasRunning && !isRunning) {
        notify = "completed";
      }

      const shouldMarkUnread =
        wasRunning &&
        !isRunning &&
        (activeViewedThreadId !== threadId || !windowFocused);

      if (
        wasRunning === isRunning &&
        hadPending === hasPending &&
        !shouldMarkUnread
      ) {
        return { notify: null };
      }

      set((state) => {
        const runningThreadIds = { ...state.runningThreadIds };
        if (isRunning) runningThreadIds[threadId] = true;
        else delete runningThreadIds[threadId];

        const pendingApprovalThreadIds = { ...state.pendingApprovalThreadIds };
        if (hasPending) pendingApprovalThreadIds[threadId] = true;
        else delete pendingApprovalThreadIds[threadId];

        let unreadCompleteThreadIds = state.unreadCompleteThreadIds;
        let unreadOrder = state.unreadOrder;
        if (shouldMarkUnread) {
          const updated = addBoundedUnread(
            state.unreadCompleteThreadIds,
            state.unreadOrder,
            threadId,
          );
          unreadCompleteThreadIds = updated.nextMap;
          unreadOrder = updated.nextOrder;
        } else if (isRunning && state.unreadCompleteThreadIds[threadId]) {
          unreadCompleteThreadIds = { ...state.unreadCompleteThreadIds };
          delete unreadCompleteThreadIds[threadId];
          unreadOrder = state.unreadOrder.filter((id) => id !== threadId);
        }

        return {
          runningThreadIds,
          pendingApprovalThreadIds,
          unreadCompleteThreadIds,
          unreadOrder,
        };
      });

      return { notify };
    },

    markThreadViewed: (threadId) => {
      const state = get();
      if (!state.unreadCompleteThreadIds[threadId]) return;
      const nextMap = { ...state.unreadCompleteThreadIds };
      delete nextMap[threadId];
      set({
        unreadCompleteThreadIds: nextMap,
        unreadOrder: state.unreadOrder.filter((id) => id !== threadId),
      });
    },

    clearThreadActivity: (threadId) => {
      set((state) => {
        const runningThreadIds = { ...state.runningThreadIds };
        const pendingApprovalThreadIds = { ...state.pendingApprovalThreadIds };
        const unreadCompleteThreadIds = { ...state.unreadCompleteThreadIds };
        delete runningThreadIds[threadId];
        delete pendingApprovalThreadIds[threadId];
        delete unreadCompleteThreadIds[threadId];
        return {
          runningThreadIds,
          pendingApprovalThreadIds,
          unreadCompleteThreadIds,
          unreadOrder: state.unreadOrder.filter((id) => id !== threadId),
        };
      });
    },

    reset: () => {
      set({
        runningThreadIds: {},
        pendingApprovalThreadIds: {},
        unreadCompleteThreadIds: {},
        unreadOrder: [],
      });
    },
  }),
);

// Requests OS taskbar attention and dispatches a click-to-focus notification when the main window is unfocused.
export async function notifyUnfocusedThreadEvent(params: {
  kind: "approval" | "completed";
  threadId: string;
  title: string;
  body: string;
  onSelectThread: (threadId: string) => void;
}): Promise<boolean> {
  const unfocused = await requestUnfocusedAttention(
    params.kind === "approval",
  ).catch(() => false);
  if (!unfocused) return false;

  if (
    typeof Notification !== "undefined" &&
    Notification.permission === "granted"
  ) {
    const notification = new Notification(params.title, {
      body: params.body,
      tag: `pamu-thread-${params.threadId}`,
    });
    notification.onclick = () => {
      void focusMainWindow().catch(() => {});
      params.onSelectThread(params.threadId);
      notification.close();
    };
  }
  return true;
}
