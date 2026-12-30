/**
 * Behavior tests for timeline row projection, bounded row-height & scroll caches, scroll anchoring, in-thread search, and idempotent turn submission.
 */
import { describe, expect, spyOn, test } from "bun:test";
import type { Turn, TurnItem } from "@pamu/contracts";
import {
  computeTextRunMatchRanges,
  findCaseInsensitiveSpans,
  findNormalizedSpans,
} from "@/components/markdown";
import * as markdownFindHighlight from "@/components/markdown/markdownFindHighlight";
import {
  dispatchIdempotentTurn,
  TurnSubmitGuard,
  TurnSubmitRegistry,
} from "@/features/threads/submission/turnSubmitGuard";
import {
  MAX_DISCLOSURE_KEYS_PER_THREAD,
  ThreadViewMemory,
} from "@/features/threads/threadViewMemory";
import {
  computeNextAnchorOnScroll,
  computePrependedRowCount,
  computePrependedScrollTop,
  isNearBottom,
  shouldAutoloadOlderHistory,
  TOP_AUTOLOAD_THRESHOLD_PX,
} from "@/features/threads/timeline/scrollAnchor";
import { shouldShowSearchScopeNotice } from "@/features/threads/timeline/ThreadSearchBar";
import { createDomTimelineViewportPort } from "@/features/threads/timeline/timelineDomPort";
import {
  buildTimelineRows,
  findTimelineMatches,
  partitionTimelineRows,
  resolveAnchoredTimelineRowIndex,
  splitTextByMatches,
  stepSearchMatchIndex,
} from "@/features/threads/timeline/timelineModel";
import {
  DEFAULT_ROW_HEIGHT_ESTIMATE_PX,
  MAX_ROW_HEIGHT_CACHE_ENTRIES,
  TimelineRowHeightCache,
} from "@/features/threads/timeline/timelineRowHeightCache";
import { findActiveNavIndexInViewport } from "@/features/threads/timeline/useTimelineViewport";
import { toolDisclosureKey } from "@/features/threads/turn/turnWorkModel";

// Builds a Turn fixture for timeline and search tests.
function turn(id: string, prompt: string, response: string): Turn {
  return {
    id,
    kind: "standard",
    ordinal: 1,
    instanceId: null,
    provider: null,
    modelId: null,
    prompt,
    response,
    status: "completed",
    permissionMode: "read_only",
    attachments: [],
    references: [],
    error: null,
    items: response
      ? [
          {
            kind: "assistant_text",
            id: `text-${id}-0`,
            text: response,
            createdAt: 1000,
          },
        ]
      : [],
    failure: null,
    checkpoint: null,
    startedAt: 1000,
    completedAt: 1100,
    skills: [],
  };
}

