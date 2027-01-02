/**
 * Shared thread live-activity store tracking per-thread running turns, pending approvals,
 * and bounded unread outcomes (`completed` / `failed`) across sidebar status dots
 * and non-blocking transition notifications.
 */

import type {
  ThreadActivityEvent,
  ThreadActivityStatus,
  ThreadSnapshot,
  TurnStatus,
} from "@pamu/contracts";
import { create } from "zustand";
import { upsertLruRecord } from "@/lib/utils";

export type ThreadLiveStatus =
  "pending-approval" | "running" | "unread-failed" | "unread-complete" | "idle";

export type ThreadUnreadOutcome = "completed" | "failed";

export type ThreadNotificationKind = "approval" | ThreadUnreadOutcome;

export const MAX_UNREAD_THREADS = 128;

const ACTIVE_TURN_STATUSES: ReadonlySet<TurnStatus> = new Set([
  "starting",
  "running",
  "stopping",
]);

export interface ThreadActivitySnapshotOutcome {
  notify: ThreadNotificationKind | null;
}

export interface ThreadActivityStoreState {
  runningThreadIds: Record<string, true>;
  pendingApprovalThreadIds: Record<string, true>;
  pendingSideChatApprovalByThreadId: Record<string, string>;
  unreadOutcomeByThreadId: Record<string, ThreadUnreadOutcome>;
  unreadOrder: string[];
  applyThreadActivityEvent: (
    event: ThreadActivityEvent,
    activeViewedThreadId: string | null,
    windowFocused?: boolean,
  ) => ThreadActivitySnapshotOutcome;
  syncProjectionSnapshot: (
    threadId: string,
    snapshot: ThreadSnapshot,
    activeViewedThreadId: string | null,
    windowFocused?: boolean,
  ) => ThreadActivitySnapshotOutcome;
  syncSideChatApproval: (
    childThreadId: string,
    hasPending: boolean,
    parentThreadId?: string | null,
  ) => ThreadActivitySnapshotOutcome;
  markThreadViewed: (threadId: string) => void;
  markThreadsViewed: (threadIds: readonly string[]) => void;
  clearThreadActivity: (threadId: string) => void;
}

// Resolves the highest-priority live status indicator for a single sidebar thread row.
export function resolveThreadLiveStatus(
  state: Pick<
    ThreadActivityStoreState,
    | "runningThreadIds"
    | "pendingApprovalThreadIds"
    | "pendingSideChatApprovalByThreadId"
    | "unreadOutcomeByThreadId"
  >,
  threadId: string,
): ThreadLiveStatus {
  if (
    state.pendingApprovalThreadIds[threadId] ||
    state.pendingSideChatApprovalByThreadId[threadId] ||
    Object.values(state.pendingSideChatApprovalByThreadId).includes(threadId)
  ) {
    return "pending-approval";
  }
  if (state.runningThreadIds[threadId]) return "running";
  const outcome = state.unreadOutcomeByThreadId[threadId];
  if (outcome === "failed") return "unread-failed";
  if (outcome === "completed") return "unread-complete";
  return "idle";
}

// Counts unique primary threads requiring attention across pending approvals (primary + side chat) and unread outcomes.
export function countUnreadAttentionThreads(
  state: Pick<
    ThreadActivityStoreState,
    | "pendingApprovalThreadIds"
    | "pendingSideChatApprovalByThreadId"
    | "unreadOutcomeByThreadId"
  >,
): number {
  const unique = new Set<string>();
  for (const id of Object.keys(state.pendingApprovalThreadIds)) unique.add(id);
  for (const parentId of Object.values(
    state.pendingSideChatApprovalByThreadId,
  )) {
    unique.add(parentId);
  }
  for (const id of Object.keys(state.unreadOutcomeByThreadId)) unique.add(id);
  return unique.size;
}

// Returns whether any turn inside a snapshot is currently starting, running, or stopping.
function snapshotHasActiveTurn(snapshot: ThreadSnapshot): boolean {
  return snapshot.turns.some((turn) => ACTIVE_TURN_STATUSES.has(turn.status));
}

// Maps terminal activity or turn statuses onto a canonical settlement outcome.
function resolveTerminalOutcome(
  status: TurnStatus | ThreadActivityStatus,
): ThreadUnreadOutcome | "interrupted" | null {
  if (status === "completed") return "completed";
  if (status === "failed") return "failed";
  if (status === "interrupted") return "interrupted";
  return null;
}

