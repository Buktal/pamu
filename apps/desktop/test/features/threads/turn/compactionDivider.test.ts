/**
 * Behavior tests for timeline compaction rendering, multi-turn live tail partitioning,
 * separated active standard/compaction projection, horizontal CompactionDivider states,
 * default-collapsed expandable summary panel, inline auto-compaction thinking suppression,
 * and compaction-queued QueuedTurnBanner copy.
 */
import { afterEach, describe, expect, test } from "bun:test";
import type { Thread, ThreadSnapshot, Turn, TurnItem } from "@pamu/contracts";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import {
  getActiveCompactionTurn,
  getActiveStandardTurn,
  hasActiveCompaction,
} from "@/agent/projection";
import { TooltipProvider } from "@/components/ui/tooltip";
import { QueuedTurnBanner } from "@/features/composer/QueuedTurnBanner";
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
      driverConfig: null,
    },
    instanceId: "claude-default",
    instanceDisplayName: "Claude",
    instanceAccentColor: null,
    instanceDeleted: false,
    title: "Compaction thread",
    titleLocked: false,
    nativeSession: "sess-1",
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
    bindingId: null,
    prompt: "Explain architecture",
    response: "Done.",
    status: "completed",
    permissionMode: "ask",
    attachments: [],
    references: [],
    queue: null,
    error: null,
    items: [],
    failure: null,
    startedAt: 1000,
    completedAt: 2000,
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
    subagents: [],
    subagentTotalCount: 0,
    olderCursor: null,
    hasMoreHistory: false,
    totalTurnCount: turns.length,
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
      status: "queued",
      items: [makeCompactionItem({ status: "queued" })],
      completedAt: null,
    });

    const rows = buildTimelineRows([
      completed,
      runningStandard,
      queuedCompaction,
    ]);
    // t-1 (user+assistant) + t-2 (user+assistant) + t-3 (assistant only, NO user bubble).
    expect(rows.map((r) => `${r.turnId}:${r.kind}`)).toEqual([
      "t-1:user",
      "t-1:assistant",
      "t-2:user",
      "t-2:assistant",
      "t-3:assistant",
    ]);

    const { frozenRows, liveTailRows } = partitionTimelineRows(rows);
    expect(frozenRows.map((r) => `${r.turnId}:${r.kind}`)).toEqual([
      "t-1:user",
      "t-1:assistant",
    ]);
    expect(
      liveTailRows.map((entry) => `${entry.row.turnId}:${entry.row.kind}`),
    ).toEqual(["t-2:user", "t-2:assistant", "t-3:assistant"]);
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
      status: "queued",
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

  test("QueuedTurnBanner shows compaction-waiting message when queue summary is null", async () => {
    const queuedTurn = makeTurn({
      id: "t-queued",
      status: "queued",
      queue: null,
      completedAt: null,
    });
    const html = await renderInLocale(
      "zh-CN",
      createElement(QueuedTurnBanner, {
        turn: queuedTurn,
        disabled: false,
        cancelling: false,
        onCancel: () => {},
      }),
    );
    expect(html).toContain("排队等待上下文压缩完成");
  });
});
