/**
 * Regression tests for live-tail streaming isolation and event-driven frozen-row sizing:
 * structural projection selector stability across active-turn text/item deltas, structural
 * invalidation on plan/interaction/status/compaction/subagent updates, smooth freeze-transition
 * height handoff without scroll jumps, and 0.5px-threshold frozen-row height reconciliation.
 */

import { describe, expect, test } from "bun:test";
import type {
  ExecutionPlan,
  InteractionRequest,
  Thread,
  ThreadSnapshot,
  Turn,
  TurnItem,
} from "@pamu/contracts";
import { applyStreamMessage, type ThreadProjection } from "@/agent/projection";
import { areThreadProjectionsStructurallyEqual } from "@/features/threads/submission/useThreadProjectionState";
import { ThreadViewMemory } from "@/features/threads/threadViewMemory";
import {
  reconcileFrozenRowElementHeight,
  TIMELINE_ROW_KEY_ATTR,
} from "@/features/threads/timeline/timelineDomPort";
import {
  buildTimelineRows,
  findTimelineMatches,
  partitionTimelineRows,
} from "@/features/threads/timeline/timelineModel";
import {
  DEFAULT_ROW_HEIGHT_ESTIMATE_PX,
  TimelineRowHeightCache,
} from "@/features/threads/timeline/timelineRowHeightCache";
import {
  TimelineViewportController,
  type TimelineViewportPort,
} from "@/features/threads/timeline/timelineViewportController";

// Builds a deterministic Thread fixture for projection selector tests.
function makeThread(id = "thread-iso-1"): Thread {
  return {
    id,
    workspaceId: "ws-iso-1",
    workspace: "/tmp/ws-iso",
    title: "Isolation test thread",
    isTitleLocked: true,
    provider: {
      provider: "codex",
      instanceId: "inst-1",
      model: "gpt-5.4",
      reasoningEffort: "medium",
    },
    instanceId: "inst-1",
    instanceDisplayName: "Codex",
    instanceAccentColor: null,
    instanceDeleted: false,
    nativeSessionId: null,
    modelId: "gpt-5.4",
    reasoningEffort: "medium",
    permissionMode: "default",
    status: "running",
    activeTurnId: "t-active",
    createdAt: 1000,
    updatedAt: 2000,
    archivedAt: null,
    pinnedAt: null,
    importedAt: null,
    worktreePath: null,
    worktreeBranch: null,
    worktreeManaged: false,
    worktreeStatus: null,
    executionRootAvailable: true,
    contextUsage: null,
    isContextUsagePending: false,
    importSourceProviderId: null,
    isImportHistoryTruncated: false,
  } as unknown as Thread;
}

// Builds a Turn fixture with configurable status and items.
function makeTurn(
  id: string,
  status: Turn["status"],
  response: string,
  extraItems: TurnItem[] = [],
): Turn {
  return {
    id,
    kind: "standard",
    ordinal: 1,
    instanceId: "inst-1",
    provider: "codex",
    modelId: "gpt-5.4",
    prompt: `Prompt for ${id}`,
    response,
    status,
    permissionMode: "read_only",
    attachments: [],
    references: [],
    error: null,
    items: [
      ...(response
        ? [
            {
              kind: "assistant_text" as const,
              id: `text-${id}`,
              text: response,
              createdAt: 1000,
            },
          ]
        : []),
      ...extraItems,
    ],
    failure: null,
    checkpoint: null,
    startedAt: 1000,
    completedAt: status === "completed" ? 1100 : null,
    skills: [],
  };
}

// Wraps a ThreadSnapshot into a live ThreadProjection entry.
function makeProjection(snapshot: ThreadSnapshot): ThreadProjection {
  return {
    threadId: snapshot.thread.id,
    snapshot,
    status: "live",
    error: null,
    gapRecoveries: 0,
    itemDetails: {},
    itemDetailOrder: [],
    hasNewerHistory: false,
    newerCursor: null,
    loadingOlder: false,
    loadingNewer: false,
    historyError: null,
    anchoredTurnId: null,
    anchorNonce: 0,
  };
}

