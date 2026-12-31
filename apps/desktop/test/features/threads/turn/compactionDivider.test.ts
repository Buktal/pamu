/**
 * Behavior tests for timeline compaction rendering, multi-turn live tail partitioning,
 * separated active standard/compaction projection, horizontal CompactionDivider states,
 * default-collapsed expandable summary panel, and inline auto-compaction thinking suppression.
 */
import { afterEach, describe, expect, test } from "bun:test";
import type { Thread, ThreadSnapshot, Turn, TurnItem } from "@pamu/contracts";
import { LRUCache } from "lru-cache";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { CommandFailure } from "@/agent/errors";
import {
  getActiveCompactionTurn,
  getActiveStandardTurn,
  hasActiveCompaction,
} from "@/agent/projection";
import { TooltipProvider } from "@/components/ui/tooltip";
import {
  type CompactionCancelLatchEntry,
  executeCompactionCancellation,
} from "@/features/threads/submission/useThreadSubmissionHandlers";
import { threadViewMemory } from "@/features/threads/threadViewMemory";
import {
  buildTimelineRows,
  partitionTimelineRows,
} from "@/features/threads/timeline/timelineModel";
import {
  CompactionDivider,
  type CompactionTurnItem,
  compactionDisclosureKey,
  isCompactionNoop,
} from "@/features/threads/turn/CompactionDivider";
import { AssistantMessageRow } from "@/features/threads/turn/TurnMessageRows";
import { buildTurnWorkPresentation } from "@/features/threads/turn/turnWorkModel";
import i18n from "@/i18n";

// Builds a minimal Thread fixture for projection helper assertions.
function makeThread(overrides: Partial<Thread> = {}): Thread {
  return {
    id: "th-1",
    workspaceId: "ws-1",
    workspace: "/repo",
    worktreePath: null,
    worktreeBranch: null,
    executionRootAvailable: true,
    provider: {
      provider: "claude",
      instanceId: "claude-default",
      executablePath: null,
      serverUrl: null,
      providerConfig: null,
    },
    instanceId: "claude-default",
    instanceDisplayName: "Claude",
    instanceAccentColor: null,
    instanceDeleted: false,
    title: "Compaction thread",
    isTitleLocked: false,
    nativeSessionId: "sess-1",
    forkedFromThreadId: null,
    forkedFromTurnId: null,
    forkedFromTurnOrdinal: null,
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
    createdAt: 1000,
    updatedAt: 2000,
    ...overrides,
  };
}

// Builds a minimal Turn fixture with sensible session-operation defaults.
function makeTurn(overrides: Partial<Turn> = {}): Turn {
  return {
    id: "turn-1",
    kind: "standard",
    ordinal: 1,
    instanceId: "claude-default",
    provider: "claude",
    modelId: null,
    prompt: "Explain architecture",
    response: "Done.",
    status: "completed",
    permissionMode: "ask",
    attachments: [],
    references: [],
    error: null,
    items: [],
    failure: null,
    checkpoint: null,
    startedAt: 1000,
    completedAt: 2000,
    skills: [],
    ...overrides,
  };
}

// Builds a structured compaction TurnItem fixture.
function makeCompactionItem(
  overrides: Partial<CompactionTurnItem> = {},
): CompactionTurnItem {
  return {
    kind: "compaction",
    id: "cmp-1",
    trigger: "manual",
    status: "completed",
    summary: null,
    tokensBefore: 120_000,
    tokensAfter: 24_000,
    customInstructions: null,
    error: null,
    createdAt: 3000,
    completedAt: 4000,
    ...overrides,
  };
}

// Builds a minimal ThreadSnapshot fixture from a list of turns.
function makeSnapshot(turns: Turn[]): ThreadSnapshot {
  return {
    thread: makeThread(),
    seq: 1,
    turns,
    requests: [],
    plan: null,
    capabilities: null,
    notices: [],
    olderCursor: null,
    hasMoreHistory: false,
    totalTurnCount: turns.length,
    compactionStarting: false,
    queuedFollowups: [],
    followupPauseReason: null,
    pendingImmediateFollowupId: null,
  };
}

