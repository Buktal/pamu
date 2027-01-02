/**
 * Regression tests for thread projection store concurrency invariants:
 * - generation/sequence-guarded `loadingOlder`/`loadingNewer` reset on early exit and full snapshots
 * - monotonic generation preventing dead-handle resurrection when `closed` precedes IPC resolve
 * - immediate projection convergence and metadata notification on `thread_deleted`
 * - stable survival window gating reconnect backoff reset and closing handles at retry cap
 * - non-blocking async unsubscription of the previous thread during `activateThread`
 * - missing-slot fallback to `activateThread` in `retryThreadSubscription`.
 */

import { afterEach, describe, expect, test } from "bun:test";
import type {
  StreamMessage,
  ThreadHistoryPage,
  ThreadSnapshot,
  Turn,
} from "@pamu/contracts";
import {
  installTestTransports,
  resetTestTransports,
} from "#test/support/transportHarness";
import { createThreadProjectionStore } from "@/agent/projection";
import { STREAM_RECONNECT_BACKOFF_MS } from "@/agent/projection/slots";

afterEach(() => {
  resetTestTransports();
});

function makeTurn(id: string, prompt: string): Turn {
  return {
    id,
    kind: "standard",
    ordinal: 1,
    instanceId: "claude",
    provider: "claude",
    modelId: null,
    prompt,
    response: "ok",
    status: "completed",
    permissionMode: "ask",
    attachments: [],
    references: [],
    skills: [],
    error: null,
    items: [],
    failure: null,
    checkpoint: null,
    startedAt: 1_000,
    completedAt: 1_100,
  };
}

function makeSnapshot(
  threadId: string,
  seq: number,
  turns: Turn[] = [],
  paging?: Partial<
    Pick<ThreadSnapshot, "olderCursor" | "hasMoreHistory" | "totalTurnCount">
  >,
): ThreadSnapshot {
  return {
    thread: {
      id: threadId,
      workspaceId: "ws-1",
      workspace: "/repo/pamu",
      worktreePath: null,
      worktreeBranch: null,
      executionRootAvailable: true,
      provider: {
        provider: "claude",
        instanceId: "claude",
        executablePath: null,
        serverUrl: null,
      },
      instanceId: "claude",
      instanceDisplayName: "Claude",
      instanceAccentColor: "orange",
      instanceDeleted: false,
      title: `Thread ${threadId}`,
      isTitleLocked: false,
      nativeSessionId: null,
      forkedFromThreadId: null,
      forkedFromTurnId: null,
      forkedFromTurnOrdinal: null,
      sideChatParentThreadId: null,
      importSourceProviderId: null,
      isImportHistoryTruncated: false,
      importedAt: null,
      contextUsage: null,
      isContextUsagePending: false,
      permissionMode: "ask",
      modelId: null,
      reasoningEffort: null,
      pinnedAt: null,
      archivedAt: null,
      createdAt: 1_000,
      updatedAt: 1_000 + seq,
    },
    seq,
    turns,
    requests: [],
    plan: null,
    capabilities: null,
    notices: [],
    olderCursor: paging?.olderCursor ?? null,
    hasMoreHistory: paging?.hasMoreHistory ?? false,
    totalTurnCount: paging?.totalTurnCount ?? turns.length,
    compactionStarting: false,
    queuedFollowups: [],
    followupPauseReason: null,
    pendingImmediateFollowupId: null,
  };
}

