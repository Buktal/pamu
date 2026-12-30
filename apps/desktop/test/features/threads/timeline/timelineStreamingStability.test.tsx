/**
 * Regression tests verifying streaming render stability in long threads:
 * - `buildTimelineRows` preserves `TimelineRow` and `TurnWorkPresentation` object identity for unchanged turns.
 * - Mounted historical `TimelineTurnRow`, `UserMessageRow`, `AssistantMessageRow`, `MarkdownCodeRenderer`, and
 *   `MarkdownLink` instances record zero re-renders during live-tail `textDelta` and `turnItemDelta` frames.
 * - `reconcileMountedFrozenRows` and `getBoundingClientRect` stay idle during live-tail commits while still
 *   reconciling on container resize, typography changes, and frozen row set changes.
 */

import { afterEach, describe, expect, test } from "bun:test";
import type { Thread, ThreadSnapshot, Turn, Workspace } from "@pamu/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, createElement, Profiler, useCallback } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import {
  type InstalledMinimalDom,
  installMinimalDom,
  type MinimalElement,
} from "#test/support/minimalDom";
import { applyStreamMessage, threadProjectionStore } from "@/agent/projection";
import { TooltipProvider } from "@/components/ui/tooltip";
import { ThreadView } from "@/features/threads/ThreadView";
import { buildTimelineRows } from "@/features/threads/timeline/timelineModel";
import i18n from "@/i18n";
import { useSettingsStore } from "@/state";

function makeTurn(index: number, streaming = false): Turn {
  const id = `turn-${index}`;
  const response = streaming
    ? "Streaming start "
    : `Historical turn ${index} with inline \`src/index.ts\` and [docs](https://example.com/${index}).\n\n\`\`\`ts\nexport const n${index} = ${index};\n\`\`\``;
  return {
    id,
    kind: "standard",
    ordinal: index + 1,
    instanceId: "inst-1",
    provider: "codex",
    modelId: "gpt-5.4",
    prompt: `User prompt ${index}`,
    response,
    status: streaming ? "running" : "completed",
    permissionMode: "read_only",
    attachments: [],
    references: [],
    error: null,
    items: streaming
      ? [
          {
            kind: "reasoning",
            id: `reason-${id}-0`,
            text: "Thinking ",
            truncated: false,
            hasMoreDetail: false,
            createdAt: 1000 + index,
            completedAt: null,
          },
          {
            kind: "assistant_text",
            id: `text-${id}-0`,
            text: response,
            createdAt: 1000 + index,
          },
        ]
      : [
          {
            kind: "assistant_text",
            id: `text-${id}-0`,
            text: response,
            createdAt: 1000 + index,
          },
        ],
    failure: null,
    checkpoint: null,
    startedAt: 1000 + index,
    completedAt: streaming ? null : 1100 + index,
    skills: [],
  };
}

function makeThread(id: string): Thread {
  return {
    id,
    workspaceId: "ws-1",
    title: "Streaming stability thread",
    isTitleLocked: false,
    provider: {
      provider: "codex",
      model: "gpt-5.4",
      reasoningEffort: "medium",
    },
    instanceId: "inst-1",
    instanceDisplayName: "Codex",
    instanceAccentColor: null,
    instanceDeleted: false,
    nativeSessionId: "sess-1",
    permissionMode: "read_only",
    modelId: "gpt-5.4",
    reasoningEffort: "medium",
    createdAt: 1000,
    updatedAt: 2000,
    archivedAt: null,
    importedAt: null,
    importOrigin: null,
    worktreePath: null,
    worktreeBranch: null,
    worktreeManaged: false,
    worktreeStatus: null,
  } as unknown as Thread;
}

function makeWorkspace(): Workspace {
  return {
    id: "ws-1",
    name: "pamu",
    path: "/app/pamu",
    available: true,
    isGitRepo: true,
    createdAt: 1000,
    updatedAt: 2000,
  } as unknown as Workspace;
}

interface ReactFiberLike {
  tag?: number;
  type?: unknown;
  memoizedProps?: Record<string, unknown>;
  actualStartTime?: number;
  child?: ReactFiberLike | null;
  sibling?: ReactFiberLike | null;
  alternate?: { child?: ReactFiberLike | null } | null;
}

