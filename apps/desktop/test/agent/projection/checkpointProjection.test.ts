/**
 * Behavior tests for checkpoint and interrupted-restore projection handling inside
 * `apps/desktop/ui/agent/projection/`. Verifies snapshot hydration, in-place
 * `turnCheckpointUpdated` and `interruptedRestoreUpdated` deltas, detached-tail handling,
 * anchor/collapse-state preservation, and gap-recovery consistency.
 */
import { describe, expect, test } from "bun:test";
import type {
  HistoryPageDirection,
  InterruptedCheckpointRestore,
  StreamMessage,
  ThreadHistoryPage,
  ThreadSnapshot,
  Turn,
  TurnCheckpointSummary,
  TurnItemDetail,
  TurnStatus,
} from "@pamu/contracts";
import {
  applyStreamMessage,
  createThreadProjectionStore,
  getInterruptedRestore,
  reconcileIncomingSnapshot,
  type ThreadStreamTransport,
  useThreadInterruptedRestore,
} from "@/agent/projection";

// Builds a minimal TurnCheckpointSummary fixture for projection tests.
function makeCheckpoint(
  turnId: string,
  overrides: Partial<TurnCheckpointSummary> = {},
): TurnCheckpointSummary {
  return {
    turnId,
    status: "ready",
    executionRoot: "D:\\Project\\Pamu",
    files: [
      {
        path: "src/app.ts",
        oldPath: null,
        kind: "modified",
        additions: 12,
        deletions: 3,
        isBinary: false,
        beforeBlob: "blob-before",
        afterBlob: "blob-after",
      },
    ],
    totalFiles: 1,
    totalAdditions: 12,
    totalDeletions: 3,
    filesTruncated: false,
    errorCode: null,
    errorMessage: null,
    restoredAt: null,
    updatedAt: 2_000,
    ...overrides,
  };
}

// Builds a minimal InterruptedCheckpointRestore fixture for projection tests.
function makeInterruptedRestore(
  overrides: Partial<InterruptedCheckpointRestore> = {},
): InterruptedCheckpointRestore {
  return {
    txId: "tx-1",
    threadId: "thread-1",
    targetTurnId: "turn-1",
    scope: "turn",
    executionRoot: "D:\\Project\\Pamu",
    selectedPaths: ["src/app.ts"],
    preRestoreRefAvailable: true,
    errorCode: null,
    errorMessage: null,
    startedAt: 2_500,
    finishedAt: null,
    ...overrides,
  };
}

// Builds a minimal Turn fixture with optional checkpoint summary.
function makeTurn(
  id: string,
  status: TurnStatus = "completed",
  checkpoint?: TurnCheckpointSummary | null,
): Turn {
  return {
    id,
    kind: "standard",
    ordinal: 1,
    instanceId: null,
    provider: null,
    bindingId: null,
    prompt: `Prompt ${id}`,
    response: `Response ${id}`,
    status,
    permissionMode: "auto_edit",
    attachments: [],
    references: [],
    queue: null,
    error: null,
    items: [],
    failure: null,
    checkpoint,
    startedAt: 1_000,
    completedAt: status === "completed" ? 1_500 : null,
  };
}

