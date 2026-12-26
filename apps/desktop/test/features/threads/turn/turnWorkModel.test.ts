/**
 * Behavior tests for turn work segmentation, two-level activity grouping, completed-turn work folding,
 * tool summary derivation, duration formatting, and ANSI output box scroll-follow state transitions.
 */
import { describe, expect, test } from "bun:test";
import type { ToolKind, Turn, TurnItem } from "@pamu/contracts";
import {
  buildTurnWorkPresentation,
  deriveToolDisplaySummary,
  extractNonCommandDetailSummary,
  formatWorkDurationParts,
  summarizeWorkItems,
} from "@/features/threads/turn/turnWorkModel";
import { computeAnsiScrollFollow } from "@/features/threads/turn/useTurnWorkScroll";

// Builds a tool_call TurnItem fixture with sensible defaults.
function toolItem(
  id: string,
  toolKind: ToolKind,
  overrides: Partial<Extract<TurnItem, { kind: "tool_call" }>> = {},
): Extract<TurnItem, { kind: "tool_call" }> {
  return {
    kind: "tool_call",
    id,
    callId: `call-${id}`,
    toolKind,
    toolName: toolKind === "command" ? "Bash" : toolKind,
    title: `Run ${id}`,
    status: "completed",
    command: toolKind === "command" ? `echo ${id}` : null,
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
    ...overrides,
  };
}

// Builds a reasoning TurnItem fixture.
function reasoningItem(
  id: string,
  text: string,
  completedAt: number | null = 1500,
): Extract<TurnItem, { kind: "reasoning" }> {
  return {
    kind: "reasoning",
    id,
    text,
    truncated: false,
    hasMoreDetail: false,
    createdAt: 1000,
    completedAt,
  };
}

// Builds a Turn fixture for grouping and folding tests.
function makeTurn(overrides: Partial<Turn> = {}): Turn {
  return {
    id: "turn-1",
    kind: "standard",
    ordinal: 1,
    instanceId: null,
    provider: null,
    modelId: null,
    prompt: "Check repo",
    response: "",
    status: "completed",
    permissionMode: "read_only",
    attachments: [],
    references: [],
    queue: null,
    error: null,
    items: [],
    failure: null,
    checkpoint: null,
    startedAt: 10_000,
    completedAt: 25_000,
    skills: [],
    ...overrides,
  };
}