describe("timelineModel and in-thread search", () => {
  test("projects 200 and 201 turns into one per-turn virtual row each", () => {
    const turns = Array.from({ length: 201 }, (_, i) =>
      turn(`t-${i}`, `Ask ${i}`, `Answer ${i}`),
    );
    const rows = buildTimelineRows(turns);
    expect(rows).toHaveLength(201);
    expect(rows[0]).toMatchObject({
      key: "t-0",
      turnId: "t-0",
      showUserRow: true,
    });
    expect(rows[0]?.turn.prompt).toBe("Ask 0");
    expect(rows[0]?.turn.response).toBe("Answer 0");
    expect(rows[200]).toMatchObject({
      key: "t-200",
      turnId: "t-200",
      showUserRow: true,
    });
    expect(rows[200]?.turn.response).toBe("Answer 200");
  });

  test("finds case-insensitive matches across user prompt and assistant response within per-turn rows and wraps navigation", () => {
    const rows = buildTimelineRows([
      turn("t-1", "Inspect Claude adapter", "Claude bridge streams deltas"),
      turn("t-2", "Check virtualization", "No hit here"),
      turn("t-3", "Final claude check", "All good"),
    ]);

    const matches = findTimelineMatches(rows, "CLAUDE");
    expect(matches).toHaveLength(3);
    expect(matches.map((m) => `${m.rowKey}:${m.targetKind}`)).toEqual([
      "t-1:user_prompt",
      "t-1:assistant_text",
      "t-3:user_prompt",
    ]);

    expect(stepSearchMatchIndex(0, 3, 1)).toBe(1);
    expect(stepSearchMatchIndex(2, 3, 1)).toBe(0);
    expect(stepSearchMatchIndex(0, 3, -1)).toBe(2);

    const segments = splitTextByMatches(
      "Inspect Claude adapter",
      matches.filter((m) => m.rowIndex === 0 && m.targetKind === "user_prompt"),
      0,
    );
    expect(segments).toEqual([
      { start: 0, text: "Inspect ", highlighted: false, active: false },
      { start: 8, text: "Claude", highlighted: true, active: true },
      { start: 14, text: " adapter", highlighted: false, active: false },
    ]);
  });

  test("partitions frozen historical turns from the active streaming tail turn", () => {
    const completedRows = buildTimelineRows([
      turn("t-1", "First", "Done 1"),
      turn("t-2", "Second", "Done 2"),
    ]);
    const settled = partitionTimelineRows(completedRows);
    expect(settled.frozenRows).toHaveLength(2);
    expect(settled.liveTailRows).toHaveLength(0);

    const runningTurn: Turn = {
      ...turn("t-3", "Stream me", "Partial"),
      status: "running",
      completedAt: null,
    };
    const streamingRows = buildTimelineRows([
      turn("t-1", "First", "Done 1"),
      runningTurn,
    ]);
    const partitioned = partitionTimelineRows(streamingRows);
    expect(partitioned.frozenRows.map((row) => row.key)).toEqual(["t-1"]);
    expect(partitioned.liveTailRows).toEqual([
      { row: streamingRows[1], rowIndex: 1 },
    ]);

    const startingRows = buildTimelineRows([
      {
        ...turn("t-4", "Just sent", ""),
        status: "starting",
        completedAt: null,
      },
    ]);
    const startingPartition = partitionTimelineRows(startingRows);
    expect(startingPartition.frozenRows).toHaveLength(0);
    expect(
      startingPartition.liveTailRows.map((entry) => entry.rowIndex),
    ).toEqual([0]);
  });

  test("indexes tool title, command, error summary, and failure summary while excluding 64 KiB output and recording expandKeys", () => {
    const collapsedTools: TurnItem[] = [
      {
        kind: "tool_call",
        id: "tool-1",
        callId: "c-1",
        toolKind: "command",
        toolName: "Bash",
        title: "Verify migration needle",
        status: "failed",
        command: "cargo test --filter needle_cmd",
        input: JSON.stringify({ note: "needle_input_ignored" }),
        inputTruncated: false,
        output: "needle_output_64k_excluded ".repeat(100),
        outputSpans: [],
        outputTruncated: true,
        result: "needle_result_excluded",
        resultTruncated: false,
        exitCode: 1,
        error: "needle_error_summary failed",
        hasMoreDetail: true,
        startedAt: 1000,
        completedAt: 2000,
      },
      {
        kind: "tool_call",
        id: "tool-2",
        callId: "c-2",
        toolKind: "file_read",
        toolName: "Read",
        title: "Read schema",
        status: "completed",
        command: null,
        input: JSON.stringify({ file_path: "core/src/store.rs" }),
        inputTruncated: false,
        output: null,
        outputSpans: [],
        outputTruncated: false,
        result: null,
        resultTruncated: false,
        exitCode: 0,
        error: null,
        hasMoreDetail: false,
        startedAt: 2000,
        completedAt: 2500,
      },
      {
        kind: "assistant_text",
        id: "txt-final",
        text: "Final Markdown mentions **needle_markdown** here.",
        createdAt: 3000,
      },
    ];

    const completedTurnWithFold: Turn = {
      id: "turn-folded",
      kind: "standard",
      ordinal: 1,
      instanceId: null,
      provider: null,
      modelId: null,
      prompt: "Check needle_prompt",
      response: "Final Markdown mentions **needle_markdown** here.",
      status: "completed",
      permissionMode: "read_only",
      attachments: [],
      references: [],
      error: null,
      items: collapsedTools,
      failure: null,
      checkpoint: null,
      startedAt: 1000,
      completedAt: 5000,
      skills: [],
    };

    const failedTurn: Turn = {
      id: "turn-failed",
      kind: "standard",
      ordinal: 1,
      instanceId: null,
      provider: null,
      modelId: null,
      prompt: "Run deploy",
      response: "",
      status: "failed",
      permissionMode: "read_only",
      attachments: [],
      references: [],
      error: "Rate limited",
      items: [],
      failure: {
        category: "rate_limit",
        code: "429",
        summary: "Upstream needle_failure quota reached",
        errorId: "err-1234",
        retryable: true,
        rawDetail: "needle_raw_detail_not_indexed",
        rawDetailTruncated: false,
        resetAtMs: null,
        retryAfterMs: null,
      },
      checkpoint: null,
      startedAt: 6000,
      completedAt: 7000,
      skills: [],
    };

    const rows = buildTimelineRows([completedTurnWithFold, failedTurn]);

    // Excludes 64 KiB tool output, result, input, and raw failure detail from Mod+F index.
    expect(
      findTimelineMatches(rows, "needle_output_64k_excluded"),
    ).toHaveLength(0);
    expect(findTimelineMatches(rows, "needle_result_excluded")).toHaveLength(0);
    expect(findTimelineMatches(rows, "needle_input_ignored")).toHaveLength(0);
    expect(
      findTimelineMatches(rows, "needle_raw_detail_not_indexed"),
    ).toHaveLength(0);

    // Matches command inside collapsed completed work fold + activity group and carries both expand keys.
    const cmdMatches = findTimelineMatches(rows, "needle_cmd");
    expect(cmdMatches).toHaveLength(1);
    expect(cmdMatches[0]).toMatchObject({
      rowKey: "turn-folded",
      targetKind: "tool_call",
      targetId: "tool-1",
      expandKeys: ["turn-folded:work-fold", "turn-folded:group:tool-1"],
    });

    // Matches tool title distinct from command summary.
    const titleMatches = findTimelineMatches(rows, "Verify migration needle");
    expect(titleMatches).toHaveLength(1);
    expect(titleMatches[0]?.expandKeys).toEqual([
      "turn-folded:work-fold",
      "turn-folded:group:tool-1",
    ]);

    // Matches tool error summary and also expands the tool row detail panel.
    const errMatches = findTimelineMatches(rows, "needle_error_summary");
    expect(errMatches).toHaveLength(1);
    expect(errMatches[0]?.expandKeys).toEqual([
      "turn-folded:work-fold",
      "turn-folded:group:tool-1",
      toolDisclosureKey("turn-folded", "tool-1"),
    ]);

    // Matches raw Markdown text and failure summary.
    const mdMatches = findTimelineMatches(rows, "needle_markdown");
    expect(mdMatches).toHaveLength(1);
    expect(mdMatches[0]).toMatchObject({
      rowKey: "turn-folded",
      targetKind: "assistant_text",
      targetId: "txt-final",
      expandKeys: [],
    });

    const failureMatches = findTimelineMatches(rows, "needle_failure");
    expect(failureMatches).toHaveLength(1);
    expect(failureMatches[0]).toMatchObject({
      rowKey: "turn-failed",
      targetKind: "failure_summary",
      targetId: "turn-failed:failure",
      expandKeys: [],
    });
  });

  test("maps case-insensitive search hits across split Shiki/Markdown text runs without mutating DOM", () => {
    const runs = ["const ", "Streaming", "Tail", " = true; // streamingtail"];
    const ranges = computeTextRunMatchRanges(runs, "streamingtail");
    expect(ranges).toEqual([
      { startRun: 1, startOffset: 0, endRun: 2, endOffset: 4 },
      { startRun: 3, startOffset: 12, endRun: 3, endOffset: 25 },
    ]);
  });

  test("resolves anchored timeline row index directly by per-turn ID", () => {
    const rows = buildTimelineRows([
      turn("t-1", "Check gateway", "Gateway auth token refreshed"),
      turn("t-2", "Inspect quota", "Quota reached 85%"),
    ]);

    expect(resolveAnchoredTimelineRowIndex(rows, "t-1")).toBe(0);
    expect(resolveAnchoredTimelineRowIndex(rows, "t-2")).toBe(1);
    expect(resolveAnchoredTimelineRowIndex(rows, "t-missing")).toBe(-1);
  });

  test("keeps search expandKeys identical to rendered activity groups when a pending interaction splits work and memoizes unchanged turns", () => {
    const settledTurn = turn("turn-settled", "Older question", "Older answer");
    const awaitingTurn: Turn = {
      ...turn("turn-awaiting", "Run gated migration", ""),
      status: "running",
      items: [
        {
          kind: "tool_call",
          id: "tool-done-1",
          callId: "c-done-1",
          toolKind: "file_read",
          toolName: "read_file",
          title: "Read schema before_split_hit",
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
          completedAt: 1100,
        },
        {
          kind: "tool_call",
          id: "tool-done-2",
          callId: "c-done-2",
          toolKind: "search",
          toolName: "grep",
          title: "Search schema references",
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
          startedAt: 1100,
          completedAt: 1200,
        },
        {
          kind: "tool_call",
          id: "tool-pending-3",
          callId: "c-pending-3",
          toolKind: "command",
          toolName: "bash",
          title: "Apply pending_approval_hit",
          status: "running",
          command: "sqlx migrate run --pending-hit",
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
          startedAt: 1200,
          completedAt: null,
        },
      ],
      failure: null,
      startedAt: 1000,
      completedAt: null,
    };

    const rowsWithPending = buildTimelineRows(
      [settledTurn, awaitingTurn],
      "turn-awaiting",
    );
    const awaitingRow = rowsWithPending[1];
    if (!awaitingRow) {
      throw new Error("expected awaiting turn row");
    }

    // Rendered segments split the 2 completed tools into one group and isolate the running tool awaiting approval.
    expect(awaitingRow.presentation.segments.map((s) => s.kind)).toEqual([
      "activity_group",
      "tool_call",
    ]);
    const renderedGroupId = awaitingRow.presentation.segments[0]?.id;
    expect(renderedGroupId).toBe("turn-awaiting:group:tool-done-1");

    // Search match on completed tool expands the exact rendered group ID.
    const completedHit = findTimelineMatches(
      rowsWithPending,
      "before_split_hit",
    );
    expect(completedHit).toHaveLength(1);
    expect(completedHit[0]?.expandKeys).toEqual([renderedGroupId]);

    // Search match on the isolated running tool does NOT wrongly attach the completed group ID.
    const pendingHit = findTimelineMatches(
      rowsWithPending,
      "pending_approval_hit",
    );
    expect(pendingHit).toHaveLength(1);
    expect(pendingHit[0]?.expandKeys).toEqual([]);

    // Rebuilding rows after an active turn update reuses the memoized presentation of unchanged historical turns.
    const nextRows = buildTimelineRows(
      [settledTurn, { ...awaitingTurn, response: "streaming..." }],
      "turn-awaiting",
    );
    expect(nextRows[0]?.presentation).toBe(rowsWithPending[0]?.presentation);
  });

  test("findNormalizedSpans matches findCaseInsensitiveSpans offsets on pre-lowercased haystacks", () => {
    const sample = "Alpha beta ALPHA gamma alpha";
    expect(findNormalizedSpans(sample.toLowerCase(), "alpha")).toEqual(
      findCaseInsensitiveSpans(sample, "alpha"),
    );
    expect(findNormalizedSpans("abc", "")).toEqual([]);
    expect(findNormalizedSpans("ab", "abc")).toEqual([]);
  });

  test("caches frozen historical turns across 200-turn streaming updates without re-extracting or re-scanning", () => {
    const makeHistoricalTurn = (i: number): Turn => ({
      id: `hist-${i}`,
      kind: "standard",
      ordinal: i + 1,
      instanceId: null,
      provider: null,
      modelId: null,
      prompt: `Check module ${i} for stream_needle`,
      response: `Checked module ${i}.`,
      status: "completed",
      permissionMode: "read_only",
      attachments: [],
      references: [],
      error: null,
      items: [
        {
          kind: "tool_call",
          id: `tool-${i}-1`,
          callId: `call-${i}-1`,
          toolKind: "command",
          toolName: "Bash",
          title: `Run suite ${i}`,
          status: "completed",
          command: `bun test --filter stream_needle_${i}`,
          input: null,
          inputTruncated: false,
          output: "stream_needle_excluded_output ".repeat(10),
          outputSpans: [],
          outputTruncated: false,
          result: null,
          resultTruncated: false,
          exitCode: 0,
          error: null,
          hasMoreDetail: false,
          startedAt: 1000,
          completedAt: 1200,
        },
        {
          kind: "assistant_text",
          id: `txt-${i}-0`,
          text: `Analysis ${i} for stream_needle:\n\n\`\`\`pamu-code-comment\n{"file":"src/m_${i}.ts","line":5,"body":"hidden comment"}\n\`\`\`\n\nSummary alt_token_${i}.`,
          createdAt: 1300,
        },
      ],
      failure: null,
      checkpoint: null,
      startedAt: 1000,
      completedAt: 1400,
      skills: [],
    });

    const frozenTurns = Array.from({ length: 200 }, (_, i) =>
      makeHistoricalTurn(i),
    );

    // Instrument one frozen turn's prompt getter to detect any re-extraction during findTimelineMatches.
    let promptReads = 0;
    const probedTurn = frozenTurns[0];
    if (!probedTurn) throw new Error("expected probed turn");
    const probedPrompt = probedTurn.prompt;
    Object.defineProperty(probedTurn, "prompt", {
      get() {
        promptReads += 1;
        return probedPrompt;
      },
      enumerable: true,
      configurable: true,
    });

    const makeActiveTurn = (frame: number): Turn => {
      const text = `Streaming frame ${frame} ${frame >= 1 ? "stream_needle" : ""}`;
      return {
        ...turn("turn-live", "Live prompt", text),
        status: "running",
        completedAt: null,
      };
    };

    const frame0Rows = buildTimelineRows([...frozenTurns, makeActiveTurn(0)]);
    promptReads = 0;
    const frame0Matches = findTimelineMatches(frame0Rows, "stream_needle");
    // 200 frozen turns * (prompt + command + assistant_text) = 600 matches; active turn has 0 matches on frame 0.
    expect(frame0Matches).toHaveLength(600);
    expect(promptReads).toBe(1);

    const spanSpy = spyOn(markdownFindHighlight, "findNormalizedSpans");
    try {
      let streamingMatches = frame0Matches;
      for (let frame = 1; frame <= 5; frame += 1) {
        const nextRows = buildTimelineRows([
          ...frozenTurns,
          makeActiveTurn(frame),
        ]);
        promptReads = 0;
        spanSpy.mockClear();
        streamingMatches = findTimelineMatches(nextRows, "stream_needle");

        // Frozen historical turns are neither re-extracted nor re-scanned when the needle is unchanged.
        expect(promptReads).toBe(0);
        // Only the active turn's fields (user_prompt + assistant_text = 2 fields) are scanned.
        expect(spanSpy.mock.calls.length).toBe(2);
        expect(streamingMatches).toHaveLength(601);
        const tailMatch = streamingMatches[600];
        expect(tailMatch).toMatchObject({
          matchIndex: 600,
          rowIndex: 200,
          rowKey: "turn-live",
          targetKind: "assistant_text",
        });
      }

      // Changing the query reuses tier-1 cached searchable fields (zero re-extraction) and updates matches.
      const finalRows = buildTimelineRows([...frozenTurns, makeActiveTurn(5)]);
      promptReads = 0;
      const altMatches = findTimelineMatches(finalRows, "alt_token_42");
      expect(promptReads).toBe(0);
      expect(altMatches).toHaveLength(1);
      expect(altMatches[0]).toMatchObject({
        matchIndex: 0,
        rowIndex: 42,
        rowKey: "hist-42",
        targetKind: "assistant_text",
        targetId: "txt-42-0",
      });
    } finally {
      spanSpy.mockRestore();
    }
  });

  test("stamps updated rowIndex and matchIndex when older historical rows prepend while reusing cached frozen turns", () => {
    const olderTurn = turn(
      "t-old",
      "Older shared_token prompt",
      "Older response",
    );
    const recentTurn = turn(
      "t-new",
      "Recent shared_token prompt",
      "Recent shared_token answer",
    );

    const initialRows = buildTimelineRows([recentTurn]);
    const initialMatches = findTimelineMatches(initialRows, "shared_token");
    expect(initialMatches).toHaveLength(2);
    expect(
      initialMatches.map((m) => ({
        matchIndex: m.matchIndex,
        rowIndex: m.rowIndex,
        rowKey: m.rowKey,
        targetKind: m.targetKind,
      })),
    ).toEqual([
      {
        matchIndex: 0,
        rowIndex: 0,
        rowKey: "t-new",
        targetKind: "user_prompt",
      },
      {
        matchIndex: 1,
        rowIndex: 0,
        rowKey: "t-new",
        targetKind: "assistant_text",
      },
    ]);

    const spanSpy = spyOn(markdownFindHighlight, "findNormalizedSpans");
    try {
      const prependedRows = buildTimelineRows([olderTurn, recentTurn]);
      spanSpy.mockClear();
      const prependedMatches = findTimelineMatches(
        prependedRows,
        "shared_token",
      );

      // Only the newly prepended turn's 2 fields are scanned; recentTurn reuses its cached row-relative matches.
      expect(spanSpy.mock.calls.length).toBe(2);
      expect(
        prependedMatches.map((m) => ({
          matchIndex: m.matchIndex,
          rowIndex: m.rowIndex,
          rowKey: m.rowKey,
          targetKind: m.targetKind,
          start: m.start,
          end: m.end,
        })),
      ).toEqual([
        {
          matchIndex: 0,
          rowIndex: 0,
          rowKey: "t-old",
          targetKind: "user_prompt",
          start: 6,
          end: 18,
        },
        {
          matchIndex: 1,
          rowIndex: 1,
          rowKey: "t-new",
          targetKind: "user_prompt",
          start: 7,
          end: 19,
        },
        {
          matchIndex: 2,
          rowIndex: 1,
          rowKey: "t-new",
          targetKind: "assistant_text",
          start: 7,
          end: 19,
        },
      ]);
    } finally {
      spanSpy.mockRestore();
    }
  });

  test("invalidates cached turn search entry when hasPendingInteraction toggles row.presentation", () => {
    const gatedTurn: Turn = {
      ...turn("turn-gated", "Deploy service", ""),
      status: "running",
      completedAt: null,
      items: [
        {
          kind: "tool_call",
          id: "tool-1",
          callId: "c-1",
          toolKind: "file_read",
          toolName: "read_file",
          title: "Read config",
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
          completedAt: 1100,
        },
        {
          kind: "tool_call",
          id: "tool-2",
          callId: "c-2",
          toolKind: "search",
          toolName: "grep",
          title: "Search config",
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
          startedAt: 1100,
          completedAt: 1200,
        },
        {
          kind: "tool_call",
          id: "tool-3",
          callId: "c-3",
          toolKind: "command",
          toolName: "bash",
          title: "Run toggle_target_cmd",
          status: "running",
          command: "deploy --now",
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
          startedAt: 1200,
          completedAt: null,
        },
      ],
    };

    // Without pending interaction, all 3 work items collapse into one activity group.
    const rowsWithoutPending = buildTimelineRows([gatedTurn], null);
    const matchesWithoutPending = findTimelineMatches(
      rowsWithoutPending,
      "toggle_target_cmd",
    );
    expect(matchesWithoutPending).toHaveLength(1);
    expect(matchesWithoutPending[0]?.expandKeys).toEqual([
      "turn-gated:group:tool-1",
    ]);

    // Toggling pendingInteractionTurnId on the exact same Turn reference changes row.presentation and invalidates the cache.
    const rowsWithPending = buildTimelineRows([gatedTurn], "turn-gated");
    expect(rowsWithPending[0]?.presentation).not.toBe(
      rowsWithoutPending[0]?.presentation,
    );
    const matchesWithPending = findTimelineMatches(
      rowsWithPending,
      "toggle_target_cmd",
    );
    expect(matchesWithPending).toHaveLength(1);
    expect(matchesWithPending[0]?.expandKeys).toEqual([]);
  });
});