// Builds an initial snapshot with frozen historical turns and one active streaming tail turn.
function makeStreamingSnapshot(): ThreadSnapshot {
  const reasoningItem: TurnItem = {
    kind: "reasoning",
    id: "reason-active",
    text: "Thinking...",
    truncated: false,
    hasMoreDetail: false,
    createdAt: 2000,
    completedAt: null,
  };
  const toolItem: TurnItem = {
    kind: "tool_call",
    id: "tool-active",
    callId: "call-1",
    toolKind: "command",
    toolName: "Bash",
    title: "Run tests",
    status: "running",
    command: "bun test",
    input: null,
    inputTruncated: false,
    output: "",
    outputSpans: [],
    outputTruncated: false,
    result: null,
    resultTruncated: false,
    exitCode: null,
    error: null,
    hasMoreDetail: false,
    startedAt: 2000,
    completedAt: null,
  };
  return {
    seq: 1,
    thread: makeThread(),
    turns: [
      makeTurn("t-1", "completed", "Historical response 1"),
      makeTurn("t-2", "completed", "Historical response 2"),
      makeTurn("t-active", "running", "Initial ", [reasoningItem, toolItem]),
    ],
    totalTurnCount: 3,
    hasMoreHistory: false,
    requests: [],
    plan: null,
    notices: [],
    capabilities: null,
    compactionStarting: false,
    queuedFollowups: [],
    followupPauseReason: null,
    pendingImmediateFollowupId: null,
  } as unknown as ThreadSnapshot;
}

describe("structural projection selector isolation", () => {
  test("ignores 60 active-turn textDelta and turnItemDelta frames", () => {
    const baseSnapshot = makeStreamingSnapshot();
    const baseProjection = makeProjection(baseSnapshot);

    let snapshot = baseSnapshot;
    let seq = snapshot.seq;
    for (let frame = 1; frame <= 60; frame += 1) {
      seq += 1;
      const textRes = applyStreamMessage(snapshot, {
        type: "event",
        seq,
        change: {
          type: "textDelta",
          turnId: "t-active",
          itemId: "text-t-active",
          text: ` chunk-${frame}`,
        },
      });
      expect(textRes.kind).toBe("applied");
      if (textRes.kind !== "applied") return;
      snapshot = textRes.snapshot;

      const updatedProjection = makeProjection(snapshot);
      expect(
        areThreadProjectionsStructurallyEqual(
          baseProjection,
          updatedProjection,
        ),
      ).toBe(true);
    }

    // Reasoning and tool output turnItemDelta mutations on the active turn are also ignored.
    seq += 1;
    const reasoningRes = applyStreamMessage(snapshot, {
      type: "event",
      seq,
      change: {
        type: "turnItemDelta",
        turnId: "t-active",
        itemId: "reason-active",
        field: "reasoning_text",
        text: " more reasoning",
        replace: false,
        truncated: false,
      },
    });
    expect(reasoningRes.kind).toBe("applied");
    if (reasoningRes.kind !== "applied") return;
    snapshot = reasoningRes.snapshot;
    expect(
      areThreadProjectionsStructurallyEqual(
        baseProjection,
        makeProjection(snapshot),
      ),
    ).toBe(true);

    seq += 1;
    const toolRes = applyStreamMessage(snapshot, {
      type: "event",
      seq,
      change: {
        type: "turnItemDelta",
        turnId: "t-active",
        itemId: "tool-active",
        field: "tool_output",
        text: "PASS\n",
        replace: false,
        truncated: false,
      },
    });
    expect(toolRes.kind).toBe("applied");
    if (toolRes.kind !== "applied") return;
    snapshot = toolRes.snapshot;
    expect(
      areThreadProjectionsStructurallyEqual(
        baseProjection,
        makeProjection(snapshot),
      ),
    ).toBe(true);

    // Search over live turns still finds streamed content.
    const liveRows = buildTimelineRows(snapshot.turns);
    const matches = findTimelineMatches(liveRows, "chunk-60");
    expect(matches).toHaveLength(1);
    expect(matches[0]?.rowKey).toBe("t-active");
  });

  test("notifies on terminal turn transition, plan, requests, compaction, and metadata changes", () => {
    const baseSnapshot = makeStreamingSnapshot();
    const baseProjection = makeProjection(baseSnapshot);

    // 1. Active turn completes (freeze transition).
    const completed = applyStreamMessage(baseSnapshot, {
      type: "event",
      seq: 2,
      change: {
        type: "turnState",
        turnId: "t-active",
        status: "completed",
        error: null,
        failure: null,
        completedAt: 3000,
      },
    });
    expect(completed.kind).toBe("applied");
    if (completed.kind === "applied") {
      expect(
        areThreadProjectionsStructurallyEqual(
          baseProjection,
          makeProjection(completed.snapshot),
        ),
      ).toBe(false);
    }

    // 2. Execution plan updated during streaming.
    const plan: ExecutionPlan = {
      explanation: "Steps",
      updatedAt: 2100,
      steps: [{ id: "1", content: "Isolate live tail", status: "in_progress" }],
    };
    const planUpdated = applyStreamMessage(baseSnapshot, {
      type: "event",
      seq: 2,
      change: { type: "planUpdated", plan },
    });
    expect(planUpdated.kind).toBe("applied");
    if (planUpdated.kind === "applied") {
      expect(
        areThreadProjectionsStructurallyEqual(
          baseProjection,
          makeProjection(planUpdated.snapshot),
        ),
      ).toBe(false);
    }

    // 3. Pending interaction opened during streaming.
    const request = {
      id: "req-1",
      turnId: "t-active",
      kind: "approval",
    } as unknown as InteractionRequest;
    const interactionOpened = applyStreamMessage(baseSnapshot, {
      type: "event",
      seq: 2,
      change: { type: "interactionOpened", request },
    });
    expect(interactionOpened.kind).toBe("applied");
    if (interactionOpened.kind === "applied") {
      expect(
        areThreadProjectionsStructurallyEqual(
          baseProjection,
          makeProjection(interactionOpened.snapshot),
        ),
      ).toBe(false);
    }

    // 4. Compaction state toggled.
    const compactionStarted = applyStreamMessage(baseSnapshot, {
      type: "event",
      seq: 2,
      change: { type: "compactionStateUpdated", starting: true },
    });
    expect(compactionStarted.kind).toBe("applied");
    if (compactionStarted.kind === "applied") {
      expect(
        areThreadProjectionsStructurallyEqual(
          baseProjection,
          makeProjection(compactionStarted.snapshot),
        ),
      ).toBe(false);
    }

    // 5. Inline compaction item upserted on active turn.
    const inlineCompaction = applyStreamMessage(baseSnapshot, {
      type: "event",
      seq: 2,
      change: {
        type: "turnItemUpserted",
        turnId: "t-active",
        item: {
          kind: "compaction",
          id: "cmp-1",
          status: "running",
          trigger: "auto",
          startedAt: 2500,
          completedAt: null,
          summary: null,
          error: null,
        } as unknown as TurnItem,
      },
    });
    expect(inlineCompaction.kind).toBe("applied");
    if (inlineCompaction.kind === "applied") {
      expect(
        areThreadProjectionsStructurallyEqual(
          baseProjection,
          makeProjection(inlineCompaction.snapshot),
        ),
      ).toBe(false);
    }

    // 6. Projection status change notifies.
    expect(
      areThreadProjectionsStructurallyEqual(baseProjection, {
        ...baseProjection,
        status: "error",
        error: "disconnected",
      }),
    ).toBe(false);
  });
});