describe("turnWorkModel two-level grouping and folding", () => {
  test("groups consecutive work items (>= 2) and splits groups across assistant text boundaries", () => {
    const turn = makeTurn({
      status: "running",
      completedAt: null,
      items: [
        reasoningItem("r-1", "Inspecting files", 1100),
        toolItem("t-1", "file_read", { title: "src/app.ts" }),
        toolItem("t-2", "command", {
          title: "bun test",
          status: "running",
          completedAt: null,
        }),
        {
          kind: "assistant_text",
          id: "txt-1",
          text: "Partial update",
          createdAt: 3000,
        },
        toolItem("t-3", "search", { title: "grep TODO" }),
      ],
    });

    const view = buildTurnWorkPresentation(turn);
    // Running turns never collapse into the completed-turn work fold.
    expect(view.workFold).toBeNull();
    expect(view.segments).toHaveLength(3);
    expect(view.segments[0]).toMatchObject({
      kind: "activity_group",
      isRunning: true,
    });
    if (view.segments[0]?.kind === "activity_group") {
      expect(view.segments[0].items.map((item) => item.id)).toEqual([
        "r-1",
        "t-1",
        "t-2",
      ]);
      expect(view.segments[0].latestActiveItem?.id).toBe("t-2");
    }
    expect(view.segments[1]).toMatchObject({
      kind: "assistant_text",
      text: "Partial update",
    });
    // Single trailing tool call stays a direct single-item segment.
    expect(view.segments[2]).toMatchObject({
      kind: "tool_call",
    });
  });

  test("splits activity groups at an active pending-interaction boundary", () => {
    const turn = makeTurn({
      status: "running",
      completedAt: null,
      items: [
        toolItem("t-1", "file_read", { status: "completed" }),
        toolItem("t-2", "file_read", { status: "completed" }),
        toolItem("t-3", "command", { status: "running", completedAt: null }),
      ],
    });

    const view = buildTurnWorkPresentation(turn, {
      hasPendingInteraction: true,
    });
    expect(view.segments).toHaveLength(2);
    expect(view.segments[0]).toMatchObject({
      kind: "activity_group",
      isRunning: false,
    });
    expect(view.segments[1]).toMatchObject({
      kind: "tool_call",
    });
  });

  test("folds all pre-final-answer work into completed workFold for completed turns", () => {
    const turn = makeTurn({
      status: "completed",
      startedAt: 10_000,
      completedAt: 336_000, // 5m 26s
      response: "Final answer here",
      items: [
        reasoningItem("r-1", "Planning"),
        toolItem("t-1", "command", { command: "git status" }),
        {
          kind: "plan_update",
          id: "p-1",
          explanation: "Step plan",
          steps: [{ id: "s1", content: "Inspect", status: "completed" }],
          createdAt: 12_000,
        },
        {
          kind: "assistant_text",
          id: "txt-final",
          text: "Final answer here",
          createdAt: 335_000,
        },
      ],
    });

    const view = buildTurnWorkPresentation(turn);
    expect(view.workFold).not.toBeNull();
    expect(view.workFold?.durationMs).toBe(326_000);
    expect(view.workFold?.workItemCount).toBe(3);
    expect(view.workFold?.segments).toHaveLength(1);
    expect(view.workFold?.segments[0]?.kind).toBe("activity_group");
    expect(view.segments).toHaveLength(1);
    expect(view.segments[0]).toMatchObject({
      kind: "assistant_text",
      text: "Final answer here",
    });
  });

  test("keeps failed turn work visible directly without folding and ignores failure TurnItem in work segments", () => {
    const turn = makeTurn({
      status: "failed",
      items: [
        toolItem("t-1", "command", {
          status: "failed",
          error: "exit 1",
          exitCode: 1,
        }),
        toolItem("t-2", "file_read"),
        {
          kind: "failure",
          id: "fail-1",
          detail: {
            category: "provider",
            code: "500",
            summary: "Provider crashed",
            errorId: "11111111-1111-1111-1111-111111111111",
            retryable: true,
            rawDetail: "stack trace",
            rawDetailTruncated: false,
            resetAtMs: null,
            retryAfterMs: null,
          },
          createdAt: 20_000,
        },
      ],
    });

    const view = buildTurnWorkPresentation(turn);
    expect(view.workFold).toBeNull();
    expect(view.segments).toHaveLength(1);
    expect(view.segments[0]?.kind).toBe("activity_group");
  });

  test("returns empty segments when a turn has an empty items array", () => {
    const turn = makeTurn({
      status: "completed",
      response: "",
      items: [],
    });

    const view = buildTurnWorkPresentation(turn);
    expect(view.workFold).toBeNull();
    expect(view.segments).toEqual([]);
  });
});

describe("summarizeWorkItems, formatWorkDurationParts, and deriveToolDisplaySummary", () => {
  test("aggregates per-kind counts and picks active running item for live ticker", () => {
    const items: TurnItem[] = [
      toolItem("t-1", "command", { status: "completed" }),
      toolItem("t-2", "command", { status: "completed" }),
      toolItem("t-3", "file_change", { status: "completed" }),
      toolItem("t-4", "file_change", { status: "running", completedAt: null }),
      reasoningItem("r-1", "Thinking..."),
    ];

    const summary = summarizeWorkItems(
      items as Parameters<typeof summarizeWorkItems>[0],
    );
    expect(summary.counts.command).toBe(2);
    expect(summary.counts.file_change).toBe(2);
    expect(summary.reasoningCount).toBe(1);
    expect(summary.isRunning).toBe(true);
    expect(summary.latestActiveItem?.id).toBe("t-4");
  });

  test("formats durations cleanly into minutes and seconds", () => {
    expect(formatWorkDurationParts(10_000, 10_200)).toEqual({
      minutes: 0,
      seconds: 1,
    });
    expect(formatWorkDurationParts(10_000, 52_000)).toEqual({
      minutes: 0,
      seconds: 42,
    });
    expect(formatWorkDurationParts(10_000, 336_000)).toEqual({
      minutes: 5,
      seconds: 26,
    });
  });

  test("derives concise primary summaries prioritizing command and file path", () => {
    expect(
      deriveToolDisplaySummary(
        toolItem("c-1", "command", {
          title: "Run shell command",
          command: "cargo test --workspace\n--nocapture",
        }),
      ),
    ).toBe("cargo test --workspace");

    expect(
      deriveToolDisplaySummary(
        toolItem("f-1", "file_read", {
          title: "Read",
          input: JSON.stringify({ file_path: "apps/desktop/ui/App.tsx" }),
        }),
      ),
    ).toBe("apps/desktop/ui/App.tsx");

    expect(
      deriveToolDisplaySummary(
        toolItem("s-1", "search", {
          title: "Grep",
          input: JSON.stringify({ pattern: "ToolCallRow" }),
        }),
      ),
    ).toBe("ToolCallRow");
  });

  test("extracts per-kind file change entries and key-value summaries for non-command tools", () => {
    const fileSummary = extractNonCommandDetailSummary(
      "file_change",
      JSON.stringify([
        { path: "src/app.ts", kind: "update" },
        { path: "src/new.ts", kind: "add" },
      ]),
    );
    expect(fileSummary.fileChanges).toEqual([
      { path: "src/app.ts", action: "update" },
      { path: "src/new.ts", action: "add" },
    ]);

    const searchSummary = extractNonCommandDetailSummary(
      "search",
      JSON.stringify({
        pattern: "ToolCallRow",
        path: "apps/desktop/ui",
        limit: 20,
      }),
    );
    expect(searchSummary.keyValues).toEqual([
      { key: "pattern", value: "ToolCallRow" },
      { key: "path", value: "apps/desktop/ui" },
      { key: "limit", value: "20" },
    ]);
  });
});

