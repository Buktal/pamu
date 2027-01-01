/**
 * Regression tests for live-tail streaming isolation and event-driven frozen-row sizing:
 * structural projection selector stability across active-turn text/item deltas, structural
 * invalidation on plan/interaction/status/compaction/subagent updates, smooth freeze-transition
 * height handoff without scroll jumps, and 0.5px-threshold frozen-row height reconciliation.
 */

import { afterEach, describe, expect, test } from "bun:test";
import type {
  ExecutionPlan,
  InteractionRequest,
  Thread,
  ThreadSnapshot,
  Turn,
  TurnItem,
} from "@pamu/contracts";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import {
  applyStreamMessage,
  areThreadProjectionsStructurallyEqual,
  type ThreadProjection,
  threadProjectionStore,
} from "@/agent/projection";
import { ThreadViewMemory } from "@/features/threads/threadViewMemory";
import { readTimelineElementHeight } from "@/features/threads/timeline/timelineDomPort";
import {
  buildSingleTimelineRow,
  buildTimelineRows,
  findTimelineMatches,
  partitionTimelineRows,
  type TimelineRow,
} from "@/features/threads/timeline/timelineModel";
import {
  DEFAULT_ROW_HEIGHT_ESTIMATE_PX,
  TimelineRowHeightCache,
} from "@/features/threads/timeline/timelineRowHeightCache";
import {
  TimelineViewportController,
  type TimelineViewportPort,
} from "@/features/threads/timeline/timelineViewportController";
import {
  isLiveSearchQueryActive,
  useThreadSearch,
} from "@/features/threads/useThreadSearch";
import { serializePromptWithQuotes } from "@/lib/selection-quotes";
import { useNavigationStore } from "@/state";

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

    // Round 12: search skips pamu-quote JSON fences and aligns offsets with visiblePrompt.
    const quotedTurn: Turn = {
      ...makeTurn("t-quoted", "completed", "ok"),
      prompt: serializePromptWithQuotes("Visible alpha prompt", [
        {
          id: "q-1",
          sourceKind: "assistant",
          text: "quoted-only-needle",
        },
      ]),
    };
    const quotedRows = buildTimelineRows([quotedTurn]);
    expect(findTimelineMatches(quotedRows, "quoted-only-needle")).toEqual([]);
    const visibleMatches = findTimelineMatches(quotedRows, "alpha");
    expect(visibleMatches).toHaveLength(1);
    expect(visibleMatches[0]).toMatchObject({
      targetKind: "user_prompt",
      start: 8,
      end: 13,
    });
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

    // 7. contextUsageUpdated mutates snapshot.thread and notifies.
    const usageUpdated = applyStreamMessage(baseSnapshot, {
      type: "event",
      seq: 2,
      change: {
        type: "contextUsageUpdated",
        usage: { usedTokens: 4200, maxTokens: 128000 },
        pending: false,
      },
    });
    expect(usageUpdated.kind).toBe("applied");
    if (usageUpdated.kind === "applied") {
      expect(
        areThreadProjectionsStructurallyEqual(
          baseProjection,
          makeProjection(usageUpdated.snapshot),
        ),
      ).toBe(false);
    }

    // 8. subagent_summary upsert on the active turn notifies.
    const subagentUpsert = applyStreamMessage(baseSnapshot, {
      type: "event",
      seq: 2,
      change: {
        type: "turnItemUpserted",
        turnId: "t-active",
        item: {
          kind: "subagent_summary",
          id: "sub-1",
          subagentId: "sub-1",
          nativeSubagentId: "native-sub-1",
          name: "worker",
          role: "researcher",
          taskTitle: "Inspect code",
          status: "running",
          summary: null,
          error: null,
          canCancel: true,
          startedAt: 2600,
          endedAt: null,
          trace: [],
          traceTruncated: false,
        } as unknown as TurnItem,
      },
    });
    expect(subagentUpsert.kind).toBe("applied");
    if (subagentUpsert.kind === "applied") {
      expect(
        areThreadProjectionsStructurallyEqual(
          baseProjection,
          makeProjection(subagentUpsert.snapshot),
        ),
      ).toBe(false);
    }
  });
});