describe("frozen-row ResizeObserver height reconciliation", () => {
  test("updates heightCache and virtualizer.resizeItem only when height delta exceeds 0.5px", () => {
    const heightCache = new TimelineRowHeightCache();
    const resizedCalls: Array<{ index: number; size: number }> = [];
    const measurementsCache: Array<{ size: number } | undefined> = [];
    const virtualizer = {
      measurementsCache: measurementsCache as unknown as Array<{
        index: number;
        key: string;
        start: number;
        end: number;
        size: number;
        lane: number;
      }>,
      resizeItem(index: number, size: number) {
        resizedCalls.push({ index, size });
        measurementsCache[index] = { size };
      },
    };

    const rowElement = {
      getAttribute(name: string) {
        if (name === "data-index") return "4";
        if (name === TIMELINE_ROW_KEY_ATTR) return "turn-4";
        return null;
      },
    } as unknown as Element;

    // Initial uncached height reconciles immediately.
    expect(
      reconcileFrozenRowElementHeight(
        rowElement,
        220,
        virtualizer,
        heightCache,
      ),
    ).toBe(true);
    expect(resizedCalls).toEqual([{ index: 4, size: 220 }]);
    expect(heightCache.estimate("turn-4", DEFAULT_ROW_HEIGHT_ESTIMATE_PX)).toBe(
      220,
    );

    // Sub-threshold jitter (<= 0.5px) is ignored without triggering resizeItem.
    expect(
      reconcileFrozenRowElementHeight(
        rowElement,
        220.4,
        virtualizer,
        heightCache,
      ),
    ).toBe(false);
    expect(resizedCalls).toHaveLength(1);

    // Disclosure expansion (> 0.5px delta) updates only that row.
    expect(
      reconcileFrozenRowElementHeight(
        rowElement,
        388,
        virtualizer,
        heightCache,
      ),
    ).toBe(true);
    expect(resizedCalls).toEqual([
      { index: 4, size: 220 },
      { index: 4, size: 388 },
    ]);
    expect(heightCache.estimate("turn-4", DEFAULT_ROW_HEIGHT_ESTIMATE_PX)).toBe(
      388,
    );

    // Invalid or zero-height entries are ignored safely.
    const invalidElement = {
      getAttribute: () => null,
    } as unknown as Element;
    expect(
      reconcileFrozenRowElementHeight(
        invalidElement,
        300,
        virtualizer,
        heightCache,
      ),
    ).toBe(false);
    expect(
      reconcileFrozenRowElementHeight(rowElement, 0, virtualizer, heightCache),
    ).toBe(false);
    expect(resizedCalls).toHaveLength(2);
  });
});