// Removes a single thread entry from unread outcome tracking without cloning when absent.
function removeUnread(
  unreadOutcomeByThreadId: Record<string, ThreadUnreadOutcome>,
  unreadOrder: string[],
  threadId: string,
): {
  unreadOutcomeByThreadId: Record<string, ThreadUnreadOutcome>;
  unreadOrder: string[];
} {
  if (!unreadOutcomeByThreadId[threadId]) {
    return { unreadOutcomeByThreadId, unreadOrder };
  }
  const nextOutcomes = { ...unreadOutcomeByThreadId };
  delete nextOutcomes[threadId];
  return {
    unreadOutcomeByThreadId: nextOutcomes,
    unreadOrder: unreadOrder.filter((id) => id !== threadId),
  };
}

// Appends an unread thread outcome while enforcing the 128-entry LRU cap.
function addBoundedUnread(
  outcomeMap: Record<string, ThreadUnreadOutcome>,
  unreadOrder: string[],
  threadId: string,
  outcome: ThreadUnreadOutcome,
): {
  unreadOutcomeByThreadId: Record<string, ThreadUnreadOutcome>;
  unreadOrder: string[];
} {
  const next = upsertLruRecord(
    outcomeMap,
    unreadOrder,
    threadId,
    outcome,
    threadId,
    MAX_UNREAD_THREADS,
  );
  return { unreadOutcomeByThreadId: next.record, unreadOrder: next.order };
}

// Applies one normalized activity edge transition consistently across broadcast and projection feeds.
function commitTransition(
  get: () => ThreadActivityStoreState,
  set: (
    partial: (
      state: ThreadActivityStoreState,
    ) => Partial<ThreadActivityStoreState>,
  ) => void,
  params: {
    threadId: string;
    isRunning: boolean;
    hasPending: boolean;
    terminalOutcome: ThreadUnreadOutcome | "interrupted" | null;
    activeViewedThreadId: string | null;
    windowFocused: boolean;
  },
): ThreadActivitySnapshotOutcome {
  const {
    threadId,
    isRunning,
    hasPending,
    terminalOutcome,
    activeViewedThreadId,
    windowFocused,
  } = params;
  const prev = get();
  const wasRunning = Boolean(prev.runningThreadIds[threadId]);
  const hadPending = Boolean(prev.pendingApprovalThreadIds[threadId]);

  let notify: ThreadNotificationKind | null = null;
  if (!hadPending && hasPending) {
    notify = "approval";
  } else if (
    wasRunning &&
    !isRunning &&
    (terminalOutcome === "completed" || terminalOutcome === "failed")
  ) {
    notify = terminalOutcome;
  }

  const shouldMarkUnread =
    wasRunning &&
    !isRunning &&
    (terminalOutcome === "completed" || terminalOutcome === "failed") &&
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

    const unreadPatch =
      shouldMarkUnread &&
      (terminalOutcome === "completed" || terminalOutcome === "failed")
        ? addBoundedUnread(
            state.unreadOutcomeByThreadId,
            state.unreadOrder,
            threadId,
            terminalOutcome,
          )
        : isRunning
          ? removeUnread(
              state.unreadOutcomeByThreadId,
              state.unreadOrder,
              threadId,
            )
          : {
              unreadOutcomeByThreadId: state.unreadOutcomeByThreadId,
              unreadOrder: state.unreadOrder,
            };

    return {
      runningThreadIds,
      pendingApprovalThreadIds,
      ...unreadPatch,
    };
  });

  return { notify };
}

// Applies one side-chat approval state update mapping childThreadId -> parentThreadId.
function commitSideChatApproval(
  get: () => ThreadActivityStoreState,
  set: (
    partial:
      | Partial<ThreadActivityStoreState>
      | ((
          state: ThreadActivityStoreState,
        ) => Partial<ThreadActivityStoreState>),
  ) => void,
  childThreadId: string,
  hasPending: boolean,
  parentThreadId?: string | null,
): ThreadActivitySnapshotOutcome {
  const existingParent = get().pendingSideChatApprovalByThreadId[childThreadId];
  const hadPending = Boolean(existingParent);
  if (!hasPending) {
    if (!hadPending) return { notify: null };
    set((state) => {
      const next = { ...state.pendingSideChatApprovalByThreadId };
      delete next[childThreadId];
      return { pendingSideChatApprovalByThreadId: next };
    });
    return { notify: null };
  }
  const normalizedParentId = parentThreadId?.trim() || null;
  if (!normalizedParentId || existingParent === normalizedParentId) {
    return { notify: null };
  }
  set((state) => ({
    pendingSideChatApprovalByThreadId: {
      ...state.pendingSideChatApprovalByThreadId,
      [childThreadId]: normalizedParentId,
    },
  }));
  return { notify: !hadPending ? "approval" : null };
}