describe("TimelineRowHeightCache", () => {
  test("retains exact 4000 entries and evicts oldest entry at 4001 while refreshing touched keys", () => {
    const cache = new TimelineRowHeightCache();
    for (let i = 0; i < MAX_ROW_HEIGHT_CACHE_ENTRIES; i += 1) {
      cache.set(`row-${i}`, 60 + (i % 40));
    }
    expect(cache.size).toBe(MAX_ROW_HEIGHT_CACHE_ENTRIES);

    // Refresh row-0 so row-1 becomes the oldest eviction candidate.
    cache.set("row-0", 120);
    cache.set("row-overflow", 95);

    expect(cache.size).toBe(MAX_ROW_HEIGHT_CACHE_ENTRIES);
    expect(cache.get("row-0")).toBe(120);
    expect(cache.get("row-1")).toBeUndefined();
    expect(cache.estimate("row-1")).toBe(DEFAULT_ROW_HEIGHT_ESTIMATE_PX);
    expect(cache.estimate("row-overflow")).toBe(95);
  });

  test("syncTypographyKey initializes without clearing and clears cached heights only on typography changes", () => {
    const cache = new TimelineRowHeightCache();
    cache.set("row-a", 120);
    expect(cache.syncTypographyKey("14:13")).toBe(false);
    expect(cache.get("row-a")).toBe(120);
    expect(cache.syncTypographyKey("14:13")).toBe(false);
    expect(cache.get("row-a")).toBe(120);
    expect(cache.syncTypographyKey("16:13")).toBe(true);
    expect(cache.size).toBe(0);
    cache.set("row-b", 150);
    expect(cache.syncTypographyKey("16:15")).toBe(true);
    expect(cache.size).toBe(0);
  });
});

