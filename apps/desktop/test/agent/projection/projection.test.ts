/**
 * Behavior tests for the read-only thread projection reducer and store.
 * Verifies snapshot replacement, strict seq continuity, structured TurnItem/plan/failure events,
 * on-demand item detail caching, gap recovery, 20-thread LRU eviction, and active subscription lifecycle.
 */
import { afterEach, describe, expect, test } from "bun:test";
import {
  type ExecutionPlan,
  type HistoryPageDirection,
  MAX_CONNECTION_NOTICES,
  type StreamMessage,
  type ThreadHistoryPage,
  type ThreadSnapshot,
  type Turn,
  type TurnItem,
  type TurnItemDetail,
  type TurnStatus,
} from "@pamu/contracts";
import {
  installTestTransports,
  resetTestTransports,
} from "#test/support/transportHarness";
import {
  appendHistoryPage,
  applyStreamDeltaBatch,
  applyStreamMessage,
  createThreadProjectionStore,
  MAX_CACHED_THREAD_PROJECTIONS,
  MAX_CONCURRENT_PROJECTION_STREAMS,
  MAX_PENDING_DELTA_BATCH_SIZE,
  prependHistoryPage,
  providerNoticeKey,
  reconcileIncomingSnapshot,
  type StreamFrameScheduler,
  turnItemDetailKey,
} from "@/agent/projection";
import {
  MAX_RECOVERY_BUFFER_FRAMES,
  STREAM_RECONNECT_BACKOFF_MS,
} from "@/agent/projection/slots";

afterEach(() => {
  resetTestTransports();
});

