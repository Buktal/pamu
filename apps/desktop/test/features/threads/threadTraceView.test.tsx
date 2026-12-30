/**
 * Unit and SSR rendering tests for the Call Trace model, active-window dual-track
 * waterfall layout bounds, anomaly/keyword filtering, and `ThreadTraceView` components.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import "@/i18n";
import {
  MAX_THREAD_TRACE_TURNS,
  MAX_THREAD_TRACE_WATERFALL_SEGMENTS,
  type Thread,
  type ThreadSnapshot,
  type ThreadTraceSnapshot,
  type Turn,
} from "@pamu/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { resetAppStateForTests } from "#test/support/resetAppState";
import { TooltipProvider } from "@/components/Overlays";
import {
  buildTraceModel,
  buildTraceWaterfallLayout,
  filterTraceTurnGroups,
  formatTraceDuration,
  mergeTraceTurns,
  userTurnStepId,
} from "@/features/threads/trace";
import { TraceOverviewHeader } from "@/features/threads/trace/TraceOverviewHeader";
import { TraceStepInspector } from "@/features/threads/trace/TraceStepInspector";
import { TraceStepTree } from "@/features/threads/trace/TraceStepTree";
import {
  formatTracePromptPreview,
  mergeTraceTurnsBounded,
} from "@/features/threads/trace/traceModel";
import i18n from "@/i18n";
import { normalizeReportableErrorId } from "@/lib/feedbackLinks";

function makeThread(overrides: Partial<Thread> = {}): Thread {
  return {
    id: "trace-thread-1",
    workspaceId: "ws-1",
    workspace: "/repos/pamu",
    worktreePath: null,
    worktreeBranch: null,
    executionRootAvailable: true,
    provider: {
      provider: "claude",
      instanceId: "claude",
      executablePath: null,
      serverUrl: null,
      providerConfig: null,
    },
    instanceId: "claude",
    instanceDisplayName: "Claude Code",
    instanceAccentColor: "blue",
    instanceDeleted: false,
    title: "Trace test chat",
    isTitleLocked: false,
    nativeSessionId: "ext-session-123",
    forkedFromThreadId: null,
    forkedFromTurnId: null,
    forkedFromTurnOrdinal: null,
    importSourceProviderId: null,
    isImportHistoryTruncated: false,
    importedAt: null,
    contextUsage: null,
    isContextUsagePending: false,
    permissionMode: "read_only",
    modelId: "claude-sonnet-4-6",
    reasoningEffort: "high",
    pinnedAt: null,
    archivedAt: null,
    createdAt: 1_000,
    updatedAt: 90_000,
    ...overrides,
  };
}

function makeRichTraceSnapshot(): ThreadTraceSnapshot {
  const turn1: Turn = {
    id: "turn-1",
    kind: "standard",
    ordinal: 1,
    instanceId: "claude",
    provider: "claude",
    modelId: "claude-sonnet-4-6",
    prompt: "Inspect repo layout and run tests",
    response: "Tests passed.",
    status: "completed",
    permissionMode: "read_only",
    attachments: [],
    references: [],
    error: null,
    failure: null,
    checkpoint: null,
    startedAt: 10_000,
    completedAt: 14_000,
    items: [
      {
        kind: "reasoning",
        id: "r-1",
        text: "Planning the repository inspection.",
        truncated: false,
        hasMoreDetail: false,
        createdAt: 10_100,
        completedAt: 11_000,
      },
      {
        kind: "assistant_text",
        id: "txt-1",
        text: "Running unit tests now.",
        createdAt: 11_000,
      },
      {
        kind: "tool_call",
        id: "tool-1",
        callId: "call-1",
        toolKind: "command",
        toolName: "bash",
        title: "Run unit tests",
        status: "completed",
        command: "cargo test -p pamu-agent-runtime",
        input: null,
        inputTruncated: false,
        output: "test result: ok",
        outputSpans: [],
        outputTruncated: false,
        result: null,
        resultTruncated: false,
        exitCode: 0,
        error: null,
        hasMoreDetail: false,
        startedAt: 11_200,
        completedAt: 13_400,
      },
      {
        kind: "subagent_summary",
        id: "sub-1",
        subagentId: "sub-uuid-1",
        nativeSubagentId: "native-sub-1",
        name: "Code Reviewer",
        role: "Reviewer",
        taskTitle: "Check boundaries",
        promptPreview: "Review changed files for layering violations",
        status: "completed",
        canCancel: false,
        hasDetailedStream: true,
        summary: "No boundary issues found.",
        error: null,
        traceItems: [
          {
            itemId: "sub-item-1",
            kind: "tool_call",
            title: "Scan imports",
            toolName: "grep",
            toolKind: "search",
            status: "completed",
            text: null,
            inputPreview: "from '../'",
            output: null,
            error: null,
            truncated: false,
            completed: true,
          },
        ],
        traceOmittedCount: 0,
        startedAt: 12_000,
        endedAt: 13_900,
      },
    ],
    skills: [],
  };

  // Turn 2 starts 10 minutes later to verify idle-gap compression in the waterfall layout.
  const turn2: Turn = {
    id: "turn-2",
    kind: "standard",
    ordinal: 2,
    instanceId: "claude",
    provider: "claude",
    modelId: "claude-sonnet-4-6",
    prompt: "Deploy staging build",
    response: "",
    status: "failed",
    permissionMode: "auto_edit",
    attachments: [],
    references: [],
    error: "exit 1",
    failure: {
      category: "process",
      code: "process_exit",
      summary: "Staging deploy exited with code 1",
      errorId: "ERR-DEPLOY-42",
      retryable: false,
      rawDetail: "stderr: connection refused",
      rawDetailTruncated: false,
      resetAtMs: null,
      retryAfterMs: null,
    },
    checkpoint: null,
    startedAt: 614_000,
    completedAt: 616_000,
    items: [
      {
        kind: "tool_call",
        id: "tool-2",
        callId: "call-2",
        toolKind: "command",
        toolName: "bash",
        title: "Deploy script",
        status: "failed",
        command: "./deploy.sh",
        input: null,
        inputTruncated: false,
        output: "permission denied",
        outputSpans: [],
        outputTruncated: false,
        result: null,
        resultTruncated: false,
        exitCode: 1,
        error: "permission denied",
        hasMoreDetail: false,
        startedAt: 614_100,
        completedAt: 615_800,
      },
    ],
    skills: [],
  };

  return {
    thread: makeThread(),
    seq: 42,
    turns: [turn1, turn2],
    totalTurnCount: 2,
    omittedOlderTurnCount: 0,
    usageSummary: {
      threadId: "trace-thread-1",
      turns: 2,
      cacheHitRate: 0.6,
      latestModelId: "claude-sonnet-4-6",
      lastCompletedAt: 616_000,
      tokens: {
        inputTokens: 4_000,
        outputTokens: 1_500,
        cacheReadTokens: 6_000,
        cacheWriteTokens: 0,
        reasoningTokens: 500,
        totalTokens: 12_000,
      },
      cost: {
        confidence: "estimated",
        knownCostNanodollars: 0,
        estimatedCostNanodollars: 45_000_000,
        totalPricedCostNanodollars: 45_000_000,
        cacheSavingsNanodollars: 10_000_000,
        knownCostTurns: 0,
        estimatedCostTurns: 2,
        unknownCostTurns: 0,
      },
    },
    turnUsage: [
      {
        turnId: "turn-1",
        provider: "claude",
        modelId: "claude-sonnet-4-6",
        durationMs: 4_000,
        cacheHitRate: 0.6,
        costConfidence: "estimated",
        costNanodollars: 30_000_000,
        cacheSavingsNanodollars: 7_000_000,
        tokens: {
          inputTokens: 3_000,
          outputTokens: 1_000,
          cacheReadTokens: 4_500,
          cacheWriteTokens: 0,
          reasoningTokens: 300,
          totalTokens: 8_800,
        },
      },
      {
        turnId: "turn-2",
        provider: "claude",
        modelId: "claude-sonnet-4-6",
        durationMs: 2_000,
        cacheHitRate: 0.6,
        costConfidence: "estimated",
        costNanodollars: 15_000_000,
        cacheSavingsNanodollars: 3_000_000,
        tokens: {
          inputTokens: 1_000,
          outputTokens: 500,
          cacheReadTokens: 1_500,
          cacheWriteTokens: 0,
          reasoningTokens: 200,
          totalTokens: 3_200,
        },
      },
    ],
  };
}

let previousLanguage = "zh-CN";

beforeEach(async () => {
  previousLanguage = i18n.language;
  await i18n.changeLanguage("zh-CN");
});

afterEach(async () => {
  resetAppStateForTests();
  await i18n.changeLanguage(previousLanguage);
});

describe("traceModel and traceTimelineModel", () => {
  test("formats durations cleanly", () => {
    expect(formatTraceDuration(18)).toBe("18ms");
    expect(formatTraceDuration(1_420)).toBe("1.42s");
    expect(formatTraceDuration(12_500)).toBe("12.5s");
    expect(formatTraceDuration(134_000)).toBe("2m 14s");
  });

  test("bounds assistant_text before next item, marks active tail running, and preserves terminal turns", () => {
    const trace = makeRichTraceSnapshot();
    const firstTurn = trace.turns[0];
    if (!firstTurn) throw new Error("expected first turn");
    const laggingLiveSnapshot: ThreadSnapshot = {
      thread: trace.thread,
      seq: 41,
      turns: [{ ...firstTurn, status: "running", completedAt: null }],
      requests: [],
      plan: null,
      capabilities: null,
      notices: [],
      olderCursor: null,
      hasMoreHistory: false,
      totalTurnCount: 2,
      compactionStarting: false,
      queuedFollowups: [],
      followupPauseReason: null,
      pendingImmediateFollowupId: null,
    };
    const merged = mergeTraceTurns(trace, laggingLiveSnapshot);
    expect(merged[0]?.status).toBe("completed");

    const model = buildTraceModel({
      turns: merged,
      turnUsage: trace.turnUsage,
      usageSummary: trace.usageSummary,
      nowMs: 620_000,
    });
    const earlyText = model.steps.find(
      (s) => s.id === "turn:turn-1:item:txt-1",
    );
    expect(earlyText?.status).toBe("completed");
    expect(earlyText?.durationMs).toBe(200);

    const streamingTurn: Turn = {
      ...firstTurn,
      id: "turn-live",
      ordinal: 3,
      status: "running",
      completedAt: null,
      items: [
        {
          kind: "assistant_text",
          id: "live-txt",
          text: "Streaming reply",
          createdAt: 619_000,
        },
      ],
    };
    const liveModel = buildTraceModel({
      turns: [streamingTurn],
      turnUsage: [],
      usageSummary: null,
      nowMs: 620_500,
    });
    const liveStep = liveModel.steps.find(
      (s) => s.id === "turn:turn-live:item:live-txt",
    );
    expect(liveStep?.status).toBe("running");
    expect(liveStep?.durationMs).toBe(1_500);
  });

  test("caps waterfall segments while preserving anomalies and filters anomalies/keywords", () => {
    const trace = makeRichTraceSnapshot();
    const turns = mergeTraceTurns(trace, null);
    const model = buildTraceModel({
      turns,
      turnUsage: trace.turnUsage,
      usageSummary: trace.usageSummary,
      nowMs: 620_000,
    });

    expect(model.metrics.turnCount).toBe(2);
    expect(model.metrics.toolCallCount).toBe(2);
    expect(model.metrics.subagentCount).toBe(1);
    expect(model.metrics.anomalyCount).toBe(2);
    expect(model.metrics.activeDurationMs).toBe(6_000);
    expect(model.metrics.totalTokens).toBe(12_000);

    const waterfall = buildTraceWaterfallLayout(model.groups);
    expect(waterfall.dividers).toHaveLength(1);
    expect(waterfall.totalActiveMs).toBe(6_000);
    const failedSegment = waterfall.segments.find(
      (seg) => seg.stepId === "turn:turn-2:item:tool-2",
    );
    expect(failedSegment?.isAnomaly).toBe(true);
    expect(failedSegment?.track).toBe("execution");
    expect((failedSegment?.leftPercent ?? 0) > 60).toBe(true);

    const firstTurn = trace.turns[0];
    if (!firstTurn) throw new Error("expected first turn");
    const manyItemsTurn: Turn = {
      ...firstTurn,
      id: "turn-many",
      items: Array.from(
        { length: MAX_THREAD_TRACE_WATERFALL_SEGMENTS + 25 },
        (_, i) => ({
          kind: "tool_call" as const,
          id: `t-${i}`,
          callId: `c-${i}`,
          toolKind: "command" as const,
          toolName: "bash",
          title: `cmd-${i}`,
          status: i === 5 ? ("failed" as const) : ("completed" as const),
          command: `echo ${i}`,
          input: null,
          inputTruncated: false,
          output: null,
          outputSpans: [],
          outputTruncated: false,
          result: null,
          resultTruncated: false,
          exitCode: i === 5 ? 1 : 0,
          error: i === 5 ? "boom" : null,
          hasMoreDetail: false,
          startedAt: 10_000 + i * 10,
          completedAt: 10_005 + i * 10,
        }),
      ),
    };
    const manyModel = buildTraceModel({
      turns: [manyItemsTurn],
      turnUsage: [],
      usageSummary: null,
      nowMs: 20_000,
    });
    const capped = buildTraceWaterfallLayout(manyModel.groups);
    expect(capped.segments).toHaveLength(MAX_THREAD_TRACE_WATERFALL_SEGMENTS);
    expect(capped.segments.some((s) => s.stepId.endsWith(":t-5"))).toBe(true);

    const anomalies = filterTraceTurnGroups(model.groups, "", true);
    expect(anomalies.visibleSteps.map((s) => s.id)).toEqual([
      userTurnStepId("turn-2"),
      "turn:turn-2:item:tool-2",
    ]);

    const searched = filterTraceTurnGroups(model.groups, "cargo test", false);
    expect(searched.visibleSteps.map((s) => s.id)).toEqual([
      "turn:turn-1:item:tool-1",
    ]);
  });
});

describe("Call Trace components SSR", () => {
  test("renders overview metrics, omitted notice, roving tabindex, localized permission, and failure Error ID inspector", () => {
    const trace = makeRichTraceSnapshot();
    const model = buildTraceModel({
      turns: trace.turns,
      turnUsage: trace.turnUsage,
      usageSummary: trace.usageSummary,
      nowMs: 620_000,
    });
    const waterfall = buildTraceWaterfallLayout(model.groups);
    const failedTurnStep = model.steps.find(
      (step) => step.id === userTurnStepId("turn-2"),
    );
    const rawToolStep = model.steps.find(
      (step) => step.id === "turn:turn-2:item:tool-2",
    );
    if (rawToolStep?.item?.kind !== "tool_call") {
      throw new Error("expected tool-2 step");
    }
    const toolStepNoUsage = {
      ...rawToolStep,
      usage: null,
      item: {
        ...rawToolStep.item,
        callId: "",
      },
    };
    expect(failedTurnStep).toBeDefined();

    const html = renderToStaticMarkup(
      <I18nextProvider i18n={i18n}>
        <TooltipProvider>
          <TraceOverviewHeader
            metrics={model.metrics}
            waterfall={waterfall}
            searchQuery=""
            onSearchQueryChange={() => {}}
            searchInputRef={{ current: null }}
            onlyAnomalies={false}
            onToggleAnomalies={() => {}}
            selectedStepId={failedTurnStep?.id ?? null}
            onSelectStep={() => {}}
            nativeSession="ext-session-123"
            refreshing={false}
            onRefresh={() => {}}
          />
          <TraceStepTree
            groups={model.groups}
            selectedStepId={failedTurnStep?.id ?? null}
            omittedOlderTurnCount={5}
            onSelectStep={() => {}}
            onKeyDown={() => {}}
          />
          {failedTurnStep && (
            <TraceStepInspector
              thread={trace.thread}
              step={failedTurnStep}
              totalActiveMs={waterfall.totalActiveMs}
              totalTurnCount={7}
            />
          )}
          <TraceStepInspector
            thread={trace.thread}
            step={toolStepNoUsage}
            totalActiveMs={waterfall.totalActiveMs}
            totalTurnCount={7}
          />
        </TooltipProvider>
      </I18nextProvider>,
    );

    expect(html).toContain("6.00s");
    expect(html).toContain("12.0K");
    expect(html).toContain("命中 60%");
    expect(html).toContain("~$0.04");
    expect(html).toContain("仅看异常");
    expect(html).toContain("grid-cols-[max-content_minmax(0,1fr)]");
    expect(html).toContain("whitespace-nowrap text-xs text-subtle-foreground");
    expect(html).toContain('data-testid="trace-inline-metrics"');
    expect(html).toContain('data-testid="trace-copy-native-session"');
    expect(html).toContain('data-testid="trace-waterfall-bar"');
    expect(html).toContain('data-testid="trace-step-tree"');
    expect(html).toContain('data-testid="trace-omitted-notice"');
    expect(html).toContain('tabindex="0"');
    expect(html).toContain('tabindex="-1"');
    expect(html).toContain("ERR-DEPLOY-42");
    expect(html).toContain('data-testid="trace-report-issue"');
    expect(html).toContain("自动编辑");
    expect(html).not.toContain("auto_edit");
    expect(html).not.toContain("→ ...");
  });

  test("suppresses nil error IDs, formats quote-only prompts cleanly, and caps merged turns", () => {
    expect(
      normalizeReportableErrorId("00000000-0000-0000-0000-000000000000"),
    ).toBeNull();
    expect(normalizeReportableErrorId("ERR-REAL-1")).toBe("ERR-REAL-1");
    expect(
      formatTracePromptPreview(
        '```pamu-quote\n[{"text":"quoted line","sourceKind":"assistant"}]\n```',
      ),
    ).toBe("quoted line");

    const trace = makeRichTraceSnapshot();
    const baseTurn = trace.turns[0];
    if (!baseTurn) throw new Error("expected base turn");
    const interruptedTurn: Turn = {
      ...baseTurn,
      id: "turn-int",
      status: "interrupted",
      failure: {
        category: "unknown",
        code: "interrupted",
        summary: "Restart interrupted",
        errorId: "00000000-0000-0000-0000-000000000000",
        retryable: false,
        rawDetail: null,
        rawDetailTruncated: false,
        resetAtMs: null,
        retryAfterMs: null,
      },
      items: [],
    };
    const intModel = buildTraceModel({
      turns: [interruptedTurn],
      turnUsage: [],
      usageSummary: null,
      nowMs: 700_000,
    });
    expect(intModel.metrics.anomalyCount).toBe(0);

    const overflowTurns = Array.from(
      { length: MAX_THREAD_TRACE_TURNS + 3 },
      (_, idx) => ({
        ...baseTurn,
        id: `t-${idx}`,
        ordinal: idx + 1,
        startedAt: 1_000 + idx,
      }),
    );
    const bounded = mergeTraceTurnsBounded(
      { ...trace, turns: overflowTurns },
      null,
    );
    expect(bounded.turns).toHaveLength(MAX_THREAD_TRACE_TURNS);
    expect(bounded.trimmedCount).toBe(3);
  });

  test("renders full-width reasoning content without max-w-prose, step navigation, and collapsible tool sections", () => {
    const trace = makeRichTraceSnapshot();
    const model = buildTraceModel({
      turns: trace.turns,
      turnUsage: trace.turnUsage,
      usageSummary: trace.usageSummary,
      nowMs: 620_000,
    });
    const waterfall = buildTraceWaterfallLayout(model.groups);
    const reasoningStep = model.steps.find(
      (step) => step.id === "turn:turn-1:item:r-1",
    );
    const toolStep = model.steps.find(
      (step) => step.id === "turn:turn-1:item:tool-1",
    );
    if (!reasoningStep || !toolStep) {
      throw new Error("expected reasoning and tool steps");
    }

    const reasoningHtml = renderToStaticMarkup(
      <I18nextProvider i18n={i18n}>
        <TooltipProvider>
          <TraceStepInspector
            thread={trace.thread}
            step={reasoningStep}
            totalActiveMs={waterfall.totalActiveMs}
            totalTurnCount={2}
            stepPosition={{ index: 2, total: 6 }}
            onSelectPreviousStep={() => {}}
            onSelectNextStep={() => {}}
          />
        </TooltipProvider>
      </I18nextProvider>,
    );

    expect(reasoningHtml).toContain('data-testid="trace-reasoning-content"');
    expect(reasoningHtml).toContain('data-testid="trace-inspector-specs"');
    expect(reasoningHtml).toContain('data-testid="trace-inspector-prev"');
    expect(reasoningHtml).toContain('data-testid="trace-inspector-next"');
    expect(reasoningHtml).toContain("2/6");
    expect(reasoningHtml).not.toContain("max-w-prose");
    expect(reasoningHtml).not.toContain(">内容<");

    const toolHtml = renderToStaticMarkup(
      <I18nextProvider i18n={i18n}>
        <TooltipProvider>
          <TraceStepInspector
            thread={trace.thread}
            step={toolStep}
            totalActiveMs={waterfall.totalActiveMs}
            totalTurnCount={2}
          />
        </TooltipProvider>
      </I18nextProvider>,
    );

    expect(toolHtml).toContain('data-testid="trace-section-copy"');
    expect(toolHtml).toContain('aria-expanded="true"');
  });
});