// Removes all running, approval, side-chat, and unread entries associated with `threadId`.
function pruneClearedThreadActivity(
  state: ThreadActivityStoreState,
  threadId: string,
): Partial<ThreadActivityStoreState> {
  const runningThreadIds = { ...state.runningThreadIds };
  const pendingApprovalThreadIds = { ...state.pendingApprovalThreadIds };
  const pendingSideChatApprovalByThreadId = {
    ...state.pendingSideChatApprovalByThreadId,
  };
  delete runningThreadIds[threadId];
  delete pendingApprovalThreadIds[threadId];
  delete pendingSideChatApprovalByThreadId[threadId];
  for (const [childId, parentId] of Object.entries(
    pendingSideChatApprovalByThreadId,
  )) {
    if (parentId === threadId) {
      delete pendingSideChatApprovalByThreadId[childId];
    }
  }
  return {
    runningThreadIds,
    pendingApprovalThreadIds,
    pendingSideChatApprovalByThreadId,
    ...removeUnread(state.unreadOutcomeByThreadId, state.unreadOrder, threadId),
  };
}

export const useThreadActivityStore = create<ThreadActivityStoreState>(
  (set, get) => ({
    runningThreadIds: {},
    pendingApprovalThreadIds: {},
    pendingSideChatApprovalByThreadId: {},
    unreadOutcomeByThreadId: {},
    unreadOrder: [],

    applyThreadActivityEvent: (
      event,
      activeViewedThreadId,
      windowFocused = true,
    ) => {
      if (event.sideChatParentThreadId || event.status === "idle") {
        get().clearThreadActivity(event.threadId);
        return { notify: null };
      }
      return commitTransition(get, set, {
        threadId: event.threadId,
        isRunning: event.status === "running",
        hasPending: event.hasPendingInteraction,
        terminalOutcome: resolveTerminalOutcome(event.status),
        activeViewedThreadId,
        windowFocused,
      });
    },

    syncProjectionSnapshot: (
      threadId,
      snapshot,
      activeViewedThreadId,
      windowFocused = true,
    ) => {
      if (snapshot.thread.sideChatParentThreadId) {
        return { notify: null };
      }
      const isRunning = snapshotHasActiveTurn(snapshot);
      const latestTurn = snapshot.turns[snapshot.turns.length - 1];
      const terminalOutcome =
        !isRunning && latestTurn
          ? resolveTerminalOutcome(latestTurn.status)
          : null;
      return commitTransition(get, set, {
        threadId,
        isRunning,
        hasPending: snapshot.requests.length > 0,
        terminalOutcome,
        activeViewedThreadId,
        windowFocused,
      });
    },

    syncSideChatApproval: (childThreadId, hasPending, parentThreadId) =>
      commitSideChatApproval(
        get,
        set,
        childThreadId,
        hasPending,
        parentThreadId,
      ),

    markThreadViewed: (threadId) => {
      const state = get();
      if (!state.unreadOutcomeByThreadId[threadId]) return;
      set(
        removeUnread(
          state.unreadOutcomeByThreadId,
          state.unreadOrder,
          threadId,
        ),
      );
    },

    markThreadsViewed: (threadIds) => {
      if (threadIds.length === 0) return;
      const state = get();
      const targetIds = new Set<string>();
      for (const threadId of threadIds) {
        if (state.unreadOutcomeByThreadId[threadId]) {
          targetIds.add(threadId);
        }
      }
      if (targetIds.size === 0) return;
      const nextOutcomes = { ...state.unreadOutcomeByThreadId };
      for (const threadId of targetIds) {
        delete nextOutcomes[threadId];
      }
      set({
        unreadOutcomeByThreadId: nextOutcomes,
        unreadOrder: state.unreadOrder.filter((id) => !targetIds.has(id)),
      });
    },

    clearThreadActivity: (threadId) => {
      set((state) => pruneClearedThreadActivity(state, threadId));
    },
  }),
);