// Builds a minimal deterministic ThreadSnapshot fixture for projection tests.
function makeSnapshot(
  threadId: string,
  seq: number,
  turns: Turn[] = [],
  title: string | null = null,
  plan: ExecutionPlan | null = null,
  paging?: Partial<
    Pick<ThreadSnapshot, "olderCursor" | "hasMoreHistory" | "totalTurnCount">
  >,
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
      title,
      isTitleLocked: false,
      nativeSessionId: null,
      forkedFromThreadId: null,
      forkedFromTurnId: null,
      forkedFromTurnOrdinal: null,
      importSourceProviderId: null,
      isImportHistoryTruncated: false,
      importedAt: null,
      contextUsage: null,
      isContextUsagePending: false,
      permissionMode: "read_only",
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
    plan,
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

// Builds a minimal Turn fixture with sensible defaults.
function makeTurn(
  id: string,
  prompt: string,
  response = "",
  status: TurnStatus = "starting",
  error: string | null = null,
  items: TurnItem[] = [],
): Turn {
  return {
    id,
    kind: "standard",
    ordinal: 1,
    instanceId: null,
    provider: null,
    modelId: null,
    prompt,
    response,
    status,
    permissionMode: "read_only",
    attachments: [],
    references: [],
    error,
    items,
    failure: null,
    checkpoint: null,
    startedAt: 1_000,
    completedAt:
      status === "completed" || status === "interrupted" || status === "failed"
        ? 1_100
        : null,
    skills: [],
  };
}

// Creates a controllable fake stream transport to drive subscription events, snapshots, and item detail fetches.
function createFakeTransport() {
  const listeners = new Map<string, (message: StreamMessage) => void>();
  const subscribeCalls: string[] = [];
  const unsubscribeCalls: string[] = [];
  const snapshotCalls: string[] = [];
  const detailCalls: Array<{
    threadId: string;
    turnId: string;
    itemId: string;
  }> = [];
  const snapshots = new Map<string, ThreadSnapshot>();
  const itemDetails = new Map<string, TurnItemDetail>();
  const historyPages = new Map<string, ThreadHistoryPage>();
  const anchorPages = new Map<string, ThreadHistoryPage>();
  const historyPageCalls: Array<{
    threadId: string;
    cursor: string;
    direction?: HistoryPageDirection;
  }> = [];
  const anchorCalls: Array<{ threadId: string; turnId: string }> = [];
  let failNextSubscribe: Error | null = null;
  let failNextDetail: Error | null = null;

  installTestTransports({
    agent: {
      async subscribeThread(threadId, onMessage) {
        subscribeCalls.push(threadId);
        if (failNextSubscribe) {
          const error = failNextSubscribe;
          failNextSubscribe = null;
          throw error;
        }
        listeners.set(threadId, onMessage);
        const initial = snapshots.get(threadId);
        if (initial) {
          onMessage({ type: "snapshot", snapshot: initial });
        }
        return {
          subscriptionId: `sub-${subscribeCalls.length}`,
          async unsubscribe() {
            unsubscribeCalls.push(threadId);
            if (listeners.get(threadId) === onMessage) {
              listeners.delete(threadId);
            }
          },
        };
      },
      async fetchThreadSnapshot(threadId) {
        snapshotCalls.push(threadId);
        const found = snapshots.get(threadId);
        if (!found) {
          throw new Error(`Missing snapshot for ${threadId}`);
        }
        return found;
      },
      async getThreadHistoryPage(params) {
        historyPageCalls.push(params);
        const key = `${params.threadId}:${params.direction ?? "older"}:${params.cursor}`;
        const found = historyPages.get(key);
        if (!found) {
          throw new Error(`Missing history page for ${key}`);
        }
        return found;
      },
      async getThreadHistoryAroundTurn(params) {
        anchorCalls.push(params);
        const key = `${params.threadId}:${params.turnId}`;
        const found = anchorPages.get(key);
        if (!found) {
          throw new Error(`Missing anchor page for ${key}`);
        }
        return found;
      },
      async getTurnItemDetail(params) {
        detailCalls.push(params);
        if (failNextDetail) {
          const error = failNextDetail;
          failNextDetail = null;
          throw error;
        }
        const key = `${params.threadId}:${params.turnId}:${params.itemId}`;
        const found = itemDetails.get(key);
        if (!found) {
          throw new Error(`Missing detail for ${key}`);
        }
        return found;
      },
    },
  });

  return {
    subscribeCalls,
    unsubscribeCalls,
    snapshotCalls,
    detailCalls,
    historyPageCalls,
    anchorCalls,
    snapshots,
    historyPages,
    anchorPages,
    itemDetails,
    push(threadId: string, message: StreamMessage) {
      listeners.get(threadId)?.(message);
    },
    failNext(error: Error) {
      failNextSubscribe = error;
    },
    failNextDetailFetch(error: Error) {
      failNextDetail = error;
    },
  };
}

describe("applyStreamMessage", () => {
  test("replaces state completely on snapshot without merging old turns", () => {
    const stale = makeSnapshot("t1", 5, [
      makeTurn("old-turn", "old", "stale", "completed"),
    ]);
    const authoritative = makeSnapshot("t1", 2, [
      makeTurn("new-turn", "fresh", "ok", "completed"),
    ]);

    const result = applyStreamMessage(stale, {
      type: "snapshot",
      snapshot: authoritative,
    });

    expect(result.kind).toBe("replaced");
    if (result.kind === "replaced") {
      expect(result.snapshot).toEqual(authoritative);
      expect(result.snapshot.turns.map((turn) => turn.id)).toEqual([
        "new-turn",
      ]);
    }
  });

  test("applies strictly contiguous events, ignores stale seq, and flags gaps without mutating", () => {
    const base = makeSnapshot("t1", 0);

    const added = applyStreamMessage(base, {
      type: "event",
      seq: 1,
      change: { type: "turnAdded", turn: makeTurn("u1", "Hello Claude") },
    });
    expect(added.kind).toBe("applied");
    if (added.kind !== "applied") return;
    expect(added.snapshot.seq).toBe(1);
    expect(added.snapshot.turns).toHaveLength(1);
    expect(added.snapshot.thread.title).toBe("Hello Claude");

    const delta = applyStreamMessage(added.snapshot, {
      type: "event",
      seq: 2,
      change: {
        type: "textDelta",
        turnId: "u1",
        itemId: "text-u1-0",
        text: "Hi there",
      },
    });
    expect(delta.kind).toBe("applied");
    if (delta.kind !== "applied") return;
    expect(delta.snapshot.turns[0]?.response).toBe("Hi there");
    expect(delta.snapshot.turns[0]?.items).toHaveLength(1);

    // Stale duplicate event must be ignored without changing snapshot.
    const stale = applyStreamMessage(delta.snapshot, {
      type: "event",
      seq: 2,
      change: {
        type: "textDelta",
        turnId: "u1",
        itemId: "text-u1-0",
        text: " duplicate",
      },
    });
    expect(stale.kind).toBe("ignored-stale");
    if (stale.kind === "ignored-stale") {
      expect(stale.snapshot.turns[0]?.response).toBe("Hi there");
    }

    // Gap event (seq 4 when current is 2) must not guess or mutate.
    const gap = applyStreamMessage(delta.snapshot, {
      type: "event",
      seq: 4,
      change: {
        type: "textDelta",
        turnId: "u1",
        itemId: "text-u1-0",
        text: " skipped",
      },
    });
    expect(gap).toEqual({
      kind: "gap-detected",
      expectedSeq: 3,
      receivedSeq: 4,
    });
    expect(delta.snapshot.turns[0]?.response).toBe("Hi there");
  });

  test("applies dynamic capabilitiesUpdated events onto ThreadSnapshot.capabilities", () => {
    const base = makeSnapshot("t-cap", 1, []);
    expect(base.capabilities).toBeNull();

    const updated = applyStreamMessage(base, {
      type: "event",
      seq: 2,
      change: {
        type: "capabilitiesUpdated",
        capabilities: {
          textStreaming: true,
          toolProgress: true,
          interrupt: true,
          steer: false,
          approval: true,
          question: false,
          resume: true,
          imageInline: true,
          pdfInline: false,
          maxInlineAttachmentBytes: 1024,
          maxInlineTotalBytes: 4096,
          modelCatalog: true,
          slashCommands: true,
          hotSwitchModel: false,
          hotSwitchPermission: false,
          compact: false,
          compactCustomInstructions: false,
          forkSession: false,
          forkAtTurn: false,
          listNativeSessions: false,
          subagents: false,
          subagentCancel: false,
          contextUsage: false,
          externalMcp: true,
          dynamicCapabilities: false,
        },
      },
    });
    expect(updated.kind).toBe("applied");
    if (updated.kind === "applied") {
      expect(updated.snapshot.capabilities?.toolProgress).toBe(true);
      expect(updated.snapshot.capabilities?.slashCommands).toBe(true);
      expect(updated.snapshot.capabilities?.imageInline).toBe(true);
    }
  });

  test("projects structured turn items, append/replace deltas, cross-turn plan evolution, and failure details", () => {
    const base = makeSnapshot("t1", 1, [makeTurn("u1", "Build project")]);

    // 1. Upsert a running command tool call.
    const started = applyStreamMessage(base, {
      type: "event",
      seq: 2,
      change: {
        type: "turnItemUpserted",
        turnId: "u1",
        item: {
          kind: "tool_call",
          id: "tool-1",
          callId: "c1",
          toolKind: "command",
          toolName: "Bash",
          title: "bun test",
          status: "running",
          command: "bun test",
          input: null,
          inputTruncated: false,
          output: null,
          outputSpans: [],
          outputTruncated: false,
          result: null,
          resultTruncated: false,
          exitCode: null,
          error: null,
          hasMoreDetail: false,
          startedAt: 1_010,
          completedAt: null,
        },
      },
    });
    expect(started.kind).toBe("applied");
    if (started.kind !== "applied") return;

    // 2. Append streaming output chunk (`replace: false`).
    const out1 = applyStreamMessage(started.snapshot, {
      type: "event",
      seq: 3,
      change: {
        type: "turnItemDelta",
        turnId: "u1",
        itemId: "tool-1",
        field: "tool_output",
        text: "10%",
        replace: false,
        truncated: false,
      },
    });
    expect(out1.kind).toBe("applied");
    if (out1.kind !== "applied") return;
    expect(out1.snapshot.turns[0]?.items[0]).toMatchObject({
      kind: "tool_call",
      output: "10%",
      outputTruncated: false,
    });

    // 3. Replace normalized output after `\r` / 64 KiB tail truncation (`replace: true`).
    const out2 = applyStreamMessage(out1.snapshot, {
      type: "event",
      seq: 4,
      change: {
        type: "turnItemDelta",
        turnId: "u1",
        itemId: "tool-1",
        field: "tool_output",
        text: "100% done",
        replace: true,
        truncated: true,
      },
    });
    expect(out2.kind).toBe("applied");
    if (out2.kind !== "applied") return;
    expect(out2.snapshot.turns[0]?.items[0]).toMatchObject({
      kind: "tool_call",
      output: "100% done",
      outputTruncated: true,
    });

    // 4. Plan update sets thread-level execution plan and survives into turn 2.
    const planV1: ExecutionPlan = {
      explanation: "Phase 1",
      steps: [
        { id: "s1", content: "Run tests", status: "in_progress" },
        { id: "s2", content: "Ship", status: "pending" },
      ],
      updatedAt: 1_050,
    };
    const withPlan = applyStreamMessage(out2.snapshot, {
      type: "event",
      seq: 5,
      change: { type: "planUpdated", plan: planV1 },
    });
    expect(withPlan.kind).toBe("applied");
    if (withPlan.kind !== "applied") return;
    expect(withPlan.snapshot.plan).toEqual(planV1);

    // 5. Turn fails with structured FailureDetail + completedAt.
    const failed = applyStreamMessage(withPlan.snapshot, {
      type: "event",
      seq: 6,
      change: {
        type: "turnState",
        turnId: "u1",
        status: "failed",
        error: "Rate limited\n错误编号：err-1",
        failure: {
          category: "rate_limit",
          code: "HTTP_429",
          summary: "Rate limited",
          errorId: "err-1",
          retryable: true,
          rawDetail: "Retry-After: 30",
          rawDetailTruncated: false,
          resetAtMs: null,
          retryAfterMs: null,
        },
        completedAt: 1_200,
      },
    });
    expect(failed.kind).toBe("applied");
    if (failed.kind !== "applied") return;
    expect(failed.snapshot.turns[0]?.failure?.errorId).toBe("err-1");
    expect(failed.snapshot.turns[0]?.completedAt).toBe(1_200);

    // 6. Delta targeting a missing item must report gap-detected rather than corrupting state.
    const missingItemGap = applyStreamMessage(failed.snapshot, {
      type: "event",
      seq: 7,
      change: {
        type: "turnItemDelta",
        turnId: "u1",
        itemId: "unknown-tool",
        field: "tool_output",
        text: "oops",
        replace: false,
        truncated: false,
      },
    });
    expect(missingItemGap.kind).toBe("gap-detected");
  });

  test("preserves ordering and completeness across 200 and 201 turns", () => {
    const turns200 = Array.from({ length: 200 }, (_, index) =>
      makeTurn(
        `turn-${index}`,
        `prompt-${index}`,
        `reply-${index}`,
        "completed",
      ),
    );
    const snap = makeSnapshot("t-long", 200, turns200, "prompt-0");
    const added201 = applyStreamMessage(snap, {
      type: "event",
      seq: 201,
      change: {
        type: "turnAdded",
        turn: makeTurn("turn-200", "prompt-200", "", "running"),
      },
    });
    expect(added201.kind).toBe("applied");
    if (added201.kind === "applied") {
      expect(added201.snapshot.turns).toHaveLength(201);
      expect(added201.snapshot.turns[0]?.id).toBe("turn-0");
      expect(added201.snapshot.turns[200]?.id).toBe("turn-200");
    }
  });

  test("applies threadMetadataUpdated and preserves locked custom titles on subsequent turns", () => {
    const base = makeSnapshot("t-lock", 1, []);
    const renamed = applyStreamMessage(base, {
      type: "event",
      seq: 2,
      change: {
        type: "threadMetadataUpdated",
        title: "锁定标题",
        isTitleLocked: true,
        pinnedAt: 5_000,
        archivedAt: null,
        permissionMode: "read_only",
        modelId: null,
        reasoningEffort: null,
      },
    });
    expect(renamed.kind).toBe("applied");
    if (renamed.kind !== "applied") return;
    expect(renamed.snapshot.thread.title).toBe("锁定标题");
    expect(renamed.snapshot.thread.isTitleLocked).toBe(true);
    expect(renamed.snapshot.thread.pinnedAt).toBe(5_000);

    const withTurn = applyStreamMessage(renamed.snapshot, {
      type: "event",
      seq: 3,
      change: {
        type: "turnAdded",
        turn: makeTurn("u1", "First prompt must not overwrite locked title"),
      },
    });
    expect(withTurn.kind).toBe("applied");
    if (withTurn.kind !== "applied") return;
    expect(withTurn.snapshot.thread.title).toBe("锁定标题");
    expect(withTurn.snapshot.thread.isTitleLocked).toBe(true);

    // Archiving via threadMetadataUpdated clears pinnedAt and sets archivedAt; restoring clears archivedAt.
    const archived = applyStreamMessage(withTurn.snapshot, {
      type: "event",
      seq: 4,
      change: {
        type: "threadMetadataUpdated",
        title: "锁定标题",
        isTitleLocked: true,
        pinnedAt: null,
        archivedAt: 9_000,
        permissionMode: "read_only",
        modelId: null,
        reasoningEffort: null,
      },
    });
    expect(archived.kind).toBe("applied");
    if (archived.kind !== "applied") return;
    expect(archived.snapshot.thread.pinnedAt).toBeNull();
    expect(archived.snapshot.thread.archivedAt).toBe(9_000);

    const restored = applyStreamMessage(archived.snapshot, {
      type: "event",
      seq: 5,
      change: {
        type: "threadMetadataUpdated",
        title: "锁定标题",
        isTitleLocked: true,
        pinnedAt: null,
        archivedAt: null,
        permissionMode: "read_only",
        modelId: null,
        reasoningEffort: null,
      },
    });
    expect(restored.kind).toBe("applied");
    if (restored.kind !== "applied") return;
    expect(restored.snapshot.thread.archivedAt).toBeNull();
  });
});

describe("ThreadProjectionStore", () => {
  test("recovers from seq gaps by fetching an authoritative snapshot and resumes contiguous deltas", async () => {
    const fake = createFakeTransport();
    fake.snapshots.set("t1", makeSnapshot("t1", 1, [makeTurn("u1", "hi")]));

    const store = createThreadProjectionStore();
    await store.getState().activateThread("t1");
    expect(store.getState().projections.t1?.status).toBe("live");

    // Prepare authoritative snapshot at seq 5 before pushing a gapped event seq 4.
    fake.snapshots.set(
      "t1",
      makeSnapshot("t1", 5, [makeTurn("u1", "hi", "recovered", "running")]),
    );
    fake.push("t1", {
      type: "event",
      seq: 4,
      change: {
        type: "textDelta",
        turnId: "u1",
        itemId: "text-u1-0",
        text: "lost",
      },
    });

    // Wait for async snapshot recovery to settle.
    await Promise.resolve();
    await Promise.resolve();

    expect(fake.snapshotCalls).toEqual(["t1"]);
    const recovered = store.getState().projections.t1;
    expect(recovered?.status).toBe("live");
    expect(recovered?.gapRecoveries).toBe(1);
    expect(recovered?.snapshot?.seq).toBe(5);
    expect(recovered?.snapshot?.turns[0]?.response).toBe("recovered");

    // Subsequent contiguous delta seq 6 applies cleanly on top of recovered snapshot.
    fake.push("t1", {
      type: "event",
      seq: 6,
      change: {
        type: "textDelta",
        turnId: "u1",
        itemId: "text-u1-0",
        text: "!",
      },
    });
    expect(store.getState().projections.t1?.snapshot?.turns[0]?.response).toBe(
      "recovered!",
    );
  });

  test("handles backend lag recovery snapshot replacement seamlessly", async () => {
    const fake = createFakeTransport();
    fake.snapshots.set("t1", makeSnapshot("t1", 1, [makeTurn("u1", "hi")]));
    const store = createThreadProjectionStore();
    await store.getState().activateThread("t1");

    // Simulate Rust IPC pushing a fresh snapshot after broadcast::RecvError::Lagged.
    fake.push("t1", {
      type: "snapshot",
      snapshot: makeSnapshot("t1", 513, [
        makeTurn("u1", "hi", "all 513 events folded", "completed"),
      ]),
    });

    const entry = store.getState().projections.t1;
    expect(entry?.snapshot?.seq).toBe(513);
    expect(entry?.snapshot?.turns[0]?.status).toBe("completed");
    expect(entry?.snapshot?.turns[0]?.response).toBe("all 513 events folded");
  });

  test("caches on-demand turn item details, retries failures, enforces per-thread cap, and evolves plan across turns", async () => {
    const fake = createFakeTransport();
    fake.snapshots.set(
      "t1",
      makeSnapshot("t1", 2, [makeTurn("u1", "check", "done", "completed")]),
    );
    const fullDetail: TurnItemDetail = {
      kind: "tool_call",
      itemId: "tool-1",
      input: '{"cmd":"cargo test"}',
      inputTruncated: false,
      output: "full 64KiB ANSI tail",
      outputSpans: [],
      outputTruncated: true,
      result: null,
      resultTruncated: false,
      error: null,
    };
    fake.itemDetails.set("t1:u1:tool-1", fullDetail);

    const store = createThreadProjectionStore(20, 2);
    await store.getState().activateThread("t1");

    // First attempt fails -> error recorded, retry succeeds and caches.
    fake.failNextDetailFetch(new Error("IPC transient error"));
    const first = await store
      .getState()
      .loadTurnItemDetail("t1", "u1", "tool-1");
    expect(first).toBeNull();
    const detailKey = turnItemDetailKey("u1", "tool-1");
    expect(
      store.getState().projections.t1?.itemDetails[detailKey]?.status,
    ).toBe("error");

    const second = await store
      .getState()
      .loadTurnItemDetail("t1", "u1", "tool-1");
    expect(second).toEqual(fullDetail);
    expect(fake.detailCalls).toHaveLength(2);

    // Repeat call returns cached detail without hitting transport again.
    const cached = await store
      .getState()
      .loadTurnItemDetail("t1", "u1", "tool-1");
    expect(cached).toEqual(fullDetail);
    expect(fake.detailCalls).toHaveLength(2);

    // Enforces per-thread detail LRU cap (cap = 2 -> loading 2 more evicts tool-1).
    fake.itemDetails.set("t1:u1:tool-2", {
      kind: "reasoning",
      itemId: "tool-2",
      text: "r2",
      truncated: false,
    });
    fake.itemDetails.set("t1:u1:tool-3", {
      kind: "reasoning",
      itemId: "tool-3",
      text: "r3",
      truncated: false,
    });
    await store.getState().loadTurnItemDetail("t1", "u1", "tool-2");
    await store.getState().loadTurnItemDetail("t1", "u1", "tool-3");
    const keys = Object.keys(
      store.getState().projections.t1?.itemDetails ?? {},
    );
    expect(keys).toHaveLength(2);
    expect(keys.includes(detailKey)).toBe(false);

    // Cross-turn plan evolution: turn 2 updates the persisted thread plan cleanly.
    fake.push("t1", {
      type: "event",
      seq: 3,
      change: { type: "turnAdded", turn: makeTurn("u2", "next step") },
    });
    const planV2: ExecutionPlan = {
      explanation: "Phase 2",
      steps: [
        { id: "s1", content: "Run tests", status: "completed" },
        { id: "s2", content: "Ship", status: "completed" },
      ],
      updatedAt: 2_000,
    };
    fake.push("t1", {
      type: "event",
      seq: 4,
      change: { type: "planUpdated", plan: planV2 },
    });
    expect(store.getState().projections.t1?.snapshot?.plan).toEqual(planV2);
    expect(store.getState().projections.t1?.snapshot?.turns).toHaveLength(2);
  });

  test("unsubscribes previous thread on switch and evicts LRU entries (including cached item details) beyond 20-thread cap", async () => {
    const fake = createFakeTransport();
    const totalThreads = MAX_CACHED_THREAD_PROJECTIONS + 1;
    for (let i = 1; i <= totalThreads; i += 1) {
      fake.snapshots.set(
        `t-${i}`,
        makeSnapshot(`t-${i}`, 1, [
          makeTurn(`u-${i}`, "hi", "ok", "completed"),
        ]),
      );
    }
    fake.itemDetails.set("t-1:u-1:tool-1", {
      kind: "reasoning",
      itemId: "tool-1",
      text: "cached on t-1",
      truncated: false,
    });

    const store = createThreadProjectionStore();
    await store.getState().activateThread("t-1");
    await store.getState().loadTurnItemDetail("t-1", "u-1", "tool-1");
    expect(
      Object.keys(store.getState().projections["t-1"]?.itemDetails ?? {}),
    ).toHaveLength(1);

    for (let i = 2; i <= MAX_CACHED_THREAD_PROJECTIONS; i += 1) {
      await store.getState().activateThread(`t-${i}`);
    }
    expect(Object.keys(store.getState().projections)).toHaveLength(
      MAX_CACHED_THREAD_PROJECTIONS,
    );
    expect(fake.unsubscribeCalls).toHaveLength(
      MAX_CACHED_THREAD_PROJECTIONS - 1,
    );

    // Activating the 21st thread must evict the least-recently-used thread (t-1) and its cached item details.
    await store.getState().activateThread(`t-${totalThreads}`);
    const cachedIds = Object.keys(store.getState().projections);
    expect(cachedIds).toHaveLength(MAX_CACHED_THREAD_PROJECTIONS);
    expect(cachedIds.includes("t-1")).toBe(false);
    expect(cachedIds.includes(`t-${totalThreads}`)).toBe(true);
    expect(fake.unsubscribeCalls[fake.unsubscribeCalls.length - 1]).toBe(
      `t-${MAX_CACHED_THREAD_PROJECTIONS}`,
    );
  });

  test("surfaces subscription errors and recovers via retryActiveSubscription", async () => {
    const fake = createFakeTransport();
    fake.snapshots.set("t1", makeSnapshot("t1", 2));
    fake.failNext(new Error("Runtime unavailable"));

    const store = createThreadProjectionStore();
    await store.getState().activateThread("t1");
    expect(store.getState().projections.t1?.status).toBe("error");
    expect(store.getState().projections.t1?.error).toContain(
      "Runtime unavailable",
    );

    await store.getState().retryActiveSubscription();
    expect(store.getState().projections.t1?.status).toBe("live");
    expect(store.getState().projections.t1?.snapshot?.seq).toBe(2);
  });

  test("preserves fresher snapshots and catches trailing events arriving during gap recovery", async () => {
    const firstFetch: { resolve?: (snap: ThreadSnapshot) => void } = {};
    let fetchCount = 0;
    const listeners = new Map<string, (message: StreamMessage) => void>();

    installTestTransports({
      agent: {
        async subscribeThread(threadId, onMessage) {
          listeners.set(threadId, onMessage);
          onMessage({
            type: "snapshot",
            snapshot: makeSnapshot(threadId, 1, [makeTurn("u1", "hi")]),
          });
          return {
            subscriptionId: "sub-1",
            async unsubscribe() {
              listeners.delete(threadId);
            },
          };
        },
        async fetchThreadSnapshot(threadId) {
          fetchCount += 1;
          if (fetchCount === 1) {
            return new Promise<ThreadSnapshot>((resolve) => {
              firstFetch.resolve = resolve;
            });
          }
          return makeSnapshot(threadId, 8, [
            makeTurn("u1", "hi", "done", "completed"),
          ]);
        },
        async getThreadHistoryPage() {
          throw new Error("unused");
        },
        async getThreadHistoryAroundTurn() {
          throw new Error("unused");
        },
        async getTurnItemDetail() {
          throw new Error("unused");
        },
      },
    });

    const store = createThreadProjectionStore();
    await store.getState().activateThread("t1");

    // Trigger first gap at seq 4, then push a higher trailing event at seq 8 while recovery is in flight.
    listeners.get("t1")?.({
      type: "event",
      seq: 4,
      change: {
        type: "textDelta",
        turnId: "u1",
        itemId: "text-u1-0",
        text: "mid",
      },
    });
    listeners.get("t1")?.({
      type: "event",
      seq: 8,
      change: {
        type: "turnState",
        turnId: "u1",
        status: "completed",
        error: null,
        failure: null,
        completedAt: 1_200,
      },
    });

    // First fetch resolves with seq 5 (< observed seq 8) — must trigger a follow-up fetch to seq 8.
    firstFetch.resolve?.(
      makeSnapshot("t1", 5, [makeTurn("u1", "hi", "partial", "running")]),
    );
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(fetchCount).toBe(2);
    expect(store.getState().projections.t1?.snapshot?.seq).toBe(8);
    expect(store.getState().projections.t1?.snapshot?.turns[0]?.status).toBe(
      "completed",
    );
  });

  test("does not overwrite a fresher backend snapshot with a stale in-flight recovery snapshot", async () => {
    const pendingFetch: { resolve?: (snap: ThreadSnapshot) => void } = {};
    const listeners = new Map<string, (message: StreamMessage) => void>();

    installTestTransports({
      agent: {
        async subscribeThread(threadId, onMessage) {
          listeners.set(threadId, onMessage);
          onMessage({
            type: "snapshot",
            snapshot: makeSnapshot(threadId, 1, [makeTurn("u1", "hi")]),
          });
          return {
            subscriptionId: "sub-1",
            async unsubscribe() {
              listeners.delete(threadId);
            },
          };
        },
        async fetchThreadSnapshot() {
          return new Promise<ThreadSnapshot>((resolve) => {
            pendingFetch.resolve = resolve;
          });
        },
        async getThreadHistoryPage() {
          throw new Error("unused");
        },
        async getThreadHistoryAroundTurn() {
          throw new Error("unused");
        },
        async getTurnItemDetail() {
          throw new Error("unused");
        },
      },
    });

    const store = createThreadProjectionStore();
    await store.getState().activateThread("t1");

    // Trigger gap recovery.
    listeners.get("t1")?.({
      type: "event",
      seq: 4,
      change: {
        type: "textDelta",
        turnId: "u1",
        itemId: "text-u1-0",
        text: "x",
      },
    });

    // While recovery is in flight, backend pushes an authoritative seq 10 snapshot.
    listeners.get("t1")?.({
      type: "snapshot",
      snapshot: makeSnapshot("t1", 10, [
        makeTurn("u1", "hi", "fresher", "completed"),
      ]),
    });

    // Stale seq 5 fetch resolves afterwards and must not downgrade seq 10.
    pendingFetch.resolve?.(
      makeSnapshot("t1", 5, [makeTurn("u1", "hi", "stale", "running")]),
    );
    await Promise.resolve();
    await Promise.resolve();

    expect(store.getState().projections.t1?.snapshot?.seq).toBe(10);
    expect(store.getState().projections.t1?.snapshot?.turns[0]?.response).toBe(
      "fresher",
    );
  });

  test("syncActiveThreadSnapshot clears closed interaction requests monotonically", async () => {
    let fetchedSnapshot = makeSnapshot("t1", 3, [
      makeTurn("u1", "hi", "", "interrupted"),
    ]);
    installTestTransports({
      agent: {
        async subscribeThread(threadId, onMessage) {
          onMessage({
            type: "snapshot",
            snapshot: {
              ...makeSnapshot(threadId, 2, [
                makeTurn("u1", "hi", "", "running"),
              ]),
              requests: [
                {
                  id: "req-stale",
                  turnId: "u1",
                  kind: "approval",
                  title: "Bash",
                  detail: "{}",
                  options: [{ id: "allow", label: "Allow", description: null }],
                },
              ],
            },
          });
          return {
            subscriptionId: "sub-sync",
            async unsubscribe() {},
          };
        },
        async fetchThreadSnapshot() {
          return fetchedSnapshot;
        },
        async getThreadHistoryPage() {
          throw new Error("unused");
        },
        async getThreadHistoryAroundTurn() {
          throw new Error("unused");
        },
        async getTurnItemDetail() {
          throw new Error("unused");
        },
      },
    });

    const store = createThreadProjectionStore();
    await store.getState().activateThread("t1");
    expect(store.getState().projections.t1?.snapshot?.requests).toHaveLength(1);

    await store.getState().syncActiveThreadSnapshot();
    expect(store.getState().projections.t1?.snapshot?.seq).toBe(3);
    expect(store.getState().projections.t1?.snapshot?.requests).toHaveLength(0);

    // An older fetched snapshot must never roll back seq 3.
    fetchedSnapshot = makeSnapshot("t1", 1, [makeTurn("u1", "hi")]);
    await store.getState().syncActiveThreadSnapshot();
    expect(store.getState().projections.t1?.snapshot?.seq).toBe(3);
  });

  test("evictThread unsubscribes active thread and purges cached projection and item details", async () => {
    const fake = createFakeTransport();
    fake.snapshots.set("t1", makeSnapshot("t1", 2, [makeTurn("u1", "hi")]));
    fake.snapshots.set("t2", makeSnapshot("t2", 1, [makeTurn("u2", "keep")]));

    const store = createThreadProjectionStore();
    await store.getState().activateThread("t2");
    await store.getState().activateThread("t1");
    expect(store.getState().activeThreadId).toBe("t1");
    expect(store.getState().projections.t1).toBeDefined();

    await store.getState().evictThread("t1");
    expect(store.getState().activeThreadId).toBeNull();
    expect(store.getState().projections.t1).toBeUndefined();
    expect(store.getState().projections.t2).toBeDefined();
    expect(fake.unsubscribeCalls[fake.unsubscribeCalls.length - 1]).toBe("t1");
  });

  test("prepends older history pages without duplicates/reordering and preserves loaded prefix across 512-event lag snapshot recovery", async () => {
    const fake = createFakeTransport();
    const t1 = makeTurn("turn-1", "p1", "r1", "completed");
    const t2 = makeTurn("turn-2", "p2", "r2", "completed");
    const t3 = makeTurn("turn-3", "p3", "r3", "completed");
    const t4 = makeTurn("turn-4", "p4", "r4", "completed");
    const t5Live = makeTurn("turn-5", "p5", "streaming-done", "running");

    // Initial latest snapshot contains turns 3..4 with olderCursor pointing before turn-3.
    fake.snapshots.set(
      "t-paged",
      makeSnapshot("t-paged", 10, [t3, t4], "Long thread", null, {
        olderCursor: "v1:3:turn-3",
        hasMoreHistory: true,
        totalTurnCount: 4,
      }),
    );
    // Older page includes an intentional overlap on turn-3 to verify deduplication.
    fake.historyPages.set("t-paged:older:v1:3:turn-3", {
      threadId: "t-paged",
      seq: 12,
      turns: [t1, t2, t3],
      olderCursor: null,
      hasMoreHistory: false,
      newerCursor: "v1:3:turn-3",
      hasNewerHistory: true,
      totalTurnCount: 4,
      anchorTurnId: null,
    });

    const store = createThreadProjectionStore();
    await store.getState().activateThread("t-paged");
    expect(
      store.getState().projections["t-paged"]?.snapshot?.turns.map((t) => t.id),
    ).toEqual(["turn-3", "turn-4"]);

    const loaded = await store.getState().loadOlderHistory("t-paged");
    expect(loaded).toBe(true);
    const afterPrepend = store.getState().projections["t-paged"]?.snapshot;
    expect(afterPrepend?.turns.map((t) => t.id)).toEqual([
      "turn-1",
      "turn-2",
      "turn-3",
      "turn-4",
    ]);
    // Out-of-band page load never mutates stream seq.
    expect(afterPrepend?.seq).toBe(10);
    expect(afterPrepend?.hasMoreHistory).toBe(false);
    expect(afterPrepend?.olderCursor).toBeNull();

    // Simulate 512+ event lag: backend pushes a fresh latest-page snapshot (turns 4..5, seq 530).
    // Reconciliation must preserve turns 1..3 while adopting authoritative turns 4..5 and seq 530.
    fake.push("t-paged", {
      type: "snapshot",
      snapshot: makeSnapshot(
        "t-paged",
        530,
        [t4, t5Live],
        "Long thread",
        null,
        {
          olderCursor: "v1:4:turn-4",
          hasMoreHistory: true,
          totalTurnCount: 5,
        },
      ),
    });

    const reconciled = store.getState().projections["t-paged"]?.snapshot;
    expect(reconciled?.seq).toBe(530);
    expect(reconciled?.turns.map((t) => t.id)).toEqual([
      "turn-1",
      "turn-2",
      "turn-3",
      "turn-4",
      "turn-5",
    ]);
    expect(reconciled?.turns[4]?.response).toBe("streaming-done");
    expect(reconciled?.hasMoreHistory).toBe(false);
    expect(reconciled?.totalTurnCount).toBe(5);
  });

  test("loads anchored history window for cross-page jump, steps newer, and returns cleanly to latest live snapshot", async () => {
    const fake = createFakeTransport();
    const turns = Array.from({ length: 6 }, (_, i) =>
      makeTurn(`turn-${i + 1}`, `p${i + 1}`, `r${i + 1}`, "completed"),
    );

    fake.snapshots.set(
      "t-anchor",
      makeSnapshot("t-anchor", 20, turns.slice(4, 6), "Anchored", null, {
        olderCursor: "v1:5:turn-5",
        hasMoreHistory: true,
        totalTurnCount: 6,
      }),
    );
    fake.anchorPages.set("t-anchor:turn-2", {
      threadId: "t-anchor",
      seq: 20,
      turns: turns.slice(1, 3),
      olderCursor: "v1:2:turn-2",
      hasMoreHistory: true,
      newerCursor: "v1:3:turn-3",
      hasNewerHistory: true,
      totalTurnCount: 6,
      anchorTurnId: "turn-2",
    });
    fake.historyPages.set("t-anchor:newer:v1:3:turn-3", {
      threadId: "t-anchor",
      seq: 20,
      turns: turns.slice(3, 5),
      olderCursor: "v1:4:turn-4",
      hasMoreHistory: true,
      newerCursor: "v1:5:turn-5",
      hasNewerHistory: true,
      totalTurnCount: 6,
      anchorTurnId: null,
    });

    const store = createThreadProjectionStore();
    await store.getState().activateThread("t-anchor");

    const ok = await store
      .getState()
      .loadHistoryAroundTurn("t-anchor", "turn-2");
    expect(ok).toBe(true);
    let proj = store.getState().projections["t-anchor"];
    expect(proj?.snapshot?.turns.map((t) => t.id)).toEqual([
      "turn-2",
      "turn-3",
    ]);
    expect(proj?.hasNewerHistory).toBe(true);
    expect(proj?.anchoredTurnId).toBe("turn-2");

    // Live events for turns outside the detached anchored window advance seq without triggering gap recovery.
    fake.push("t-anchor", {
      type: "event",
      seq: 21,
      change: {
        type: "turnAdded",
        turn: makeTurn("turn-7", "live", "", "starting"),
      },
    });
    proj = store.getState().projections["t-anchor"];
    expect(proj?.snapshot?.seq).toBe(21);
    expect(proj?.snapshot?.totalTurnCount).toBe(7);
    expect(proj?.gapRecoveries).toBe(0);
    expect(proj?.snapshot?.turns.map((t) => t.id)).toEqual([
      "turn-2",
      "turn-3",
    ]);

    // Step forward (newer) from the anchor window.
    const stepped = await store.getState().loadNewerHistory("t-anchor");
    expect(stepped).toBe(true);
    proj = store.getState().projections["t-anchor"];
    expect(proj?.snapshot?.turns.map((t) => t.id)).toEqual([
      "turn-2",
      "turn-3",
      "turn-4",
      "turn-5",
    ]);
    expect(proj?.hasNewerHistory).toBe(true);

    // Jump back to latest resets anchor state cleanly and re-attaches live turnAdded & deltas.
    fake.snapshots.set(
      "t-anchor",
      makeSnapshot("t-anchor", 22, turns.slice(4, 6), "Anchored", null, {
        olderCursor: "v1:5:turn-5",
        hasMoreHistory: true,
        totalTurnCount: 7,
      }),
    );
    await store.getState().jumpToLatestHistory("t-anchor");
    proj = store.getState().projections["t-anchor"];
    expect(proj?.hasNewerHistory).toBe(false);
    expect(proj?.newerCursor).toBeNull();
    expect(proj?.anchoredTurnId).toBeNull();
    expect(proj?.snapshot?.turns.map((t) => t.id)).toEqual([
      "turn-5",
      "turn-6",
    ]);

    // After re-attaching the live tail, newly submitted turns and streaming deltas append visibly.
    fake.push("t-anchor", {
      type: "event",
      seq: 23,
      change: {
        type: "turnAdded",
        turn: makeTurn("turn-8", "follow up", "", "running"),
      },
    });
    fake.push("t-anchor", {
      type: "event",
      seq: 24,
      change: {
        type: "textDelta",
        turnId: "turn-8",
        itemId: "text-turn-8-0",
        text: "streamed reply",
      },
    });
    proj = store.getState().projections["t-anchor"];
    expect(proj?.snapshot?.turns.map((t) => t.id)).toEqual([
      "turn-5",
      "turn-6",
      "turn-8",
    ]);
    expect(proj?.snapshot?.turns[2]?.response).toBe("streamed reply");
  });

  test("bumps anchorNonce on repeat jumps to the same turn and clears anchoredTurnId cleanly", async () => {
    const fake = createFakeTransport();
    const turns = Array.from({ length: 4 }, (_, i) =>
      makeTurn(`turn-${i + 1}`, `p${i + 1}`, `r${i + 1}`, "completed"),
    );
    fake.snapshots.set("t-repeat", makeSnapshot("t-repeat", 5, turns));

    const store = createThreadProjectionStore();
    await store.getState().activateThread("t-repeat");
    expect(store.getState().projections["t-repeat"]?.anchorNonce).toBe(0);

    await store.getState().loadHistoryAroundTurn("t-repeat", "turn-2");
    expect(store.getState().projections["t-repeat"]?.anchoredTurnId).toBe(
      "turn-2",
    );
    expect(store.getState().projections["t-repeat"]?.anchorNonce).toBe(1);

    store.getState().clearAnchoredTurn("t-repeat");
    expect(store.getState().projections["t-repeat"]?.anchoredTurnId).toBeNull();
    expect(store.getState().projections["t-repeat"]?.anchorNonce).toBe(1);

    // Repeat jump to the same turn re-sets anchoredTurnId and increments anchorNonce.
    await store.getState().loadHistoryAroundTurn("t-repeat", "turn-2");
    expect(store.getState().projections["t-repeat"]?.anchoredTurnId).toBe(
      "turn-2",
    );
    expect(store.getState().projections["t-repeat"]?.anchorNonce).toBe(2);

    // Repeat jump while still anchored also increments anchorNonce so the timeline re-scrolls.
    await store.getState().loadHistoryAroundTurn("t-repeat", "turn-2");
    expect(store.getState().projections["t-repeat"]?.anchorNonce).toBe(3);
  });

  test("pure prepend/append/reconcile helpers preserve invariants without mutating inputs", () => {
    const t1 = makeTurn("t1", "a", "1", "completed");
    const t2 = makeTurn("t2", "b", "2", "completed");
    const t3 = makeTurn("t3", "c", "3", "completed");
    const base = makeSnapshot("th", 5, [t2], null, null, {
      olderCursor: "v1:2:t2",
      hasMoreHistory: true,
      totalTurnCount: 3,
    });
    const prepended = prependHistoryPage(base, {
      threadId: "th",
      seq: 5,
      turns: [t1],
      olderCursor: null,
      hasMoreHistory: false,
      newerCursor: "v1:1:t1",
      hasNewerHistory: true,
      totalTurnCount: 3,
      anchorTurnId: null,
    });
    expect(prepended.turns.map((t) => t.id)).toEqual(["t1", "t2"]);
    expect(base.turns.map((t) => t.id)).toEqual(["t2"]);

    const appended = appendHistoryPage(prepended, {
      threadId: "th",
      seq: 5,
      turns: [t2, t3],
      olderCursor: "v1:2:t2",
      hasMoreHistory: true,
      newerCursor: null,
      hasNewerHistory: false,
      totalTurnCount: 3,
      anchorTurnId: null,
    });
    expect(appended.snapshot.turns.map((t) => t.id)).toEqual([
      "t1",
      "t2",
      "t3",
    ]);
    expect(appended.hasNewerHistory).toBe(false);

    // Non-overlapping incoming snapshot replaces wholesale without leaving a hidden gap.
    const disjoint = makeSnapshot(
      "th",
      99,
      [makeTurn("t99", "z", "99", "completed")],
      null,
      null,
      {
        olderCursor: "v1:99:t99",
        hasMoreHistory: true,
        totalTurnCount: 100,
      },
    );
    const replaced = reconcileIncomingSnapshot(
      appended.snapshot,
      disjoint,
      false,
    );
    expect(replaced.turns.map((t) => t.id)).toEqual(["t99"]);
  });

  test("projects turnCheckpointUpdated events onto snapshot", () => {
    const base = makeSnapshot("t1", 1, [makeTurn("u1", "Edit app")]);

    const withCheckpoint = applyStreamMessage(base, {
      type: "event",
      seq: 2,
      change: {
        type: "turnCheckpointUpdated",
        turnId: "u1",
        checkpoint: {
          turnId: "u1",
          status: "ready",
          executionRoot: "/virtual/repo",
          files: [
            {
              path: "src/app.ts",
              oldPath: null,
              kind: "modified",
              additions: 4,
              deletions: 1,
              isBinary: false,
              beforeBlob: "1111111111111111111111111111111111111111",
              afterBlob: "2222222222222222222222222222222222222222",
            },
          ],
          fileCount: 1,
          additionCount: 4,
          deletionCount: 1,
          filesTruncated: false,
          headChanged: false,
          concurrentSiblingTurn: false,
          errorCode: null,
          errorMessage: null,
          restoredAt: null,
          updatedAt: 2_000,
        },
      },
    });
    expect(withCheckpoint.kind).toBe("applied");
    if (withCheckpoint.kind !== "applied") return;
    expect(withCheckpoint.snapshot.turns[0]?.checkpoint?.status).toBe("ready");
    expect(withCheckpoint.snapshot.turns[0]?.checkpoint?.fileCount).toBe(1);
  });
});

describe("ThreadProjectionStore recovery and history concurrency guards", () => {
  test("jumpToLatestHistory performs one follow-up fetch when first response lags current detached seq and still resets detached tail if both fetches lag", async () => {
    let fetchAttempt = 0;
    let fetchOverride: ((threadId: string) => Promise<ThreadSnapshot>) | null =
      null;
    installTestTransports({
      agent: {
        async subscribeThread(threadId, onMessage) {
          onMessage({
            type: "snapshot",
            snapshot: makeSnapshot(
              threadId,
              5,
              [makeTurn("u-live", "latest")],
              null,
              null,
              { olderCursor: "c0", hasMoreHistory: true, totalTurnCount: 10 },
            ),
          });
          return { subscriptionId: "sub-1", async unsubscribe() {} };
        },
        async fetchThreadSnapshot(threadId) {
          if (fetchOverride) return fetchOverride(threadId);
          fetchAttempt += 1;
          if (fetchAttempt === 1) {
            return makeSnapshot(threadId, 3, [makeTurn("u-stale", "stale")]);
          }
          return makeSnapshot(threadId, 8, [makeTurn("u-latest", "latest")]);
        },
        async getThreadHistoryPage() {
          throw new Error("unused");
        },
        async getThreadHistoryAroundTurn(params) {
          return {
            threadId: params.threadId,
            seq: 5,
            turns: [makeTurn("u-old", "old", "1", "completed")],
            olderCursor: null,
            hasMoreHistory: false,
            newerCursor: "c-next",
            hasNewerHistory: true,
            totalTurnCount: 10,
            anchorTurnId: "u-old",
          };
        },
        async getTurnItemDetail() {
          throw new Error("unused");
        },
      },
    });

    const store = createThreadProjectionStore();
    await store.getState().activateThread("t1");
    await store.getState().loadHistoryAroundTurn("t1", "u-old");
    expect(store.getState().projections.t1?.hasNewerHistory).toBe(true);
    expect(store.getState().projections.t1?.anchoredTurnId).toBe("u-old");

    await store.getState().jumpToLatestHistory("t1");
    expect(fetchAttempt).toBe(2);
    const entry = store.getState().projections.t1;
    expect(entry?.snapshot?.seq).toBe(8);
    expect(entry?.hasNewerHistory).toBe(false);
    expect(entry?.newerCursor).toBeNull();
    expect(entry?.anchoredTurnId).toBeNull();

    // Re-enter detached window and verify stale detached snapshot never beats fetched tail even if fetched lags.
    await store.getState().loadHistoryAroundTurn("t1", "u-old");
    expect(store.getState().projections.t1?.hasNewerHistory).toBe(true);
    fetchAttempt = 0;
    fetchOverride = async (threadId) => {
      fetchAttempt += 1;
      return makeSnapshot(threadId, 4, [makeTurn("u-reset", "reset")]);
    };
    await store.getState().jumpToLatestHistory("t1");
    fetchOverride = null;
    const resetEntry = store.getState().projections.t1;
    expect(fetchAttempt).toBe(2);
    expect(resetEntry?.snapshot?.seq).toBe(4);
    expect(resetEntry?.hasNewerHistory).toBe(false);
    expect(resetEntry?.anchoredTurnId).toBeNull();
  });

  test("recoverGap bounds persistently lagging snapshots at MAX_GAP_RECOVERY_ATTEMPTS (4) and marks error", async () => {
    let fetchCount = 0;
    const listeners = new Map<string, (message: StreamMessage) => void>();

    installTestTransports({
      agent: {
        async subscribeThread(threadId, onMessage) {
          listeners.set(threadId, onMessage);
          onMessage({
            type: "snapshot",
            snapshot: makeSnapshot(threadId, 1, [makeTurn("u1", "hi")]),
          });
          return {
            subscriptionId: "sub-1",
            async unsubscribe() {
              listeners.delete(threadId);
            },
          };
        },
        async fetchThreadSnapshot(threadId) {
          fetchCount += 1;
          return makeSnapshot(threadId, 2, [makeTurn("u1", "hi")]);
        },
        async getThreadHistoryPage() {
          throw new Error("unused");
        },
        async getThreadHistoryAroundTurn() {
          throw new Error("unused");
        },
        async getTurnItemDetail() {
          throw new Error("unused");
        },
      },
    });

    const store = createThreadProjectionStore();
    await store.getState().activateThread("t1");

    // Emit gap far ahead of the lagging snapshot endpoint (seq 2 < 20).
    listeners.get("t1")?.({
      type: "event",
      seq: 20,
      change: {
        type: "turnState",
        turnId: "u1",
        status: "completed",
        error: null,
        failure: null,
        completedAt: 2_000,
      },
    });

    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(fetchCount).toBe(4);
    expect(store.getState().projections.t1?.gapRecoveries).toBe(4);
    expect(store.getState().projections.t1?.status).toBe("error");
    expect(store.getState().projections.t1?.error).toBeTruthy();
  });

  test("loadHistoryAroundTurn discards stale responses superseded by jumpToLatestHistory or newer anchor jumps", async () => {
    let resolveSlowAnchor: ((page: ThreadHistoryPage) => void) | undefined;
    let anchorCallCount = 0;

    installTestTransports({
      agent: {
        async subscribeThread(threadId, onMessage) {
          onMessage({
            type: "snapshot",
            snapshot: makeSnapshot(
              threadId,
              1,
              [makeTurn("u-live", "live")],
              null,
              null,
              { olderCursor: "c0", hasMoreHistory: true, totalTurnCount: 10 },
            ),
          });
          return { subscriptionId: "sub-1", async unsubscribe() {} };
        },
        async fetchThreadSnapshot(threadId) {
          return makeSnapshot(threadId, 2, [makeTurn("u-newest", "newest")]);
        },
        async getThreadHistoryPage() {
          throw new Error("unused");
        },
        async getThreadHistoryAroundTurn(params) {
          anchorCallCount += 1;
          if (anchorCallCount === 1) {
            return new Promise<ThreadHistoryPage>((resolve) => {
              resolveSlowAnchor = resolve;
            });
          }
          return {
            threadId: params.threadId,
            seq: 2,
            turns: [makeTurn(params.turnId, "newer-anchor")],
            olderCursor: null,
            hasMoreHistory: false,
            newerCursor: "c-newer",
            hasNewerHistory: true,
            totalTurnCount: 10,
            anchorTurnId: params.turnId,
          };
        },
        async getTurnItemDetail() {
          throw new Error("unused");
        },
      },
    });

    const store = createThreadProjectionStore();
    await store.getState().activateThread("t1");

    const stalePromise = store
      .getState()
      .loadHistoryAroundTurn("t1", "u-stale-anchor");
    await store.getState().jumpToLatestHistory("t1");
    resolveSlowAnchor?.({
      threadId: "t1",
      seq: 1,
      turns: [makeTurn("u-stale-anchor", "old")],
      olderCursor: null,
      hasMoreHistory: false,
      newerCursor: "c-old",
      hasNewerHistory: true,
      totalTurnCount: 10,
      anchorTurnId: "u-stale-anchor",
    });

    expect(await stalePromise).toBe(false);
    expect(store.getState().projections.t1?.hasNewerHistory).toBe(false);
    expect(
      store.getState().projections.t1?.snapshot?.turns.map((t) => t.id),
    ).toEqual(["u-newest"]);

    // Second anchor race: fast second call wins over slow first anchor call.
    anchorCallCount = 0;
    const firstSlow = store.getState().loadHistoryAroundTurn("t1", "u-first");
    const secondFast = await store
      .getState()
      .loadHistoryAroundTurn("t1", "u-second");
    expect(secondFast).toBe(true);
    resolveSlowAnchor?.({
      threadId: "t1",
      seq: 2,
      turns: [makeTurn("u-first", "first")],
      olderCursor: null,
      hasMoreHistory: false,
      newerCursor: "c-first",
      hasNewerHistory: true,
      totalTurnCount: 10,
      anchorTurnId: "u-first",
    });
    expect(await firstSlow).toBe(false);
    expect(store.getState().projections.t1?.anchoredTurnId).toBe("u-second");
  });

  test("jumpToLatestHistory discards stale snapshots when superseded by anchor jump, fast-path anchor jump, or thread switch", async () => {
    const fetchResolvers: Array<(snap: ThreadSnapshot) => void> = [];
    let fetchCount = 0;

    installTestTransports({
      agent: {
        async subscribeThread(threadId, onMessage) {
          onMessage({
            type: "snapshot",
            snapshot:
              threadId === "t1"
                ? makeSnapshot(
                    threadId,
                    5,
                    [makeTurn("u-live", "live")],
                    null,
                    null,
                    {
                      olderCursor: "c0",
                      hasMoreHistory: true,
                      totalTurnCount: 10,
                    },
                  )
                : makeSnapshot(threadId, 2, [makeTurn("u-t2", "t2")]),
          });
          return { subscriptionId: `sub-${threadId}`, async unsubscribe() {} };
        },
        async fetchThreadSnapshot() {
          fetchCount += 1;
          return new Promise<ThreadSnapshot>((resolve) => {
            fetchResolvers.push(resolve);
          });
        },
        async getThreadHistoryPage() {
          throw new Error("unused");
        },
        async getThreadHistoryAroundTurn(params) {
          return {
            threadId: params.threadId,
            seq: 5,
            turns: [
              makeTurn(params.turnId, "anchored"),
              makeTurn("u-cached", "cached"),
            ],
            olderCursor: null,
            hasMoreHistory: false,
            newerCursor: "c-newer",
            hasNewerHistory: true,
            totalTurnCount: 10,
            anchorTurnId: params.turnId,
          };
        },
        async getTurnItemDetail() {
          throw new Error("unused");
        },
      },
    });

    // Case 1: slow jumpToLatestHistory is superseded by async loadHistoryAroundTurn.
    const store = createThreadProjectionStore();
    await store.getState().activateThread("t1");
    await store.getState().loadHistoryAroundTurn("t1", "u-initial");

    const slowLatest1 = store.getState().jumpToLatestHistory("t1");
    await store.getState().loadHistoryAroundTurn("t1", "u-anchor");
    const anchorNonceAfterAsync =
      store.getState().projections.t1?.anchorNonce ?? 0;

    fetchResolvers.shift()?.(
      makeSnapshot("t1", 9, [makeTurn("u-latest-1", "stale latest")]),
    );
    await slowLatest1;
    const afterRace1 = store.getState().projections.t1;
    expect(afterRace1?.anchoredTurnId).toBe("u-anchor");
    expect(afterRace1?.hasNewerHistory).toBe(true);
    expect(afterRace1?.anchorNonce).toBeGreaterThanOrEqual(1);
    expect(afterRace1?.anchorNonce).toBe(anchorNonceAfterAsync);
    expect(afterRace1?.snapshot?.turns.map((t) => t.id)).toEqual([
      "u-anchor",
      "u-cached",
    ]);

    // Case 2: slow jumpToLatestHistory with lagging first fetch is superseded by fast-path anchor hit;
    // second follow-up fetch must not be triggered.
    fetchCount = 0;
    const slowLatest2 = store.getState().jumpToLatestHistory("t1");
    const fastHit = await store
      .getState()
      .loadHistoryAroundTurn("t1", "u-cached");
    expect(fastHit).toBe(true);
    fetchResolvers.shift()?.(
      makeSnapshot("t1", 1, [makeTurn("u-stale-lag", "lagging")]),
    );
    await slowLatest2;
    expect(fetchCount).toBe(1);
    const afterRace2 = store.getState().projections.t1;
    expect(afterRace2?.anchoredTurnId).toBe("u-cached");
    expect(afterRace2?.hasNewerHistory).toBe(true);
    expect(afterRace2?.snapshot?.turns.map((t) => t.id)).toEqual([
      "u-anchor",
      "u-cached",
    ]);

    // Case 3: slow jumpToLatestHistory superseded by activateThread("t2") must not mutate t1.
    const slowLatest3 = store.getState().jumpToLatestHistory("t1");
    await store.getState().activateThread("t2");
    fetchResolvers.shift()?.(
      makeSnapshot("t1", 12, [makeTurn("u-latest-3", "after switch")]),
    );
    await slowLatest3;
    expect(store.getState().activeThreadId).toBe("t2");
    expect(store.getState().projections.t1?.anchoredTurnId).toBe("u-cached");
    expect(store.getState().projections.t1?.hasNewerHistory).toBe(true);
    expect(
      store.getState().projections.t1?.snapshot?.turns.map((t) => t.id),
    ).toEqual(["u-anchor", "u-cached"]);
  });

  test("jumpToLatestHistory supersedes earlier jumps, clears loadingOlder on failure, and consumes mid-anchor deltas cleanly", async () => {
    const manual = createManualFrameScheduler();
    const fetchResolvers: Array<{
      resolve: (snap: ThreadSnapshot) => void;
      reject: (error: Error) => void;
    }> = [];
    const anchorResolvers: Array<(page: ThreadHistoryPage) => void> = [];
    const listeners = new Map<string, (message: StreamMessage) => void>();

    installTestTransports({
      agent: {
        async subscribeThread(threadId, onMessage) {
          listeners.set(threadId, onMessage);
          onMessage({
            type: "snapshot",
            snapshot: makeSnapshot(
              threadId,
              5,
              [makeTurn("u-live", "live", "A", "running")],
              null,
              null,
              { olderCursor: "c0", hasMoreHistory: true, totalTurnCount: 10 },
            ),
          });
          return { subscriptionId: "sub-race", async unsubscribe() {} };
        },
        async fetchThreadSnapshot() {
          return new Promise<ThreadSnapshot>((resolve, reject) => {
            fetchResolvers.push({ resolve, reject });
          });
        },
        async getThreadHistoryPage() {
          throw new Error("unused");
        },
        async getThreadHistoryAroundTurn() {
          return new Promise<ThreadHistoryPage>((resolve) => {
            anchorResolvers.push(resolve);
          });
        },
        async getTurnItemDetail() {
          throw new Error("unused");
        },
      },
    });

    const store = createThreadProjectionStore(undefined, undefined, {
      frameScheduler: manual.scheduler,
    });
    await store.getState().activateThread("t1");

    // (a) Superseded jumpToLatestHistory #1 is discarded when #2 commits first.
    const jump1 = store.getState().jumpToLatestHistory("t1");
    const jump2 = store.getState().jumpToLatestHistory("t1");
    fetchResolvers[1]?.resolve(
      makeSnapshot("t1", 10, [makeTurn("u-second", "newer jump")]),
    );
    await jump2;
    fetchResolvers[0]?.resolve(
      makeSnapshot("t1", 8, [makeTurn("u-first", "stale jump")]),
    );
    await jump1;
    expect(
      store.getState().projections.t1?.snapshot?.turns.map((t) => t.id),
    ).toEqual(["u-second"]);

    // (b) Superseded loadHistoryAroundTurn + failing jumpToLatestHistory resets loadingOlder cleanly.
    const staleAnchor = store
      .getState()
      .loadHistoryAroundTurn("t1", "u-missing-1");
    expect(store.getState().projections.t1?.loadingOlder).toBe(true);
    const failedLatest = store.getState().jumpToLatestHistory("t1");
    fetchResolvers[2]?.reject(new Error("Network lost"));
    await failedLatest;
    expect(store.getState().projections.t1?.loadingOlder).toBe(false);
    expect(store.getState().projections.t1?.historyError).toContain(
      "Network lost",
    );
    anchorResolvers.shift()?.({
      threadId: "t1",
      seq: 10,
      turns: [makeTurn("u-missing-1", "stale")],
      olderCursor: null,
      hasMoreHistory: false,
      newerCursor: null,
      hasNewerHistory: false,
      totalTurnCount: 10,
      anchorTurnId: "u-missing-1",
    });
    expect(await staleAnchor).toBe(false);

    // (c) Buffered deltas arriving during getThreadHistoryAroundTurn are flushed before applying the page.
    // Open frame window with leading delta seq 11, then buffer delta seq 12 while anchor fetch is in flight.
    listeners.get("t1")?.({
      type: "event",
      seq: 11,
      change: {
        type: "textDelta",
        turnId: "u-second",
        itemId: "t",
        text: "A",
      },
    });
    const anchorInFlight = store
      .getState()
      .loadHistoryAroundTurn("t1", "u-live-mid");
    listeners.get("t1")?.({
      type: "event",
      seq: 12,
      change: {
        type: "textDelta",
        turnId: "u-second",
        itemId: "t",
        text: "B",
      },
    });
    anchorResolvers.shift()?.({
      threadId: "t1",
      seq: 12,
      turns: [
        makeTurn("u-live-mid", "mid", "done", "completed"),
        makeTurn("u-second", "newer jump", "AB", "running"),
      ],
      olderCursor: null,
      hasMoreHistory: false,
      newerCursor: null,
      hasNewerHistory: false,
      totalTurnCount: 10,
      anchorTurnId: "u-live-mid",
    });
    expect(await anchorInFlight).toBe(true);
    manual.flushNextFrame();
    expect(store.getState().projections.t1?.snapshot?.seq).toBe(12);
    expect(store.getState().projections.t1?.snapshot?.turns[1]?.response).toBe(
      "AB",
    );
  });
});

// Creates a controllable synchronous frame scheduler to test animation-frame batching windows and cancellations.
function createManualFrameScheduler(): {
  scheduler: StreamFrameScheduler;
  pendingCount: () => number;
  getCancelCount: () => number;
  flushNextFrame: () => void;
} {
  let nextId = 1;
  const active = new Map<number, () => void>();
  let cancelCount = 0;

  return {
    scheduler: {
      schedule(callback) {
        const id = nextId++;
        active.set(id, callback);
        return () => {
          if (active.delete(id)) {
            cancelCount += 1;
          }
        };
      },
    },
    pendingCount: () => active.size,
    getCancelCount: () => cancelCount,
    flushNextFrame() {
      const first = active.entries().next();
      if (first.done) return;
      const [id, callback] = first.value;
      active.delete(id);
      callback();
    },
  };
}

describe("Streaming delta batching and frame coalescing", () => {
  test("applyStreamDeltaBatch matches sequential applyStreamMessage bit-for-bit across replace combinations, stale seqs, and mid-batch gaps", () => {
    const makeSpan = (text: string, fg?: string) => ({
      text,
      ...(fg ? { fg } : {}),
      bold: false,
      dim: false,
      italic: false,
      underline: false,
      strikethrough: false,
    });
    const initial = makeSnapshot("t-batch", 1, [
      makeTurn("u1", "Build", "", "running", null, [
        {
          kind: "reasoning",
          id: "reason-1",
          text: "",
          truncated: false,
          hasMoreDetail: false,
          createdAt: 1_005,
          completedAt: null,
        },
        {
          kind: "tool_call",
          id: "tool-1",
          callId: "c1",
          toolKind: "command",
          toolName: "Bash",
          title: "cargo test",
          status: "running",
          command: "cargo test",
          input: null,
          inputTruncated: false,
          output: "old-",
          outputSpans: [makeSpan("old-", "dim")],
          outputTruncated: false,
          result: null,
          resultTruncated: false,
          exitCode: null,
          error: null,
          hasMoreDetail: false,
          startedAt: 1_010,
          completedAt: null,
        },
      ]),
    ]);

    const burst: Array<Extract<StreamMessage, { type: "event" }>> = [
      {
        type: "event",
        seq: 1,
        change: {
          type: "textDelta",
          turnId: "u1",
          itemId: "text-1",
          text: "stale",
        },
      },
      {
        type: "event",
        seq: 2,
        change: {
          type: "textDelta",
          turnId: "u1",
          itemId: "text-1",
          text: "Hello ",
        },
      },
      {
        type: "event",
        seq: 3,
        change: {
          type: "textDelta",
          turnId: "u1",
          itemId: "text-1",
          text: "world",
        },
      },
      {
        type: "event",
        seq: 4,
        change: {
          type: "turnItemDelta",
          turnId: "u1",
          itemId: "reason-1",
          field: "reasoning_text",
          text: "step 1; ",
          replace: false,
          truncated: false,
        },
      },
      {
        type: "event",
        seq: 5,
        change: {
          type: "turnItemDelta",
          turnId: "u1",
          itemId: "reason-1",
          field: "reasoning_text",
          text: "step 2",
          replace: false,
          truncated: true,
        },
      },
      {
        type: "event",
        seq: 6,
        change: {
          type: "turnItemDelta",
          turnId: "u1",
          itemId: "tool-1",
          field: "tool_output",
          text: "a",
          spans: [makeSpan("a", "green")],
          replace: false,
          truncated: false,
        },
      },
      {
        type: "event",
        seq: 7,
        change: {
          type: "turnItemDelta",
          turnId: "u1",
          itemId: "tool-1",
          field: "tool_output",
          text: "b",
          replace: false,
          truncated: false,
        },
      },
      {
        type: "event",
        seq: 8,
        change: {
          type: "turnItemDelta",
          turnId: "u1",
          itemId: "tool-1",
          field: "tool_output",
          text: "RESET:",
          spans: [makeSpan("RESET:", "red")],
          replace: true,
          truncated: true,
        },
      },
      {
        type: "event",
        seq: 9,
        change: {
          type: "turnItemDelta",
          turnId: "u1",
          itemId: "tool-1",
          field: "tool_output",
          text: "tail",
          spans: [makeSpan("tail", "blue")],
          replace: false,
          truncated: false,
        },
      },
    ];

    let sequential = initial;
    for (const msg of burst) {
      const res = applyStreamMessage(sequential, msg, 9_999);
      if (res.kind === "applied" || res.kind === "ignored-stale") {
        sequential = res.snapshot;
      }
    }

    const batched = applyStreamDeltaBatch(initial, burst, 9_999);
    expect(batched.kind).toBe("applied");
    if (batched.kind === "applied") {
      expect(batched.snapshot).toEqual(sequential);
    }

    // Stale-only batch leaves snapshot untouched.
    const staleOnly = applyStreamDeltaBatch(
      sequential,
      burst.slice(0, 2),
      9_999,
    );
    expect(staleOnly).toEqual({ kind: "ignored-stale", snapshot: sequential });

    // Mid-batch gap preserves contiguous applied prefix cleanly.
    const gapped = applyStreamDeltaBatch(
      initial,
      [
        ...burst.slice(1, 3),
        {
          type: "event",
          seq: 10,
          change: {
            type: "textDelta",
            turnId: "u1",
            itemId: "text-1",
            text: "gap",
          },
        },
      ],
      9_999,
    );
    expect(gapped.kind).toBe("gap-detected");
    if (gapped.kind === "gap-detected") {
      expect(gapped.expectedSeq).toBe(4);
      expect(gapped.receivedSeq).toBe(10);
      expect(gapped.appliedSnapshot?.seq).toBe(3);
      expect(gapped.appliedSnapshot?.turns[0]?.response).toBe("Hello world");
    }
  });

  test("coalesces high-throughput deltas via leading+trailing animation frame without losing chunks", async () => {
    const manual = createManualFrameScheduler();
    const fake = createFakeTransport();
    fake.snapshots.set(
      "t-fast",
      makeSnapshot("t-fast", 1, [
        makeTurn("u1", "Stream a huge response", "", "running", null, [
          {
            kind: "tool_call",
            id: "tool-1",
            callId: "c1",
            toolKind: "command",
            toolName: "Bash",
            title: "long log",
            status: "running",
            command: "long log",
            input: null,
            inputTruncated: false,
            output: null,
            outputSpans: [],
            outputTruncated: false,
            result: null,
            resultTruncated: false,
            exitCode: null,
            error: null,
            hasMoreDetail: false,
            startedAt: 1_000,
            completedAt: null,
          },
        ]),
      ]),
    );

    const store = createThreadProjectionStore(undefined, undefined, {
      frameScheduler: manual.scheduler,
    });
    await store.getState().activateThread("t-fast");

    let notifyCount = 0;
    const unsub = store.subscribe(() => {
      notifyCount += 1;
    });

    // Push 100 deltas synchronously in a tight loop (50 textDelta + 50 tool_output).
    for (let i = 0; i < 100; i += 1) {
      const seq = i + 2;
      fake.push("t-fast", {
        type: "event",
        seq,
        change:
          i % 2 === 0
            ? {
                type: "textDelta",
                turnId: "u1",
                itemId: "text-1",
                text: `t${i}-`,
              }
            : {
                type: "turnItemDelta",
                turnId: "u1",
                itemId: "tool-1",
                field: "tool_output",
                text: `o${i}\n`,
                replace: false,
                truncated: false,
              },
      });
    }

    // Leading-edge paints immediately (1 commit); remaining 99 deltas wait for the scheduled frame.
    expect(notifyCount).toBe(1);
    expect(manual.pendingCount()).toBe(1);
    expect(store.getState().projections["t-fast"]?.snapshot?.seq).toBe(2);

    // Flushing the frame commits all 99 buffered deltas in a single Zustand write and arms cooldown.
    manual.flushNextFrame();
    expect(notifyCount).toBe(2);
    expect(manual.pendingCount()).toBe(1);
    const snapAfterBurst1 = store.getState().projections["t-fast"]?.snapshot;
    expect(snapAfterBurst1?.seq).toBe(101);
    const expectedText1 = Array.from({ length: 100 }, (_, i) =>
      i % 2 === 0 ? `t${i}-` : "",
    ).join("");
    const expectedOut1 = Array.from({ length: 100 }, (_, i) =>
      i % 2 === 1 ? `o${i}\n` : "",
    ).join("");
    expect(snapAfterBurst1?.turns[0]?.response).toBe(expectedText1);
    const tool1After = snapAfterBurst1?.turns[0]?.items[0];
    expect(tool1After?.kind).toBe("tool_call");
    if (tool1After?.kind === "tool_call") {
      expect(tool1After.output).toBe(expectedOut1);
    }

    // Subsequent burst during cooldown stays coalesced until the cooldown frame fires.
    for (let i = 100; i < 120; i += 1) {
      fake.push("t-fast", {
        type: "event",
        seq: i + 2,
        change: {
          type: "textDelta",
          turnId: "u1",
          itemId: "text-1",
          text: `t${i}-`,
        },
      });
    }
    expect(notifyCount).toBe(2);
    manual.flushNextFrame();
    expect(notifyCount).toBe(3);
    expect(store.getState().projections["t-fast"]?.snapshot?.seq).toBe(121);

    // Quiet trailing frame closes the window completely with zero extra store commits.
    manual.flushNextFrame();
    expect(notifyCount).toBe(3);
    expect(manual.pendingCount()).toBe(0);
    unsub();
  });

  test("flushes buffered deltas synchronously before interactionOpened and terminal turnState and cancels open frames", async () => {
    const manual = createManualFrameScheduler();
    const fake = createFakeTransport();
    fake.snapshots.set(
      "t-flush",
      makeSnapshot("t-flush", 1, [makeTurn("u1", "Run tool", "", "running")]),
    );

    const store = createThreadProjectionStore(undefined, undefined, {
      frameScheduler: manual.scheduler,
    });
    await store.getState().activateThread("t-flush");

    let notifyCount = 0;
    let metadataEvents = 0;
    store.subscribe(() => {
      notifyCount += 1;
    });
    store.getState().subscribeMetadataChanges(() => {
      metadataEvents += 1;
    });

    // Leading delta + 20 buffered deltas inside open frame window.
    for (let i = 0; i < 21; i += 1) {
      fake.push("t-flush", {
        type: "event",
        seq: i + 2,
        change: {
          type: "textDelta",
          turnId: "u1",
          itemId: "text-1",
          text: `p${i}|`,
        },
      });
    }
    expect(notifyCount).toBe(1);
    expect(manual.pendingCount()).toBe(1);

    // Interaction prompt must flush all 20 buffered deltas atomically right now.
    fake.push("t-flush", {
      type: "event",
      seq: 23,
      change: {
        type: "interactionOpened",
        request: {
          id: "req-1",
          turnId: "u1",
          kind: "approval",
          title: "Allow write?",
          detail: "{}",
          options: [{ id: "allow", label: "Allow", description: null }],
        },
      },
    });
    expect(notifyCount).toBe(2);
    expect(store.getState().projections["t-flush"]?.snapshot?.seq).toBe(23);
    expect(
      store
        .getState()
        .projections["t-flush"]?.snapshot?.requests.map((r) => r.id),
    ).toEqual(["req-1"]);
    expect(
      store.getState().projections["t-flush"]?.snapshot?.turns[0]?.response,
    ).toBe(Array.from({ length: 21 }, (_, i) => `p${i}|`).join(""));

    // Buffer 10 more deltas during open cooldown frame, then finish turn synchronously.
    for (let i = 21; i < 31; i += 1) {
      fake.push("t-flush", {
        type: "event",
        seq: i + 3,
        change: {
          type: "textDelta",
          turnId: "u1",
          itemId: "text-1",
          text: `p${i}|`,
        },
      });
    }
    expect(notifyCount).toBe(2);
    const cancelsBeforeTerminal = manual.getCancelCount();
    fake.push("t-flush", {
      type: "event",
      seq: 34,
      change: {
        type: "turnState",
        turnId: "u1",
        status: "completed",
        error: null,
        failure: null,
        completedAt: 5_000,
      },
    });
    expect(notifyCount).toBe(3);
    expect(metadataEvents).toBe(1);
    expect(manual.getCancelCount()).toBeGreaterThan(cancelsBeforeTerminal);
    expect(manual.pendingCount()).toBe(0);
    const finalSnap = store.getState().projections["t-flush"]?.snapshot;
    expect(finalSnap?.seq).toBe(34);
    expect(finalSnap?.turns[0]?.status).toBe("completed");
    expect(finalSnap?.turns[0]?.response).toBe(
      Array.from({ length: 31 }, (_, i) => `p${i}|`).join(""),
    );
  });

  test("cancels pending buffered frames cleanly on snapshot replacement, thread switch, and eviction", async () => {
    const manual = createManualFrameScheduler();
    const fake = createFakeTransport();
    fake.snapshots.set(
      "t-1",
      makeSnapshot("t-1", 1, [makeTurn("u1", "hi", "", "running")]),
    );
    fake.snapshots.set(
      "t-2",
      makeSnapshot("t-2", 1, [makeTurn("u2", "other", "done", "completed")]),
    );

    const store = createThreadProjectionStore(undefined, undefined, {
      frameScheduler: manual.scheduler,
    });
    await store.getState().activateThread("t-1");

    fake.push("t-1", {
      type: "event",
      seq: 2,
      change: { type: "textDelta", turnId: "u1", itemId: "t", text: "first-" },
    });
    fake.push("t-1", {
      type: "event",
      seq: 3,
      change: {
        type: "textDelta",
        turnId: "u1",
        itemId: "t",
        text: "buffered-stale",
      },
    });
    expect(manual.pendingCount()).toBe(1);

    // Incoming snapshot clears pending buffered deltas and cancels frame.
    const cancelsBeforeSnap = manual.getCancelCount();
    fake.push("t-1", {
      type: "snapshot",
      snapshot: makeSnapshot("t-1", 10, [
        makeTurn("u1", "hi", "authoritative", "completed"),
      ]),
    });
    expect(manual.getCancelCount()).toBeGreaterThan(cancelsBeforeSnap);
    expect(manual.pendingCount()).toBe(0);
    expect(
      store.getState().projections["t-1"]?.snapshot?.turns[0]?.response,
    ).toBe("authoritative");

    // Switching threads cancels pending buffered deltas for previous thread.
    fake.push("t-1", {
      type: "event",
      seq: 11,
      change: { type: "textDelta", turnId: "u1", itemId: "t", text: "lead-" },
    });
    fake.push("t-1", {
      type: "event",
      seq: 12,
      change: { type: "textDelta", turnId: "u1", itemId: "t", text: "drop-me" },
    });
    expect(manual.pendingCount()).toBe(1);
    const cancelsBeforeSwitch = manual.getCancelCount();
    await store.getState().activateThread("t-2");
    expect(manual.getCancelCount()).toBeGreaterThan(cancelsBeforeSwitch);
    expect(manual.pendingCount()).toBe(0);
    expect(
      store.getState().projections["t-1"]?.snapshot?.turns[0]?.response,
    ).toBe("authoritativelead-");

    // Evicting active thread cancels pending buffered deltas for t-2 as well.
    fake.push("t-2", {
      type: "event",
      seq: 2,
      change: { type: "textDelta", turnId: "u2", itemId: "t2", text: "lead2-" },
    });
    fake.push("t-2", {
      type: "event",
      seq: 3,
      change: { type: "textDelta", turnId: "u2", itemId: "t2", text: "drop2" },
    });
    expect(manual.pendingCount()).toBe(1);
    const cancelsBeforeEvict = manual.getCancelCount();
    await store.getState().evictThread("t-2");
    expect(manual.getCancelCount()).toBeGreaterThan(cancelsBeforeEvict);
    expect(manual.pendingCount()).toBe(0);
    expect(store.getState().projections["t-2"]).toBeUndefined();
  });

  test("enforces MAX_PENDING_DELTA_BATCH_SIZE upper bound by flushing overflow synchronously", async () => {
    const manual = createManualFrameScheduler();
    const fake = createFakeTransport();
    fake.snapshots.set(
      "t-cap",
      makeSnapshot("t-cap", 1, [makeTurn("u1", "Stream flood", "", "running")]),
    );

    const store = createThreadProjectionStore(undefined, undefined, {
      frameScheduler: manual.scheduler,
    });
    await store.getState().activateThread("t-cap");

    let notifyCount = 0;
    store.subscribe(() => {
      notifyCount += 1;
    });

    // Leading delta commits immediately (seq 2).
    fake.push("t-cap", {
      type: "event",
      seq: 2,
      change: { type: "textDelta", turnId: "u1", itemId: "t", text: "0|" },
    });
    expect(notifyCount).toBe(1);

    // At-limit: MAX_PENDING_DELTA_BATCH_SIZE - 1 buffered deltas remain queued inside the frame window.
    for (let i = 1; i < MAX_PENDING_DELTA_BATCH_SIZE; i += 1) {
      fake.push("t-cap", {
        type: "event",
        seq: i + 2,
        change: { type: "textDelta", turnId: "u1", itemId: "t", text: `${i}|` },
      });
    }
    expect(notifyCount).toBe(1);
    expect(store.getState().projections["t-cap"]?.snapshot?.seq).toBe(2);

    // Over-limit: reaching MAX_PENDING_DELTA_BATCH_SIZE flushes synchronously without dropping chunks.
    fake.push("t-cap", {
      type: "event",
      seq: MAX_PENDING_DELTA_BATCH_SIZE + 2,
      change: {
        type: "textDelta",
        turnId: "u1",
        itemId: "t",
        text: `${MAX_PENDING_DELTA_BATCH_SIZE}|`,
      },
    });
    expect(notifyCount).toBe(2);
    expect(store.getState().projections["t-cap"]?.snapshot?.seq).toBe(
      MAX_PENDING_DELTA_BATCH_SIZE + 2,
    );
    expect(
      store.getState().projections["t-cap"]?.snapshot?.turns[0]?.response,
    ).toBe(
      Array.from(
        { length: MAX_PENDING_DELTA_BATCH_SIZE + 1 },
        (_, idx) => `${idx}|`,
      ).join(""),
    );

    // Trailing frame closes cleanly when no extra deltas arrived.
    manual.flushNextFrame();
    expect(notifyCount).toBe(2);
    expect(manual.pendingCount()).toBe(0);
  });

  test("applies, deduplicates, and bounds providerNotice events at MAX_CONNECTION_NOTICES", () => {
    let snapshot = makeSnapshot("t-notices", 1, []);
    const duplicateNotice = {
      kind: "permission_downgraded" as const,
      requestedMode: "full_access" as const,
      effectiveMode: "auto_edit" as const,
    };

    const first = applyStreamMessage(snapshot, {
      type: "event",
      seq: 2,
      change: { type: "providerNotice", turnId: null, notice: duplicateNotice },
    });
    expect(first.kind).toBe("applied");
    if (first.kind !== "applied") return;
    snapshot = first.snapshot;
    expect(snapshot.notices).toEqual([duplicateNotice]);

    // Duplicate notice advances seq without duplicating entries.
    const dup = applyStreamMessage(snapshot, {
      type: "event",
      seq: 3,
      change: { type: "providerNotice", turnId: null, notice: duplicateNotice },
    });
    expect(dup.kind).toBe("applied");
    if (dup.kind !== "applied") return;
    snapshot = dup.snapshot;
    expect(snapshot.seq).toBe(3);
    expect(snapshot.notices).toHaveLength(1);

    // Fill up to exact MAX_CONNECTION_NOTICES bound.
    for (let i = 1; i < MAX_CONNECTION_NOTICES; i += 1) {
      const next = applyStreamMessage(snapshot, {
        type: "event",
        seq: snapshot.seq + 1,
        change: {
          type: "providerNotice",
          turnId: null,
          notice: {
            kind: "model_catalog_refresh_failed",
            detail: `err-${i}`,
          },
        },
      });
      expect(next.kind).toBe("applied");
      if (next.kind !== "applied") return;
      snapshot = next.snapshot;
    }
    expect(snapshot.notices).toHaveLength(MAX_CONNECTION_NOTICES);
    expect(snapshot.notices[0]).toEqual(duplicateNotice);

    // Overflow evicts the oldest notice and keeps MAX_CONNECTION_NOTICES items.
    const newest = {
      kind: "external_mcp_env_collision" as const,
      serverName: "srv-overflow",
      envName: "TOKEN",
      protectedVar: false,
    };
    const overflow = applyStreamMessage(snapshot, {
      type: "event",
      seq: snapshot.seq + 1,
      change: { type: "providerNotice", turnId: null, notice: newest },
    });
    expect(overflow.kind).toBe("applied");
    if (overflow.kind !== "applied") return;
    expect(overflow.snapshot.notices).toHaveLength(MAX_CONNECTION_NOTICES);
    expect(overflow.snapshot.notices[0]).toEqual({
      kind: "model_catalog_refresh_failed",
      detail: "err-1",
    });
    expect(
      overflow.snapshot.notices[overflow.snapshot.notices.length - 1],
    ).toEqual(newest);

    // Authoritative snapshot replacement clears stale runtime notices on reset/reconnect.
    const cleared = applyStreamMessage(overflow.snapshot, {
      type: "snapshot",
      snapshot: makeSnapshot("t-notices", overflow.snapshot.seq + 1, []),
    });
    expect(cleared.kind).toBe("replaced");
    if (cleared.kind === "replaced") {
      expect(cleared.snapshot.notices).toEqual([]);
    }

    // New OpenCode MCP registration & remote isolation notice keys deduplicate deterministically.
    expect(
      providerNoticeKey({
        kind: "external_mcp_registration_failed",
        serverName: "github",
        detail: "timeout",
      }),
    ).toBe("external_mcp_registration_failed:github:timeout");
    expect(
      providerNoticeKey({
        kind: "remote_mcp_isolation_notice",
        serverUrl: "https://opencode.example.com",
        unsyncedServers: ["github", "linear"],
      }),
    ).toBe(
      "remote_mcp_isolation_notice:https://opencode.example.com:github,linear",
    );
    expect(
      providerNoticeKey({
        kind: "external_mcp_transport_unsupported",
        serverName: "linear",
        transport: "http",
      }),
    ).toBe("external_mcp_transport_unsupported:linear:http");
  });

  test("retains concurrent parent and side-chat stream leases independently without cross-clearing deltas", async () => {
    const manual = createManualFrameScheduler();
    const fake = createFakeTransport();
    fake.snapshots.set(
      "parent-1",
      makeSnapshot("parent-1", 1, [makeTurn("pu1", "Parent", "", "running")]),
    );
    fake.snapshots.set(
      "side-1",
      makeSnapshot("side-1", 1, [makeTurn("su1", "Side", "", "running")]),
    );

    const store = createThreadProjectionStore(undefined, undefined, {
      frameScheduler: manual.scheduler,
    });
    await store.getState().activateThread("parent-1");
    const releaseSide = store.getState().retainThreadLease("side-1");
    await Promise.resolve();
    await Promise.resolve();

    expect(store.getState().activeThreadId).toBe("parent-1");
    expect(store.getState().hasActiveStream("parent-1")).toBe(true);
    expect(store.getState().hasActiveStream("side-1")).toBe(true);

    // Push leading + buffered delta on parent, then stream on side-chat concurrently.
    fake.push("parent-1", {
      type: "event",
      seq: 2,
      change: { type: "textDelta", turnId: "pu1", itemId: "pt", text: "P1-" },
    });
    fake.push("parent-1", {
      type: "event",
      seq: 3,
      change: { type: "textDelta", turnId: "pu1", itemId: "pt", text: "P2" },
    });
    fake.push("side-1", {
      type: "event",
      seq: 2,
      change: { type: "textDelta", turnId: "su1", itemId: "st", text: "S1" },
    });

    // Releasing side-chat lease unsubscribes only side-1 while parent keeps receiving buffered deltas.
    releaseSide();
    expect(store.getState().hasActiveStream("side-1")).toBe(false);
    expect(store.getState().hasActiveStream("parent-1")).toBe(true);
    expect(
      store.getState().projections["side-1"]?.snapshot?.turns[0]?.response,
    ).toBe("S1");

    manual.flushNextFrame();
    expect(
      store.getState().projections["parent-1"]?.snapshot?.turns[0]?.response,
    ).toBe("P1-P2");

    fake.push("parent-1", {
      type: "event",
      seq: 4,
      change: { type: "textDelta", turnId: "pu1", itemId: "pt", text: "-P3" },
    });
    manual.flushNextFrame();
    expect(
      store.getState().projections["parent-1"]?.snapshot?.turns[0]?.response,
    ).toBe("P1-P2-P3");

    // Retaining up to MAX_CONCURRENT_PROJECTION_STREAMS (1 primary + 15 extra) keeps all slots active.
    const extraDisposers: Array<() => void> = [];
    for (let i = 0; i < MAX_CONCURRENT_PROJECTION_STREAMS - 1; i += 1) {
      extraDisposers.push(store.getState().retainThreadLease(`lease-cap-${i}`));
    }
    await Promise.resolve();
    expect(store.getState().hasActiveStream("parent-1")).toBe(true);
    expect(store.getState().hasActiveStream("lease-cap-0")).toBe(true);

    // Acquiring the 17th concurrent stream evicts the oldest non-primary slot while protecting the primary stage.
    extraDisposers.push(
      store
        .getState()
        .retainThreadLease(
          `lease-cap-${MAX_CONCURRENT_PROJECTION_STREAMS - 1}`,
        ),
    );
    await Promise.resolve();
    expect(store.getState().hasActiveStream("parent-1")).toBe(true);
    expect(store.getState().hasActiveStream("lease-cap-0")).toBe(false);
    expect(
      store
        .getState()
        .hasActiveStream(`lease-cap-${MAX_CONCURRENT_PROJECTION_STREAMS - 1}`),
    ).toBe(true);
    for (const dispose of extraDisposers) {
      dispose();
    }
  });

  test("preserves retired slot generations across close and re-lease so stale snapshots cannot overwrite fresh state", async () => {
    let fetchCount = 0;
    let resolveStaleFetch: ((snap: ThreadSnapshot) => void) | undefined;
    installTestTransports({
      agent: {
        subscribeThread: async (threadId, onMessage) => {
          onMessage({
            type: "snapshot",
            snapshot: makeSnapshot(threadId, fetchCount === 0 ? 1 : 10, [
              makeTurn(
                fetchCount === 0 ? "u-old" : "u-fresh",
                "q",
                fetchCount === 0 ? "old" : "fresh",
                "completed",
              ),
            ]),
          });
          return {
            subscriptionId: `sub-${threadId}`,
            unsubscribe: async () => {},
          };
        },
        fetchThreadSnapshot: async (threadId) => {
          fetchCount += 1;
          if (fetchCount === 1) {
            return new Promise<ThreadSnapshot>((resolve) => {
              resolveStaleFetch = resolve;
            });
          }
          return makeSnapshot(threadId, 10, [
            makeTurn("u-fresh", "q", "fresh", "completed"),
          ]);
        },
        getThreadHistoryPage: async () => {
          throw new Error("unused");
        },
        getThreadHistoryAroundTurn: async () => {
          throw new Error("unused");
        },
        getTurnItemDetail: async () => {
          throw new Error("unused");
        },
      },
    });

    const store = createThreadProjectionStore();
    const releaseFirst = store.getState().retainThreadLease("aba-1");
    await Promise.resolve();
    const staleSync = store.getState().syncThreadSnapshot("aba-1");
    releaseFirst();

    const releaseSecond = store.getState().retainThreadLease("aba-1");
    await Promise.resolve();
    expect(store.getState().projections["aba-1"]?.snapshot?.seq).toBe(10);

    resolveStaleFetch?.(
      makeSnapshot("aba-1", 2, [makeTurn("u-stale", "q", "stale", "running")]),
    );
    await staleSync;
    expect(store.getState().projections["aba-1"]?.snapshot?.seq).toBe(10);
    expect(
      store.getState().projections["aba-1"]?.snapshot?.turns[0]?.response,
    ).toBe("fresh");
    releaseSecond();
  });

  test("bounds retired generation cache and anchor sequence cache without allowing post-reset ABA commits", async () => {
    const {
      createProjectionSession,
      ensureStreamSlot,
      detachAndCloseSlot,
      MAX_RETIRED_PROJECTION_GENERATIONS,
      releaseAllSlots,
    } = await import("@/agent/projection/slots");
    const { MAX_TRACKED_ANCHOR_SEQUENCES, createProjectionHistoryActions } =
      await import("@/agent/projection/historyActions");

    const session = createProjectionSession();
    const scheduler: StreamFrameScheduler = {
      schedule: () => () => {},
    };
    const openAndClose = (threadId: string) => {
      ensureStreamSlot({
        session,
        threadId,
        frameScheduler: scheduler,
        onCommitBatch: () => {},
      });
      detachAndCloseSlot(session, threadId);
    };
    for (let i = 0; i < MAX_RETIRED_PROJECTION_GENERATIONS; i += 1) {
      openAndClose(`rg-${i}`);
    }
    expect(session.retiredGenerations.size).toBe(
      MAX_RETIRED_PROJECTION_GENERATIONS,
    );
    openAndClose("rg-overflow");
    expect(session.retiredGenerations.size).toBe(
      MAX_RETIRED_PROJECTION_GENERATIONS,
    );
    expect(session.retiredGenerations.has("rg-0")).toBe(false);
    expect(session.retiredGenerations.has("rg-overflow")).toBe(true);
    const beforeResetGen = session.nextGenerationSeq;
    releaseAllSlots(session);
    expect(session.retiredGenerations.size).toBe(0);
    const reopened = ensureStreamSlot({
      session,
      threadId: "rg-overflow",
      frameScheduler: scheduler,
      onCommitBatch: () => {},
    });
    expect(reopened.generation).toBeGreaterThan(beforeResetGen);

    // Racing activateThread(A) -> activateThread(B) must not pin A under PRIMARY_STAGE_LEASE_ID.
    let resolveFirstSub: (() => void) | undefined;
    let firstSubStarted = false;
    const unsubCalls: string[] = [];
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
              unsubCalls.push(threadId);
              if (threadId === "race-a" && !firstSubStarted) {
                firstSubStarted = true;
                return new Promise<void>((resolve) => {
                  resolveFirstSub = resolve;
                });
              }
              return Promise.resolve();
            },
          };
        },
        fetchThreadSnapshot: async (threadId) => makeSnapshot(threadId, 1, []),
        getThreadHistoryPage: async () => {
          throw new Error("unused");
        },
        getThreadHistoryAroundTurn: async () => {
          throw new Error("unused");
        },
        getTurnItemDetail: async () => {
          throw new Error("unused");
        },
      },
    });
    const store = createThreadProjectionStore();
    await store.getState().activateThread("race-a");
    const switchToB = store.getState().activateThread("race-b");
    const switchToC = store.getState().activateThread("race-c");
    resolveFirstSub?.();
    await Promise.all([switchToB, switchToC]);
    expect(store.getState().activeThreadId).toBe("race-c");
    expect(store.getState().hasActiveStream("race-b")).toBe(false);
    expect(store.getState().hasActiveStream("race-c")).toBe(true);
    expect(unsubCalls).toContain("race-a");

    // Verify anchor sequence cache enforces MAX_TRACKED_ANCHOR_SEQUENCES with real commit assertions.
    const resolvers = new Map<string, () => void>();
    const committed: string[] = [];
    const historyActions = createProjectionHistoryActions({
      getGeneration: () => 1,
      hasActiveStream: () => true,
      getProjection: () => undefined,
      hasProjection: () => false,
      flushPendingDeltas: () => {},
      writeProjection: () => {},
      syncThreadSnapshot: async () => {},
      fetchAndCommitMonotonicSnapshot: async (threadId, _g, _s, options) => {
        await new Promise<void>((resolve) => {
          resolvers.set(threadId, resolve);
        });
        if (options?.shouldCommit?.() ?? true) {
          committed.push(threadId);
        }
        return null;
      },
    });
    const pendingJumps: Promise<void>[] = [];
    for (let i = 0; i < MAX_TRACKED_ANCHOR_SEQUENCES; i += 1) {
      pendingJumps.push(historyActions.jumpToLatestHistory(`anc-${i}`));
    }
    // At exact bound, anc-0 is still tracked and commits when resolved.
    resolvers.get("anc-0")?.();
    await pendingJumps[0];
    expect(committed).toContain("anc-0");

    // Push two more jumps: first evicts already-committed anc-0, second evicts in-flight anc-1.
    const overflowJump1 = historyActions.jumpToLatestHistory("anc-overflow-1");
    const overflowJump2 = historyActions.jumpToLatestHistory("anc-overflow-2");
    resolvers.get("anc-1")?.();
    await pendingJumps[1];
    expect(committed).not.toContain("anc-1");
    for (let i = 2; i < MAX_TRACKED_ANCHOR_SEQUENCES; i += 1) {
      resolvers.get(`anc-${i}`)?.();
    }
    resolvers.get("anc-overflow-1")?.();
    resolvers.get("anc-overflow-2")?.();
    await Promise.all([...pendingJumps.slice(2), overflowJump1, overflowJump2]);
    expect(committed).toContain("anc-overflow-1");
    expect(committed).toContain("anc-overflow-2");
    historyActions.resetAnchorSequences();

    // Verify unleased evictThread and reset() generation floor block stale in-flight snapshots.
    let resolveUnleasedFetch: ((snap: ThreadSnapshot) => void) | undefined;
    let resolvePreResetFetch: ((snap: ThreadSnapshot) => void) | undefined;
    installTestTransports({
      agent: {
        subscribeThread: async () => ({
          subscriptionId: "unused",
          unsubscribe: async () => {},
        }),
        fetchThreadSnapshot: (threadId) => {
          if (threadId === "unleased-1") {
            return new Promise<ThreadSnapshot>((resolve) => {
              resolveUnleasedFetch = resolve;
            });
          }
          if (threadId === "pre-reset-1") {
            return new Promise<ThreadSnapshot>((resolve) => {
              resolvePreResetFetch = resolve;
            });
          }
          return Promise.resolve(makeSnapshot(threadId, 1, []));
        },
        getThreadHistoryPage: async () => {
          throw new Error("unused");
        },
        getThreadHistoryAroundTurn: async () => {
          throw new Error("unused");
        },
        getTurnItemDetail: async () => {
          throw new Error("unused");
        },
      },
    });
    const floorStore = createThreadProjectionStore();
    const unleasedSync = floorStore.getState().syncThreadSnapshot("unleased-1");
    await floorStore.getState().evictThread("unleased-1");
    resolveUnleasedFetch?.(makeSnapshot("unleased-1", 5, []));
    await unleasedSync;
    expect(floorStore.getState().projections["unleased-1"]).toBeUndefined();

    const preResetSync = floorStore
      .getState()
      .syncThreadSnapshot("pre-reset-1");
    floorStore.getState().reset();
    resolvePreResetFetch?.(makeSnapshot("pre-reset-1", 7, []));
    await preResetSync;
    expect(floorStore.getState().projections["pre-reset-1"]).toBeUndefined();
  });

  test("handles stream closed reasons, buffers live frames during gap recovery, preserves detachedTail, and applies compaction/follow-up events", async () => {
    const queueItem = {
      id: "fq-1",
      prompt: "Follow up",
      richPromptJson: null,
      references: [],
      skills: [],
      attachments: [],
      createdAt: 1,
      updatedAt: 2,
    };

    // 1. detachedTail preserves anchored historical turns while refreshing live metadata/queue/compaction flags.
    const anchored = makeSnapshot(
      "t-detach",
      5,
      [makeTurn("old-1", "Old prompt", "Old reply", "completed")],
      null,
      null,
      { olderCursor: "cur-1", hasMoreHistory: true, totalTurnCount: 10 },
    );
    const latest = {
      ...makeSnapshot(
        "t-detach",
        9,
        [makeTurn("new-1", "New prompt", "New reply", "completed")],
        null,
        null,
        { olderCursor: "cur-9", hasMoreHistory: true, totalTurnCount: 12 },
      ),
      compactionStarting: true,
      queuedFollowups: [queueItem],
      followupPauseReason: "restarted" as const,
      pendingImmediateFollowupId: "fq-1",
    };
    const reconciled = reconcileIncomingSnapshot(anchored, latest, true);
    expect(reconciled.turns.map((t) => t.id)).toEqual(["old-1"]);
    expect(reconciled.olderCursor).toBe("cur-1");
    expect(reconciled.totalTurnCount).toBe(12);
    expect(reconciled.compactionStarting).toBe(true);
    expect(reconciled.queuedFollowups).toEqual([queueItem]);
    expect(reconciled.followupPauseReason).toBe("restarted");
    expect(reconciled.pendingImmediateFollowupId).toBe("fq-1");

    // 2. compactionStateUpdated and followupQueueUpdated mutate snapshot cleanly.
    const base = makeSnapshot("t-ev", 1, []);
    const afterCompaction = applyStreamMessage(base, {
      type: "event",
      seq: 2,
      change: { type: "compactionStateUpdated", starting: true },
    });
    expect(afterCompaction.kind).toBe("applied");
    if (afterCompaction.kind === "applied") {
      expect(afterCompaction.snapshot.compactionStarting).toBe(true);
      const afterQueue = applyStreamMessage(afterCompaction.snapshot, {
        type: "event",
        seq: 3,
        change: {
          type: "followupQueueUpdated",
          items: [queueItem],
          pauseReason: "failed",
          pendingImmediateItemId: "fq-1",
        },
      });
      expect(afterQueue.kind).toBe("applied");
      if (afterQueue.kind === "applied") {
        expect(afterQueue.snapshot.queuedFollowups).toEqual([queueItem]);
        expect(afterQueue.snapshot.followupPauseReason).toBe("failed");
        expect(afterQueue.snapshot.pendingImmediateFollowupId).toBe("fq-1");
      }
    }

    // 3. Recovery buffer drains monotonic frames received while a gap resync snapshot is in flight.
    let emit: ((msg: StreamMessage) => void) | null = null;
    let subscribeCount = 0;
    const gapResolvers: Array<(snap: ThreadSnapshot) => void> = [];
    installTestTransports({
      agent: {
        subscribeThread: async (_threadId, onMessage) => {
          subscribeCount += 1;
          emit = onMessage;
          if (subscribeCount === 1) {
            onMessage({
              type: "snapshot",
              snapshot: makeSnapshot("t-rec", 1, []),
            });
          }
          return {
            subscriptionId: `sub-${subscribeCount}`,
            unsubscribe: async () => {},
          };
        },
        fetchThreadSnapshot: () =>
          new Promise<ThreadSnapshot>((resolve) => {
            gapResolvers.push(resolve);
          }),
        getThreadHistoryPage: async () => {
          throw new Error("unused");
        },
        getThreadHistoryAroundTurn: async () => {
          throw new Error("unused");
        },
        getTurnItemDetail: async () => {
          throw new Error("unused");
        },
      },
    });
    const store = createThreadProjectionStore();
    await store.getState().activateThread("t-rec");
    const send = (msg: StreamMessage) => {
      if (!emit) throw new Error("missing emit");
      emit(msg);
    };

    // Seq 3 creates a gap (expected 2) -> enters recovering; seq 4 arrives in flight and buffers.
    send({
      type: "event",
      seq: 3,
      change: { type: "compactionStateUpdated", starting: true },
    });
    send({
      type: "event",
      seq: 4,
      change: {
        type: "followupQueueUpdated",
        items: [queueItem],
        pauseReason: "stopped",
        pendingImmediateItemId: null,
      },
    });
    expect(store.getState().projections["t-rec"]?.status).toBe("recovering");
    const resolveGapSnapshot = gapResolvers.shift();
    if (!resolveGapSnapshot) throw new Error("missing gap snapshot resolver");
    resolveGapSnapshot({
      ...makeSnapshot("t-rec", 3, []),
      compactionStarting: true,
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(store.getState().projections["t-rec"]?.status).toBe("live");
    expect(store.getState().projections["t-rec"]?.snapshot?.seq).toBe(4);
    expect(
      store.getState().projections["t-rec"]?.snapshot?.queuedFollowups,
    ).toEqual([queueItem]);

    // 4. Stream closed reasons: terminal shutdown/thread_deleted do not reconnect; lagged_resync_failed and channel_closed resubscribe.
    const beforeShutdown = subscribeCount;
    send({ type: "closed", reason: "shutdown" });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(subscribeCount).toBe(beforeShutdown);

    await store.getState().retryThreadSubscription("t-rec");
    const beforeDeleted = subscribeCount;
    send({ type: "closed", reason: "thread_deleted" });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(subscribeCount).toBe(beforeDeleted);
    expect(store.getState().projections["t-rec"]).toBeUndefined();

    await store.getState().activateThread("t-rec");
    const beforeLagged = subscribeCount;
    send({ type: "closed", reason: "lagged_resync_failed" });
    expect(store.getState().projections["t-rec"]?.status).toBe("recovering");
    expect(subscribeCount).toBe(beforeLagged);
    await new Promise((resolve) => setTimeout(resolve, 320));
    expect(subscribeCount).toBe(beforeLagged + 1);
    send({
      type: "snapshot",
      snapshot: makeSnapshot("t-rec", 4, []),
    });
    expect(store.getState().projections["t-rec"]?.status).toBe("live");

    // channel_closed after an earlier reconnect without surviving the stable window uses the next backoff tick (500ms).
    const beforeBackoff = subscribeCount;
    send({ type: "closed", reason: "channel_closed" });
    expect(store.getState().projections["t-rec"]?.status).toBe("recovering");
    expect(subscribeCount).toBe(beforeBackoff);
    await new Promise((resolve) => setTimeout(resolve, 560));
    expect(subscribeCount).toBe(beforeBackoff + 1);
    store.getState().reset();
  });

  test("caps recoveryBuffer at MAX_RECOVERY_BUFFER_FRAMES and transitions to error after STREAM_RECONNECT_BACKOFF_MS exhaustion", async () => {
    const emitRef: { current: ((message: StreamMessage) => void) | null } = {
      current: null,
    };
    let emitSnapshotOnSubscribe = true;
    const gapResolvers: Array<(snap: ThreadSnapshot) => void> = [];
    let fetchCalls = 0;

    installTestTransports({
      agent: {
        async subscribeThread(threadId, onMessage) {
          emitRef.current = onMessage;
          if (emitSnapshotOnSubscribe) {
            onMessage({
              type: "snapshot",
              snapshot: makeSnapshot(threadId, 1, []),
            });
          }
          return {
            subscriptionId: "sub-bound",
            async unsubscribe() {},
          };
        },
        async fetchThreadSnapshot() {
          fetchCalls += 1;
          return new Promise<ThreadSnapshot>((resolve) => {
            gapResolvers.push(resolve);
          });
        },
        async getThreadHistoryPage() {
          throw new Error("unused");
        },
        async getThreadHistoryAroundTurn() {
          throw new Error("unused");
        },
        async getTurnItemDetail() {
          throw new Error("unused");
        },
      },
    });

    const store = createThreadProjectionStore();
    await store.getState().activateThread("t-bounds");
    if (!emitRef.current) throw new Error("missing emit");
    const send: (msg: StreamMessage) => void = emitRef.current;

    // At-cap: exactly MAX_RECOVERY_BUFFER_FRAMES buffered frames drain in a single fetch without clearing.
    send({
      type: "event",
      seq: 3,
      change: { type: "compactionStateUpdated", starting: true },
    });
    for (let i = 0; i < MAX_RECOVERY_BUFFER_FRAMES; i += 1) {
      send({
        type: "event",
        seq: 4 + i,
        change: { type: "compactionStateUpdated", starting: i % 2 === 0 },
      });
    }
    const atCapSeq = 3 + MAX_RECOVERY_BUFFER_FRAMES;
    expect(store.getState().projections["t-bounds"]?.status).toBe("recovering");
    gapResolvers.shift()?.(makeSnapshot("t-bounds", 3, []));
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(fetchCalls).toBe(1);
    expect(store.getState().projections["t-bounds"]?.status).toBe("live");
    expect(store.getState().projections["t-bounds"]?.snapshot?.seq).toBe(
      atCapSeq,
    );

    // Over-cap: pushing MAX_RECOVERY_BUFFER_FRAMES + 1 frames clears buffer and triggers a second fetch.
    const gapStart = atCapSeq + 2;
    send({
      type: "event",
      seq: gapStart,
      change: { type: "compactionStateUpdated", starting: true },
    });
    for (let i = 0; i < MAX_RECOVERY_BUFFER_FRAMES; i += 1) {
      send({
        type: "event",
        seq: gapStart + 1 + i,
        change: { type: "compactionStateUpdated", starting: i % 2 === 0 },
      });
    }
    const overflowSeq = gapStart + 1 + MAX_RECOVERY_BUFFER_FRAMES;
    send({
      type: "event",
      seq: overflowSeq,
      change: { type: "compactionStateUpdated", starting: false },
    });
    expect(store.getState().projections["t-bounds"]?.status).toBe("recovering");

    // Second gap snapshot (at gapStart) is behind overflowSeq, so recovery must fetch again.
    gapResolvers.shift()?.(makeSnapshot("t-bounds", gapStart, []));
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(fetchCalls).toBe(3);
    gapResolvers.shift()?.(makeSnapshot("t-bounds", overflowSeq, []));
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(store.getState().projections["t-bounds"]?.status).toBe("live");

    // Exhaust all STREAM_RECONNECT_BACKOFF_MS slots and confirm projection moves to error.
    emitSnapshotOnSubscribe = false;
    const origSetTimeout = globalThis.setTimeout;
    const scheduled: Array<() => void> = [];
    const createdTimers: Array<ReturnType<typeof setTimeout>> = [];
    Reflect.set(globalThis, "setTimeout", (fn: TimerHandler) => {
      if (typeof fn === "function") {
        scheduled.push(() => fn());
      }
      const handle = origSetTimeout(() => {}, 60_000);
      createdTimers.push(handle);
      return handle;
    });
    try {
      for (
        let attempt = 0;
        attempt < STREAM_RECONNECT_BACKOFF_MS.length;
        attempt += 1
      ) {
        emitRef.current?.({ type: "closed", reason: "channel_closed" });
        expect(store.getState().projections["t-bounds"]?.status).toBe(
          "recovering",
        );
        const tick = scheduled.shift();
        if (!tick) throw new Error("expected scheduled reconnect timer");
        tick();
        await new Promise((resolve) => origSetTimeout(resolve, 0));
      }
      emitRef.current?.({ type: "closed", reason: "channel_closed" });
      expect(store.getState().projections["t-bounds"]?.status).toBe("error");
    } finally {
      for (const handle of createdTimers) {
        clearTimeout(handle);
      }
      Reflect.set(globalThis, "setTimeout", origSetTimeout);
      store.getState().reset();
    }
  });
});