describe("scrollAnchor and ThreadScrollMemory", () => {
  test("unpins when user scrolls upward and re-pins when returning near bottom", () => {
    expect(
      isNearBottom({ scrollTop: 970, clientHeight: 400, scrollHeight: 1400 }),
    ).toBe(true);
    expect(
      isNearBottom({ scrollTop: 700, clientHeight: 400, scrollHeight: 1400 }),
    ).toBe(false);

    // Streaming grows scrollHeight while pinned and scrollTop has not moved upward: stay pinned.
    const stayedPinned = computeNextAnchorOnScroll(
      { pinnedToBottom: true, scrollTop: 1000 },
      { scrollTop: 1000, clientHeight: 400, scrollHeight: 1650 },
      null,
    );
    expect(stayedPinned.pinnedToBottom).toBe(true);

    // Even when a programmatic auto-scroll targeted scrollTop=1250, a user scrollbar drag/PageUp to 720 unpins immediately.
    const draggedUpDuringStream = computeNextAnchorOnScroll(
      { pinnedToBottom: true, scrollTop: 1250 },
      { scrollTop: 720, clientHeight: 400, scrollHeight: 1650 },
      1250,
    );
    expect(draggedUpDuringStream.pinnedToBottom).toBe(false);
    expect(draggedUpDuringStream.scrollTop).toBe(720);

    // Matching programmatic scroll target preserves pin state without spurious unpin.
    const matchedProgrammatic = computeNextAnchorOnScroll(
      { pinnedToBottom: false, scrollTop: 720 },
      { scrollTop: 300, clientHeight: 400, scrollHeight: 1650 },
      300,
    );
    expect(matchedProgrammatic.pinnedToBottom).toBe(false);

    // User scrolls up from bottom: must unpin so incoming deltas do not hijack scroll.
    const unpinned = computeNextAnchorOnScroll(
      { pinnedToBottom: true, scrollTop: 1000 },
      { scrollTop: 720, clientHeight: 400, scrollHeight: 1400 },
      null,
    );
    expect(unpinned.pinnedToBottom).toBe(false);
    expect(unpinned.scrollTop).toBe(720);

    // Streaming grows scrollHeight while unpinned: must stay unpinned.
    const stillUnpinned = computeNextAnchorOnScroll(
      unpinned,
      { scrollTop: 720, clientHeight: 400, scrollHeight: 2200 },
      null,
    );
    expect(stillUnpinned.pinnedToBottom).toBe(false);

    // User scrolls back to bottom: re-pins.
    const repinned = computeNextAnchorOnScroll(
      stillUnpinned,
      { scrollTop: 1790, clientHeight: 400, scrollHeight: 2200 },
      null,
    );
    expect(repinned.pinnedToBottom).toBe(true);

    // Upward scroll even inside the bottom 36px threshold immediately unpins instead of snapping back.
    const slightUpwardScroll = computeNextAnchorOnScroll(
      { pinnedToBottom: true, scrollTop: 1000 },
      { scrollTop: 985, clientHeight: 400, scrollHeight: 1400 },
      null,
    );
    expect(slightUpwardScroll.pinnedToBottom).toBe(false);
    expect(slightUpwardScroll.scrollTop).toBe(985);

    // A stale same-offset scroll event right after an upward wheel unpin does not re-pin.
    const staleAfterWheelUnpin = computeNextAnchorOnScroll(
      { pinnedToBottom: false, scrollTop: 1000 },
      { scrollTop: 1000, clientHeight: 400, scrollHeight: 1400 },
      null,
    );
    expect(staleAfterWheelUnpin.pinnedToBottom).toBe(false);

    // Collapsing a tool while pinned shrinks scrollHeight and clamps scrollTop to the exact bottom edge: stays pinned.
    const clampedShrink = computeNextAnchorOnScroll(
      { pinnedToBottom: true, scrollTop: 1000 },
      { scrollTop: 820, clientHeight: 400, scrollHeight: 1220 },
      null,
    );
    expect(clampedShrink.pinnedToBottom).toBe(true);
    expect(clampedShrink.scrollTop).toBe(820);

    // Parameterized threshold (e.g. 16px for ANSI box vs 36px for timeline) controls downward re-pin sensitivity.
    const at24PxFromBottom = {
      scrollTop: 976,
      clientHeight: 400,
      scrollHeight: 1400,
    };
    expect(
      computeNextAnchorOnScroll(
        { pinnedToBottom: false, scrollTop: 800 },
        at24PxFromBottom,
        null,
        36,
      ).pinnedToBottom,
    ).toBe(true);
    expect(
      computeNextAnchorOnScroll(
        { pinnedToBottom: false, scrollTop: 800 },
        at24PxFromBottom,
        null,
        16,
      ).pinnedToBottom,
    ).toBe(false);
  });

  test("preserves per-thread reading positions and disclosure states up to the 20-thread LRU cap", () => {
    const memory = new ThreadViewMemory(20);
    for (let i = 1; i <= 20; i += 1) {
      memory.saveScroll(`t-${i}`, {
        pinnedToBottom: false,
        scrollTop: i * 100,
      });
      memory.setDisclosureExpanded(`t-${i}`, `fold-${i}`, true);
    }
    expect(memory.getScroll("t-1")).toEqual({
      pinnedToBottom: false,
      scrollTop: 100,
    });
    expect(memory.isDisclosureExpanded("t-1", "fold-1")).toBe(true);

    // Toggle and batch-expand disclosures notify subscribers and preserve scroll offset.
    let notifications = 0;
    const unsubscribe = memory.subscribe("t-2", () => {
      notifications += 1;
    });
    memory.expandDisclosures("t-2", ["work-fold", "group-1", "tool-1"]);
    expect(notifications).toBe(1);
    expect(memory.isDisclosureExpanded("t-2", "work-fold")).toBe(true);
    expect(memory.isDisclosureExpanded("t-2", "group-1")).toBe(true);
    expect(memory.isDisclosureExpanded("t-2", "tool-1")).toBe(true);
    expect(memory.getScroll("t-2")).toEqual({
      pinnedToBottom: false,
      scrollTop: 200,
    });
    memory.toggleDisclosure("t-2", "group-1");
    expect(memory.isDisclosureExpanded("t-2", "group-1")).toBe(false);
    expect(notifications).toBe(2);
    unsubscribe();

    // 21st thread evicts least recently saved/updated thread (t-1) along with its disclosures.
    memory.saveScroll("t-21", { pinnedToBottom: true, scrollTop: 0 });
    expect(memory.getScroll("t-1")).toBeUndefined();
    expect(memory.isDisclosureExpanded("t-1", "fold-1")).toBe(false);
    expect(memory.getScroll("t-21")).toEqual({
      pinnedToBottom: true,
      scrollTop: 0,
    });

    // Enforces explicit per-thread disclosure upper bound without unbounded growth.
    const capMemory = new ThreadViewMemory(4);
    for (let i = 0; i < MAX_DISCLOSURE_KEYS_PER_THREAD + 5; i += 1) {
      capMemory.setDisclosureExpanded("cap-thread", `key-${i}`, true);
    }
    expect(capMemory.isDisclosureExpanded("cap-thread", "key-0")).toBe(false);
    expect(
      capMemory.isDisclosureExpanded(
        "cap-thread",
        `key-${MAX_DISCLOSURE_KEYS_PER_THREAD + 4}`,
      ),
    ).toBe(true);
  });
});