// Renders a React element inside I18nextProvider and TooltipProvider in the requested locale.
async function renderInLocale(
  locale: "zh-CN" | "en-US",
  node: ReturnType<typeof createElement>,
): Promise<string> {
  await i18n.changeLanguage(locale);
  return renderToStaticMarkup(
    createElement(
      I18nextProvider,
      { i18n },
      createElement(TooltipProvider, null, node),
    ),
  );
}

afterEach(async () => {
  threadViewMemory.clearThread("th-1");
  await i18n.changeLanguage("zh-CN");
});

describe("timeline rows, live tail partitioning, and active turn projection", () => {
  test("omits user bubble row for dedicated compaction turns and places contiguous active tail turns in liveTailRows", () => {
    const completed = makeTurn({ id: "t-1", ordinal: 1, status: "completed" });
    const runningStandard = makeTurn({
      id: "t-2",
      ordinal: 2,
      status: "running",
      response: "streaming",
      completedAt: null,
    });
    const queuedCompaction = makeTurn({
      id: "t-3",
      kind: "compaction",
      ordinal: 3,
      prompt: "",
      response: "",
      status: "starting",
      items: [makeCompactionItem({ status: "queued" })],
      completedAt: null,
    });

    const rows = buildTimelineRows([
      completed,
      runningStandard,
      queuedCompaction,
    ]);
    // One virtual row per turn; compaction turns hide the user prompt bubble.
    expect(rows.map((r) => `${r.turnId}:${r.showUserRow}`)).toEqual([
      "t-1:true",
      "t-2:true",
      "t-3:false",
    ]);

    const { frozenRows, liveTailRows } = partitionTimelineRows(rows);
    expect(frozenRows.map((r) => r.turnId)).toEqual(["t-1"]);
    expect(liveTailRows.map((entry) => entry.row.turnId)).toEqual([
      "t-2",
      "t-3",
    ]);
  });

  test("separates active standard turn from active or queued compaction turn", () => {
    const runningStandard = makeTurn({
      id: "t-std",
      status: "running",
      completedAt: null,
    });
    const queuedCompaction = makeTurn({
      id: "t-cmp",
      kind: "compaction",
      status: "starting",
      prompt: "",
      response: "",
      items: [makeCompactionItem({ status: "queued" })],
      completedAt: null,
    });
    const snapshot = makeSnapshot([runningStandard, queuedCompaction]);

    expect(getActiveStandardTurn(snapshot)?.id).toBe("t-std");
    expect(getActiveCompactionTurn(snapshot)?.id).toBe("t-cmp");
    expect(hasActiveCompaction(snapshot)).toBe(true);

    const inlineAutoTurn = makeTurn({
      id: "t-auto",
      status: "running",
      items: [
        makeCompactionItem({
          trigger: "auto",
          status: "running",
          completedAt: null,
        }),
      ],
      completedAt: null,
    });
    const autoSnapshot = makeSnapshot([inlineAutoTurn]);
    expect(getActiveStandardTurn(autoSnapshot)?.id).toBe("t-auto");
    expect(getActiveCompactionTurn(autoSnapshot)).toBeNull();
    expect(hasActiveCompaction(autoSnapshot)).toBe(true);
  });
});