describe("native ResizeObserver element height reading", () => {
  test("prefers borderBoxSize and contentRect without calling getBoundingClientRect, falling back when entry is absent", () => {
    let rectCalls = 0;
    const element = {
      getBoundingClientRect: () => {
        rectCalls += 1;
        return { height: 195 };
      },
    } as unknown as Element;

    const borderBoxEntry = {
      borderBoxSize: [{ blockSize: 248, inlineSize: 800 }],
      contentRect: { height: 220 },
    } as unknown as ResizeObserverEntry;
    expect(readTimelineElementHeight(element, borderBoxEntry)).toBe(248);
    expect(rectCalls).toBe(0);

    const contentRectEntry = {
      borderBoxSize: [],
      contentRect: { height: 212 },
    } as unknown as ResizeObserverEntry;
    expect(readTimelineElementHeight(element, contentRectEntry)).toBe(212);
    expect(rectCalls).toBe(0);

    expect(readTimelineElementHeight(element)).toBe(195);
    expect(rectCalls).toBe(1);
  });
});

describe("buildTimelineRows WeakMap identity caching", () => {
  test("preserves TimelineRow and TurnWorkPresentation identity for unchanged turns and invalidates only affected rows", () => {
    const historical0 = makeTurn("t-hist-0", "completed", "Done 0");
    const historical1 = {
      ...makeTurn("t-hist-1", "failed", ""),
      error: "boom",
    };
    const activeTurn = makeTurn("t-live", "running", "Streaming ");

    const firstRows = buildTimelineRows([historical0, historical1, activeTurn]);
    const updatedActiveTurn: Turn = {
      ...activeTurn,
      response: `${activeTurn.response}delta`,
    };
    const secondRows = buildTimelineRows([
      historical0,
      historical1,
      updatedActiveTurn,
    ]);

    expect(secondRows[0]).toBe(firstRows[0]);
    expect(secondRows[0]?.presentation).toBe(firstRows[0]?.presentation);
    expect(secondRows[1]).toBe(firstRows[1]);
    expect(secondRows[1]?.presentation).toBe(firstRows[1]?.presentation);
    expect(secondRows[2]).not.toBe(firstRows[2]);

    // When failed turn becomes latest, only canRetry invalidates while presentation is reused.
    const latestFailedRows = buildTimelineRows([historical0, historical1]);
    expect(latestFailedRows[0]).toBe(firstRows[0]);
    expect(latestFailedRows[1]).not.toBe(firstRows[1]);
    expect(latestFailedRows[1]?.canRetry).toBe(true);
    expect(latestFailedRows[1]?.presentation).toBe(firstRows[1]?.presentation);

    // Toggling pendingInteractionTurnId invalidates only the affected turn.
    const withPendingRows = buildTimelineRows(
      [historical0, historical1],
      historical0.id,
    );
    expect(withPendingRows[0]).not.toBe(latestFailedRows[0]);
    expect(withPendingRows[0]?.hasPendingInteraction).toBe(true);
    expect(withPendingRows[1]).toBe(latestFailedRows[1]);
  });

  test("buildSingleTimelineRow shares WeakMap identity cache with buildTimelineRows", () => {
    const turn = makeTurn("t-shared", "running", "Initial output");
    const batchRows = buildTimelineRows([turn]);
    const singleRow = buildSingleTimelineRow(turn, false, false, true);
    expect(singleRow).toBe(batchRows[0]);
    expect(singleRow.presentation).toBe(batchRows[0]?.presentation);

    const updatedTurn: Turn = {
      ...turn,
      response: "Updated output",
    };
    const updatedSingle = buildSingleTimelineRow(
      updatedTurn,
      false,
      false,
      true,
    );
    expect(updatedSingle).not.toBe(batchRows[0]);
    expect(buildTimelineRows([updatedTurn])[0]).toBe(updatedSingle);
  });
});