describe("TurnSubmitGuard", () => {
  test("prevents rapid duplicate sends and preserves turnId across retry of identical draft", () => {
    let counter = 0;
    const guard = new TurnSubmitGuard(() => `turn-${++counter}`);

    const first = guard.begin("Explain core/src/lib.rs");
    expect(first).toEqual({
      turnId: "turn-1",
      prompt: "Explain core/src/lib.rs",
    });

    // Rapid second click while in-flight is rejected.
    expect(guard.begin("Explain core/src/lib.rs")).toBeNull();

    // Transient failure releases lock while preserving the idempotent turnId for unchanged draft.
    guard.fail();
    const retry = guard.begin("Explain core/src/lib.rs");
    expect(retry).toEqual({
      turnId: "turn-1",
      prompt: "Explain core/src/lib.rs",
    });

    // Completion resets so the next send gets a fresh turnId.
    guard.succeed();
    const next = guard.begin("Second question");
    expect(next).toEqual({ turnId: "turn-2", prompt: "Second question" });
  });

  test("preserves failed turnId across Home-to-Thread handoff and clears draft before unlocking", async () => {
    let counter = 0;
    const registry = new TurnSubmitRegistry(20, () => `turn-${++counter}`);

    // Simulate HomeView handing off a failed first-turn submission to the created thread.
    registry.seedPending("thread-1", "Inspect repo", "home-turn-1");
    const threadGuard = registry.get("thread-1");

    let liveDraft = "Inspect repo";
    const sentTurnIds: string[] = [];

    // First dispatch clears liveDraft inside onSuccess before unlocking the guard.
    const sent = await dispatchIdempotentTurn({
      guard: threadGuard,
      threadId: "thread-1",
      readDraft: () => liveDraft,
      send: async ({ turnId }) => {
        sentTurnIds.push(turnId);
      },
      onSubmittingChange: () => {},
      onBeforeSend: () => {},
      onSuccess: () => {
        liveDraft = "";
      },
      onFailure: () => {},
      fallbackError: "failed",
    });

    expect(sent).toBe(true);
    expect(sentTurnIds).toEqual(["home-turn-1"]);

    // Immediate back-to-back call sees cleared liveDraft and does not fire a second send.
    const duplicate = await dispatchIdempotentTurn({
      guard: threadGuard,
      threadId: "thread-1",
      readDraft: () => liveDraft,
      send: async ({ turnId }) => {
        sentTurnIds.push(turnId);
      },
      onSubmittingChange: () => {},
      onBeforeSend: () => {},
      onSuccess: () => {},
      onFailure: () => {},
      fallbackError: "failed",
    });
    expect(duplicate).toBe(false);
    expect(sentTurnIds).toEqual(["home-turn-1"]);
  });
});