describe("CompactionDivider and AssistantMessageRow compaction rendering", () => {
  test("renders running shimmer with inline cancel button and suppresses generic thinking or empty notice", async () => {
    const compactionTurn = makeTurn({
      id: "turn-cmp-run",
      kind: "compaction",
      prompt: "",
      response: "",
      status: "running",
      items: [
        makeCompactionItem({
          status: "running",
          tokensAfter: null,
          completedAt: null,
        }),
      ],
      completedAt: null,
    });

    const html = await renderInLocale(
      "zh-CN",
      createElement(AssistantMessageRow, {
        threadId: "th-1",
        turn: compactionTurn,
        matches: [],
        activeMatchIndex: -1,
        hasPendingInteraction: false,
        canRetry: false,
        retryDisabled: false,
        onRetryTurn: () => {},
        onCancelCompaction: () => {},
      }),
    );

    expect(html).toContain('data-testid="compaction-divider"');
    expect(html).toContain("pamu-shimmer-text");
    expect(html).toContain("正在压缩上下文");
    expect(html).toContain('data-testid="compaction-cancel-button"');
    expect(html).not.toContain('data-testid="turn-empty-response"');
  });

  test("renders completed summary collapsed by default and expands when toggled in threadViewMemory", async () => {
    const item = makeCompactionItem({
      id: "cmp-summary",
      status: "completed",
      summary: "## Key Decisions\n\nKeep Rust single-source contracts.",
      tokensBefore: 120_000,
      tokensAfter: 24_000,
    });

    const collapsedHtml = await renderInLocale(
      "en-US",
      createElement(CompactionDivider, {
        threadId: "th-1",
        turnId: "turn-cmp",
        item,
      }),
    );
    expect(collapsedHtml).toContain("Context compacted");
    expect(collapsedHtml).toContain("120k → 24k");
    expect(collapsedHtml).toContain('data-testid="compaction-summary-toggle"');
    expect(collapsedHtml).toContain('aria-expanded="false"');
    expect(collapsedHtml).not.toContain(
      'data-testid="compaction-summary-panel"',
    );

    threadViewMemory.setDisclosureExpanded(
      "th-1",
      compactionDisclosureKey("turn-cmp", "cmp-summary"),
      true,
    );
    const expandedHtml = await renderInLocale(
      "en-US",
      createElement(CompactionDivider, {
        threadId: "th-1",
        turnId: "turn-cmp",
        item,
      }),
    );
    expect(expandedHtml).toContain('aria-expanded="true"');
    expect(expandedHtml).toContain('data-testid="compaction-summary-panel"');
    expect(expandedHtml).toContain("Keep Rust single-source contracts.");
  });

  test("differentiates auto, no-op, cancelled, and failed terminal divider states", async () => {
    const noopItem = makeCompactionItem({
      summary: "Nothing to compact",
      tokensBefore: 1000,
      tokensAfter: 1000,
    });
    expect(isCompactionNoop(noopItem)).toBe(true);

    const noopHtml = await renderInLocale(
      "zh-CN",
      createElement(CompactionDivider, {
        threadId: "th-1",
        turnId: "t-noop",
        item: noopItem,
      }),
    );
    expect(noopHtml).toContain("上下文无需压缩");
    expect(noopHtml).not.toContain('data-testid="compaction-summary-toggle"');

    const autoHtml = await renderInLocale(
      "zh-CN",
      createElement(CompactionDivider, {
        threadId: "th-1",
        turnId: "t-auto",
        item: makeCompactionItem({ trigger: "auto", summary: null }),
      }),
    );
    expect(autoHtml).toContain("已自动压缩上下文");

    const cancelledHtml = await renderInLocale(
      "zh-CN",
      createElement(CompactionDivider, {
        threadId: "th-1",
        turnId: "t-cancel",
        item: makeCompactionItem({ status: "cancelled" }),
      }),
    );
    expect(cancelledHtml).toContain("已取消上下文压缩");

    const failedHtml = await renderInLocale(
      "zh-CN",
      createElement(CompactionDivider, {
        threadId: "th-1",
        turnId: "t-fail",
        item: makeCompactionItem({
          status: "failed",
          error: "Compaction timed out after 180s",
        }),
      }),
    );
    expect(failedHtml).toContain("上下文压缩失败");
    expect(failedHtml).toContain('data-testid="compaction-error-detail"');
    expect(failedHtml).toContain("Compaction timed out after 180s");
  });

  test("inline auto-compaction suppresses duplicate bottom thinking hint and keeps work-item counts clean", () => {
    const runningAutoItem: TurnItem = makeCompactionItem({
      trigger: "auto",
      status: "running",
      completedAt: null,
    });
    const turn = makeTurn({
      id: "t-inline-auto",
      status: "running",
      response: "",
      items: [runningAutoItem],
      completedAt: null,
    });
    const presentation = buildTurnWorkPresentation(turn);
    expect(presentation.segments).toHaveLength(1);
    expect(presentation.segments[0]?.kind).toBe("compaction");
    expect(presentation.workFold).toBeNull();
    expect(presentation.hasActiveRunningWork).toBe(true);
  });

  test("renders stable cancelling state for stopping compaction turns without inserting a spinner inside the cancel button", async () => {
    const stoppingTurn = makeTurn({
      id: "turn-cmp-stopping",
      kind: "compaction",
      prompt: "",
      response: "",
      status: "stopping",
      items: [
        makeCompactionItem({
          status: "running",
          tokensAfter: null,
          completedAt: null,
        }),
      ],
      completedAt: null,
    });

    const zhHtml = await renderInLocale(
      "zh-CN",
      createElement(AssistantMessageRow, {
        threadId: "th-1",
        turn: stoppingTurn,
        matches: [],
        activeMatchIndex: -1,
        hasPendingInteraction: false,
        canRetry: false,
        retryDisabled: false,
        onRetryTurn: () => {},
        cancellingCompaction: false,
        onCancelCompaction: () => {},
      }),
    );

    expect(zhHtml).toContain('data-compaction-cancelling="true"');
    expect(zhHtml).toContain("正在取消上下文压缩…");
    expect(zhHtml).not.toContain("pamu-shimmer-text");
    expect(zhHtml).toContain('data-testid="compaction-cancel-button"');
    expect(zhHtml).toContain("disabled");
    const cancelBtnMatch = zhHtml.match(
      /data-testid="compaction-cancel-button"[^>]*>([\s\S]*?)<\/button>/,
    );
    expect(cancelBtnMatch?.[1]).toBe("<span>取消</span>");

    const enHtml = await renderInLocale(
      "en-US",
      createElement(AssistantMessageRow, {
        threadId: "th-1",
        turn: stoppingTurn,
        matches: [],
        activeMatchIndex: -1,
        hasPendingInteraction: false,
        canRetry: false,
        retryDisabled: false,
        onRetryTurn: () => {},
        cancellingCompaction: false,
        onCancelCompaction: () => {},
      }),
    );
    expect(enHtml).toContain("Cancelling context compaction…");
  });

  test("propagates stopping turn status to inline auto-compaction divider", async () => {
    const stoppingStandardTurn = makeTurn({
      id: "turn-inline-stopping",
      kind: "standard",
      status: "stopping",
      response: "",
      items: [
        makeCompactionItem({
          trigger: "auto",
          status: "running",
          completedAt: null,
        }),
      ],
      completedAt: null,
    });

    const html = await renderInLocale(
      "zh-CN",
      createElement(AssistantMessageRow, {
        threadId: "th-1",
        turn: stoppingStandardTurn,
        matches: [],
        activeMatchIndex: -1,
        hasPendingInteraction: false,
        canRetry: false,
        retryDisabled: false,
        onRetryTurn: () => {},
        cancellingCompaction: false,
        onCancelCompaction: () => {},
      }),
    );

    expect(html).toContain('data-compaction-cancelling="true"');
    expect(html).toContain("正在取消上下文压缩…");
  });
});

