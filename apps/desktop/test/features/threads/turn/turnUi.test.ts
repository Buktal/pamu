/**
 * End-to-end static render tests for turn UI components:
 * ANSI output box, compact tool call rows, two-level work folding, execution plan capsule, and turn failure cards.
 */
import { describe, expect, test } from "bun:test";
import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import "@/i18n";
import type { ExecutionPlan, FailureDetail, TurnItem } from "@pamu/contracts";
import { TooltipProvider } from "@/components/ui/tooltip";
import { SubagentOriginBadge } from "@/features/threads/interactions/SubagentOriginBadge";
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
          prompt: "Build project",
          response: "",
          status: "running",
          permissionMode: "read_only",
          attachments: [],
          references: [],
          queue: null,
          error: null,
          items: [failedTool],
          failure: null,
          startedAt: 1000,
          completedAt: null,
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
          prompt: "Inspect",
          response: "All done.",
          status: "completed",
          permissionMode: "read_only",
          attachments: [],
          references: [],
          queue: null,
          error: null,
          items,
          failure: null,
          startedAt: 1000,
          completedAt: 43_000,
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
          prompt: "Inspect",
          response: "All done.",
          status: "running",
          permissionMode: "read_only",
          attachments: [],
          references: [],
          queue: null,
          error: null,
          items,
          failure: null,
          startedAt: 1000,
          completedAt: null,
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
    expect(latestHtml).toContain("12345678-1234-1234-1234-1234567890ab");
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
      summary: "Reading auth.ts",
      promptPreview: "Find all JWT checks",
      error: null,
      startedAt: 1_000,
      endedAt: null,
    };
    const runningHtml = renderWithTooltip(
      createElement(SubagentSummaryRow, { item: runningItem }),
    );
    expect(runningHtml).toContain('data-testid="subagent-summary-row"');
    expect(runningHtml).toContain('data-subagent-status="running"');
    expect(runningHtml).toContain("Researcher");
    expect(runningHtml).toContain("Code Scout");
    expect(runningHtml).toContain("Inspect auth middleware");
    expect(runningHtml).toContain('data-testid="subagent-live-step"');

    const failedItem: Extract<TurnItem, { kind: "subagent_summary" }> = {
      ...runningItem,
      status: "failed",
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
});