describe("history pagination scroll compensation and Mod+F scope notice", () => {
  test("triggers top autoload only near top edge when scrollable and more history is available", () => {
    const scrollable = {
      scrollTop: TOP_AUTOLOAD_THRESHOLD_PX,
      clientHeight: 600,
      scrollHeight: 2400,
    };
    expect(shouldAutoloadOlderHistory(scrollable, true, false)).toBe(true);
    expect(shouldAutoloadOlderHistory(scrollable, true, true)).toBe(false);
    expect(shouldAutoloadOlderHistory(scrollable, false, false)).toBe(false);
    expect(
      shouldAutoloadOlderHistory(
        {
          scrollTop: TOP_AUTOLOAD_THRESHOLD_PX + 20,
          clientHeight: 600,
          scrollHeight: 2400,
        },
        true,
        false,
      ),
    ).toBe(false);
    expect(
      shouldAutoloadOlderHistory(
        { scrollTop: 0, clientHeight: 600, scrollHeight: 600 },
        true,
        false,
      ),
    ).toBe(false);
  });

  test("detects prepended rows and compensates scrollTop without jumping reading position", () => {
    const previousKeys = [
      "t-3:user",
      "t-3:assistant",
      "t-4:user",
      "t-4:assistant",
    ];
    const prependedKeys = [
      "t-1:user",
      "t-1:assistant",
      "t-2:user",
      "t-2:assistant",
      ...previousKeys,
    ];
    expect(computePrependedRowCount(previousKeys, prependedKeys)).toBe(4);

    // Simultaneous prepend + tail append still detects the exact prepended prefix count.
    expect(
      computePrependedRowCount(previousKeys, [...prependedKeys, "t-5:user"]),
    ).toBe(4);

    // Disjoint window replacement (e.g. anchor jump) returns 0 so scroll compensation does not run.
    expect(
      computePrependedRowCount(previousKeys, [
        "t-10:user",
        "t-10:assistant",
        "t-11:user",
        "t-11:assistant",
        "t-12:user",
      ]),
    ).toBe(0);

    // Compensated scrollTop shifts downward by the exact height of prepended rows.
    expect(computePrependedScrollTop(90, 1_240)).toBe(1_330);
    expect(computePrependedScrollTop(0, 800)).toBe(800);
  });

  test("shows Mod+F loaded-scope notice whenever older or newer history remains unloaded", () => {
    expect(
      shouldShowSearchScopeNotice({
        hasMoreHistory: true,
        hasNewerHistory: false,
        loadedTurnCount: 200,
        totalTurnCount: 350,
      }),
    ).toBe(true);
    expect(
      shouldShowSearchScopeNotice({
        hasMoreHistory: false,
        hasNewerHistory: true,
        loadedTurnCount: 150,
        totalTurnCount: 350,
      }),
    ).toBe(true);
    expect(
      shouldShowSearchScopeNotice({
        hasMoreHistory: false,
        hasNewerHistory: false,
        loadedTurnCount: 200,
        totalTurnCount: 200,
      }),
    ).toBe(false);
  });

  test("remeasureFrozenRows seeds local heightCache before measure() and resizes mounted rows after", () => {
    const events: string[] = [];
    const resized: Array<{ index: number; size: number }> = [];
    const localCache = new TimelineRowHeightCache();
    const rowElement = {
      getAttribute: (name: string) => {
        if (name === "data-index") return "2";
        if (name === "data-row-key") return "row-remeasure-test";
        return null;
      },
      getBoundingClientRect: () => ({ height: 342 }),
    };
    const fakeContainer = {
      querySelectorAll: () => [rowElement],
    } as unknown as HTMLDivElement;
    const fakeVirtualizer = {
      measure: () => {
        events.push(`measure:cached=${localCache.get("row-remeasure-test")}`);
      },
      resizeItem: (index: number, size: number) => {
        events.push(`resize:${index}:${size}`);
        resized.push({ index, size });
      },
    };
    const port = createDomTimelineViewportPort(
      { current: null },
      { current: fakeContainer },
      { current: fakeVirtualizer as never },
      localCache,
    );
    port.remeasureFrozenRows();

    expect(events).toEqual(["measure:cached=342", "resize:2:342"]);
    expect(resized).toEqual([{ index: 2, size: 342 }]);
    expect(localCache.get("row-remeasure-test")).toBe(342);
  });
});