describe("computeAnsiScrollFollow", () => {
  test("follows bottom while streaming, freezes on upward scroll, and resumes at bottom", () => {
    // Streaming grows scrollHeight while pinned and scrollTop has not moved upward: keep following.
    const stillFollowing = computeAnsiScrollFollow(
      { following: true, lastScrollTop: 100 },
      { scrollTop: 100, clientHeight: 100, scrollHeight: 260 },
    );
    expect(stillFollowing.following).toBe(true);

    // User scrolls upward: freeze immediately.
    const frozen = computeAnsiScrollFollow(
      { following: true, lastScrollTop: 160 },
      { scrollTop: 90, clientHeight: 100, scrollHeight: 260 },
    );
    expect(frozen.following).toBe(false);

    // More output arrives while frozen: remain frozen.
    const staysFrozen = computeAnsiScrollFollow(frozen, {
      scrollTop: 90,
      clientHeight: 100,
      scrollHeight: 420,
    });
    expect(staysFrozen.following).toBe(false);

    // User scrolls back to bottom: resume following.
    const resumed = computeAnsiScrollFollow(staysFrozen, {
      scrollTop: 316,
      clientHeight: 100,
      scrollHeight: 420,
    });
    expect(resumed.following).toBe(true);
  });
});

describe("redundant subagent wrapper tool suppression", () => {
  test("hides duplicate Agent/Task wrapper tool rows when the turn has a subagent_summary", () => {
    const withSubagent = makeTurn({
      status: "running",
      items: [
        toolItem("wrap-agent", "other", {
          toolName: "Agent",
          status: "running",
          title: "Launch reviewer",
        }),
        toolItem("wrap-task", "other", {
          toolName: "Task",
          status: "completed",
          title: "Run sub-task",
        }),
        toolItem("real-read", "file_read", {
          toolName: "Read",
          status: "completed",
          title: "Read file",
        }),
        {
          kind: "subagent_summary",
          id: "sub-1",
          subagentId: "uuid-sub-1",
          nativeSubagentId: "native-sub-1",
          name: "Reviewer",
          role: "explore",
          taskTitle: "Review code",
          promptPreview: "Check bugs",
          status: "running",
          canCancel: true,
          hasDetailedStream: true,
          summary: "",
          error: null,
          traceItems: [],
          traceOmittedCount: 0,
          startedAt: 10_300,
          endedAt: null,
        },
      ],
    });
    const suppressedView = buildTurnWorkPresentation(withSubagent);
    expect(
      suppressedView.segments.some(
        (seg) => seg.kind === "tool_call" && seg.item.id === "wrap-agent",
      ),
    ).toBe(false);
    expect(
      suppressedView.segments.some(
        (seg) => seg.kind === "tool_call" && seg.item.id === "wrap-task",
      ),
    ).toBe(false);
    expect(
      suppressedView.segments.some((seg) => seg.kind === "subagent_summary"),
    ).toBe(true);
    expect(
      suppressedView.segments.some(
        (seg) => seg.kind === "tool_call" && seg.item.id === "real-read",
      ),
    ).toBe(true);

    // Without a subagent_summary, Agent wrapper remains visible.
    const withoutSubagent = makeTurn({
      status: "running",
      items: [
        toolItem("wrap-only", "other", {
          toolName: "Agent",
          status: "running",
          title: "Launch reviewer",
        }),
      ],
    });
    const plainView = buildTurnWorkPresentation(withoutSubagent);
    expect(
      plainView.segments.some(
        (seg) => seg.kind === "tool_call" && seg.item.id === "wrap-only",
      ),
    ).toBe(true);
  });
});