// Top-level harness capturing useThreadSearch outputs during SSR checks.
function SearchHarness({
  rows,
  onCapture,
}: {
  rows: readonly TimelineRow[];
  onCapture: (result: {
    searchRows: readonly TimelineRow[];
    matchCount: number;
  }) => void;
}) {
  const search = useThreadSearch({
    threadId: "thread-iso-1",
    rows,
    anchorNonce: 0,
    hasPendingInteraction: false,
    activeTurnInterruptible: false,
    onInterrupt: async () => {},
  });
  onCapture({
    searchRows: search.searchRows,
    matchCount: search.matches.length,
  });
  return null;
}

// Top-level harness exposing `useThreadSearch` query and jump-nonce state across re-renders.
function SearchNonceHarness({
  rows,
  onCapture,
}: {
  rows: readonly TimelineRow[];
  onCapture: (state: ReturnType<typeof useThreadSearch>) => void;
}) {
  const search = useThreadSearch({
    threadId: "thread-iso-1",
    rows,
    anchorNonce: 0,
    hasPendingInteraction: false,
    activeTurnInterruptible: false,
    onInterrupt: async () => {},
  });
  onCapture(search);
  return null;
}

function createSearchHookContainer(): HTMLElement {
  const ownerDocument = {
    nodeType: 9,
    defaultView: null,
    addEventListener() {},
    removeEventListener() {},
  };
  return {
    nodeType: 1,
    tagName: "DIV",
    nodeName: "DIV",
    ownerDocument,
    childNodes: [],
    firstChild: null,
    lastChild: null,
    textContent: "",
    appendChild() {},
    removeChild() {},
    insertBefore() {},
    addEventListener() {},
    removeEventListener() {},
  } as unknown as HTMLElement;
}