function getFiberName(fiber: ReactFiberLike): string | null {
  const fiberType = fiber.type as
    | ((...args: unknown[]) => unknown)
    | {
        displayName?: string;
        name?: string;
        type?: { displayName?: string; name?: string };
      }
    | null
    | undefined;
  if (!fiberType) return null;
  if (typeof fiberType === "function") return fiberType.name || null;
  if (typeof fiberType === "object") {
    return (
      fiberType.displayName ??
      fiberType.name ??
      fiberType.type?.displayName ??
      fiberType.type?.name ??
      null
    );
  }
  return null;
}

// Tracks actual React body renders (excluding memo bailouts) for historical timeline components.
function createHistoricalRenderTracker(
  container: MinimalElement,
  liveTailTurnId: string,
) {
  const fiberLastStartTime = new WeakMap<object, number>();
  const counts: Record<string, number> = {
    TimelineTurnRow: 0,
    UserMessageRow: 0,
    AssistantMessageRow: 0,
    MarkdownCodeRenderer: 0,
    MarkdownLink: 0,
  };

  const walk = (
    fiber: ReactFiberLike | null | undefined,
    insideHistoricalRow: boolean,
    record: boolean,
  ): void => {
    if (!fiber) return;
    const name = getFiberName(fiber);
    let isHistorical = insideHistoricalRow;
    if (name === "TimelineTurnRow") {
      const row = fiber.memoizedProps?.row as { turnId?: string } | undefined;
      isHistorical = row?.turnId !== liveTailTurnId;
    }
    // Skip MemoComponent shell (tag 14). For SimpleMemoComponent (tag 15), bailout reuses child fiber.
    if (isHistorical && name && name in counts && fiber.tag !== 14) {
      const startTime = fiber.actualStartTime ?? -1;
      const prevTime =
        fiberLastStartTime.get(fiber) ??
        (fiber.alternate ? fiberLastStartTime.get(fiber.alternate) : undefined);
      const bailedOut =
        fiber.tag === 15 &&
        fiber.alternate != null &&
        fiber.child === fiber.alternate.child;
      if (startTime >= 0 && startTime !== prevTime) {
        fiberLastStartTime.set(fiber, startTime);
        if (fiber.alternate) fiberLastStartTime.set(fiber.alternate, startTime);
        if (record && !bailedOut) {
          counts[name] += 1;
        }
      }
    }
    walk(fiber.child, isHistorical, record);
    walk(fiber.sibling, insideHistoricalRow, record);
  };

  const scan = (record: boolean) => {
    const key = Object.keys(container).find((k) =>
      k.startsWith("__reactContainer$"),
    );
    if (!key) return;
    const hostRoot = (
      container as unknown as Record<
        string,
        { stateNode?: { current?: ReactFiberLike } }
      >
    )[key];
    walk(hostRoot?.stateNode?.current, false, record);
  };

  return {
    seed: () => scan(false),
    capture: () => scan(true),
    counts,
  };
}

function ThreadBenchHarness({
  queryClient,
  thread,
  workspace,
  onProfilerRender,
}: {
  queryClient: QueryClient;
  thread: Thread;
  workspace: Workspace;
  onProfilerRender: (phase: string, actualDuration: number) => void;
}) {
  const onRelocate = useCallback(async () => null, []);
  return createElement(
    QueryClientProvider,
    { client: queryClient },
    createElement(
      I18nextProvider,
      { i18n },
      createElement(
        TooltipProvider,
        null,
        createElement(
          Profiler,
          {
            id: "ThreadView",
            onRender: (_id, phase, actualDuration) => {
              onProfilerRender(phase, actualDuration);
            },
          },
          createElement(ThreadView, {
            thread,
            workspace,
            onRelocateWorkspace: onRelocate,
          }),
        ),
      ),
    ),
  );
}