describe("executeCompactionCancellation latching and error recovery", () => {
  test("latches cancelling state after IPC resolves and suppresses duplicate cancel clicks", async () => {
    const latchesRef = {
      current: new LRUCache<string, CompactionCancelLatchEntry>({ max: 20 }),
    };
    const cancellingUpdates: Array<string | null> = [];
    const errors: Array<string | null> = [];
    let cancelCalls = 0;

    const first = await executeCompactionCancellation({
      threadId: "th-1",
      projectedThreadId: "th-1",
      compactionKey: "cmp-1",
      exitSettling: false,
      isCompactionStopping: false,
      latchesRef,
      onCancellingChange: (next) => cancellingUpdates.push(next),
      setThreadSendError: (_id, msg) => errors.push(msg),
      cancelCompaction: async () => {
        cancelCalls += 1;
      },
      syncThreadSnapshot: async () => {},
      fallbackError: "Interrupt failed",
    });

    expect(first).toBe(true);
    expect(cancelCalls).toBe(1);
    expect(latchesRef.current.get("th-1")).toEqual({
      inFlight: false,
      compactionKey: "cmp-1",
      startingPhase: false,
    });
    expect(cancellingUpdates).toEqual(["th-1"]);
    expect(errors).toEqual([null]);

    // A second click for the same compaction is suppressed without firing another IPC call.
    const second = await executeCompactionCancellation({
      threadId: "th-1",
      projectedThreadId: "th-1",
      compactionKey: "cmp-1",
      exitSettling: false,
      isCompactionStopping: false,
      latchesRef,
      onCancellingChange: (next) => cancellingUpdates.push(next),
      setThreadSendError: (_id, msg) => errors.push(msg),
      cancelCompaction: async () => {
        cancelCalls += 1;
      },
      syncThreadSnapshot: async () => {},
      fallbackError: "Interrupt failed",
    });

    expect(second).toBe(false);
    expect(cancelCalls).toBe(1);

    // A back-to-back new compaction key is allowed cleanly without requiring an intermediate idle tick.
    const nextCompaction = await executeCompactionCancellation({
      threadId: "th-1",
      projectedThreadId: "th-1",
      compactionKey: "cmp-2",
      exitSettling: false,
      isCompactionStopping: false,
      latchesRef,
      onCancellingChange: (next) => cancellingUpdates.push(next),
      setThreadSendError: (_id, msg) => errors.push(msg),
      cancelCompaction: async () => {
        cancelCalls += 1;
      },
      syncThreadSnapshot: async () => {},
      fallbackError: "Interrupt failed",
    });
    expect(nextCompaction).toBe(true);
    expect(cancelCalls).toBe(2);
  });

  test("isolates in-flight cancels across threads so Thread A never blocks Thread B", async () => {
    const latchesRef = {
      current: new LRUCache<string, CompactionCancelLatchEntry>({ max: 20 }),
    };
    let resolveFirst!: () => void;
    const firstPromise = executeCompactionCancellation({
      threadId: "th-a",
      projectedThreadId: "th-a",
      compactionKey: "cmp-a",
      exitSettling: false,
      isCompactionStopping: false,
      latchesRef,
      onCancellingChange: () => {},
      setThreadSendError: () => {},
      cancelCompaction: () =>
        new Promise<void>((resolve) => {
          resolveFirst = resolve;
        }),
      syncThreadSnapshot: async () => {},
      fallbackError: "Interrupt failed",
    });

    const second = await executeCompactionCancellation({
      threadId: "th-b",
      projectedThreadId: "th-b",
      compactionKey: "cmp-b",
      exitSettling: false,
      isCompactionStopping: false,
      latchesRef,
      onCancellingChange: () => {},
      setThreadSendError: () => {},
      cancelCompaction: async () => {},
      syncThreadSnapshot: async () => {},
      fallbackError: "Interrupt failed",
    });

    expect(second).toBe(true);
    resolveFirst();
    expect(await firstPromise).toBe(true);
  });

  test("suppresses cancel when backend already reports isCompactionStopping", async () => {
    let cancelCalls = 0;
    const result = await executeCompactionCancellation({
      threadId: "th-1",
      projectedThreadId: "th-1",
      compactionKey: "cmp-1",
      exitSettling: false,
      isCompactionStopping: true,
      latchesRef: {
        current: new LRUCache<string, CompactionCancelLatchEntry>({ max: 20 }),
      },
      onCancellingChange: () => {},
      setThreadSendError: () => {},
      cancelCompaction: async () => {
        cancelCalls += 1;
      },
      syncThreadSnapshot: async () => {},
      fallbackError: "Interrupt failed",
    });

    expect(result).toBe(false);
    expect(cancelCalls).toBe(0);
  });

  test("clears latch and surfaces error on IPC failure, or syncs target thread snapshot on turn_not_active", async () => {
    const latchesRef = {
      current: new LRUCache<string, CompactionCancelLatchEntry>({ max: 20 }),
    };
    const cancellingUpdates: Array<string | null> = [];
    const errors: Array<string | null> = [];
    const syncedThreadIds: string[] = [];

    const failed = await executeCompactionCancellation({
      threadId: "th-1",
      projectedThreadId: "th-1",
      compactionKey: "cmp-1",
      exitSettling: false,
      isCompactionStopping: false,
      latchesRef,
      onCancellingChange: (next) => cancellingUpdates.push(next),
      setThreadSendError: (_id, msg) => errors.push(msg),
      cancelCompaction: async () => {
        throw new Error("IPC timeout");
      },
      syncThreadSnapshot: async (id) => {
        syncedThreadIds.push(id);
      },
      fallbackError: "Interrupt failed",
    });

    expect(failed).toBe(false);
    expect(latchesRef.current.has("th-1")).toBe(false);
    expect(cancellingUpdates).toEqual(["th-1", null]);
    expect(errors).toEqual([null, "IPC timeout"]);
    expect(syncedThreadIds).toEqual([]);

    const notActive = await executeCompactionCancellation({
      threadId: "th-target",
      projectedThreadId: "th-target",
      compactionKey: "cmp-2",
      exitSettling: false,
      isCompactionStopping: false,
      latchesRef,
      onCancellingChange: (next) => cancellingUpdates.push(next),
      setThreadSendError: (_id, msg) => errors.push(msg),
      cancelCompaction: async () => {
        throw new CommandFailure({
          code: "turn_not_active",
          detail: "Turn is not active",
        });
      },
      syncThreadSnapshot: async (id) => {
        syncedThreadIds.push(id);
      },
      fallbackError: "Interrupt failed",
    });

    expect(notActive).toBe(false);
    expect(latchesRef.current.has("th-target")).toBe(false);
    expect(syncedThreadIds).toEqual(["th-target"]);
  });

  test("clears latch immediately when compaction settles to idle while cancel IPC is in flight", async () => {
    const latchesRef = {
      current: new LRUCache<string, CompactionCancelLatchEntry>({ max: 20 }),
    };
    const cancellingUpdates: Array<string | null> = [];
    let resolveCancel!: () => void;
    let currentState: "running" | "idle" = "running";

    const cancelPromise = executeCompactionCancellation({
      threadId: "th-idle-race",
      projectedThreadId: "th-idle-race",
      compactionKey: "cmp-race",
      exitSettling: false,
      isCompactionStopping: false,
      latchesRef,
      getLatestCompaction: () => ({
        compactionState: currentState,
        compactionKey: currentState === "idle" ? null : "cmp-race",
      }),
      onCancellingChange: (next) => cancellingUpdates.push(next),
      setThreadSendError: () => {},
      cancelCompaction: () =>
        new Promise<void>((resolve) => {
          resolveCancel = resolve;
        }),
      syncThreadSnapshot: async () => {},
      fallbackError: "Interrupt failed",
    });

    expect(latchesRef.current.has("th-idle-race")).toBe(true);
    currentState = "idle";
    resolveCancel();
    expect(await cancelPromise).toBe(true);
    expect(latchesRef.current.has("th-idle-race")).toBe(false);
    expect(cancellingUpdates).toEqual(["th-idle-race", null]);
  });

  test("round12: preserves latch while hydrating (undefined) and clears on projection eviction (null)", async () => {
    const latchesRef = {
      current: new LRUCache<string, CompactionCancelLatchEntry>({ max: 20 }),
    };
    let resolveCancel!: () => void;
    let latestState:
      | { compactionState: "running" | "idle"; compactionKey: string | null }
      | null
      | undefined = {
      compactionState: "running",
      compactionKey: "cmp-hydrate",
    };

    const hydratingPromise = executeCompactionCancellation({
      threadId: "th-hydrate",
      projectedThreadId: "th-hydrate",
      compactionKey: "cmp-hydrate",
      exitSettling: false,
      isCompactionStopping: false,
      latchesRef,
      getLatestCompaction: () => latestState,
      onCancellingChange: () => {},
      setThreadSendError: () => {},
      cancelCompaction: () =>
        new Promise<void>((resolve) => {
          resolveCancel = resolve;
        }),
      syncThreadSnapshot: async () => {},
      fallbackError: "Interrupt failed",
    });

    latestState = undefined;
    resolveCancel();
    expect(await hydratingPromise).toBe(true);
    expect(latchesRef.current.has("th-hydrate")).toBe(true);

    let resolveEvict!: () => void;
    latestState = {
      compactionState: "running",
      compactionKey: "cmp-evict",
    };
    const evictPromise = executeCompactionCancellation({
      threadId: "th-evict",
      projectedThreadId: "th-evict",
      compactionKey: "cmp-evict",
      exitSettling: false,
      isCompactionStopping: false,
      latchesRef,
      getLatestCompaction: () => latestState,
      onCancellingChange: () => {},
      setThreadSendError: () => {},
      cancelCompaction: () =>
        new Promise<void>((resolve) => {
          resolveEvict = resolve;
        }),
      syncThreadSnapshot: async () => {},
      fallbackError: "Interrupt failed",
    });

    latestState = null;
    resolveEvict();
    expect(await evictPromise).toBe(true);
    expect(latchesRef.current.has("th-evict")).toBe(false);
  });
});
