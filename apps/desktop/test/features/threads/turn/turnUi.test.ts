/**
 * End-to-end static render tests for turn UI components:
 * ANSI output box, compact tool call rows, two-level work folding, execution plan capsule, and turn failure cards.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import "@/i18n";
import type {
  ExecutionPlan,
  FailureDetail,
  ProviderNotice,
  Turn,
  TurnItem,
} from "@pamu/contracts";
import { resetAppStateForTests } from "#test/support/resetAppState";
import { installTestTransports } from "#test/support/transportHarness";
import { cancelSubagent } from "@/agent/client";
import { CommandFailure } from "@/agent/errors";
import { providerNoticeKey } from "@/agent/projection";
import { TooltipProvider } from "@/components/ui/tooltip";
import { SubagentOriginBadge } from "@/features/threads/interactions/SubagentOriginBadge";
import {
  filterVisibleProviderNotices,
  ProviderNoticeBanner,
} from "@/features/threads/ProviderNoticeBanner";
import { threadViewMemory } from "@/features/threads/threadViewMemory";
import {
  ThreadHistoryBottomBar,
  ThreadHistoryTopBar,
} from "@/features/threads/timeline/ThreadHistoryControls";
import { ThreadSearchBar } from "@/features/threads/timeline/ThreadSearchBar";
import { AnsiOutputBox } from "@/features/threads/turn/AnsiOutputBox";
import { ExecutionPlanCapsule } from "@/features/threads/turn/ExecutionPlanCapsule";
import { SubagentSummaryRow } from "@/features/threads/turn/SubagentSummaryRow";
import { ToolCallRow } from "@/features/threads/turn/ToolCallRow";
import { TurnFailureCard } from "@/features/threads/turn/TurnFailureCard";
import { AssistantMessageRow } from "@/features/threads/turn/TurnMessageRows";
import { ReasoningRow } from "@/features/threads/turn/TurnWorkSection";
import { planDisclosureKey } from "@/features/threads/turn/turnWorkModel";
import { executeSubagentCancellation } from "@/features/threads/useThreadActions";
import { DEFAULT_PROVIDER_CAPABILITIES } from "@/lib/providerDescriptors";
import {
  MAX_DISMISSED_PROVIDER_NOTICE_KEYS,
  useLifecycleStore,
  useNavigationStore,
} from "@/state";

afterEach(() => {
  resetAppStateForTests();
});

// Module-level SSR probe component executing a render callback under React's hook dispatcher.
function RenderProbe({ run }: { run: () => void }) {
  run();
  return null;
}

// Wraps rendered test trees in TooltipProvider so Base UI Tooltip primitives render identically to App.tsx.
function renderWithTooltip(node: ReactElement): string {
  return renderToStaticMarkup(createElement(TooltipProvider, null, node));
}

describe("Tool & ANSI UI", () => {
  test("renders Rust-parsed structured AnsiSpan segments and explicit 64 KiB truncation banner in AnsiOutputBox", () => {
    const html = renderToStaticMarkup(
      createElement(AnsiOutputBox, {
        text: "PASS tests/ok.ts",
        spans: [
          {
            text: "PASS",
            fg: "var(--terminal-ansi-green)",
            bold: true,
            dim: false,
            italic: false,
            underline: false,
            strikethrough: false,
          },
          {
            text: " tests/ok.ts",
            bold: false,
            dim: false,
            italic: false,
            underline: false,
            strikethrough: false,
          },
        ],
        streaming: false,
        truncated: true,
      }),
    );
    expect(html).toContain('data-testid="ansi-output-box"');
    expect(html).toContain('data-testid="ansi-output-truncated"');
    expect(html).toContain("PASS");
    expect(html).toContain("tests/ok.ts");
    expect(html).toContain("color:var(--terminal-ansi-green)");
    expect(html).toContain("font-semibold");
  });

  test("renders running tool rows with shimmer text and zero per-row spinners", () => {
    const runningCommand: Extract<TurnItem, { kind: "tool_call" }> = {
      kind: "tool_call",
      id: "tool-run-1",
      callId: "call-1",
      toolKind: "command",
      toolName: "Bash",
      title: "Run tests",
      status: "running",
      command: "cargo test --workspace",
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
      startedAt: 1000,
      completedAt: null,
    };

    const html = renderWithTooltip(
      createElement(ToolCallRow, {
        threadId: "th-1",
        turnId: "turn-1",
        item: runningCommand,
      }),
    );
    expect(html).toContain("pamu-shimmer-text");
    expect(html).toContain("cargo test --workspace");
    expect(html).not.toContain("animate-spin");
  });

  test("keeps tool-level failure inline with dashed underline and copy button without escalating to TurnFailureCard", () => {
    const failedTool: Extract<TurnItem, { kind: "tool_call" }> = {
      kind: "tool_call",
      id: "tool-fail-1",
      callId: "call-fail",
      toolKind: "command",
      toolName: "Bash",
      title: "cargo build",
      status: "failed",
      command: "cargo build",
      input: null,
      inputTruncated: false,
      output: "error[E0308]: mismatched types",
      outputSpans: [],
      outputTruncated: false,
      result: null,
      resultTruncated: false,
      exitCode: 101,
      error: "Command exited with code 101",
      hasMoreDetail: false,
      startedAt: 1000,
      completedAt: 2000,
    };

    const html = renderWithTooltip(
      createElement(AssistantMessageRow, {
        threadId: "th-1",
        turn: {
          id: "turn-1",
          kind: "standard",
          ordinal: 1,
          instanceId: null,
          provider: null,
          modelId: null,
          prompt: "Build project",
          response: "",
          status: "running",
          permissionMode: "read_only",
          attachments: [],
          references: [],
          error: null,
          items: [failedTool],
          failure: null,
          checkpoint: null,
          startedAt: 1000,
          completedAt: null,
          skills: [],
        },
        hasPendingInteraction: false,
        canRetry: false,
        retryDisabled: false,
        onRetryTurn: () => {},
        matches: [],
        activeMatchIndex: -1,
      }),
    );
    expect(html).toContain('data-testid="tool-error-badge"');
    expect(html).toContain("border-dashed");
    expect(html).not.toContain('data-testid="turn-failure-card"');
  });

  test("folds completed turn intermediate work into Worked-for row and hides fold while running", () => {
    const items: TurnItem[] = [
      {
        kind: "tool_call",
        id: "t-1",
        callId: "c-1",
        toolKind: "file_read",
        toolName: "Read",
        title: "src/main.rs",
        status: "completed",
        command: null,
        input: null,
        inputTruncated: false,
        output: null,
        outputSpans: [],
        outputTruncated: false,
        result: null,
        resultTruncated: false,
        exitCode: 0,
        error: null,
        hasMoreDetail: false,
        startedAt: 1000,
        completedAt: 2000,
      },
      {
        kind: "assistant_text",
        id: "txt-1",
        text: "All done.",
        createdAt: 3000,
      },
    ];

    const completedHtml = renderWithTooltip(
      createElement(AssistantMessageRow, {
        threadId: "th-1",
        turn: {
          id: "turn-1",
          kind: "standard",
          ordinal: 1,
          instanceId: null,
          provider: null,
          modelId: null,
          prompt: "Inspect",
          response: "All done.",
          status: "completed",
          permissionMode: "read_only",
          attachments: [],
          references: [],
          error: null,
          items,
          failure: null,
          checkpoint: null,
          startedAt: 1000,
          completedAt: 43_000,
          skills: [],
        },
        hasPendingInteraction: false,
        canRetry: false,
        retryDisabled: false,
        onRetryTurn: () => {},
        matches: [],
        activeMatchIndex: -1,
      }),
    );
    expect(completedHtml).toContain('data-testid="completed-work-fold"');
    expect(completedHtml).toContain("42");

    const runningHtml = renderWithTooltip(
      createElement(AssistantMessageRow, {
        threadId: "th-1",
        turn: {
          id: "turn-1",
          kind: "standard",
          ordinal: 1,
          instanceId: null,
          provider: null,
          modelId: null,
          prompt: "Inspect",
          response: "All done.",
          status: "running",
          permissionMode: "read_only",
          attachments: [],
          references: [],
          error: null,
          items,
          failure: null,
          checkpoint: null,
          startedAt: 1000,
          completedAt: null,
          skills: [],
        },
        hasPendingInteraction: false,
        canRetry: false,
        retryDisabled: false,
        onRetryTurn: () => {},
        matches: [],
        activeMatchIndex: -1,
      }),
    );
    expect(runningHtml).not.toContain('data-testid="completed-work-fold"');
  });
});

describe("Plan Capsule & Turn Failure UI", () => {
  test("hides ExecutionPlanCapsule when plan is null and renders progress counts for running and completed plans", () => {
    expect(
      renderToStaticMarkup(createElement(ExecutionPlanCapsule, { plan: null })),
    ).toBe("");

    const runningPlan: ExecutionPlan = {
      explanation: "Ship turn items",
      updatedAt: 1000,
      steps: [
        { id: "1", content: "Step 1", status: "completed" },
        { id: "2", content: "Step 2", status: "in_progress" },
        { id: "3", content: "Step 3", status: "pending" },
      ],
    };
    const runningHtml = renderToStaticMarkup(
      createElement(ExecutionPlanCapsule, { plan: runningPlan }),
    );
    expect(runningHtml).toContain('data-testid="execution-plan-capsule"');
    expect(runningHtml).toContain("1/3");

    const completedPlan: ExecutionPlan = {
      explanation: null,
      updatedAt: 2000,
      steps: [
        { id: "1", content: "Step 1", status: "completed" },
        { id: "2", content: "Step 2", status: "completed" },
      ],
    };
    const completedHtml = renderToStaticMarkup(
      createElement(ExecutionPlanCapsule, { plan: completedPlan }),
    );
    expect(completedHtml).toContain("2/2");
  });

  test("renders TurnFailureCard with error ID, details button, copy button, and conditional retry button", () => {
    const detail: FailureDetail = {
      category: "rate_limit",
      code: "429",
      summary: "Upstream rate limit exceeded",
      errorId: "12345678-1234-1234-1234-1234567890ab",
      retryable: true,
      rawDetail: "HTTP 429 retry-after: 30",
      rawDetailTruncated: false,
      resetAtMs: null,
      retryAfterMs: null,
    };

    const latestHtml = renderToStaticMarkup(
      createElement(TurnFailureCard, {
        detail,
        canRetry: true,
        retryDisabled: false,
        onRetry: () => {},
      }),
    );
    expect(latestHtml).toContain('data-testid="turn-failure-card"');
    expect(latestHtml).not.toContain("12345678-1234-1234-1234-1234567890ab");
    expect(latestHtml).toContain('data-testid="turn-failure-details-button"');
    expect(latestHtml).toContain('data-testid="turn-failure-copy-button"');
    expect(latestHtml).toContain(
      'data-testid="turn-failure-report-issue-button"',
    );
    expect(latestHtml).toContain('data-testid="turn-failure-retry-button"');

    const historicalHtml = renderToStaticMarkup(
      createElement(TurnFailureCard, {
        detail,
        canRetry: false,
        retryDisabled: false,
        onRetry: () => {},
      }),
    );
    expect(historicalHtml).not.toContain(
      'data-testid="turn-failure-retry-button"',
    );
  });

  test("renders TurnFailureCard cleanly across auth, rate_limit, network, provider, and unknown categories without fabricating missing code", () => {
    const categories = [
      { category: "auth", code: "401", summary: "Invalid API key" },
      { category: "rate_limit", code: "429", summary: "Too many requests" },
      { category: "network", code: null, summary: "Connection timed out" },
      { category: "provider", code: "502", summary: "Upstream bad gateway" },
      { category: "unknown", code: null, summary: "Unexpected failure" },
    ] as const;

    for (const item of categories) {
      const html = renderToStaticMarkup(
        createElement(TurnFailureCard, {
          detail: {
            category: item.category,
            code: item.code,
            summary: item.summary,
            errorId: `err-${item.category}`,
            retryable: item.category !== "auth",
            rawDetail: `{"error":"${item.summary}"}`,
            rawDetailTruncated: false,
            resetAtMs: null,
            retryAfterMs: null,
          },
          canRetry: item.category !== "auth",
          retryDisabled: false,
          onRetry: () => {},
        }),
      );
      expect(html).toContain(`data-failure-category="${item.category}"`);
      expect(html).toContain(item.summary);
      expect(html).toContain('data-testid="turn-failure-details-button"');
      if (item.code) {
        expect(html).toContain(item.code);
      }
    }
  });
});

describe("History Paging & Mod+F Scope UI", () => {
  test("renders Mod+F scope notice and load-older action when older history remains unloaded", () => {
    const partialHtml = renderToStaticMarkup(
      createElement(ThreadSearchBar, {
        query: "needle",
        matchCount: 2,
        activeMatchIndex: 0,
        focusNonce: 0,
        loadedTurnCount: 200,
        totalTurnCount: 350,
        hasMoreHistory: true,
        loadingOlder: false,
        onLoadOlderHistory: () => {},
        onQueryChange: () => {},
        onNext: () => {},
        onPrev: () => {},
        onClose: () => {},
      }),
    );
    expect(partialHtml).toContain('data-testid="thread-search-scope-notice"');
    expect(partialHtml).toContain('data-testid="thread-search-load-older"');
    expect(partialHtml).toContain("200");
    expect(partialHtml).toContain("350");

    const fullHtml = renderToStaticMarkup(
      createElement(ThreadSearchBar, {
        query: "needle",
        matchCount: 2,
        activeMatchIndex: 0,
        focusNonce: 0,
        loadedTurnCount: 200,
        totalTurnCount: 200,
        hasMoreHistory: false,
        onQueryChange: () => {},
        onNext: () => {},
        onPrev: () => {},
        onClose: () => {},
      }),
    );
    expect(fullHtml).not.toContain('data-testid="thread-search-scope-notice"');
  });

  test("renders top older-history bar and bottom anchored-window controls", () => {
    const topHtml = renderToStaticMarkup(
      createElement(ThreadHistoryTopBar, {
        loadedTurnCount: 200,
        totalTurnCount: 450,
        hasMoreHistory: true,
        loadingOlder: false,
        historyError: null,
        onLoadOlder: () => {},
      }),
    );
    expect(topHtml).toContain('data-testid="timeline-history-top-bar"');
    expect(topHtml).toContain('data-testid="load-older-history-button"');
    expect(topHtml).toContain("200");
    expect(topHtml).toContain("450");

    const bottomHtml = renderToStaticMarkup(
      createElement(ThreadHistoryBottomBar, {
        hasNewerHistory: true,
        loadingNewer: false,
        onLoadNewer: () => {},
        onJumpToLatest: () => {},
      }),
    );
    expect(bottomHtml).toContain('data-testid="timeline-history-bottom-bar"');
    expect(bottomHtml).toContain('data-testid="load-newer-history-button"');
    expect(bottomHtml).toContain('data-testid="jump-to-latest-history-button"');
  });

  test("renders collapsible timeline SubagentSummaryRow card and SubagentOriginBadge", () => {
    const runningItem: Extract<TurnItem, { kind: "subagent_summary" }> = {
      kind: "subagent_summary",
      id: "subagent-sa-1",
      subagentId: "uuid-sa-1",
      nativeSubagentId: "sa-1",
      name: "Researcher",
      role: "Code Scout",
      taskTitle: "Inspect auth middleware",
      status: "running",
      canCancel: true,
      hasDetailedStream: true,
      summary: "Reading auth.ts",
      promptPreview: "Find all JWT checks",
      error: null,
      traceItems: [],
      traceOmittedCount: 0,
      startedAt: 1_000,
      endedAt: null,
    };
    const runningHtml = renderWithTooltip(
      createElement(SubagentSummaryRow, { item: runningItem }),
    );
    expect(runningHtml).toContain('data-testid="subagent-summary-row"');
    expect(runningHtml).toContain('data-subagent-status="running"');
    expect(runningHtml).toContain("Researcher");
    expect(runningHtml).toContain("Reading auth.ts");
    expect(runningHtml).toContain('data-testid="subagent-live-step"');

    const failedItem: Extract<TurnItem, { kind: "subagent_summary" }> = {
      ...runningItem,
      status: "failed",
      canCancel: false,
      summary: "Stopped",
      error: "Permission denied",
      endedAt: 2_000,
    };
    const failedHtml = renderWithTooltip(
      createElement(SubagentSummaryRow, { item: failedItem }),
    );
    expect(failedHtml).toContain('data-subagent-status="failed"');
    expect(failedHtml).not.toContain('data-testid="subagent-live-step"');

    const badgeHtml = renderWithTooltip(
      createElement(SubagentOriginBadge, {
        origin: {
          subagentId: "sa-1",
          name: "Researcher",
          role: "Code Scout",
        },
      }),
    );
    expect(badgeHtml).toContain('data-testid="subagent-origin-badge"');
    expect(badgeHtml).toContain("Researcher");
  });

  test("renders inline subagent Stop button strictly for active cancellable items on supported providers and wires cancelSubagent", async () => {
    const runningCancellable: Extract<TurnItem, { kind: "subagent_summary" }> =
      {
        kind: "subagent_summary",
        id: "subagent-sa-stop",
        subagentId: "uuid-sa-stop",
        nativeSubagentId: "sa-stop",
        name: "Implementer",
        role: "Worker",
        taskTitle: "Patch endpoint",
        status: "running",
        canCancel: true,
        hasDetailedStream: true,
        summary: "Editing handler",
        promptPreview: null,
        error: null,
        traceItems: [],
        traceOmittedCount: 0,
        startedAt: 1_000,
        endedAt: null,
      };

    // Supported provider + active cancellable card -> renders sibling inline Stop button.
    const supportedHtml = renderWithTooltip(
      createElement(SubagentSummaryRow, {
        item: runningCancellable,
        canCancel: DEFAULT_PROVIDER_CAPABILITIES.claude.subagentCancel,
        onCancel: () => {},
      }),
    );
    expect(supportedHtml).toContain('data-testid="subagent-cancel-sa-stop"');
    expect(supportedHtml).not.toContain(
      'data-testid="subagent-cancel-sa-stop"[^>]*disabled=""',
    );

    // In-flight stopping state renders disabled button with spinner.
    const stoppingHtml = renderWithTooltip(
      createElement(SubagentSummaryRow, {
        item: runningCancellable,
        canCancel: true,
        cancelling: true,
        onCancel: () => {},
      }),
    );
    expect(stoppingHtml).toMatch(
      /data-testid="subagent-cancel-sa-stop"[^>]*disabled=""|disabled=""[^>]*data-testid="subagent-cancel-sa-stop"/,
    );

    // Unsupported providers (Pi, ACP, Antigravity) stay strictly read-only.
    for (const driver of ["pi", "acp", "antigravity"] as const) {
      const roHtml = renderWithTooltip(
        createElement(SubagentSummaryRow, {
          item: runningCancellable,
          canCancel: DEFAULT_PROVIDER_CAPABILITIES[driver].subagentCancel,
          onCancel: () => {},
        }),
      );
      expect(roHtml).not.toContain('data-testid="subagent-cancel-sa-stop"');
    }

    // Non-cancellable item (`canCancel: false`), idle, and terminal statuses never render Stop.
    for (const variant of [
      { ...runningCancellable, canCancel: false },
      { ...runningCancellable, status: "idle" as const, canCancel: true },
      { ...runningCancellable, status: "completed" as const, canCancel: false },
      { ...runningCancellable, status: "cancelled" as const, canCancel: false },
    ]) {
      const hiddenHtml = renderWithTooltip(
        createElement(SubagentSummaryRow, {
          item: variant,
          canCancel: true,
          onCancel: () => {},
        }),
      );
      expect(hiddenHtml).not.toContain('data-testid="subagent-cancel-sa-stop"');
    }

    // AssistantMessageRow plumbs `subagentControls` down to SubagentSummaryRow.
    const activeTurn: Turn = {
      id: "turn-sub",
      kind: "standard",
      ordinal: 1,
      instanceId: null,
      provider: null,
      modelId: null,
      prompt: "run parallel subagents",
      response: "",
      status: "running",
      permissionMode: "read_only",
      attachments: [],
      references: [],
      error: null,
      items: [runningCancellable],
      failure: null,
      checkpoint: null,
      startedAt: 1_000,
      completedAt: null,
      skills: [],
    };
    const assistantHtml = renderWithTooltip(
      createElement(AssistantMessageRow, {
        threadId: "thread-sub",
        turn: activeTurn,
        hasPendingInteraction: false,
        canRetry: false,
        retryDisabled: true,
        onRetryTurn: () => {},
        matches: [],
        activeMatchIndex: -1,
        subagentControls: {
          canCancel: DEFAULT_PROVIDER_CAPABILITIES.opencode.subagentCancel,
          cancellingIds: new Set(["sa-stop"]),
          onCancel: () => {},
        },
      }),
    );
    expect(assistantHtml).toMatch(
      /data-testid="subagent-cancel-sa-stop"[^>]*disabled=""|disabled=""[^>]*data-testid="subagent-cancel-sa-stop"/,
    );

    // CompletedWorkFoldRow plumbs subagentControls for resumed background subagents inside folded segments.
    const foldedTurn: Turn = {
      ...activeTurn,
      id: "turn-folded-sub",
      status: "completed",
      response: "Initial answer ready.",
      items: [runningCancellable],
      completedAt: 2_000,
    };
    const foldKey = "fold-sub-1";
    threadViewMemory.setDisclosureExpanded("thread-folded-sub", foldKey, true);
    const foldedHtml = renderWithTooltip(
      createElement(AssistantMessageRow, {
        threadId: "thread-folded-sub",
        turn: foldedTurn,
        presentation: {
          workFold: {
            id: foldKey,
            durationMs: 1_000,
            segments: [
              {
                kind: "subagent_summary",
                id: runningCancellable.id,
                item: runningCancellable,
              },
            ],
            workItemCount: 1,
          },
          segments: [
            { kind: "assistant_text", id: "msg-final", text: "Done." },
          ],
          hasActiveRunningWork: false,
          contentLength: 5,
        },
        hasPendingInteraction: false,
        canRetry: false,
        retryDisabled: true,
        onRetryTurn: () => {},
        matches: [],
        activeMatchIndex: -1,
        subagentControls: {
          canCancel: true,
          cancellingIds: new Set<string>(),
          onCancel: () => {},
        },
      }),
    );
    expect(foldedHtml).toContain('data-testid="completed-work-fold"');
    expect(foldedHtml).toContain('data-testid="subagent-cancel-sa-stop"');
    threadViewMemory.clearThread("thread-folded-sub");

    // Client transport plumbing & executeSubagentCancellation dedup/error convergence.
    const calls: Array<{ threadId: string; nativeSubagentId: string }> = [];
    let releasePending!: () => void;
    let mode: "resolve" | "not_active" | "error" | "hold" = "hold";
    const errors: Array<{ threadId: string; message: string }> = [];
    const syncCalls: string[] = [];
    const inFlight = new Map<string, Set<string>>();

    const restore = installTestTransports({
      agent: {
        cancelSubagent: async (params) => {
          calls.push(params);
          if (mode === "hold") {
            await new Promise<void>((resolve) => {
              releasePending = resolve;
            });
          } else if (mode === "not_active") {
            throw new CommandFailure({
              code: "subagent_not_active",
              message: "already finished",
            });
          } else if (mode === "error") {
            throw new CommandFailure({
              code: "subagent_cancel_unsupported",
              message: "unsupported",
            });
          }
        },
      },
    });
    try {
      await executeSubagentCancellation({
        threadId: "thread-sub",
        nativeSubagentId: "sa-blocked",
        canCancel: false,
        exitSettling: false,
        inFlightByThread: inFlight,
        onSyncCancelling: (tid) => syncCalls.push(tid),
        onError: (tid, message) => errors.push({ threadId: tid, message }),
        fallbackError: "fallback",
      });
      expect(calls).toHaveLength(0);

      // Concurrent click while in-flight deduplicates to a single transport call.
      const firstCancel = executeSubagentCancellation({
        threadId: "thread-sub",
        nativeSubagentId: "sa-stop",
        canCancel: true,
        exitSettling: false,
        inFlightByThread: inFlight,
        onSyncCancelling: (tid) => syncCalls.push(tid),
        onError: (tid, message) => errors.push({ threadId: tid, message }),
        fallbackError: "fallback",
      });
      const dupCancel = await executeSubagentCancellation({
        threadId: "thread-sub",
        nativeSubagentId: "sa-stop",
        canCancel: true,
        exitSettling: false,
        inFlightByThread: inFlight,
        onSyncCancelling: (tid) => syncCalls.push(tid),
        onError: (tid, message) => errors.push({ threadId: tid, message }),
        fallbackError: "fallback",
      });
      expect(dupCancel).toBe(false);
      expect(inFlight.get("thread-sub")?.has("sa-stop")).toBe(true);
      releasePending();
      expect(await firstCancel).toBe(true);
      expect(inFlight.has("thread-sub")).toBe(false);
      expect(calls).toEqual([
        { threadId: "thread-sub", nativeSubagentId: "sa-stop" },
      ]);

      // Benign `subagent_not_active` race does not emit an error notice.
      mode = "not_active";
      await executeSubagentCancellation({
        threadId: "thread-sub",
        nativeSubagentId: "sa-race",
        canCancel: true,
        exitSettling: false,
        inFlightByThread: inFlight,
        onSyncCancelling: () => {},
        onError: (tid, message) => errors.push({ threadId: tid, message }),
        fallbackError: "fallback",
      });
      expect(errors).toHaveLength(0);

      // Non-benign failure surfaces error message and clears inflight lock.
      mode = "error";
      await executeSubagentCancellation({
        threadId: "thread-sub",
        nativeSubagentId: "sa-err",
        canCancel: true,
        exitSettling: false,
        inFlightByThread: inFlight,
        onSyncCancelling: () => {},
        onError: (tid, message) => errors.push({ threadId: tid, message }),
        fallbackError: "fallback",
      });
      expect(errors).toHaveLength(1);
      expect(inFlight.has("thread-sub")).toBe(false);

      // Direct transport check
      mode = "resolve";
      await cancelSubagent({
        threadId: "thread-direct",
        nativeSubagentId: "sa-2",
      });
      expect(calls[calls.length - 1]).toEqual({
        threadId: "thread-direct",
        nativeSubagentId: "sa-2",
      });
    } finally {
      restore();
    }
  });
});

describe("ProviderNoticeBanner", () => {
  test("renders empty output when notices are missing or empty", () => {
    expect(
      renderToStaticMarkup(
        createElement(ProviderNoticeBanner, {
          threadId: "t-1",
          notices: undefined,
        }),
      ),
    ).toBe("");
    expect(
      renderToStaticMarkup(
        createElement(ProviderNoticeBanner, { threadId: "t-1", notices: [] }),
      ),
    ).toBe("");
  });

  test("renders all structured ProviderNotice variants with localized copy", () => {
    const notices: ProviderNotice[] = [
      {
        kind: "permission_downgraded",
        requestedMode: "full_access",
        effectiveMode: "auto_edit",
      },
      {
        kind: "external_mcp_env_collision",
        serverName: "github-ext",
        envName: "PATH",
        protectedVar: true,
      },
      {
        kind: "external_mcp_env_collision",
        serverName: "slack-ext",
        envName: "SHARED_TOKEN",
        protectedVar: false,
      },
      {
        kind: "model_catalog_refresh_failed",
        detail: "get_available_models timed out",
      },
      {
        kind: "external_mcp_registration_failed",
        serverName: "linear-ext",
        detail: "HTTP 500",
      },
      {
        kind: "remote_mcp_isolation_notice",
        serverUrl: "http://127.0.0.1:4096",
        unsyncedServers: ["github-ext"],
      },
      {
        kind: "external_mcp_transport_unsupported",
        serverName: "linear-http",
        transport: "http",
      },
    ];

    const collapsedHtml = renderToStaticMarkup(
      createElement(ProviderNoticeBanner, { threadId: "t-1", notices }),
    );
    expect(collapsedHtml).toContain('data-testid="provider-notice-banner"');
    expect(collapsedHtml).toContain(
      'data-testid="provider-notice-permission_downgraded"',
    );
    expect(collapsedHtml).toContain(`+${notices.length - 1}`);
    const html = notices
      .map((notice) =>
        renderToStaticMarkup(
          createElement(ProviderNoticeBanner, {
            threadId: "t-1",
            notices: [notice],
          }),
        ),
      )
      .join("\n");
    expect(html).toContain(
      'data-testid="provider-notice-permission_downgraded"',
    );
    expect(html).toContain(
      'data-testid="provider-notice-external_mcp_env_collision"',
    );
    expect(html).toContain(
      'data-testid="provider-notice-model_catalog_refresh_failed"',
    );
    expect(html).toContain(
      'data-testid="provider-notice-external_mcp_registration_failed"',
    );
    expect(html).toContain(
      'data-testid="provider-notice-external_mcp_transport_unsupported"',
    );
    expect(html).toContain(
      'data-testid="provider-notice-remote_mcp_isolation_notice"',
    );
    expect(html).toContain("linear-http");
    expect(html).toContain("HTTP");
    expect(html).toContain("github-ext");
    expect(html).toContain("linear-ext");
    expect(html).toContain("http://127.0.0.1:4096");
    expect(html).toContain("PATH");
    expect(html).toContain("slack-ext");
    expect(html).toContain("SHARED_TOKEN");
    expect(html).toContain("get_available_models timed out");
  });

  test("persists per-thread notice dismissals across remounts and bounds stored keys at MAX_DISMISSED_PROVIDER_NOTICE_KEYS", () => {
    const notice: ProviderNotice = {
      kind: "permission_downgraded",
      requestedMode: "full_access",
      effectiveMode: "auto_edit",
    };
    const key = providerNoticeKey(notice);

    // Dismissing on thread t-1 persists in store across thread switches while t-2 stays visible.
    useLifecycleStore.getState().dismissProviderNotice("t-1", key);
    const dismissedKeys =
      useLifecycleStore.getState().dismissedProviderNoticeKeys;
    expect(
      filterVisibleProviderNotices("t-1", [notice], dismissedKeys),
    ).toEqual([]);
    expect(
      filterVisibleProviderNotices("t-2", [notice], dismissedKeys),
    ).toEqual([notice]);
    expect(
      renderToStaticMarkup(
        createElement(ProviderNoticeBanner, {
          threadId: "t-2",
          notices: [notice],
        }),
      ),
    ).toContain('data-testid="provider-notice-permission_downgraded"');

    // Fill store up to exact bound + overflow to verify oldest dismissal eviction.
    resetAppStateForTests();
    for (let i = 0; i < MAX_DISMISSED_PROVIDER_NOTICE_KEYS; i += 1) {
      useLifecycleStore
        .getState()
        .dismissProviderNotice(`thread-${i}`, `notice-${i}`);
    }
    expect(
      useLifecycleStore.getState().dismissedProviderNoticeOrder,
    ).toHaveLength(MAX_DISMISSED_PROVIDER_NOTICE_KEYS);
    expect(useLifecycleStore.getState().dismissedProviderNoticeOrder[0]).toBe(
      "thread-0\0notice-0",
    );

    useLifecycleStore
      .getState()
      .dismissProviderNotice("thread-overflow", "notice-overflow");
    expect(
      useLifecycleStore.getState().dismissedProviderNoticeOrder,
    ).toHaveLength(MAX_DISMISSED_PROVIDER_NOTICE_KEYS);
    expect(
      useLifecycleStore.getState().dismissedProviderNoticeKeys[
        "thread-0\0notice-0"
      ],
    ).toBeUndefined();
    expect(
      useLifecycleStore.getState().dismissedProviderNoticeKeys[
        "thread-overflow\0notice-overflow"
      ],
    ).toBe(true);
  });

  test("renders Open External MCP Settings action only for external MCP failure/collision notices and navigates to extensions-mcp", () => {
    const mcpNotices: ProviderNotice[] = [
      {
        kind: "external_mcp_registration_failed",
        serverName: "linear-ext",
        detail: "HTTP 500",
      },
      {
        kind: "external_mcp_transport_unsupported",
        serverName: "linear-http",
        transport: "http",
      },
      {
        kind: "external_mcp_env_collision",
        serverName: "slack-ext",
        envName: "SHARED_TOKEN",
        protectedVar: false,
      },
    ];

    for (const notice of mcpNotices) {
      const html = renderToStaticMarkup(
        createElement(ProviderNoticeBanner, {
          threadId: "t-mcp",
          notices: [notice],
        }),
      );
      expect(html).toContain('data-testid="provider-notice-open-mcp-settings"');
    }

    const nonMcpNotices: ProviderNotice[] = [
      {
        kind: "permission_downgraded",
        requestedMode: "full_access",
        effectiveMode: "auto_edit",
      },
      {
        kind: "model_catalog_refresh_failed",
        detail: "timeout",
      },
      {
        kind: "remote_mcp_isolation_notice",
        serverUrl: "http://127.0.0.1:4096",
        unsyncedServers: [],
      },
      {
        kind: "followup_dispatch_failed",
        detail: "queue error",
      },
    ];

    for (const notice of nonMcpNotices) {
      const html = renderToStaticMarkup(
        createElement(ProviderNoticeBanner, {
          threadId: "t-other",
          notices: [notice],
        }),
      );
      expect(html).not.toContain(
        'data-testid="provider-notice-open-mcp-settings"',
      );
    }

    // Clicking the External MCP Settings button switches navigationStore to settings -> extensions-mcp.
    useNavigationStore.setState(useNavigationStore.getInitialState(), true);
    let capturedTree: ReturnType<typeof ProviderNoticeBanner> = null;
    renderToStaticMarkup(
      createElement(RenderProbe, {
        run: () => {
          capturedTree = ProviderNoticeBanner({
            threadId: "t-mcp",
            notices: [mcpNotices[0]],
          });
        },
      }),
    );

    const findButton = (node: unknown): Record<string, unknown> | null => {
      if (!node || typeof node !== "object") return null;
      if (Array.isArray(node)) {
        for (const item of node) {
          const match = findButton(item);
          if (match) return match;
        }
        return null;
      }
      const el = node as { props?: Record<string, unknown> };
      if (el.props?.["data-testid"] === "provider-notice-open-mcp-settings") {
        return el.props;
      }
      if (el.props?.action) {
        const match = findButton(el.props.action);
        if (match) return match;
      }
      if (el.props?.children) {
        return findButton(el.props.children);
      }
      return null;
    };

    const buttonProps = findButton(capturedTree);
    expect(buttonProps).not.toBeNull();
    if (!buttonProps) return;
    (buttonProps.onClick as () => void)();

    const nav = useNavigationStore.getState();
    expect(nav.activeView).toBe("settings");
    expect(nav.settingsSection).toBe("extensions-mcp");
  });
});

describe("Borderless reasoning, single-panel commands, expandable plan updates, and turn timestamps", () => {
  test("renders borderless left-hairline ReasoningRow without 32 KB warning banner and omits inner rail when nested", () => {
    const reasoningItem: Extract<TurnItem, { kind: "reasoning" }> = {
      kind: "reasoning",
      id: "reason-1",
      text: "First line of thought\nSecond line of thought",
      truncated: true,
      hasMoreDetail: false,
      createdAt: 1_000,
      completedAt: 2_000,
    };
    threadViewMemory.setDisclosureExpanded(
      "th-r",
      "turn-r:reasoning:reason-1",
      true,
    );
    const topHtml = renderWithTooltip(
      createElement(ReasoningRow, {
        threadId: "th-r",
        turnId: "turn-r",
        item: reasoningItem,
      }),
    );
    expect(topHtml).toContain('data-testid="reasoning-row"');
    expect(topHtml).toContain("border-l border-border");
    expect(topHtml).not.toContain("rounded-xl border border-border-subtle");
    expect(topHtml).not.toContain("32 KB");

    const nestedHtml = renderWithTooltip(
      createElement(ReasoningRow, {
        threadId: "th-r",
        turnId: "turn-r",
        item: reasoningItem,
        nested: true,
      }),
    );
    expect(nestedHtml).not.toContain("border-l border-border");
    threadViewMemory.clearThread("th-r");
  });

  test("renders single-panel command ToolCallRow with $ prompt and inline AnsiOutputBox", () => {
    const cmdItem: Extract<TurnItem, { kind: "tool_call" }> = {
      kind: "tool_call",
      id: "cmd-1",
      callId: "call-cmd-1",
      toolKind: "command",
      toolName: "Bash",
      title: "echo ok",
      status: "completed",
      command: "echo ok",
      input: null,
      inputTruncated: false,
      output: "ok\n",
      outputSpans: [],
      outputTruncated: false,
      result: null,
      resultTruncated: false,
      exitCode: 0,
      error: null,
      hasMoreDetail: false,
      startedAt: 1_000,
      completedAt: 2_000,
    };
    threadViewMemory.setDisclosureExpanded(
      "th-cmd",
      "turn-cmd:tool:cmd-1",
      true,
    );
    const html = renderWithTooltip(
      createElement(ToolCallRow, {
        threadId: "th-cmd",
        turnId: "turn-cmd",
        item: cmdItem,
      }),
    );
    expect(html).toContain('data-testid="tool-call-detail"');
    expect(html).toContain('data-testid="tool-command-prompt"');
    expect(html).toContain("bg-panel px-4 py-3");
    expect(html).toContain('data-testid="ansi-output-box"');
    expect(html).not.toContain("bg-terminal-background");
    threadViewMemory.clearThread("th-cmd");
  });

  test("renders expandable plan update row and completed assistant timestamp", () => {
    const planItem: Extract<TurnItem, { kind: "plan_update" }> = {
      kind: "plan_update",
      id: "plan-item-1",
      explanation: null,
      steps: [
        { id: "s1", content: "Inspect logs", status: "completed" },
        { id: "s2", content: "Patch policy", status: "in_progress" },
      ],
      createdAt: 2_000,
    };
    const turn: Turn = {
      id: "turn-plan-1",
      kind: "standard",
      ordinal: 1,
      instanceId: null,
      provider: null,
      modelId: null,
      prompt: "Do work",
      response: "All set.",
      status: "completed",
      permissionMode: "ask",
      attachments: [],
      references: [],
      error: null,
      items: [
        planItem,
        {
          kind: "assistant_text",
          id: "txt-plan-1",
          text: "All set.",
          createdAt: 3_000,
        },
      ],
      failure: null,
      checkpoint: null,
      startedAt: 1_000,
      completedAt: 1_700_000_000_000,
      skills: [],
    };
    threadViewMemory.setDisclosureExpanded(
      "th-p",
      planDisclosureKey("turn-plan-1", "plan-item-1"),
      true,
    );
    const html = renderWithTooltip(
      createElement(AssistantMessageRow, {
        threadId: "th-p",
        turn,
        presentation: {
          workFold: null,
          segments: [
            { kind: "plan_update", id: planItem.id, item: planItem },
            { kind: "assistant_text", id: "txt-plan-1", text: "All set." },
          ],
          hasActiveRunningWork: false,
          contentLength: 8,
        },
        hasPendingInteraction: false,
        canRetry: false,
        retryDisabled: false,
        onRetryTurn: () => {},
        matches: [],
        activeMatchIndex: -1,
      }),
    );
    expect(html).toContain('data-testid="plan-update-work-row"');
    expect(html).toContain("Inspect logs");
    expect(html).toContain("Patch policy");
    expect(html).toContain('data-testid="turn-completed-timestamp"');
    threadViewMemory.clearThread("th-p");
  });
});