// Builds a minimal row element stub for findActiveNavIndexInViewport tests.
function makeRowStub(
  rowKey: string | null,
  top: number,
  onRectRead?: () => void,
) {
  return {
    getAttribute: (name: string) => (name === "data-row-key" ? rowKey : null),
    getBoundingClientRect: () => {
      onRectRead?.();
      return { top };
    },
  };
}

// Builds a minimal container stub exposing direct child row elements.
function makeContainerStub(
  children: ReturnType<typeof makeRowStub>[],
  options?: {
    top?: number;
    onQuerySelector?: () => void;
    onRectRead?: () => void;
  },
): HTMLElement {
  return {
    children,
    getBoundingClientRect: () => {
      options?.onRectRead?.();
      return { top: options?.top ?? 0 };
    },
    querySelector: () => {
      options?.onQuerySelector?.();
      return null;
    },
  } as unknown as HTMLElement;
}

describe("findActiveNavIndexInViewport", () => {
  test("resolves active index across frozen-only rows when liveTailContainer is null", () => {
    const scrollContainer = makeContainerStub([], { top: 0 });
    const frozenContainer = makeContainerStub([
      makeRowStub("turn-0", -120),
      makeRowStub("turn-1", 40),
      makeRowStub("turn-2", 220),
    ]);
    const navMap = new Map([
      ["turn-0", 0],
      ["turn-1", 1],
      ["turn-2", 2],
    ]);

    expect(
      findActiveNavIndexInViewport(
        scrollContainer,
        frozenContainer,
        null,
        navMap,
      ),
    ).toBe(1);
  });

  test("resolves active index across live-tail-only rows when frozenContainer is null", () => {
    const scrollContainer = makeContainerStub([], { top: 20 });
    // containerTop = 20 + 96 = 116
    const liveTailContainer = makeContainerStub([
      makeRowStub("turn-0", -10),
      makeRowStub("turn-1", 116),
      makeRowStub("turn-2", 180),
    ]);
    const navMap = new Map([
      ["turn-0", 0],
      ["turn-1", 1],
      ["turn-2", 2],
    ]);

    expect(
      findActiveNavIndexInViewport(
        scrollContainer,
        null,
        liveTailContainer,
        navMap,
      ),
    ).toBe(1);
  });

  test("resolves active index across mixed frozen and live-tail rows", () => {
    const scrollContainer = makeContainerStub([], { top: 0 });
    const frozenContainer = makeContainerStub([
      makeRowStub("turn-0", -300),
      makeRowStub("turn-1", -40),
    ]);
    const liveTailContainer = makeContainerStub([
      makeRowStub("turn-2", 80),
      makeRowStub("turn-3", 260),
    ]);
    const navMap = new Map([
      ["turn-0", 0],
      ["turn-1", 1],
      ["turn-2", 2],
      ["turn-3", 3],
    ]);

    expect(
      findActiveNavIndexInViewport(
        scrollContainer,
        frozenContainer,
        liveTailContainer,
        navMap,
      ),
    ).toBe(2);

    // When all frozen rows are above containerTop and the first live-tail row is below it, keep the last frozen nav index.
    const lowerLiveTail = makeContainerStub([makeRowStub("turn-2", 200)]);
    expect(
      findActiveNavIndexInViewport(
        scrollContainer,
        frozenContainer,
        lowerLiveTail,
        navMap,
      ),
    ).toBe(1);
  });

  test("skips non-user rows absent from navIndexByRowKey without calling getBoundingClientRect", () => {
    let skippedRectReads = 0;
    const scrollContainer = makeContainerStub([], { top: 0 });
    const frozenContainer = makeContainerStub([
      makeRowStub("system-row-0", -200, () => {
        skippedRectReads += 1;
      }),
      makeRowStub(null, -150, () => {
        skippedRectReads += 1;
      }),
      makeRowStub("turn-0", 20),
      makeRowStub("hidden-user-row", 60, () => {
        skippedRectReads += 1;
      }),
      makeRowStub("turn-1", 200),
    ]);
    const navMap = new Map([
      ["turn-0", 0],
      ["turn-1", 1],
    ]);

    expect(
      findActiveNavIndexInViewport(
        scrollContainer,
        frozenContainer,
        null,
        navMap,
      ),
    ).toBe(0);
    expect(skippedRectReads).toBe(0);
  });

  test("returns first mounted nav row index immediately when it is below containerTop", () => {
    let secondRowRectReads = 0;
    const scrollContainer = makeContainerStub([], { top: 0 });
    const frozenContainer = makeContainerStub([
      makeRowStub("turn-10", 140),
      makeRowStub("turn-11", 320, () => {
        secondRowRectReads += 1;
      }),
    ]);
    const navMap = new Map([
      ["turn-10", 10],
      ["turn-11", 11],
    ]);

    expect(
      findActiveNavIndexInViewport(
        scrollContainer,
        frozenContainer,
        null,
        navMap,
      ),
    ).toBe(10);
    expect(secondRowRectReads).toBe(0);
  });

  test("returns -1 for null containers, empty containers, or empty nav map", () => {
    const scrollContainer = makeContainerStub([], { top: 0 });
    const emptyContainer = makeContainerStub([]);
    const navMap = new Map([["turn-0", 0]]);

    expect(
      findActiveNavIndexInViewport(scrollContainer, null, null, navMap),
    ).toBe(-1);
    expect(
      findActiveNavIndexInViewport(
        scrollContainer,
        emptyContainer,
        emptyContainer,
        navMap,
      ),
    ).toBe(-1);
    expect(
      findActiveNavIndexInViewport(
        scrollContainer,
        makeContainerStub([makeRowStub("turn-0", 10)]),
        null,
        new Map(),
      ),
    ).toBe(-1);
  });

  test("scans only mounted rows with zero querySelector calls and early exit on 500 navItems", () => {
    let querySelectorCalls = 0;
    let rowRectReads = 0;
    const navMap = new Map<string, number>();
    for (let i = 0; i < 500; i += 1) {
      navMap.set(`turn-${i}`, i);
    }

    // Mount 15 rows (240..254): first 5 (240..244) are <= containerTop (96), row 245 is > 96.
    const mountedRows = Array.from({ length: 15 }, (_, offset) =>
      makeRowStub(`turn-${240 + offset}`, (offset - 4) * 120, () => {
        rowRectReads += 1;
      }),
    );
    const scrollContainer = makeContainerStub([], {
      top: 0,
      onQuerySelector: () => {
        querySelectorCalls += 1;
      },
    });
    const frozenContainer = makeContainerStub(mountedRows.slice(0, 12), {
      onQuerySelector: () => {
        querySelectorCalls += 1;
      },
    });
    const liveTailContainer = makeContainerStub(mountedRows.slice(12), {
      onQuerySelector: () => {
        querySelectorCalls += 1;
      },
    });

    const activeIndex = findActiveNavIndexInViewport(
      scrollContainer,
      frozenContainer,
      liveTailContainer,
      navMap,
    );

    expect(activeIndex).toBe(244);
    expect(querySelectorCalls).toBe(0);
    // Stops immediately after reading row 245 (6th mounted row: 5 above/at containerTop + 1 below).
    expect(rowRectReads).toBe(6);
  });
});