describe("timeline streaming stability and memoization", () => {
  let dom: InstalledMinimalDom | null = null;
  let root: Root | null = null;
  const initialUiFontSize = useSettingsStore.getState().settings.uiFontSize;
  const initialCodeFontSize = useSettingsStore.getState().settings.codeFontSize;

  afterEach(async () => {
    if (root) {
      const currentRoot = root;
      root = null;
      await act(async () => {
        currentRoot.unmount();
      });
    }
    if (dom) {
      dom.restore();
      dom = null;
    }
    threadProjectionStore.setState({ projections: {} });
    useSettingsStore.setState((state) => ({
      settings: {
        ...state.settings,
        uiFontSize: initialUiFontSize,
        codeFontSize: initialCodeFontSize,
      },
    }));
  });

  test("buildTimelineRows preserves TimelineRow and TurnWorkPresentation identity for unchanged turns", () => {
    const historical0 = makeTurn(0, false);
    const historical1 = {
      ...makeTurn(1, false),
      status: "failed" as const,
      error: "boom",
    };
    const activeTurn = makeTurn(2, true);

    const firstRows = buildTimelineRows([historical0, historical1, activeTurn]);
    const updatedActiveTurn: Turn = {
      ...activeTurn,
      response: `${activeTurn.response}delta`,
      items: activeTurn.items.map((item) =>
        item.kind === "assistant_text"
          ? { ...item, text: `${item.text}delta` }
          : item,
      ),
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

    // Changing canRetry (when failed turn becomes latest) invalidates that turn while preserving presentation.
    const latestFailedRows = buildTimelineRows([historical0, historical1]);
    expect(latestFailedRows[0]).toBe(firstRows[0]);
    expect(latestFailedRows[1]).not.toBe(firstRows[1]);
    expect(latestFailedRows[1]?.canRetry).toBe(true);
    expect(latestFailedRows[1]?.presentation).toBe(firstRows[1]?.presentation);

    // Changing pendingInteractionTurnId invalidates only the affected turn.
    const withPendingRows = buildTimelineRows(
      [historical0, historical1],
      historical0.id,
    );
    expect(withPendingRows[0]).not.toBe(latestFailedRows[0]);
    expect(withPendingRows[0]?.hasPendingInteraction).toBe(true);
    expect(withPendingRows[1]).toBe(latestFailedRows[1]);
  });

  test("skips historical row re-renders and frozen-row reflows during 60 streaming frames, while reconciling on resize, font, and frozen-row changes", async () => {
    dom = installMinimalDom();
    const thread = makeThread("stability-thread-1");
    const workspace = makeWorkspace();
    const turns: Turn[] = [];
    for (let i = 0; i < 49; i += 1) {
      turns.push(makeTurn(i, false));
    }
    turns.push(makeTurn(49, true));

    let snapshot = {
      seq: 1,
      thread,
      turns,
      totalTurnCount: 50,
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

    threadProjectionStore.setState({
      projections: {
        [thread.id]: {
          threadId: thread.id,
          status: "live",
          error: null,
          snapshot,
          hasNewerHistory: false,
          loadingOlder: false,
          loadingNewer: false,
          historyError: null,
          anchoredTurnId: null,
          anchorNonce: 0,
          gapRecoveries: 0,
          itemDetails: {},
          itemDetailOrder: [],
          newerCursor: null,
        },
      },
    });

    const container = dom.document.createElement("div");
    dom.document.body.appendChild(container);
    root = createRoot(container as unknown as Element);

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, enabled: false } },
    });
    let commitCount = 0;
    let totalCommitDurationMs = 0;
    let measuring = false;

    await act(async () => {
      root?.render(
        createElement(ThreadBenchHarness, {
          queryClient,
          thread,
          workspace,
          onProfilerRender: (phase, actualDuration) => {
            if (measuring && phase === "update") {
              commitCount += 1;
              totalCommitDurationMs += actualDuration;
            }
          },
        }),
      );
    });
    // Allow async Shiki highlighting on initial mount to settle before streaming begins.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 1500));
    });

    const frozenContainer = dom.document.querySelector(
      '[data-testid="timeline-frozen-history"]',
    );
    expect(frozenContainer).not.toBeNull();
    const mountedFrozenCount =
      frozenContainer?.querySelectorAll(":scope > [data-index]").length ?? 0;
    expect(mountedFrozenCount).toBeGreaterThan(0);

    const tracker = createHistoricalRenderTracker(container, "turn-49");
    tracker.seed();
    dom.metrics.reset();
    measuring = true;

    // Stream 60 consecutive deltas (50 textDelta + 10 turnItemDelta) into the live tail turn.
    for (let frame = 0; frame < 60; frame += 1) {
      const change =
        frame % 6 === 0
          ? {
              type: "turnItemDelta" as const,
              turnId: "turn-49",
              itemId: "reason-turn-49-0",
              field: "reasoning_text" as const,
              text: `step-${frame} `,
              replace: false,
              truncated: false,
              spans: [],
            }
          : {
              type: "textDelta" as const,
              turnId: "turn-49",
              itemId: "text-turn-49-0",
              text: `chunk-${frame} `,
            };
      const result = applyStreamMessage(snapshot, {
        type: "event",
        seq: snapshot.seq + 1,
        change,
      });
      expect(result.kind).toBe("applied");
      if (result.kind !== "applied") break;
      snapshot = result.snapshot;
      await act(async () => {
        threadProjectionStore.setState((state) => {
          const existing = state.projections[thread.id];
          if (!existing) return state;
          return {
            projections: {
              ...state.projections,
              [thread.id]: {
                ...existing,
                snapshot,
              },
            },
          };
        });
      });
      tracker.capture();
    }

    measuring = false;
    expect(commitCount).toBeGreaterThanOrEqual(60);
    expect(totalCommitDurationMs).toBeGreaterThan(0);

    // Zero redundant historical renders across all 60 streaming frames.
    expect(tracker.counts).toEqual({
      TimelineTurnRow: 0,
      UserMessageRow: 0,
      AssistantMessageRow: 0,
      MarkdownCodeRenderer: 0,
      MarkdownLink: 0,
    });

    // Zero redundant frozen-row layout reconciliations or getBoundingClientRect reads during streaming.
    expect(dom.metrics.frozenRowQueryCalls).toBe(0);
    expect(dom.metrics.getBoundingClientRectCalls).toBe(0);

    // 1) Container width resize MUST still trigger frozen-row reconciliation.
    const scrollContainer = dom.document.querySelector(
      '[data-testid="conversation-timeline"]',
    );
    expect(scrollContainer).not.toBeNull();
    dom.metrics.reset();
    await act(async () => {
      if (scrollContainer) {
        dom?.triggerResize(scrollContainer, 740);
      }
    });
    expect(dom.metrics.frozenRowQueryCalls).toBeGreaterThan(0);
    expect(dom.metrics.getBoundingClientRectCalls).toBeGreaterThan(0);

    // 2) Typography (uiFontSize / codeFontSize) change MUST still trigger frozen-row reconciliation.
    dom.metrics.reset();
    await act(async () => {
      useSettingsStore.setState((state) => ({
        settings: {
          ...state.settings,
          uiFontSize: state.settings.uiFontSize + 2,
        },
      }));
    });
    expect(dom.metrics.frozenRowQueryCalls).toBeGreaterThan(0);
    expect(dom.metrics.getBoundingClientRectCalls).toBeGreaterThan(0);

    // 3) Freezing the active turn (changing frozenRowKeys) MUST still trigger frozen-row reconciliation.
    dom.metrics.reset();
    const completedResult = applyStreamMessage(snapshot, {
      type: "event",
      seq: snapshot.seq + 1,
      change: {
        type: "turnState",
        turnId: "turn-49",
        status: "completed",
        error: null,
        failure: null,
        completedAt: 9999,
      },
    });
    expect(completedResult.kind).toBe("applied");
    if (completedResult.kind === "applied") {
      snapshot = completedResult.snapshot;
      await act(async () => {
        threadProjectionStore.setState((state) => {
          const existing = state.projections[thread.id];
          if (!existing) return state;
          return {
            projections: {
              ...state.projections,
              [thread.id]: {
                ...existing,
                snapshot,
              },
            },
          };
        });
      });
    }
    expect(dom.metrics.frozenRowQueryCalls).toBeGreaterThan(0);
    expect(dom.metrics.getBoundingClientRectCalls).toBeGreaterThan(0);
  }, 20_000);
});