describe("live-tail completion freeze transition", () => {
  test("preserves cached live-tail height and bottom pin without scroll jumps on completion", () => {
    let scrollTop = 0;
    let scrollHeight = 1400;
    const clientHeight = 600;
    const heightCache = new TimelineRowHeightCache();
    const memory = new ThreadViewMemory();
    const port: TimelineViewportPort = {
      getScrollMetrics: () => ({ scrollTop, clientHeight, scrollHeight }),
      setScrollTop: (next) => {
        scrollTop = Math.max(0, Math.min(next, scrollHeight - clientHeight));
        return scrollTop;
      },
      scrollFrozenRowToIndex: () => {},
      scrollLiveTailRowIntoView: () => true,
      scrollSearchTargetIntoView: () => true,
      remeasureFrozenRows: () => {},
      requestAnimationFrame: () => 1,
      cancelAnimationFrame: () => {},
      setTimeout: () => 1 as unknown as ReturnType<typeof setTimeout>,
      clearTimeout: () => {},
    };

    const controller = new TimelineViewportController({
      port,
      memory,
      heightCache,
      initialThreadId: "thread-iso-1",
    });

    const streamingRows = buildTimelineRows([
      makeTurn("t-1", "completed", "Done 1"),
      makeTurn("t-2", "completed", "Done 2"),
      makeTurn("t-3", "running", "Streaming..."),
    ]);
    const streamingPartition = partitionTimelineRows(streamingRows);
    expect(streamingPartition.frozenRows).toHaveLength(2);
    expect(streamingPartition.liveTailRows).toHaveLength(1);

    controller.syncLayout({
      threadId: "thread-iso-1",
      frozenRowKeys: streamingPartition.frozenRows.map((r) => r.key),
      totalSize: 800,
      rowCount: streamingRows.length,
      tailSignature: "t-3:24:running",
      isStreaming: true,
    });
    expect(controller.getPinnedToBottom()).toBe(true);
    expect(scrollTop).toBe(scrollHeight - clientHeight);

    // Live-tail ResizeObserver reports growing height during streaming.
    scrollHeight = 1640;
    controller.handleLiveTailResize([{ key: "t-3", height: 420 }]);
    expect(heightCache.estimate("t-3", DEFAULT_ROW_HEIGHT_ESTIMATE_PX)).toBe(
      420,
    );
    expect(scrollTop).toBe(scrollHeight - clientHeight);

    // Active turn completes and transitions into frozen history using cached 420px height.
    const completedRows = buildTimelineRows([
      makeTurn("t-1", "completed", "Done 1"),
      makeTurn("t-2", "completed", "Done 2"),
      makeTurn("t-3", "completed", "Streaming... done"),
    ]);
    const completedPartition = partitionTimelineRows(completedRows);
    expect(completedPartition.frozenRows).toHaveLength(3);
    expect(completedPartition.liveTailRows).toHaveLength(0);

    const frozenTotalSize =
      800 + heightCache.estimate("t-3", DEFAULT_ROW_HEIGHT_ESTIMATE_PX);
    expect(frozenTotalSize).toBe(1220);

    controller.syncLayout({
      threadId: "thread-iso-1",
      frozenRowKeys: completedPartition.frozenRows.map((r) => r.key),
      totalSize: frozenTotalSize,
      rowCount: completedRows.length,
      tailSignature: "t-3:29:completed",
      isStreaming: false,
    });
    expect(controller.getPinnedToBottom()).toBe(true);
    expect(scrollTop).toBe(scrollHeight - clientHeight);
  });
});