describe("in-thread search live-tail gating", () => {
  afterEach(() => {
    useNavigationStore.setState({ searchOpen: false, primedSearch: null });
    threadProjectionStore.getState().reset();
  });

  test("activates live search tracking only when search is open with a non-empty query", () => {
    expect(isLiveSearchQueryActive(false, "")).toBe(false);
    expect(isLiveSearchQueryActive(false, "needle")).toBe(false);
    expect(isLiveSearchQueryActive(true, "")).toBe(false);
    expect(isLiveSearchQueryActive(true, "   \t\n")).toBe(false);
    expect(isLiveSearchQueryActive(true, "needle")).toBe(true);
    expect(isLiveSearchQueryActive(true, " needle ")).toBe(true);
  });

  test("keeps searchRows bound to structural rows when search is open with an empty query", () => {
    const baseSnapshot = makeStreamingSnapshot();
    const baseRows = buildTimelineRows(baseSnapshot.turns);
    const liveSnapshot: ThreadSnapshot = {
      ...baseSnapshot,
      seq: 2,
      turns: baseSnapshot.turns.map((turn) =>
        turn.id === "t-active"
          ? {
              ...turn,
              response: "streaming live delta",
              items: turn.items.map((item) =>
                item.kind === "assistant_text"
                  ? { ...item, text: "streaming live delta" }
                  : item,
              ),
            }
          : turn,
      ),
    };
    threadProjectionStore.setState({
      projections: { "thread-iso-1": makeProjection(liveSnapshot) },
      projectionOrder: ["thread-iso-1"],
    });
    useNavigationStore.setState({ searchOpen: true, primedSearch: null });

    const captured: {
      searchRows: readonly TimelineRow[] | null;
      matchCount: number;
    } = { searchRows: null, matchCount: -1 };
    renderToStaticMarkup(
      createElement(SearchHarness, {
        rows: baseRows,
        onCapture: ({ searchRows, matchCount }) => {
          captured.searchRows = searchRows;
          captured.matchCount = matchCount;
        },
      }),
    );
    expect(captured.searchRows).toBe(baseRows);
    expect(captured.matchCount).toBe(0);
  });

  test("round11: resets searchJumpNonce to 0 on clear, close, and primedSearch", async () => {
    const originalDocument = globalThis.document;
    const originalWindow = globalThis.window;
    const originalActFlag = (
      globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
    ).IS_REACT_ACT_ENVIRONMENT;
    let root: Root | null = null;
    try {
      Object.defineProperty(globalThis, "window", {
        value: {
          event: undefined,
          HTMLIFrameElement: class {},
          addEventListener() {},
          removeEventListener() {},
        },
        configurable: true,
        writable: true,
      });
      Object.defineProperty(globalThis, "document", {
        value: {
          body: {},
          activeElement: null,
          addEventListener() {},
          removeEventListener() {},
        },
        configurable: true,
        writable: true,
      });
      (
        globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
      ).IS_REACT_ACT_ENVIRONMENT = true;

      const baseRows = buildTimelineRows([
        makeTurn("t-1", "completed", "alpha match"),
        makeTurn("t-2", "completed", "beta match"),
      ]);
      useNavigationStore.setState({ searchOpen: true, primedSearch: null });
      const latest: { current: ReturnType<typeof useThreadSearch> | null } = {
        current: null,
      };
      root = createRoot(createSearchHookContainer());
      await act(async () => {
        root?.render(
          createElement(SearchNonceHarness, {
            rows: baseRows,
            onCapture: (s) => {
              latest.current = s;
            },
          }),
        );
      });

      await act(async () => {
        latest.current?.handleSearchQueryChange("alpha");
      });
      expect(latest.current?.searchJumpNonce).toBe(1);

      // Clearing query resets nonce to 0 immediately.
      await act(async () => {
        latest.current?.handleSearchQueryChange("");
      });
      expect(latest.current?.searchJumpNonce).toBe(0);

      // Closing search resets nonce to 0.
      await act(async () => {
        latest.current?.handleSearchQueryChange("alpha");
      });
      expect(latest.current?.searchJumpNonce).toBe(1);
      await act(async () => {
        useNavigationStore.setState({ searchOpen: false });
      });
      expect(latest.current?.searchJumpNonce).toBe(0);

      // Priming search for an unloaded turn resets any stale nonce to 0 instead of jumping to matches[0].
      await act(async () => {
        useNavigationStore.setState({ searchOpen: true });
      });
      await act(async () => {
        latest.current?.handleSearchQueryChange("alpha");
      });
      expect(latest.current?.searchJumpNonce).toBe(1);
      await act(async () => {
        useNavigationStore.setState({
          primedSearch: {
            turnId: "t-unloaded",
            query: "beta",
            nonce: 9,
          },
        });
      });
      expect(latest.current?.searchQuery).toBe("beta");
      expect(latest.current?.searchJumpNonce).toBe(0);

      // Once the primed turn is present, it jumps explicitly to that turn's match.
      await act(async () => {
        useNavigationStore.setState({
          primedSearch: {
            turnId: "t-2",
            query: "beta",
            nonce: 10,
          },
        });
      });
      expect(latest.current?.searchJumpNonce).toBe(1);
      const activeMatch =
        latest.current?.matches[latest.current.effectiveActiveMatchIndex];
      expect(
        activeMatch !== undefined
          ? latest.current?.searchRows[activeMatch.rowIndex]?.turnId
          : undefined,
      ).toBe("t-2");
    } finally {
      try {
        if (root) {
          await act(async () => {
            root?.unmount();
          });
        }
      } finally {
        if (originalDocument === undefined) {
          Reflect.deleteProperty(globalThis, "document");
        } else {
          Object.defineProperty(globalThis, "document", {
            value: originalDocument,
            configurable: true,
            writable: true,
          });
        }
        if (originalWindow === undefined) {
          Reflect.deleteProperty(globalThis, "window");
        } else {
          Object.defineProperty(globalThis, "window", {
            value: originalWindow,
            configurable: true,
            writable: true,
          });
        }
        (
          globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
        ).IS_REACT_ACT_ENVIRONMENT = originalActFlag;
      }
    }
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