describe("Thread projection concurrency and recovery races", () => {
  test("resets loadingOlder/loadingNewer on full snapshot arrival and guards stale page completions by generation/sequence", async () => {
    const emitRef: { current: ((msg: StreamMessage) => void) | null } = {
      current: null,
    };
    const pageResolvers: Array<(page: ThreadHistoryPage) => void> = [];
    const pageRejecters: Array<(err: Error) => void> = [];

    installTestTransports({
      agent: {
        subscribeThread: async (threadId, onMessage) => {
          emitRef.current = onMessage;
          onMessage({
            type: "snapshot",
            snapshot: makeSnapshot(threadId, 10, [makeTurn("t-3", "p3")], {
              olderCursor: "cur-3",
              hasMoreHistory: true,
              totalTurnCount: 3,
            }),
          });
          return { subscriptionId: "sub-1", unsubscribe: async () => {} };
        },
        getThreadHistoryPage: () =>
          new Promise<ThreadHistoryPage>((resolve, reject) => {
            pageResolvers.push(resolve);
            pageRejecters.push(reject);
          }),
        getThreadHistoryAroundTurn: async () => ({
          threadId: "t-hist",
          seq: 10,
          turns: [makeTurn("t-1", "p1")],
          olderCursor: null,
          hasMoreHistory: false,
          newerCursor: "cur-2",
          hasNewerHistory: true,
          totalTurnCount: 3,
          anchorTurnId: "t-1",
        }),
      },
    });

    const store = createThreadProjectionStore();
    await store.getState().activateThread("t-hist");

    // 1. Full snapshot arrival clears loadingOlder; starting a second loadOlder must ignore first rejection.
    const firstOlder = store.getState().loadOlderHistory("t-hist");
    expect(store.getState().projections["t-hist"]?.loadingOlder).toBe(true);

    emitRef.current?.({
      type: "snapshot",
      snapshot: makeSnapshot("t-hist", 11, [makeTurn("t-3", "p3")], {
        olderCursor: "cur-3",
        hasMoreHistory: true,
        totalTurnCount: 3,
      }),
    });
    expect(store.getState().projections["t-hist"]?.loadingOlder).toBe(false);

    // Start a second older-history fetch while the first is still in flight.
    const secondOlder = store.getState().loadOlderHistory("t-hist");
    expect(store.getState().projections["t-hist"]?.loadingOlder).toBe(true);

    // Stale first request rejects — must NOT clear loadingOlder or write historyError for request #2.
    pageRejecters[0]?.(new Error("stale failure"));
    expect(await firstOlder).toBe(false);
    expect(store.getState().projections["t-hist"]?.loadingOlder).toBe(true);
    expect(store.getState().projections["t-hist"]?.historyError).toBeNull();

    pageResolvers[1]?.({
      threadId: "t-hist",
      seq: 11,
      turns: [makeTurn("t-2", "p2")],
      olderCursor: null,
      hasMoreHistory: false,
      newerCursor: null,
      hasNewerHistory: false,
      totalTurnCount: 3,
      anchorTurnId: null,
    });
    expect(await secondOlder).toBe(true);
    expect(store.getState().projections["t-hist"]?.loadingOlder).toBe(false);

    // 2. loadNewerHistory resets loadingNewer reliably when projection snapshot disappears mid-flight.
    await store.getState().loadHistoryAroundTurn("t-hist", "t-1");
    expect(store.getState().projections["t-hist"]?.hasNewerHistory).toBe(true);
    const newerPromise = store.getState().loadNewerHistory("t-hist");
    expect(store.getState().projections["t-hist"]?.loadingNewer).toBe(true);

    // Simulate snapshot becoming null while projection entry still exists.
    store.setState((state) => {
      const current = state.projections["t-hist"];
      if (!current) return state;
      return {
        projections: {
          ...state.projections,
          "t-hist": { ...current, snapshot: null },
        },
      };
    });
    pageResolvers[2]?.({
      threadId: "t-hist",
      seq: 11,
      turns: [makeTurn("t-2", "p2")],
      olderCursor: null,
      hasMoreHistory: false,
      newerCursor: null,
      hasNewerHistory: false,
      totalTurnCount: 3,
      anchorTurnId: null,
    });
    expect(await newerPromise).toBe(false);
    expect(store.getState().projections["t-hist"]?.loadingNewer).toBe(false);
  });

  test("prevents dead handle resurrection when closed arrives before subscribeThread IPC resolves", async () => {
    let resolveSub!: (handle: {
      subscriptionId: string;
      unsubscribe: () => Promise<void>;
    }) => void;
    let unsubscribeCalls = 0;
    let subscribeCalls = 0;

    installTestTransports({
      agent: {
        subscribeThread: async (threadId, onMessage) => {
          subscribeCalls += 1;
          if (subscribeCalls === 1) {
            // Deliver terminal shutdown frame BEFORE subscribeThread resolves its handle.
            onMessage({ type: "closed", reason: "shutdown" });
            return new Promise((resolve) => {
              resolveSub = resolve;
            });
          }
          onMessage({
            type: "snapshot",
            snapshot: makeSnapshot(threadId, 2, []),
          });
          return {
            subscriptionId: "sub-fresh",
            unsubscribe: async () => {},
          };
        },
      },
    });

    const store = createThreadProjectionStore();
    const firstActivate = store.getState().activateThread("t-race");
    resolveSub({
      subscriptionId: "sub-dead",
      unsubscribe: async () => {
        unsubscribeCalls += 1;
      },
    });
    await firstActivate;

    // Dead handle must have been unsubscribed rather than resurrected onto the slot.
    expect(unsubscribeCalls).toBe(1);

    // Re-activating the thread must open a fresh subscription instead of assuming the dead handle is live.
    await store.getState().activateThread("t-race");
    expect(subscribeCalls).toBe(2);
    expect(store.getState().projections["t-race"]?.status).toBe("live");
    expect(store.getState().projections["t-race"]?.snapshot?.seq).toBe(2);
  });

  test("immediately converges projection and notifies metadata observers on thread_deleted", async () => {
    const emitRef: { current: ((msg: StreamMessage) => void) | null } = {
      current: null,
    };
    let unsubCount = 0;

    installTestTransports({
      agent: {
        subscribeThread: async (threadId, onMessage) => {
          emitRef.current = onMessage;
          onMessage({
            type: "snapshot",
            snapshot: makeSnapshot(threadId, 1, [makeTurn("u-1", "hi")]),
          });
          return {
            subscriptionId: "sub-del",
            unsubscribe: async () => {
              unsubCount += 1;
            },
          };
        },
      },
    });

    const store = createThreadProjectionStore();
    const notified: string[] = [];
    store.getState().subscribeMetadataChanges((id) => notified.push(id));

    await store.getState().activateThread("t-del");
    expect(store.getState().projections["t-del"]).toBeDefined();
    expect(store.getState().hasActiveStream("t-del")).toBe(true);

    emitRef.current?.({ type: "closed", reason: "thread_deleted" });

    expect(store.getState().projections["t-del"]).toBeUndefined();
    expect(store.getState().hasActiveStream("t-del")).toBe(false);
    expect(store.getState().activeThreadId).toBeNull();
    expect(notified).toContain("t-del");
    expect(unsubCount).toBe(1);
  });

  test("resets reconnect backoff only after stable survival window and closes handles at retry cap", async () => {
    const emitRef: { current: ((msg: StreamMessage) => void) | null } = {
      current: null,
    };
    let unsubCount = 0;
    let subscribeCount = 0;

    installTestTransports({
      agent: {
        subscribeThread: async (threadId, onMessage) => {
          subscribeCount += 1;
          emitRef.current = onMessage;
          // Emit a fresh snapshot on every connect — flapping connections must NOT reset backoff.
          onMessage({
            type: "snapshot",
            snapshot: makeSnapshot(threadId, subscribeCount, []),
          });
          return {
            subscriptionId: `sub-${subscribeCount}`,
            unsubscribe: async () => {
              unsubCount += 1;
            },
          };
        },
      },
    });

    const origSetTimeout = globalThis.setTimeout;
    const origClearTimeout = globalThis.clearTimeout;
    const pendingTimers = new Map<
      number,
      { fn: () => void; delayMs: number }
    >();
    let nextTimerId = 1;
    Reflect.set(
      globalThis,
      "setTimeout",
      (fn: TimerHandler, delayMs = 0): number => {
        const id = nextTimerId++;
        if (typeof fn === "function") {
          pendingTimers.set(id, { fn: () => fn(), delayMs });
        }
        return id;
      },
    );
    Reflect.set(globalThis, "clearTimeout", (id: number) => {
      pendingTimers.delete(id);
    });

    const store = createThreadProjectionStore();
    try {
      await store.getState().activateThread("t-flap");
      expect(subscribeCount).toBe(1);

      const observedReconnectDelays: number[] = [];
      for (let i = 0; i < STREAM_RECONNECT_BACKOFF_MS.length; i += 1) {
        emitRef.current?.({ type: "closed", reason: "channel_closed" });
        expect(store.getState().projections["t-flap"]?.status).toBe(
          "recovering",
        );
        const timerEntry = [...pendingTimers.entries()][0];
        if (!timerEntry) throw new Error("expected reconnect timer");
        const [timerId, timer] = timerEntry;
        observedReconnectDelays.push(timer.delayMs);
        pendingTimers.delete(timerId);
        timer.fn();
        await new Promise((resolve) => origSetTimeout(resolve, 0));
      }

      // Backoff must progress monotonically even though every reconnect delivered a snapshot.
      expect(observedReconnectDelays).toEqual([...STREAM_RECONNECT_BACKOFF_MS]);

      // One more immediate close exhausts retries, closes the handle, and settles into error.
      const unsubsBeforeCap = unsubCount;
      emitRef.current?.({ type: "closed", reason: "channel_closed" });
      expect(store.getState().projections["t-flap"]?.status).toBe("error");
      expect(unsubCount).toBeGreaterThan(unsubsBeforeCap);
      expect(pendingTimers.size).toBe(0);

      // Now retry cleanly, let the stable survival window elapse, and confirm backoff resets to attempt 0.
      await store.getState().retryThreadSubscription("t-flap");
      emitRef.current?.({ type: "closed", reason: "channel_closed" });
      const firstReconnect = [...pendingTimers.entries()][0];
      if (!firstReconnect) throw new Error("expected first reconnect");
      expect(firstReconnect[1].delayMs).toBe(STREAM_RECONNECT_BACKOFF_MS[0]);
      pendingTimers.delete(firstReconnect[0]);
      firstReconnect[1].fn();
      await new Promise((resolve) => origSetTimeout(resolve, 0));

      // Fire the stable survival timer so reconnectAttempts resets to 0.
      const stableEntry = [...pendingTimers.entries()][0];
      if (!stableEntry) throw new Error("expected stable survival timer");
      pendingTimers.delete(stableEntry[0]);
      stableEntry[1].fn();

      // Next close after surviving the stable window starts fresh at STREAM_RECONNECT_BACKOFF_MS[0].
      emitRef.current?.({ type: "closed", reason: "channel_closed" });
      const postStableReconnect = [...pendingTimers.entries()][0];
      expect(postStableReconnect?.[1].delayMs).toBe(
        STREAM_RECONNECT_BACKOFF_MS[0],
      );
    } finally {
      Reflect.set(globalThis, "setTimeout", origSetTimeout);
      Reflect.set(globalThis, "clearTimeout", origClearTimeout);
      store.getState().reset();
    }
  });

  test("unsubscribes previous thread asynchronously during activateThread without blocking new subscription", async () => {
    let resolvePrevUnsub!: () => void;
    let prevUnsubStarted = false;

    installTestTransports({
      agent: {
        subscribeThread: async (threadId, onMessage) => {
          onMessage({
            type: "snapshot",
            snapshot: makeSnapshot(threadId, 1, []),
          });
          return {
            subscriptionId: `sub-${threadId}`,
            unsubscribe: () => {
              if (threadId === "t-slow-unsub") {
                prevUnsubStarted = true;
                return new Promise<void>((resolve) => {
                  resolvePrevUnsub = resolve;
                });
              }
              return Promise.resolve();
            },
          };
        },
      },
    });

    const store = createThreadProjectionStore();
    await store.getState().activateThread("t-slow-unsub");

    // Switching to t-fast must finish even while t-slow-unsub's unsubscribe promise is still pending.
    await store.getState().activateThread("t-fast");
    expect(prevUnsubStarted).toBe(true);
    expect(store.getState().activeThreadId).toBe("t-fast");
    expect(store.getState().hasActiveStream("t-slow-unsub")).toBe(false);
    expect(store.getState().hasActiveStream("t-fast")).toBe(true);
    expect(store.getState().projections["t-fast"]?.status).toBe("live");

    resolvePrevUnsub();
  });

  test("retryThreadSubscription falls back to activateThread when no stream slot exists", async () => {
    let subscribeCalls = 0;

    installTestTransports({
      agent: {
        subscribeThread: async (threadId, onMessage) => {
          subscribeCalls += 1;
          onMessage({
            type: "snapshot",
            snapshot: makeSnapshot(threadId, 5, [
              makeTurn("u-arch", "archived"),
            ]),
          });
          return { subscriptionId: "sub-arch", unsubscribe: async () => {} };
        },
      },
    });

    const store = createThreadProjectionStore();
    expect(store.getState().hasActiveStream("t-archived")).toBe(false);

    await store.getState().retryThreadSubscription("t-archived");
    expect(subscribeCalls).toBe(1);
    expect(store.getState().activeThreadId).toBe("t-archived");
    expect(store.getState().hasActiveStream("t-archived")).toBe(true);
    expect(store.getState().projections["t-archived"]?.status).toBe("live");
    expect(store.getState().projections["t-archived"]?.snapshot?.seq).toBe(5);
  });
});