// Builds a minimal ThreadSnapshot fixture carrying optional checkpoints and interruptedRestore.
function makeSnapshot(
  threadId: string,
  seq: number,
  turns: Turn[] = [],
  options?: {
    interruptedRestore?: InterruptedCheckpointRestore | null;
    olderCursor?: string | null;
    hasMoreHistory?: boolean;
    totalTurnCount?: number;
  },
): ThreadSnapshot {
  return {
    thread: {
      id: threadId,
      workspaceId: "ws-1",
      workspace: "D:\\Project\\Pamu",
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
      instanceDisplayName: "Claude Code",
      instanceAccentColor: "orange",
      instanceDeleted: false,
      title: "Checkpoint thread",
      titleLocked: false,
      nativeSession: null,
      activeBindingId: null,
      bindingCount: 1,
      forkedFromThreadId: null,
      forkedFromTurnId: null,
      forkedFromTurnOrdinal: null,
      importedFromNative: false,
      importSourceProvider: null,
      importHistoryTruncated: false,
      importedAt: null,
      contextUsage: null,
      contextUsagePending: false,
      permissionMode: "auto_edit",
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
    subagents: [],
    subagentTotalCount: 0,
    interruptedRestore: options?.interruptedRestore,
    olderCursor: options?.olderCursor ?? null,
    hasMoreHistory: options?.hasMoreHistory ?? false,
    totalTurnCount: options?.totalTurnCount ?? turns.length,
  };
}

// Creates a controllable fake stream transport for checkpoint projection store tests.
function createFakeTransport() {
  const listeners = new Map<string, (message: StreamMessage) => void>();
  const snapshots = new Map<string, ThreadSnapshot>();
  const snapshotCalls: string[] = [];

  const transport: ThreadStreamTransport = {
    async subscribeThread(threadId, onMessage) {
      listeners.set(threadId, onMessage);
      const initial = snapshots.get(threadId);
      if (initial) {
        onMessage({ type: "snapshot", snapshot: initial });
      }
      return {
        subscriptionId: `sub-${threadId}`,
        async unsubscribe() {
          if (listeners.get(threadId) === onMessage) {
            listeners.delete(threadId);
          }
        },
      };
    },
    async fetchThreadSnapshot(threadId) {
      snapshotCalls.push(threadId);
      const found = snapshots.get(threadId);
      if (!found) throw new Error(`Missing snapshot for ${threadId}`);
      return found;
    },
    async getThreadHistoryPage(_params: {
      threadId: string;
      cursor: string;
      direction?: HistoryPageDirection;
    }): Promise<ThreadHistoryPage> {
      throw new Error("Unused in checkpoint projection tests");
    },
    async getThreadHistoryAroundTurn(): Promise<ThreadHistoryPage> {
      throw new Error("Unused in checkpoint projection tests");
    },
    async getTurnItemDetail(): Promise<TurnItemDetail> {
      throw new Error("Unused in checkpoint projection tests");
    },
  };

  return {
    transport,
    snapshots,
    snapshotCalls,
    push(threadId: string, message: StreamMessage) {
      listeners.get(threadId)?.(message);
    },
  };
}

describe("checkpoint projection reducer and store", () => {
  test("exports useThreadInterruptedRestore selector and normalizes missing interruptedRestore to null", () => {
    expect(typeof useThreadInterruptedRestore).toBe("function");
    expect(getInterruptedRestore(null)).toBeNull();
    expect(getInterruptedRestore(makeSnapshot("thread-1", 1))).toBeNull();

    const restore = makeInterruptedRestore();
    const withRestore = makeSnapshot("thread-1", 2, [], {
      interruptedRestore: restore,
    });
    expect(getInterruptedRestore(withRestore)).toEqual(restore);
  });

  test("applies turnCheckpointUpdated in place without mutating sibling turns or triggering gap on detached tail", () => {
    const turn1 = makeTurn("turn-1", "completed", null);
    const turn2 = makeTurn("turn-2", "completed", null);
    const base = makeSnapshot("thread-1", 3, [turn1, turn2]);
    const readyCheckpoint = makeCheckpoint("turn-1", { status: "ready" });

    const applied = applyStreamMessage(base, {
      type: "event",
      seq: 4,
      change: {
        type: "turnCheckpointUpdated",
        turnId: "turn-1",
        checkpoint: readyCheckpoint,
      },
    });
    expect(applied.kind).toBe("applied");
    if (applied.kind === "applied") {
      expect(applied.snapshot.seq).toBe(4);
      expect(applied.snapshot.turns[0]?.checkpoint).toEqual(readyCheckpoint);
      // Sibling turn object identity stays intact so memoized timeline rows do not churn.
      expect(applied.snapshot.turns[1]).toBe(turn2);
      // Original snapshot remains immutable.
      expect(base.turns[0]?.checkpoint).toBeNull();
    }

    // Clearing a checkpoint with null succeeds cleanly.
    const nextBase = applied.kind === "applied" ? applied.snapshot : base;
    const cleared = applyStreamMessage(nextBase, {
      type: "event",
      seq: 5,
      change: {
        type: "turnCheckpointUpdated",
        turnId: "turn-1",
        checkpoint: null,
      },
    });
    expect(cleared.kind).toBe("applied");
    if (cleared.kind === "applied") {
      expect(cleared.snapshot.turns[0]?.checkpoint).toBeNull();
    }

    // Missing turn flags gap-detected on live tail, but advances seq cleanly when viewing detached older history.
    const missingLive = applyStreamMessage(nextBase, {
      type: "event",
      seq: 5,
      change: {
        type: "turnCheckpointUpdated",
        turnId: "turn-missing",
        checkpoint: makeCheckpoint("turn-missing"),
      },
    });
    expect(missingLive.kind).toBe("gap-detected");

    const missingDetached = applyStreamMessage(
      nextBase,
      {
        type: "event",
        seq: 5,
        change: {
          type: "turnCheckpointUpdated",
          turnId: "turn-newer",
          checkpoint: makeCheckpoint("turn-newer"),
        },
      },
      undefined,
      { detachedTail: true },
    );
    expect(missingDetached.kind).toBe("applied");
    if (missingDetached.kind === "applied") {
      expect(missingDetached.snapshot.seq).toBe(5);
    }
  });

  test("updates turn checkpoints and interruptedRestore in store without disturbing anchor state or sidebar metadata", async () => {
    const fake = createFakeTransport();
    const initialCheckpoint = makeCheckpoint("turn-1", { status: "ready" });
    fake.snapshots.set(
      "thread-1",
      makeSnapshot("thread-1", 10, [
        makeTurn("turn-1", "completed", initialCheckpoint),
        makeTurn("turn-2", "completed", null),
      ]),
    );

    const store = createThreadProjectionStore(fake.transport);
    const metadataNotifications: string[] = [];
    const unsubscribeMeta = store
      .getState()
      .subscribeMetadataChanges((id) => metadataNotifications.push(id));

    await store.getState().activateThread("thread-1");
    await store.getState().loadHistoryAroundTurn("thread-1", "turn-1");
    const anchorBefore =
      store.getState().projections["thread-1"]?.anchoredTurnId;
    const nonceBefore = store.getState().projections["thread-1"]?.anchorNonce;
    expect(anchorBefore).toBe("turn-1");
    expect(nonceBefore).toBe(1);

    // Apply in-place checkpoint update (e.g., ready -> partially_restored).
    const updatedCheckpoint = makeCheckpoint("turn-1", {
      status: "partially_restored",
      restoredAt: 3_000,
    });
    fake.push("thread-1", {
      type: "event",
      seq: 11,
      change: {
        type: "turnCheckpointUpdated",
        turnId: "turn-1",
        checkpoint: updatedCheckpoint,
      },
    });

    // Apply interruptedRestore set & clear deltas.
    const interrupted = makeInterruptedRestore();
    fake.push("thread-1", {
      type: "event",
      seq: 12,
      change: {
        type: "interruptedRestoreUpdated",
        restore: interrupted,
      },
    });

    const midProj = store.getState().projections["thread-1"];
    expect(midProj?.snapshot?.turns[0]?.checkpoint).toEqual(updatedCheckpoint);
    expect(getInterruptedRestore(midProj?.snapshot ?? null)).toEqual(
      interrupted,
    );
    expect(midProj?.anchoredTurnId).toBe("turn-1");
    expect(midProj?.anchorNonce).toBe(1);
    expect(metadataNotifications).toEqual([]);

    fake.push("thread-1", {
      type: "event",
      seq: 13,
      change: {
        type: "interruptedRestoreUpdated",
        restore: null,
      },
    });
    expect(
      getInterruptedRestore(
        store.getState().projections["thread-1"]?.snapshot ?? null,
      ),
    ).toBeNull();
    expect(store.getState().projections["thread-1"]?.anchoredTurnId).toBe(
      "turn-1",
    );
    expect(store.getState().projections["thread-1"]?.anchorNonce).toBe(1);

    unsubscribeMeta();
    await store.getState().activateThread(null);
  });

  test("reconciles checkpoints and interruptedRestore consistently across seq-gap recovery and prefix overlap", async () => {
    const fake = createFakeTransport();
    const olderTurn = makeTurn("turn-0", "completed", makeCheckpoint("turn-0"));
    const sharedTurn = makeTurn("turn-1", "completed", null);
    fake.snapshots.set(
      "thread-1",
      makeSnapshot("thread-1", 5, [olderTurn, sharedTurn], {
        olderCursor: null,
        hasMoreHistory: false,
        totalTurnCount: 2,
      }),
    );

    const store = createThreadProjectionStore(fake.transport);
    await store.getState().activateThread("thread-1");

    // Prepare authoritative snapshot at seq 8 with updated checkpoint and active interruptedRestore.
    const restoredCheckpoint = makeCheckpoint("turn-1", {
      status: "restored",
      restoredAt: 4_000,
    });
    const interrupted = makeInterruptedRestore({
      txId: "tx-gap",
      targetTurnId: "turn-1",
    });
    fake.snapshots.set(
      "thread-1",
      makeSnapshot(
        "thread-1",
        8,
        [makeTurn("turn-1", "completed", restoredCheckpoint)],
        {
          interruptedRestore: interrupted,
          olderCursor: "cursor-turn-1",
          hasMoreHistory: true,
          totalTurnCount: 2,
        },
      ),
    );

    // Push a gapped event (seq 8 when store is at seq 5) to trigger authoritative snapshot recovery.
    fake.push("thread-1", {
      type: "event",
      seq: 8,
      change: {
        type: "interruptedRestoreUpdated",
        restore: interrupted,
      },
    });

    await new Promise((resolve) => setTimeout(resolve, 10));

    const recovered = store.getState().projections["thread-1"];
    expect(fake.snapshotCalls).toEqual(["thread-1"]);
    expect(recovered?.status).toBe("live");
    expect(recovered?.gapRecoveries).toBe(1);
    expect(recovered?.snapshot?.seq).toBe(8);
    // Older prefix checkpoint preserved while overlapping turn adopted authoritative checkpoint.
    expect(recovered?.snapshot?.turns.map((turn) => turn.id)).toEqual([
      "turn-0",
      "turn-1",
    ]);
    expect(recovered?.snapshot?.turns[0]?.checkpoint?.turnId).toBe("turn-0");
    expect(recovered?.snapshot?.turns[1]?.checkpoint).toEqual(
      restoredCheckpoint,
    );
    expect(getInterruptedRestore(recovered?.snapshot ?? null)).toEqual(
      interrupted,
    );

    // Direct reconcileIncomingSnapshot also preserves older checkpoints and adopts incoming interruptedRestore.
    const reconciled = reconcileIncomingSnapshot(
      makeSnapshot("thread-1", 5, [olderTurn, sharedTurn]),
      makeSnapshot(
        "thread-1",
        8,
        [makeTurn("turn-1", "completed", restoredCheckpoint)],
        {
          interruptedRestore: null,
          olderCursor: "cursor-turn-1",
          hasMoreHistory: true,
          totalTurnCount: 2,
        },
      ),
    );
    expect(reconciled.turns[0]?.checkpoint?.turnId).toBe("turn-0");
    expect(reconciled.turns[1]?.checkpoint).toEqual(restoredCheckpoint);
    expect(getInterruptedRestore(reconciled)).toBeNull();

    await store.getState().activateThread(null);
  });
});
